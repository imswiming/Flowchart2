// Rectangle select in the flowchart: hold Shift and drag on the background to
// draw a box; every node it touches is selected (outlined in blue). Delete
// removes them all in one go (one undo step); Escape or a plain click on the
// background clears the selection. Shift+drag again adds to it.
//
// The drag is caught on the flowchart container before d3-zoom sees it, so a
// Shift+drag never pans.
(function () {
    'use strict';
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;

    const css = document.createElement('style');
    css.textContent = `
.rect-select-box { position: fixed; z-index: 9999; pointer-events: none;
  border: 1.5px dashed #0c66e4; background: rgba(12, 102, 228, 0.08); border-radius: 2px; }
g.node.rect-selected > rect:first-of-type { stroke: #0c66e4 !important; stroke-width: 3px !important; stroke-dasharray: none !important; }
`;
    document.head.appendChild(css);

    // Selected nodes, by their data objects (these survive a redraw; the d3
    // hierarchy nodes don't).
    proto.rsSelected = function () {
        if (!this._rsSel) this._rsSel = new Set();
        return this._rsSel;
    };

    proto.rsMark = function () {
        const sel = this.rsSelected();
        d3.select(this.flowchartContainer).selectAll('g.node')
            .classed('rect-selected', d => Boolean(d && d.data && sel.has(d.data)));
    };

    proto.rsClear = function () {
        if (!this._rsSel || !this._rsSel.size) return false;
        this._rsSel.clear();
        this.rsMark();
        return true;
    };

    proto.rsDeleteSelected = function () {
        const sel = this.rsSelected();
        if (!sel.size) return false;
        const svg = this.flowchartContainer.querySelector('svg');
        const nodes = [];
        d3.select(svg).selectAll('g.node').each((d) => { if (d && d.data && sel.has(d.data) && d.parent) nodes.push(d); });
        // A node whose ancestor is also going goes with it.
        const top = nodes.filter(d => !d.ancestors().slice(1).some(a => sel.has(a.data)));
        sel.clear();
        if (!top.length) { this.rsMark(); return true; }
        this.pushUndo();
        const gone = new Set();
        top.forEach((d) => {
            const p = d.parent.data;
            p.children = (p.children || []).filter(c => c !== d.data);
            if (!p.children.length) delete p.children;
            d.descendants().forEach(x => gone.add(x.data));
        });
        this.customConnections = this.customConnections.filter(c => !gone.has(c.source) && !gone.has(c.target));
        if (typeof this.deselectNode === 'function') this.deselectNode();
        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        if (typeof this.resyncMorphRows === 'function' && this.resyncMorphRows()) this.renderMorphPanel();
        this.autosave();
        return true;
    };

    // Wires the drag up on the first draw, and keeps the outline on through redraws.
    const render = proto.renderFlowchart;
    proto.renderFlowchart = function (...args) {
        const out = render.apply(this, args);
        try { this.rsWire(); } catch (e) { /* tried again next render */ }
        if (this._rsSel && this._rsSel.size) {
            try { this.rsMark(); } catch (e) { /* drawn next time */ }
        }
        return out;
    };

    proto.rsWire = function () {
        const box = this.flowchartContainer;
        if (!box || box._rsWired) return;
        box._rsWired = true;
        let drag = null;

        const finish = (e) => {
            if (!drag) return;
            const { x0, y0, el } = drag;
            drag = null;
            el.remove();
            window.removeEventListener('pointermove', move, true);
            window.removeEventListener('pointerup', finish, true);
            window.removeEventListener('pointercancel', finish, true);
            const x1 = e.clientX, y1 = e.clientY;
            const L = Math.min(x0, x1), R = Math.max(x0, x1), T = Math.min(y0, y1), B = Math.max(y0, y1);
            if (R - L < 4 && B - T < 4) return;
            const sel = this.rsSelected();
            d3.select(box).selectAll('g.node').each(function (d) {
                if (!d || !d.data) return;
                const shape = this.querySelector(':scope > rect') || this;
                const r = shape.getBoundingClientRect();
                if (r.right >= L && r.left <= R && r.bottom >= T && r.top <= B) sel.add(d.data);
            });
            this.rsMark();
        };
        const move = (e) => {
            if (!drag) return;
            const { x0, y0, el } = drag;
            el.style.left = `${Math.min(x0, e.clientX)}px`;
            el.style.top = `${Math.min(y0, e.clientY)}px`;
            el.style.width = `${Math.abs(e.clientX - x0)}px`;
            el.style.height = `${Math.abs(e.clientY - y0)}px`;
        };
        const start = (e) => {
            if (!e.shiftKey || e.button !== 0) return;
            const svg = box.querySelector('svg');
            if (!svg || !svg.contains(e.target) || e.target.closest('g.node')) return;
            e.preventDefault();
            e.stopPropagation();
            const el = document.createElement('div');
            el.className = 'rect-select-box';
            el.style.left = `${e.clientX}px`;
            el.style.top = `${e.clientY}px`;
            document.body.appendChild(el);
            drag = { x0: e.clientX, y0: e.clientY, el };
            window.addEventListener('pointermove', move, true);
            window.addEventListener('pointerup', finish, true);
            window.addEventListener('pointercancel', finish, true);
        };
        // Capture, so it's ours before d3-zoom's own listeners on the svg.
        box.addEventListener('pointerdown', start, true);
        box.addEventListener('mousedown', (e) => {
            if (e.shiftKey && e.button === 0 && !e.target.closest('g.node')) e.stopPropagation();
        }, true);
        // A plain click on the background clears it.
        box.addEventListener('click', (e) => {
            if (!e.shiftKey && !e.target.closest('g.node')) this.rsClear();
        });

        document.addEventListener('keydown', (e) => {
            if (!this._rsSel || !this._rsSel.size) return;
            const a = document.activeElement;
            if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return;
            if (e.key === 'Delete' || e.key === 'Del' || e.key === 'Backspace') {
                e.preventDefault();
                e.stopImmediatePropagation();
                this.rsDeleteSelected();
            } else if (e.key === 'Escape' || e.key === 'Esc') {
                this.rsClear();
            }
        }, true);
    };

})();
