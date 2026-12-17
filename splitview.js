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
            const active = s.on && !phone();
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
                document.querySelectorAll(sel).forEach((b) => { if (mine) window.flowIconLabel(b, 'Flowchart'); else b.textContent = `${icon} ${label}`; });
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

// The view buttons (F Flowchart, K Kanban, M Morph, B Boards, N Notes) are on screen in
// every view, in a row next to the Notes panel: first in the open view's own
// top bar (the Kanban board's, the Gantt chart's, an idea view's - in split
// screen the first view's; last when Notes is on the right), or on the
// flowchart just outside the Notes panel's top right corner (top left with
// Notes closed). (S, split screen, stays on the
// toolbar on the right.)
(function () {
    const IDS = ['top-kanban-btn', 'top-vmorph-btn', 'top-board-btn', 'top-notes-btn'];
    const BARS = [['kanban-view', '.kb-top'], ['gantt-view', '.gantt-toolbar'], ['ib-board-view', ':scope > .ib-bar'], ['ib-morph-view', ':scope > .ib-bar']];
    let row = null;
    const shown = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
    };
    const panelBox = () => {
        const p = document.getElementById('reflection-panel');
        if (!p || !shown(p) || getComputedStyle(p).visibility === 'hidden') return null;
        const r = p.getBoundingClientRect();
        // Beside the chart (not a strip along the bottom, not the whole screen).
        if (r.width < 40 || r.height < 120 || r.right <= 0 || r.left >= window.innerWidth || r.width > window.innerWidth * 0.9) return null;
        return r;
    };
    // F: back to the flowchart from whichever view is open.
    const flowBtn = () => {
        let f = document.getElementById('top-flow-btn');
        if (f) return f;
        f = document.createElement('div');
        f.className = 'zoom-btn';
        f.id = 'top-flow-btn';
        f.title = 'Flowchart';
        f.setAttribute('role', 'button');
        f.addEventListener('click', () => {
            const app = window.__flowApp || window.__flowchartApp;
            if (!app) return;
            try {
                if (app._kanbanMode && typeof app.toggleKanbanMode === 'function') app.toggleKanbanMode(false);
                if (app._ganttMode && typeof app.toggleGanttMode === 'function') app.toggleGanttMode(false);
                if (app._ibMode && typeof app.toggleIdeaView === 'function') app.toggleIdeaView(app._ibMode, false);
            } catch (e) { console.error('Back to the flowchart:', e); }
        });
        return f;
    };
    const place = () => {
        if (!row) { row = document.createElement('div'); row.id = 'view-letter-row'; row.appendChild(flowBtn()); }
        IDS.forEach((id) => { const b = document.getElementById(id); if (b && b.parentElement !== row) row.appendChild(b); });
        // N only while Notes is hidden (it's the way to open it).
        const nb = document.getElementById('top-notes-btn');
        const np = document.getElementById('reflection-panel');
        const notesShown = !!(np && shown(np) && getComputedStyle(np).visibility !== 'hidden');
        if (nb && nb.classList.contains('vl-hide') !== notesShown) nb.classList.toggle('vl-hide', notesShown);
        let bar = null;
        for (const [viewId, sel] of BARS) {
            const v = document.getElementById(viewId);
            if (!shown(v)) continue;
            const b = v.querySelector(sel);
            if (shown(b)) { bar = b; break; }
        }
        if (bar) {
            // At the bar's end next to the Notes panel: its start, or its end with Notes on the right.
            const p = panelBox();
            const atEnd = !!(p && p.left > window.innerWidth / 2);
            if (atEnd) { if (row.parentElement !== bar || bar.lastElementChild !== row) bar.appendChild(row); } else if (row.parentElement !== bar || bar.firstElementChild !== row) bar.insertBefore(row, bar.firstElementChild);
            if (row.classList.contains('bar-end') !== atEnd) row.classList.toggle('bar-end', atEnd);
            if (!row.classList.contains('in-bar')) row.classList.add('in-bar');
            if (row.style.top || row.style.left || row.style.right) { row.style.top = row.style.left = row.style.right = ''; }
            return;
        }
        // The flowchart: just outside the Notes panel's top right corner (top left with Notes closed).
        if (row.parentElement !== document.body) document.body.appendChild(row);
        if (row.classList.contains('in-bar')) row.classList.remove('in-bar');
        const r = panelBox();
        const onRight = r && r.left > window.innerWidth / 2;
        const top = `${Math.round(r ? r.top + 8 : 8)}px`;
        const left = onRight ? '' : `${Math.round(r ? r.right + 8 : 8)}px`;
        const right = onRight ? `${Math.round(window.innerWidth - r.left + 8)}px` : '';
        if (row.style.top !== top) row.style.top = top;
        if (row.style.left !== left) row.style.left = left;
        if (row.style.right !== right) row.style.right = right;
    };
    let queued = false;
    const soon = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; try { place(); } catch (e) { /* next time */ } }); };
    const start = () => {
        place();
        window.addEventListener('resize', soon);
        // A view drawn again (its bar rebuilt) gets the buttons back at once.
        new MutationObserver(soon).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
        setInterval(soon, 1000);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 200));
    else setTimeout(start, 200);
})();
