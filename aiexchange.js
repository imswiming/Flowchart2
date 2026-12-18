// Export to AI / Import from AI (the morph matrix's bar).
//
// Export: everything about what's open - a Kanban card's matrix (the card, its
// checklist and notes, its criteria, Pugh scores, morph rows, its flowchart
// branch) or the flowchart's own matrix - plus every flowchart's nodes, as one
// Markdown text to paste into a Claude session. It ends with how to reply: a
// `flowchart-import` JSON block of changes.
//
// Import: paste Claude's reply; the changes in its block are listed with tick
// boxes, and the ticked ones are made (one undo step in the flowchart and one
// in the matrix).
(function () {
    'use strict';
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;

    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        Object.entries(attrs || {}).forEach(([k, v]) => {
            if (v == null) return;
            if (k === 'text') n.textContent = v;
            else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v);
        });
        kids.flat().forEach(c => c != null && n.append(c));
        return n;
    };
    const uid = p => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const clean = s => String(s == null ? '' : s).replace(/(\s*\(Simplify\?\))+\s*$/, '').replace(/(\s*[🃏♠]\uFE0F?)+\s*$/u, '').replace(/\s+/g, ' ').trim();
    const key = s => clean(s).toLowerCase();
    const cell = s => clean(s).replace(/\|/g, '/');
    const kidsOf = n => [].concat(n._critSaved || [], n._kbColSaved || [], n.children || []);

    // A card note (HTML) as indented Markdown bullets and lines.
    // `ref(type, id)`: the picture's number in the export (P1, P2...), when it's included.
    const noteText = (html, pad, ref) => {
        if (!html) return [];
        const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
        const out = [];
        const img = t => t.replace(/\[\[(image|drawing):([^\]]*)\]\]/g, (m, type, id) => {
            const p = ref && ref(type, id);
            return p ? `[${type === 'drawing' ? 'drawing' : 'picture'} ${p}]` : '[picture]';
        });
        const walk = (n, depth) => {
            Array.from(n.children).forEach((c) => {
                const tag = c.tagName;
                if (tag === 'UL' || tag === 'OL') { walk(c, depth); return; }
                if (tag === 'LI') {
                    const own = Array.from(c.childNodes).filter(x => !(x.nodeType === 1 && (x.tagName === 'UL' || x.tagName === 'OL'))).map(x => x.textContent).join('').trim();
                    if (own) out.push(`${pad}${'  '.repeat(depth)}- ${img(own)}`);
                    Array.from(c.children).filter(x => x.tagName === 'UL' || x.tagName === 'OL').forEach(x => walk(x, depth + 1));
                    return;
                }
                const t = c.textContent.trim();
                if (t) out.push(`${pad}${'  '.repeat(depth)}${img(t)}`);
            });
        };
        walk(doc.body, 0);
        return out;
    };

    // A node tree as an indented outline (empty + nodes and generated groups left out).
    // `pic(node)`: the node's picture's number in the export, when it's included.
    proto.aiOutline = function (root, skipRoot, pic) {
        const lines = [];
        const tag = (n) => {
            const t = [];
            if (n._cardCritG) t.push('criteria group');
            else if (n._cardCrit) t.push('criterion');
            else if (n._cardCritL) t.push('card-only criterion');
            else if (typeof n._kanban === 'string') {
                if (n._kanban.startsWith('ck:')) t.push('checklist item');
                else if (n._kanban.startsWith('bl:')) t.push('bullet');
                else if (n._kanban.startsWith('col:')) t.push('Kanban column');
                else if (n._kanban === 'root') t.push('Kanban board');
                else if (!n._kanban.startsWith('row:')) t.push('Kanban card');
            }
            if (/^Assumption: /.test(String(n.name || ''))) t.push('assumption');
            if (n._nodePhotoUrl) { const p = pic && pic(n); t.push(`${n._nodePhotoIsDrawing ? 'drawing' : 'picture'}${p ? ` ${p}` : ''}`); }
            return t.length ? ` _(${t.join(', ')})_` : '';
        };
        const walk = (n, depth) => {
            if (!n || typeof n !== 'object' || n._critG) return;
            // An empty + node: left out, but what's under it (e.g. the blank top node every flowchart has) isn't.
            if (this.isPlaceholderNodeData(n) && !n._nodePhotoUrl) { kidsOf(n).forEach(c => walk(c, depth)); return; }
            const name = clean(n.name);
            if (name || n._nodePhotoUrl) lines.push(`${'  '.repeat(depth)}- ${name || '(no text)'}${tag(n)}`);
            kidsOf(n).forEach(c => walk(c, depth + 1));
        };
        if (skipRoot) kidsOf(root).forEach(c => walk(c, 0)); else walk(root, 0);
        return lines;
    };

    // ----- Export -----
    proto.aiExportText = function () {
        const cm = typeof this.vmCardMode === 'function' ? this.vmCardMode() : null;
        const vm = this.vmorph;
        const L = [];
        const title = (this.flowchartList && this.flowchartList[this.currentSlotIndex] && this.flowchartList[this.currentSlotIndex].title) || 'Flowchart';
        const card = cm && this.kbCard ? this.kbCard(cm.card) : null;
        // The pictures included (the card's, the matrix's and the open flowchart's),
        // numbered P1, P2... in the order the text first mentions them; one picture
        // used in several places keeps one number.
        const pics = [];
        const bySrc = new Map();
        const addPic = (src, label, drawing) => {
            if (typeof src !== 'string' || !/^(data:image\/|blob:|https?:)/.test(src)) return null;
            if (!bySrc.has(src)) { pics.push({ n: pics.length + 1, src, label: clean(label), drawing: !!drawing }); bySrc.set(src, pics.length); }
            return `P${bySrc.get(src)}`;
        };
        let noteLabel = '';
        const noteRef = (type, id) => addPic(typeof this.getNotesMediaSrc === 'function' ? this.getNotesMediaSrc(type, id) : '', noteLabel, type === 'drawing');
        const notePics = (html, pad, label) => { noteLabel = label; return noteText(html, pad, noteRef); };
        const nodePic = n => addPic(n._nodePhotoUrl, n.name, n._nodePhotoIsDrawing);
        this._aiExportPics = pics;
        L.push(`# Design project export for analysis`);
        L.push('');
        L.push(`This is an export from my flowchart / Kanban / morph matrix / Pugh matrix design tool (flowchart "${clean(title)}"${card ? `, Kanban card "${clean(card.title)}"` : ''}). Please read all of it, analyse the design problem, and think about it critically: gaps in the criteria, ideas worth adding, how the options compare, risks and assumptions, and what to do next.`);
        L.push('');
        L.push('Conventions: in the Pugh matrix the **highest score is the best** on each criterion; a higher weighted total is better. Weights multiply a criterion\'s scores (1 = normal, 0 = ignored). A criterion can instead be a **pass / fail check** (✓ / ✗, not in the totals; an option with a ✗ is out). Scores may also be given against a **datum** (a reference option, 0 everywhere): +1 better, 0 the same, -1 worse. "Card-only" criteria belong to this Kanban card; the others are shared (global).');
        L.push('');
        const GUIDE_AT = L.length; // the layout and reply guide goes here (written at the end)

        if (card) {
            const col = this.kbColumn && this.kbColumn(card.column);
            const labels = (card.labels || []).map(id => ((this.kanban.labels || []).find(l => l.id === id) || {}).name).filter(Boolean);
            L.push(`## Kanban card: ${clean(card.title)}`);
            L.push(`- Card id: \`${card.id}\``);
            if (col) L.push(`- Column: ${col.name}`);
            if (labels.length) L.push(`- Labels: ${labels.join(', ')}`);
            if (card.due) L.push(`- Due: ${card.due}`);
            if (card.blocked) L.push(`- Blocked: ${card.blockReason || 'yes'}`);
            if (card.desc && String(card.desc).trim()) { L.push('- Description:'); L.push(...notePics(card.desc, '  ', `${card.title} (description)`)); }
            L.push('');
            L.push('### Checklist (with each item\'s notes)');
            (card.checklist || []).filter(it => String(it.text || '').trim()).forEach((it) => {
                L.push(`- [${it.done ? 'x' : ' '}] ${clean(it.text)}  \`id: ${it.id}\``);
                L.push(...notePics(it.note, '    ', it.text));
            });
            L.push('');
        }

        // Criteria and their ideas.
        const crits = cm ? this.vmCardCrits(cm) : (typeof this.vmCrits === 'function' ? this.vmCrits() : (this.criteria || []));
        L.push('## Criteria');
        if (!crits.length) L.push('_(none yet)_');
        crits.forEach((c) => {
            const w = typeof this.vmWeight === 'function' ? this.vmWeight(c.id) : 1;
            L.push(`- ${clean(c.name)}${c.local ? ' _(card-only)_' : ''} - weight ×${w}  \`id: ${c.id}\``);
        });
        if (cm && this.kbFindNode) {
            const cn = this.kbFindNode(cm.card);
            const g = cn && kidsOf(cn).find(x => x && x._cardCritG);
            const withIdeas = g ? (g.children || []).filter(x => x && (x._cardCrit || x._cardCritL) && (x.children || []).some(y => y && !this.isPlaceholderNodeData(y))) : [];
            if (withIdeas.length) {
                L.push('');
                L.push('### Ideas under each criterion (this card)');
                withIdeas.forEach((x) => {
                    L.push(`- ${clean(x.name)}`);
                    (x.children || []).forEach((y) => { if (y && !this.isPlaceholderNodeData(y)) L.push(...this.aiOutline(y, false, nodePic).map(l => `  ${l}`)); });
                });
            }
        } else if (Array.isArray(this.criteriaOptions) && this.criteriaOptions.length) {
            L.push('');
            L.push('### Ideas listed under every criterion');
            this.criteriaOptions.forEach(o => L.push(`- ${clean(o.name)}`));
        }
        L.push('');

        // Pugh matrix.
        const gateTxt = (id, cid) => { const v = this.vmGatePass(id, cid); return v === true ? '✓ pass' : v === false ? '✗ fail' : '–'; };
        const scoreTxt = (id, s) => (this.vmorph && this.vmorph.datum === id ? '0 (datum)' : s === null ? '–' : this.vmorph && this.vmorph.datum && s > 0 ? `+${s}` : String(s));
        L.push('## Pugh matrix');
        if (this.vmorph && this.vmorph.datum) L.push('Scored against the **datum** (the reference option, 0 everywhere): +1 better, 0 the same, -1 worse. Higher totals are better.');
        if (this.vmorph && Array.isArray(this.vmorph.gates) && this.vmorph.gates.length) L.push('"pass/fail" rows are checks, not scores: ✓ passes, ✗ fails. They aren\'t in the totals; an option that fails one is out.');
        if (cm) {
            const items = this.vmCardRows(cm).map(r => r.item);
            if (!items.length || !crits.length) L.push('_(nothing to score yet)_');
            else {
                L.push('Columns are the card\'s checklist items; rows are the criteria.');
                L.push('');
                L.push(`| Criterion | Weight | ${items.map(i => `${cell(i.text)}${this.vmorph.datum === i.id ? ' **(datum)**' : ''}`).join(' | ')} |`);
                L.push(`|---|---|${items.map(() => '---').join('|')}|`);
                crits.forEach((c) => { L.push(`| ${cell(c.name)} | ${this.vmIsGate(c.id) ? 'pass/fail' : `×${this.vmWeight(c.id)}`} | ${items.map((i) => (this.vmIsGate(c.id) ? gateTxt(i.id, c.id) : scoreTxt(i.id, this.vmCardScore(cm, i.id, c.id)))).join(' | ')} |`); });
                const scored = crits.filter(c => !this.vmIsGate(c.id));
                const tot = items.map((i) => { let sum = 0; let n = 0; scored.forEach((c) => { const s = this.vmCardScore(cm, i.id, c.id); if (s !== null) { sum += s * this.vmWeight(c.id); n++; } }); return `${n ? `${Math.round(sum * 100) / 100}${n < scored.length ? ` (${n}/${scored.length})` : ''}` : '–'}${this.vmFailsGate(i.id) ? ' **fails a check**' : ''}`; });
                L.push(`| **Weighted total** | | ${tot.join(' | ')} |`);
            }
        } else {
            const ideas = typeof this.vmActive === 'function' ? this.vmActive() : [];
            const name = (it) => {
                if (it.picks) return `Combination: ${it.name}`;
                if (it.type === 'note') { const p = it.pic && addPic(it.pic, it.text); return `${clean(it.text) || 'Text'}${p ? ` [picture ${p}]` : ''}`; }
                const p = addPic(it.src, it.text || 'Morph matrix picture');
                return `Picture${p ? ` ${p}` : ''}${it.text ? `: ${clean(it.text)}` : ''}`;
            };
            if (!ideas.length || !crits.length) L.push('_(nothing to score yet)_');
            else {
                L.push(`| Criterion | Weight | ${ideas.map(it => `${cell(name(it))} \`${it.id}\`${this.vmorph.datum === it.id ? ' **(datum)**' : ''}`).join(' | ')} |`);
                L.push(`|---|---|${ideas.map(() => '---').join('|')}|`);
                crits.forEach((c) => { L.push(`| ${cell(c.name)} | ${this.vmIsGate(c.id) ? 'pass/fail' : `×${this.vmWeight(c.id)}`} | ${ideas.map(it => (this.vmIsGate(c.id) ? gateTxt(it.id, c.id) : scoreTxt(it.id, this.vmScore(it, c.id)))).join(' | ')} |`); });
                L.push(`| **Weighted total** | | ${ideas.map((it) => { const t = this.vmTotal(it); return `${t.n ? `${t.sum}${t.full ? '' : ` (${t.n}/${t.of})`}` : '–'}${this.vmFailsGate(it.id) ? ' **fails a check**' : ''}`; }).join(' | ')} |`);
            }
        }
        L.push('');
        // Notes written while comparing two options on a criterion.
        const cn = this.vmorph && this.vmorph.cmpNotes;
        if (cn && Object.keys(cn).length) {
            const nm = (id) => {
                if (cm) { const r = this.vmCardRows(cm).find(x => x.item.id === id); return r ? clean(r.item.text) : '(gone)'; }
                const o = this.vmorph.items.find(x => x.id === id) || (this.vmorph.combos || []).find(x => x.id === id);
                return o ? clean(o.name || o.text) || (o.type === 'note' ? 'Text' : 'Picture') : '(gone)';
            };
            L.push('### Comparison notes (written while ranking two options on a criterion)');
            Object.keys(cn).forEach((cid) => {
                const c = crits.find(x => x.id === cid);
                Object.keys(cn[cid]).forEach((k) => { const [a, b] = k.split('|'); L.push(`- **${c ? clean(c.name) : 'Criterion'}** - ${nm(a)} vs ${nm(b)}: ${clean(cn[cid][k])}`); });
            });
            L.push('');
        }

        // Morph matrix.
        if (vm && typeof this.vmRows === 'function') {
            const rows = this.vmRows();
            L.push(`## Morph matrix${cm ? ' (rows: the checklist items; ideas: the bullets in their notes)' : ' (rows: the criteria)'}`);
            if (!rows.length) L.push('_(empty)_');
            rows.forEach((r, i) => {
                const ideas = vm.items.filter(it => !it.combo && this.vmRowIndex(it) === i).sort((a, b) => a.x - b.x);
                const ideaTxt = (it) => {
                    if (it.type === 'note') { const p = it.pic && addPic(it.pic, it.text || r.name); return `"${clean(it.text)}"${it.pic ? ` (with picture${p ? ` ${p}` : ''})` : ''}`; }
                    const p = addPic(it.src, `${r.name || 'Morph row'} idea`);
                    return `picture${p ? ` ${p}` : ''}`;
                };
                L.push(`- **${clean(r.name) || '(no name)'}**${r.sub ? ' (sub-row)' : ''}: ${ideas.length ? ideas.map(ideaTxt).join('; ') : '(no ideas)'}`);
            });
            if (vm.combos && vm.combos.length) {
                L.push('');
                L.push('### Combinations');
                vm.combos.forEach((c) => {
                    const parts = c.picks.map(id => vm.items.find(x => x.id === id)).filter(Boolean).map((it) => {
                        if (it.type === 'note') return clean(it.text);
                        const p = addPic(it.src, 'Morph matrix picture');
                        return `picture${p ? ` ${p}` : ''}`;
                    });
                    L.push(`- ${clean(c.name)}: ${parts.join(' + ') || '(nothing picked)'}`);
                });
            }
            L.push('');
        }

        // The card's own branch in the flowchart.
        if (card && this.kbFindNode) {
            const cn = this.kbFindNode(card.id);
            if (cn) { L.push('## This card\'s branch in the flowchart'); L.push(...this.aiOutline(cn, false, nodePic)); L.push(''); }
        }

        // Every flowchart.
        L.push('## All flowcharts (every node)');
        (this.flowchartList || []).forEach((f, i) => {
            const live = i === this.currentSlotIndex;
            let tree = live ? this.rootData : null;
            if (!tree) { try { tree = JSON.parse(f.data || '{}').tree; } catch (e) { tree = null; } }
            L.push('');
            L.push(`### ${clean(f.title) || `Flowchart ${i + 1}`}${live ? ' (open)' : ''}`);
            // (The open flowchart's pictures are included; the others' are only mentioned.)
            const lines = tree ? this.aiOutline(tree, false, live ? nodePic : null) : [];
            L.push(...(lines.length ? lines : ['_(empty)_']));
        });
        if (!(this.flowchartList || []).length) L.push(...this.aiOutline(this.rootData, false, nodePic));
        L.push('');

        // How to answer.
        const ex = cm ? {
            version: 1, scope: 'card', card: cm.card,
            summary: 'One or two lines on what these changes are for.',
            actions: [
                { type: 'add_checklist_item', text: 'New option to explore', bullets: ['A first idea under it'] },
                { type: 'add_bullets', item: 'Existing checklist item text or id', bullets: ['Another idea'] },
                { type: 'add_idea', criterion: 'Criterion name or id (omit for every criterion)', text: 'An idea' },
                { type: 'add_local_criterion', name: 'A criterion just for this card' },
                { type: 'add_global_criterion', name: 'A criterion for every card' },
                { type: 'set_score', item: 'Checklist item text or id', criterion: 'Criterion name or id', score: 1 },
                { type: 'set_weight', criterion: 'Criterion name or id', weight: 2 },
                { type: 'add_node', parent: 'Exact name of a node in this card\'s branch', name: 'New child node' }
            ]
        } : {
            version: 1, scope: 'flowchart',
            summary: 'One or two lines on what these changes are for.',
            actions: [
                { type: 'add_global_criterion', name: 'A new criterion' },
                { type: 'add_idea', criterion: 'Criterion name or id', text: 'An idea (a text box in that morph row)' },
                { type: 'set_score', idea: 'Idea text or id', criterion: 'Criterion name or id', score: 1 },
                { type: 'set_weight', criterion: 'Criterion name or id', weight: 2 },
                { type: 'add_node', parent: 'Exact name of a node', name: 'New child node' }
            ]
        };
        const G = [];
        const many = cm ? 'this Kanban card' : 'the flowchart\'s own morph matrix';
        G.push('## How this export is laid out');
        G.push('');
        G.push('The sections below, in order:');
        if (cm) {
            G.push('1. **Kanban card** - the card I\'m working on: column, labels, description, then its **checklist**. Each checklist item is one design option; the bullets in its notes are the ideas / sub-parts of that option. Every item has an `id`.');
            G.push('2. **Criteria** - what the options are judged on, with each one\'s weight and `id`. _(card-only)_ marks criteria that belong to this card; the rest are global (shared by every card). Then the ideas listed under each criterion in this card\'s branch of the flowchart.');
            G.push('3. **Pugh matrix** - a table: one row per criterion, one column per checklist item. Each cell is a score on that criterion (**highest = best**, ties allowed, – = not scored). The last row is the weighted total (higher is better; "(n/m)" means only n of m criteria are scored).');
            G.push('4. **Comparison notes** (if any) - notes I wrote while comparing two options on a criterion.');
            G.push('5. **Morph matrix** - one row per checklist item; the ideas in each row are the bullets from that item\'s notes. **Combinations** pick one idea from several rows to make a full concept.');
            G.push('6. **This card\'s branch in the flowchart** - an indented outline of the card\'s nodes (its checklist items, their bullets, its Criteria group).');
            G.push('7. **All flowcharts** - every node of every flowchart I have, as indented outlines, for context.');
        } else {
            G.push('1. **Criteria** - what the ideas are judged on (the rows of the morph matrix), with each one\'s weight and `id`, and ideas listed under every criterion.');
            G.push('2. **Pugh matrix** - a table: one row per criterion, one column per idea (or combination), each with its `id`. Each cell is a score (**highest = best**, ties allowed, – = not scored). The last row is the weighted total (higher is better).');
            G.push('3. **Comparison notes** (if any) - notes I wrote while comparing two ideas on a criterion.');
            G.push('4. **Morph matrix** - one row per criterion with the ideas (text or pictures) in it; **combinations** pick one idea from several rows to make a full concept.');
            G.push('5. **All flowcharts** - every node of every flowchart I have, as indented outlines.');
        }
        G.push('');
        if (pics.length) {
            G.push(`**Pictures:** ${pics.length} picture${pics.length === 1 ? ' is' : 's are'} attached with this export, numbered P1 to P${pics.length}. Each one has its number and the name of the node or item it belongs to written in a bar along its top (when they come as one combined image, each tile is labelled the same way). In the text, "[picture P3]" or "_(picture P3)_" marks where picture P3 is. Look at them: they show the actual design (sketches, CAD, prototypes, reference products). Pictures in my other flowcharts aren't included; those just say "picture".`);
            G.push('');
            G.push('| Picture | Where it is |');
            G.push('|---|---|');
            pics.forEach(p => G.push(`| P${p.n} | ${cell(p.label) || '(no name)'}${p.drawing ? ' (drawing)' : ''} |`));
        } else G.push('Pictures and drawings aren\'t included; the export only says where one is.');
        G.push('');
        G.push('## How to reply');
        G.push('');
        G.push('Answer in plain language: your analysis, comparisons, risks, missing criteria, ideas and recommendations. Discuss it with me as normal.');
        G.push('');
        G.push('### Only if I ask to import changes');
        G.push('');
        G.push('**Don\'t write an import block unless I ask for one** (e.g. "give me that as an import", "make it importable", "write the import file"). When I do:');
        G.push('');
        G.push(`1. Put the changes in **exactly one** fenced code block whose language tag is \`flowchart-import\`, holding one JSON object (format below). I paste your reply (or load it as a file) into the tool's 📥 Import from AI, tick the changes I want, and they are applied to ${many}.`);
        G.push('2. If I ask for a file: put the same block (or just the JSON) in a text file such as `flowchart-reply.md` or `flowchart-reply.json`.');
        G.push('');
        G.push('### The JSON object');
        G.push('');
        G.push('| Field | Value |');
        G.push('|---|---|');
        G.push('| `version` | Always `1`. |');
        G.push(`| \`scope\` | ${cm ? `\`"card"\` (this export is for a Kanban card). |` : '`"flowchart"` (this export is for the flowchart\'s own matrix). |'}`);
        if (cm) G.push(`| \`card\` | The card id: \`"${cm.card}"\`. |`);
        G.push('| `summary` | One or two lines on what the changes are for. |');
        G.push('| `actions` | A list of changes, each an object with a `type` (below). They are applied in order. |');
        G.push('');
        G.push('### Action types');
        G.push('');
        G.push('Refer to things by their exact name as written in this export, or by their `id` (safer). Unknown types, or names that don\'t match, are skipped and reported - never guessed.');
        G.push('');
        G.push('| `type` | Fields | What it does |');
        G.push('|---|---|---|');
        if (cm) {
            G.push('| `add_checklist_item` | `text` (string), `bullets` (optional list of strings) | Adds a checklist item (a new option / morph row), with bullets in its notes. |');
            G.push('| `add_bullets` | `item` (checklist item text or id), `bullets` (list of strings) | Adds bullets (ideas) to an existing item\'s notes. Duplicates are skipped. |');
            G.push('| `add_idea` | `text`, `criterion` (optional: name or id; leave out for every criterion) | Adds an idea under the criterion in this card\'s Criteria group. |');
            G.push('| `add_local_criterion` | `name` | Adds a criterion for this card only. |');
            G.push('| `add_global_criterion` | `name` | Adds a criterion shared by every card. |');
            G.push('| `set_score` | `item` (checklist item text or id), `criterion` (name or id), `score` (number, highest = best; `null` clears) | Sets one Pugh cell. |');
        } else {
            G.push('| `add_global_criterion` | `name` | Adds a criterion (a new morph row). |');
            G.push('| `add_idea` | `criterion` (name or id), `text` | Adds a text idea to that criterion\'s morph row. |');
            G.push('| `set_score` | `idea` (idea text or id), `criterion` (name or id), `score` (number, highest = best; `null` clears) | Sets one Pugh cell. |');
        }
        G.push('| `set_weight` | `criterion` (name or id), `weight` (number ≥ 0; 1 = normal, 2 = counts double, 0 = ignored) | Sets how much a criterion counts. |');
        G.push(`| \`add_node\` | \`parent\` (exact name of an existing node${cm ? ' in this card\'s branch' : ''}), \`name\` | Adds a child node in the flowchart. |`);
        const opt = cm ? '`item` (checklist item text or id)' : '`idea` (idea text or id)';
        G.push(`| \`delete_criterion\` | \`criterion\` (name or id) | Deletes the criterion: its Pugh row, weight, scores and ideas. A global criterion goes **everywhere** (the flowchart, every card, every matrix), so only suggest that when it\'s clearly wrong or a duplicate. |`);
        G.push('| `set_criterion_kind` | `criterion` (name or id), `kind` (`"gate"` = pass / fail check, `"score"` = scored) | A pass / fail check shows ✓ / ✗ instead of a score and isn\'t in the totals; an option with a ✗ is marked as failing. Use it for hard limits (sizes, mass, standards, patents). |');
        G.push(`| \`set_gate\` | ${opt}, \`criterion\` (name or id), \`pass\` (\`true\`, \`false\`, or \`null\` to clear) | Sets one ✓ / ✗ (makes the criterion a check if it isn\'t one). |`);
        G.push(`| \`set_datum\` | ${opt} (leave it out to stop using a datum) | Makes that option the datum: 0 on every criterion, the others scored against it with \`set_score\` (+1 better, 0 the same, -1 worse; higher totals win). |`);
        G.push('| `set_pugh_mode` | `mode` (`"datum"` or `"rank"`) | `"rank"` stops using a datum; `"datum"` is set with `set_datum`. |');
        G.push('');
        G.push('Rules: valid JSON only (double quotes, no comments, no trailing commas); each action\'s names are looked up when it is applied, so an action can use a criterion or item added by an earlier one in the same list; the highest score is the best (with a datum: +1 / 0 / -1 against it), so give the best option the highest number (e.g. with three options: 3, 2, 1) and equal options the same number; only include changes you actually recommend.');
        G.push('');
        G.push('### Example');
        G.push('');
        G.push('```flowchart-import');
        G.push(JSON.stringify(ex, null, 2));
        G.push('```');
        G.push('');
        G.push('---');
        G.push('');
        L.splice(GUIDE_AT, 0, ...G);
        L.push('## Reminder');
        L.push('Reply in plain language. Only when I ask to import changes, give one `flowchart-import` block (or file) in the format described in "How to reply" at the top.');
        return L.join('\n');
    };

    const modal = (titleText) => {
        document.querySelectorAll('.ai-x-back').forEach(m => m.remove());
        const back = el('div', { class: 'ib-modal-back ai-x-back' });
        const box = el('div', { class: 'ib-modal ai-x' });
        const close = () => back.remove();
        box.append(el('div', { class: 'ib-modal-head' }, el('b', { text: titleText }), el('button', { class: 'ib-btn', type: 'button', text: '✕', title: 'Close', onclick: close })));
        back.append(box);
        back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
        document.body.append(back);
        return { box, close };
    };

    // ----- The export's pictures, each labelled with its number -----
    const loadImg = src => new Promise((res, rej) => {
        const i = new Image();
        if (!/^data:|^blob:/.test(src)) i.crossOrigin = 'anonymous';
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('picture not loaded'));
        i.src = src;
    });
    // The bar along a picture's top: "P3  Node name".
    const drawBar = (ctx, x, y, w, h, p) => {
        ctx.fillStyle = '#1d2b22';
        ctx.fillRect(x, y, w, h);
        const fs = Math.round(h * 0.56);
        ctx.font = `700 ${fs}px system-ui, "Segoe UI", Arial, sans-serif`;
        ctx.textBaseline = 'middle';
        const tag = `P${p.n}`;
        ctx.fillStyle = '#ffcc00';
        ctx.fillText(tag, x + h * 0.35, y + h / 2);
        const tx = x + h * 0.35 + ctx.measureText(tag).width + h * 0.4;
        let label = p.label || '';
        ctx.font = `600 ${fs}px system-ui, "Segoe UI", Arial, sans-serif`;
        const room = x + w - tx - h * 0.3;
        if (ctx.measureText(label).width > room) {
            while (label.length > 1 && ctx.measureText(`${label}…`).width > room) label = label.slice(0, -1);
            label += '…';
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillText(label, tx, y + h / 2);
    };
    const toBlob = (c, type, q) => new Promise(res => c.toBlob(res, type, q));
    // One picture with its bar, at most 1600px across.
    const stampPicture = async (p) => {
        const img = await loadImg(p.src);
        const s = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(360, Math.round(img.naturalWidth * s));
        const ih = Math.round(img.naturalHeight * w / Math.max(1, img.naturalWidth));
        const bar = Math.max(30, Math.round(w * 0.045));
        const c = document.createElement('canvas');
        c.width = w; c.height = ih + bar;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, bar, w, ih);
        drawBar(ctx, 0, 0, w, bar, p);
        return toBlob(c, 'image/jpeg', 0.9);
    };
    // Every picture tiled on one sheet (for one paste), each tile with its bar.
    const pictureSheet = async (list) => {
        const imgs = [];
        for (const p of list) { try { imgs.push({ p, img: await loadImg(p.src) }); } catch (e) { /* left out */ } }
        if (!imgs.length) return null;
        const cols = imgs.length === 1 ? 1 : imgs.length <= 4 ? 2 : 3;
        const tw = cols === 1 ? 1200 : cols === 2 ? 800 : 640;
        const th = Math.round(tw * 0.75);
        const bar = Math.max(30, Math.round(tw * 0.05));
        const gap = 12;
        const rows = Math.ceil(imgs.length / cols);
        const c = document.createElement('canvas');
        c.width = cols * tw + (cols + 1) * gap;
        c.height = rows * (th + bar) + (rows + 1) * gap;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#d9d9d9'; ctx.fillRect(0, 0, c.width, c.height);
        imgs.forEach(({ p, img }, i) => {
            const x = gap + (i % cols) * (tw + gap);
            const y = gap + Math.floor(i / cols) * (th + bar + gap);
            ctx.fillStyle = '#ffffff'; ctx.fillRect(x, y + bar, tw, th);
            const s = Math.min(tw / img.naturalWidth, th / img.naturalHeight);
            const w = img.naturalWidth * s; const h = img.naturalHeight * s;
            ctx.drawImage(img, x + (tw - w) / 2, y + bar + (th - h) / 2, w, h);
            drawBar(ctx, x, y, tw, bar, p);
        });
        return toBlob(c, 'image/png');
    };
    const download = (blob, name) => {
        const url = URL.createObjectURL(blob);
        const a = el('a', { href: url, download: name });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    };

    proto.aiExport = function () {
        const text = this.aiExportText();
        const pics = this._aiExportPics || [];
        const { box, close } = modal('🤖 Export to AI');
        const ta = el('textarea', { class: 'ai-x-text', readonly: 'readonly' });
        ta.value = text;
        const note = el('div', { class: 'ai-x-note', text: pics.length
            ? `Paste this into a Claude session, with its ${pics.length} picture${pics.length === 1 ? '' : 's'} (P1${pics.length > 1 ? `–P${pics.length}` : ''}, each labelled along its top; the text says where each one is). "📋 Copy all" puts the text and every picture (on one sheet) in one paste; if only the text arrives, paste "🖼 Copy pictures" too. "⬇ Download all" saves the text and each picture as its own file, to drag into the chat together. Claude's reply can come back in with 📥 Import from AI.`
            : 'Paste this into a Claude session. Its reply can come back in with 📥 Import from AI.' });
        const flash = (b, t) => { const was = b.textContent; b.textContent = t; setTimeout(() => { b.textContent = was; }, 2500); };
        let sheet = null;
        const getSheet = async () => { if (sheet === null) sheet = await pictureSheet(pics); return sheet; };
        const foot = el('div', { class: 'ib-modal-foot ai-x-foot' });
        // The text.
        const copy = el('button', { class: 'ib-btn', type: 'button', text: pics.length ? '📋 Copy text' : '📋 Copy' });
        copy.addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(text); } catch (e) { ta.select(); document.execCommand('copy'); }
            flash(copy, '✓ Copied');
        });
        const dl = el('button', { class: 'ib-btn', type: 'button', text: pics.length ? '⬇ Download all' : '⬇ Download .md' });
        dl.addEventListener('click', async () => {
            download(new Blob([text], { type: 'text/markdown' }), 'flowchart-for-ai.md');
            let missed = 0;
            for (const p of pics) {
                try { download(await stampPicture(p), `P${p.n}.jpg`); } catch (e) { missed++; }
                await new Promise(r => setTimeout(r, 250));
            }
            flash(dl, missed ? `✓ Saved (${missed} picture${missed === 1 ? '' : 's'} couldn't be read)` : '✓ Saved');
        });
        foot.append(dl);
        if (pics.length) {
            const pc = el('button', { class: 'ib-btn', type: 'button', text: '🖼 Copy pictures' });
            pc.addEventListener('click', async () => {
                try {
                    const b = await getSheet();
                    if (!b) { flash(pc, 'The pictures can\'t be read'); return; }
                    await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]);
                    flash(pc, '✓ Copied');
                } catch (e) { console.error('Copy pictures:', e); flash(pc, 'Not copied - use ⬇ Download all'); }
            });
            const all = el('button', { class: 'ib-btn ib-primary', type: 'button', text: '📋 Copy all' });
            all.addEventListener('click', async () => {
                try {
                    const b = await getSheet();
                    const item = { 'text/plain': new Blob([text], { type: 'text/plain' }) };
                    if (b) item['image/png'] = b;
                    await navigator.clipboard.write([new ClipboardItem(item)]);
                    flash(all, b ? '✓ Copied text + pictures' : '✓ Copied (text only)');
                } catch (e) {
                    console.error('Copy all:', e);
                    try { await navigator.clipboard.writeText(text); flash(all, '✓ Text copied - now 🖼 Copy pictures'); } catch (e2) { flash(all, 'Not copied'); }
                }
            });
            foot.append(copy, pc, all);
        } else {
            copy.classList.add('ib-primary');
            foot.append(copy);
        }
        foot.append(el('button', { class: 'ib-btn', type: 'button', text: 'Close', onclick: close }));
        // A strip of the pictures as they'll be sent.
        const strip = pics.length ? el('div', { class: 'ai-x-pics' }, pics.map(p => el('figure', { title: p.label }, el('img', { src: p.src, alt: `P${p.n}` }), el('figcaption', { text: `P${p.n} ${p.label}` })))) : null;
        box.append(note, strip, ta, foot);
        ta.focus();
        ta.select();
    };

    // ----- Import -----
    // The JSON from a reply: a ```flowchart-import block, else a ```json block
    // with actions, else the whole text.
    const parseReply = (text) => {
        const tries = [];
        const re = /```([\w-]*)\s*\n([\s\S]*?)```/g;
        let m;
        while ((m = re.exec(text))) tries.push({ lang: m[1].toLowerCase(), body: m[2] });
        const order = tries.filter(t => t.lang === 'flowchart-import').concat(tries.filter(t => t.lang !== 'flowchart-import'), [{ body: text }]);
        for (const t of order) {
            try {
                const j = JSON.parse(t.body.trim());
                if (j && Array.isArray(j.actions)) return j;
            } catch (e) { /* next */ }
        }
        // A reply copied from a chat loses its ``` fences: the JSON object in the
        // text that has "actions" (braces matched, strings skipped).
        for (let at = text.indexOf('{'); at >= 0; at = text.indexOf('{', at + 1)) {
            let depth = 0;
            let str = false;
            for (let i = at; i < text.length; i++) {
                const ch = text[i];
                if (str) { if (ch === '\\') i++; else if (ch === '"') str = false; continue; }
                if (ch === '"') str = true;
                else if (ch === '{') depth++;
                else if (ch === '}' && --depth === 0) {
                    try { const j = JSON.parse(text.slice(at, i + 1)); if (j && Array.isArray(j.actions)) return j; } catch (e) { /* next */ }
                    break;
                }
            }
        }
        return null;
    };

    // Text that looks like an import but doesn't parse: what's wrong, and where.
    const replyProblem = (text) => {
        const fenced = /```flowchart-import\s*\n([\s\S]*?)(```|$)/i.exec(text);
        let body = fenced ? fenced[1] : null;
        if (!body && /"actions"\s*:/.test(text)) { const at = text.indexOf('{'); if (at >= 0) body = text.slice(at, text.lastIndexOf('}') + 1); }
        if (!body || !body.trim()) return null;
        try {
            const j = JSON.parse(body.trim());
            if (!j || typeof j !== 'object') return 'The import block isn\'t a JSON object.';
            if (!Array.isArray(j.actions)) return 'The import block has no "actions" list.';
            return null;
        } catch (e) {
            const msg = String(e && e.message || e);
            const b = body.trim();
            const pos = Number((/position (\d+)/i.exec(msg) || [])[1]);
            let where = '';
            if (Number.isFinite(pos)) {
                const before = b.slice(0, pos);
                const line = before.split('\n').length;
                const col = pos - before.lastIndexOf('\n');
                const lineText = b.split('\n')[line - 1] || '';
                where = `\n\nLine ${line}, column ${col}:\n${lineText.trim().slice(0, 160)}`;
            }
            const hints = [];
            if (/[“”‘’]/.test(b)) hints.push('it has curly quotes (“ ”) - JSON needs straight quotes (")');
            if (/,\s*[}\]]/.test(b)) hints.push('there\'s a comma before a } or ]');
            if (/\/\/|\/\*/.test(b)) hints.push('it has comments, which JSON doesn\'t allow');
            if (/'[^']*'\s*:/.test(b)) hints.push('it uses single quotes for names');
            return `The import block's JSON has a syntax error: ${msg}${where}${hints.length ? `\n\nLikely: ${hints.join('; ')}.` : ''}\n\nAsk the AI to send the import block again as valid JSON.`;
        }
    };

    // What an action will do, in words (and whether it can be done here).
    proto.aiDescribe = function (a) {
        const q = s => `"${clean(s)}"`;
        switch (a && a.type) {
            case 'add_checklist_item': return `Add checklist item ${q(a.text)}${Array.isArray(a.bullets) && a.bullets.length ? ` with ${a.bullets.length} bullet${a.bullets.length === 1 ? '' : 's'}` : ''}`;
            case 'add_bullets': return `Add ${(a.bullets || []).length} bullet${(a.bullets || []).length === 1 ? '' : 's'} under ${q(a.item)}: ${(a.bullets || []).map(clean).join('; ')}`;
            case 'add_idea': return `Add idea ${q(a.text)} under ${a.criterion ? q(a.criterion) : 'every criterion'}`;
            case 'add_local_criterion': return `Add card-only criterion ${q(a.name)}`;
            case 'add_global_criterion': return `Add global criterion ${q(a.name)}`;
            case 'set_score': return `Score ${q(a.item || a.idea)} on ${q(a.criterion)}: ${a.score === null ? 'clear' : a.score}`;
            case 'set_weight': return `Weight of ${q(a.criterion)}: ×${a.weight}`;
            case 'add_node': return `Add node ${q(a.name)} under ${q(a.parent)}`;
            case 'delete_criterion': return `Delete criterion ${q(a.criterion)}${this.aiIsGlobal(a.criterion) ? ' - EVERYWHERE (flowchart, every card, every matrix)' : ''}`;
            case 'set_criterion_kind': return `Make ${q(a.criterion)} ${a.kind === 'gate' ? 'a pass / fail check' : 'a scored criterion'}`;
            case 'set_gate': return `${q(a.item || a.idea)} ${a.pass === null ? 'clear' : a.pass ? 'passes ✓' : 'fails ✗'} on ${q(a.criterion)}`;
            case 'set_datum': return a.item || a.idea ? `Make ${q(a.item || a.idea)} the datum (reference: +1 better, 0 same, -1 worse)` : 'Stop using a datum';
            case 'set_pugh_mode': return a.mode === 'datum' ? 'Score against a datum (+1 / 0 / -1)' : 'Score by rank (no datum)';
            default: return `Unknown change "${a && a.type}" (skipped)`;
        }
    };

    proto.aiImport = function () {
        const { box, close } = modal('📥 Import from AI');
        const ta = el('textarea', { class: 'ai-x-text', placeholder: 'Paste Claude\'s whole reply here (it ends with a flowchart-import block)' });
        const list = el('div', { class: 'ai-x-list' });
        const foot = el('div', { class: 'ib-modal-foot ai-x-foot' });
        let parsed = null;
        let ticks = [];
        const read = () => {
            list.textContent = '';
            foot.textContent = '';
            parsed = parseReply(ta.value || '');
            if (!parsed) {
                const bad = ta.value.trim() ? replyProblem(ta.value) : null;
                if (bad) list.append(el('div', { class: 'ai-x-warn ai-x-err', text: bad }));
                else list.append(el('div', { class: 'ai-x-note', text: ta.value.trim() ? 'No flowchart-import block found in that text.' : '' }));
                foot.append(el('button', { class: 'ib-btn', type: 'button', text: 'Close', onclick: close }));
                return;
            }
            const cm = this.vmCardMode();
            if (parsed.scope === 'card' && (!cm || (parsed.card && parsed.card !== cm.card))) {
                list.append(el('div', { class: 'ai-x-warn', text: 'These changes are for a Kanban card\'s matrix - open that card\'s morph matrix first, then import.' }));
            } else if (parsed.scope === 'flowchart' && cm) {
                list.append(el('div', { class: 'ai-x-warn', text: 'These changes are for the flowchart\'s own matrix - open it (not a card\'s) first, then import.' }));
            }
            if (parsed.summary) list.append(el('div', { class: 'ai-x-note', text: String(parsed.summary) }));
            ticks = parsed.actions.map((a) => {
                const cb = el('input', { type: 'checkbox' });
                cb.checked = true;
                list.append(el('label', { class: 'ai-x-row' }, cb, el('span', { text: this.aiDescribe(a) })));
                return cb;
            });
            const apply = el('button', { class: 'ib-btn ib-primary', type: 'button', text: `Apply ticked (${parsed.actions.length})` });
            const count = () => { apply.textContent = `Apply ticked (${ticks.filter(t => t.checked).length})`; };
            ticks.forEach(t => t.addEventListener('change', count));
            apply.addEventListener('click', () => {
                const chosen = parsed.actions.filter((a, i) => ticks[i].checked);
                const res = this.aiApply(parsed, chosen);
                close();
                this.showNotification(res.failed.length ? `Applied ${res.done} change${res.done === 1 ? '' : 's'}; ${res.failed.length} couldn't be: ${res.failed.slice(0, 3).join('; ')}${res.failed.length > 3 ? '…' : ''}` : `Applied ${res.done} change${res.done === 1 ? '' : 's'} from the AI.`);
            });
            foot.append(el('button', { class: 'ib-btn', type: 'button', text: 'Cancel', onclick: close }), apply);
        };
        ta.addEventListener('input', read);
        // Or load the reply from a file (.md, .txt, .json).
        const file = el('input', { type: 'file', accept: '.md,.txt,.json,text/*,application/json', style: 'display:none' });
        file.addEventListener('change', async () => {
            const f = file.files && file.files[0];
            if (!f) return;
            ta.value = await f.text();
            read();
        });
        const openB = el('button', { class: 'ib-btn', type: 'button', text: '📂 Open reply file…', title: 'Load Claude\'s reply from a .md, .txt or .json file' });
        openB.addEventListener('click', () => file.click());
        // The reply is taken from the clipboard (copy it in the chat, then 📥).
        const note = el('div', { class: 'ai-x-note', text: 'Reading the clipboard…' });
        const fromClip = async (asked) => {
            let text = '';
            try { text = await navigator.clipboard.readText(); } catch (e) { text = ''; }
            if (text && parseReply(text)) {
                ta.value = text;
                note.textContent = 'Taken from the clipboard; each change it suggests is listed below - untick any you don\'t want.';
                read();
            } else if (text && replyProblem(text)) {
                // An import block that doesn't parse: shown, with what's wrong.
                ta.value = text;
                note.textContent = 'Taken from the clipboard, but it can\'t be read:';
                read();
                alert(replyProblem(text));
            } else {
                note.textContent = asked && text ? 'The clipboard has no import block - copy Claude\'s whole reply (or its import block), then click 📋 again.' : 'Copy Claude\'s reply, then click 📋 From clipboard (or paste it below, or open it from a file).';
                ta.focus();
            }
        };
        const clipB = el('button', { class: 'ib-btn ib-primary', type: 'button', text: '📋 From clipboard', title: 'Take the reply you copied' });
        clipB.addEventListener('click', () => fromClip(true));
        box.append(note, el('div', { class: 'ai-x-filebar' }, clipB, openB, file), ta, list, foot);
        foot.append(el('button', { class: 'ib-btn', type: 'button', text: 'Close', onclick: close }));
        fromClip(false);
    };

    // Is this (name or id) a criterion shared by every card?
    proto.aiIsGlobal = function (s) {
        return (this.criteria || []).some(c => c.id === s || key(c.name) === key(s));
    };
    // Makes the changes. Returns { done, failed: [why] }.
    proto.aiApply = function (data, actions) {
        const cm = this.vmCardMode();
        if ((data.scope === 'card' && (!cm || (data.card && data.card !== cm.card))) || (data.scope === 'flowchart' && cm)) return { done: 0, failed: ['open the matrix these changes are for first'] };
        const vm = this.vmEnsure();
        if (typeof this.pushUndo === 'function') this.pushUndo();
        this.ibBefore('morph');
        const failed = [];
        let done = 0;
        let kbDirty = false;
        let flowDirty = false;
        const card = cm ? this.kbCard(cm.card) : null;
        const crits = () => (cm ? this.vmCardCrits(cm) : (this.vmCrits() || []));
        const findCrit = s => crits().find(c => c.id === s) || crits().find(c => key(c.name) === key(s));
        const findItem = s => card && ((card.checklist || []).find(i => i.id === s) || (card.checklist || []).find(i => key(i.text) === key(s)));
        const findIdea = s => vm.items.find(i => i.id === s) || vm.items.find(i => !i.combo && i.type === 'note' && key(i.text) === key(s)) || (vm.combos || []).find(c => c.id === s || key(c.name) === key(s));
        const bulletsHtml = list => (list && list.length ? `<ul>${list.map(b => `<li>${String(b).replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])}</li>`).join('')}</ul>` : '');
        const insertKid = (parent, node) => {
            const kids = parent.children || (parent.children = []);
            let at = kids.length;
            while (at > 0 && kids[at - 1] && this.isPlaceholderNodeData(kids[at - 1])) at--;
            kids.splice(at, 0, node);
        };
        const fail = (a, why) => failed.push(`${this.aiDescribe(a)} - ${why}`);
        actions.forEach((a) => {
            try {
                switch (a.type) {
                    case 'add_checklist_item': {
                        if (!card) { fail(a, 'not a card'); return; }
                        if (!clean(a.text)) { fail(a, 'no text'); return; }
                        if (findItem(a.text)) { fail(a, 'already there'); return; }
                        card.checklist.push({ id: uid('ck'), text: clean(a.text), done: false, note: bulletsHtml(a.bullets) });
                        kbDirty = true; done++; return;
                    }
                    case 'add_bullets': {
                        const it = findItem(a.item);
                        if (!it) { fail(a, 'no such checklist item'); return; }
                        const doc = new DOMParser().parseFromString(`<body>${it.note || ''}</body>`, 'text/html');
                        // Lines the item already has aren't added again (the same reply imported twice).
                        const have = new Set(Array.from(doc.querySelectorAll('li')).map(li => key(li.textContent)));
                        const want = (a.bullets || []).map(clean).filter(b => b && !have.has(key(b)));
                        if (!want.length) { fail(a, (a.bullets || []).length ? 'already there' : 'no bullets'); return; }
                        const add = bulletsHtml(want);
                        const ul = Array.from(doc.body.children).filter(x => x.tagName === 'UL' || x.tagName === 'OL').pop();
                        const fresh = new DOMParser().parseFromString(add, 'text/html').body.firstChild;
                        if (ul) Array.from(fresh.children).forEach(li => ul.append(li)); else doc.body.append(fresh);
                        it.note = doc.body.innerHTML;
                        kbDirty = true; done++; return;
                    }
                    case 'add_idea': {
                        const text = clean(a.text);
                        if (!text) { fail(a, 'no text'); return; }
                        if (cm) {
                            const cardNode = this.kbFindNode(cm.card);
                            const g = cardNode && this.kbCardCritGroup(cardNode);
                            if (!g) { fail(a, 'no criteria yet'); return; }
                            const targets = (g.children || []).filter(x => x && (x._cardCrit || x._cardCritL) && (!a.criterion || x._cardCrit === a.criterion || x._cardCritL === a.criterion || key(x.name) === key(a.criterion)));
                            if (!targets.length) { fail(a, 'no such criterion'); return; }
                            targets.forEach((x) => { if (!(x.children || []).some(y => y && key(y.name) === key(text))) insertKid(x, { name: text }); });
                            flowDirty = true; done++; return;
                        }
                        const c = findCrit(a.criterion);
                        if (!c) { fail(a, 'no such criterion'); return; }
                        this._vmTarget = c.id;
                        const w = Math.max(200, Math.min(420, Math.round(Math.sqrt(text.length) * 34)));
                        this.morphAddItems([{ id: uid('it'), type: 'note', text, color: '#ffffff', w, h: Math.round(w * 0.75), x: 0, y: 0 }]);
                        done++; return;
                    }
                    case 'add_local_criterion': {
                        if (!cm) { fail(a, 'not a card'); return; }
                        const name = clean(a.name);
                        const cardNode = this.kbFindNode(cm.card);
                        const g = cardNode && this.kbCardCritGroup(cardNode);
                        if (!g) { fail(a, 'add a global criterion first'); return; }
                        if (!name || findCrit(name)) { fail(a, name ? 'already there' : 'no name'); return; }
                        insertKid(g, { name, _cardCritL: uid('lc'), color: '#0c66e4', children: [] });
                        flowDirty = true; done++; return;
                    }
                    case 'add_global_criterion': {
                        const name = clean(a.name);
                        if (!name || (this.criteria || []).some(c => key(c.name) === key(name))) { fail(a, name ? 'already there' : 'no name'); return; }
                        if (!Array.isArray(this.criteria)) this.criteria = [];
                        this.criteria.push({ id: uid('cr'), name });
                        if (typeof this.vmRowAdd === 'function') this.vmRowAdd(this.criteria[this.criteria.length - 1].id);
                        try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
                        flowDirty = true; done++; return;
                    }
                    case 'set_score': {
                        const c = findCrit(a.criterion);
                        if (!c) { fail(a, 'no such criterion'); return; }
                        const n = a.score === null || a.score === '' ? null : Number(a.score);
                        if (n !== null && !Number.isFinite(n)) { fail(a, 'score isn\'t a number'); return; }
                        if (cm) {
                            const it = findItem(a.item || a.idea);
                            if (!it) { fail(a, 'no such checklist item'); return; }
                            const all = Object.assign({}, cm.cardScores);
                            const one = Object.assign({}, all[it.id]);
                            if (n === null) delete one[c.id]; else one[c.id] = n;
                            if (Object.keys(one).length) all[it.id] = one; else delete all[it.id];
                            if (Object.keys(all).length) cm.cardScores = all; else delete cm.cardScores;
                        } else {
                            const it = findIdea(a.idea || a.item);
                            if (!it) { fail(a, 'no such idea'); return; }
                            const sc = Object.assign({}, it.scores);
                            if (n === null) delete sc[c.id]; else sc[c.id] = n;
                            if (Object.keys(sc).length) it.scores = sc; else delete it.scores;
                        }
                        done++; return;
                    }
                    case 'set_weight': {
                        const c = findCrit(a.criterion);
                        const n = Number(a.weight);
                        if (!c) { fail(a, 'no such criterion'); return; }
                        if (!Number.isFinite(n) || n < 0) { fail(a, 'weight must be 0 or more'); return; }
                        const ws = Object.assign({}, vm.weights);
                        if (n === 1) delete ws[c.id]; else ws[c.id] = n;
                        if (Object.keys(ws).length) vm.weights = ws; else delete vm.weights;
                        done++; return;
                    }
                    case 'delete_criterion': {
                        const c = findCrit(a.criterion);
                        if (!c) { fail(a, 'no such criterion'); return; }
                        this.critDeleteEverywhere(c.id, true);
                        flowDirty = true; done++; return;
                    }
                    case 'set_criterion_kind': {
                        const c = findCrit(a.criterion);
                        if (!c) { fail(a, 'no such criterion'); return; }
                        if (a.kind !== 'gate' && a.kind !== 'score') { fail(a, 'kind is "gate" or "score"'); return; }
                        this.vmSetGate(c.id, a.kind === 'gate');
                        done++; return;
                    }
                    case 'set_gate': {
                        const c = findCrit(a.criterion);
                        if (!c) { fail(a, 'no such criterion'); return; }
                        const it = cm ? findItem(a.item || a.idea) : findIdea(a.idea || a.item);
                        if (!it) { fail(a, cm ? 'no such checklist item' : 'no such idea'); return; }
                        if (!this.vmIsGate(c.id)) this.vmSetGate(c.id, true);
                        this.vmSetGatePass(it.id, c.id, a.pass === null || a.pass === undefined ? null : !!a.pass);
                        done++; return;
                    }
                    case 'set_datum': {
                        if (!a.item && !a.idea) { this.vmSetDatum(null); done++; return; }
                        const it = cm ? findItem(a.item || a.idea) : findIdea(a.idea || a.item);
                        if (!it) { fail(a, cm ? 'no such checklist item' : 'no such idea'); return; }
                        this.vmSetDatum(it.id);
                        done++; return;
                    }
                    case 'set_pugh_mode': {
                        if (a.mode === 'rank') { this.vmSetDatum(null); done++; return; }
                        if (a.mode !== 'datum') { fail(a, 'mode is "datum" or "rank"'); return; }
                        // (The datum itself comes with set_datum.)
                        done++; return;
                    }
                    case 'add_node': {
                        const name = clean(a.name);
                        if (!name) { fail(a, 'no name'); return; }
                        const root = cm ? this.kbFindNode(cm.card) : this.rootData;
                        let hit = null;
                        const walk = (n) => { if (hit || !n || typeof n !== 'object') return; if (key(n.name) === key(a.parent) && !this.isPlaceholderNodeData(n)) { hit = n; return; } kidsOf(n).forEach(walk); };
                        walk(root);
                        if (!hit) { fail(a, 'no node with that name'); return; }
                        insertKid(hit, { name });
                        flowDirty = true; done++; return;
                    }
                    default: fail(a, 'unknown change');
                }
            } catch (e) {
                console.error('Import from AI:', e);
                fail(a, 'error');
            }
        });
        if (kbDirty) this.kanbanChanged();
        if (flowDirty || kbDirty) { this.renderFlowchart(this.rootData); this.autosave(); }
        if (typeof this.vmReorder === 'function' && !cm) this.vmReorder();
        this.ibChanged();
        this.renderMorphView();
        return { done, failed };
    };

    const css = document.createElement('style');
    css.textContent = `
.ai-x { width: min(820px, 94vw); }
.ai-x-text { margin: 0 14px; min-height: 240px; max-height: 50vh; resize: vertical; font: 13px/1.45 ui-monospace, Consolas, monospace; padding: 10px; border: 1px solid var(--ib-line); border-radius: 8px; background: var(--ib-surface-2, transparent); color: var(--ib-text); }
.ai-x-note { margin: 0 14px 10px; font-size: 14px; color: var(--ib-sub); }
.ai-x-pics { display: flex; gap: 8px; overflow-x: auto; margin: 0 14px 10px; padding-bottom: 4px; }
.ai-x-pics figure { flex: 0 0 auto; margin: 0; width: 110px; }
.ai-x-pics img { width: 110px; height: 80px; object-fit: cover; border-radius: 6px; border: 1px solid var(--ib-line); display: block; background: #fff; }
.ai-x-pics figcaption { font-size: 12px; color: var(--ib-sub); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
.ai-x-err { white-space: pre-wrap; font-size: 13px; }
.ai-x-warn { margin: 8px 14px; padding: 8px 10px; border-radius: 8px; background: rgba(231, 84, 128, 0.15); color: var(--ib-text); font-size: 14px; }
.ai-x-list { overflow: auto; max-height: 34vh; padding: 8px 0; }
.ai-x-row { display: flex; gap: 10px; align-items: flex-start; margin: 0 14px; padding: 6px 4px; font-size: 14px; border-bottom: 1px solid var(--ib-line); cursor: pointer; }
.ai-x-row input { margin-top: 3px; }
.ai-x-foot { gap: 8px; }
`;
    document.head.appendChild(css);
})();
