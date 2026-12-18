// Split screen: two views at once - side by side or one above the other - with
// a divider to drag between them. Each pane has a picker for its view: the
// flowchart, the Kanban board, the Gantt chart, an idea board or the morph
// matrix. The layout is remembered on this device.
//
// How it fits in: the views are still the app's usual modes (_kanbanMode,
// _ganttMode, _ibMode), so everything that redraws "the board while it shows"
// keeps working. Split screen only lets two of them be on together, moves the
// two view elements into panes inside the flowchart panel, and keeps the
// flowchart on screen when it's one of them (this._splitFlow). The keyboard,
// undo / redo and Reset view go to the pane last clicked (viewHasKeys in
// script.js). An idea board and the morph matrix share one mode, so they don't
// show together: picking one where the other is swaps the panes' views.
(function () {
    'use strict';
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;
    const KEY = 'flowchart-split';
    const KINDS = [['flow', 'Flowchart'], ['kanban', 'Kanban board'], ['gantt', 'Gantt chart'], ['board', 'Idea board'], ['morph', 'Morph matrix']];
    const VIEW_ID = { flow: 'flowchart', kanban: 'kanban-view', gantt: 'gantt-view', board: 'ib-board-view', morph: 'ib-morph-view' };
    const isKind = k => KINDS.some(([x]) => x === k);
    const isIb = k => k === 'board' || k === 'morph';
    const clash = (a, b) => a === b || (isIb(a) && isIb(b));
    const phone = () => window.matchMedia('(max-width: 600px)').matches;
    const MIN = 0.15;
    const clampPos = p => Math.min(1 - MIN, Math.max(MIN, Number.isFinite(p) ? p : 0.5));
    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        Object.entries(attrs || {}).forEach(([k, v]) => {
            if (v == null) return;
            if (k === 'class') n.className = v;
            else if (k === 'text') n.textContent = v;
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v);
        });
        kids.forEach(c => c && n.append(c));
        return n;
    };

    const loadState = () => {
        let s = null;
        try { s = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { s = null; }
        const out = { on: false, orient: 'v', pos: 0.5, views: ['flow', 'kanban'] };
        if (s && typeof s === 'object') {
            out.on = !!s.on;
            out.orient = s.orient === 'h' ? 'h' : 'v';
            out.pos = clampPos(+s.pos);
            if (Array.isArray(s.views) && s.views.length === 2 && s.views.every(isKind) && !clash(s.views[0], s.views[1])) out.views = s.views.slice();
        }
        return out;
    };

    // Which views are on (the flowchart counts as on whenever it isn't hidden).
    const modeOn = (app, k) => (k === 'kanban' ? !!app._kanbanMode : k === 'gantt' ? !!app._ganttMode : isIb(k) ? app._ibMode === k : true);
    const singleKind = app => (app._kanbanMode ? 'kanban' : app._ganttMode ? 'gantt' : app._ibMode || 'flow');

    Object.assign(proto, {
        setupSplitView() {
            this._split = loadState();
            this._splitFocus = 1;
            this._splitPanel = document.getElementById('flowchart-panel');
            const panel = this._splitPanel;
            if (!panel) return;
            const btn = document.getElementById('top-split-btn');
            if (btn) btn.addEventListener('click', () => this.toggleSplitView());
            // The panes (empty until split screen is on).
            const pane = (i) => {
                const select = el('select', { class: 'split-pick', title: 'The view in this pane', 'aria-label': i ? 'Second pane view' : 'First pane view' });
                KINDS.forEach(([k, name]) => select.append(el('option', { value: k, text: name })));
                select.addEventListener('change', () => this.splitSetView(i, select.value));
                const bar = el('div', { class: 'split-bar' }, select);
                if (i === 0) {
                    bar.append(
                        el('button', { class: 'split-mini split-orient', type: 'button', onclick: () => this.splitSetOrient(this._split.orient === 'v' ? 'h' : 'v') }),
                        el('button', { class: 'split-mini', type: 'button', text: '⇄', title: 'Swap the two views', onclick: () => this.splitSwap() }));
                } else {
                    bar.append(el('span', { class: 'split-gap' }),
                        el('button', { class: 'split-mini split-close', type: 'button', text: '✕', title: 'One view again (keeps the first pane\'s)', onclick: () => this.toggleSplitView(false) }));
                }
                const body = el('div', { class: 'split-body' });
                const p = el('div', { class: `split-pane sp-${i ? 'b' : 'a'}` }, bar, body);
                // The pane clicked (or tapped, or tabbed into) gets the keyboard.
                p.addEventListener('pointerdown', () => this.splitFocusPane(i), true);
                p.addEventListener('focusin', () => this.splitFocusPane(i));
                return { p, body, select };
            };
            this._splitPanes = [pane(0), pane(1)];
            const divider = el('div', { class: 'split-divider', role: 'separator', title: 'Drag to resize - double-click for half and half' });
            this.splitDividerDrag(divider);
            this._splitWrap = el('div', { id: 'split-wrap' }, this._splitPanes[0].p, divider, this._splitPanes[1].p);
            panel.insertBefore(this._splitWrap, panel.firstElementChild);
            // The flowchart is drawn to its pane's size: drawn again when that changes.
            if (window.ResizeObserver) {
                const ro = new ResizeObserver(() => this.splitFlowResized());
                this._splitPanes.forEach(x => ro.observe(x.body));
            }
            let wasPhone = phone();
            window.addEventListener('resize', () => {
                if (phone() === wasPhone) return;
                wasPhone = phone();
                if (this._split.on) this.splitApply();
            });
            if (this._split.on) this.splitApply();
            this.splitButtons();
        },

        saveSplit() {
            const s = this._split;
            try { localStorage.setItem(KEY, JSON.stringify({ on: s.on, orient: s.orient, pos: Math.round(s.pos * 1000) / 1000, views: s.views })); } catch (e) { /* not saved */ }
        },

        toggleSplitView(on) {
            const s = this._split;
            if (!s) return;
            const want = on === undefined ? !s.on : !!on;
            if (want === s.on) return;
            if (want) {
                // The view showing now goes in the first pane; the second keeps the
                // view it had last time (the flowchart, if that's the first one now).
                const cur = singleKind(this);
                let other = s.views[1] !== cur && !clash(cur, s.views[1]) ? s.views[1] : s.views[0];
                if (clash(cur, other)) other = cur === 'flow' ? 'kanban' : 'flow';
                s.views = [cur, other];
                this._splitFocus = 0;
            }
            s.on = want;
            this.saveSplit();
            this.splitApply();
        },

        splitSetOrient(o) {
            this._split.orient = o === 'h' ? 'h' : 'v';
            // (A different shape: the flowchart fitted to it again.)
            this._splitFit = true;
            this.saveSplit();
            this.splitApply();
        },

        splitSwap() {
            const s = this._split;
            s.views = [s.views[1], s.views[0]];
            this._splitFocus = 1 - this._splitFocus;
            this.saveSplit();
            this.splitApply();
        },

        // A pane's picker: that view in it. The other pane's view if it is there
        // already (or it can't show beside it): the two swap.
        splitSetView(i, kind) {
            const s = this._split;
            if (!isKind(kind) || s.views[i] === kind) { this.splitApply(); return; }
            const old = s.views[i];
            s.views[i] = kind;
            if (clash(kind, s.views[1 - i])) s.views[1 - i] = old;
            this._splitFocus = i;
            this.saveSplit();
            this.splitApply();
        },

        splitFocusPane(i) {
            if (!this._splitOn || this._splitFocus === i) return;
            this._splitFocus = i;
            this._splitFocusKind = this._split.views[i];
            // A node left selected in the flowchart: not deleted or edited by keys
            // meant for the other view (as when switching to it).
            if (this._splitFocusKind !== 'flow' && this.selectedNode && typeof this.deselectNode === 'function' && !this.nodeBeingEdited) {
                this.deselectNode();
                this.selectedNode = null;
            }
            this.splitMarkFocus();
            this.updateUndoRedoButtons();
        },
        splitFocusOther() { if (this._splitOn) this.splitFocusPane(1 - this._splitFocus); },

        splitMarkFocus() {
            (this._splitPanes || []).forEach((x, i) => x.p.classList.toggle('focus', !!this._splitOn && i === this._splitFocus));
        },

        // Puts the panes, the views and the modes in line with this._split.
        splitApply() {
            const s = this._split;
            const panel = this._splitPanel;
            if (!s || !panel || !this._splitPanes) return;
            const active = s.on && !window.matchMedia('(max-width: 600px)').matches;
            const body = document.body;
            const viewEl = k => document.getElementById(VIEW_ID[k]);
            const homeAll = () => Object.values(VIEW_ID).forEach((id) => {
                const v = document.getElementById(id);
                if (v && v.parentNode !== panel) panel.insertBefore(v, this._splitWrap);
            });
            const flowWasIn = this._splitOn && this._splitFlow ? this._splitPanes.findIndex(x => x.body.contains(viewEl('flow'))) : -1;
            if (!active) {
                if (!this._splitOn) { this.splitButtons(); return; }
                this._splitOn = false;
                this._splitFlow = false;
                this._splitFocusKind = null;
                homeAll();
                this.flowchartPanel = panel;
                body.classList.remove('split-on', 'split-v', 'split-h', 'split-flow');
                this.splitMarkFocus();
                // One view: the first pane's, the usual way.
                const k = s.views[0];
                if (k === 'flow') {
                    if (this._kanbanMode) this.toggleKanbanMode(false, true);
                    if (this._ganttMode) this.toggleGanttMode(false);
                    if (this._ibMode) this.toggleIdeaView(this._ibMode, false, true);
                } else if (k === 'kanban') this.toggleKanbanMode(true);
                else if (k === 'gantt') this.toggleGanttMode(true);
                else this.toggleIdeaView(k, true);
                this.splitRelabel();
                if (k === 'flow' && this.rootData) { this._zoomBehavior = null; this.renderFlowchart(this.rootData, { fitView: true }); }
                else this.splitRedraw(k);
                this.updateUndoRedoButtons();
                this.splitButtons();
                return;
            }
            const first = !this._splitOn;
            // The two views into their panes (the others back where they live, hidden).
            homeAll();
            s.views.forEach((k, i) => { const v = viewEl(k); if (v) this._splitPanes[i].body.append(v); });
            this._splitOn = true;
            this._splitFlow = s.views.includes('flow');
            const flowAt = s.views.indexOf('flow');
            this.flowchartPanel = this._splitFlow ? this._splitPanes[flowAt].body : panel;
            body.classList.add('split-on');
            body.classList.toggle('split-v', s.orient === 'v');
            body.classList.toggle('split-h', s.orient === 'h');
            body.classList.toggle('split-flow', this._splitFlow);
            this._splitWrap.style.setProperty('--split-pos', `${(s.pos * 100).toFixed(2)}%`);
            this._splitFocus = this._splitFocus === 0 ? 0 : 1;
            this._splitFocusKind = s.views[this._splitFocus];
            // The modes: the ones not in a pane off, then the ones in a pane on.
            this._splitApplying = true;
            try {
                if (this._kanbanMode && !s.views.includes('kanban')) this.toggleKanbanMode(false, true);
                if (this._ganttMode && !s.views.includes('gantt')) this.toggleGanttMode(false);
                if (this._ibMode && !s.views.includes(this._ibMode)) this.toggleIdeaView(this._ibMode, false, true);
                s.views.forEach((k) => {
                    if (modeOn(this, k)) return;
                    if (k === 'kanban') this.toggleKanbanMode(true);
                    else if (k === 'gantt') this.toggleGanttMode(true);
                    else if (isIb(k)) this.toggleIdeaView(k, true);
                });
            } finally {
                this._splitApplying = false;
            }
            // Drawn to the new sizes. The flowchart is fitted to its pane when it
            // has just come into one.
            if (this._splitFlow && this.rootData) {
                if (first || flowWasIn !== flowAt || this._splitFit) { this._zoomBehavior = null; this.renderFlowchart(this.rootData, { fitView: true }); }
                else this.renderFlowchart(this.rootData);
                this._splitFlowSize = this.splitFlowSize();
            }
            this._splitFit = false;
            s.views.forEach(k => this.splitRedraw(k));
            this._splitPanes.forEach((x, i) => {
                x.select.value = s.views[i];
                Array.from(x.select.options).forEach((o) => {
                    const other = s.views[1 - i];
                    o.title = o.value === other ? 'Showing in the other pane - picking it swaps the two' : (clash(o.value, other) ? 'An idea board and the morph matrix don\'t show together - picking it swaps the two' : '');
                });
            });
            const orient = this._splitPanes[0].p.querySelector('.split-orient');
            if (orient) {
                orient.textContent = s.orient === 'v' ? '⇅' : '⇆';
                orient.title = s.orient === 'v' ? 'One above the other' : 'Side by side';
            }
            this.splitMarkFocus();
            this.splitRelabel();
            this.updateUndoRedoButtons();
            this.splitButtons();
        },

        // A view drawn again (its size or its neighbour changed).
        splitRedraw(k) {
            try {
                if (k === 'kanban' && this._kanbanMode && typeof this.renderKanban === 'function') this.renderKanban();
                else if (k === 'gantt' && this._ganttMode && typeof this.renderGantt === 'function') this.renderGantt();
                else if (isIb(k) && this._ibMode === k && typeof this.renderIdeaView === 'function') this.renderIdeaView();
            } catch (e) { console.error('Split screen:', e); }
        },

        splitFlowSize() {
            const b = this._splitFlow && this.flowchartPanel;
            return b ? `${b.clientWidth}x${b.clientHeight}` : '';
        },
        splitFlowResized() {
            if (!this._splitOn || !this._splitFlow) return;
            clearTimeout(this._splitResizeTimer);
            this._splitResizeTimer = setTimeout(() => {
                const now = this.splitFlowSize();
                if (!now || now === this._splitFlowSize || !this.rootData || this.nodeBeingEdited) return;
                this._splitFlowSize = now;
                this.renderFlowchart(this.rootData);
            }, 120);
        },

        splitDividerDrag(div) {
            let drag = null;
            const at = (e) => {
                const r = this._splitWrap.getBoundingClientRect();
                const p = this._split.orient === 'v' ? (e.clientX - r.left) / (r.width || 1) : (e.clientY - r.top) / (r.height || 1);
                return clampPos(p);
            };
            div.addEventListener('pointerdown', (e) => {
                if (e.button !== undefined && e.button !== 0) return;
                e.preventDefault();
                drag = { id: e.pointerId };
                try { div.setPointerCapture(e.pointerId); } catch (err) { /* still follows the moves */ }
                div.classList.add('dragging');
                document.body.classList.add('split-dragging');
            });
            div.addEventListener('pointermove', (e) => {
                if (!drag || e.pointerId !== drag.id) return;
                this._split.pos = at(e);
                this._splitWrap.style.setProperty('--split-pos', `${(this._split.pos * 100).toFixed(2)}%`);
            });
            const end = (e) => {
                if (!drag || e.pointerId !== drag.id) return;
                drag = null;
                div.classList.remove('dragging');
                document.body.classList.remove('split-dragging');
                this.saveSplit();
            };
            div.addEventListener('pointerup', end);
            div.addEventListener('pointercancel', end);
            div.addEventListener('dblclick', () => {
                this._split.pos = 0.5;
                this._splitWrap.style.setProperty('--split-pos', '50%');
                this.saveSplit();
            });
        },

        // The view buttons keep their own icons while split screen is on (not
        // "back to the flowchart"), the ones on screen marked.
        splitRelabel() {
            const on = !!this._splitOn;
            const views = on ? this._split.views : [];
            const set = (sel, topId, kind, icon, label, title) => {
                const mine = on ? false : modeOn(this, kind) && kind !== 'flow';
                document.querySelectorAll(sel).forEach((b) => { if (mine) window.flowIconLabel(b, 'Flowchart'); else window.viewIconLabel(b, kind, label); });
                const top = document.getElementById(topId);
                if (top) {
                    if (mine) window.flowIconLabel(top, ''); else top.textContent = icon;
                    top.title = mine ? 'Back to the flowchart' : (on && views.includes(kind) ? `${title} (in split screen)` : title);
                    top.classList.toggle('split-shown', on && views.includes(kind));
                }
            };
            set('#gantt-btn, #hamburger-gantt', 'top-gantt-btn', 'gantt', '📅', 'Gantt', 'Gantt chart');
            set('#kanban-btn, #hamburger-kanban', 'top-kanban-btn', 'kanban', '📋', 'Kanban', 'Kanban board');
            set('#board-btn, #hamburger-board', 'top-board-btn', 'board', '🖼', 'Board', 'Idea boards');
            set('#vmorph-btn, #hamburger-vmorph', 'top-vmorph-btn', 'morph', '🧩', 'Morph', 'Visual morph matrix');
        },

        splitButtons() {
            const b = document.getElementById('top-split-btn');
            if (!b) return;
            const on = !!(this._split && this._split.on);
            b.classList.toggle('on', on);
            b.title = on ? 'Split screen: back to one view' : 'Split screen: two views at once (e.g. the flowchart beside the Kanban board)';
        },
    });

    // Opening or leaving a view while split screen is on: a view already in a
    // pane just gets the keyboard; another one goes in the pane last clicked (or
    // beside the flowchart, if that's the flowchart's pane). Leaving a view goes
    // to the flowchart's pane, or puts the flowchart in its place. While the
    // panes are being set up (_splitApplying) only the changes that set-up asks
    // for go through - the views' own "opening this one leaves that one" don't.
    const route = (app, kind, want, orig, args) => {
        const s = app._split;
        const shown = s.views.includes(kind);
        const cur = modeOn(app, kind);
        if (app._splitApplying) {
            const to = want === undefined ? !cur : want;
            if (to !== cur && to === shown) return orig.apply(app, args);
            return undefined;
        }
        if (want === false) {
            if (!shown) return undefined;
            const f = s.views.indexOf('flow');
            if (f >= 0) app.splitFocusPane(f); else app.splitSetView(s.views.indexOf(kind), 'flow');
            return undefined;
        }
        if (shown) {
            app.splitFocusPane(s.views.indexOf(kind));
            app.splitRedraw(kind);
            return undefined;
        }
        let i = app._splitFocus;
        if (s.views[i] === 'flow' && s.views[1 - i] !== 'flow') i = 1 - i;
        app.splitSetView(i, kind);
        return undefined;
    };
    [['toggleKanbanMode', 'kanban'], ['toggleGanttMode', 'gantt']].forEach(([name, kind]) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) {
            if (!this._splitOn) return orig.apply(this, args);
            return route(this, kind, args[0] === undefined ? undefined : !!args[0], orig, args);
        };
    });
    const origIdea = proto.toggleIdeaView;
    if (origIdea) {
        proto.toggleIdeaView = function (...args) {
            if (!this._splitOn) return origIdea.apply(this, args);
            const kind = args[0];
            if (!isIb(kind)) return undefined;
            // (Its "on" means: this one instead of the other idea view, if that shows.)
            let want = args[1] === undefined ? undefined : !!args[1];
            if (this._splitApplying && want === undefined) want = this._ibMode !== kind;
            return route(this, kind, want, origIdea, args);
        };
    }

    // The flowchart and the idea views follow each other's edits while both
    // show (the Kanban board and the Gantt chart already do, through their
    // branches of the flowchart).
    const origRender = proto.renderFlowchart;
    proto.renderFlowchart = function (...args) {
        const r = origRender.apply(this, args);
        if (this._splitOn && this._ibMode && this._split.views.includes(this._ibMode) && !this._splitFromIb) {
            clearTimeout(this._splitIbTimer);
            this._splitIbTimer = setTimeout(() => {
                if (!this._splitOn || !this._ibMode) return;
                // Not under someone typing or dragging there.
                const v = document.getElementById(VIEW_ID[this._ibMode]);
                const a = document.activeElement;
                if (v && a && v.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return;
                this._splitIbRendering = true;
                try { this.renderIdeaView(); } finally { this._splitIbRendering = false; }
            }, 200);
        }
        return r;
    };
    ['ibChanged', 'vmCritWriteBack'].forEach((name) => {
        const orig = proto[name];
        if (!orig) return;
        proto[name] = function (...args) {
            const r = orig.apply(this, args);
            if (this._splitOn && this._splitFlow && !this._splitIbRendering) {
                clearTimeout(this._splitFlowTimer);
                this._splitFlowTimer = setTimeout(() => {
                    if (!this._splitOn || !this._splitFlow || !this.rootData || this.nodeBeingEdited) return;
                    this._splitFromIb = true;
                    try { this.renderFlowchart(this.rootData); } finally { this._splitFromIb = false; }
                }, 150);
            }
            return r;
        };
    });

    // Started once the app and its views exist (the idea views are set up last),
    // after the views' own "open it again" from last time.
    const start = () => {
        const app = window.__flowchartApp;
        if (!app || !app._ibStarted) { setTimeout(start, 50); return; }
        if (app._splitStarted) return;
        app._splitStarted = true;
        setTimeout(() => app.setupSplitView(), 30);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 0));
    else setTimeout(start, 0);
})();

// The view buttons F Flowchart, K Kanban, M Morph, B Boards (and N Notes,
// only while Notes is hidden) sit at the bottom of the toolbar on the right,
// shown as letters (splitview.css).
//
// Sticky parents: on the flowchart, the parents of the top node on screen that
// are scrolled off show as a chain at the top, hanging just right of that
// node's line - its parent first, then on up the tree to the right, joined by
// lines. Clicking one brings it into view.
(function () {
    const IDS = ['top-flow-btn', 'top-kanban-btn', 'top-vmorph-btn', 'top-board-btn', 'top-gantt-btn', 'top-notes-btn']; // (Gantt under the idea Boards)
    let chain = null;
    const appOf = () => window.__flowApp || window.__flowchartApp;
    // A node's box and the line into it, by its data: looked up in a table (a search of
    // every node for each one, many times a frame, made panning lag), the table made
    // again when the chart is drawn again.
    const els = { nodes: new Map(), links: new Map(), fresh: false };
    const fillEls = () => {
        // (Once a draw at most: one with no line - the top node - is simply not there.)
        if (els.fresh) return;
        els.fresh = true;
        els.nodes = new Map();
        els.links = new Map();
        document.querySelectorAll('#flowchart g.node').forEach((e) => { if (e.__data__) els.nodes.set(e.__data__, e); });
        document.querySelectorAll('#flowchart .link').forEach((e) => { const l = e.__data__; if (l && l.target) els.links.set(l.target, e); });
    };
    const nodeEl = (d) => {
        if (!d) return null;
        let e = els.nodes.get(d);
        if (!e || !e.isConnected || e.__data__ !== d) { fillEls(); e = els.nodes.get(d); }
        return e || null;
    };
    const linkEl = (d) => {
        if (!d) return null;
        let e = els.links.get(d);
        if (!e || !e.isConnected || !e.__data__ || e.__data__.target !== d) { fillEls(); e = els.links.get(d); }
        return e || null;
    };
    const shown = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
    };
    // F: back to the flowchart from whichever view is open.
    let flowEl = null;
    const flowBtn = () => {
        let f = flowEl || document.getElementById('top-flow-btn');
        if (f) return (flowEl = f);
        f = document.createElement('div');
        f.className = 'zoom-btn';
        f.id = 'top-flow-btn';
        f.title = 'Flowchart';
        f.setAttribute('role', 'button');
        f.addEventListener('click', () => {
            const app = appOf();
            if (!app) return;
            try {
                if (app._kanbanMode && typeof app.toggleKanbanMode === 'function') app.toggleKanbanMode(false);
                if (app._ganttMode && typeof app.toggleGanttMode === 'function') app.toggleGanttMode(false);
                if (app._ibMode && typeof app.toggleIdeaView === 'function') app.toggleIdeaView(app._ibMode, false);
            } catch (e) { console.error('Back to the flowchart:', e); }
        });
        flowEl = f;
        return f;
    };
    const place = () => {
        flowBtn();
        // In a group of their own at the bottom right, beside the toolbar's column.
        const zc = document.querySelector('.zoom-controls');
        let bar = document.getElementById('view-letter-bar');
        if (!bar && zc && zc.parentElement) {
            bar = document.createElement('div');
            bar.id = 'view-letter-bar';
            zc.parentElement.appendChild(bar);
        }
        if (bar && zc && bar.parentElement !== zc.parentElement) zc.parentElement.appendChild(bar);
        if (bar) {
            // In order (moved only when out of place).
            const btns = IDS.map(id => (id === 'top-flow-btn' ? flowBtn() : document.getElementById(id))).filter(Boolean);
            const tail = Array.from(bar.children).slice(-btns.length);
            if (btns.some((b, i) => tail[i] !== b)) btns.forEach(b => bar.appendChild(b));
        }
        // N only while Notes is hidden (it's the way to open it).
        const nb = document.getElementById('top-notes-btn');
        const np = document.getElementById('reflection-panel');
        const notesShown = !!(np && shown(np) && getComputedStyle(np).visibility !== 'hidden');
        if (nb && nb.classList.contains('vl-hide') !== notesShown) nb.classList.toggle('vl-hide', notesShown);
        if (!chain) { chain = document.createElement('div'); chain.id = 'sticky-chain'; chain.style.display = 'none'; document.body.appendChild(chain); }
    };

    const CHAIN_TOP = 48; // the chain's distance from the top
    // (The chain's lines stop this short of a box, as the chart's do: 4 at the chart's zoom.)
    const gap = () => { const ap = appOf(); return 4 * ((ap && ap.transform && ap.transform.k) || 1); };
    let chainHPerK = 0;
    // Where the chain's strip ends (screen y): a node whose top is above it is up in the strip.
    let stripY = 0;
    // Where a box's row starts on screen: the top an ordinary box there would have. A tall
    // box (a picture, a long name) is centred on its row, so its own top rises well above
    // its siblings' - judged by that, it went up into the chain's strip (hidden, its lines
    // cut) while they stayed.
    const rowTop = (r) => {
        const app = appOf();
        const k = (app && app.transform && app.transform.k) || 1;
        return Math.max(r.top, (r.top + r.bottom) / 2 - 15 * k);
    };
    // The room the chain had beside its line last time (it's trimmed to fit it).
    let chainRoom = Infinity;
    // (How wide the whole chain would be: only if that is more than the room, or was, does
    // a change in the room need it drawn again.)
    let chainNeed = 0;
    // Every parent in the chain (with the ones left out behind its "…").
    let chainMembers = new Set();
    // The node the chain's line went to last time (kept while it's still a choice).
    let lastTargetD = null;
    let chainKey = '';
    const plainName = n => String((n && n.name) || '').replace(/(\s*\(Simplify\?\))+\s*$/, '').replace(/^Assumption:\s*/, '').replace(/[\u2060-\u2064\u200b]/g, '').trim();
    const darkText = (fill) => {
        const m = String(fill || '').match(/\d+(\.\d+)?/g);
        if (!m || m.length < 3) return false;
        const [r, g, b] = m.map(Number);
        return (0.299 * r + 0.587 * g + 0.114 * b) > 165;
    };
    // A pinned copy's lettering: the colour the node's own text is drawn in (so it
    // reads the same as the node), or by the fill when that isn't known.
    const textColor = (nodeText, fill) => (nodeText && nodeText !== 'none' ? nodeText : (darkText(fill) ? '#1d2b22' : '#ffffff'));
    const updateChain = () => {
        els.fresh = false;
        if (!chain) return;
        const app = appOf();
        const fp = document.getElementById('flowchart-panel');
        // (Not on a phone: there the chart stays as it was, with no chain at the top.)
        const mobile = window.matchMedia('(max-width: 600px)').matches;
        const onFlow = !mobile && app && !app._kanbanMode && !app._ganttMode && !app._ibMode && typeof d3 !== 'undefined';
        let list = [];
        let target = null;
        if (onFlow && fp) {
            const view = fp.getBoundingClientRect();
            // The chain's strip at the top (down to just below it) is its own: a node up
            // there counts as scrolled off - it joins the chain - and the chain's line
            // always goes down to a node below it.
            // (Its height as last shown, at this zoom - not 0 while it's hidden, or it went on
            // and off: shown, its strip covered the node under it, so it hid, and so on.)
            const kNow = (app.transform && app.transform.k) || 1;
            if (chain.offsetHeight) chainHPerK = chain.offsetHeight / kNow;
            const chainH = chainHPerK ? Math.max(24, chainHPerK * kNow) : 34;
            // (Once shown, it stays until the node is clearly past the line - some slack, so a
            // chain of another size can't flick it on and off.)
            // (Never above where the chart's lines are cut off, just under the chain.)
            const coverTop = view.top + CHAIN_TOP + chainH + Math.max(14, 26 - (chainKey ? 24 * kNow : 0));
            stripY = coverTop;
            const els = new Map();
            const boxes = [];
            d3.selectAll('#flowchart g.node').each(function (d) {
                if (!d || !d.data) return;
                // The node's own box (its group also holds its fold button and the like).
                const box = this.querySelector(':scope > rect') || this.querySelector('rect') || this;
                const r = box.getBoundingClientRect();
                els.set(d, { el: this, r });
                // (Wholly on screen at the left: not one cut off at a side.)
                const mid = (r.left + r.right) / 2;
                // (Not an empty placeholder box.)
                const ph = !plainName(d.data) || (app.isPlaceholderNodeData && app.isPlaceholderNodeData(d.data));
                if (!ph && r.width && rowTop(r) >= coverTop && r.top < view.bottom && r.left >= view.left - 4 && mid < view.right - 50) boxes.push({ d, r, mid });
            });
            // (By the middle of each box: a row's taller boxes start higher, and the line jumped
            // across to one of those.)
            const rowOf = b => Math.round((b.r.top + b.r.bottom) / 2 / 8);
            boxes.sort((x, y) => (rowOf(x) - rowOf(y)) || (x.r.left - y.r.left));
            // (The node it went to last time, while it's still in that top row: it stays.)
            const prev = boxes.findIndex(b => b.d === lastTargetD);
            if (prev > 0 && Math.abs(rowOf(boxes[prev]) - rowOf(boxes[0])) <= 1) boxes.unshift(boxes.splice(prev, 1)[0]);
            // Only parents scrolled up off the top (or under the chain's line) go in it -
            // not ones off to a side - and its line goes to a node on screen: the first
            // node from the top that has such parents, and whose way up is on screen.
            // (Above: off the top, or up in the chain's strip.)
            const above = r => !r || r.top < coverTop;
            const onScreen = r => r && (r.left + r.right) / 2 > view.left + 4 && (r.left + r.right) / 2 < view.right - 50 && r.top >= coverTop;
            for (const first of boxes) {
                const got = [];
                let tgt = null;
                let below = first.d;
                for (let p = first.d.parent; p; below = p, p = p.parent) {
                    const e = els.get(p);
                    const name = plainName(p.data);
                    if (!name || (app.isPlaceholderNodeData && app.isPlaceholderNodeData(p.data))) continue;
                    if (!above(e && e.r)) break; // the rest of the way up is on screen (or beside it)
                    if (!got.length) tgt = els.get(below);
                    const rect = e && e.el.querySelector('rect');
                    const fill = rect ? getComputedStyle(rect).fill : '';
                    // Its size as drawn at this zoom, so the chain's box matches it.
                    const sc = rect && rect.getScreenCTM() ? rect.getScreenCTM().a : 1;
                    // (The node's own name, not a button's text drawn inside it.)
                    const txt = e && (e.el.querySelector(':scope > text') || e.el.querySelector('text'));
                    const fs = txt ? (parseFloat(getComputedStyle(txt).fontSize) || 12) * sc : 12;
                    const rx = rect ? (parseFloat(rect.getAttribute('rx')) || 6) * sc : 6;
                    const fw = txt ? getComputedStyle(txt).fontWeight : '600';
                    const tc = txt ? getComputedStyle(txt).fill : '';
                    got.push({ d: p, name, fill, w: e.r.width, h: e.r.height, fs, rx, fw, tc });
                }
                if (got.length && tgt && onScreen(tgt.r)) { list = got; target = tgt; break; }
            }
            lastTargetD = target ? target.el.__data__ : null;
        }
        // Too wide for the panel (its boxes are node-sized): the nearest parents and the top
        // one, with "…" between for the rest.
        // (All of them, shown or not: one left out behind the "…" is still in the chain.)
        const fullChain = new Set(list.filter(x => x.d).map(x => x.d));
        chainMembers = fullChain;
        let trimmed = [];
        if (list.length > 1 && fp) {
            const vw = Math.min(fp.getBoundingClientRect().width - 56 - 24, chainRoom);
            const wOf = x => (x.more ? 24 : (x.w || 120)) + 16;
            const total = l => l.reduce((t, x) => t + wOf(x), 10);
            chainNeed = total(list);
            if (total(list) > vw) {
                const top = list[list.length - 1];
                let m = list.length - 2;
                let cut = list.slice(0, m).concat([{ more: true }, top]);
                while (m > 1 && total(cut) > vw) { m--; cut = list.slice(0, m).concat([{ more: true }, top]); }
                trimmed = list.slice(m, list.length - 1);
                list = cut;
            }
        }
        const key = list.map(x => (x.more ? '…' : `${x.name}|${x.fill}|${Math.round(x.w)}|${Math.round(x.h)}|${x.fs.toFixed(1)}`)).join('>');
        if (key !== chainKey) buildChain(list, key, app);
        const par = list.length && list[0].d ? nodeEl(list[0].d) : null;
        // The parent's other children on screen: the chain's line reaches them too.
        // (Every parent in the chain: its other children, off its own box in the chain.)
        const sibs = [];
        if (list.length && list[0].d && par) {
            const boxesEls = chain.querySelectorAll('.sticky-node:not(.sticky-more)');
            const chained = fullChain;
            const moreEl = chain.querySelector('.sticky-more');
            const colXs = [];
            let bi = 0;
            // (Its own column, where its lines to its children carry on below the chain, and its
            // other children.)
            const addFor = (x, box) => {
                const own = nodeEl(x.d);
                if (own) {
                    // (Parents pinned to the left edge stack up in one column there: only the
                    // nearest one's, the column its lines to its children go down.)
                    const ox = (() => { const r = (own.querySelector(':scope > rect') || own).getBoundingClientRect(); return r.left + r.width / 2; })();
                    if (!x.d._docked || !colXs.some(cx => Math.abs(cx - ox) < 2)) { colXs.push(ox); sibs.push({ el: own, box, column: true }); }
                }
                (x.d.children || []).forEach((c) => {
                    if (!c || chained.has(c) || (target && target.el.__data__ === c)) return;
                    const el = nodeEl(c);
                    // (A parent pinned to the left edge: its lines there are cut off at the top,
                    // so the chain draws the whole way down to the child.)
                    if (el) sibs.push({ el, box, whole: !!x.d._docked });
                });
            };
            list.forEach((x) => {
                // (The parents left out behind the "…": their lines come off it.)
                if (x.more) { if (moreEl) trimmed.forEach(y => addFor(y, moreEl)); return; }
                const i = bi++;
                if (!x.d || !boxesEls[i]) return;
                addFor(x, boxesEls[i]);
            });
        }
        drawLine(list.length ? target : null, par, sibs);
        // The parents in the chain: their own nodes peeking in at the top are hidden (the chain shows them).
        const inChain = fullChain;
        // And anything else up in the chain's strip (an empty stub peeking out below it).
        const cb = list.length && chain.style.display !== 'none' ? chain.getBoundingClientRect() : null;
        const under = (el) => {
            if (!cb || !cb.width) return false;
            const bx = el.querySelector(':scope > rect') || el.querySelector('rect');
            const r = bx ? bx.getBoundingClientRect() : null;
            // (Anything up in the chain's strip, down to where the chart's lines are cut off:
            // gone the moment it gets there.)
            if (!r || !r.width || rowTop(r) >= stripY) return false;
            // (Only under the chain itself, or a child of a parent in it - not a node of another
            // branch up beside it, its lines then leading to nothing.)
            const d = el.__data__;
            return (r.right > cb.left - 8 && r.left < cb.right + 8 && r.bottom > cb.top - 4) || !!(d && d.parent && inChain.has(d.parent));
        };
        if (typeof d3 !== 'undefined') {
            const hidden = new Set();
            // (The nodes on screen across: the chain's lines reach only those.)
            const acrossOk = new Set();
            const vr = fp ? fp.getBoundingClientRect() : null;
            d3.selectAll('#flowchart g.node').each(function (d) {
                if (vr) {
                    const bx = this.querySelector(':scope > rect') || this;
                    const r = bx.getBoundingClientRect();
                    const mx = r.left + r.width / 2;
                    if (r.width && mx > vr.left + 4 && mx < vr.right - 50) acrossOk.add(d);
                }
                const hide = inChain.has(d) || under(this);
                if (hide) hidden.add(d);
                if (this.classList.contains('sticky-hidden') !== hide) this.classList.toggle('sticky-hidden', hide);
            });
            // (Whether a line's crossing is down below the chain, so still seen: then it stays,
            // the crossing out toward the children off screen.)
            const chainBottom = chain.getBoundingClientRect().bottom;
            const crossBelow = (lk) => {
                const mm = /[QC]\s*-?[\d.]+[ ,]+(-?[\d.]+)/.exec(lk.getAttribute('d') || '');
                const cm = mm && lk.getScreenCTM();
                return !!cm && (+mm[1]) * cm.d + cm.f - 10 * cm.d > chainBottom + 2;
            };
            // (And the line into a hidden node: nothing left over below the chain.)
            let linksMoved = false;
            d3.selectAll('#flowchart .link').each(function (l) {
                // (And one from a hidden node to a child off screen across: it only led away
                // from nothing.)
                const hide = !!(l && (hidden.has(l.target) || ownLinks.has(l) || (hidden.has(l.source) && acrossOk.has(l.source) && !acrossOk.has(l.target) && !crossBelow(this))));
                if (this.classList.contains('sticky-hidden') !== hide) { this.classList.toggle('sticky-hidden', hide); linksMoved = true; }
                // Cut off at the chain's line: only the lines the chain's own lines run on into
                // (from a parent in it, or a child of one) - not one from another branch's
                // parent off the top, which would end in mid air.
                const src = l && l.source;
                const clip = !!(src && (inChain.has(src) || (src.parent && inChain.has(src.parent) && acrossOk.has(src) && acrossOk.has(l.target))));
                if (this.classList.contains('sticky-clipped') !== clip) { this.classList.toggle('sticky-clipped', clip); linksMoved = true; }
            });
            // (Which lines show changed: each shared stretch drawn once, by one that shows.)
            if (linksMoved && app && typeof app.dedupeLinkTrunks === 'function') { app._linksDirty = true; app.dedupeLinkTrunks(); }
        }
    };
    // A line from the chain's last parent down to the node on screen under it.
    let lineSvg = null;
    // The chart's links the chain draws itself (hidden in the chart).
    let ownLinks = new Set();
    // The pinned second row (see drawLine): boxes like the chain's, at each node's own place.
    let rowEl = null;
    let rowKey = '';
    const renderRow = (items) => {
        if (!rowEl) {
            rowEl = document.createElement('div');
            rowEl.id = 'sticky-row';
            document.body.appendChild(rowEl);
        }
        const app = appOf();
        const key = items.map(x => `${x.el.__data__ && x.el.__data__.data && x.el.__data__.data.name}|${Math.round(x.r.width)}|${Math.round(x.r.height)}`).join('>');
        if (key !== rowKey) {
            rowKey = key;
            rowEl.innerHTML = '';
            items.forEach((x) => {
                const d = x.el.__data__;
                const rect = x.el.querySelector(':scope > rect') || x.el.querySelector('rect');
                const txt = x.el.querySelector(':scope > text') || x.el.querySelector('text');
                const sc = rect && rect.getScreenCTM() ? rect.getScreenCTM().a : 1;
                const fill = rect ? getComputedStyle(rect).fill : '';
                const b = document.createElement('div');
                b.className = 'sticky-node sticky-sized sticky-pinned';
                b.textContent = (d && d.data && d.data.name) || '';
                b.title = `${b.textContent} - show it`;
                const fs = txt ? (parseFloat(getComputedStyle(txt).fontSize) || 12) * sc : 12;
                Object.assign(b.style, { width: `${x.r.width}px`, height: `${x.r.height}px`, fontSize: `${fs}px`, fontWeight: txt ? getComputedStyle(txt).fontWeight : '600', borderRadius: `${(rect ? parseFloat(rect.getAttribute('rx')) || 6 : 6) * sc}px`, padding: `0 ${Math.max(2, fs * 0.5)}px` });
                if (fill && fill !== 'none') { b.style.background = fill; b.style.color = textColor(txt ? getComputedStyle(txt).fill : '', fill); }
                b.addEventListener('click', () => { try { app.ensureNodeInView(d, 90); } catch (e) { /* fine */ } });
                rowEl.appendChild(b);
            });
        }
        [...rowEl.children].forEach((b, i) => {
            const x = items[i];
            if (!x) return;
            const l = `${Math.round(x.r.left)}px`;
            const t = `${Math.round(x.top)}px`;
            if (b.style.left !== l) b.style.left = l;
            if (b.style.top !== t) b.style.top = t;
        });
    };
    const drawLine = (target, parentEl, sibs = []) => {
        ownLinks = new Set();
        if (!lineSvg) {
            lineSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            lineSvg.id = 'sticky-chain-line';
            lineSvg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
            document.body.appendChild(lineSvg);
        }
        const path = lineSvg.firstChild;
        const first = chain && chain.style.display !== 'none' ? chain.querySelector('.sticky-node:not(.sticky-more)') : null;
        const fp = document.getElementById('flowchart-panel');
        if (!target || !first || !fp) { if (path.getAttribute('d')) path.setAttribute('d', ''); clipLinks(null); renderRow([]); return; }
        const view = fp.getBoundingClientRect();
        // As thick as the chart's own lines at this zoom (and the joins between the boxes).
        const lk0 = document.querySelector('#flowchart .link');
        if (lk0) {
            const m0 = lk0.getScreenCTM();
            const sw = Math.max(0.5, (parseFloat(getComputedStyle(lk0).strokeWidth) || 1.5) * (m0 ? Math.hypot(m0.a, m0.b) : 1));
            const swS = `${sw.toFixed(2)}px`;
            if (path.style.strokeWidth !== swS) path.style.strokeWidth = swS;
            chain.querySelectorAll('.sticky-link').forEach((j) => { if (j.style.height !== swS) j.style.height = swS; });
            const col = getComputedStyle(lk0).stroke;
            if (col && col !== 'none' && path.style.stroke !== col) path.style.stroke = col;
        }
        // The node's own box (not its fold button), and its x the way the chart's links have it.
        const box = target.el.querySelector(':scope > rect') || target.el.querySelector('rect') || target.el;
        const t = box.getBoundingClientRect();
        // Into the nearest parent's own column, where its links start (they're cut off at the
        // chain's line, see clipLinks) - or, with that off screen, down into the node itself.
        const pbox = parentEl && (parentEl.querySelector(':scope > rect') || parentEl.querySelector('rect'));
        const pr = pbox && pbox.getBoundingClientRect();
        const pmid = pr ? pr.left + pr.width / 2 : null;
        // (Not when the node's own line across from the parent's column is cut off behind
        // the chain: then straight down into the node's column, or it would end in mid air.)
        const crossesBelow = (() => {
            const lk = target && linkEl(target.el.__data__);
            if (!lk) return true;
            const q = /[QC]\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(lk.getAttribute('d') || '');
            const m = lk.getScreenCTM();
            if (!q || !m) return true; // a straight line: the parent's column is the node's
            return (+q[2]) * m.d + m.f - 10 * m.d > view.top + CHAIN_TOP + (chain.offsetHeight || 34) + 2;
        })();
        const viaParent = crossesBelow && pmid !== null && pmid > view.left + 4 && pmid < view.right - 50;
        const x2 = viaParent ? pmid : t.left + t.width / 2;
        // The chain hangs at the top just right of the node's line, its parent nearest the
        // line - or, with no room on the right (clear of the toolbar), just left of the
        // line the other way round, its parent still nearest.
        const w = chain.offsetWidth;
        // (Clear of the node itself when it's up in the chain's strip.)
        // (Its boxes are as tall as the nodes: by how far down the chain itself reaches.)
        const high = t.top < view.top + CHAIN_TOP + (chain.offsetHeight || 34) + 6;
        const gapR = high ? Math.max(28, t.right - x2 + 12) : 28;
        const gapL = high ? Math.max(28, x2 - t.left + 12) : 28;
        const fitsRight = x2 + gapR + w <= view.right - 56;
        // (The most room on either side of the line: next time the chain is trimmed to it.)
        const room = Math.max(view.right - 56 - (x2 + gapR), (x2 - gapL) - (view.left + 8));
        if (Math.abs(room - chainRoom) > 4) {
            const was = chainRoom;
            chainRoom = room;
            if (chainNeed > Math.min(was, room)) soon();
        }
        const left = Math.round(Math.max(view.left + 8, fitsRight ? x2 + gapR : x2 - gapL - w));
        const top = Math.round(view.top + CHAIN_TOP);
        if (chain.classList.contains('sticky-left') === fitsRight) chain.classList.toggle('sticky-left', !fitsRight);
        if (chain.style.left !== `${left}px`) chain.style.left = `${left}px`;
        if (chain.style.top !== `${top}px`) chain.style.top = `${top}px`;
        if (chain.style.right) chain.style.right = '';
        const a = first.getBoundingClientRect();
        const x1 = fitsRight ? a.left - gap() : a.right + gap();
        const y1 = a.top + a.height / 2;
        const y2 = t.top - gap();
        // The chart's lines are cut off below the whole chain (its boxes are as tall as the
        // nodes), and this one's lines run on down to meet them there.
        const chainL = chain.getBoundingClientRect();
        const cutY = chainL.bottom + 12;
        // (The chart's own lines start a little lower, where this one's corners into them end.)
        // Where a line's crossing below the chain turns (screen y of its first corner), or null.
        const crossTop = (lk) => {
            const q = lk && /[QC]\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(lk.getAttribute('d') || '');
            const m = lk && lk.getScreenCTM();
            return q && m ? (+q[2]) * m.d + m.f - 10 * m.d : null;
        };
        // (A crossing anywhere below the chain is the chart's own to draw.)
        const crossShows = lk => { const y = crossTop(lk); return y === null || y > chainL.bottom + 2; };
        // The chart's lines start a little lower than the chain's crossing, where its corners
        // into them end - but never below the top of a crossing of the chart's own.
        let clipY = cutY + 9;
        const members = chainMembers;
        // (And never with a sliver of a crossing the chain draws itself still showing under
        // the cut: past the whole of its corners.)
        let lowest = -Infinity;
        d3.selectAll('#flowchart .link').each(function (l) {
            if (!l || !members.has(l.source)) return;
            const y = crossTop(this);
            const m = this.getScreenCTM();
            if (y !== null && y > chainL.bottom + 2) clipY = Math.min(clipY, y - 0.5);
            else if (y !== null && m) lowest = Math.max(lowest, y + 20 * m.d + 0.5);
        });
        if (lowest > clipY) clipY = lowest;
        clipLinks(clipY);
        // Where a child's own line shows again below the cut (past its hidden corner): the
        // chain's line ends there, not overlapping it (doubled, it looked thicker).
        const visStart = (lk) => {
            const y = crossTop(lk);
            const m = lk && lk.getScreenCTM();
            return y === null || !m ? clipY : Math.max(clipY, y + 20 * m.d);
        };
        const linkTo = d => linkEl(d);
        // The second row: a node up in the strip (not in the chain) whose children are still
        // on screen below stays pinned just under the chain, over its own column - so two
        // siblings (criteria under Criteria, say) both show.
        const pinned = new Map();
        sibs.forEach(({ el, column }) => {
            if (column) return;
            const d0 = el.__data__;
            const bx = (el.querySelector(':scope > rect') || el.querySelector('rect') || el).getBoundingClientRect();
            const mx = bx.left + bx.width / 2;
            if (!bx.width || rowTop(bx) >= stripY || !(mx > view.left + 4 && mx < view.right - 50)) return;
            let kidTop = Infinity;
            ((d0 && d0.children) || []).forEach((c) => {
                const ce = nodeEl(c);
                const cr = ce && (ce.querySelector(':scope > rect') || ce).getBoundingClientRect();
                if (cr && cr.width && rowTop(cr) >= stripY) kidTop = Math.min(kidTop, cr.top);
            });
            if (kidTop === Infinity) return;
            // (Never down onto its children: with no room left above them, no box - the
            // lines join up as without it.)
            // (Short of room above them: up into the gap under the chain, clear of its boxes.)
            let top = Math.max(bx.top, cutY + 10);
            if (top + bx.height > kidTop - 12) top = kidTop - 12 - bx.height;
            if (top < chainL.bottom + 4) return;
            pinned.set(el, { el, r: bx, top });
        });
        renderRow([...pinned.values()]);
        // Branches to the parent's other children on screen, off the same line: across
        // from the chain's nearer end, or on from the line into the column, then down
        // into each one's own (cut-off) line.
        const branches = (mainX = null) => {
            const groups = new Map();
            // How far down each one's line goes: to the child's box (its own line may only
            // start below its own corner), or past a hidden node's box to its lines below.
            const endAt = new Map();
            // (The columns a crossing reaches, to carry on from straight.)
            const crossed = [];
            // (And which way each crossing ran to it: 1 rightwards, -1 leftwards.)
            const crossedDir = [];
            sibs.forEach(({ el, box, column, whole }) => {
                const bx = (el.querySelector(':scope > rect') || el.querySelector('rect') || el).getBoundingClientRect();
                const mx = bx.left + bx.width / 2;
                // A child off the screen to a side, down below the chain: its crossing (cut off
                // under the chain) carries on out to that edge, so the line shows there are more.
                if (bx.width && !column && rowTop(bx) >= stripY && bx.top < view.bottom && !(mx > view.left + 4 && mx < view.right - 50)) {
                    const lo = linkTo(el.__data__);
                    if (lo && crossShows(lo)) return;
                    const ex = mx <= view.left + 4 ? view.left - 2 : view.right + 2;
                    if (!groups.has(box)) groups.set(box, []);
                    if (!groups.get(box).includes(ex)) groups.get(box).push(ex);
                    endAt.set(ex, cutY - 8);
                    return;
                }
                if (!(bx.width && mx > view.left + 4 && mx < view.right - 50)) return;
                // (One up in the strip itself goes on as any other, below.)
                if (whole && rowTop(bx) >= stripY) {
                    if (bx.top > view.bottom) return;
                    const lw = linkTo(el.__data__);
                    // (Not when its crossing from the pinned parent shows below the chain: the
                    // chart's own line is whole, and this was a second way to it.)
                    if (lw && crossShows(lw)) return;
                    if (lw) ownLinks.add(lw.__data__);
                    if (!groups.has(box)) groups.set(box, []);
                    groups.get(box).push(mx);
                    endAt.set(mx, bx.top - gap());
                    return;
                }
                if (column) {
                    // Only with a line of its own below the chain: to a child down there that
                    // isn't in the chain, crossing below it.
                    const d0 = el.__data__;
                    const goes = ((d0 && d0.children) || []).some((c) => {
                        if (chainMembers.has(c) || sibs.some(sb => sb.column && sb.el.__data__ === c)) return false;
                        const ce = nodeEl(c);
                        const cr = ce && (ce.querySelector(':scope > rect') || ce).getBoundingClientRect();
                        if (!cr || rowTop(cr) < stripY) return false;
                        const lk = linkEl(c);
                        return !lk || crossShows(lk);
                    });
                    if (!goes) return;
                    if (mainX !== null && box === first && Math.abs(mx - mainX) < 3) return;
                    if (!groups.has(box)) groups.set(box, []);
                    groups.get(box).push(mx);
                    endAt.set(mx, Math.max(clipY, bx.bottom + gap()));
                    return;
                }
                // Up behind the chain itself: only for its lines below (to its own children).
                // (One of them shown below the strip, on screen: else the line would end in mid air.)
                if (rowTop(bx) < stripY && !((el.__data__ && el.__data__.children) || []).some((c) => {
                    const ce = nodeEl(c);
                    const cr = ce && (ce.querySelector(':scope > rect') || ce).getBoundingClientRect();
                    const cx = cr ? cr.left + cr.width / 2 : 0;
                    return !!cr && cr.width > 0 && rowTop(cr) >= stripY && cr.top < view.bottom && cx > view.left + 4 && cx < view.right - 50;
                })) return;
                // (Only where the child's own line across is cut off: one that crosses lower
                // down, below the chain, is still drawn by the chart.)
                const lk = linkEl(el.__data__);
                if (lk && rowTop(bx) >= stripY && crossShows(lk)) return;
                if (!groups.has(box)) groups.set(box, []);
                groups.get(box).push(mx);
                const pin = pinned.get(el);
                // (Up in the strip: on down its column only to a child straight under it; else
                // just to where its own crossing to them rounds off, below.)
                const straightKid = rowTop(bx) < stripY && ((el.__data__ && el.__data__.children) || []).some((c) => {
                    const ce = nodeEl(c);
                    const cr = ce && (ce.querySelector(':scope > rect') || ce).getBoundingClientRect();
                    return !!cr && cr.width > 0 && rowTop(cr) >= stripY && Math.abs(cr.left + cr.width / 2 - mx) < 2;
                });
                endAt.set(mx, pin ? pin.top - gap() : rowTop(bx) < stripY ? (straightKid ? Math.max(clipY, bx.bottom + gap()) : cutY - 8) : Math.min(bx.top - gap(), visStart(lk)));
            });
            const endOf = x => endAt.get(x) || clipY;
            let out = '';
            groups.forEach((all, box) => {
                const a = box.getBoundingClientRect();
                // (One whose line is under the parent's box: straight down from the box there,
                // not a little jog sideways.)
                const underBox = x => x > a.left + 4 && x < a.right - 4;
                // (The nearest parent, its line already down beside it: every one off that line,
                // one fork as in the chart - not a second line from under its box.)
                const offMainLine = mainX !== null && box === first;
                if (!offMainLine) all.filter(underBox).forEach((x) => { out += ` M${x},${a.bottom + gap()} L${x},${endOf(x)}`; });
                let xs = offMainLine ? all : all.filter(x => !underBox(x));
                // (A later parent's child beyond the main line, on its far side: over the top of
                // the chain and down, not across the main line.)
                if (mainX !== null && box !== first) {
                    const bc = a.left + a.width / 2;
                    const beyond = x => (bc > mainX ? x < mainX - 2 : x > mainX + 2);
                    const over = xs.filter(beyond);
                    xs = xs.filter(x => !beyond(x));
                    if (over.length) {
                        const yt = chainL.top - 12;
                        const dirn = over[0] < bc ? -1 : 1;
                        const far = dirn < 0 ? Math.min(...over) : Math.max(...over);
                        const ro = 8;
                        out += ` M${bc},${a.top} L${bc},${yt + ro} Q${bc},${yt} ${bc + dirn * ro},${yt} L${far - dirn * ro},${yt} Q${far},${yt} ${far},${yt + ro} L${far},${endOf(far)}`;
                        over.filter(x => x !== far).forEach((x) => { out += ` M${x - dirn * ro},${yt} Q${x},${yt} ${x},${yt + ro} L${x},${endOf(x)}`; });
                    }
                }
                if (!xs.length) return;
                // Across just below the chain from an origin, square where lines go both ways,
                // rounded into each child's line at the far ends.
                const yc = cutY;
                const fan = (o, pts, roundStart = false) => {
                    const rr = 8;
                    const rightX = pts.filter(x => x > o + 2).sort((p, q) => p - q);
                    const leftX = pts.filter(x => x < o - 2).sort((p, q) => q - p);
                    const side = (lst, dirn) => {
                        if (!lst.length) return;
                        const far = lst[lst.length - 1];
                        crossed.push(...lst);
                        lst.forEach(x => crossedDir.push([x, dirn]));
                        const r2 = Math.min(rr, Math.abs(far - o) / 2);
                        // (Off a line that carries on down: a rounded corner, like the chart's own.)
                        const r0 = roundStart ? Math.min(rr, Math.abs(far - o) / 2) : 0;
                        out += r0 ? ` M${o},${yc - r0} Q${o},${yc} ${o + dirn * r0},${yc}` : ` M${o},${yc}`;
                        // (One whose line ends at the crossing - a node hidden up in the strip, its
                        // own crossing on from there: the line just runs to it, no corner down.
                        // Never back up above its own corner.)
                        const flat = x => endOf(x) < yc;
                        out += flat(far) ? ` L${far},${yc}` : ` L${far - dirn * r2},${yc} Q${far},${yc} ${far},${yc + r2} L${far},${Math.max(yc + r2, endOf(far))}`;
                        // (The ones on the way: curving down off the crossing, like the chart's own forks.)
                        lst.slice(0, -1).forEach((x) => { if (!flat(x)) out += ` M${x - dirn * rr},${yc} Q${x},${yc} ${x},${yc + rr} L${x},${Math.max(yc + rr, endOf(x))}`; });
                    };
                    side(rightX, 1);
                    side(leftX, -1);
                };
                const fx = a.left + a.width / 2;
                // The first parent's line comes down at mainX: its side's children come off
                // that line; the rest from under the box.
                let fromBox = xs;
                if (offMainLine) {
                    fan(mainX, xs, true);
                    fromBox = [];
                }
                if (!fromBox.length) return;
                const rr = Math.max(0, Math.min(8, (yc - a.bottom) / 2));
                const dir = fromBox.every(x => x > fx) ? 1 : fromBox.every(x => x < fx) ? -1 : 0;
                if (dir) {
                    // Down from the box and round into the crossing.
                    const far = dir > 0 ? Math.max(...fromBox) : Math.min(...fromBox);
                    const r2 = Math.min(rr, Math.abs(far - fx) / 2);
                    out += ` M${fx},${a.bottom + gap()} L${fx},${yc - r2} Q${fx},${yc} ${fx + dir * r2},${yc}`;
                    fan(fx + dir * r2, fromBox);
                } else {
                    out += ` M${fx},${a.bottom + gap()} L${fx},${yc}`;
                    fan(fx, fromBox);
                }
            });
            // A node hidden up in the strip (not in the chain) with children below: its own
            // crossing to them is hidden too - drawn here, off its column, rounded like the
            // chart's.
            sibs.forEach(({ el, column }) => {
                if (column || pinned.has(el)) return;
                const d0 = el.__data__;
                const bx = (el.querySelector(':scope > rect') || el.querySelector('rect') || el).getBoundingClientRect();
                const hx = bx.left + bx.width / 2;
                if (!bx.width || rowTop(bx) >= stripY || !((d0 && d0.children) || []).length) return;
                if (!(hx > view.left + 4 && hx < view.right - 50)) return;
                // (All of its lines to them: the chart's are hidden, these go on one crossing,
                // straight down to each child.)
                const pts = [];
                let straightTo = null;
                d0.children.forEach((c) => {
                    const ce = nodeEl(c);
                    const cr = ce && (ce.querySelector(':scope > rect') || ce).getBoundingClientRect();
                    if (!cr || !cr.width || rowTop(cr) < stripY) return;
                    const cx = cr.left + cr.width / 2;
                    const lk = linkTo(c);
                    if (lk) ownLinks.add(lk.__data__);
                    if (Math.abs(cx - hx) < 2) { straightTo = cr.top - gap(); return; }
                    if (!(cx > view.left + 4 && cx < view.right - 50)) { if (lk) ownLinks.delete(lk.__data__); return; }
                    pts.push(cx);
                    endAt.set(cx, cr.top - gap());
                });
                // Its own column: on down to the child under it, or to the crossing.
                // (Only to a child straight under it: its crossing to the rest rounds off the column,
                // or carries on from a crossing that reaches it.)
                const colEnd = straightTo;
                const fed = crossed.some(x => Math.abs(x - hx) < 1.5);
                // (Fed by a crossing: on from where its corner into the column ends.)
                // (Or from where a line down from the chain's box above it ends.)
                const colStart = fed ? (endAt.get(hx) < cutY ? cutY : cutY + 8) : endAt.has(hx) ? endAt.get(hx) : Math.max(cutY - 8, Math.min(bx.bottom, cutY, clipY));
                if (colEnd !== null && colEnd > colStart) out += ` M${hx},${colStart} L${hx},${colEnd}`;
                const yc = cutY;
                const ro = 8;
                [[pts.filter(x => x > hx).sort((p, q) => p - q), 1], [pts.filter(x => x < hx).sort((p, q) => q - p), -1]].forEach(([lst, dirn]) => {
                    if (!lst.length) return;
                    const far = lst[lst.length - 1];
                    // (On along a crossing that already reaches its column; else rounded off it.)
                    // (Fed by a crossing, its corner down into the column: on from the straight
                    // just before that corner, a clean fork.)
                    const feed = crossedDir.find(([x]) => Math.abs(x - hx) < 1.5);
                    const start = feed ? ` M${endAt.get(hx) < yc ? hx : hx - feed[1] * ro},${yc}` : straightTo !== null ? ` M${hx},${yc}` : ` M${hx},${yc - ro} Q${hx},${yc} ${hx + dirn * ro},${yc}`;
                    out += `${start} L${far - dirn * ro},${yc} Q${far},${yc} ${far},${yc + ro} L${far},${Math.max(yc + ro, endOf(far))}`;
                    lst.slice(0, -1).forEach((x) => { out += ` M${x - dirn * ro},${yc} Q${x},${yc} ${x},${yc + ro} L${x},${Math.max(yc + ro, endOf(x))}`; });
                });
            });
            // A pinned box below its node's own place: its lines to its children go from the
            // box (the chart's started behind it, at the node's own place).
            pinned.forEach((pin) => {
                if (Math.abs(pin.top - pin.r.top) <= 0.5) return;
                const d0 = pin.el.__data__;
                const hx = pin.r.left + pin.r.width / 2;
                const pb = pin.top + pin.r.height + gap();
                const kids = [];
                ((d0 && d0.children) || []).forEach((c) => {
                    const ce = nodeEl(c);
                    const cr = ce && (ce.querySelector(':scope > rect') || ce).getBoundingClientRect();
                    const lk = linkTo(c);
                    if (lk) ownLinks.add(lk.__data__);
                    if (!cr || !cr.width) return;
                    kids.push({ x: cr.left + cr.width / 2, top: cr.top - gap() });
                });
                if (!kids.length) return;
                const ycp = Math.max(pb + 2, Math.min(pb + 12, Math.min(...kids.map(k => k.top)) - 8));
                const ro = Math.max(0, Math.min(8, (ycp - pb) / 2, ...kids.map(k => (k.top - ycp) / 2)));
                const under = kids.filter(k => Math.abs(k.x - hx) < 2);
                under.forEach((k) => { out += ` M${hx},${pb} L${hx},${k.top}`; });
                const right = kids.filter(k => k.x > hx + 2).sort((p, q) => p.x - q.x);
                const left = kids.filter(k => k.x < hx - 2).sort((p, q) => q.x - p.x);
                [[right, 1], [left, -1]].forEach(([lst, dirn]) => {
                    if (!lst.length) return;
                    const far = lst[lst.length - 1];
                    out += under.length ? ` M${hx},${ycp - ro} Q${hx},${ycp} ${hx + dirn * ro},${ycp}` : ` M${hx},${pb} L${hx},${ycp - ro} Q${hx},${ycp} ${hx + dirn * ro},${ycp}`;
                    out += ` L${far.x - dirn * ro},${ycp} Q${far.x},${ycp} ${far.x},${ycp + ro} L${far.x},${far.top}`;
                    lst.slice(0, -1).forEach((k) => { out += ` M${k.x - dirn * ro},${ycp} Q${k.x},${ycp} ${k.x},${ycp + ro} L${k.x},${k.top}`; });
                });
            });
            return out;
        };
        // The node up level with the chain: straight into its side.
        if (t.top < y1 + 6) {
            const xe = fitsRight ? t.right + gap() : t.left - gap();
            const ds = Math.abs(xe - x1) < 2 ? '' : `M${x1},${y1} L${xe},${y1}`;
            const ds2 = ds + branches(null);
            if (path.getAttribute('d') !== ds2) path.setAttribute('d', ds2);
            return;
        }
        if (viaParent) {
            // Across and turning down into the parent's column (its own link carries on down
            // from the parent's bottom edge, which may be just below the top).
            const rr = Math.max(0, Math.min(10, Math.abs(x1 - x2) / 2));
            const dirp = x2 >= x1 ? 1 : -1;
            let dp = Math.abs(x2 - x1) < 2 ? '' : `M${x1},${y1} L${x2 - dirp * rr},${y1} Q${x2},${y1} ${x2},${y1 + rr} L${x2},${Math.max(y1 + rr + 2, pr.bottom + gap(), clipY + 1)}`;
            // (The node's own line a short step aside, an S-bend - cut off with the chart's lines:
            // the bend drawn here, on into the node's line where it shows again.)
            const tl = linkTo(target.el.__data__);
            const sb = tl && /C\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s+(-?[\d.]+)[ ,]+(-?[\d.]+)\s+(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(tl.getAttribute('d') || '');
            const tm = tl && tl.getScreenCTM();
            if (dp && sb && tm) {
                const sx = v => (+v) * tm.a + tm.e;
                const sy = v => (+v) * tm.d + tm.f;
                const by0 = sy(sb[2]) - 10 * tm.d; // where the bend starts (its first point, before the curve)
                const ex = sx(sb[5]);
                const ey = sy(sb[6]);
                if (Math.abs(sx(sb[1]) - x2) < 2 && by0 > y1 + rr && ey + 1 > clipY && by0 < clipY) {
                    dp = `M${x1},${y1} L${x2 - dirp * rr},${y1} Q${x2},${y1} ${x2},${y1 + rr} L${x2},${by0} C${sx(sb[1])},${sy(sb[2])} ${sx(sb[3])},${sy(sb[4])} ${ex},${ey} L${ex},${Math.max(ey, clipY + 1)}`;
                }
            }
            const dp2 = dp + branches(x2);
            if (path.getAttribute('d') !== dp2) path.setAttribute('d', dp2);
            return;
        }
        // From the chain's first parent across to the node's line, then down into its top.
        const rad = Math.max(0, Math.min(12, Math.abs(x1 - x2) / 2, (y2 - y1) / 2));
        const dir = x2 >= x1 ? 1 : -1;
        const d = Math.abs(x2 - x1) < 2
            ? `M${x1},${y1} L${x2},${y2}`
            : `M${x1},${y1} L${x2 - dir * rad},${y1} Q${x2},${y1} ${x2},${y1 + rad} L${x2},${Math.min(y2, Math.max(y1 + rad + 1, visStart(linkTo(target.el.__data__))))}`;
        const d2 = d + branches(x2);
        if (path.getAttribute('d') !== d2) path.setAttribute('d', d2);
    };
    // While the chain shows, the chart's link lines stop at its line: nothing runs on
    // up past it to the top edge (those parents are in the chain).
    const clipLinks = (screenY) => {
        const svg = document.querySelector('#flowchart svg');
        const link = svg && svg.querySelector('.link');
        if (!svg) return;
        const on = screenY !== null && !!link;
        if (svg.classList.contains('sticky-clipping') !== !!on) svg.classList.toggle('sticky-clipping', !!on);
        if (!on) return;
        const NS = 'http://www.w3.org/2000/svg';
        let cp = svg.querySelector('#sticky-clip');
        if (!cp) {
            let defs = svg.querySelector('defs');
            if (!defs) { defs = document.createElementNS(NS, 'defs'); svg.insertBefore(defs, svg.firstChild); }
            cp = document.createElementNS(NS, 'clipPath');
            cp.id = 'sticky-clip';
            cp.setAttribute('clipPathUnits', 'userSpaceOnUse');
            const r = document.createElementNS(NS, 'rect');
            r.setAttribute('x', '-1000000');
            r.setAttribute('width', '2000000');
            r.setAttribute('height', '2000000');
            cp.appendChild(r);
            defs.appendChild(cp);
        }
        // The links are drawn in the zoomed group: the line's height in its units (as drawn on screen).
        const m = link.getScreenCTM();
        if (!m) return;
        const y = (screenY - m.f) / (m.d || 1);
        const rect = cp.firstChild;
        const v = String(Math.round(y * 100) / 100);
        if (rect.getAttribute('y') !== v) rect.setAttribute('y', v);
    };
    const buildChain = (list, key, app) => {
        chainKey = key;
        chain.innerHTML = '';
        chain.style.display = list.length ? 'flex' : 'none';
        list.forEach((x, i) => {
            if (i) chain.appendChild(Object.assign(document.createElement('span'), { className: 'sticky-link' }));
            const b = document.createElement('div');
            b.className = 'sticky-node';
            if (x.more) {
                // (As big as the chain's lettering, so it reads as "and more".)
                const fsz = ((list.find(y => y.fs) || {}).fs || 14) * 1.3;
                b.textContent = '…';
                b.title = 'More parents in between';
                b.classList.add('sticky-more');
                // (A node of its own: a small grey box as tall as the others, the dots in it.)
                const sized = list.filter(y => y.h);
                const hh = sized.length ? Math.min(...sized.map(y => y.h)) : 28;
                const rx = ((sized[0] || {}).rx) || 6;
                Object.assign(b.style, { flex: '0 0 auto', fontSize: `${fsz}px`, fontWeight: '700', lineHeight: '1', height: `${hh}px`, padding: `0 ${Math.max(6, fsz * 0.5)}px ${fsz * 0.25}px`, borderRadius: `${rx}px`, alignSelf: 'center' });
                chain.appendChild(b);
                return;
            }
            b.textContent = x.name;
            b.title = `${x.name} - show it`;
            // The same size, corners and lettering as the node itself.
            if (x.w && x.h) {
                Object.assign(b.style, { width: `${x.w}px`, height: `${x.h}px`, maxWidth: 'none', fontSize: `${x.fs}px`, fontWeight: x.fw, borderRadius: `${x.rx}px`, padding: `0 ${Math.max(2, x.fs * 0.5)}px` });
                b.classList.add('sticky-sized');
            }
            // The node's own text colour (white on the paper theme's light blue too), else by the fill.
            if (x.fill && x.fill !== 'none') { b.style.background = x.fill; b.style.color = textColor(x.tc, x.fill); }
            b.addEventListener('click', () => { try { app.ensureNodeInView(x.d, 90); } catch (e) { /* fine */ } });
            chain.appendChild(b);
        });
    };

    // Hints for the next node: where a line runs off the side of the screen to children
    // out of sight, a small box at that edge, on the line, with the nearest one's name (in
    // its colour). Clicking it brings that node into view.
    let hintBox = null;
    // Clicking one: the chart slides across so that node sits at the left of the view (just
    // right of the Notes panel, if it's open there), at the same height.
    const focusLeft = (d) => {
        const app = appOf();
        const fp = document.getElementById('flowchart-panel');
        const svg = d3.select('#flowchart svg');
        if (!d || !app || !fp || svg.empty() || !app._zoomBehavior) return;
        const view = fp.getBoundingClientRect();
        let left = view.left;
        const np = document.getElementById('reflection-panel');
        if (np && np.offsetWidth && getComputedStyle(np).visibility !== 'hidden') {
            const r = np.getBoundingClientRect();
            if (r.right > left && r.left <= view.left + 4 && r.height > view.height / 2) left = r.right;
        }
        const t = d3.zoomTransform(svg.node());
        const k = t.k;
        // (Its box as drawn, so the gap to the left is the same for any node.)
        const g = nodeEl(d);
        const rect = g && g.querySelector(':scope > rect');
        // (From where the layout puts it - the box as drawn can be moved, docked or slid.)
        const bw = rect ? (+rect.getAttribute('width') || d._boxWidth || 140) : (d._boxWidth || 140);
        const bx = rect && rect.getAttribute('x') != null ? +rect.getAttribute('x') : -bw / 2;
        const boxLeft = view.left + t.x + (d.x + bx) * k;
        const x = t.x + (left + 40 - boxLeft);
        // (A smooth fly: only the chart's group moves each frame - cheap - and the
        // view is set for real, with the chain and lines redrawn, once at the end.)
        const grp = document.querySelector('#flowchart g');
        const end = d3.zoomIdentity.translate(x, t.y).scale(k);
        if (!grp || Math.abs(x - t.x) < 2) { svg.call(app._zoomBehavior.transform, end); return; }
        if (focusLeft.raf) cancelAnimationFrame(focusLeft.raf);
        // (d3's fly: out, across, and back in - the view as centre and width.)
        const W = fp.clientWidth || view.width, H = fp.clientHeight || view.height;
        // (A gentler curve than d3's own: not so far out, where the whole tree has to be
        // drawn each frame.)
        const fly = d3.interpolateZoom.rho(0.9)([(W / 2 - t.x) / k, (H / 2 - t.y) / k, W / k], [(W / 2 - x) / k, (H / 2 - t.y) / k, W / k]);
        const ms = Math.max(450, Math.min(1000, fly.duration * 0.7)), t0 = performance.now();
        // (Eased at the start and the end, steady in between.)
        const ease = (u) => 0.5 - 0.5 * Math.cos(Math.PI * u);
        const svgEl = svg.node();
        const step = (now) => {
            const u = Math.min(1, (now - t0) / ms);
            if (u < 1) {
                const [cx, cy, w] = fly(ease(u));
                const kk = W / w;
                // (The text, small and gone by in a moment once it zooms out, is left out: drawing it
                // is most of each frame.)
                svgEl.classList.toggle('fly-notext', kk < 0.8);
                grp.setAttribute('transform', `translate(${W / 2 - cx * kk},${H / 2 - cy * kk}) scale(${kk})`);
                focusLeft.raf = requestAnimationFrame(step);
            } else {
                focusLeft.raf = 0;
                svgEl.classList.remove('fly-notext');
                svg.call(app._zoomBehavior.transform, end);
            }
        };
        focusLeft.raf = requestAnimationFrame(step);
    };
    const edgeHints = () => {
        const app = appOf();
        const fp = document.getElementById('flowchart-panel');
        const svg = document.querySelector('#flowchart svg');
        const mobile = window.matchMedia('(max-width: 600px)').matches;
        const on = !!(app && fp && svg && !mobile && app.orientation !== 'LR' && !app._kanbanMode && !app._ganttMode && !app._ibMode && fp.offsetWidth);
        if (!hintBox) { hintBox = document.createElement('div'); hintBox.id = 'edge-hints'; document.body.appendChild(hintBox); }
        if (!on) { if (hintBox.childElementCount) hintBox.innerHTML = ''; return; }
        const view = fp.getBoundingClientRect();
        let left = view.left;
        const np = document.getElementById('reflection-panel');
        if (np && np.offsetWidth && getComputedStyle(np).visibility !== 'hidden') {
            const r = np.getBoundingClientRect();
            if (r.right > left && r.left <= view.left + 4 && r.height > view.height / 2) left = r.right;
        }
        const right = view.right - 56;
        const top = Math.max(view.top, chain && chain.style.display !== 'none' ? chain.getBoundingClientRect().bottom + 6 : view.top);
        const clipping = svg.classList.contains('sticky-clipping');
        const cr = svg.querySelector('#sticky-clip rect');
        const k = (app.transform && app.transform.k) || 1;
        // (One hint for each crossing and side: the nearest child past that edge.)
        const want = new Map();
        const reach = new Map();
        document.querySelectorAll('#flowchart path.link:not(.custom-link)').forEach((el) => {
            const l = el.__data__;
            if (!l || !l.target || el.classList.contains('sticky-hidden')) return;
            const dd = el.getAttribute('d') || '';
            const q = /Q\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s+(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(dd);
            if (!q) return;
            const m = el.getScreenCTM();
            if (!m) return;
            const y = (+q[2]) * m.d + m.f;
            if (y < top + 4 || y > view.bottom - 10) return;
            if (clipping && el.classList.contains('sticky-clipped') && cr && y < (+cr.getAttribute('y')) * m.d + m.f) return;
            const tx = l.target.x * m.a + m.e;
            const sx = (+q[1]) * m.a + m.e;
            // (Only for a node with none of its box on screen.)
            const half = ((l.target._boxWidth || 0) / 2) * m.a;
            const side = tx - half > right ? 1 : tx + half < left ? -1 : 0;
            // (A child on screen on the same crossing: how far its box reaches, each way.)
            if (!side) { const yk = Math.round(y); const r0 = reach.get(yk) || { lo: Infinity, hi: -Infinity }; r0.lo = Math.min(r0.lo, tx - half); r0.hi = Math.max(r0.hi, tx + half); reach.set(yk, r0); return; }
            // (The line itself on screen, not the parent's column off the same side.)
            if ((side === 1 && sx > right) || (side === -1 && sx < left)) return;
            const key = `${Math.round(y)}|${side}`;
            const was = want.get(key);
            // (And how many are out of sight that way: "…" after the name when more than one.)
            if (!was || Math.abs(tx - sx) < Math.abs(was.tx - sx)) want.set(key, { d: l.target, y, side, tx, count: (was ? was.count : 0) + 1 });
            else was.count++;
        });
        const kids = [...hintBox.children];
        let n = 0;
        want.forEach((w) => {
            // (No arrow where a node on screen on that line reaches past it: there the line
            // ends at that node.)
            const r0 = reach.get(Math.round(w.y));
            if (r0 && (w.side > 0 ? r0.hi > right - 60 : r0.lo < left + 60)) return;
            let b = kids[n++];
            if (!b) { b = document.createElement('div'); b.className = 'edge-hint'; hintBox.appendChild(b); b.addEventListener('click', () => { try { focusLeft(b.__d); } catch (e) { /* fine */ } }); }
            b.__d = w.d;
            const name = (w.d.data && w.d.data.name) || '';
            // (Just an arrow, in the node's colour; its name on hover.)
            if (b.textContent !== '➜') b.textContent = '➜';
            b.title = (name ? `${name}${w.count > 1 ? ` (+${w.count - 1} more)` : ''} - show it` : 'More this way');
            const g = nodeEl(w.d);
            const rect = g && g.querySelector(':scope > rect');
            const fill = rect ? getComputedStyle(rect).fill : '';
            const empty = !name || !fill || fill === 'none' || fill === 'rgb(250, 249, 240)';
            b.classList.toggle('edge-hint-empty', empty);
            b.classList.toggle('edge-hint-left', w.side < 0);
            b.style.background = empty ? '' : fill;
            b.style.color = '#ffffff';
            b.style.display = '';
            const r = b.getBoundingClientRect();
            const x = w.side > 0 ? right - 24 - r.width : left + 24;
            b.style.left = `${Math.round(x)}px`;
            b.style.top = `${Math.round(w.y - r.height / 2)}px`;
        });
        for (let i = n; i < kids.length; i++) kids[i].remove();
    };

    let queued = false;
    const soon = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; try { place(); updateChain(); } catch (e) { window.__stickyChainError = e; /* next time (kept for the debug log) */ } try { edgeHints(); } catch (e) { window.__stickyChainError = e; } }); };
    let lastT = '';
    const start = () => {
        soon();
        window.addEventListener('resize', soon);
        // A view drawn again, or Notes opened / closed.
        // (Not the class and style changes on the chart's boxes and lines - the chain's own,
        // each frame of a pan, and the chart's as it pans - which drew it all a second time.)
        const own = (n) => n.nodeType === 1 && (n.closest('#flowchart svg') || n.closest('#sticky-chain') || n.closest('#sticky-chain-line') || n.closest('#sticky-row') || n.closest('#edge-hints'));
        const mine = (n) => n.nodeType === 1 && (n.closest('#sticky-chain') || n.closest('#sticky-chain-line') || n.closest('#sticky-row') || n.closest('#edge-hints'));
        // (Nor the class the chart's panel takes while it pans.)
        const panning = r => r.type === 'attributes' && r.attributeName === 'class' && r.target.id === 'flowchart-panel';
        new MutationObserver((recs) => { if (recs.some(r => !panning(r) && !(r.type === 'attributes' ? own(r.target) : mine(r.target)))) soon(); }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
        // The chart panned or zoomed: redrawn in the same frame as the chart (a timer
        // lagged behind a fast drag, the line's corner coming apart from the chart's).
        let hooked = null;
        let framed = false;
        const inFrame = () => { if (framed) return; framed = true; requestAnimationFrame(() => { framed = false; try { updateChain(); } catch (e) { window.__stickyChainError = e; /* next time (kept for the debug log) */ } try { edgeHints(); } catch (e) { window.__stickyChainError = e; } }); };
        setInterval(() => {
            const app = appOf();
            const zb = app && app._zoomBehavior;
            if (zb && hooked !== zb && typeof zb.on === 'function') {
                // (A listener of its own, beside the chart's.)
                zb.on('zoom.stickychain', inFrame);
                hooked = zb;
            }
            const t = app && app.transform ? `${app.transform.x}|${app.transform.y}|${app.transform.k}` : '';
            if (t !== lastT) { lastT = t; soon(); }
        }, 150);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 200));
    else setTimeout(start, 200);
})();
