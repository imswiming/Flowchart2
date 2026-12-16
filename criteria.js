// ===== Criteria view =====
// One list of criteria per flowchart (`criteria` in its saved data, so it syncs
// and shares with everything else) - every node's criteria view shows the same
// list.
//
// - 🎯 on a node's button row turns criteria mode on, right there in the
//   flowchart: the node's children are put aside and the criteria take their
//   place as yellow nodes. Build ideas under each criterion like any other
//   branch. While the mode is on, every node you click shows its criteria too
//   (they stay showing). ↩ on any of them - or "Turn off" on the mode's
//   banner - puts them all away (keeping what's under the criteria), brings
//   the children back and ends the mode. ✎ edits the list of criteria.
// - Shift + click nodes to pick several (yellow outline), then 🎯 on one of
//   them: the comparison view, shown on its own and the other way round -
//   each criterion once (yellow), under it every picked node, and under each
//   of those what it has for that criterion. Criteria none of them has
//   anything for start folded. A node added beside the picked ones (under any
//   criterion) is a new option: it shows under every criterion, and goes into
//   the flowchart next to the picked nodes when the view closes. ↩ / "Back to
//   flowchart" returns.
// - While a node's criteria are showing, its real children wait in
//   `_critSaved` (saving always writes the real children, never the
//   criteria nodes); showing them isn't saved, so a reload shows the children.
// - What's written under a criterion is kept on the node as
//   `_crit: { criterionId: [nodes] }` - only criteria with something under
//   them, without empty "+" placeholders or node ids, so it stays small.
//
// While the view is open the chart shows a stand-in tree (this.rootData); the
// real tree waits in this._critView.real. Saving always writes the real tree,
// with the view's edits put back into it first.
(function () {
    if (typeof FlowchartViewer === 'undefined') return;

    const YELLOW = '#ffcc00';
    // An assumption criterion: the same yellow with a red outline, its name
    // starting "Assumption:" (in red), like a pink node's.
    const ASSUMP = '#ffcc01';
    const ASSUMP_RED = '#d42a2a';
    // A comparison's line in the notes starts with this (criteria.js insertCritComparison).
    const CMP_MARK = '🎯⁠ ';
    const CMP_SEP = ' · ';
    // The "(Simplify?)" the chart adds to end nodes by itself: a picked node
    // drawn as an end node in the view mustn't take it back to the tree.
    const plainName = n => String(n || '').replace(/\s*\(Simplify\?\)\s*$/, '');
    const TOP_COLOR = '#454f63';
    const uid = () => `cr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const el = (tag, props, ...kids) => {
        const e = document.createElement(tag);
        Object.entries(props || {}).forEach(([k, v]) => {
            if (v === undefined || v === null || v === false) return;
            if (k === 'class') e.className = v;
            else if (k === 'text') e.textContent = v;
            else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
            else if (k === 'style') e.style.cssText = v;
            else e.setAttribute(k, v === true ? '' : v);
        });
        kids.flat().forEach(k => { if (k !== null && k !== undefined && k !== false) e.append(k); });
        return e;
    };

    const style = document.createElement('style');
    style.textContent = `
        #flowchart g.node.crit-picked rect { stroke: ${YELLOW} !important; stroke-width: 3px !important; }
        #crit-banner { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 1500;
            display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center;
            max-width: calc(100% - 140px); padding: 6px 8px 6px 14px; border-radius: 22px;
            background: rgba(30, 36, 48, 0.92); border: 1px solid rgba(255, 204, 0, 0.45);
            color: #e6eef8; font: 14px Arial, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,0.35); }
        #crit-banner b { color: ${YELLOW}; }
        #crit-mode-bar { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 1500;
            display: flex; align-items: center; gap: 8px; padding: 5px 6px 5px 14px; border-radius: 20px;
            background: rgba(30, 36, 48, 0.92); border: 1px solid rgba(255, 204, 0, 0.45); color: #e6eef8;
            font: 13px Arial, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,0.35); white-space: nowrap; }
        #crit-mode-bar b { color: ${YELLOW}; }
        #crit-mode-bar button { padding: 4px 11px; border-radius: 14px; border: 1px solid rgba(255,255,255,0.18);
            background: rgba(255,255,255,0.08); color: #e6eef8; cursor: pointer; font: inherit; }
        #crit-mode-bar button.primary { background: ${YELLOW}; border-color: ${YELLOW}; color: #1d2430; font-weight: bold; }
        body.kanban-mode #crit-mode-bar, body.gantt-mode #crit-mode-bar { display: none; }
        @media (max-width: 600px) { #crit-mode-bar { top: 62px; } #crit-mode-bar > span { display: none; } }
        #crit-banner .crit-names { max-width: 40vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #crit-banner button { padding: 5px 12px; border-radius: 16px; border: 1px solid rgba(255,255,255,0.18);
            background: rgba(255,255,255,0.08); color: #e6eef8; cursor: pointer; font: inherit; font-size: 13px; white-space: nowrap; }
        #crit-banner button:hover { background: rgba(255,255,255,0.16); }
        #crit-banner button.primary { background: ${YELLOW}; border-color: ${YELLOW}; color: #1d2430; font-weight: bold; }
        .crit-popup { width: min(460px, 94vw); z-index: 4500; }
        .crit-row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
        .crit-row .cs-input { padding: 6px 8px; font-size: 14px; }
        .crit-row .cs-btn { padding: 5px 9px; }
        .crit-dot { width: 10px; height: 10px; border-radius: 50%; background: ${YELLOW}; flex: 0 0 auto; }
        @media (max-width: 600px) { #crit-banner { top: 62px; max-width: calc(100% - 20px); } }
        body:not(.crit-comparing) .nt-crit-compare { display: none !important; }
        .ck-editor__editable p.crit-cmp-bubble { display: inline-block; margin: 6px 0 2px; padding: 4px 12px; border-radius: 14px;
            background: rgba(255, 204, 0, 0.18); border: 1px solid ${YELLOW}; font-weight: 600; cursor: pointer; }
        .kb-cmp-chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0; }
        .kb-cmp-chip { padding: 2px 9px; border-radius: 12px; border: 1px solid ${YELLOW}; background: rgba(255, 204, 0, 0.18);
            color: inherit; font: inherit; font-size: 12px; cursor: pointer; text-align: left; }
    `;
    document.head.append(style);

    // A node (and what's below it) as stored: placeholders with nothing in them
    // dropped, no ids, only fields that are set.
    const leanNode = (n) => {
        if (!n || typeof n !== 'object') return null;
        const kids = (Array.isArray(n.children) ? n.children : []).map(leanNode).filter(Boolean);
        const name = typeof n.name === 'string' ? n.name : '';
        if (n._isPlaceholder && !name.trim() && !kids.length && !n._nodePhotoUrl) return null;
        const o = { name };
        if (n.color) o.color = n.color;
        if (n._isPlaceholder) o._isPlaceholder = true;
        if (n._collapsed) o._collapsed = true;
        if (n._hl) o._hl = true;
        if (Array.isArray(n._links) && n._links.length) o._links = n._links;
        if (n._nodePhotoUrl) o._nodePhotoUrl = n._nodePhotoUrl;
        if (n._nodePhotoUrl && n._nodePhotoIsDrawing) o._nodePhotoIsDrawing = true;
        // Its place in the visual morph matrix (ideaboard.js).
        if (typeof n._vmId === 'string' && n._vmId) o._vmId = n._vmId;
        if (kids.length) o.children = kids;
        return o;
    };

    const methods = {
        sanitizeCriteria(raw) {
            if (!Array.isArray(raw)) return [];
            const seen = new Set();
            return raw.filter(c => c && typeof c.id === 'string' && !seen.has(c.id) && seen.add(c.id))
                .map(c => Object.assign({ id: c.id, name: typeof c.name === 'string' ? c.name : '' }, c.color === ASSUMP ? { color: ASSUMP } : {}));
        },

        // ----- Criterion colours: yellow, or an assumption's yellow with a red outline -----
        critColorOf(c) { return c && c.color === ASSUMP ? ASSUMP : YELLOW; },

        // A criterion node's colour, picked in its menu, goes to the list (any
        // colour but the assumption's makes it plain yellow). True if it changed.
        critTakeColor(crit, node) {
            if (!crit || !node) return false;
            const cur = this.critColorOf(crit);
            const nc = String(node.color || '').toLowerCase();
            if (nc === cur) return false;
            if (nc === ASSUMP) crit.color = ASSUMP; else delete crit.color;
            node.color = this.critColorOf(crit);
            return node.color !== cur;
        },

        // Every node showing a criterion (in place, in the global group, in the
        // view) takes its name and colour from the list.
        critSpread(id) {
            const crit = (this.criteria || []).find(c => c.id === id);
            if (!crit) return;
            const walk = (n) => {
                if (!n || typeof n !== 'object') return;
                if (n._critId === id) { n.name = crit.name || 'Criterion'; n.color = this.critColorOf(crit); }
                (n.children || []).forEach(walk);
            };
            walk(this.rootData);
        },

        // ----- The global criteria (always shown, at the far right of the top row) -----
        // A blank node holds every criterion (yellow). Under each one: a copy of
        // every node that has something written under that criterion (in
        // criteria mode), and under each copy what that node has for it - the
        // same nodes, so editing them here edits the node's criteria. A node
        // added straight under a criterion here is a new option: it shows under
        // every criterion, and renaming or deleting it does so everywhere. The
        // options are kept in `criteriaOptions`; the group itself is never saved.
        critGState() {
            if (!this._critG) this._critG = { group: null, crits: new Map(), mirrors: new WeakMap(), recs: new Map() };
            return this._critG;
        },

        // Has the node at least one real node under any criterion?
        critHasContent(n) {
            const crit = n && n._crit;
            if (!crit || typeof crit !== 'object') return false;
            return (this.criteria || []).some(c => Array.isArray(crit[c.id]) && crit[c.id].some(x => x && (
                !this.isPlaceholderNodeData(x) || (x.name || '').trim() || x._nodePhotoUrl
                || (Array.isArray(x.children) && x.children.some(y => y && !this.isPlaceholderNodeData(y))))));
        },

        // The nodes the group shows, in tree order, then the options made in it.
        // Nodes showing their criteria in place right now are left out (the same
        // nodes can't be drawn twice); they come back when criteria mode ends.
        critGlobalHosts() {
            const root = this.rootData;
            const out = [];
            const walk = (n) => {
                if (!n || typeof n !== 'object' || n._critG || n._critId || n._colViewId) return;
                if (n !== root && !n._critOn && this.critHasContent(n)) out.push(n);
                const kids = n._critOn ? n._critSaved : n._kbColView ? n._kbColSaved : n.children;
                (Array.isArray(kids) ? kids : []).forEach(walk);
            };
            walk(root);
            (this.criteriaOptions || []).forEach((o) => { if (o && ((o.name || '').trim() || o._nodePhotoUrl || this.critHasContent(o))) out.push(o); });
            return out;
        },

        // The node holding the criteria isn't drawn: they stand in the top row by
        // themselves. Their branches move up a level into its place, and to the side
        // as far as it takes to stay clear of the rest. (Before the axes are swapped
        // for left-right: x is across, y is down the levels.)
        critHideGroup(root) {
            const g = root.descendants().find(d => d.data && d.data._critG === 'g');
            if (!g) return;
            g._hidden = true;
            const own = g.descendants().filter(d => d !== g);
            if (!own.length) return;
            const up = g.children[0].y - g.y;
            own.forEach((d) => { d.y -= up; });
            const mine = new Set(own.concat(g));
            const lr = this.orientation === 'LR';
            const half = d => (lr ? this.lrNodeSpacing / 2 : (d._boxWidth || this.NODE_WIDTH) / 2 + (this.tbHorizontalSpacing - this.NODE_WIDTH) / 2);
            const top = d => d.y - (lr ? this.NODE_WIDTH / 2 : (d._topExtent != null ? d._topExtent : 15));
            const bottom = d => d.y + (lr ? this.NODE_WIDTH / 2 : (d._bottomExtent != null ? d._bottomExtent : 15));
            let need = 0;
            root.descendants().forEach((o) => {
                if (mine.has(o)) return;
                own.forEach((d) => { if (top(d) < bottom(o) && bottom(d) > top(o)) need = Math.max(need, o.x + half(o) + half(d) - d.x); });
            });
            if (need) own.forEach((d) => { d.x += need; });
            g.x = g.children[0].x;
            g.y = g.children[0].y;
        },

        // An option is shown under every criterion - except an idea put straight
        // under one (from the morph matrix, _homeOnly): under that one, and any
        // other it has something under.
        critShowsUnder(h, cid) {
            if (!h || !h._homeOnly || h._home === cid) return true;
            const arr = h._crit && h._crit[cid];
            return Array.isArray(arr) && arr.some(x => x && ((x.name || '').trim() || x._nodePhotoUrl || (x.children || []).length));
        },

        critGlobalBuild() {
            const root = this.rootData;
            if (!root || typeof root !== 'object' || this._critView) return;
            const G = this.critGState();
            const rest = (Array.isArray(root.children) ? root.children : []).filter(c => !(c && c._critG === 'g'));
            G.recs = new Map();
            if (!this.criteria || !this.criteria.length) {
                if (Array.isArray(root.children)) root.children = rest;
                G.group = null;
                return;
            }
            const hosts = this.critGlobalHosts();
            const opts = new Set(this.criteriaOptions || []);
            const stubOf = c => c && this.isPlaceholderNodeData(c) && !(c.name || '').trim() && !(c.children || []).length;
            const critNodes = this.criteria.map((c) => {
                let cn = G.crits.get(c.id);
                if (!cn) { cn = { _critG: 'c', _critId: c.id }; G.crits.set(c.id, cn); }
                cn.name = c.name || 'Criterion';
                cn.color = this.critColorOf(c);
                delete cn._isPlaceholder;
                const stub = (cn.children || []).find(stubOf) || this.createPlaceholderNode();
                // A node just added beside one under it (+ left / right), still being
                // named, stays where it was put (it's an option once it has a name).
                const waiting = [];
                let prevM = null;
                (cn.children || []).forEach((x) => {
                    if (x && x._critG === 'm') prevM = x;
                    else if (x && !x._critG && !this.isPlaceholderNodeData(x)) waiting.push({ x, prevM });
                });
                cn.children = hosts.filter(h => this.critShowsUnder(h, c.id)).map((h) => {
                    let per = G.mirrors.get(h);
                    if (!per) { per = new Map(); G.mirrors.set(h, per); }
                    let m = per.get(c.id);
                    if (!m) { m = { _critG: 'm' }; per.set(c.id, m); }
                    if (!h._crit || typeof h._crit !== 'object') h._crit = {};
                    if (!Array.isArray(h._crit[c.id])) h._crit[c.id] = [];
                    m.name = h.name || '';
                    m.color = h.color || '#00a67e';
                    m.children = h._crit[c.id];
                    m._critG = 'm';
                    delete m._isPlaceholder;
                    // An option's picture shows under every criterion.
                    if (opts.has(h)) {
                        if (h._nodePhotoUrl) m._nodePhotoUrl = h._nodePhotoUrl; else delete m._nodePhotoUrl;
                        if (h._nodePhotoUrl && h._nodePhotoIsDrawing) m._nodePhotoIsDrawing = true; else delete m._nodePhotoIsDrawing;
                    }
                    G.recs.set(m, { host: h, cid: c.id, arr: h._crit[c.id], name: m.name, color: m.color, option: opts.has(h), photo: m._nodePhotoUrl || '' });
                    return m;
                });
                waiting.forEach(({ x, prevM: pm }) => {
                    const i = pm ? cn.children.indexOf(pm) + 1 : 0;
                    cn.children.splice(pm && i === 0 ? cn.children.length : i, 0, x);
                });
                cn.children.push(stub);
                return cn;
            });
            if (!G.group) G.group = { name: '', color: this.getPlaceholderColor(), _critG: 'g', _skipAutoPlaceholder: true };
            // A new criterion still being named stays where it was put.
            const pending = [];
            let after = null;
            (G.group.children || []).forEach((x) => {
                if (x && x._critG === 'c') after = x._critId;
                else if (x && !x._critG && !this.isPlaceholderNodeData(x)) pending.push({ x, after });
            });
            pending.forEach(({ x, after: a }) => {
                const i = a ? critNodes.findIndex(n => n._critId === a) + 1 : 0;
                critNodes.splice(i < 0 ? critNodes.length : i, 0, x);
            });
            G.group.children = critNodes;
            // The criteria drawn: one gone from the group by the next write-back was deleted.
            G.shown = new Set(this.criteria.map(c => c.id));
            // It isn't drawn, so it can't stay folded.
            delete G.group._collapsed;
            // The top row keeps its "+" (before the group).
            const last = rest[rest.length - 1];
            if (!last || !(this.isPlaceholderNodeData(last) || !(last.name || '').trim())) rest.push(this.createPlaceholderNode());
            root.children = rest.concat(G.group);
        },

        // What was done in the group goes back to the nodes and the list.
        critGlobalWriteBack() {
            const G = this._critG;
            const root = this.rootData;
            if (!G || !G.group || this._critView || !root || !(root.children || []).includes(G.group)) return;
            const seen = new Set();
            const done = new Set();
            const spread = new Set();
            // A node added beside the criteria (+ left / right of one) is a new
            // criterion once it has a name, in that place in the list.
            let prevId = null;
            (G.group.children || []).forEach((cn) => {
                if (!cn) return;
                if (cn._critG === 'c') { prevId = cn._critId; return; }
                if (cn._critG || this.isPlaceholderNodeData(cn)) return;
                const name = plainName(cn.name).trim();
                if (!name) return;
                const c = Object.assign({ id: uid(), name }, String(cn.color || '').toLowerCase() === ASSUMP ? { color: ASSUMP } : {});
                if (!Array.isArray(this.criteria)) this.criteria = [];
                const at = prevId ? this.criteria.findIndex(x => x.id === prevId) + 1 : 0;
                this.criteria.splice(at, 0, c);
                cn._critG = 'c';
                cn._critId = c.id;
                cn.color = this.critColorOf(c);
                G.crits.set(c.id, cn);
                prevId = c.id;
                try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
            });
            // Criteria moved left / right among themselves: the list follows.
            const order = (G.group.children || []).filter(x => x && x._critG === 'c').map(x => x._critId);
            // A criterion node deleted here: the criterion goes, everywhere.
            if (G.shown) {
                (this.criteria || []).filter(c => G.shown.has(c.id) && !order.includes(c.id)).forEach(c => this.critDeleteEverywhere(c.id, true));
                G.shown = null;
            }
            const listed = (this.criteria || []).filter(c => order.includes(c.id));
            if (listed.some((c, i) => c.id !== order[i])) {
                const byId = new Map(this.criteria.map(c => [c.id, c]));
                const rest = this.criteria.filter(c => !order.includes(c.id));
                this.criteria = order.map(id => byId.get(id)).filter(Boolean).concat(rest);
                try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
            }
            (G.group.children || []).forEach((cn) => {
                if (!cn || cn._critG !== 'c') return;
                const crit = (this.criteria || []).find(x => x.id === cn._critId);
                if (!crit) return;
                done.add(crit.id);
                const nm = plainName(cn.name).trim();
                if (nm && nm !== crit.name) { crit.name = nm; spread.add(crit.id); }
                if (this.critTakeColor(crit, cn)) spread.add(crit.id);
                (cn.children || []).forEach((m) => {
                    if (!m) return;
                    const rec = G.recs.get(m);
                    if (rec) {
                        if (rec.cid !== crit.id) return;
                        seen.add(m);
                        const h = rec.host;
                        if (!h._crit || typeof h._crit !== 'object') h._crit = {};
                        // (Unless something else replaced it meanwhile.)
                        if (h._crit[rec.cid] === rec.arr) h._crit[rec.cid] = Array.isArray(m.children) ? m.children : [];
                        const hn = plainName(m.name).trim();
                        if (hn && hn !== plainName(rec.name).trim()) h.name = hn;
                        if (m.color && m.color !== rec.color && m.color !== this.getPlaceholderColor()) h.color = m.color;
                        if (rec.option && (m._nodePhotoUrl || '') !== rec.photo) {
                            if (m._nodePhotoUrl) h._nodePhotoUrl = m._nodePhotoUrl; else delete h._nodePhotoUrl;
                            if (m._nodePhotoUrl && m._nodePhotoIsDrawing) h._nodePhotoIsDrawing = true; else delete h._nodePhotoIsDrawing;
                        }
                        return;
                    }
                    if (m._critG) return;
                    // A node added under the criterion: a new option.
                    const name = plainName(m.name).trim();
                    const kids = Array.isArray(m.children) ? m.children : [];
                    if (!name && !m._nodePhotoUrl && !kids.some(x => x && !this.isPlaceholderNodeData(x))) return;
                    const o = { id: uid(), name, color: (m.color && m.color !== this.getPlaceholderColor()) ? m.color : '#00a67e', _crit: { [crit.id]: kids }, _home: crit.id };
                    if (m._nodePhotoUrl) { o._nodePhotoUrl = m._nodePhotoUrl; if (m._nodePhotoIsDrawing) o._nodePhotoIsDrawing = true; }
                    if (!Array.isArray(this.criteriaOptions)) this.criteriaOptions = [];
                    this.criteriaOptions.push(o);
                    delete m._isPlaceholder;
                    m._critG = 'm';
                    G.mirrors.set(o, new Map([[crit.id, m]]));
                    seen.add(m);
                });
            });
            // A copy deleted: an option goes everywhere; a node's copy takes away
            // what the node had for that criterion.
            G.recs.forEach((rec, m) => {
                if (seen.has(m) || !done.has(rec.cid)) return;
                const h = rec.host;
                if (rec.option) {
                    const i = (this.criteriaOptions || []).indexOf(h);
                    if (i >= 0) this.criteriaOptions.splice(i, 1);
                    return;
                }
                if (h._crit && h._crit[rec.cid] === rec.arr) h._crit[rec.cid] = [];
            });
            spread.forEach(id => this.critSpread(id));
        },

        // A criterion deleted everywhere: the list, every node's and option's ideas
        // under it, every card's Criteria group, every morph / Pugh matrix (row,
        // weight, scores, notes) and the Pugh panel. A card-only criterion: that
        // card's node and its scores. quiet: data only (inside a redraw).
        critDeleteEverywhere(id, quiet) {
            if (!id) return;
            if (!quiet && typeof this.pushUndo === 'function') this.pushUndo();
            if (Array.isArray(this.criteria)) {
                const i = this.criteria.findIndex(c => c.id === id);
                if (i >= 0) this.criteria.splice(i, 1); // (in place: the Pugh panel's merge keys on the list)
            }
            (this.criteriaOptions || []).forEach((o) => { if (o && o._crit) delete o._crit[id]; });
            const walk = (n) => {
                if (!n || typeof n !== 'object') return;
                if (n._crit && typeof n._crit === 'object') delete n._crit[id];
                ['children', '_critSaved', '_kbColSaved', '_children'].forEach((k) => {
                    if (!Array.isArray(n[k])) return;
                    n[k] = n[k].filter(x => !(x && (x._cardCrit === id || x._cardCritL === id)));
                    n[k].forEach(walk);
                });
            };
            walk(this.rootData);
            (this.vmorphs ? this.vmorphs.list : []).forEach((m) => {
                if (Array.isArray(m.rows)) m.rows = m.rows.filter(r => r !== id);
                if (m.weights) delete m.weights[id];
                (m.items || []).concat(m.combos || []).forEach((x) => { if (x.scores) delete x.scores[id]; });
                if (m.cardScores) Object.values(m.cardScores).forEach((sc) => { if (sc) delete sc[id]; });
                if (m.cmpNotes) delete m.cmpNotes[id];
                if (Array.isArray(m.gates)) { m.gates = m.gates.filter(r => r !== id); if (!m.gates.length) delete m.gates; }
                if (m.gatePass) Object.values(m.gatePass).forEach((g) => { if (g) delete g[id]; });
                if (Array.isArray(m.foldRows)) m.foldRows = m.foldRows.filter(r => r !== id);
            });
            if (this._vmRowSel) this._vmRowSel.delete(id);
            if (this._critG && this._critG.crits) this._critG.crits.delete(id);
            // (Out of the Pugh panel's matrices first, or its sync brings it back.)
            (Array.isArray(this.pughMatrices) ? this.pughMatrices : []).forEach((m) => {
                if (Array.isArray(m.criteria)) m.criteria = m.criteria.filter(c => c && c.id !== id);
                if (m.scores && typeof m.scores === 'object') Object.values(m.scores).forEach((sc) => { if (sc && typeof sc === 'object') delete sc[id]; });
            });
            try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
            if (quiet) return;
            if (this._ibMode === 'morph' && typeof this.renderMorphView === 'function') { this._vmSubs = null; this.renderMorphView(); }
            if (this.rootData) this.renderFlowchart(this.rootData);
            try { if (typeof this.renderPughPanel === 'function') this.renderPughPanel(); } catch (e) { /* drawn next time */ }
            this.autosave();
        },

        // ----- The criteria as a note -----
        // A "🎯 Global criteria" note tab: each criterion a Title, under it a bullet for
        // every node with something under that criterion, and that as bullets
        // under it (like the flowchart). Written from the flowchart - not to type in.
        // A note written by the app again: the headings folded in it (by their
        // text) stay folded.
        keepNoteFolds(old, html) {
            if (!old || !/data-folded/.test(old)) return html;
            const txt = h => h.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').trim();
            const folded = new Set();
            old.replace(/<(h[1-6])\b[^>]*data-folded="true"[^>]*>([\s\S]*?)<\/\1>/g, (m, tag, inner) => { folded.add(txt(inner)); return m; });
            if (!folded.size) return html;
            return html.replace(/<(h[1-6])((?:(?!data-folded)[^>])*)>([\s\S]*?)<\/\1>/g, (m, tag, attrs, inner) => (folded.has(txt(inner)) ? `<${tag}${attrs} data-folded="true">${inner}</${tag}>` : m));
        },
        critUpdateNotesTab() {
            if (this._critView || this._bakPreview || !Array.isArray(this.notesTabs)) return;
            const NAME = '🎯 Global criteria';
            const OLD_NAME = '🎯 Criteria';
            if (!this.criteria || !this.criteria.length) return;
            // Found by its distinctive footer line, not a fixed name - a tab
            // this writes to is an ordinary note tab as far as the person using
            // it is concerned, and renaming one (double-tap, like any other) is
            // common. Going by name only, a rename away from the default left
            // that tab behind and quietly started a second, empty one next to
            // it - everything since then went to the new one instead of the one
            // actually being read. When more than one tab happens to carry the
            // footer (that second tab, going forward, also qualifies), a custom
            // name wins over the system's own default one, since the default
            // name re-appearing is exactly what that abandoned second tab looks
            // like.
            const signed = this.notesTabs.filter(t => t && /Written from the flowchart's criteria/.test(t.content || ''));
            let tab = signed.find(t => t.name !== NAME && t.name !== OLD_NAME) || signed[0];
            if (tab && tab.name === OLD_NAME) { tab.name = NAME; try { this.renderNotesTabBar(); } catch (e) { /* drawn with the notes */ } }
            if (!tab) {
                if (typeof this.getDefaultNotesTab !== 'function') return;
                tab = this.getDefaultNotesTab(NAME);
                this.notesTabs.push(tab);
                if (Array.isArray(this.notesPinned)) this.notesPinned.push(`chart:${tab.id}`);
                try { this.renderNotesTabBar(); } catch (e) { /* drawn with the notes */ }
            }
            // Not while it's being looked at with the cursor in it.
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            if (t && t.tabId === tab.id && t.editor && t.editor.ui.focusTracker.isFocused) return;
            const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            // (An unnamed new node - "New Node" - isn't listed.)
            const fresh = x => /^new node$/i.test(plainName(x && x.name).trim());
            const live = arr => (Array.isArray(arr) ? arr : []).filter(x => x && !fresh(x) && (!this.isPlaceholderNodeData(x) && plainName(x.name).trim() || x._nodePhotoUrl));
            const bullets = arr => live(arr).map(x => `<li>${esc(plainName(x.name).trim() || '(picture)')}${list(x.children)}</li>`).join('');
            const list = arr => (live(arr).length ? `<ul>${bullets(arr)}</ul>` : '');
            const hosts = [];
            const walk = (n) => {
                if (!n || typeof n !== 'object' || n._critG || n._critId) return;
                if (n !== this.rootData && !fresh(n) && this.critHasContent(n)) hosts.push(n);
                const kids = n._critOn ? n._critSaved : n._kbColView ? n._kbColSaved : n.children;
                (Array.isArray(kids) ? kids : []).forEach(walk);
            };
            walk(this.rootData);
            (this.criteriaOptions || []).forEach((o) => { if (o && (o.name || '').trim() && !fresh(o)) hosts.push(o); });
            let html = this.criteria.map((c) => {
                const items = hosts.filter(h => live(h._crit && h._crit[c.id]).length || ((this.criteriaOptions || []).includes(h) && this.critShowsUnder(h, c.id)))
                    // (Ideas from the morph matrix go straight under the criterion.)
                    .map(h => (h.id === 'vm-host' ? bullets(h._crit && h._crit[c.id]) : `<li>${esc(plainName(h.name).trim() || '(no name)')}${list(h._crit && h._crit[c.id])}</li>`)).join('');
                return `<h4>${esc(c.name)}</h4>${items ? `<ul>${items}</ul>` : ''}`;
            }).join('') + '<p><i>Written from the flowchart\'s criteria - edit them there.</i></p>';
            html = this.keepNoteFolds(tab.content, html);
            if (tab.content === html) return;
            tab.content = html;
            try { if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
            try { if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, html); } catch (e) { /* drawn next time */ }
        },

        // Takes the group's edits, then takes the group out of the tree (it's
        // built again on the next redraw).
        critGlobalDetach() {
            this.critGlobalWriteBack();
            const root = this._critView ? this._critView.real : this.rootData;
            if (root && Array.isArray(root.children)) root.children = root.children.filter(c => !(c && c._critG === 'g'));
        },

        // The options as saved: only fields that are set, criteria with something under them.
        leanCriteriaOptions() {
            const out = (this.criteriaOptions || []).map((o) => {
                if (!o || typeof o !== 'object') return null;
                const crit = this.leanCriteriaTrees(o._crit);
                const name = (o.name || '').trim();
                if (!name && !crit && !o._nodePhotoUrl) return null;
                if (!o.id) o.id = uid();
                const r = { id: o.id, name };
                if (o.color) r.color = o.color;
                // The criterion it was put under (its morph matrix row), its picture.
                if (o._home) r._home = o._home;
                // Shown under that criterion only (an idea from the morph matrix).
                if (o._homeOnly) r._homeOnly = true;
                if (o._nodePhotoUrl) { r._nodePhotoUrl = o._nodePhotoUrl; if (o._nodePhotoIsDrawing) r._nodePhotoIsDrawing = true; }
                if (crit) r._crit = crit;
                return r;
            }).filter(Boolean);
            return out.length ? out : undefined;
        },

        sanitizeCriteriaOptions(raw) {
            if (!Array.isArray(raw)) return [];
            const seen = new Set();
            return raw.filter(o => o && typeof o === 'object' && typeof o.id === 'string' && !seen.has(o.id) && seen.add(o.id))
                .map(o => Object.assign({
                    id: o.id,
                    name: typeof o.name === 'string' ? o.name : '',
                    color: typeof o.color === 'string' ? o.color : '#00a67e',
                    _crit: o._crit && typeof o._crit === 'object' ? JSON.parse(JSON.stringify(o._crit)) : {}
                }, typeof o._home === 'string' && o._home ? { _home: o._home } : {},
                o._homeOnly === true ? { _homeOnly: true } : {},
                typeof o._nodePhotoUrl === 'string' && o._nodePhotoUrl ? { _nodePhotoUrl: o._nodePhotoUrl } : {},
                o._nodePhotoUrl && o._nodePhotoIsDrawing ? { _nodePhotoIsDrawing: true } : {}));
        },

        // The group's blank node looks like an empty one; an assumption
        // criterion has its red outline and a red "Assumption:".
        paintCritGlobal() {
            if (typeof d3 === 'undefined') return;
            const self = this;
            d3.selectAll('#flowchart g.node').each(function (d) {
                if (!d || !d.data) return;
                const rect = this.querySelector(':scope > rect');
                if (d.data._critG === 'g' && rect) {
                    rect.setAttribute('fill', self.getPlaceholderColor());
                    rect.setAttribute('stroke', (typeof window.flowThemePlaceholderStroke === 'function' && window.flowThemePlaceholderStroke(null)) || '#8a93a3');
                    rect.setAttribute('stroke-dasharray', '5 3.5');
                    return;
                }
                if (String(d.data.color || '').toLowerCase() !== ASSUMP) return;
                if (rect) { rect.setAttribute('stroke', ASSUMP_RED); rect.setAttribute('stroke-width', '2.5px'); }
                const t = this.querySelector(':scope > text > tspan');
                const m = t && /^(Assumption:)(.*)$/.exec(t.textContent || '');
                if (!m || t.querySelector('tspan')) return;
                t.textContent = '';
                const a = document.createElementNS('http://www.w3.org/2000/svg', 'tspan');
                a.setAttribute('fill', ASSUMP_RED);
                a.setAttribute('font-weight', '700');
                a.textContent = m[1];
                t.append(a, document.createTextNode(m[2]));
            });
        },

        // The "Assumption" colour in a criterion's (or a yellow node's) menu.
        critAssumpButton(d) {
            const row = document.getElementById('node-color-btns');
            if (!row) return;
            let b = document.getElementById('node-assump-crit-btn');
            if (!b) {
                b = document.createElement('button');
                b.id = 'node-assump-crit-btn';
                b.type = 'button';
                b.textContent = 'Assumption';
                b.title = 'An assumption criterion: yellow with a red outline, "Assumption:" put in front';
                b.style.cssText = `background:${YELLOW}; color:#1d2430; border:2px solid ${ASSUMP_RED}; border-radius:5px; padding:4px 14px; cursor:pointer;`;
                b.onmousedown = e => e.preventDefault();
                b.onclick = () => this.applyAssumptionCriterion();
                const yellow = Array.from(row.children).find(x => x.textContent === 'Yellow');
                if (yellow) yellow.after(b); else row.append(b);
            }
            const data = d && d.data;
            const c = String((data && data.color) || '').toLowerCase();
            // Offered on any node (on an ordinary one it makes it a criterion).
            b.style.display = data && !this.isPlaceholderNodeData(data) ? '' : 'none';
            void c;
        },

        applyAssumptionCriterion() {
            const cur = this.nodeBeingEdited;
            if (!cur || !cur.data) return;
            // An ordinary node: it becomes a global criterion (an assumption), moving
            // into the criteria group; anything under it stays where it was.
            const data = cur.data;
            let inside = false;
            for (let a = cur; a; a = a.parent) if (a.data && (a.data._critG || a.data._critId || a.data._critHost !== undefined || a.data._critTop)) inside = true;
            if (!inside && cur.parent && !this._critView) {
                const name = plainName(this.getNodeNameFromInput(ASSUMP)).trim();
                if (!name || name === 'Assumption:') { this.showNotification('Name the node first.'); return; }
                this.pushUndo();
                const parent = cur.parent.data;
                const field = parent._critOn ? '_critSaved' : parent._kbColView ? '_kbColSaved' : 'children';
                const kids = Array.isArray(parent[field]) ? parent[field] : [];
                const at = kids.indexOf(data);
                const under = (data.children || []).filter(c => c && !this.isPlaceholderNodeData(c));
                if (at >= 0) kids.splice(at, 1, ...under);
                if (!Array.isArray(this.criteria)) this.criteria = [];
                this.criteria.push({ id: uid(), name, color: ASSUMP });
                try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
                this.hideNodeEditPopup(false);
                this.renderFlowchart(this.rootData);
                this.autosave();
                this.showNotification(`"${name}" is now a criterion (with the others, at the right).`);
                return;
            }
            this._suppressPopupHide = true;
            this.pushUndo();
            if (this.isPlaceholderNodeData(cur.data)) this.markNodeAsReal(cur.data);
            cur.data.name = this.getNodeNameFromInput(ASSUMP);
            cur.data.color = ASSUMP;
            this.ensureRightmostPlaceholderNodes(this.rootData);
            this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
            if (this.resyncMorphRows()) this.renderMorphPanel();
            this.renderFlowchart(this.rootData);
            this._suppressPopupHide = false;
            if (typeof this.updateReflectionPanel === 'function') this.updateReflectionPanel(cur);
            this.hideNodeEditPopup(false);
            this.autosave();
        },

        // `_crit` as saved: criteria that still exist and have something under them.
        leanCriteriaTrees(crit) {
            if (!crit || typeof crit !== 'object') return null;
            const live = new Set((this.criteria || []).map(c => c.id));
            const out = {};
            let any = false;
            Object.entries(crit).forEach(([id, arr]) => {
                if (!live.has(id) || !Array.isArray(arr)) return;
                const lean = arr.map(leanNode).filter(Boolean);
                if (lean.length) { out[id] = lean; any = true; }
            });
            return any ? out : null;
        },

        // ----- Buttons on the selected node (script.js refreshRadialButtons) -----
        // Returns the buttons to add to the node's row (or null).
        criteriaRowButton(d) {
            if (this._critView) return { label: '↩', activate: () => this.exitCriteriaView(), fontSize: 22 };
            if (!d || !d.parent || !d.data || this.isPlaceholderNodeData(d.data)) return null;
            const data = d.data;
            // Not on the criteria themselves or what's built under them, and not on
            // the Gantt branch (its nodes follow the chart). Kanban nodes can: the
            // board's sync leaves a node's criteria alone (kanban.js).
            for (let a = d; a; a = a.parent) {
                if (a.data && (a.data._critId || a.data._critG || a.data._gantt || a.data._colViewId)) return null;
            }
            // A Kanban card node: its column history (kanban.js) - and criteria.
            const isCard = data._kanban && !/^(col|ck|row|bl):/.test(data._kanban) && data._kanban !== 'root' && typeof this.toggleKbColView === 'function';
            if (isCard && data._kbColView) return { label: '🕘', icon: '↩', title: 'Put the column history away (changes are kept)', activate: () => this.toggleKbColView(data) };
            const histBtn = isCard ? { label: '🕘', title: 'Column history: every column, with what was built under this card in each', activate: () => this.toggleKbColView(data), fontSize: 18 } : null;
            if (data._critOn) {
                return [
                    { label: '🎯', icon: '↩', title: 'Criteria mode off: put every node\'s criteria away and show their children again', activate: () => this.critModeOff() },
                    { label: '✎', title: 'Edit the list of criteria', activate: () => this.openCriteriaEditor() }
                ];
            }
            const crit = { label: '🎯', activate: () => this.criteriaButton(data), fontSize: 18 };
            return histBtn ? [crit, histBtn] : crit;
        },

        // 🎯: several nodes picked - the side-by-side view; one - its criteria in place.
        criteriaButton(data) {
            const picks = this._critPicks ? [...this._critPicks] : [];
            if (picks.length && !picks.includes(data)) picks.push(data);
            if (picks.length > 1) { this.openCriteriaView(data); return; }
            if (data._critOn) { this.critModeOff(); return; }
            if (!this.criteria || !this.criteria.length) {
                this.openCriteriaEditor(() => this.criteriaButton(data));
                return;
            }
            this._critMode = true;
            this.toggleCriteriaInline(data);
            this.updateCritModeBar();
        },

        // ----- Criteria mode -----
        // Can this node show its criteria? Real nodes only - not the criteria or
        // what's built under them, and not the Gantt branch.
        critEligible(d) {
            if (!d || !d.parent || !d.data || this.isPlaceholderNodeData(d.data)) return false;
            for (let a = d; a; a = a.parent) {
                if (a.data && (a.data._critId || a.data._critG || a.data._gantt || a.data._critTop)) return false;
            }
            return true;
        },

        // Mode on and a node clicked: it shows its criteria too, keeping its
        // edit box open.
        critAutoOn(d) {
            const host = d.data;
            this._critAutoBusy = true;
            try {
                this.pushUndo();
                host._critSaved = Array.isArray(host.children) ? host.children : [];
                host.children = this.critNodesFor(host);
                host._critOn = true;
                host._collapsed = false;
                this.renderFlowchart(this.rootData);
                const d2 = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === host);
                if (d2) {
                    if (this.nodeBeingEdited && this.nodeBeingEdited.data === host) this.nodeBeingEdited = d2;
                    this.selectNode(d2);
                    this.refreshRadialButtons();
                }
                this.autosave();
            } finally {
                this._critAutoBusy = false;
            }
        },

        critModeOff() {
            const hosts = this.critInlineHosts();
            this._critMode = false;
            const sel = this.selectedNode && this.selectedNode.data;
            if (hosts.length) {
                if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') this.hideNodeEditPopup(true);
                this.pushUndo();
                hosts.forEach(h => this.critInlineOff(h, false));
                this.renderFlowchart(this.rootData);
                this.autosave();
                const d = sel && d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === sel);
                if (d) { this.selectNode(d); this.refreshRadialButtons(); }
            }
            this.updateCritModeBar();
        },

        // A small banner while the mode is on.
        updateCritModeBar() {
            let bar = document.getElementById('crit-mode-bar');
            const on = this._critMode && !this._critView && !this._kanbanMode && !this._ganttMode;
            if (!on) { if (bar) bar.remove(); return; }
            if (bar) return;
            const panel = document.getElementById('flowchart-panel') || document.body;
            bar = el('div', { id: 'crit-mode-bar' },
                el('span', null, el('b', { text: '🎯 Criteria mode' }), ' - click nodes to show their criteria'),
                el('button', { type: 'button', text: '✎ Criteria', title: 'Add, rename, reorder or remove criteria', onclick: () => this.openCriteriaEditor() }),
                el('button', { type: 'button', class: 'primary', text: 'Turn off', title: 'Put every node\'s criteria away', onclick: () => this.critModeOff() }));
            panel.append(bar);
        },

        // Which buttons the view's own nodes keep. A criterion can take children
        // (whatever is built under it is an ordinary branch) but can't be moved,
        // deleted or given siblings; a node showing its criteria can't be given
        // a child of its own until they're put away.
        criteriaNodeLock(d) {
            if (!d || !d.data) return null;
            const data = d.data;
            const keep = ['F', '⊟', '⊞', '↩'];
            // The global criteria: the blank node holding them takes nothing; a
            // criterion takes a child (a new option); a node's copy under it
            // takes children and siblings (new options) and can be deleted.
            if (data._critG === 'g') return { keep: ['⊟', '⊞'], addChild: false };
            if (data._critG === 'c') return { keep: ['F', '⊟', '⊞'], addChild: true, sides: true };
            // A new criterion being named, beside the others.
            if (d.parent && d.parent.data && d.parent.data._critG === 'g') return { keep: ['⊟', '⊞'], addChild: false };
            if (data._critG === 'm') return { keep: ['F', '⊟', '⊞', '✕'], addChild: true, sides: true };
            if (data._critPivot) return { keep, addChild: false };
            // Column history (kanban.js): the column nodes take children, nothing else.
            if (data._colViewId) return { keep, addChild: true };
            if (data._kbColView) return { keep: null, addChild: false, sides: true, parent: true };
            if (data._critId) return { keep, addChild: true };
            if (this._critView && data._critCol) return { keep, addChild: true, sides: true };
            if (this._critView && (data._critHost !== undefined || data._critTop)) return { keep, addChild: false };
            if (!this._critView && data._critOn) return { keep: null, addChild: false, sides: true, parent: true };
            return null;
        },

        // ----- Criteria shown in place (one node at a time, in the full tree) -----
        critInlineHosts() {
            const out = [];
            const walk = (n) => {
                if (!n || typeof n !== 'object') return;
                if (n._critOn) out.push(n);
                (n.children || []).forEach(walk);
            };
            walk(this.rootData);
            return out;
        },

        critNodesFor(host) {
            if (!host._crit || typeof host._crit !== 'object') host._crit = {};
            return this.criteria.map((c) => {
                if (!Array.isArray(host._crit[c.id])) host._crit[c.id] = [];
                return { name: c.name || 'Criterion', color: this.critColorOf(c), _critId: c.id, children: host._crit[c.id] };
            });
        },

        // What's under each criterion node goes back into host._crit (and a
        // criterion renamed here renames it everywhere).
        critInlineWriteBack(host) {
            if (!host || !host._critOn) return;
            if (!host._crit || typeof host._crit !== 'object') host._crit = {};
            (host.children || []).forEach((c) => {
                if (!c || !c._critId) return;
                host._crit[c._critId] = Array.isArray(c.children) ? c.children : [];
                const crit = this.criteria.find(x => x.id === c._critId);
                const nm = plainName(c.name).trim();
                let changed = false;
                if (crit && nm && nm !== crit.name) { crit.name = nm; changed = true; }
                if (crit) { if (this.critTakeColor(crit, c)) changed = true; } else c.color = YELLOW;
                if (changed) this.critSpread(crit.id);
            });
        },

        critInlineOff(host, render = true) {
            if (!host || !host._critOn) return;
            this.critInlineWriteBack(host);
            host.children = Array.isArray(host._critSaved) ? host._critSaved : [];
            delete host._critSaved;
            delete host._critOn;
            if (render) this.renderFlowchart(this.rootData);
        },

        critInlineOffAll() {
            this.critInlineHosts().forEach(h => this.critInlineOff(h, false));
        },

        toggleCriteriaInline(host) {
            if (!host) return;
            if (!host._critOn && (!this.criteria || !this.criteria.length)) {
                this.openCriteriaEditor(() => this.toggleCriteriaInline(host));
                return;
            }
            if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') this.hideNodeEditPopup(true);
            this.pushUndo();
            if (host._critOn) {
                this.critInlineOff(host, false);
            } else {
                host._critSaved = Array.isArray(host.children) ? host.children : [];
                host.children = this.critNodesFor(host);
                host._critOn = true;
                host._collapsed = false;
            }
            this.clearCritPicks();
            this.renderFlowchart(this.rootData);
            this.autosave();
            // The node stays selected, with its buttons.
            const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === host);
            if (d) { this.selectNode(d); this.refreshRadialButtons(); }
        },

        // The criteria list changed: nodes showing theirs show the new list.
        critInlineRefresh() {
            this.critInlineHosts().forEach((h) => {
                this.critInlineWriteBack(h);
                h.children = this.critNodesFor(h);
            });
        },

        // ----- Picking several nodes (Shift + click) -----
        // The yellow outline: on the Shift-picked nodes, and on the selected node.
        paintCritPicks() {
            const picks = this._critPicks;
            if (typeof d3 === 'undefined') return;
            const sel = this.selectedNode && this.selectedNode.data;
            d3.selectAll('#flowchart g.node').classed('crit-picked', d => !!(d && d.data && (
                (picks && picks.size && picks.has(d.data)) || (sel && d.data === sel && !this.isPlaceholderNodeData(d.data)))));
        },

        clearCritPicks() {
            if (this._critPicks && this._critPicks.size) {
                this._critPicks.clear();
                this.paintCritPicks();
            }
        },

        // ----- The view -----
        criteriaHosts(hostData) {
            const picks = this._critPicks ? [...this._critPicks] : [];
            if (picks.length && !picks.includes(hostData)) picks.push(hostData);
            const hosts = picks.length > 1 ? picks : [hostData];
            // Only nodes still in the tree, in tree order.
            const order = [];
            const walk = (n) => { if (!n) return; order.push(n); (n.children || []).forEach(walk); };
            walk(this.rootData);
            return hosts.filter(h => order.includes(h)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
        },

        openCriteriaView(hostData) {
            if (this._critView || !hostData) return;
            if (!this.criteria || !this.criteria.length) {
                this.openCriteriaEditor(() => this.openCriteriaView(hostData));
                return;
            }
            this.critGlobalDetach();
            this.critInlineOffAll();
            const hosts = this.criteriaHosts(hostData);
            if (!hosts.length) return;
            if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') this.hideNodeEditPopup(true);
            if (typeof this.deselectNode === 'function') this.deselectNode();
            this._critView = {
                real: this.rootData,
                hosts,
                undo: this.undoStack,
                redo: this.redoStack,
                transform: this.transform
            };
            // Undo inside the view steps through the view's own edits.
            this.undoStack = [];
            this.redoStack = [];
            this.updateUndoRedoButtons();
            if (this._critPicks) this._critPicks.clear();
            this.renderFlowchart(this.buildCriteriaTree(), { fitView: true });
            if (typeof this.applyPendingFit === 'function') { try { this.applyPendingFit(); } catch (e) { /* fits on its own */ } }
        },

        buildCriteriaTree() {
            const v = this._critView;
            const open = function unfold(n) { if (n) { n._collapsed = false; (n.children || []).forEach(unfold); } };
            if (v.hosts.length > 1) {
                // Comparing: criterion -> the picked nodes -> what each has for it.
                const has = (h, c) => Array.isArray(h._crit && h._crit[c.id]) && h._crit[c.id].some(x => x && !this.isPlaceholderNodeData(x));
                // Every criterion holds every picked node; a criterion none of
                // them has anything for starts folded, the others unfolded.
                const crits = this.criteria.map(c => ({
                    name: c.name || 'Criterion',
                    color: this.critColorOf(c),
                    _critId: c.id,
                    _critPivot: true,
                    _collapsed: !v.hosts.some(h => has(h, c)),
                    children: v.hosts.map((h, i) => {
                        if (!h._crit || typeof h._crit !== 'object') h._crit = {};
                        if (!Array.isArray(h._crit[c.id])) h._crit[c.id] = [];
                        h._crit[c.id].forEach(open);
                        return { name: h.name, color: h.color, _critHost: i, _critCol: c.id, children: h._crit[c.id] };
                    })
                }));
                return crits.length === 1 ? crits[0] : { name: '', color: TOP_COLOR, _critTop: true, children: crits };
            }
            const copies = v.hosts.map((h, i) => ({
                name: h.name,
                color: h.color,
                _critHost: i,
                children: this.criteria.map((c) => {
                    if (!h._crit || typeof h._crit !== 'object') h._crit = {};
                    if (!Array.isArray(h._crit[c.id])) h._crit[c.id] = [];
                    // Several nodes side by side: everything unfolded.
                    if (v.hosts.length > 1) h._crit[c.id].forEach(function open(n) { if (n) { n._collapsed = false; (n.children || []).forEach(open); } });
                    return { name: c.name || 'Criterion', color: this.critColorOf(c), _critId: c.id, children: h._crit[c.id] };
                })
            }));
            return copies.length === 1 ? copies[0] : { name: '', color: TOP_COLOR, _critTop: true, children: copies };
        },

        // Puts the view's edits back into the real tree: the nodes' names and
        // colours, what's under each criterion, and criteria renamed in the view.
        critWriteBack() {
            const v = this._critView;
            if (!v) return;
            const renamed = new Map();
            const renamedHosts = new Map();
            const newHosts = [];
            const recolored = new Map();
            const recolorCrit = new Set();
            const visit = (n) => {
                if (!n || typeof n !== 'object') return;
                // Comparing: a criterion node, then one node per picked node, each
                // holding what that node has for the criterion.
                if (n._critPivot && n._critId) {
                    const crit = this.criteria.find(x => x.id === n._critId);
                    const nm = plainName(n.name).trim();
                    if (crit && nm && nm !== crit.name) { crit.name = nm; renamed.set(crit.id, nm); }
                    if (crit) { if (this.critTakeColor(crit, n)) recolorCrit.add(crit.id); } else n.color = YELLOW;
                    const sibs = n.children || [];
                    sibs.forEach((hc, idx) => {
                        if (!hc || typeof hc._critHost === 'number' || hc._critId || hc._critTop) return;
                        if (this.isPlaceholderNodeData(hc) && !(hc.name || '').trim()) return;
                        // A new option, added next to the picked nodes: it becomes
                        // one of them (a real node, put into the flowchart beside
                        // its neighbour when the view closes).
                        const node = { name: plainName(hc.name), color: hc.color || '#00a67e', children: [], _crit: {} };
                        const hostIdx = v.hosts.length;
                        v.hosts.push(node);
                        let near = null;
                        let after = true;
                        for (let j = idx - 1; j >= 0 && near === null; j--) if (sibs[j] && typeof sibs[j]._critHost === 'number') near = sibs[j]._critHost;
                        if (near === null) { after = false; for (let j = idx + 1; j < sibs.length && near === null; j++) if (sibs[j] && typeof sibs[j]._critHost === 'number') near = sibs[j]._critHost; }
                        if (!v.added) v.added = [];
                        v.added.push({ hostIdx, near, after });
                        hc._critHost = hostIdx;
                        hc._critCol = n._critId;
                        delete hc._isPlaceholder;
                        newHosts.push({ hostIdx, near, after });
                    });
                    sibs.forEach((hc) => {
                        if (!hc || typeof hc._critHost !== 'number' || !v.hosts[hc._critHost]) return;
                        const host = v.hosts[hc._critHost];
                        if (!host._crit || typeof host._crit !== 'object') host._crit = {};
                        host._crit[n._critId] = Array.isArray(hc.children) ? hc.children : [];
                        const hn = (hc.name || '').trim();
                        if (hn && plainName(hn) !== plainName(host.name)) { host.name = plainName(hc.name); renamedHosts.set(hc._critHost, host.name); }
                        // A new option takes its colour once named (it starts grey).
                        if (hc.color && hc.color !== host.color && hc.color !== this.getPlaceholderColor()) { host.color = hc.color; recolored.set(hc._critHost, hc.color); }
                    });
                    return;
                }
                if (typeof n._critHost === 'number' && v.hosts[n._critHost]) {
                    const host = v.hosts[n._critHost];
                    if ((n.name || '').trim() && plainName(n.name) !== plainName(host.name)) host.name = plainName(n.name);
                    if (n.color && !this.isPlaceholderNodeData(n)) host.color = n.color;
                    if (!host._crit || typeof host._crit !== 'object') host._crit = {};
                    (n.children || []).forEach((c) => {
                        if (!c || !c._critId) return;
                        host._crit[c._critId] = Array.isArray(c.children) ? c.children : [];
                        const crit = this.criteria.find(x => x.id === c._critId);
                        const nm = plainName(c.name).trim();
                        if (crit && nm && nm !== crit.name) { crit.name = nm; renamed.set(crit.id, nm); }
                        if (crit) { if (this.critTakeColor(crit, c)) recolorCrit.add(crit.id); } else c.color = YELLOW;
                    });
                    return;
                }
                (n.children || []).forEach(visit);
            };
            visit(this.rootData);
            // A new option shows under every criterion, next to the same neighbour.
            if (newHosts.length) {
                const pivots = [];
                const find = (n) => { if (!n) return; if (n._critPivot) pivots.push(n); (n.children || []).forEach(find); };
                find(this.rootData);
                newHosts.forEach(({ hostIdx, near, after }) => {
                    const node = v.hosts[hostIdx];
                    pivots.forEach((pn) => {
                        const kids = pn.children || (pn.children = []);
                        if (kids.some(k => k && k._critHost === hostIdx)) return;
                        if (!Array.isArray(node._crit[pn._critId])) node._crit[pn._critId] = [];
                        const copy = { name: node.name, color: node.color, _critHost: hostIdx, _critCol: pn._critId, children: node._crit[pn._critId] };
                        let at = kids.findIndex(k => k && k._critHost === near);
                        at = at < 0 ? kids.filter(k => k && typeof k._critHost === 'number').length : at + (after ? 1 : 0);
                        kids.splice(at, 0, copy);
                    });
                });
            }
            // A criterion (or, comparing, a node) renamed in one place is renamed
            // everywhere it shows.
            if (renamed.size || renamedHosts.size || recolored.size) {
                const rename = (n) => {
                    if (!n) return;
                    if (n._critId && renamed.has(n._critId)) n.name = renamed.get(n._critId);
                    if (typeof n._critHost === 'number' && renamedHosts.has(n._critHost)) n.name = renamedHosts.get(n._critHost);
                    if (typeof n._critHost === 'number' && recolored.has(n._critHost)) n.color = recolored.get(n._critHost);
                    (n.children || []).forEach(rename);
                };
                rename(this.rootData);
            }
            recolorCrit.forEach(id => this.critSpread(id));
        },

        exitCriteriaView(render = true) {
            const v = this._critView;
            if (!v) return;
            if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') {
                try { this.hideNodeEditPopup(true); } catch (e) { /* closing anyway */ }
            }
            this.critWriteBack();
            const placed = this.critPlaceNewOptions(v);
            this._critView = null;
            this.selectedNode = null;
            this.rootData = v.real;
            this.undoStack = v.undo || [];
            this.redoStack = v.redo || [];
            this.updateUndoRedoButtons();
            const banner = document.getElementById('crit-banner');
            if (banner) banner.remove();
            if (render) {
                this.transform = v.transform || this.transform;
                this.renderFlowchart(this.rootData, { keepTransform: true });
                if (placed.length) this.critFocusNode(placed[0]);
            }
            this.autosave();
        },

        // New options made in the comparison view (still there, with a name or
        // ideas): each goes into the real tree as a sibling of the picked node
        // it was added next to. Returns them.
        critPlaceNewOptions(v) {
            const out = [];
            if (!v.added || !v.added.length) return out;
            const shown = new Set();
            const walk = (n) => { if (!n) return; if (typeof n._critHost === 'number') shown.add(n._critHost); (n.children || []).forEach(walk); };
            walk(this.rootData);
            const parentOf = (target) => {
                let found = null;
                const w = (n) => {
                    if (!n || found) return;
                    const kids = n._critOn ? (n._critSaved || []) : (n.children || []);
                    if (kids.includes(target)) { found = n; return; }
                    kids.forEach(w);
                };
                w(v.real);
                return found;
            };
            v.added.forEach(({ hostIdx, near, after }) => {
                const node = v.hosts[hostIdx];
                if (!node || !shown.has(hostIdx)) return;
                const hasIdeas = Object.values(node._crit || {}).some(a => Array.isArray(a) && a.some(x => x && !this.isPlaceholderNodeData(x)));
                if (!(node.name || '').trim() && !hasIdeas) return;
                const neighbour = near !== null ? v.hosts[near] : v.hosts[0];
                const parent = neighbour && parentOf(neighbour);
                if (!parent) return;
                const field = parent._critOn ? '_critSaved' : 'children';
                const kids = parent[field] || (parent[field] = []);
                const at = kids.indexOf(neighbour);
                kids.splice(at < 0 ? kids.length : at + (after ? 1 : 0), 0, node);
                out.push(node);
            });
            return out;
        },

        // Selects a node and brings it into view.
        critFocusNode(data) {
            const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === data);
            if (!d) return;
            this.selectNode(d);
            this.refreshRadialButtons();
            const svg = d3.select('#flowchart svg');
            if (this._zoomBehavior && !svg.empty() && Number.isFinite(d.x)) {
                const w = this.flowchartPanel.clientWidth, h = this.flowchartPanel.clientHeight;
                const z = this.transform.k;
                svg.transition().duration(350).call(this._zoomBehavior.transform, d3.zoomIdentity.translate(w / 2 - d.x * z, h / 3 - d.y * z).scale(z));
            }
        },

        // In the view, the chart's own hidden top node and the empty node holding
        // the criteria (with its "+" stub) are only there to hang the tree on:
        // they and their lines aren't drawn, so the criteria are the top row.
        hideCritScaffold() {
            if (typeof d3 === 'undefined') return;
            const scaffold = (d) => !!d && (d.depth === 0 || (d.data && d.data._critTop)
                || (d.parent && d.parent.data && d.parent.data._critTop && this.isPlaceholderNodeData(d.data))
                || (d.depth === 1 && this.isPlaceholderNodeData(d.data)));
            d3.selectAll('#flowchart g.node').each(function (d) { if (scaffold(d)) this.style.display = 'none'; });
            d3.selectAll('#flowchart path.link').each(function (l) { if (l && (scaffold(l.source) || scaffold(l.target))) this.style.display = 'none'; });
        },

        updateCritBanner() {
            const v = this._critView;
            let banner = document.getElementById('crit-banner');
            // The notes' 🎯 (add the comparison) shows only while comparing.
            document.body.classList.toggle('crit-comparing', !!(v && v.hosts.length > 1));
            if (!v) { if (banner) banner.remove(); return; }
            const panel = document.getElementById('flowchart-panel') || document.body;
            if (!banner) {
                banner = el('div', { id: 'crit-banner' });
                panel.append(banner);
            }
            banner.innerHTML = '';
            const names = v.hosts.map(h => (h.name || '').trim() || '(no name)');
            banner.append(
                el('span', null, el('b', { text: '🎯 Criteria' })),
                el('span', { class: 'crit-names', title: names.join(', '), text: names.join('  ·  ') }),
                el('button', { type: 'button', text: '✎ Criteria', title: 'Add, rename, reorder or remove criteria', onclick: () => this.openCriteriaEditor() }),
                el('button', { type: 'button', class: 'primary', text: '↩ Back to flowchart', onclick: () => this.exitCriteriaView() }));
        },

        // ----- A comparison put in the notes -----
        // In the comparison view the notes' 🎯 button puts, where the cursor is,
        // a line naming the compared nodes (drawn as a bubble; a click on it opens
        // the comparison again) and under it bullets: each criterion, and what
        // each node has for it. A card whose notes have one shows it as a chip.
        insertCritComparison() {
            const v = this._critView;
            if (!v || v.hosts.length < 2) { this.showNotification('Open a comparison first (Shift + click nodes, then 🎯).'); return; }
            this.critWriteBack();
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            const editor = t && t.editor;
            if (!editor) { this.showNotification('Open a note first, with the cursor where the comparison should go.'); return; }
            const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            const names = v.hosts.map(h => plainName(h.name).trim() || '(no name)');
            const live = arr => (Array.isArray(arr) ? arr : []).filter(x => x && !this.isPlaceholderNodeData(x) && plainName(x.name).trim());
            const sub = x => `<li>${esc(plainName(x.name).trim())}${live(x.children).length ? `<ul>${live(x.children).map(sub).join('')}</ul>` : ''}</li>`;
            const html = `<p>${esc(`${CMP_MARK}Comparison: ${names.join(CMP_SEP)}`)}</p><ul>${this.criteria.map(c => `<li>${esc(c.name)}<ul>${v.hosts.map((h, i) => {
                const its = live(h._crit && h._crit[c.id]);
                return `<li>${esc(names[i])}${its.length ? `<ul>${its.map(sub).join('')}</ul>` : ': -'}</li>`;
            }).join('')}</ul></li>`).join('')}</ul><p>&nbsp;</p>`;
            try {
                editor.model.change((writer) => {
                    // On an empty checklist item (a card's notes): that line becomes the
                    // comparison, not an item above it.
                    const blk = editor.model.document.selection.getFirstPosition().parent;
                    if (blk && blk.is('element', 'heading6') && blk.isEmpty) writer.rename(blk, 'paragraph');
                    const frag = editor.data.toModel(editor.data.processor.toView(html));
                    editor.model.insertContent(frag);
                });
                editor.editing.view.focus();
                this.showNotification('Comparison added to the note - click its line to come back to it.');
            } catch (e) {
                console.error('Comparison into the notes:', e);
                this.showNotification('Could not add the comparison to this note.');
            }
        },

        critParseComparison(text) {
            const s = String(text || '');
            if (!s.startsWith(CMP_MARK)) return null;
            const names = s.slice(CMP_MARK.length).replace(/^Comparison:\s*/, '').split(CMP_SEP.trim()).map(x => x.replace(/ /g, ' ').trim()).filter(Boolean);
            return names.length > 1 ? names : null;
        },

        // Opens the comparison of the nodes with these names (from the flowchart).
        openCritComparisonByNames(names) {
            if (this._kanbanMode && typeof this.toggleKanbanMode === 'function') this.toggleKanbanMode(false);
            if (this._ganttMode && typeof this.toggleGanttMode === 'function') this.toggleGanttMode(false);
            if (this._critView) this.exitCriteriaView();
            const found = [];
            const walk = (n) => {
                if (!n || typeof n !== 'object' || n._critG || n._critId) return;
                const i = names.indexOf(plainName(n.name).trim());
                if (i >= 0 && !found[i] && n !== this.rootData) found[i] = n;
                const kids = n._critOn ? n._critSaved : n._kbColView ? n._kbColSaved : n.children;
                (Array.isArray(kids) ? kids : []).forEach(walk);
            };
            walk(this.rootData);
            const hosts = found.filter(Boolean);
            if (hosts.length < 2) {
                const miss = names.filter((n, i) => !found[i]);
                this.showNotification(`Couldn't find ${miss.map(n => `"${n}"`).join(', ')} in the flowchart (renamed or deleted?).`, 5000);
                return;
            }
            this._critPicks = new Set(hosts);
            this.openCriteriaView(hosts[0]);
        },

        // The comparisons in a card's notes, as chips (null if none).
        critComparisonsOfCard(card) {
            if (!card) return null;
            const htmls = [card.meetingNotes].concat(Object.values(card.notes || {}),
                (card.checklist || []).map(i => i.note),
                Object.values(card.colChecklists || {}).flat().map(i => i && i.note));
            const out = [];
            const seen = new Set();
            htmls.forEach((h) => {
                if (typeof h !== 'string' || !h.includes(CMP_MARK.slice(0, 2))) return;
                const doc = new DOMParser().parseFromString(`<body>${h}</body>`, 'text/html');
                doc.querySelectorAll('p').forEach((p) => {
                    const names = this.critParseComparison(p.textContent);
                    const key = names && names.join('|');
                    if (names && !seen.has(key)) { seen.add(key); out.push(names); }
                });
            });
            if (!out.length) return null;
            return el('div', { class: 'kb-cmp-chips' }, ...out.map(names => el('button', {
                type: 'button', class: 'kb-cmp-chip', text: `🎯 ${names.join(CMP_SEP)}`, title: 'Open this comparison in the flowchart',
                onclick: (e) => { e.stopPropagation(); this.openCritComparisonByNames(names); }
            })));
        },

        // ----- Editing the list -----
        openCriteriaEditor(after) {
            const old = document.getElementById('crit-popup');
            if (old) old.remove();
            const pop = el('div', { id: 'crit-popup', class: 'cs-popup crit-popup' });
            const rows = (this.criteria || []).map(c => ({ id: c.id, name: c.name, color: c.color }));
            const list = el('div');
            const close = () => { pop.remove(); document.removeEventListener('keydown', onKey, true); };
            const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
            document.addEventListener('keydown', onKey, true);
            const draw = (focusLast) => {
                list.innerHTML = '';
                rows.forEach((r, i) => {
                    const input = el('input', { class: 'cs-input', type: 'text', value: r.name, placeholder: 'Criterion' });
                    input.addEventListener('input', () => { r.name = input.value; });
                    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); rows.splice(i + 1, 0, { id: uid(), name: '' }); draw(i + 1); } });
                    list.append(el('div', { class: 'crit-row' }, el('span', { class: 'crit-dot', style: r.color === ASSUMP ? `box-shadow: 0 0 0 2px ${ASSUMP_RED};` : null }), input,
                        el('button', { class: 'cs-btn', type: 'button', text: '↑', title: 'Move up', disabled: i === 0, onclick: () => { rows.splice(i - 1, 0, rows.splice(i, 1)[0]); draw(); } }),
                        el('button', { class: 'cs-btn', type: 'button', text: '↓', title: 'Move down', disabled: i === rows.length - 1, onclick: () => { rows.splice(i + 1, 0, rows.splice(i, 1)[0]); draw(); } }),
                        el('button', { class: 'cs-btn', type: 'button', text: '✕', title: 'Remove', onclick: () => { rows.splice(i, 1); draw(); } })));
                    if (focusLast === i) setTimeout(() => input.focus(), 0);
                });
                if (!rows.length) list.append(el('p', { class: 'cs-muted cs-small', text: 'No criteria yet - add the qualities every option should be judged on.' }));
            };
            draw();
            const pughNames = [];
            (this.pughMatrices || []).forEach(m => (m.criteria || []).forEach((c) => {
                const n = (c.name || '').trim();
                if (n && !pughNames.includes(n)) pughNames.push(n);
            }));
            pop.append(
                el('div', { class: 'cs-title', text: '🎯 Criteria' }),
                el('p', { class: 'cs-muted cs-small', text: 'Every node\'s criteria view shows this same list. Enter adds the next one.' }),
                list,
                el('div', { class: 'cs-row', style: 'margin-top:6px;' },
                    el('button', { class: 'cs-btn', type: 'button', text: '+ Add criterion', onclick: () => { rows.push({ id: uid(), name: '' }); draw(rows.length - 1); } }),
                    pughNames.length ? el('button', { class: 'cs-btn', type: 'button', text: '📊 From the Pugh matrix', title: pughNames.join(', '), onclick: () => {
                        pughNames.forEach((n) => { if (!rows.some(r => r.name.trim().toLowerCase() === n.toLowerCase())) rows.push({ id: uid(), name: n }); });
                        draw();
                    } }) : null));
            const save = async () => {
                const next = rows.map(r => Object.assign({ id: r.id, name: r.name.trim() }, r.color === ASSUMP ? { color: ASSUMP } : {})).filter(r => r.name);
                const keep = new Set(next.map(r => r.id));
                const removed = (this.criteria || []).filter(c => !keep.has(c.id));
                // Removing a criterion drops what was written under it.
                if (removed.length) {
                    let used = 0;
                    const tree = this._critView ? this._critView.real : this.rootData;
                    if (this._critView) this.critWriteBack();
                    const walk = (n) => {
                        if (!n) return;
                        if (n._crit && removed.some(c => Array.isArray(n._crit[c.id]) && n._crit[c.id].some(x => x && !this.isPlaceholderNodeData(x)))) used++;
                        (n.children || []).forEach(walk);
                    };
                    walk(tree);
                    if (used && !(await this.showConfirmDialog(`Remove ${removed.map(c => `"${c.name}"`).join(', ')}? What's written under ${removed.length === 1 ? 'it' : 'them'} on ${used} node${used === 1 ? '' : 's'} goes too.`))) return;
                }
                close();
                if (this._critView) this.critWriteBack();
                // The global group's edits first, then it's built again from the new list.
                this.critGlobalDetach();
                this.critInlineHosts().forEach(h => this.critInlineWriteBack(h));
                this.criteria = next;
                try { this.syncPughCriteria(); if (typeof this.renderPughPanel === 'function') this.renderPughPanel(); } catch (e) { /* drawn next time */ }
                if (this._critView) {
                    this.renderFlowchart(this.buildCriteriaTree(), { keepTransform: true });
                } else {
                    if (this.critInlineHosts().length) this.critInlineRefresh();
                    this.renderFlowchart(this.rootData, { keepTransform: true });
                }
                this.autosave();
                if (typeof after === 'function' && next.length) after();
            };
            pop.append(el('div', { class: 'cs-row', style: 'justify-content:flex-end; margin-top:12px;' },
                el('button', { class: 'cs-btn', type: 'button', text: 'Cancel', onclick: close }),
                el('button', { class: 'cs-btn cs-primary', type: 'button', text: after ? 'Save and view' : 'Save', onclick: save })));
            document.body.append(pop);
            if (!rows.length) { rows.push({ id: uid(), name: '' }); draw(0); }
        }
    };

    // ----- The Pugh matrix uses the criteria list -----
    // Every Pugh matrix's criteria are the flowchart's criteria (same ids, so
    // scores stay put; each keeps its own weights). A criterion renamed in a
    // Pugh matrix is renamed in the list; one added or deleted there is added
    // to / deleted from the list. A flowchart whose list is empty takes its
    // criteria from the Pugh matrix the first time.
    methods.syncPughCriteria = function () {
        const mats = Array.isArray(this.pughMatrices) ? this.pughMatrices : [];
        if (!mats.length) return;
        if (!Array.isArray(this.criteria)) this.criteria = [];
        if (!this.criteria.length) {
            const src = mats.find(m => Array.isArray(m.criteria) && m.criteria.some(c => (c.name || '').trim()));
            if (src) this.criteria = src.criteria.filter(c => (c.name || '').trim()).map(c => ({ id: c.id, name: c.name.trim() }));
        }
        // The first time for this flowchart, criteria only a Pugh matrix had
        // join the list (so none disappear from it).
        if (this._pughMergedFor !== this.criteria) {
            const names = new Set(this.criteria.map(c => c.name.trim().toLowerCase()));
            const ids = new Set(this.criteria.map(c => c.id));
            mats.forEach(m => (m.criteria || []).forEach((c) => {
                const n = (c.name || '').trim();
                if (!n || ids.has(c.id) || names.has(n.toLowerCase())) return;
                this.criteria.push({ id: c.id, name: n });
                ids.add(c.id);
                names.add(n.toLowerCase());
            }));
            this._pughMergedFor = this.criteria;
            this._pughSyncedNames = null;
        }
        const seen = this._pughSyncedNames || {};
        // Names changed in a Pugh matrix since the last sync go to the list.
        mats.forEach(m => (m.criteria || []).forEach((c) => {
            const g = this.criteria.find(x => x.id === c.id);
            if (g && seen[c.id] !== undefined && c.name !== seen[c.id] && (c.name || '').trim()) g.name = c.name.trim();
        }));
        mats.forEach((m) => {
            const old = new Map((m.criteria || []).map(c => [c.id, c]));
            m.criteria = this.criteria.map(g => Object.assign({}, old.get(g.id) || { weight: 1 }, { id: g.id, name: g.name }));
        });
        const names = {};
        this.criteria.forEach((g) => { names[g.id] = g.name; });
        this._pughSyncedNames = names;
    };

    Object.assign(FlowchartViewer.prototype, methods);
    const proto = FlowchartViewer.prototype;

    const origRenderPugh = proto.renderPughPanel;
    if (origRenderPugh) {
        proto.renderPughPanel = function (...args) {
            try { this.syncPughCriteria(); } catch (e) { console.error('Pugh criteria:', e); }
            return origRenderPugh.apply(this, args);
        };
    }
    // Adding or deleting a criterion in the Pugh matrix changes the list.
    const origAddPughCrit = proto.addPughCriteria;
    if (origAddPughCrit) {
        proto.addPughCriteria = function () {
            if (!Array.isArray(this.criteria)) this.criteria = [];
            this.criteria.push({ id: uid(), name: 'New criterion' });
            this.renderPughPanel();
            this.autosave();
        };
    }
    const origDelPughCrit = proto.deletePughCriteria;
    if (origDelPughCrit) {
        proto.deletePughCriteria = function (criteriaId) {
            this.criteria = (this.criteria || []).filter(c => c.id !== criteriaId);
            return origDelPughCrit.call(this, criteriaId);
        };
    }
    const origAddNodeToPugh = proto.addNodeToPugh;
    if (origAddNodeToPugh) {
        proto.addNodeToPugh = function (kind, ...rest) {
            if (kind === 'criteria' && this.nodeBeingEdited) {
                const name = (this.nodeBeingEdited.data.name || '').replace(/\s*\(Simplify\?\)\s*$/, '').trim();
                if (!name) { this.showNotification('Name the node first.'); return; }
                if ((this.criteria || []).some(c => c.name.toLowerCase() === name.toLowerCase())) { this.showNotification(`"${name}" is already a criterion.`); return; }
                this.criteria.push({ id: uid(), name });
                this.renderPughPanel();
                this.autosave();
                this.showNotification(`Added "${name}" to the criteria.`);
                return;
            }
            return origAddNodeToPugh.call(this, kind, ...rest);
        };
    }

    // + beside a criterion that has been drawn again since it was clicked: the one
    // there now, so that the new one lands next to it.
    const origAddSibling = proto.addSiblingNode;
    proto.addSiblingNode = function (d, direction) {
        const c = d && d.data;
        if (c && c._critG === 'c' && d.parent && !(d.parent.data.children || []).includes(c)) {
            const live = d3.selectAll('#flowchart g.node').data().find(x => x && x.data._critG === 'c' && x.data._critId === c._critId);
            if (live) d = live;
        }
        return origAddSibling.call(this, d, direction);
    };

    // Every redraw: edits made in the view go back into the real tree first,
    // and the picked nodes / banner are shown again.
    const origRender = proto.renderFlowchart;
    proto.renderFlowchart = function (data, ...rest) {
        if (this._critView && data === this.rootData) this.critWriteBack();
        // The global criteria: what was done in them goes back first, then
        // they're built again (always the last of the top row).
        if (!this._critView && !this._bakPreview && data && data === this.rootData) {
            try { this.critGlobalWriteBack(); this.critGlobalBuild(); } catch (e) { console.error('Global criteria:', e); }
        }
        const r = origRender.call(this, data, ...rest);
        try { this.paintCritGlobal(); } catch (e) { /* drawn next time */ }
        // The criteria note follows (a moment later, once, not on every redraw).
        clearTimeout(this._critNoteTimer);
        this._critNoteTimer = setTimeout(() => { try { this.critUpdateNotesTab(); } catch (e) { console.error('Criteria note:', e); } }, 600);
        this.paintCritPicks();
        this.updateCritBanner();
        if (this._critView) this.hideCritScaffold();
        // The mode ends when nothing shows its criteria any more (undo, a
        // node deleted...).
        if (this._critMode && !this._critView && !this.critInlineHosts().length && !this._critAutoBusy) this._critMode = false;
        this.updateCritModeBar();
        return r;
    };

    // Saving always writes the real tree.
    // Selecting / deselecting a node moves the yellow outline.
    ['selectNode', 'deselectNode'].forEach((name) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) {
            const r = orig.apply(this, args);
            this.paintCritPicks();
            // Criteria mode: a node you clicked shows its criteria.
            const d = args[0];
            if (name === 'selectNode' && this._critMode && !this._critView && !this._critAutoBusy
                && d && d.data && d.data === this._critUserClick && !d.data._critOn && this.critEligible(d)
                && this.criteria && this.criteria.length) {
                this._critUserClick = null;
                this.critAutoOn(d);
            }
            return r;
        };
    });

    // Saving always writes the real tree: the view's stand-in swapped out, and
    // nodes showing their criteria in place saved with their real children.
    // The global criteria group out of the tree while fn runs (it's never saved,
    // exported or matched against).
    const withoutCritGroup = (app, fn) => {
        const root = app.rootData;
        const kids = root && Array.isArray(root.children) ? root.children : null;
        if (!kids || !kids.some(c => c && c._critG === 'g')) return fn();
        root.children = kids.filter(c => !(c && c._critG === 'g'));
        try { return fn(); } finally { if (app.rootData === root) root.children = kids; }
    };
    const withRealChildren = (app, fn) => {
        try { app.critGlobalWriteBack(); } catch (e) { console.error('Global criteria:', e); }
        const inner = fn;
        fn = () => withoutCritGroup(app, inner);
        const hosts = app.critInlineHosts();
        const shown = hosts.map(h => h.children);
        hosts.forEach((h) => { app.critInlineWriteBack(h); h.children = h._critSaved || []; });
        // Card nodes showing their column history (kanban.js) too.
        const ch = typeof app.kbColViewHosts === 'function' ? app.kbColViewHosts() : [];
        const chShown = ch.map(h => h.children);
        ch.forEach((h) => { app.kbColViewWriteBack(h); h.children = h._kbColSaved || []; });
        try { return fn(); } finally { hosts.forEach((h, i) => { h.children = shown[i]; }); ch.forEach((h, i) => { h.children = chShown[i]; }); }
    };
    const origExport = proto.exportAsJSON;
    proto.exportAsJSON = function (...args) {
        if (!this._critView) return withRealChildren(this, () => origExport.apply(this, args));
        this.critWriteBack();
        const shown = this.rootData;
        this.rootData = this._critView.real;
        try { return withRealChildren(this, () => origExport.apply(this, args)); } finally { this.rootData = shown; }
    };

    // The Morph matrix follows real nodes; it isn't resynced against the view.
    ['resyncMorphRows', 'relinkMorphNodeRefs'].forEach((name) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) { return (this._critView || this.critInlineHosts().length) ? false : withoutCritGroup(this, () => orig.apply(this, args)); };
    });
    // Text and AI exports leave the global criteria group out too.
    ['exportAsText', 'exportToAi', 'convertToTreeDiagram'].forEach((name) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) { return withoutCritGroup(this, () => orig.apply(this, args)); };
    });

    // The notes' 🎯: the comparison open now goes into the note.
    const origToolbar = proto.buildNotesToolbar;
    if (origToolbar) {
        proto.buildNotesToolbar = function (...args) {
            const row = origToolbar.apply(this, args);
            // (Before the undo / redo group, which stays last.)
            if (row && row.insertBefore) row.insertBefore(el('button', {
                class: 'notes-toolbar-btn nt-crit-compare', type: 'button', text: '🎯', title: 'Add this comparison to the note, where the cursor is',
                onmousedown: e => e.preventDefault(), onclick: () => this.insertCritComparison()
            }), row.querySelector('.notes-toolbar-tail'));
            return row;
        };
    }
    // A comparison's line in the notes is drawn as a bubble; a click opens it.
    let cmpRaf = 0;
    const markCmp = () => {
        cmpRaf = 0;
        document.querySelectorAll('.ck-editor__editable > p').forEach((p) => {
            const on = (p.textContent || '').startsWith(CMP_MARK);
            if (on !== p.classList.contains('crit-cmp-bubble')) p.classList.toggle('crit-cmp-bubble', on);
        });
    };
    if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(() => { if (!cmpRaf) cmpRaf = requestAnimationFrame(markCmp); })
            .observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    document.addEventListener('click', (e) => {
        const app = window.__flowchartApp;
        const p = app && e.target && e.target.closest && e.target.closest('.ck-editor__editable p.crit-cmp-bubble');
        const names = p && app.critParseComparison(p.textContent);
        if (names) app.openCritComparisonByNames(names);
    }, true);

    // A criterion's menu (or a yellow node's) has the assumption colour too.
    const origShowPopup = proto.showNodeEditPopup;
    if (origShowPopup) {
        proto.showNodeEditPopup = function (d, ...rest) {
            const r = origShowPopup.call(this, d, ...rest);
            try { this.critAssumpButton(d); } catch (e) { console.error('Assumption colour:', e); }
            return r;
        };
    }

    // Undo / redo take the options made in the global group with them.
    const cloneOpts = a => JSON.parse(JSON.stringify(Array.isArray(a) ? a : []));
    const origPushUndo = proto.pushUndo;
    if (origPushUndo) {
        proto.pushUndo = function (...args) {
            const r = origPushUndo.apply(this, args);
            const top = this.undoStack && this.undoStack[this.undoStack.length - 1];
            if (top) { top.critOptions = cloneOpts(this.criteriaOptions); top.critList = cloneOpts(this.criteria); }
            return r;
        };
    }
    [['undo', 'undoStack', 'redoStack'], ['redo', 'redoStack', 'undoStack']].forEach(([name, from, to]) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) {
            const st = this[from];
            const next = st && st[st.length - 1];
            if (!next) return orig.apply(this, args);
            try { this.critGlobalWriteBack(); } catch (e) { /* as it was */ }
            const cur = cloneOpts(this.criteriaOptions);
            // ... and the criteria themselves (added, renamed, deleted).
            const curList = cloneOpts(this.criteria);
            if (Array.isArray(next.critOptions)) this.criteriaOptions = cloneOpts(next.critOptions);
            if (Array.isArray(next.critList)) {
                this.criteria = cloneOpts(next.critList);
                // (Already matched with the Pugh matrices: their copies don't add
                // back a criterion the undo took away - syncPughCriteria.)
                this._pughMergedFor = this.criteria;
            }
            const r = orig.apply(this, args);
            const pushed = this[to] && this[to][this[to].length - 1];
            if (pushed) { pushed.critOptions = cur; pushed.critList = curList; }
            if (Array.isArray(next.critList)) {
                try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
                try { if (this._ibMode === 'morph') this.renderMorphView(); } catch (e) { /* drawn next time */ }
            }
            return r;
        };
    });

    // Opening another flowchart, a new one, the Gantt chart or the Kanban board
    // leaves the view first (saving it).
    [['loadFlowchartFromList', false], ['createNewFlowchart', false], ['toggleGanttMode', true], ['toggleKanbanMode', true]].forEach(([name, onlyWhenOpening]) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) {
            if (this._critView && (!onlyWhenOpening || args[0] !== false)) this.exitCriteriaView(false);
            // Another flowchart replaces this one: put its in-place criteria away
            // first, and criteria mode ends.
            if (!onlyWhenOpening) { this.critInlineOffAll(); this._critMode = false; try { this.critGlobalWriteBack(); } catch (e) { /* as it was */ } this._critG = null; }
            return orig.apply(this, args);
        };
    });

    // Shift + click picks nodes for the side-by-side view; a plain click on a
    // node that isn't picked starts over.
    //
    // The pick happens on mousedown, and the mousedown is kept from the page:
    // otherwise it takes focus out of the open node's edit box, whose blur
    // saves and redraws the whole chart before the button comes up - the node
    // under the mouse is replaced, no click ever arrives, and the redraw drops
    // the selected node's menu. Keeping it from the chart's pan/zoom also stops
    // a slight wobble of the mouse counting as a drag that deselects.
    document.addEventListener('mousedown', (e) => {
        const app = window.__flowchartApp;
        if (!app || app._critView || !e.shiftKey || e.button !== 0 || typeof d3 === 'undefined') return;
        const nodeEl = e.target && e.target.closest && e.target.closest('#flowchart g.node');
        if (!nodeEl || e.target.closest('.radial-add-btn-layer, .fold-arrow-btn')) return;
        const d = d3.select(nodeEl).datum();
        if (!d || !d.data) return;
        e.preventDefault();
        e.stopPropagation();
        app._critShiftDown = true;
        if (!d.parent || app.isPlaceholderNodeData(d.data)) return;
        // (Not the global criteria's own nodes.)
        for (let a = d; a; a = a.parent) if (a.data && a.data._critG) return;
        if (!app._critPicks) app._critPicks = new Set();
        const picks = app._critPicks;
        // The node already selected counts as the first pick.
        if (!picks.size && app.selectedNode && app.selectedNode.data && app.selectedNode.data !== d.data && app.selectedNode.parent) picks.add(app.selectedNode.data);
        if (picks.has(d.data)) picks.delete(d.data); else picks.add(d.data);
        app.paintCritPicks();
        // The selected node keeps its menu (for 🎯).
        if (app.selectedNode && !document.querySelector('.radial-add-btn-layer')) app.refreshRadialButtons();
        if (picks.size > 1) app.showNotification(`${picks.size} nodes picked - 🎯 on one of them shows their criteria side by side. Esc clears.`, 3500);
    }, true);
    // ... and the rest of that Shift + click goes nowhere either.
    ['pointerup', 'mouseup', 'click', 'dblclick'].forEach((type) => {
        document.addEventListener(type, (e) => {
            const app = window.__flowchartApp;
            if (!app || !app._critShiftDown) return;
            if (type === 'click' || type === 'dblclick') {
                if (type === 'click') app._critShiftDown = false;
                e.preventDefault();
                e.stopPropagation();
            } else {
                // No click comes if the mouse left the node: let go anyway.
                setTimeout(() => { app._critShiftDown = false; }, 300);
            }
        }, true);
    });

    document.addEventListener('click', (e) => {
        const app = window.__flowchartApp;
        if (!app || app._critView || typeof d3 === 'undefined') return;
        const nodeEl = e.target && e.target.closest && e.target.closest('#flowchart g.node');
        // A click on empty space in the chart lets go of the picked nodes.
        if (!nodeEl) {
            const inChart = e.target && e.target.closest && e.target.closest('#flowchart svg');
            if (inChart && !e.shiftKey && !e.target.closest('.radial-add-btn-layer, .fold-arrow-btn')) app.clearCritPicks();
            return;
        }
        if (e.target.closest('.radial-add-btn') || e.shiftKey) return;
        const d = d3.select(nodeEl).datum();
        if (!d || !d.data) return;
        app._critUserClick = d.data;
        clearTimeout(app._critUserClickTimer);
        app._critUserClickTimer = setTimeout(() => { app._critUserClick = null; }, 1500);
        const picks = app._critPicks;
        if (picks && picks.size && !picks.has(d.data)) app.clearCritPicks();
    }, true);

    // A click on a node can be lost: leaving the open node's edit box saves and
    // redraws the chart while the button is down, so the node pressed on is
    // replaced and the browser never sends the click. When that happens the
    // redrawn node is selected (and opened for editing) here instead.
    document.addEventListener('pointerdown', (e) => {
        const app = window.__flowchartApp;
        if (!app || e.button !== 0 || e.shiftKey || e.ctrlKey || typeof d3 === 'undefined') { if (app) app._downNode = null; return; }
        const n = e.target && e.target.closest && e.target.closest('#flowchart g.node');
        if (!n || e.target.closest('.fold-arrow-btn, .kb-ck-box')) { app._downNode = null; return; }
        const d = d3.select(n).datum();
        app._downNode = d && d.data ? { el: n, data: d.data, x: e.clientX, y: e.clientY } : null;
    }, true);
    document.addEventListener('pointerup', (e) => {
        const app = window.__flowchartApp;
        const dn = app && app._downNode;
        if (app) app._downNode = null;
        if (!dn || Math.hypot(e.clientX - dn.x, e.clientY - dn.y) > 10) return;
        // The redraw can come just after the button is up, before the click:
        // check a moment later whether the click arrived.
        app._clickWaiting = dn;
        setTimeout(() => {
            if (app._clickWaiting !== dn) return; // the click came
            app._clickWaiting = null;
            if (dn.el.isConnected) return;
            const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === dn.data);
            if (!d || (app.selectedNode && app.selectedNode.data === dn.data && app.nodeBeingEdited)) return;
            app.showNodeEditPopup(d);
            app.selectNode(d);
            app.refreshRadialButtons();
        }, 80);
    }, true);
    document.addEventListener('click', () => { const app = window.__flowchartApp; if (app) app._clickWaiting = null; }, true);

    // A drag or click on the chart can drop the selection without going
    // through deselectNode (script.js's pan handler): keep the outline in step.
    document.addEventListener('pointerup', (e) => {
        const app = window.__flowchartApp;
        if (!app || !e.target || !e.target.closest || !e.target.closest('#flowchart')) return;
        setTimeout(() => app.paintCritPicks(), 0);
    }, true);

    document.addEventListener('keydown', (e) => {
        const app = window.__flowchartApp;
        if (!app || e.key !== 'Escape') return;
        if (app._critPicks && app._critPicks.size) app.clearCritPicks();
    });
})();
