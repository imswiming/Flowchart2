// ===== Idea boards and the visual morph matrix =====
// Two more views beside the flowchart, Gantt and Kanban, each a whiteboard
// canvas: zoom right out and in (wheel / pinch, 2% to 1200%), drag the empty
// canvas to pan, drag pictures and notes around, the corner handle scales and
// the round handle on top rotates (Shift snaps to 15 degrees; two fingers on a
// selected item scale and rotate it on a phone). Clicking a selected picture
// (or double-clicking one) shows it full screen. Paste (Ctrl+V), drop or
// upload pictures.
//
// 🖼 Board - brainstorming boards, saved with the flowchart as
//   boards = { list: [{ id, name, category, items: [item], frames }], active: id }
//   frames = [{ id, crit, x, y, w, h }]: a border per criterion. Pictures inside
//   one are put in that criterion's row of the morph matrix (vmBoardSync); the
//   matrix item keeps the board picture's id (from), its board and criterion.
//   "All boards" shows every board - this flowchart's and every other
//   flowchart's - grouped by category, plus the pictures found in each
//   flowchart's nodes. Double-click / tap a board's title there to open it.
//
// 🧩 Morph - visual morphological matrices, saved as
//   vmorphs = { list: [matrix], active: id }
//   matrix = { id, name, rows: [criterion ids], items: [item], combos: [{ id, name, picks: [item ids], shut, scores, fold }] }
//   this.vmorph is the one open (vmorphs.active). Each matrix has its own rows:
//   the flowchart's criteria it lists in rows (all of them if it has no rows,
//   as a matrix saved before there could be more than one).
//   The flowchart's criteria (criteria.js) are the rows down the left, idea
//   pictures go along each row. Combinations mode: tap pictures (any number
//   per row) and "Save combination"; each combination is drawn under the
//   matrix with the pictures that make it, and selecting it outlines those
//   pictures in the matrix. Pictures pasted while a combination is selected
//   (renders and the like) go into its frame (item.combo, placed relative to
//   the frame).
//
// item = { id, type: 'img'|'note', x, y (centre), w, h, r (degrees),
//          src (img), text, color (note), nodeId (linked node), crit, combo }
//
// Linking: "From nodes" adds pictures from the flowchart's nodes (linked to
// their node); "Link node" links a picture to any node (and gives the node the
// picture if it has none). A linked node shows a 🖼 badge in the flowchart
// that opens the board / matrix at the picture; "Show node" goes the other way.
(function () {
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;

    const uid = p => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const num = (v, d) => (Number.isFinite(+v) ? +v : d);
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    // A flowchart node's own children (put aside while it shows criteria or a column history).
    const kidsField = n => (n._critOn ? '_critSaved' : n._kbColView ? '_kbColSaved' : 'children');
    const kidsOf = n => (Array.isArray(n[kidsField(n)]) ? n[kidsField(n)] : []);
    // ... to put one in (made if it has none).
    const kidsArr = (n) => { const f = kidsField(n); if (!Array.isArray(n[f])) n[f] = []; return n[f]; };
    const deep = v => (Array.isArray(v) ? v.map(deep) : (v && typeof v === 'object') ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
    const el = (tag, attrs, ...kids) => {
        const e = document.createElement(tag);
        if (attrs) Object.entries(attrs).forEach(([k, v]) => {
            if (v === undefined || v === null || v === false) return;
            if (k === 'text') e.textContent = v;
            else if (k === 'html') e.innerHTML = v;
            else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
            else e.setAttribute(k, v === true ? '' : v);
        });
        kids.flat().forEach(c => { if (c !== null && c !== undefined && c !== false) e.append(c); });
        return e;
    };
    const MIN_K = 0.02;
    const MAX_K = 12;
    const NOTE_COLORS = ['#fff59d', '#ffcc80', '#f8bbd0', '#b3e5fc', '#c5e1a5', '#e1bee7', '#ffffff'];
    const ROW_H = 260;     // a morph row's height
    const ROW_FOLD = 64;   // ... folded
    const LABEL_W = 280;   // the criteria column
    const COMBO_H = 480;   // a combination's frame
    const COMBO_SHUT = 48; // folded: its title bar
    const COMBO_GAP = 50;
    const NEW_IDEA = 'New idea';   // an idea's text until something is typed
    const ROW_GAP = 30;    // between pictures in a morph row, edge to edge
    const PUGH_ROW = 120;  // the Pugh matrix: its rows, columns and totals
    const PUGH_COL = 220;
    const PUGH_HEAD = 240; // the ideas, at the top
    const PUGH_FOLD = 54;  // a folded column
    const PUGH_ADD = 64;   // the ＋ column after the last idea
    const PUGH_NEWROW = 76; // ＋ criterion, after the last criterion (the last row)
    // The Pugh matrix's box: over the title and weights it starts just above
    // the title; over the ideas, at the top (so it steps up where they start).
    // Its shadow is left on the sides and bottom.
    // An assumption (its name starts "Assumption: ") is pink, as in the flowchart.
    // A long criterion name gets smaller type (and is cut off with … if it's still too long).
    const labelSize = (t) => { const n = (t || '').length; return n > 90 ? 'ib-lab-xl' : n > 55 ? 'ib-lab-l' : n > 32 ? 'ib-lab-m' : ''; };
    const isAssump = name => /^(?:[^\p{L}\p{N}]+\s*)?Assumption: /u.test(String(name || ''));
    // A matrix's Pugh scores turned round, criterion by criterion (the best
    // becomes the highest): new = highest + 1 - old.
    const vmFlipScores = (m) => {
        const flip = (cells) => {
            const max = {};
            cells.forEach((sc) => { Object.entries(sc).forEach(([c, n]) => { if (Number.isFinite(n)) max[c] = Math.max(max[c] === undefined ? -Infinity : max[c], n); }); });
            cells.forEach((sc) => { Object.keys(sc).forEach((c) => { if (Number.isFinite(sc[c])) sc[c] = Math.round((max[c] + 1 - sc[c]) * 1000) / 1000; }); });
        };
        flip((m.items || []).concat(m.combos || []).map(x => x.scores).filter(x => x && typeof x === 'object'));
        if (m.cardScores) flip(Object.values(m.cardScores).filter(x => x && typeof x === 'object'));
    };
    // Edit a number in place: the chip becomes a small box you type into.
    // Enter / leaving it saves (empty: done(null)), Escape cancels.
    const editInPlace = (chip, value, done) => {
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.inputMode = 'decimal';
        inp.className = `${chip.className} ib-score-edit`;
        inp.value = value;
        ['pointerdown', 'mousedown', 'click', 'dblclick', 'wheel'].forEach(t => inp.addEventListener(t, e => e.stopPropagation()));
        let over = false;
        const finish = (save) => {
            if (over) return;
            over = true;
            if (save && inp.value.trim() !== String(value)) done(inp.value.trim());
            else { inp.replaceWith(chip); }
        };
        inp.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            else if (e.key === 'Tab') { finish(true); }
        });
        inp.addEventListener('blur', () => finish(true));
        chip.replaceWith(inp);
        inp.focus();
        inp.select();
    };
    // Every corner rounded, the inside one of the step too.
    // The bottom: the columns end with the last criterion (yb); only the labels'
    // part (lx wide) goes on down, round the ＋ criterion button.
    // hx: where the headings end (the folded strips and the ＋ column after them
    // start at the table, not above it).
    const pughCrop = (n, ix, w, h, yb, lx, hx) => {
        // (The title and "Weight" above the criteria sit on the canvas.)
        const t = PUGH_HEAD;
        const R = 12;
        const m = 24;
        const bottom = yb !== undefined && yb + R < h
            ? `L ${w} ${yb - R} A ${R} ${R} 0 0 1 ${w - R} ${yb} L ${lx + R} ${yb} A ${R} ${R} 0 0 0 ${lx} ${yb + R} L ${lx} ${h - R} A ${R} ${R} 0 0 1 ${lx - R} ${h} L ${R} ${h} A ${R} ${R} 0 0 1 0 ${h - R} L 0 ${t + R}`
            : `L ${w + m} ${R} L ${w + m} ${h + m} L ${-m} ${h + m} L ${-m} ${t + R} L 0 ${t + R}`;
        const right = hx !== undefined && hx > ix + 2 * R && hx < w - 2 * R
            ? `L ${hx - R} 0 A ${R} ${R} 0 0 1 ${hx} ${R} L ${hx} ${t - R} A ${R} ${R} 0 0 0 ${hx + R} ${t} L ${w - R} ${t} A ${R} ${R} 0 0 1 ${w} ${t + R}`
            : `L ${w - R} 0 A ${R} ${R} 0 0 1 ${w} ${R}`;
        n.style.clipPath = `path('M 0 ${t + R} A ${R} ${R} 0 0 1 ${R} ${t} L ${ix - R} ${t} A ${R} ${R} 0 0 0 ${ix} ${t - R} L ${ix} ${R} A ${R} ${R} 0 0 1 ${ix + R} 0 ${right} ${bottom} Z')`;
        return n;
    };
    const PUGH_WT = 76;    // the weights' column, between the criteria and the ideas
    const VM_HOST = 'vm-host'; // the criteria option holding nodes made in the matrix

    // ----- Pictures -----
    // Big pictures are scaled down (longest side 1600px) so the flowchart stays
    // small enough to save and sync.
    const readImage = blob => new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onerror = reject;
        fr.onload = () => {
            const url = fr.result;
            const im = new Image();
            im.onerror = reject;
            im.onload = () => {
                const w = im.naturalWidth || 400;
                const h = im.naturalHeight || 300;
                const s = Math.min(1, 1600 / Math.max(w, h));
                if (s === 1 && blob.size < 600000) { resolve({ src: url, w, h }); return; }
                const c = document.createElement('canvas');
                c.width = Math.max(1, Math.round(w * s));
                c.height = Math.max(1, Math.round(h * s));
                c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
                const alpha = /png|gif|webp/.test(blob.type || '');
                let out = c.toDataURL(alpha ? 'image/webp' : 'image/jpeg', 0.85);
                if (alpha && !out.startsWith('data:image/webp')) out = c.toDataURL('image/png');
                resolve({ src: out, w: c.width, h: c.height });
            };
            im.src = url;
        };
        fr.readAsDataURL(blob);
    });
    const sizeOf = src => new Promise((resolve) => {
        const im = new Image();
        im.onload = () => resolve({ w: im.naturalWidth || 300, h: im.naturalHeight || 300 });
        im.onerror = () => resolve({ w: 300, h: 300 });
        im.src = src;
    });
    // Fits a picture's size into a box `side` long (its longer side).
    const fitSize = (w, h, side) => { const s = side / Math.max(w, h, 1); return { w: Math.round(w * s), h: Math.round(h * s) }; };
    const pickFiles = (multiple) => new Promise((resolve) => {
        const inp = el('input', { type: 'file', accept: 'image/*', style: 'display:none' });
        if (multiple) inp.multiple = true;
        inp.addEventListener('change', () => { resolve(Array.from(inp.files || [])); inp.remove(); });
        document.body.append(inp);
        inp.click();
    });

    // ----- Data -----
    // A note's lettering, as a part of its width (a text box that fits its text keeps its own).
    const NOTE_FONT = 0.085;
    const noteFont = it => Math.max(6, it.fs || it.w * NOTE_FONT);
    const isWhite = it => String(it.color).toLowerCase() === '#ffffff';
    const cleanItem = (it) => {
        if (!it || typeof it !== 'object' || typeof it.id !== 'string') return null;
        const o = { id: it.id, type: it.type === 'note' ? 'note' : 'img', x: num(it.x, 0), y: num(it.y, 0), w: Math.max(4, num(it.w, 200)), h: Math.max(4, num(it.h, 200)) };
        if (num(it.r, 0)) o.r = num(it.r, 0);
        if (o.type === 'img') { if (typeof it.src !== 'string' || !it.src) return null; o.src = it.src; if (it.draw) o.draw = true; }
        if (o.type === 'note') { o.text = typeof it.text === 'string' ? it.text : ''; o.color = typeof it.color === 'string' ? it.color : NOTE_COLORS[0]; }
        // (A text box that fits its text: its lettering's size, apart from its width.)
        if (o.type === 'note' && num(it.fs, 0) > 0) o.fs = num(it.fs, 0);
        // (And the width its side was dragged to: the text wraps to it.)
        if (o.fs && num(it.tw, 0) > 0) o.tw = num(it.tw, 0);
        if (typeof it.nodeId === 'string' && it.nodeId) o.nodeId = it.nodeId;
        if (typeof it.crit === 'string') o.crit = it.crit;
        // Its sub-row under the criterion: the flowchart node (or option) it's under there.
        if (typeof it.sub === 'string' && it.sub) o.sub = it.sub;
        if (typeof it.combo === 'string' && it.combo) o.combo = it.combo;
        // A node written under a criterion in the flowchart (its _vmId).
        if (typeof it.cnode === 'string' && it.cnode) o.cnode = it.cnode;
        // A text box's picture, shown above its text.
        if (o.type === 'note' && typeof it.pic === 'string' && it.pic) o.pic = it.pic;
        // Pugh scores, by criterion (the highest is the best).
        if (it.scores && typeof it.scores === 'object') {
            const sc = Object.fromEntries(Object.entries(it.scores).filter(([, x]) => Number.isFinite(x)));
            if (Object.keys(sc).length) o.scores = sc;
        }
        if (it.fold) o.fold = true; // folded in the Pugh matrix
        // Comes from a picture in a criterion's border on a board.
        if (typeof it.from === 'string' && it.from) { o.from = it.from; o.fromB = String(it.fromB || ''); o.fromC = String(it.fromC || ''); }
        if (it.z) o.z = num(it.z, 0);
        return o;
    };
    const cleanItems = arr => (Array.isArray(arr) ? arr.map(cleanItem).filter(Boolean) : []);

    // ----- The canvas -----
    // cfg: items(), pos(it), setPos(it, x, y), back(world) draws what's behind
    // the items, decorate(it, node), tap(it, ev, wasSelected) -> true if used,
    // bgTap(point, ev), dblBg(point), before() (for undo), changed(),
    // dropped(items), bounds() -> {x0,y0,x1,y1} of the background, onSel().
    function makeCanvas(host, cfg) {
        const v = { x: 40, y: 40, k: 0.5 };
        const sel = new Set();
        const world = el('div', { class: 'ib-world' });
        host.classList.add('ib-canvas');
        host.append(world);
        const api = { v, sel, host, world };
        const byId = id => cfg.items().find(i => i.id === id);
        // Not drawn: what's in a folded combination.
        const shownItems = () => cfg.items().filter(i => !(cfg.hidden && cfg.hidden(i)));

        const apply = () => {
            world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`;
            host.style.setProperty('--inv', String(1 / v.k));
            // The dots keep their size and spacing at every zoom; they only follow the pan.
            host.style.backgroundPosition = `${v.x}px ${v.y}px`;
            if (cfg.onView) cfg.onView(v);
        };
        const toWorld = (cx, cy) => { const r = host.getBoundingClientRect(); return { x: (cx - r.left - v.x) / v.k, y: (cy - r.top - v.y) / v.k }; };
        const zoomAt = (cx, cy, f) => {
            const r = host.getBoundingClientRect();
            const k2 = clamp(v.k * f, MIN_K, MAX_K);
            const px = cx - r.left;
            const py = cy - r.top;
            v.x = px - (px - v.x) * (k2 / v.k);
            v.y = py - (py - v.y) * (k2 / v.k);
            v.k = k2;
            apply();
        };
        api.zoomBy = (f) => { const r = host.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, f); };
        api.toWorld = toWorld;
        api.center = () => { const r = host.getBoundingClientRect(); return toWorld(r.left + r.width / 2, r.top + r.height / 2); };

        const boundsOf = (items) => {
            let b = null;
            const add = (x0, y0, x1, y1) => { if (!b) b = { x0, y0, x1, y1 }; else { b.x0 = Math.min(b.x0, x0); b.y0 = Math.min(b.y0, y0); b.x1 = Math.max(b.x1, x1); b.y1 = Math.max(b.y1, y1); } };
            items.forEach((it) => { const p = cfg.pos(it); const s = it.r ? Math.hypot(it.w, it.h) / 2 : 0; const sx = s || it.w / 2; const sy = s || it.h / 2; add(p.x - sx, p.y - sy, p.x + sx, p.y + sy); });
            return { b, add };
        };
        api.items = () => cfg.items();
        api.fit = (only) => {
            const { b: bi } = boundsOf(only || shownItems());
            let b = bi;
            const bb = !only && cfg.bounds ? cfg.bounds() : null;
            if (bb) b = bi ? { x0: Math.min(bi.x0, bb.x0), y0: Math.min(bi.y0, bb.y0), x1: Math.max(bi.x1, bb.x1), y1: Math.max(bi.y1, bb.y1) } : bb;
            const W = host.clientWidth || 800;
            const H = host.clientHeight || 600;
            if (!b) { v.k = 0.6; v.x = W / 2; v.y = H / 2; apply(); return; }
            const pad = 60;
            const k = clamp(Math.min((W - pad * 2) / Math.max(1, b.x1 - b.x0), (H - pad * 2) / Math.max(1, b.y1 - b.y0)), MIN_K, only ? 1.5 : 2);
            v.k = k;
            v.x = (W - (b.x1 - b.x0) * k) / 2 - b.x0 * k;
            v.y = (H - (b.y1 - b.y0) * k) / 2 - b.y0 * k;
            apply();
        };

        const place = (node, it) => {
            const p = cfg.pos(it);
            node.style.left = `${p.x - it.w / 2}px`;
            node.style.top = `${p.y - it.h / 2}px`;
            node.style.width = `${it.w}px`;
            node.style.height = `${it.h}px`;
            node.style.transform = it.r ? `rotate(${it.r}deg)` : '';
            if (it.type === 'note') node.style.fontSize = `${noteFont(it)}px`;
        };
        // A text box (white, no picture) is as big as its text: as wide as its longest line,
        // up to the width it was made with (then the text wraps), and as tall as its lines.
        // Dragged by a side (it.tw), it is that wide, and the text wraps to it.
        // Its top left corner stays where it is (its top right one, dragged by the left side).
        const fits = it => it.type === 'note' && !it.pic && isWhite(it) && !!cfg.fitText && cfg.fitText(it);
        const fitBox = (node, it, fromLeft) => {
            if (!it.fs) it.fs = it.w * NOTE_FONT;
            node.style.fontSize = `${noteFont(it)}px`;
            node.style.width = it.tw ? `${it.tw}px` : 'max-content';
            node.style.maxWidth = it.tw ? '' : `${it.fs / NOTE_FONT}px`;
            node.style.height = 'auto';
            // (A pixel over: the measure is rounded, and a hair too narrow wraps the last word.)
            const w = it.tw || node.offsetWidth + 1;
            const h = node.offsetHeight;
            node.style.maxWidth = '';
            if (h && (w !== it.w || h !== it.h)) {
                const a = (it.r || 0) * Math.PI / 180;
                const dx = (w - it.w) / 2 * (fromLeft ? -1 : 1);
                const dy = (h - it.h) / 2;
                it.x += dx * Math.cos(a) - dy * Math.sin(a);
                it.y += dx * Math.sin(a) + dy * Math.cos(a);
                it.w = w;
                it.h = h;
            }
            place(node, it);
        };
        // Given a colour or a picture: a note of its full size again.
        const unfit = (it) => {
            const w = it.fs / NOTE_FONT;
            it.h = it.pic ? Math.max(it.h, w * 0.75 + it.h) : Math.max(it.h, w * 0.75);
            it.w = w;
            delete it.fs;
            delete it.tw;
        };
        api.render = () => {
            world.innerHTML = '';
            const backLayer = el('div', { class: 'ib-back' });
            world.append(backLayer);
            if (cfg.back) cfg.back(backLayer, api);
            const items = shownItems().sort((a, b) => (a.z || 0) - (b.z || 0));
            const ids = new Set(items.map(i => i.id));
            Array.from(sel).forEach((id) => { if (!ids.has(id)) sel.delete(id); });
            items.forEach((it) => {
                const fit = fits(it);
                if (it.fs && !fit) unfit(it);
                const node = el('div', { class: `ib-item ib-${it.type}${fit ? ' ib-fit' : ''}${sel.has(it.id) ? ' ib-sel' : ''}`, 'data-id': it.id });
                if (it.type === 'img') {
                    const src = cfg.srcOf ? cfg.srcOf(it.src) : it.src;
                    node.append(src ? el('img', { src, draggable: 'false', alt: '' }) : el('div', { class: 'ib-missing', text: '…' }));
                } else {
                    node.style.background = it.color || NOTE_COLORS[0];
                    if (isWhite(it)) node.classList.add('ib-textbox');
                    // A picture above the text.
                    if (it.pic) {
                        node.classList.add('ib-haspic');
                        const ps = cfg.srcOf ? cfg.srcOf(it.pic) : it.pic;
                        node.append(el('div', { class: 'ib-note-pic' }, ps ? el('img', { src: ps, draggable: 'false', alt: '' }) : null));
                    } else if (cfg.emptyPic && cfg.emptyPic(it)) {
                        // A text idea: an empty picture above its text, to put a picture or a drawing in.
                        node.classList.add('ib-haspic');
                        const pic = el('div', { class: 'ib-note-pic empty' });
                        if (!cfg.readOnly) {
                            const btn = (text, title, fn) => {
                                const b = el('button', { class: 'ib-ui', type: 'button', text, title });
                                b.addEventListener('pointerdown', e => e.stopPropagation());
                                b.addEventListener('click', (e) => { e.stopPropagation(); fn(it); });
                                return b;
                            };
                            if (cfg.addPic) pic.append(btn('🖼', 'Put a picture in (it goes on the flowchart node too)', cfg.addPic));
                            if (cfg.drawPic) pic.append(btn('🎨', 'Draw it (the drawing goes on the flowchart node too)', cfg.drawPic));
                        }
                        node.append(pic);
                    }
                    node.append(el('div', { class: 'ib-note-text', text: it.text || '' }));
                    if (cfg.addPic && !cfg.readOnly) {
                        const b = el('button', { class: 'ib-picbtn ib-ui', type: 'button', text: it.pic ? '🖼' : '＋🖼', title: it.pic ? 'Change the picture' : 'Add a picture above the text' });
                        b.addEventListener('pointerdown', e => e.stopPropagation());
                        b.addEventListener('click', (e) => { e.stopPropagation(); cfg.addPic(it); });
                        node.append(b);
                    }
                }
                if (sel.has(it.id) && sel.size === 1 && !cfg.readOnly) {
                    if (fit) {
                        const tip = 'Drag to set the width (the text wraps) · double-click: fit the text again';
                        node.append(el('div', { class: 'ib-h ib-h-side ib-h-l', title: tip }), el('div', { class: 'ib-h ib-h-side', title: tip }));
                    }
                    node.append(el('div', { class: 'ib-h ib-h-scale', title: 'Drag to scale' }), el('div', { class: 'ib-h ib-h-rot', title: 'Drag to rotate (Shift: 15° steps)' }));
                }
                if (cfg.decorate) cfg.decorate(it, node);
                place(node, it);
                world.append(node);
                if (fit) fitBox(node, it);
            });
            apply();
            if (cfg.onSel) cfg.onSel();
        };
        api.select = (ids) => { sel.clear(); (ids || []).forEach(id => sel.add(id)); api.render(); };
        api.selected = () => Array.from(sel).map(byId).filter(Boolean);
        // Made in the drawing screen: marked so, or (made before they were marked) the exact
        // size of its canvas. It opens for editing, where a picture opens full screen.
        api.isDrawing = (it) => {
            if (!it || it.type !== 'img') return false;
            if (it.draw) return true;
            const n = api.nodeOf(it.id);
            const im = n && n.querySelector('img');
            return !!im && im.naturalWidth === 1600 && im.naturalHeight === 1000;
        };
        const opensToEdit = it => !!cfg.editDrawing && !cfg.readOnly && api.isDrawing(it);
        api.nodeOf = id => world.querySelector(`.ib-item[data-id="${CSS.escape(id)}"]`);

        // ----- Pointers -----
        const pts = new Map();
        let g = null;
        const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
        const ang = (a, c) => Math.atan2(a.y - c.y, a.x - c.x);
        const twoPts = () => Array.from(pts.values()).slice(0, 2);
        host.addEventListener('pointerdown', (e) => {
            if (e.target.closest('.ib-ui, [contenteditable="true"]')) return;
            if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
            try { host.setPointerCapture(e.pointerId); } catch (err) { /* fine */ }
            // A mouse is one pointer: one left over from a release that never
            // arrived (it ended on the ranking cards, a redraw...) would make this
            // a two-finger pinch, and the drag would do nothing.
            if (e.pointerType === 'mouse' || pts.size >= 2) pts.clear();
            if (g && g.box) g.box.remove();
            pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (pts.size === 2) {
                const [a, b] = twoPts();
                const one = sel.size === 1 && !cfg.readOnly ? byId(Array.from(sel)[0]) : null;
                const onItem = one && g && g.kind === 'move' && g.it === one;
                if (onItem) {
                    g = { kind: 'ipinch', it: one, d0: dist(a, b), a0: Math.atan2(b.y - a.y, b.x - a.x), w0: one.w, h0: one.h, fs0: one.fs, tw0: one.tw, r0: one.r || 0, started: !!g.moved };
                    if (!g.started) cfg.before();
                } else {
                    g = { kind: 'pinch', d0: dist(a, b), c0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, v0: { ...v } };
                }
                return;
            }
            if (pts.size > 2) return;
            const wp = toWorld(e.clientX, e.clientY);
            const handle = e.target.closest('.ib-h');
            const itEl = e.target.closest('.ib-item');
            if (e.button === 1) { g = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y, moved: true }; return; }
            if (handle && itEl && !cfg.readOnly) {
                const it = byId(itEl.dataset.id);
                if (!it) return;
                if (handle.classList.contains('ib-h-side')) {
                    g = { kind: 'side', it, left: handle.classList.contains('ib-h-l'), sx: e.clientX, sy: e.clientY, w0: it.w, moved: false };
                    e.preventDefault();
                    return;
                }
                cfg.before();
                const p0 = cfg.pos(it);
                const c = { x: p0.x, y: p0.y };
                g = { kind: handle.classList.contains('ib-h-rot') ? 'rot' : 'scale', it, c, w0: it.w, h0: it.h, fs0: it.fs, tw0: it.tw, r0: it.r || 0, d0: Math.max(1, dist(wp, c)), a0: ang(wp, c) };
                e.preventDefault();
                return;
            }
            // Shift + drag (on the background or on an item): a rectangle that selects what it
            // touches, added to the selection. Shift + click on an item still picks just it.
            if (e.shiftKey && e.button === 0 && cfg.rectSelect && cfg.rectSelect()) {
                g = { kind: 'rect', id: itEl ? itEl.dataset.id : null, sx: e.clientX, sy: e.clientY, box: null };
                e.preventDefault();
                return;
            }
            if (itEl) {
                const it = byId(itEl.dataset.id);
                if (!it) return;
                const was = sel.has(it.id);
                // (While picking for a combination, Shift + click picks like a click.)
                if ((e.shiftKey || e.ctrlKey || e.metaKey) && !(cfg.picking && cfg.picking())) { if (was) sel.delete(it.id); else sel.add(it.id); api.render(); g = { kind: 'none' }; return; }
                if (!was) { sel.clear(); sel.add(it.id); api.render(); }
                const start = new Map(api.selected().map((x) => { const p = cfg.pos(x); return [x.id, { x: p.x, y: p.y }]; }));
                g = { kind: 'move', it, was, sx: e.clientX, sy: e.clientY, start, moved: false };
                e.preventDefault();
                return;
            }
            g = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y, moved: false, wp };
        });
        host.addEventListener('pointermove', (e) => {
            if (!pts.has(e.pointerId)) return;
            pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (!g) return;
            if (g.kind === 'pinch' && pts.size >= 2) {
                const [a, b] = twoPts();
                const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
                const r = host.getBoundingClientRect();
                const k2 = clamp(g.v0.k * dist(a, b) / Math.max(1, g.d0), MIN_K, MAX_K);
                // The world point under the first centre stays under the fingers.
                const wx = (g.c0.x - r.left - g.v0.x) / g.v0.k;
                const wy = (g.c0.y - r.top - g.v0.y) / g.v0.k;
                v.k = k2;
                v.x = c.x - r.left - wx * k2;
                v.y = c.y - r.top - wy * k2;
                apply();
                return;
            }
            if (g.kind === 'ipinch' && pts.size >= 2) {
                const [a, b] = twoPts();
                const f = dist(a, b) / Math.max(1, g.d0);
                g.it.w = Math.max(8, g.w0 * f);
                g.it.h = Math.max(8, g.h0 * f);
                if (g.fs0) g.it.fs = g.fs0 * f;
                    if (g.tw0) g.it.tw = g.tw0 * f;
                g.it.r = Math.round((g.r0 + (Math.atan2(b.y - a.y, b.x - a.x) - g.a0) * 180 / Math.PI) * 10) / 10;
                const n = api.nodeOf(g.it.id);
                if (n) place(n, g.it);
                return;
            }
            if (pts.size > 1) return;
            if (g.kind === 'move') {
                const dx = (e.clientX - g.sx) / v.k;
                const dy = (e.clientY - g.sy) / v.k;
                if (!g.moved) {
                    if (Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 5 || cfg.readOnly) return;
                    g.moved = true;
                    cfg.before();
                }
                api.selected().forEach((x) => {
                    const s = g.start.get(x.id);
                    if (!s) return;
                    cfg.setPos(x, s.x + dx, s.y + dy);
                    const n = api.nodeOf(x.id);
                    if (n) place(n, x);
                });
                // The others make room where they'd land (the morph rows).
                if (cfg.dragging) cfg.dragging(api.selected());
            } else if (g.kind === 'rect') {
                if (!g.box) {
                    if (Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 5) return;
                    g.box = el('div', { class: 'rect-select-box' });
                    document.body.append(g.box);
                }
                g.box.style.left = `${Math.min(g.sx, e.clientX)}px`;
                g.box.style.top = `${Math.min(g.sy, e.clientY)}px`;
                g.box.style.width = `${Math.abs(e.clientX - g.sx)}px`;
                g.box.style.height = `${Math.abs(e.clientY - g.sy)}px`;
            } else if (g.kind === 'side') {
                if (!g.moved) {
                    if (Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 3) return;
                    g.moved = true;
                    cfg.before();
                }
                // (How far along the box's own width, turned or not.)
                const a = (g.it.r || 0) * Math.PI / 180;
                const d = ((e.clientX - g.sx) * Math.cos(a) + (e.clientY - g.sy) * Math.sin(a)) / v.k;
                g.it.tw = Math.round(Math.max(noteFont(g.it) * 3.5, g.w0 + (g.left ? -d : d)));
                const n = api.nodeOf(g.it.id);
                if (n) fitBox(n, g.it, g.left);
            } else if (g.kind === 'scale' || g.kind === 'rot') {
                const wp = toWorld(e.clientX, e.clientY);
                if (g.kind === 'scale') {
                    const f = dist(wp, g.c) / g.d0;
                    g.it.w = Math.max(8, g.w0 * f);
                    g.it.h = Math.max(8, g.h0 * f);
                    if (g.fs0) g.it.fs = g.fs0 * f;
                    if (g.tw0) g.it.tw = g.tw0 * f;
                } else {
                    let r = g.r0 + (ang(wp, g.c) - g.a0) * 180 / Math.PI;
                    if (e.shiftKey) r = Math.round(r / 15) * 15;
                    r = ((r % 360) + 540) % 360 - 180;
                    g.it.r = Math.round(r * 10) / 10;
                }
                const n = api.nodeOf(g.it.id);
                if (n) place(n, g.it);
            } else if (g.kind === 'pan') {
                if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 5) return;
                g.moved = true;
                v.x = g.vx + (e.clientX - g.sx);
                v.y = g.vy + (e.clientY - g.sy);
                apply();
            }
        });
        const up = (e) => {
            if (!pts.has(e.pointerId)) return;
            pts.delete(e.pointerId);
            if (!g) return;
            if (g.kind === 'pinch' || g.kind === 'ipinch') {
                if (pts.size === 0) {
                    if (g.kind === 'ipinch') { cfg.changed(); api.render(); }
                    g = null;
                } else if (g.kind === 'pinch') {
                    // One finger left: carry on panning from here.
                    const [a] = twoPts();
                    g = { kind: 'pan', sx: a.x, sy: a.y, vx: v.x, vy: v.y, moved: true };
                } else {
                    cfg.changed(); api.render(); g = { kind: 'none' };
                }
                return;
            }
            if (pts.size) return;
            const gg = g;
            g = null;
            if (gg.kind === 'move') {
                if (gg.moved) {
                    if (cfg.dropped) cfg.dropped(api.selected());
                    cfg.changed();
                    api.render();
                } else {
                    const used = cfg.tap && cfg.tap(gg.it, e, gg.was);
                    if (!used && gg.was && sel.size === 1 && gg.it.type === 'img' && !opensToEdit(gg.it)) api.preview(gg.it);
                }
            } else if (gg.kind === 'rect') {
                if (gg.box) {
                    const b = gg.box.getBoundingClientRect();
                    gg.box.remove();
                    shownItems().forEach((x) => {
                        const n = api.nodeOf(x.id);
                        const q = n && n.getBoundingClientRect();
                        if (q && q.right >= b.left && q.left <= b.right && q.bottom >= b.top && q.top <= b.bottom) sel.add(x.id);
                    });
                } else if (gg.id) { if (sel.has(gg.id)) sel.delete(gg.id); else sel.add(gg.id); }
                api.render();
            } else if (gg.kind === 'side') {
                if (gg.moved) { cfg.changed(); api.render(); }
            } else if (gg.kind === 'scale' || gg.kind === 'rot') {
                cfg.changed();
                api.render();
            } else if (gg.kind === 'pan' && !gg.moved) {
                if (sel.size) { sel.clear(); }
                if (cfg.bgTap) cfg.bgTap(gg.wp, e);
                api.render();
            }
        };
        host.addEventListener('pointerup', up);
        host.addEventListener('pointercancel', up);
        host.addEventListener('lostpointercapture', (e) => { if (pts.has(e.pointerId)) up(e); });
        host.addEventListener('wheel', (e) => {
            // Something that scrolls by itself under the mouse keeps its scrolling.
            for (let n = e.target; n && n !== host; n = n.parentElement) {
                if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return;
            }
            e.preventDefault();
            // The wheel zooms at the mouse, whatever steps it sends (as in the
            // flowchart); Shift + wheel or a sideways scroll moves across.
            const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
            const dx = e.deltaX * unit, dy = e.deltaY * unit;
            if (!e.ctrlKey && (e.shiftKey || Math.abs(dx) > Math.abs(dy))) {
                v.x -= dx || dy;
                apply();
                return;
            }
            zoomAt(e.clientX, e.clientY, Math.exp(-clamp(dy * (e.ctrlKey ? 0.01 : 0.0018), -0.5, 0.5)));
        }, { passive: false });
        host.addEventListener('contextmenu', (e) => {
            if (e.target.closest('.ib-ui, [contenteditable="true"]') || !cfg.contextMenu || cfg.readOnly) return;
            e.preventDefault();
            cfg.contextMenu(e, toWorld(e.clientX, e.clientY));
        });
        host.addEventListener('dblclick', (e) => {
            // (A click in between may have drawn the items again, leaving the
            // double-click on what was there before: what's under the pointer now.)
            const under = document.elementFromPoint(e.clientX, e.clientY);
            const itEl = e.target.closest('.ib-item') || (under && host.contains(under) ? under.closest('.ib-item') : null);
            if (!itEl) { if (cfg.dblBg) cfg.dblBg(toWorld(e.clientX, e.clientY), e); return; }
            const it = byId(itEl.dataset.id);
            if (!it) return;
            // A side handle: as wide as its text again.
            if (!cfg.readOnly && [e.target, under].some(x => x && x.closest && x.closest('.ib-h-side'))) {
                if (it.tw) { cfg.before(); delete it.tw; api.render(); cfg.changed(); }
                return;
            }
            if (opensToEdit(it)) cfg.editDrawing(it);
            else if (it.type === 'img') api.preview(it);
            else if (!cfg.readOnly) api.editNote(it);
        });

        api.editNote = (it) => {
            const node = api.nodeOf(it.id);
            const t = node && node.querySelector('.ib-note-text');
            if (!t) return;
            t.contentEditable = 'true';
            t.focus();
            const r = document.createRange();
            r.selectNodeContents(t);
            if (it.text !== NEW_IDEA) r.collapse(false);   // else typing replaces it
            const s = window.getSelection();
            s.removeAllRanges();
            s.addRange(r);
            t.addEventListener('keydown', (ev) => { ev.stopPropagation(); if (ev.key === 'Escape') t.blur(); });
            // Enter: a new line (a plain line break, so it's kept as one).
            t.addEventListener('beforeinput', (ev) => { if (ev.inputType === 'insertParagraph') { ev.preventDefault(); document.execCommand('insertLineBreak'); } });
            // (The box grows and shrinks with its text while typing.)
            t.addEventListener('input', () => { if (fits(it)) fitBox(node, it); });
            t.addEventListener('blur', () => {
                t.contentEditable = 'false';
                const text = t.innerText.replace(/\n+$/, '');
                if (text !== (it.text || '')) { cfg.before(); it.text = text; if (cfg.noteEdited) cfg.noteEdited(it); cfg.changed(); }
                api.render();
            }, { once: true });
        };

        // ----- Full-screen preview (←/→ step through the pictures) -----
        api.preview = (it) => {
            const imgs = shownItems().filter(x => x.type === 'img');
            let i = Math.max(0, imgs.indexOf(it));
            const ov = el('div', { class: 'ib-preview' });
            const im = el('img', { alt: '' });
            const cap = el('div', { class: 'ib-preview-cap' });
            const show = () => { const x = imgs[i]; im.src = (cfg.srcOf ? cfg.srcOf(x.src) : x.src) || ''; cap.textContent = imgs.length > 1 ? `${i + 1} / ${imgs.length}` : ''; };
            const close = () => { ov.remove(); document.removeEventListener('keydown', key, true); };
            const key = (ev) => {
                if (ev.key === 'Escape') { close(); }
                else if (ev.key === 'ArrowRight') { i = (i + 1) % imgs.length; show(); }
                else if (ev.key === 'ArrowLeft') { i = (i - 1 + imgs.length) % imgs.length; show(); }
                else return;
                ev.preventDefault();
                ev.stopImmediatePropagation();
            };
            const nav = (d, label) => el('button', { class: 'ib-preview-nav', type: 'button', text: label, onclick: (ev) => { ev.stopPropagation(); i = (i + d + imgs.length) % imgs.length; show(); } });
            ov.append(im, cap, el('button', { class: 'ib-preview-x', type: 'button', text: '✕', title: 'Close (Esc)', onclick: close }));
            if (imgs.length > 1) ov.append(Object.assign(nav(-1, '‹'), { style: 'left:12px' }), Object.assign(nav(1, '›'), { style: 'right:12px' }));
            ov.addEventListener('click', (ev) => { if (ev.target === ov || ev.target === im) close(); });
            document.addEventListener('keydown', key, true);
            document.body.append(ov);
            show();
        };

        apply();
        return api;
    }

    // ----- A picker of flowchart nodes -----
    // photos: only nodes with a picture, several can be picked. Otherwise one
    // node of any kind (search by name).
    function pickNodes(app, { photos, title, onDone }) {
        const list = [];
        const walk = (n, depth) => {
            if (!n || typeof n !== 'object') return;
            const name = String(n.name || '').trim();
            const scaffold = n._critG || n._critTop || n._colViewId;
            if (depth > 0 && !scaffold && (n._nodePhotoUrl || (!photos && name && !app.isPlaceholderNodeData(n)))) {
                if (!photos || n._nodePhotoUrl) list.push(n);
            }
            (n.children || []).forEach(c => walk(c, depth + 1));
        };
        const root = app._critView && app._critView.real ? app._critView.real : app.rootData;
        walk(root, 0);
        const ov = el('div', { class: 'ib-modal-back' });
        const box = el('div', { class: 'ib-modal' });
        const picked = new Set();
        const search = el('input', { class: 'ib-search', type: 'search', placeholder: 'Search nodes' });
        const grid = el('div', { class: photos ? 'ib-pick-grid' : 'ib-pick-list' });
        const addBtn = el('button', { class: 'ib-btn ib-primary', type: 'button', text: 'Add' });
        const close = () => ov.remove();
        const draw = () => {
            grid.innerHTML = '';
            const q = search.value.trim().toLowerCase();
            const shown = list.filter(n => !q || String(n.name || '').toLowerCase().includes(q));
            if (!shown.length) grid.append(el('div', { class: 'ib-empty-note', text: photos ? 'No nodes with pictures in this flowchart yet.' : 'No nodes match.' }));
            shown.slice(0, 400).forEach((n) => {
                // A picture that can't be loaded (a reference to one that was never
                // found) isn't offered - there'd be nothing to add.
                const src = n._nodePhotoUrl ? (typeof app.ibSrc === 'function' ? app.ibSrc(n._nodePhotoUrl) : n._nodePhotoUrl) : '';
                if (photos && !src) return;
                const img = src ? el('img', { src, alt: '' }) : null;
                const tile = el('button', { class: `ib-pick${picked.has(n) ? ' on' : ''}`, type: 'button', title: n.name || '' },
                    img,
                    el('span', { text: String(n.name || '').trim() || '(picture)' }));
                if (img && photos) img.addEventListener('error', () => { tile.remove(); if (!grid.querySelector('.ib-pick, .ib-empty-note')) grid.append(el('div', { class: 'ib-empty-note', text: 'No nodes with pictures in this flowchart yet.' })); });
                tile.addEventListener('click', () => {
                    if (!photos) { close(); onDone([n]); return; }
                    if (picked.has(n)) picked.delete(n); else picked.add(n);
                    addBtn.textContent = picked.size ? `Add ${picked.size}` : 'Add';
                    draw();
                });
                grid.append(tile);
            });
        };
        addBtn.addEventListener('click', () => { if (!picked.size) return; close(); onDone(Array.from(picked)); });
        search.addEventListener('input', draw);
        search.addEventListener('keydown', e => e.stopPropagation());
        box.append(el('div', { class: 'ib-modal-head' }, el('b', { text: title }), el('button', { class: 'ib-btn', type: 'button', text: '✕', onclick: close })), search, grid,
            photos ? el('div', { class: 'ib-modal-foot' }, addBtn) : null);
        ov.append(box);
        ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
        document.body.append(ov);
        draw();
        setTimeout(() => search.focus(), 30);
    }

    // ----- A picker of morph rows (the criteria), with a new one at the end -----
    function pickRow(app, title, onDone) {
        const rows = app.vmRows().filter(r => !r.loose);
        const ov = el('div', { class: 'ib-modal-back' });
        const close = () => ov.remove();
        const list = el('div', { class: 'ib-pick-list' });
        rows.forEach(r => list.append(el('button', { class: 'ib-pick', type: 'button', onclick: () => { close(); onDone(r.id, r.name); } }, el('span', { text: r.sub ? `　${r.name || '(no name)'}` : `🟨 ${r.name || '(no name)'}` }))));
        if (app.vmCardMode()) {
            list.append(el('button', { class: 'ib-pick', type: 'button', onclick: () => {
                const it = app.vmCardNewItem();
                if (!it) return;
                close();
                onDone(it.id, it.text);
            } }, el('span', { text: '＋ New checklist item…' })));
        } else list.append(el('button', { class: 'ib-pick', type: 'button', onclick: () => {
            const n = prompt('New criterion (a row in the morph matrix)');
            if (!n || !n.trim()) return;
            if (!Array.isArray(app.criteria)) app.criteria = [];
            const c = { id: `cr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name: n.trim() };
            app.criteria.push(c);
            app.vmRowAdd(c.id);
            app.autosave();
            close();
            onDone(c.id, c.name);
        } }, el('span', { text: '＋ New criterion…' })));
        const box = el('div', { class: 'ib-modal' },
            el('div', { class: 'ib-modal-head' }, el('b', { text: title }), el('button', { class: 'ib-btn', type: 'button', text: '✕', onclick: close })),
            rows.length ? null : el('div', { class: 'ib-empty-note', text: app.vmCardMode() ? 'No checklist items yet - make the first row.' : 'No criteria yet - make the first row.' }),
            list);
        ov.append(box);
        ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
        document.body.append(ov);
    }

    const methods = {
        // Copies of pictures (from a board or a node) into a morph row.
        ibSendToMorph(items, title) {
            const imgs = items.filter(it => it.type === 'img' && it.src);
            if (!imgs.length) return;
            pickRow(this, title || `Add ${imgs.length === 1 ? 'the picture' : `${imgs.length} pictures`} to which row?`, (rowId, rowName) => {
                const copies = imgs.map((it) => {
                    const o = { id: uid('it'), type: 'img', src: it.src, w: it.w, h: it.h, x: 0, y: 0 };
                    if (it.nodeId) o.nodeId = it.nodeId;
                    return o;
                });
                this._vmTarget = rowId;
                this._vmCombo = null;
                this.morphAddItems(copies);
                this.showNotification(`Added to "${rowName}" in the morph matrix`);
            });
        },
        // 🧩 on a selected node that has a picture.
        async ibNodeToMorph(data) {
            const items = await this.ibFromNodes([data]);
            if (items.length) this.ibSendToMorph(items, `Add "${String(data.name || '').trim() || 'this picture'}" to which morph row?`);
        },

        // ----- Data in and out (called from script.js) -----
        sanitizeBoards(raw) {
            const list = (raw && Array.isArray(raw.list) ? raw.list : []).filter(b => b && typeof b.id === 'string').map(b => ({
                id: b.id,
                name: typeof b.name === 'string' && b.name.trim() ? b.name : 'Board',
                category: typeof b.category === 'string' ? b.category : '',
                items: cleanItems(b.items),
                frames: (Array.isArray(b.frames) ? b.frames : []).filter(f => f && typeof f.crit === 'string').map(f => ({ id: typeof f.id === 'string' ? f.id : uid('fr'), crit: f.crit, x: num(f.x, 0), y: num(f.y, 0), w: Math.max(160, num(f.w, 900)), h: Math.max(120, num(f.h, 520)) }))
            }));
            if (!list.length) return null;
            return { list, active: list.some(b => b.id === (raw && raw.active)) ? raw.active : list[0].id };
        },
        sanitizeVMorph(raw) {
            if (!raw || typeof raw !== 'object') return null;
            const items = cleanItems(raw.items);
            const combos = (Array.isArray(raw.combos) ? raw.combos : []).filter(c => c && typeof c.id === 'string').map((c) => {
                const o = {
                    id: c.id,
                    name: typeof c.name === 'string' ? c.name : 'Combination',
                    picks: Array.isArray(c.picks) ? c.picks.filter(p => typeof p === 'string') : []
                };
                // Folded to its title bar.
                if (c.shut === true) o.shut = true;
                // An idea in the Pugh matrix: its scores, folded away there or not.
                if (c.fold === true) o.fold = true;
                if (c.scores && typeof c.scores === 'object') {
                    const sc = Object.entries(c.scores).filter(([, n]) => Number.isFinite(n));
                    if (sc.length) o.scores = Object.fromEntries(sc);
                }
                return o;
            });
            // Criterion nodes taken out of the matrix by hand (not brought back).
            const skip = Array.isArray(raw.skip) ? raw.skip.filter(s => typeof s === 'string') : [];
            // Board pictures taken out of the matrix by hand ("board item|criterion").
            const out = Array.isArray(raw.out) ? raw.out.filter(s => typeof s === 'string') : [];
            // The name given to the row of what's in no criterion.
            const loose = typeof raw.loose === 'string' ? raw.loose.trim() : '';
            // The Pugh matrix's weights, by criterion.
            const ws = raw.weights && typeof raw.weights === 'object' ? Object.entries(raw.weights).filter(([, n]) => Number.isFinite(n) && n >= 0) : [];
            // One of several: its id, name and rows (the criteria it shows).
            const own = {};
            if (typeof raw.id === 'string' && raw.id) own.id = raw.id;
            if (typeof raw.name === 'string' && raw.name.trim()) own.name = raw.name.trim();
            if (Array.isArray(raw.rows)) own.rows = raw.rows.filter(r => typeof r === 'string');
            // A Kanban card's matrix: its checklist items are the rows (vmCardRows).
            if (typeof raw.card === 'string' && raw.card) own.card = raw.card;
            // A card matrix's Pugh columns (checklist items) folded away.
            if (raw.cmpNotes && typeof raw.cmpNotes === 'object') {
                const cn = {};
                Object.keys(raw.cmpNotes).forEach((c) => { const n = raw.cmpNotes[c]; if (n && typeof n === 'object') { const k = {}; Object.keys(n).forEach((p) => { if (typeof n[p] === 'string' && n[p].trim()) k[p] = n[p]; }); if (Object.keys(k).length) cn[c] = k; } });
                if (Object.keys(cn).length) own.cmpNotes = cn;
            }
            if (raw.card && raw.hidden === true) own.hidden = true;
            // Pass / fail checks, their ✓ / ✗, and the datum (reference option).
            if (Array.isArray(raw.gates)) { const g = raw.gates.filter(r => typeof r === 'string'); if (g.length) own.gates = g; }
            if (raw.gatePass && typeof raw.gatePass === 'object') {
                const gp = {};
                Object.entries(raw.gatePass).forEach(([iid, m]) => { if (!m || typeof m !== 'object') return; const k = Object.entries(m).filter(([, v]) => typeof v === 'boolean'); if (k.length) gp[iid] = Object.fromEntries(k); });
                if (Object.keys(gp).length) own.gatePass = gp;
            }
            if (typeof raw.datum === 'string' && raw.datum) own.datum = raw.datum;
            if (Array.isArray(raw.foldItems)) { const f = raw.foldItems.filter(r => typeof r === 'string'); if (f.length) own.foldItems = f; }
            // Rows folded to a thin strip.
            if (Array.isArray(raw.foldRows)) { const f = raw.foldRows.filter(r => typeof r === 'string'); if (f.length) own.foldRows = f; }
            // A card matrix's Pugh scores: { checklist item id: { criterion id: score } }.
            if (raw.cardScores && typeof raw.cardScores === 'object') {
                const cs = {};
                Object.entries(raw.cardScores).forEach(([iid, m]) => {
                    if (!m || typeof m !== 'object') return;
                    const sc = Object.entries(m).filter(([, n]) => Number.isFinite(n));
                    if (sc.length) cs[iid] = Object.fromEntries(sc);
                });
                if (Object.keys(cs).length) own.cardScores = cs;
            }
            if (!own.id && !items.length && !combos.length && !skip.length && !out.length && !loose && !ws.length) return null;
            return Object.assign(own, { items, combos }, loose ? { loose } : null, ws.length ? { weights: Object.fromEntries(ws) } : null, skip.length ? { skip } : null, out.length ? { out } : null);
        },
        // Every morph matrix; one saved alone (old) becomes the first.
        sanitizeVMorphs(raw, old) {
            let list = (raw && Array.isArray(raw.list) ? raw.list : []).map(m => this.sanitizeVMorph(Object.assign({}, m, { id: typeof (m && m.id) === 'string' && m.id ? m.id : uid('mx') }))).filter(Boolean);
            if (!list.length) { const one = this.sanitizeVMorph(old); list = one ? [one] : []; }
            if (!list.length) return null;
            list.forEach((m, i) => { if (!m.id) m.id = uid('mx'); if (!m.name) m.name = i ? `Morph matrix ${i + 1}` : 'Morph matrix'; });
            // Pugh scores used to be ranks with 1 the best; now the highest is the
            // best. Saved before that: each criterion's scores turned round once.
            if (!(raw && raw.hiBest === true)) list.forEach(m => vmFlipScores(m));
            return { list, active: list.some(m => m.id === (raw && raw.active)) ? raw.active : list[0].id, hiBest: true };
        },
        // The criteria (rows) of the open matrix, in the flowchart's order.
        vmCrits(vm) {
            const m = vm || this.vmorph;
            if (m && m.card) return this.vmCardRows(m).map(r => ({ id: r.item.id, name: r.item.text }));
            const all = this.criteria || [];
            if (!m || !Array.isArray(m.rows)) return all;
            const on = new Set(m.rows);
            return all.filter(c => on.has(c.id));
        },
        // A criterion joins the open matrix's rows (when it lists them).
        vmRowAdd(id) {
            const vm = this.vmorph;
            if (vm && Array.isArray(vm.rows) && !vm.rows.includes(id)) vm.rows.push(id);
        },
        // ----- A Kanban card's morph matrix -----
        // An entry of vmorphs.list with card = the card's id, named after the
        // card. Its rows are the card's checklist items; the bullet nodes under
        // an item's node in the flowchart (the item's note, kanban.js) are that
        // row's ideas - a bullet with bullets under it is a sub-row, what's under
        // it its ideas. Ideas made here become bullets (vmCardPull).
        // The open matrix if it's a card's (not while the 🧩 Morph note is written).
        vmCardMode() {
            const m = this.vmorph;
            return m && m.card && !this._vmCritOnly ? m : null;
        },
        // Its card on the board: 'live', 'archived' or 'gone'.
        vmCardState(m) {
            const k = this.kanban;
            if (k && (k.cards || []).some(c => c.id === m.card)) return 'live';
            if (k && (k.archived || []).some(c => c.id === m.card)) return 'archived';
            return 'gone';
        },
        // [{ item, node }]: the card's checklist items (with text) and their nodes.
        vmCardRows(m) {
            const card = m && typeof this.kbCard === 'function' ? this.kbCard(m.card) : null;
            if (!card) return [];
            const cn = typeof this.kbFindNode === 'function' ? this.kbFindNode(card.id) : null;
            const kids = cn ? kidsOf(cn) : [];
            // (A checklist item called "Criteria" isn't an option to score: not a column.)
            return card.checklist.filter(it => String(it.text || '').trim() && !/^criteria$/i.test(String(it.text).replace(/[^\p{L}\p{N} ]/gu, '').trim())).map(item => ({ item, node: kids.find(c => c && c._kanban === `ck:${item.id}`) || null }));
        },
        // Card matrices are named after their card.
        vmCardNames() {
            if (typeof this.kbCard !== 'function') return;
            this.vmMatrices().forEach((m) => {
                const c = m.card && this.kbCard(m.card);
                if (c && c.title && m.name !== c.title) m.name = c.title;
            });
        },
        // 🧩 Morph matrix on a card: its matrix (made the first time), opened.
        vmCardMatrix(cardId) {
            const card = typeof this.kbCard === 'function' ? this.kbCard(cardId) : null;
            if (!card) return;
            if (typeof this.syncKanbanFlow === 'function') this.syncKanbanFlow();
            this.vmEnsure();
            let m = this.vmorphs.list.find(x => x.card === cardId);
            if (m && m.hidden) { delete m.hidden; this.autosave(); }
            if (!m) {
                m = { id: uid('mx'), name: card.title || 'Card', card: cardId, items: [], combos: [] };
                this.vmorphs.list.push(m);
                this.autosave();
            }
            if (this._ibMode !== 'morph') { this._vmKeepMatrix = true; try { this.toggleIdeaView('morph', true); } finally { this._vmKeepMatrix = false; } }
            this.vmMatrixOpen(m.id);
        },
        // Bullet nodes added, renamed or moved here go into the items' notes.
        vmCardPull() {
            if (typeof this.pullKanbanFlowEdits !== 'function') return;
            for (let i = 0; i < 4; i++) if (!this.pullKanbanFlowEdits()) break;
        },
        // A node's lasting id (kept when the flowchart is saved).
        vmNodeKey(n) {
            if (typeof n._id !== 'string' || !n._id) n._id = uid('n');
            return n._id;
        },
        // A new checklist item on the card (after another one, or last).
        vmCardNewItem(afterId, text) {
            const m = this.vmCardMode();
            const card = m && this.kbCard(m.card);
            if (!card) return null;
            const t = text !== undefined ? text : prompt(`New checklist item on "${card.title}"`);
            if (!t || !t.trim()) return null;
            const item = { id: uid('ck'), text: t.trim(), done: false };
            const at = card.checklist.findIndex(x => x.id === afterId);
            card.checklist.splice(at < 0 ? card.checklist.length : at + 1, 0, item);
            this.kanbanChanged();
            return item;
        },
        // ----- ⚖️ Add to Pugh (a selected node's button) -----
        // Where a node would go as a Pugh column: { card } for a node in a
        // Kanban card's branch (the card's Pugh matrix: its checklist items are
        // the columns), {} for any other (the flowchart's morph matrix: its
        // ideas are the columns). null where it makes no sense: a card, column
        // or checklist item itself (already a card or a column), the criteria's
        // own nodes, the Gantt branch.
        vmPughNodeTarget(d) {
            const data = d && d.data;
            if (!data || !d.parent || this.isPlaceholderNodeData(data) || this._critView) return null;
            if (!String(data.name || '').replace(/<[^>]*>/g, '').trim() && !data._nodePhotoUrl) return null;
            // (A bullet node under a checklist item can go: it becomes an item of its own.)
            if (typeof data._kanban === 'string' && !data._kanban.startsWith('bl:')) return null;
            let card = null;
            for (let a = d; a; a = a.parent) {
                const x = a.data;
                if (!x) continue;
                if (x._critId || x._critG || x._gantt || x._colViewId || x._critTop || x._critHost !== undefined || x._cardCritG || x._cardCrit || x._cardCritL) return null;
                if (!card && typeof x._kanban === 'string' && x._kanban !== 'root' && !/^(col|ck|row|bl):/.test(x._kanban) && typeof this.kbCard === 'function') card = this.kbCard(x._kanban);
            }
            return card ? { card } : {};
        },
        vmNodeToPugh(d) {
            const t = this.vmPughNodeTarget(d);
            if (!t) return;
            const data = d.data;
            const name = String(data.name || '').replace(/<[^>]*>/g, '').replace(/(\s*\(Simplify\?\))+\s*$/, '').replace(/\s+/g, ' ').trim();
            const key = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (t.card) {
                if (!name) { this.showNotification('Name the node first.'); return; }
                if (t.card.checklist.some(it => key(it.text) === key(name))) { this.showNotification(`"${name}" is already a column of "${t.card.title}"'s Pugh matrix.`); return; }
                if (typeof this.pushUndo === 'function') this.pushUndo();
                t.card.checklist.push({ id: uid('ck'), text: name, done: false });
                this.kanbanChanged();
                this.showNotification(`Added "${name}" to "${t.card.title}" - a column of its Pugh matrix.`);
                return;
            }
            // The flowchart's own matrix (not a card's), made if there's none.
            this.vmEnsure();
            const L = this.vmorphs;
            let main = L.list.find(m => m.id === L.active && !m.card) || L.list.find(m => !m.card && !m.hidden) || L.list.find(m => !m.card);
            if (!main) { main = { id: uid('mx'), name: 'Morph matrix', items: [], combos: [] }; L.list.push(main); }
            if (main.hidden) delete main.hidden;
            if (L.active !== main.id) { L.active = main.id; this._vmTarget = null; this._vmCombo = null; }
            if (name && (main.items || []).some(it => !it.combo && it.type === 'note' && key(it.text) === key(name))) {
                this.showNotification(`"${name}" is already a column of the Pugh matrix.`);
                return;
            }
            pickRow(this, `Add "${name || 'this picture'}" to the Pugh matrix - which criterion does it belong to?`, async (rowId, rowName) => {
                let items = data._nodePhotoUrl ? await this.ibFromNodes([data]) : [];
                if (!items.length) {
                    const w = clamp(Math.round(Math.sqrt(name.length) * 34), 200, 420);
                    items = [{ id: uid('it'), type: 'note', text: name, color: '#ffffff', w, h: Math.round(w * 0.75), x: 0, y: 0 }];
                }
                this._vmTarget = rowId;
                this._vmCombo = null;
                this.morphAddItems(items);
                this.showNotification(`Added "${name || 'the picture'}" under "${rowName}" - a column of the Pugh matrix.`);
            });
        },
        // ----- More than one matrix -----
        vmMatrices() { return this.vmorphs ? this.vmorphs.list : []; },
        vmMatrixOpen(id) {
            if (!this.vmorphs || !this.vmorphs.list.some(m => m.id === id)) return;
            if (this._vmRank) this._vmRank.dispose();
            this.vmorphs.active = id;
            this._ibHist.morph = { undo: [], redo: [] };
            this._vmPick.clear();
            this._vmCombo = null;
            this._vmComboMode = false;
            this._vmEditCombo = null;
            this._vmTarget = null;
            if (this._ibMorphCv) this._ibMorphCv.sel.clear();
            this.autosave();
            this.updateUndoRedoButtons();
            this.renderMorphView(true);
        },
        vmMatrixNew() {
            const n = prompt('Name of the new morph matrix', `Morph matrix ${this.vmMatrices().length + 1}`);
            if (n === null) return;
            // The one(s) showing every criterion keep the ones they have now.
            this.vmEnsure();
            this.vmorphs.list.forEach((m) => { if (!m.card && !Array.isArray(m.rows)) m.rows = (this.criteria || []).map(c => c.id); });
            const m = { id: uid('mx'), name: n.trim() || `Morph matrix ${this.vmorphs.list.length + 1}`, rows: [], items: [], combos: [] };
            this.vmorphs.list.push(m);
            this.vmMatrixOpen(m.id);
            this.showNotification(`"${m.name}" made: add its criteria with ＋ Criterion`);
        },
        vmMatrixRename() {
            const vm = this.vmorph;
            if (!vm) return;
            // A card's: the card is renamed.
            const card = vm.card && typeof this.kbCard === 'function' ? this.kbCard(vm.card) : null;
            if (card) {
                const t = prompt('Card title (the matrix is named after it)', card.title);
                if (t === null || !t.trim()) return;
                card.title = t.trim();
                vm.name = card.title;
                this.kanbanChanged();
                this.renderMorphView();
                return;
            }
            const n = prompt('Name of this morph matrix', vm.name || 'Morph matrix');
            if (n === null || !n.trim()) return;
            this.ibBefore('morph');
            vm.name = n.trim();
            this.ibChanged();
            this.renderMorphView();
        },
        // Its ideas made here stay in the flowchart, under their criteria.
        // ✕ on a card's tab: out of the tabs, kept (＋ brings it back).
        vmMatrixHide(id) {
            const m = this.vmorphs && this.vmorphs.list.find(x => x.id === id);
            if (!m) return;
            m.hidden = true;
            if (this.vmorph === m) {
                const next = this.vmorphs.list.find(x => !x.hidden);
                if (next) { this.vmMatrixOpen(next.id); return; }
            }
            this.autosave();
            this.renderMorphView();
        },
        // ＋ by the tabs: a Kanban card (one not in the tabs), or a new matrix.
        vmMatrixAddMenu(e) {
            document.querySelectorAll('.ib-menu').forEach(x => x.remove());
            const menu = el('div', { class: 'ib-menu ib-addmx-menu' });
            const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); };
            const away = (ev) => { if (!menu.contains(ev.target)) close(); };
            const item = (label, fn, tip) => { const b = el('button', { type: 'button', text: label, title: tip || '' }); b.addEventListener('click', () => { close(); fn(); }); menu.append(b); return b; };
            item('＋ New morph matrix', () => this.vmMatrixNew(), 'A matrix with criteria of its own');
            const k = this.kanban;
            const open = new Set((this.vmorphs ? this.vmorphs.list : []).filter(m => m.card && !m.hidden).map(m => m.card));
            const cards = k ? (k.cards || []).filter(c => !open.has(c.id)) : [];
            if (cards.length) {
                menu.append(el('div', { class: 'ib-menu-sep', text: 'Kanban cards' }));
                (k.columns || []).forEach((col) => {
                    const here = cards.filter(c => c.column === col.id);
                    if (!here.length) return;
                    menu.append(el('div', { class: 'ib-menu-sub', text: col.name || 'Column' }));
                    here.forEach(c => item(`🃏 ${c.title || 'Untitled card'}`, () => this.vmCardMatrix(c.id), `Open "${c.title}"'s morph matrix and Pugh matrix in a tab`));
                });
            } else if (k) {
                menu.append(el('div', { class: 'ib-menu-sub', text: 'Every Kanban card is in the tabs already' }));
            }
            document.body.append(menu);
            menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
            menu.style.top = `${Math.min(e.clientY + 8, window.innerHeight - menu.offsetHeight - 8)}px`;
            setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
        },
        vmMatrixDelete() {
            const vm = this.vmorph;
            if (!vm || (this.vmMatrices().length < 2 && !vm.card)) return;
            if (!confirm(vm.card ? `Delete the morph matrix of the card "${vm.name}" with its combinations and scores?\n\nIts ideas stay as bullets in the card's notes.` : `Delete the morph matrix "${vm.name}" with its combinations and scores?\n\nIts criteria and the ideas under them stay in the flowchart.`)) return;
            this.vmorphs.list = this.vmorphs.list.filter(m => m !== vm);
            if (!this.vmorphs.list.length) { this.vmorphs = null; this.autosave(); this.renderMorphView(true); return; }
            this.vmMatrixOpen(this.vmorphs.list[0].id);
        },
        // ＋ Criterion in a matrix with its own rows: one already in the
        // flowchart (in another matrix), or a new one.
        vmAddCriterionPick(afterId) {
            if (this.vmCardMode()) { if (this.vmCardNewItem(afterId)) this.renderMorphView(); return; }
            const vm = this.vmorph;
            const have = new Set(this.vmCrits().map(c => c.id));
            const others = vm && Array.isArray(vm.rows) ? (this.criteria || []).filter(c => !have.has(c.id)) : [];
            if (!others.length) { this.vmAddCriterion(afterId); return; }
            const ov = el('div', { class: 'ib-modal-back' });
            const close = () => ov.remove();
            const list = el('div', { class: 'ib-pick-list' });
            others.forEach(c => list.append(el('button', { class: 'ib-pick', type: 'button', onclick: () => {
                close();
                this.ibBefore('morph');
                const at = vm.rows.indexOf(afterId);
                vm.rows.splice(at < 0 ? vm.rows.length : at + 1, 0, c.id);
                this.ibChanged();
                this.renderMorphView();
            } }, el('span', { text: `🟨 ${c.name || '(no name)'}` }))));
            list.append(el('button', { class: 'ib-pick', type: 'button', onclick: () => { close(); this.vmAddCriterion(afterId); } }, el('span', { text: '＋ New criterion…' })));
            ov.append(el('div', { class: 'ib-modal' },
                el('div', { class: 'ib-modal-head' }, el('b', { text: `Add a criterion to "${vm.name}"` }), el('button', { class: 'ib-btn', type: 'button', text: '✕', onclick: close })),
                list));
            ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
            document.body.append(ov);
        },
        // A row out of the open matrix: the criterion and its ideas stay in the flowchart.
        vmRowRemove(id) {
            const vm = this.vmorph;
            if (!vm || !Array.isArray(vm.rows)) return;
            const c = (this.criteria || []).find(x => x.id === id);
            if (!confirm(`Take "${c ? c.name : 'this criterion'}" out of "${vm.name}"?\n\nIt stays in the flowchart with its ideas, and in any other matrix.`)) return;
            this.ibBefore('morph');
            vm.rows = vm.rows.filter(r => r !== id);
            // Its ideas leave this matrix (and its combinations).
            const gone = new Set(vm.items.filter(it => !it.combo && it.crit === id).map(it => it.id));
            vm.items = vm.items.filter(it => !gone.has(it.id));
            vm.combos.forEach((q) => { q.picks = q.picks.filter(p => !gone.has(p)); });
            gone.forEach(g => this._vmPick.delete(g));
            if (this._vmTarget === id) this._vmTarget = null;
            this.ibChanged();
            this.renderMorphView();
        },

        // ----- Switching views -----
        setupIdeaViews() {
            this._ibMode = null;
            // The Pugh matrix shows beside the morph matrix unless turned off.
            this._vmPugh = true;
            this._ibHist = { board: { undo: [], redo: [] }, morph: { undo: [], redo: [] } };
            this._vmPick = new Set();
            this._vmCombo = null;
            this._vmComboMode = false;
            this._vmTarget = null;
            this._ibImg = new Map();
            const panel = document.getElementById('flowchart-panel');
            ['board', 'morph'].forEach((k) => {
                if (panel && !document.getElementById(`ib-${k}-view`)) panel.insertBefore(el('div', { id: `ib-${k}-view`, class: 'ib-view', style: 'display:none;' }), panel.firstChild.nextSibling);
            });
            [['board-btn', 'board'], ['top-board-btn', 'board'], ['vmorph-btn', 'morph'], ['top-vmorph-btn', 'morph']].forEach(([id, k]) => {
                const b = document.getElementById(id);
                if (b) b.addEventListener('click', () => this.toggleIdeaView(k));
            });
            const saved = localStorage.getItem('flowchart-ib-mode');
            if (saved === 'board' || saved === 'morph') setTimeout(() => this.toggleIdeaView(saved, true), 0);
        },

        toggleIdeaView(kind, on, quiet) {
            const want = on === undefined ? this._ibMode !== kind : !!on;
            const prev = this._ibMode;
            if (want && this._vmRank) this._vmRank.dispose();
            // Leaving the morph view: its tab and where it was looking, for next time.
            if (prev === 'morph' && (!want || kind !== 'morph') && this._ibMorphCv) {
                this._vmLeft = { id: this.vmorphs ? this.vmorphs.active : null, v: Object.assign({}, this._ibMorphCv.v) };
            }
            // Opening the morph view: the card that's active - picked on the Kanban
            // board (coming from it), else the one in the notes panel's card tab -
            // is what it shows (its matrix, made the first time).
            let activeCard = null;
            // (Not when coming back from a ranking, or opening a given matrix.)
            if (want && kind === 'morph' && prev !== 'morph' && !this._vmKeepMatrix && this.kanban && typeof this.kbCard === 'function') {
                const pick = this._kanbanMode ? (this._kbSelected || this._kbCardTabFor) : (this._kbCardTabFor || null);
                // The same card as last time: back to the tab that was open, as it was.
                activeCard = pick && this.kbCard(pick) && pick !== this._vmEnteredPick ? pick : null;
                this._vmEnteredPick = pick || null;
            }
            if (want && kind === 'morph' && prev !== 'morph' && !activeCard && this._vmLeft && this.vmorphs && this.vmorphs.active === this._vmLeft.id) this._vmRestoreView = this._vmLeft.v;
            if (want) {
                if (this._critView && typeof this.exitCriteriaView === 'function') this.exitCriteriaView(false);
                if (this._kanbanMode && typeof this.toggleKanbanMode === 'function') this.toggleKanbanMode(false, true);
                if (this._ganttMode && typeof this.toggleGanttMode === 'function') this.toggleGanttMode(false);
            }
            if (!want && prev !== kind) return;
            this._ibMode = want ? kind : null;
            localStorage.setItem('flowchart-ib-mode', this._ibMode || '');
            document.body.classList.toggle('ib-mode', want);
            document.body.classList.toggle('ib-board-mode', this._ibMode === 'board');
            document.body.classList.toggle('ib-morph-mode', this._ibMode === 'morph');
            ['board', 'morph'].forEach((k) => {
                const view = document.getElementById(`ib-${k}-view`);
                if (view) view.style.display = this._ibMode === k ? 'flex' : 'none';
            });
            const chart = document.getElementById('flowchart');
            if (chart) chart.style.display = want ? 'none' : '';
            this.ibLabelButtons();
            if (want) {
                if (this.selectedNode && typeof this.deselectNode === 'function') this.deselectNode();
                this.selectedNode = null;
                this.ibSyncLinkedPhotos();
                this.renderIdeaView(true);
                if (activeCard) { try { this.vmCardMatrix(activeCard); } catch (e) { console.error('Card matrix:', e); } }
            } else if (prev && !quiet && this.rootData) {
                this.renderFlowchart(this.rootData);
            }
            this.updateUndoRedoButtons();
        },

        ibLabelButtons() {
            const set = (ids, topId, mine, icon, label, title) => {
                document.querySelectorAll(ids).forEach((b) => { if (mine) window.flowIconLabel(b, 'Flowchart'); else window.viewIconLabel(b, icon === '🧩' ? 'morph' : 'board', label); });
                const top = document.getElementById(topId);
                if (top) { if (mine) window.flowIconLabel(top, ''); else top.textContent = icon; top.title = mine ? 'Back to the flowchart' : title; }
            };
            set('#board-btn, #hamburger-board', 'top-board-btn', this._ibMode === 'board', '🖼', 'Board', 'Idea boards');
            set('#vmorph-btn, #hamburger-vmorph', 'top-vmorph-btn', this._ibMode === 'morph', '🧩', 'Morph', 'Visual morph matrix');
        },

        renderIdeaView(first) {
            if (this._ibMode === 'board') this.renderBoardView(first);
            else if (this._ibMode === 'morph') this.renderMorphView(first);
        },

        // ----- Undo -----
        ibSnap(kind) { return deep(kind === 'board' ? this.boards || null : this.vmorph || null); },
        ibBefore(kind) {
            const h = this._ibHist[kind];
            h.undo.push(this.ibSnap(kind));
            if (h.undo.length > 60) h.undo.shift();
            h.redo = [];
        },
        ibChanged() {
            if (this._ibMode === 'board') this.vmBoardPut();
            this.autosave();
            this.updateUndoRedoButtons();
            if (this._ibMode === 'board') this.renderBoardBar();
            else if (this._ibMode === 'morph') this.renderMorphBar();
        },
        ibStep(dir) {
            const kind = this._ibMode;
            if (!kind) return;
            const h = this._ibHist[kind];
            const from = dir < 0 ? h.undo : h.redo;
            const to = dir < 0 ? h.redo : h.undo;
            if (!from.length) return;
            to.push(this.ibSnap(kind));
            const s = from.pop();
            if (kind === 'board') this.boards = s; else this.vmorph = s;
            this.autosave();
            this.renderIdeaView();
            this.updateUndoRedoButtons();
        },
        ibResetHistory() { this._ibHist = { board: { undo: [], redo: [] }, morph: { undo: [], redo: [] } }; },

        // ----- Links to nodes -----
        ibAllNodes() {
            const out = new Map();
            const root = this._critView && this._critView.real ? this._critView.real : this.rootData;
            const walk = (n, trail) => { if (!n || typeof n !== 'object') return; if (n._id) out.set(n._id, { n, trail }); (n.children || []).forEach(c => walk(c, [...trail, n])); };
            walk(root, []);
            return out;
        },
        ibLinkedItems() {
            const out = [];
            if (this.boards) this.boards.list.forEach(b => b.items.forEach((it) => { if (it.nodeId) out.push({ kind: 'board', board: b.id, it }); }));
            this.vmMatrices().forEach(m => m.items.forEach((it) => { if (it.nodeId) out.push({ kind: 'morph', mx: m.id, it }); }));
            return out;
        },
        // A linked node's picture changed in the flowchart: its board pictures follow.
        ibSyncLinkedPhotos() {
            const nodes = this.ibAllNodes();
            let changed = false;
            this.ibLinkedItems().forEach(({ it }) => {
                const f = nodes.get(it.nodeId);
                if (it.type === 'img' && f && f.n._nodePhotoUrl && f.n._nodePhotoUrl !== it.src && !String(f.n._nodePhotoUrl).startsWith('@img:')) { it.src = f.n._nodePhotoUrl; changed = true; }
            });
            if (changed) this.autosave();
        },
        ibShowNode(nodeId) {
            const f = this.ibAllNodes().get(nodeId);
            if (!f) { this.showNotification('That node is no longer in the flowchart.'); return; }
            this.toggleIdeaView(this._ibMode, false, true);
            f.trail.forEach((a) => { a._collapsed = false; });
            this.renderFlowchart(this.rootData);
            setTimeout(() => { if (typeof this.critFocusNode === 'function') this.critFocusNode(f.n); }, 60);
        },
        ibOpenLink(link) {
            if (link.kind === 'board') { this.boards.active = link.board; this._ibOverview = false; }
            if (link.mx && this.vmorph && this.vmorph.id !== link.mx) this.vmMatrixOpen(link.mx);
            this.toggleIdeaView(link.kind, true);
            const cv = link.kind === 'board' ? this._ibBoardCv : this._ibMorphCv;
            if (cv) { cv.select([link.it.id]); cv.fit([link.it]); }
        },
        // Links the selected picture to a node; a node without a picture gets it.
        ibLinkToNode(it) {
            pickNodes(this, {
                photos: false,
                title: 'Link this picture to a node',
                onDone: ([n]) => {
                    if (!n._id && typeof FlowchartMerge !== 'undefined') FlowchartMerge.ensureIds(this.rootData);
                    if (!n._id) return;
                    this.ibBefore(this._ibMode);
                    it.nodeId = n._id;
                    if (it.type === 'img') {
                        if (!n._nodePhotoUrl) { n._nodePhotoUrl = it.src; n._nodePhotoIsDrawing = false; }
                        else if (n._nodePhotoUrl !== it.src && confirm(`"${String(n.name || 'The node').trim()}" already has a picture. Replace it with this one?`)) n._nodePhotoUrl = it.src;
                    }
                    this.ibChanged();
                    this.renderIdeaView();
                    this.showNotification(`Linked to "${String(n.name || '').trim() || 'node'}"`);
                }
            });
        },
        // Pictures from nodes, linked to them. Returns new items (unplaced).
        async ibFromNodes(nodes) {
            if (!nodes.length) return [];
            if (typeof FlowchartMerge !== 'undefined') FlowchartMerge.ensureIds(this.rootData);
            const out = [];
            for (const n of nodes) {
                const src = n._nodePhotoUrl;
                if (!src) continue;
                const s = await sizeOf(src);
                out.push({ id: uid('it'), type: 'img', src, nodeId: n._id, ...fitSize(s.w, s.h, 300), x: 0, y: 0 });
            }
            return out;
        },
        async ibImagesFrom(list) {
            const out = [];
            for (const f of list) {
                if (!f || !/^image\//.test(f.type || '')) continue;
                try { const r = await readImage(f); out.push({ id: uid('it'), type: 'img', src: r.src, ...fitSize(r.w, r.h, 320), x: 0, y: 0 }); } catch (e) { console.error('Picture not read:', e); }
            }
            return out;
        },
        ibToolbarBtn(label, title, fn, cls) {
            return el('button', { class: `ib-btn${cls ? ' ' + cls : ''}`, type: 'button', title, html: label, onclick: (e) => { e.stopPropagation(); fn(e); } });
        },
        ibSelBar(cv, extra) {
            const bar = el('div', { class: 'ib-selbar ib-ui' });
            const sel = cv.selected();
            if (!sel.length) return bar;
            const one = sel.length === 1 ? sel[0] : null;
            const kind = this._ibMode;
            const B = (l, t, f, c) => bar.append(this.ibToolbarBtn(l, t, f, c));
            if (one && one.type === 'img') B('⛶', 'Full-screen preview', () => cv.preview(one));
            if (one && one.type === 'img') {
                const dr = cv.isDrawing(one);
                B(dr ? '🎨 Edit' : '🎨', dr ? 'Edit the drawing (or double-click it)' : 'Draw on this picture', () => this.ibEditDrawing(one));
            }
            if (one && one.type === 'note') {
                B('✎', 'Edit text', () => cv.editNote(one));
                NOTE_COLORS.forEach(c => bar.append(el('button', { class: 'ib-swatch', type: 'button', style: `background:${c}`, title: 'Note colour', onclick: () => { this.ibBefore(kind); one.color = c; this.ibChanged(); cv.render(); } })));
            }
            if (one && one.type === 'img') B('🔗', 'Link to a flowchart node', () => this.ibLinkToNode(one));
            if (one && one.nodeId) B(`${window.FLOW_ICON_SVG}`, 'Show the linked node in the flowchart', () => this.ibShowNode(one.nodeId));
            if (one && one.nodeId) B('⛓✕', 'Unlink from the node', () => { this.ibBefore(kind); delete one.nodeId; this.ibChanged(); cv.render(); });
            B('⟳', 'Reset rotation', () => { this.ibBefore(kind); sel.forEach((x) => { delete x.r; }); this.ibChanged(); cv.render(); });
            B('⬆', 'Bring to front', () => { this.ibBefore(kind); const top = Math.max(0, ...cv.items().map(x => x.z || 0)); sel.forEach((x, i) => { x.z = top + 1 + i; }); this.ibChanged(); cv.render(); });
            if (kind === 'board' && sel.some(x => x.type === 'img')) B('🧩 To Morph', 'Add the selected pictures to a row of the morph matrix', () => this.ibSendToMorph(sel));
            B('⧉', 'Duplicate (Ctrl+D)', () => this.ibDuplicate(cv));
            if (extra) extra(bar, sel);
            B('🗑', 'Delete (Del)', () => this.ibDelete(cv), 'ib-danger');
            return bar;
        },
        ibDuplicate(cv) {
            const sel = cv.selected();
            if (!sel.length) return;
            this.ibBefore(this._ibMode);
            const copies = sel.map(x => { const c = Object.assign(deep(x), { id: uid('it'), x: x.x + 30, y: x.y + 30 }); delete c.cnode; delete c.scores; delete c.fold; delete c.from; delete c.fromB; delete c.fromC; return c; });
            const arr = cv.items();
            copies.forEach(c => arr.push(c));
            this.ibChanged();
            cv.select(copies.map(c => c.id));
        },
        ibDelete(cv) {
            const sel = cv.selected();
            const ids = new Set(sel.map(x => x.id));
            if (!ids.size) return;
            this.ibBefore(this._ibMode);
            const arr = cv.items();
            for (let i = arr.length - 1; i >= 0; i--) if (ids.has(arr[i].id)) arr.splice(i, 1);
            if (this._ibMode === 'morph' && this.vmorph) {
                this.vmorph.combos.forEach((c) => { c.picks = c.picks.filter(p => !ids.has(p)); });
                // A node from the flowchart taken out here stays out (it stays in the flowchart).
                // One made here goes from the flowchart too.
                const idx = this.vmCritIndex();
                const gone = [];
                sel.filter(x => x.cnode).forEach((x) => {
                    const e = idx.get(x.cnode);
                    if (e && !e.arr && e.node._homeOnly) { const at = (this.criteriaOptions || []).indexOf(e.node); if (at >= 0) this.criteriaOptions.splice(at, 1); } else if (e && e.host && e.host.id === VM_HOST) { const at = e.arr.indexOf(e.node); if (at >= 0) e.arr.splice(at, 1); } else gone.push(x.cnode);
                });
                this.vmBoardOut(sel);
                if (gone.length) this.vmorph.skip = Array.from(new Set([...(this.vmorph.skip || []), ...gone]));
            }
            ids.forEach(id => this._vmPick && this._vmPick.delete(id));
            this.ibChanged();
            cv.select([]);
        },
        // Pastes / drops go into whichever view is showing.
        async ibAddFiles(files, at) {
            const items = await this.ibImagesFrom(files);
            if (!items.length) return;
            if (this._ibMode === 'board') this.boardAddItems(items, at);
            else if (this._ibMode === 'morph') this.morphAddItems(items, at);
        },

        // ===== Boards =====
        // ----- Criterion borders -----
        // Pictures inside a criterion's border, on any board, are in that
        // criterion's row of the matrix: put in, moved to another row and taken out
        // again as they're moved on the board.
        vmBoardSync() {
            const boards = this.boards ? this.boards.list : [];
            const crits = new Set(this.vmCrits().map(c => c.id));
            const inside = new Map();
            boards.forEach((b) => {
                const fr = (b.frames || []).filter(f => crits.has(f.crit)).reverse();
                if (!fr.length) return;
                b.items.forEach((it) => {
                    if (it.type !== 'img' || !it.src) return;
                    const f = fr.find(q => it.x >= q.x && it.x <= q.x + q.w && it.y >= q.y && it.y <= q.y + q.h);
                    if (f) inside.set(it.id, { it, crit: f.crit, board: b.id });
                });
            });
            const linked = this.vmorph ? this.vmorph.items.filter(x => x.from) : [];
            if (!inside.size && !linked.length) return 0;
            const vm = this.vmEnsure();
            let n = 0;
            if (vm.out) {
                vm.out = vm.out.filter((k) => { const [id, c] = k.split('|'); const e = inside.get(id); return e && e.crit === c; });
                if (!vm.out.length) delete vm.out;
            }
            const have = new Set();
            const free = (m) => { delete m.from; delete m.fromB; delete m.fromC; };
            const idx = linked.length ? this.vmCritIndex() : null;
            linked.forEach((m) => {
                const e = inside.get(m.from);
                if (e) {
                    have.add(m.from);
                    if (e.crit !== m.fromC) { m.crit = e.crit; m.fromC = e.crit; m.fromB = e.board; m.x = 1e6; this.vmCritWriteBack(m); n++; }
                    // Kept with the picture too, so taking it out and back loses nothing.
                    if (m.scores) e.it.scores = deep(m.scores); else delete e.it.scores;
                    return;
                }
                n++;
                // Taken out of its border: out of the matrix - unless its board is gone,
                // it's in a combination, or its node is the flowchart's or has more under it.
                const c = m.cnode && idx.get(m.cnode);
                const more = c && (c.node.children || []).some(k => k && (String(k.name || '').trim() || k._nodePhotoUrl));
                const made = c && (c.arr ? c.host && c.host.id === VM_HOST : c.node._homeOnly);
                if (!boards.some(b => b.id === m.fromB) || more || (c && !made) || vm.combos.some(q => q.picks.includes(m.id))) { free(m); return; }
                if (c) { const list = c.arr || this.criteriaOptions || []; const at = list.indexOf(c.node); if (at >= 0) list.splice(at, 1); }
                vm.items.splice(vm.items.indexOf(m), 1);
            });
            let x = 2e6;
            inside.forEach((e, id) => {
                if (have.has(id) || (vm.out || []).includes(`${id}|${e.crit}`)) return;
                // There already (sent by hand, or back after an undo): that one.
                let m = vm.items.find(q => !q.combo && !q.from && q.type === 'img' && q.crit === e.crit && q.src === e.it.src);
                if (!m) {
                    m = { id: uid('it'), type: 'img', src: e.it.src, ...fitSize(e.it.w, e.it.h, 200), crit: e.crit, x: x++, y: 0 };
                    if (e.it.nodeId) m.nodeId = e.it.nodeId;
                    if (e.it.scores) m.scores = deep(e.it.scores);
                    vm.items.push(m);
                }
                m.from = id;
                m.fromB = e.board;
                m.fromC = e.crit;
                n++;
            });
            return n;
        },
        // With the flowchart's nodes: what's there first, then what's new.
        vmBoardPut() {
            if (!this.boards && !(this.vmorph && this.vmorph.items.some(x => x.from))) return;
            this.vmSyncCrit();
            if (!this.vmBoardSync()) return;
            this.vmSyncCrit();
            this.vmLayout();
            this.autosave();
        },
        // Taken out of the matrix (or the flowchart) by hand: not put back while it stays in that border.
        vmBoardOut(items) {
            const l = items.filter(m => m.from).map(m => `${m.from}|${m.fromC}`);
            if (l.length) this.vmorph.out = Array.from(new Set([...(this.vmorph.out || []), ...l]));
        },
        // A border for every criterion that has none on this board; all there: a new criterion.
        boardAddFrames(only) {
            const has = new Set(((this.ibBoard() || {}).frames || []).map(f => f.crit));
            let need = only || (this.criteria || []).filter(c => !has.has(c.id));
            if (!need.length) {
                const n = prompt('New criterion');
                if (!n || !n.trim()) return;
                if (!Array.isArray(this.criteria)) this.criteria = [];
                const c = { id: `cr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name: n.trim() };
                this.criteria.push(c);
                this.vmRowAdd(c.id);
                need = [c];
            }
            this.ibBefore('board');
            const b = this.ibBoard() || this.boardNew();
            if (!b.frames) b.frames = [];
            // At the right of what's on the board; new ones under the others.
            const last = b.frames[b.frames.length - 1];
            let x = 0;
            let y = 0;
            if (last) { x = last.x; y = Math.max(...b.frames.map(f => f.y + f.h)) + 60; } else if (b.items.length) {
                x = Math.max(...b.items.map(it => it.x + Math.hypot(it.w, it.h) / 2)) + 80;
                y = Math.min(...b.items.map(it => it.y - it.h / 2));
            }
            need.forEach((c) => { b.frames.push({ id: uid('fr'), crit: c.id, x, y, w: 1100, h: 420 }); y += 480; });
            if (only) return;
            this.ibChanged();
            this.renderBoardView(true);
        },
        // From the matrix: the board at a criterion's border (made if there is none),
        // with the row's pictures in it.
        ibShowBoard(critId, item) {
            const crit = (this.criteria || []).find(c => c.id === critId);
            if (!crit) return;
            const list = this.boards ? this.boards.list : [];
            const frameOf = b => b && (b.frames || []).find(f => f.crit === critId);
            const cur = this.ibBoard();
            const b = (item && item.from && list.find(q => q.id === item.fromB)) || (frameOf(cur) ? cur : list.find(frameOf)) || cur;
            if (b) this.boards.active = b.id;
            this._ibOverview = false;
            const made = !frameOf(b);
            if (made) this.boardAddFrames([crit]);
            const board = this.ibBoard();
            const f = frameOf(board);
            // The row's pictures that are on no board yet, in the border's free places.
            const add = (this.vmorph ? this.vmorph.items : []).filter(m => !m.combo && m.type === 'img' && m.src && m.crit === critId && !m.from).sort((p, q) => p.x - q.x);
            if (add.length) {
                if (!made) this.ibBefore('board');
                let cell = 260;
                let spots = [];
                for (; cell > 40; cell *= 0.85) {
                    spots = [];
                    for (let y = f.y + 56; y + cell <= f.y + f.h; y += cell) {
                        for (let x = f.x + 12; x + cell <= f.x + f.w; x += cell) {
                            const hit = board.items.some(it => x < it.x + it.w / 2 && x + cell > it.x - it.w / 2 && y < it.y + it.h / 2 && y + cell > it.y - it.h / 2);
                            if (!hit) spots.push({ x: x + cell / 2, y: y + cell / 2 });
                        }
                    }
                    if (spots.length >= add.length) break;
                }
                add.forEach((m, i) => {
                    const at = spots[i] || { x: f.x + f.w / 2, y: f.y + f.h / 2 };
                    const it = { id: uid('it'), type: 'img', src: m.src, ...fitSize(m.w, m.h, cell - 24), x: at.x, y: at.y };
                    if (m.nodeId) it.nodeId = m.nodeId;
                    board.items.push(it);
                    m.from = it.id;
                    m.fromB = board.id;
                    m.fromC = critId;
                });
                this.autosave();
            }
            this.toggleIdeaView('board', true);
            const cv = this._ibBoardCv;
            if (!cv) return;
            cv.select(item && item.from ? [item.from] : []);
            cv.fit([{ x: f.x + f.w / 2, y: f.y + f.h / 2, w: f.w, h: f.h }]);
        },
        boardFrames(layer) {
            const b = this.ibBoard();
            const cv = this._ibBoardCv;
            (b && b.frames ? b.frames : []).forEach((f) => {
                const crit = (this.criteria || []).find(c => c.id === f.crit);
                if (!crit) return;
                const box = el('div', { class: 'ib-crit-frame' });
                const put = () => { box.style.cssText = `left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px`; };
                put();
                const head = el('div', { class: 'ib-crit-head ib-ui', title: 'Drag to move the border with its pictures · double-click to rename' }, el('span', { text: crit.name || '(no name)' }));
                const off = el('button', { class: 'ib-btn', type: 'button', text: '✕', title: 'Remove this border (its pictures stay here and in the morph matrix)' });
                off.addEventListener('pointerdown', e => e.stopPropagation());
                off.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.ibBefore('board');
                    const ids = new Set(b.items.map(it => it.id));
                    (this.vmorph ? this.vmorph.items : []).forEach((m) => { if (m.from && m.fromC === f.crit && ids.has(m.from)) { delete m.from; delete m.fromB; delete m.fromC; } });
                    b.frames.splice(b.frames.indexOf(f), 1);
                    this.ibChanged();
                    this.renderBoardView();
                });
                head.append(off);
                const size = el('div', { class: 'ib-crit-size ib-ui', title: 'Drag to resize' });
                // move(dx, dy) in canvas units, from where the drag began.
                const drag = (node, begin) => node.addEventListener('pointerdown', (e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    e.preventDefault();
                    const p0 = cv.toWorld(e.clientX, e.clientY);
                    const move = begin();
                    let moved = false;
                    const mv = (ev) => {
                        const p = cv.toWorld(ev.clientX, ev.clientY);
                        if (!moved && Math.hypot(p.x - p0.x, p.y - p0.y) * cv.v.k < 4) return;
                        if (!moved) { moved = true; this.ibBefore('board'); }
                        move(p.x - p0.x, p.y - p0.y);
                        put();
                    };
                    const end = () => {
                        window.removeEventListener('pointermove', mv);
                        window.removeEventListener('pointerup', end);
                        window.removeEventListener('pointercancel', end);
                        if (moved) { this.ibChanged(); cv.render(); }
                    };
                    window.addEventListener('pointermove', mv);
                    window.addEventListener('pointerup', end);
                    window.addEventListener('pointercancel', end);
                });
                drag(head, () => {
                    const x = f.x;
                    const y = f.y;
                    const inn = b.items.filter(it => it.x >= x && it.x <= x + f.w && it.y >= y && it.y <= y + f.h).map(it => ({ it, x: it.x, y: it.y, n: cv.nodeOf(it.id) }));
                    return (dx, dy) => {
                        f.x = x + dx;
                        f.y = y + dy;
                        inn.forEach((q) => { q.it.x = q.x + dx; q.it.y = q.y + dy; if (q.n) { q.n.style.left = `${q.it.x - q.it.w / 2}px`; q.n.style.top = `${q.it.y - q.it.h / 2}px`; } });
                    };
                });
                drag(size, () => { const w = f.w; const h = f.h; return (dx, dy) => { f.w = Math.max(160, w + dx); f.h = Math.max(120, h + dy); }; });
                head.addEventListener('dblclick', (e) => {
                    e.stopPropagation();
                    const n = prompt('Criterion', crit.name);
                    if (n === null || !n.trim()) return;
                    crit.name = n.trim();
                    if (typeof this.critSpread === 'function') this.critSpread(crit.id);
                    this.ibChanged();
                    this.renderBoardView();
                });
                box.append(head, size);
                layer.append(box);
            });
        },
        ibBoard() {
            if (!this.boards) return null;
            return this.boards.list.find(b => b.id === this.boards.active) || this.boards.list[0] || null;
        },
        boardNew(name, category) {
            if (!this.boards) this.boards = { list: [], active: null };
            const b = { id: uid('bd'), name: name || `Board ${this.boards.list.length + 1}`, category: category || '', items: [] };
            this.boards.list.push(b);
            this.boards.active = b.id;
            return b;
        },
        boardAddItems(items, at) {
            this.ibBefore('board');
            const b = this.ibBoard() || this.boardNew();
            const cv = this._ibBoardCv;
            const c = at || (cv ? cv.center() : { x: 0, y: 0 });
            // Laid out in a row around the point.
            let x = c.x - (items.reduce((s, i) => s + i.w + 30, -30)) / 2;
            items.forEach((it) => { it.x = x + it.w / 2; it.y = c.y; x += it.w + 30; b.items.push(it); });
            this._ibOverview = false;
            this.ibChanged();
            this.renderBoardView();
            if (cv) cv.select(items.map(i => i.id));
        },
        boardCategories() {
            const cats = new Set();
            (this.boards ? this.boards.list : []).forEach(b => cats.add(b.category || ''));
            return Array.from(cats).sort((a, b) => (a || '￿').localeCompare(b || '￿'));
        },
        renderBoardBar() {
            const view = document.getElementById('ib-board-view');
            const bar = view && view.querySelector('.ib-bar');
            if (!bar) return;
            bar.innerHTML = '';
            const B = (l, t, f, c) => { const b = this.ibToolbarBtn(l, t, f, c); bar.append(b); return b; };
            B(window.FLOW_ICON_SVG, 'Back to the flowchart', () => this.toggleIdeaView('board', false));
            const board = this.ibBoard();
            const pick = el('select', { class: 'ib-select ib-ui', title: 'Board' });
            if (!this.boards) pick.append(el('option', { value: '', text: 'No boards yet' }));
            else {
                this.boardCategories().forEach((cat) => {
                    const grp = el('optgroup', { label: cat || 'No category' });
                    this.boards.list.filter(b => (b.category || '') === cat).forEach(b => grp.append(el('option', { value: b.id, text: b.name, selected: !this._ibOverview && board && b.id === board.id })));
                    pick.append(grp);
                });
            }
            pick.append(el('option', { value: '__all', text: '▦ All boards', selected: !!this._ibOverview }));
            pick.addEventListener('change', () => {
                if (pick.value === '__all') this._ibOverview = true;
                else if (pick.value) { this.boards.active = pick.value; this._ibOverview = false; }
                this.renderBoardView(true);
            });
            bar.append(pick);
            B('＋ Board', 'New board', () => {
                const name = prompt('Name of the new board', `Board ${(this.boards ? this.boards.list.length : 0) + 1}`);
                if (name === null) return;
                const cat = prompt('Category (optional)', board ? board.category : '');
                this.ibBefore('board');
                this.boardNew(name.trim(), (cat || '').trim());
                this._ibOverview = false;
                this.ibChanged();
                this.renderBoardView(true);
            });
            if (board && !this._ibOverview) {
                B('✎', 'Rename this board', () => { const n = prompt('Board name', board.name); if (n === null || !n.trim()) return; this.ibBefore('board'); board.name = n.trim(); this.ibChanged(); });
                B('🏷', `Category: ${board.category || 'none'}`, () => {
                    const cats = this.boardCategories().filter(Boolean);
                    const n = prompt(`Category for "${board.name}"${cats.length ? ` (in use: ${cats.join(', ')})` : ''}`, board.category || '');
                    if (n === null) return;
                    this.ibBefore('board'); board.category = n.trim(); this.ibChanged();
                });
                B('🗑', 'Delete this board', () => {
                    if (!confirm(`Delete the board "${board.name}" and everything on it?`)) return;
                    this.ibBefore('board');
                    this.boards.list = this.boards.list.filter(b => b !== board);
                    if (!this.boards.list.length) this.boards = null; else this.boards.active = this.boards.list[0].id;
                    this.ibChanged();
                    this.renderBoardView(true);
                }, 'ib-danger');
                bar.append(el('span', { class: 'ib-sep' }));
                B('🗒 Note', 'Add a sticky note', () => {
                    const c = this._ibBoardCv.center();
                    this.boardAddItems([{ id: uid('it'), type: 'note', text: '', color: NOTE_COLORS[0], w: 220, h: 220, x: c.x, y: c.y }], c);
                    setTimeout(() => { const it = this.ibBoard().items[this.ibBoard().items.length - 1]; this._ibBoardCv.editNote(it); }, 30);
                });
                B('🖼 Picture', 'Add pictures (or paste / drop them)', async () => { const f = await pickFiles(true); this.ibAddFiles(f); });
                B('🌿 From nodes', 'Add pictures from the flowchart\'s nodes (linked to them)', () => pickNodes(this, { photos: true, title: 'Pictures in the flowchart\'s nodes', onDone: async ns => this.boardAddItems(await this.ibFromNodes(ns)) }));
                const all = (this.criteria || []).length > 0 && this.criteria.every(c => (board.frames || []).some(f => f.crit === c.id));
                B(all ? '▭ ＋ Criterion border' : '▭ Criterion borders', all ? 'A new criterion, with its border' : 'A border for each criterion: pictures inside it go to its row in the morph matrix', () => this.boardAddFrames());
            }
            bar.append(el('span', { class: 'ib-sep' }));
            this.ibZoomButtons(bar, this._ibBoardCv);
            if (this._ibBoardCv && !this._ibOverview) bar.append(this.ibSelBar(this._ibBoardCv));
        },
        ibZoomButtons(bar, cv) {
            if (!cv) return;
            bar.append(
                this.ibToolbarBtn('−', 'Zoom out', () => cv.zoomBy(1 / 1.3)),
                el('span', { class: 'ib-zoom', text: `${Math.round(cv.v.k * 100)}%` }),
                this.ibToolbarBtn('+', 'Zoom in', () => cv.zoomBy(1.3)),
                this.ibToolbarBtn('⤢', 'Fit everything', () => cv.fit())
            );
        },
        ibHost(view, kind) {
            if (view.querySelector('.ib-host')) return view.querySelector('.ib-host');
            view.innerHTML = '';
            const bar = el('div', { class: 'ib-bar ib-ui' });
            const host = el('div', { class: 'ib-host' });
            const hint = el('div', { class: 'ib-hint ib-ui' });
            view.append(host, bar, hint);
            host.addEventListener('dragover', (e) => { e.preventDefault(); });
            host.addEventListener('drop', (e) => {
                e.preventDefault();
                const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
                if (files.length && this._ibMode === kind) this.ibAddFiles(files, (kind === 'board' ? this._ibBoardCv : this._ibMorphCv).toWorld(e.clientX, e.clientY));
            });
            return host;
        },
        ibSrc(src) {
            if (typeof src !== 'string') return '';
            if (!src.startsWith('@img:')) return src;
            const hit = this._ibImg.get(src.slice(5));
            if (hit) return hit;
            this.ibFetchImages([src.slice(5)]);
            return '';
        },
        // Pictures of flowcharts that aren't open come from this device's store.
        ibFetchImages(hashes) {
            const want = hashes.filter(h => !this._ibImg.has(h));
            if (!want.length || typeof this.imageDbGetMany !== 'function') return;
            want.forEach(h => this._ibImg.set(h, ''));
            clearTimeout(this._ibImgTimer);
            this._ibImgWant = (this._ibImgWant || []).concat(want);
            this._ibImgTimer = setTimeout(async () => {
                const list = this._ibImgWant;
                this._ibImgWant = [];
                try {
                    const got = await this.imageDbGetMany(list);
                    Object.entries(got || {}).forEach(([h, url]) => this._ibImg.set(h, url));
                    if (this._ibMode) this.renderIdeaView();
                } catch (e) { /* stays blank */ }
            }, 30);
        },
        renderBoardView(first) {
            const view = document.getElementById('ib-board-view');
            if (!view || this._ibMode !== 'board') return;
            const host = this.ibHost(view, 'board');
            if (!this._ibBoardCv) {
                const app = this;
                this._ibBoardCv = makeCanvas(host, {
                    items: () => (app._ibOverview ? [] : ((app.ibBoard() || {}).items || [])),
                    pos: it => it,
                    setPos: (it, x, y) => { it.x = x; it.y = y; },
                    srcOf: s => app.ibSrc(s),
                    before: () => app.ibBefore('board'),
                    addPic: it => app.ibAddPic(it),
                    editDrawing: it => app.ibEditDrawing(it),
                    fitText: () => true,
                    rectSelect: () => !app._ibOverview,
                    changed: () => app.ibChanged(),
                    back: (layer) => { if (app._ibOverview) { app.boardOverview(layer); return; } app.boardFrames(layer); if (!app.ibBoard() || !(app.ibBoard().items.length || (app.ibBoard().frames || []).length)) layer.append(el('div', { class: 'ib-empty', style: 'left:-260px;top:-60px;width:520px', html: app.ibBoard() ? '<b>Empty board</b><br>Paste or drop pictures, or use 🗒 Note, 🖼 Picture and 🌿 From nodes.<br>Double-click the canvas for a note.' : '<b>No boards yet</b><br>＋ Board makes one - or paste a picture to start.' })); },
                    bounds: () => {
                        if (app._ibOverview) return app._ibOverviewBounds;
                        const fr = (app.ibBoard() || {}).frames || [];
                        return fr.length ? { x0: Math.min(...fr.map(f => f.x)) - 10, y0: Math.min(...fr.map(f => f.y)) - 10, x1: Math.max(...fr.map(f => f.x + f.w)) + 10, y1: Math.max(...fr.map(f => f.y + f.h)) + 10 } : null;
                    },
                    dblBg: (p) => { if (app._ibOverview) { app.boardOverviewOpen(p); return; } app.boardAddItems([{ id: uid('it'), type: 'note', text: '', color: NOTE_COLORS[0], w: 220, h: 220, x: p.x, y: p.y }], p); setTimeout(() => { const b = app.ibBoard(); app._ibBoardCv.editNote(b.items[b.items.length - 1]); }, 30); },
                    bgTap: (p, e) => { if (app._ibOverview && e.pointerType !== 'mouse') app.boardOverviewOpen(p); },
                    onSel: () => app.renderBoardBar(),
                    contextMenu: (e, p) => app.ibInsertMenu(e, p),
                    onView: (v) => { const z = view.querySelector('.ib-zoom'); if (z) z.textContent = `${Math.round(v.k * 100)}%`; }
                });
            }
            this.vmBoardPut();
            this._ibBoardCv.render();
            const hint = view.querySelector('.ib-hint');
            if (hint) hint.textContent = this._ibOverview ? 'Double-click (tap) a board to open it' : 'Wheel / pinch zoom · drag to move · corner scales · top handle rotates · Shift + drag selects several · click a selected picture for full screen';
            if (first) this._ibBoardCv.fit();
        },
        // Every board of every flowchart, a row per category, and each
        // flowchart's node pictures.
        boardOverview(layer) {
            const FW = 640;
            const FH = 440;
            const GAP = 60;
            const groups = new Map();
            const add = (cat, entry) => { if (!groups.has(cat)) groups.set(cat, []); groups.get(cat).push(entry); };
            const cur = this.currentSlotIndex;
            const fromData = (data) => {
                if (!data) return null;
                if (!this._ibParse) this._ibParse = new Map();
                const hit = this._ibParse.get(data.length + ':' + data.slice(0, 64));
                if (hit && hit.src === data) return hit.v;
                let v = null;
                try { v = JSON.parse(data); } catch (e) { v = null; }
                this._ibParse.set(data.length + ':' + data.slice(0, 64), { src: data, v });
                return v;
            };
            const photosOf = (tree) => {
                const out = [];
                const walk = (n) => { if (!n) return; if (n._nodePhotoUrl) out.push(n._nodePhotoUrl); (n.children || []).forEach(walk); };
                walk(tree);
                return out;
            };
            (this.flowchartList || []).forEach((fc, i) => {
                const mine = i === cur;
                const d = mine ? null : fromData(typeof fc.data === 'string' ? fc.data : null);
                const boards = mine ? (this.boards ? this.boards.list : []) : ((d && d.boards && Array.isArray(d.boards.list)) ? d.boards.list : []);
                boards.forEach(b => add(b.category || '', { title: b.name, sub: mine ? '' : fc.title, items: cleanItems(b.items), open: { fc: i, board: b.id } }));
                const photos = mine ? photosOf(this.rootData) : photosOf(d && d.tree);
                if (photos.length) add('\u0001nodes', { title: `Node pictures`, sub: fc.title, photos, open: { fc: i, nodes: true } });
            });
            const cats = Array.from(groups.keys()).sort((a, b) => (a === '\u0001nodes') - (b === '\u0001nodes') || (a || '￿').localeCompare(b || '￿'));
            this._ibFrames = [];
            let y = 0;
            cats.forEach((cat) => {
                layer.append(el('div', { class: 'ib-cat', style: `left:0;top:${y}px`, text: cat === '\u0001nodes' ? 'Pictures in flowchart nodes' : (cat || 'No category') }));
                y += 70;
                groups.get(cat).forEach((g, j) => {
                    const x = j * (FW + GAP);
                    const frame = el('div', { class: `ib-frame${g.open.fc === cur && g.open.board === (this.boards && this.boards.active) ? ' cur' : ''}`, style: `left:${x}px;top:${y}px;width:${FW}px;height:${FH}px` },
                        el('div', { class: 'ib-frame-head' }, el('b', { text: g.title }), g.sub ? el('span', { text: ` · ${g.sub}` }) : null));
                    const body = el('div', { class: 'ib-frame-body' });
                    frame.append(body);
                    if (g.photos) {
                        const n = g.photos.length;
                        const cols = Math.ceil(Math.sqrt(n * 1.5));
                        const cell = Math.min(160, (FW - 20) / cols);
                        g.photos.slice(0, 200).forEach((s, k) => body.append(el('img', { class: 'ib-ov-photo', src: this.ibSrc(s) || '', alt: '', style: `left:${10 + (k % cols) * cell}px;top:${10 + Math.floor(k / cols) * cell}px;width:${cell - 8}px;height:${cell - 8}px` })));
                    } else if (g.items.length) {
                        let b = null;
                        g.items.forEach((it) => { const s = Math.max(it.w, it.h) / 2; const r = { x0: it.x - s, y0: it.y - s, x1: it.x + s, y1: it.y + s }; b = b ? { x0: Math.min(b.x0, r.x0), y0: Math.min(b.y0, r.y0), x1: Math.max(b.x1, r.x1), y1: Math.max(b.y1, r.y1) } : r; });
                        const bw = FW - 20;
                        const bh = FH - 64;
                        const k = Math.min(bw / Math.max(1, b.x1 - b.x0), bh / Math.max(1, b.y1 - b.y0), 1.5);
                        const inner = el('div', { class: 'ib-ov-inner', style: `transform:translate(${10 + (bw - (b.x1 - b.x0) * k) / 2 - b.x0 * k}px, ${10 + (bh - (b.y1 - b.y0) * k) / 2 - b.y0 * k}px) scale(${k})` });
                        g.items.slice().sort((p, q) => (p.z || 0) - (q.z || 0)).forEach((it) => {
                            const n = el('div', { class: `ib-item ib-${it.type}`, style: `left:${it.x - it.w / 2}px;top:${it.y - it.h / 2}px;width:${it.w}px;height:${it.h}px;${it.r ? `transform:rotate(${it.r}deg);` : ''}` });
                            if (it.type === 'img') n.append(el('img', { src: this.ibSrc(it.src) || '', alt: '' }));
                            else { n.style.background = it.color; n.style.fontSize = `${noteFont(it)}px`; n.append(el('div', { class: 'ib-note-text', text: it.text || '' })); }
                            inner.append(n);
                        });
                        body.append(inner);
                    } else body.append(el('div', { class: 'ib-empty-note', text: 'Empty' }));
                    layer.append(frame);
                    this._ibFrames.push({ x0: x, y0: y, x1: x + FW, y1: y + FH, open: g.open });
                });
                y += FH + 80;
            });
            if (!cats.length) layer.append(el('div', { class: 'ib-empty', style: 'left:0;top:0;width:520px', html: '<b>No boards anywhere yet</b><br>＋ Board makes one.' }));
            const maxW = Math.max(FW, ...Array.from(groups.values()).map(a => a.length * (FW + GAP)));
            this._ibOverviewBounds = { x0: -40, y0: -40, x1: maxW, y1: Math.max(200, y) };
        },
        boardOverviewOpen(p) {
            const f = (this._ibFrames || []).find(r => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1);
            if (!f) return;
            const go = () => {
                this._ibOverview = false;
                if (f.open.nodes) {
                    // Node pictures: back to the flowchart.
                    this.toggleIdeaView('board', false);
                    return;
                }
                if (this.boards) this.boards.active = f.open.board;
                this.renderBoardView(true);
            };
            if (f.open.fc !== this.currentSlotIndex) {
                const fc = this.flowchartList[f.open.fc];
                if (!fc || !confirm(`That board is in the flowchart "${fc.title}". Open that flowchart?`)) return;
                this.loadFlowchartFromList(f.open.fc);
                setTimeout(go, 50);
                return;
            }
            go();
        },

        // ===== Visual morph matrix =====
        // Every criterion, and under each its sub-rows: the nodes under it in the
        // flowchart (vmSubRows), each with the ideas under that node.
        // Row: { id, name } (a criterion), { id: 'criterion|key', crit, sub: key, name }
        // (a sub-row) or { id: '', loose } (what's in no criterion).
        vmRows() {
            const subs = this.vmSubRows();
            const crit = [];
            this.vmCrits().forEach((c) => {
                crit.push({ id: c.id, crit: c.id, name: c.name });
                (subs.get(c.id) || []).forEach(s => crit.push({ id: `${c.id}|${s.key}`, crit: c.id, sub: s.key, name: s.name }));
            });
            const known = new Set(crit.map(c => c.id));
            const items = this.vmorph ? this.vmorph.items : [];
            if (items.some(it => !it.combo && !known.has(it.crit || ''))) crit.push({ id: '', crit: '', name: (this.vmorph && this.vmorph.loose) || 'Not in a criterion', loose: true });
            return crit;
        },
        vmRowIndex(it) {
            const rows = this.vmRows();
            let i = it.sub ? rows.findIndex(r => r.id === `${it.crit}|${it.sub}`) : -1;
            if (i < 0) i = rows.findIndex(r => r.id === (it.crit || ''));
            return i < 0 ? rows.length - 1 : i;
        },
        // An idea put in a row: its criterion and sub-row.
        vmPutInRow(it, r) {
            it.crit = r ? (r.crit !== undefined ? r.crit : r.id) : '';
            if (r && r.sub) it.sub = r.sub; else delete it.sub;
        },
        // The key of a node holding ideas under a criterion (a sub-row): an option's
        // id, or the flowchart node's id (given now if it has none yet).
        vmHostKey(h) {
            if (!h || h.id === VM_HOST) return '';
            if ((this.criteriaOptions || []).includes(h)) return `opt:${h.id}`;
            if (typeof h._id !== 'string' || !h._id) h._id = uid('n');
            return h._id;
        },
        // The sub-rows of every criterion: Map(criterion id -> [{ key, name, host }]),
        // in the flowchart's order. A flowchart node with something under the
        // criterion (criteria mode), and an option (a node put straight under a
        // criterion in the flowchart) under the criterion it was put under, or any
        // it has something under. Worked out again on each redraw (vmSyncCrit).
        vmSubRows(fresh) {
            if (this._vmSubs && !fresh) return this._vmSubs;
            const out = new Map();
            const hosts = new Map();
            const crits = this.criteria || [];
            const plain = n => String(n || '').replace(/<[^>]*>/g, '').replace(/\s*\(Simplify\?\)\s*$/, '').trim();
            const live = arr => (Array.isArray(arr) ? arr : []).some(x => x && (plain(x.name) || x._nodePhotoUrl || live(x.children)));
            // A card's matrix: a node under a checklist item's node with something under it.
            const cm = this.vmCardMode();
            if (cm) {
                this.vmCardRows(cm).forEach(({ item, node }) => {
                    const list = [];
                    if (node) kidsOf(node).forEach((c) => {
                        if (!c || typeof c !== 'object' || c._critId || !live(kidsOf(c))) return;
                        const key = this.vmNodeKey(c);
                        list.push({ key, name: plain(c.name) || (c._nodePhotoUrl ? '(picture)' : '(no name)'), host: c });
                        hosts.set(key, c);
                    });
                    if (list.length) out.set(item.id, list);
                });
                this._vmSubs = out;
                this._vmSubHosts = hosts;
                return out;
            }
            const put = (cid, h) => {
                const key = this.vmHostKey(h);
                if (!key) return;
                if (!out.has(cid)) out.set(cid, []);
                const list = out.get(cid);
                if (list.some(s => s.key === key)) return;
                list.push({ key, name: plain(h.name) || (h._nodePhotoUrl ? '(picture)' : '(no name)'), host: h });
                hosts.set(key, h);
            };
            const walk = (n) => {
                if (!n || typeof n !== 'object' || n._critG || n._critId || n._colViewId) return;
                if (n !== this.rootData && n._crit && typeof n._crit === 'object') crits.forEach((c) => { if (live(n._crit[c.id])) put(c.id, n); });
                const kids = n._critOn ? n._critSaved : n._kbColView ? n._kbColSaved : n.children;
                (Array.isArray(kids) ? kids : []).forEach(walk);
            };
            walk(this.rootData);
            (this.criteriaOptions || []).forEach((o) => {
                if (!o || o.id === VM_HOST) return;
                const c = o._crit && typeof o._crit === 'object' ? o._crit : {};
                crits.forEach((cr) => { if (live(c[cr.id])) put(cr.id, o); });
            });
            this._vmSubs = out;
            this._vmSubHosts = hosts;
            return out;
        },
        vmWidth() {
            let w = 1600;
            (this.vmorph ? this.vmorph.items : []).forEach((it) => { if (!it.combo) w = Math.max(w, it.x + Math.max(it.w, it.h) / 2 + 200); });
            return w;
        },
        // The rows' bottom edge (with the ＋ criterion under them).
        vmRowsEnd() { const n = this.vmRows().length; return (n ? this.vmRowTop(n) : ROW_H) + 70; },
        // ----- Folded morph rows -----
        // A folded row is a thin strip (its ideas hidden); the rows under it move
        // up. Kept on the matrix as foldRows (row ids).
        vmRowFolded(i) {
            const vm = this.vmorph;
            if (!vm || !Array.isArray(vm.foldRows) || !vm.foldRows.length) return false;
            const r = this.vmRows()[i];
            return !!r && vm.foldRows.includes(r.id);
        },
        vmRowHt(i) { return this.vmRowFolded(i) ? ROW_FOLD : ROW_H; },
        vmRowTop(i) { let y = 0; for (let k = 0; k < i; k++) y += this.vmRowHt(k); return y; },
        vmRowMid(i) { return this.vmRowTop(i) + ROW_H / 2; },
        // The row at a height on the canvas.
        vmRowAtY(y) {
            const n = this.vmRows().length;
            let top = 0;
            for (let k = 0; k < n; k++) { const h = this.vmRowHt(k); if (y < top + h) return k; top += h; }
            return Math.max(0, n - 1);
        },
        vmToggleRowFold(id) {
            this.ibBefore('morph');
            const vm = this.vmEnsure();
            const set = new Set(vm.foldRows || []);
            if (set.has(id)) set.delete(id); else set.add(id);
            if (set.size) vm.foldRows = [...set]; else delete vm.foldRows;
            this.vmLayout();
            this.ibChanged();
            this.renderMorphView();
        },
        // The combinations: between the rows and the Pugh matrix, one under the
        // other. As wide as the rows, or as what's in them needs.
        vmComboW() {
            let w = this.vmWidth();
            (this.vmorph ? this.vmorph.items : []).forEach((it) => { if (it.combo) w = Math.max(w, it.x + Math.max(it.w, it.h) / 2 + 40); });
            return w;
        },
        vmComboX() { return 0; },
        vmCombosTop() { return this.vmRowsEnd() + 130; },
        vmComboH(c) { return c.shut ? COMBO_SHUT : COMBO_H; },
        // Each in its own row; a folded one takes only its title bar.
        vmComboY(id) {
            const top = this.vmCombosTop();
            let y = top;
            for (const c of (this.vmorph ? this.vmorph.combos : [])) { if (c.id === id) return y; y += this.vmComboH(c) + (c.shut ? 20 : COMBO_GAP); }
            return id ? top : y;
        },
        vmShutCombo(list, on) {
            this.ibBefore('morph');
            list.forEach((c) => { if (on) c.shut = true; else delete c.shut; });
            if (on && this._ibMorphCv) this._ibMorphCv.sel.clear();
            this.ibChanged();
            this.renderMorphView();
        },
        vmComboAt(p) {
            const x0 = this.vmComboX();
            return (this.vmorph && p.x >= x0 && p.x <= x0 + this.vmComboW() && this.vmorph.combos.find((c) => { const y0 = this.vmComboY(c.id); return p.y >= y0 && p.y <= y0 + this.vmComboH(c); })) || null;
        },
        vmOnCombos(p) { return p.y > this.vmRowsEnd() && !this.vmOnPugh(p); },
        vmEnsure() { if (!this.vmorph) this.vmorph = { items: [], combos: [] }; return this.vmorph; },
        // The row pictures are pasted into (the one last clicked): outlined,
        // straight away (no redraw).
        vmShowTarget() {
            const view = document.getElementById('ib-morph-view');
            if (!view) return;
            view.querySelectorAll('.ib-row[data-row]').forEach((b) => {
                b.classList.toggle('on', !this._vmCombo && b.dataset.row === String(this._vmTarget));
            });
        },
        morphAddItems(items, at) {
            // Dropped on the Pugh matrices: to the row last clicked.
            if (at && this.vmOnPugh(at)) at = null;
            this.ibBefore('morph');
            const vm = this.vmEnsure();
            const rows = this.vmRows();
            // Where they go: the selected combination, a row clicked or dropped on, or the first row.
            let combo = null;
            let rowId = null;
            if (at && this.vmOnCombos(at)) {
                combo = this.vmComboAt(at);
            } else if (at) {
                const r = rows[clamp(this.vmRowAtY(at.y), 0, rows.length - 1)];
                rowId = r ? r.id : null;
            }
            if (!at) {
                if (this._vmCombo && vm.combos.some(c => c.id === this._vmCombo)) combo = vm.combos.find(c => c.id === this._vmCombo);
                else if (this._vmTarget !== null && this._vmTarget !== undefined && rows.some(r => r.id === this._vmTarget)) rowId = this._vmTarget;
                else rowId = rows[0] ? rows[0].id : '';
            }
            if (combo) {
                delete combo.shut;
                const W = 1600;
                const exist = vm.items.filter(it => it.combo === combo.id);
                let x = Math.max(W * 0.45 + 60, ...exist.map(it => it.x + it.w / 2 + 30));
                // Right where it was asked for (a right-click or a drop), else after the others.
                const y0 = this.vmComboY(combo.id);
                if (at) x = at.x - this.vmComboX() - (items[0] ? fitSize(items[0].w, items[0].h, 340).w / 2 : 0);
                items.forEach((it) => { const s = fitSize(it.w, it.h, 340); Object.assign(it, s, { combo: combo.id, x: x + s.w / 2, y: at ? clamp(at.y - y0, 60 + s.h / 2, COMBO_H - 10 - s.h / 2) : COMBO_H / 2 + 20 }); x += s.w + 30; vm.items.push(it); });
            } else {
                const ri = Math.max(0, rows.findIndex(r => r.id === (rowId || '')));
                const inRow = vm.items.filter(it => !it.combo && this.vmRowIndex(it) === ri);
                let x = Math.max(LABEL_W + 40, ...inRow.map(it => it.x + it.w / 2 + 30));
                if (at) x = Math.max(LABEL_W + 20, at.x - (items[0] ? fitSize(items[0].w, items[0].h, 200).w / 2 : 0));
                items.forEach((it) => { const s = fitSize(it.w, it.h, 200); Object.assign(it, s, { x: x + s.w / 2, y: this.vmRowMid(ri) }); this.vmPutInRow(it, rows[ri]); x += s.w + 24; vm.items.push(it); });
            }
            this.ibChanged();
            this.renderMorphView();
            if (this._ibMorphCv) this._ibMorphCv.select(items.map(i => i.id));
        },
        vmSaveCombo() {
            const vm = this.vmEnsure();
            const picks = Array.from(this._vmPick).filter(id => vm.items.some(it => it.id === id && !it.combo));
            if (!picks.length) { this.showNotification('Tap pictures in the matrix to pick them first.'); return; }
            this.ibBefore('morph');
            const editing = this._vmEditCombo && vm.combos.find(c => c.id === this._vmEditCombo);
            if (editing) editing.picks = picks;
            else {
                const c = { id: uid('cb'), name: `Combination ${vm.combos.length + 1}`, picks };
                vm.combos.push(c);
                this._vmCombo = c.id;
            }
            this._vmEditCombo = null;
            this._vmPick.clear();
            this._vmComboMode = false;
            this.ibChanged();
            this.renderMorphView();
            this.showNotification(editing ? 'Combination updated' : 'Combination saved - it is under the matrix');
        },
        vmTogglePugh(on) {
            this._vmPugh = on;
            this.renderMorphView();
            if (this._ibMorphCv) this._ibMorphCv.fit();
        },
        renderMorphBar() {
            const view = document.getElementById('ib-morph-view');
            const bar = view && view.querySelector('.ib-bar');
            if (!bar) return;
            bar.innerHTML = '';
            const vm = this.vmorph;
            const B = (l, t, f, c) => { const b = this.ibToolbarBtn(l, t, f, c); bar.append(b); return b; };
            B(window.FLOW_ICON_SVG, 'Back to the flowchart', () => this.toggleIdeaView('morph', false));
            // (Which matrix: the tabs at the end of this bar, vmCanvasTabs.)
            B(this._vmPugh ? '✓ Pugh' : '📊 Pugh', 'Pugh mode: score every idea on the criteria, in a matrix at the right of the morph matrix', () => this.vmTogglePugh(!this._vmPugh), this._vmPugh ? 'ib-on' : '');
            B(this._vmComboMode ? '✓ Combinations' : '🔀 Combinations', 'Combinations mode: tap pictures to pick them (any number per row), then save the combination', () => {
                this._vmComboMode = !this._vmComboMode;
                if (!this._vmComboMode) { this._vmPick.clear(); this._vmEditCombo = null; }
                this.renderMorphView();
            }, this._vmComboMode ? 'ib-on' : '');
            if (this._vmComboMode) {
                B(this._vmEditCombo ? `💾 Update combination (${this._vmPick.size})` : `💾 Save combination (${this._vmPick.size})`, 'Save the picked pictures as a combination', () => this.vmSaveCombo(), 'ib-primary');
                if (this._vmPick.size) B('Clear picks', 'Unpick everything', () => { this._vmPick.clear(); this.renderMorphView(); });
            }
            bar.append(el('span', { class: 'ib-sep' }));
            const target = this._vmCombo && vm && vm.combos.find(c => c.id === this._vmCombo);
            B('🖼 Picture', target ? `Add pictures to "${target.name}"` : 'Add pictures to the selected row (or paste / drop them)', async () => { const f = await pickFiles(true); this.ibAddFiles(f); });
            B('🌿 From nodes', 'Pictures from the flowchart\'s nodes (linked to them)', () => pickNodes(this, { photos: true, title: 'Pictures in the flowchart\'s nodes', onDone: async ns => this.morphAddItems(await this.ibFromNodes(ns)) }));
            if (this.vmCardMode()) B('＋ Item', 'Add a checklist item to the card (a row)', () => this.vmAddCriterionPick());
            else B('＋ Criterion', 'Add a criterion (a row), also in the flowchart', () => this.vmAddCriterionPick());
            const idea = B('＋ Idea', 'New idea (a picture, a drawing or text) under a criterion, also in the flowchart', () => {
                const q = idea.getBoundingClientRect();
                const at = { clientX: q.left, clientY: q.bottom + 6 };
                pickRow(this, this.vmCardMode() ? 'Which checklist item does the new idea belong to?' : 'Which criterion does the new idea belong to?', (id, name) => this.vmPughAdd(at, { id, name }));
            });
            if (target) {
                bar.append(el('span', { class: 'ib-sep' }));
                bar.append(el('span', { class: 'ib-chip', text: target.name }));
                B('✎', 'Rename the combination', () => { const n = prompt('Combination name', target.name); if (n === null || !n.trim()) return; this.ibBefore('morph'); target.name = n.trim(); this.ibChanged(); this.renderMorphView(); });
                B('Edit picks', 'Change which pictures make this combination', () => { this._vmComboMode = true; this._vmEditCombo = target.id; this._vmPick = new Set(target.picks); this.renderMorphView(); });
                B('🗑', 'Delete the combination (and the pictures added to it)', () => {
                    if (!confirm(`Delete "${target.name}"?`)) return;
                    this.ibBefore('morph');
                    vm.combos = vm.combos.filter(c => c !== target);
                    vm.items = vm.items.filter(it => it.combo !== target.id);
                    this._vmCombo = null;
                    this.ibChanged();
                    this.renderMorphView();
                }, 'ib-danger');
            }
            // The whole matrix (and the flowcharts) out to a Claude session, and its reply back in (aiexchange.js).
            if (typeof this.aiExport === 'function') {
                bar.append(el('span', { class: 'ib-sep' }));
                B('🤖 Export to AI', 'Everything here (and every flowchart\'s nodes) as text to paste into a Claude session', () => this.aiExport());
                B('📥 Import from AI', 'Paste Claude\'s reply: pick which of its suggested changes to make', () => this.aiImport());
            }
            bar.append(el('span', { class: 'ib-sep' }));
            this.ibZoomButtons(bar, this._ibMorphCv);
            // Which matrix (the flowchart's, a Kanban card's, ...): tabs here in
            // the bar, so the morph rows, combinations and Pugh matrix below are
            // all that one's.
            bar.append(el('span', { class: 'ib-sep' }), this.vmCanvasTabs());
            if (this._ibMorphCv) bar.append(this.ibSelBar(this._ibMorphCv));
        },
        renderMorphView(first) {
            const view = document.getElementById('ib-morph-view');
            if (!view || this._ibMode !== 'morph') return;
            // The notes panel's card tab follows the card whose matrix is open
            // (without switching tabs or opening the panel).
            try {
                const cid = this.vmorph && this.vmorph.card;
                const card = cid && this.kanban && typeof this.kbCard === 'function' && this.kbCard(cid);
                if (card && this._kbCardTabFor !== cid && this.kbCardTab(false)) {
                    this.pullKbCardTabEdits();
                    if (typeof this.syncKanbanNotes === 'function') this.syncKanbanNotes();
                    this.writeKbCardTab(card);
                    if (typeof this.renderNotesTabBar === 'function') this.renderNotesTabBar();
                    this.autosave();
                }
            } catch (e) { console.error('Card notes follow:', e); }
            const host = this.ibHost(view, 'morph');
            if (!this._ibMorphCv) {
                const app = this;
                const comboY = id => app.vmComboY(id);
                this._ibMorphCv = makeCanvas(host, {
                    items: () => (app.vmorph ? app.vmorph.items : []),
                    pos: it => (it.combo ? { x: it.x + app.vmComboX(), y: it.y + comboY(it.combo) } : it),
                    setPos: (it, x, y) => { it.x = it.combo ? x - app.vmComboX() : x; it.y = it.combo ? y - comboY(it.combo) : y; },
                    hidden: it => Boolean(it.combo ? app.vmorph && app.vmorph.combos.some(c => c.id === it.combo && c.shut) : app.vmorph && app.vmorph.foldRows && app.vmRowFolded(app.vmRowIndex(it))),
                    srcOf: s => app.ibSrc(s),
                    before: () => app.ibBefore('morph'),
                    // Rows laid out again before the canvas redraws.
                    changed: () => { app.vmLayout(); app.ibChanged(); },
                    addPic: it => app.ibAddPic(it),
                    editDrawing: it => app.ibEditDrawing(it),
                    // Text ideas in the rows: an empty picture to fill.
                    fitText: it => !!it.combo,
                    emptyPic: it => !it.combo && it.type === 'note',
                    drawPic: it => app.vmDrawPic(it),
                    noteEdited: (it) => { app.vmCritCreate(); app.vmCritWriteBack(it); setTimeout(() => app.renderMorphView(), 0); },
                    back: layer => app.morphBack(layer),
                    bounds: () => { const vm = app.vmorph; const n = vm ? vm.combos.length : 0; const b = { x0: -20, y0: -80, x1: n ? app.vmComboW() + 20 : app.vmWidth(), y1: app.vmComboY() }; if (app._vmPugh) { const q = app.vmPughBounds(); b.x0 = Math.min(b.x0, q.x0); b.x1 = Math.max(b.x1, q.x1); b.y0 = Math.min(b.y0, q.y0); b.y1 = Math.max(b.y1, q.y1); } return b; },
                    decorate: (it, node) => {
                        if (app._vmPick.has(it.id)) node.classList.add('ib-pick');
                        const c = app._vmCombo && app.vmorph && app.vmorph.combos.find(x => x.id === app._vmCombo);
                        if (c && c.picks.includes(it.id)) node.classList.add('ib-combo-hl');
                        // ✕ at the top right (while the mouse is over it): delete it.
                        const del = el('button', { class: 'ib-delbtn ib-ui', type: 'button', text: '✕', title: 'Delete' });
                        del.addEventListener('pointerdown', e => e.stopPropagation());
                        del.addEventListener('click', (e) => { e.stopPropagation(); const cv = app._ibMorphCv; if (!cv) return; cv.select([it.id]); app.ibDelete(cv); app.renderMorphView(); });
                        node.append(del);
                        // On hover: this picture on the board, in its criterion's border.
                        if (it.type === 'img' && !it.combo && (app.criteria || []).some(q => q.id === it.crit)) {
                            const brd = el('button', { class: 'ib-brdbtn ib-ui', type: 'button', text: '🖼 Board', title: 'Show it on the idea board' });
                            brd.addEventListener('pointerdown', e => e.stopPropagation());
                            brd.addEventListener('click', (e) => { e.stopPropagation(); app.ibShowBoard(it.crit, it); });
                            node.append(brd);
                        }
                    },
                    dragging: moving => app.vmDragPreview(moving),
                    picking: () => Boolean(app._vmComboMode),
                    tap: (it) => {
                        if (app._vmComboMode && !it.combo) {
                            if (app._vmPick.has(it.id)) app._vmPick.delete(it.id); else app._vmPick.add(it.id);
                            app._ibMorphCv.sel.clear();
                            app.renderMorphView();
                            return true;
                        }
                        return false;
                    },
                    dropped: (items) => {
                        const rows = app.vmRows();
                        items.forEach((it) => {
                            if (it.combo) {
                                // Kept inside its frame.
                                it.x = clamp(it.x, 20, Math.max(1600, app.vmComboW()) - 20);
                                it.y = clamp(it.y, 60, COMBO_H - 20);
                                return;
                            }
                            const ri = clamp(app.vmRowAtY(it.y), 0, Math.max(0, rows.length - 1));
                            if (rows[ri] && !rows[ri].loose) this.vmPutInRow(it, rows[ri]);
                            // A node from the flowchart moves to that criterion there too.
                            if (it.cnode) app.vmCritWriteBack(it);
                            // Snapped to the middle of its row (the spacing: vmLayout).
                            it.y = app.vmRowMid(ri);
                        });
                    },
                    bgTap: (p) => {
                        // A click on the background: the Pugh column / row selections go
                        // (and, off the morph rows, the picked row and combination).
                        const hadSel = (app._vmRankSel && app._vmRankSel.size) || (app._vmRowSel && app._vmRowSel.size);
                        if (app._vmRankSel) app._vmRankSel.clear();
                        if (app._vmRowSel) app._vmRowSel.clear();
                        const outside = app.vmOnPugh(p) || p.x < 0 || p.y < 0 || p.x > app.vmWidth() || p.y > app.vmRowsEnd();
                        if (outside && !app.vmOnCombos(p)) {
                            app._vmTarget = null;
                            app._vmCombo = null;
                            if (hadSel) app.renderMorphView(); else app.vmShowTarget();
                            app.renderMorphBar();
                            return;
                        }
                        if (hadSel) app.renderMorphView();
                        if (app.vmOnCombos(p)) {
                            const c = app.vmComboAt(p);
                            app._vmCombo = c ? c.id : null;
                            app._vmTarget = null;
                        } else {
                            const rows = app.vmRows();
                            const r = rows[clamp(app.vmRowAtY(p.y), 0, Math.max(0, rows.length - 1))];
                            app._vmTarget = r ? r.id : null;
                            app._vmCombo = null;
                        }
                        app.vmShowTarget();
                        app.renderMorphBar();
                    },
                    dblBg: p => app.morphRenameAt(p),
                    onSel: () => {
                        const cv = app._ibMorphCv;
                        if (cv && cv.sel && cv.sel.size && app.vmClearPughPick()) app.renderMorphView();
                        app.renderMorphBar();
                    },
                    contextMenu: (e, p) => app.ibInsertMenu(e, p),
                    onView: (v) => { const z = view.querySelector('.ib-zoom'); if (z) z.textContent = `${Math.round(v.k * 100)}%`; }
                });
            }
            // The nodes under the criteria in the flowchart come across, then every
            // row is laid out.
            this.vmSyncCrit();
            if (this.vmBoardSync()) { this.vmSyncCrit(); this.autosave(); }
            this.vmLayout();
            this._ibMorphCv.render();
            const hint = view.querySelector('.ib-hint');
            if (hint) hint.textContent = this._vmPugh && !this._vmComboMode ? '🏆 Rank compares two at a time · click a score to type one · best ideas on the left · click an idea to select it for Rank selection · double-click it for its picture or text · Shift + click to combine' : this._vmComboMode ? 'Tap pictures to pick them for the combination · then 💾 Save' : 'Click a row (or a combination) then paste pictures into it · drag to move · corner scales · top handle rotates';
            if (first) {
                // Back where it was left (same tab), else everything fitted in.
                if (this._vmRestoreView) { Object.assign(this._ibMorphCv.v, this._vmRestoreView); this._ibMorphCv.zoomBy(1); } else this._ibMorphCv.fit();
                this._vmRestoreView = null;
            }
            this.vmNotesSoon();
        },
        // Each row: on its middle line, left to right in the order they sit,
        // the same gap between one's edge and the next (a rotated one counts by
        // the box around it).
        vmLayout() {
            const vm = this.vmorph;
            if (!vm) return;
            const rows = new Map();
            vm.items.forEach((it) => {
                if (it.combo) return;
                const ri = this.vmRowIndex(it);
                if (!rows.has(ri)) rows.set(ri, []);
                rows.get(ri).push(it);
            });
            rows.forEach((list, ri) => {
                list.sort((a, b) => a.x - b.x);
                let x = LABEL_W + ROW_GAP;
                list.forEach((it) => {
                    const r = (it.r || 0) * Math.PI / 180;
                    const bw = Math.abs(it.w * Math.cos(r)) + Math.abs(it.h * Math.sin(r));
                    it.x = x + bw / 2;
                    it.y = this.vmRowMid(ri);
                    x += bw + ROW_GAP;
                });
            });
        },
        // While ideas are dragged: the other ideas slide (CSS translate, animated)
        // to where vmLayout would put them with the dragged ones dropped here -
        // a gap opens where they'd land, the row they left closes up. Nothing
        // is changed until the drop.
        vmDragPreview(moving) {
            const cv = this._ibMorphCv;
            const vm = this.vmorph;
            if (!cv || !vm) return;
            const mv = new Set(moving.filter(it => !it.combo).map(it => it.id));
            if (!mv.size) return;
            const rows = this.vmRows();
            const at = new Map();
            vm.items.forEach((it) => {
                if (it.combo) return;
                let ri = this.vmRowIndex(it);
                if (mv.has(it.id)) { const r = clamp(this.vmRowAtY(it.y), 0, Math.max(0, rows.length - 1)); if (rows[r] && !rows[r].loose) ri = r; }
                if (!at.has(ri)) at.set(ri, []);
                at.get(ri).push(it);
            });
            at.forEach((list, ri) => {
                list.sort((a, b) => a.x - b.x);
                let x = LABEL_W + ROW_GAP;
                list.forEach((it) => {
                    const r = (it.r || 0) * Math.PI / 180;
                    const bw = Math.abs(it.w * Math.cos(r)) + Math.abs(it.h * Math.sin(r));
                    if (!mv.has(it.id)) {
                        const n = cv.nodeOf(it.id);
                        const dx = x + bw / 2 - it.x;
                        const dy = this.vmRowMid(ri) - it.y;
                        if (n) { n.classList.add('ib-sliding'); n.style.translate = dx || dy ? `${dx}px ${dy}px` : ''; }
                    }
                    x += bw + ROW_GAP;
                });
            });
        },
        // ----- Nodes written under the criteria in the flowchart -----
        // Every node under a criterion, at any depth (host._crit[criterion id],
        // see criteria.js), by its _vmId (given here; kept when saved). A node put
        // straight under a criterion is an option there (it shows under every
        // criterion): an idea too, in the row of the criterion it was put under.
        vmCritIndex(all) {
            const out = new Map();
            const plain = n => String(n || '').replace(/<[^>]*>/g, '').replace(/\s*\(Simplify\?\)\s*$/, '').trim();
            // A card's matrix: the nodes under its items' nodes, by their lasting id.
            const cm = this.vmCardMode();
            if (cm) {
                const live = n => n && typeof n === 'object' && !n._critId && (plain(n.name) || n._nodePhotoUrl);
                const holds = n => kidsOf(n).some(x => live(x) || (x && holds(x)));
                this.vmCardRows(cm).forEach(({ item, node }) => {
                    if (!node) return;
                    const each = (list, sub) => list.forEach((n) => {
                        if (!n || typeof n !== 'object' || n._critId) return;
                        if (live(n)) out.set(this.vmNodeKey(n), { node: n, host: null, crit: item.id, arr: list, name: plain(n.name), sub });
                        each(kidsOf(n), sub);
                    });
                    const top = kidsOf(node);
                    top.forEach((c) => {
                        if (!c || typeof c !== 'object' || c._critId) return;
                        // With something under it: a sub-row, what's under it its ideas.
                        if (holds(c)) each(kidsOf(c), this.vmNodeKey(c));
                        else if (live(c)) out.set(this.vmNodeKey(c), { node: c, host: node, crit: item.id, arr: top, name: plain(c.name), sub: '' });
                    });
                });
                return out;
            }
            const crits = this.criteria || [];
            if (!crits.length) return out;
            const add = (host) => {
                const c = host && host._crit;
                if (!c || typeof c !== 'object') return;
                crits.forEach((cr) => {
                    const arr = c[cr.id];
                    const each = list => (Array.isArray(list) ? list : []).forEach((n) => {
                        if (!n || typeof n !== 'object') return;
                        const name = plain(n.name);
                        if (name || n._nodePhotoUrl) {
                            if (!n._vmId) n._vmId = uid('vm');
                            out.set(n._vmId, { node: n, host, crit: cr.id, arr: list, name, sub: this.vmHostKey(host) });
                        }
                        each(n.children);
                    });
                    each(arr);
                });
            };
            const walk = (n) => {
                if (!n || typeof n !== 'object' || n._critG || n._critId || n._colViewId) return;
                add(n);
                const kids = n._critOn ? n._critSaved : n._kbColView ? n._kbColSaved : n.children;
                (Array.isArray(kids) ? kids : []).forEach(walk);
            };
            walk(this.rootData);
            // An option (a node put straight under a criterion): with nothing under
            // it, an idea in its criterion's own row; with something, a sub-row of
            // the criterion (vmSubRows) with what's under it as its ideas.
            (this.criteriaOptions || []).forEach((o) => {
                if (!o) return;
                const name = plain(o.name);
                if (o.id !== VM_HOST && (name || o._nodePhotoUrl) && !this.critHasContent(o)) {
                    const home = crits.some(c => c.id === o._home) ? o._home : crits[0].id;
                    out.set(`opt-${o.id}`, { node: o, host: null, crit: home, arr: null, name, sub: '' });
                }
                add(o);
            });
            // Only the open matrix's rows (all: every criterion's).
            if (!all) {
                const on = new Set(this.vmCrits().map(c => c.id));
                out.forEach((e, id) => { if (!on.has(e.crit)) out.delete(id); });
            }
            return out;
        },
        // The matrix follows them: a text box for a node with text (its picture
        // above the text if it has one), a picture for a picture-only node. True
        // if anything changed.
        // A picture or text box made in a criterion's row becomes a node in the
        // flowchart: straight under the criterion (an option shown under that
        // criterion only, vmIdeaOption), or in a sub-row, under that row's node.
        vmCritCreate() {
            const vm = this.vmorph;
            const crits = new Set(this.vmCrits().map(c => c.id));
            const fresh = vm ? vm.items.filter(it => !it.combo && !it.cnode && crits.has(it.crit)) : [];
            if (!fresh.length) return;
            // A card's matrix: a bullet under the item's node (or the sub-row's node).
            const cm = this.vmCardMode();
            if (cm) {
                const nodes = new Map(this.vmCardRows(cm).map(r => [r.item.id, r.node]));
                let made = 0;
                fresh.forEach((it) => {
                    if (it.type === 'note' && !String(it.text || '').trim()) it.text = NEW_IDEA;
                    const photo = it.type === 'img' ? it.src : it.pic;
                    // A bullet needs text: a picture idea is "Picture" there.
                    const text = it.type === 'note' ? String(it.text || '').trim() : String(it.label || '').trim() || 'Picture';
                    const into = (it.sub && this._vmSubHosts && this._vmSubHosts.get(it.sub)) || nodes.get(it.crit);
                    if (!into) return;
                    const node = { name: text, color: '#00a67e', children: [] };
                    this.vmNodeKey(node);
                    if (photo) node._nodePhotoUrl = photo;
                    if (photo && it._draw) node._nodePhotoIsDrawing = true;
                    delete it._draw;
                    this.vmPushIdea(kidsArr(into), node);
                    it.cnode = node._id;
                    made++;
                });
                if (made) { this.vmCardPull(); this._vmSubs = null; }
                return;
            }
            if (!Array.isArray(this.criteriaOptions)) this.criteriaOptions = [];
            fresh.forEach((it) => {
                // One left blank too, so that every idea is in the flowchart.
                if (it.type === 'note' && !String(it.text || '').trim() && !it.pic) it.text = NEW_IDEA;
                const text = it.type === 'note' ? String(it.text || '').trim() : String(it.label || it.name || '').trim();
                const photo = it.type === 'img' ? it.src : it.pic;
                if (!text && !photo) return;
                const node = { name: text, color: '#0074d9', children: [], _vmId: uid('vm') };
                if (photo) node._nodePhotoUrl = photo;
                if (photo && it._draw) node._nodePhotoIsDrawing = true;
                delete it._draw;
                // In a sub-row: under that node in the flowchart; else straight under the criterion.
                const into = it.sub && this._vmSubHosts && this._vmSubHosts.get(it.sub);
                if (!into) {
                    const o = this.vmIdeaOption(it.crit, node);
                    this.criteriaOptions.push(o);
                    it.cnode = `opt-${o.id}`;
                    return;
                }
                if (!into._crit || typeof into._crit !== 'object') into._crit = {};
                if (!Array.isArray(into._crit[it.crit])) into._crit[it.crit] = [];
                this.vmPushIdea(into._crit[it.crit], node);
                it.cnode = node._vmId;
            });
        },
        vmSyncCrit() {
            if (this.vmMigrateHost()) this.autosave();
            this.vmSubRows(true);
            this.vmCritCreate();
            const idx = this.vmCritIndex();
            const vm = this.vmorph;
            if (!idx.size && !(vm && vm.items.some(it => it.cnode))) return false;
            const v = this.vmEnsure();
            const skip = new Set(v.skip || []);
            let changed = false;
            const have = new Map();
            v.items.forEach((it) => { if (it.cnode) have.set(it.cnode, it); });
            // Gone from the flowchart: gone from the matrix.
            for (let i = v.items.length - 1; i >= 0; i--) {
                const it = v.items[i];
                if (it.cnode && !idx.has(it.cnode)) { this.vmBoardOut([it]); v.items.splice(i, 1); have.delete(it.cnode); changed = true; }
            }
            const rows = this.vmRows();
            idx.forEach((e, id) => {
                if (skip.has(id)) return;
                const photo = e.node._nodePhotoUrl && !String(e.node._nodePhotoUrl).startsWith('@img:') ? e.node._nodePhotoUrl : '';
                let it = have.get(id);
                if (!it) {
                    let ri = e.sub ? rows.findIndex(r => r.id === `${e.crit}|${e.sub}`) : -1;
                    if (ri < 0) ri = Math.max(0, rows.findIndex(r => r.id === e.crit));
                    const inRow = v.items.filter(x => !x.combo && this.vmRowIndex(x) === ri);
                    const x0 = Math.max(LABEL_W + 40, ...inRow.map(x => x.x + x.w / 2 + 24));
                    it = e.name
                        ? { id: uid('it'), type: 'note', text: e.name, color: '#ffffff', w: 200, h: 200, cnode: id, crit: e.crit }
                        : { id: uid('it'), type: 'img', src: photo, w: 200, h: 200, cnode: id, crit: e.crit };
                    if (e.sub) it.sub = e.sub;
                    if (it.type === 'note' && photo) it.pic = photo;
                    it.x = x0 + it.w / 2;
                    it.y = this.vmRowMid(ri);
                    v.items.push(it);
                    changed = true;
                    return;
                }
                // The flowchart's edits come across.
                if (it.crit !== e.crit) { it.crit = e.crit; changed = true; }
                if ((it.sub || '') !== (e.sub || '')) { if (e.sub) it.sub = e.sub; else delete it.sub; changed = true; }
                if (it.type === 'note') {
                    if (e.name && it.text !== e.name) { it.text = e.name; changed = true; }
                    if (photo && it.pic !== photo) { it.pic = photo; changed = true; }
                    // The node's picture taken off: off the idea too (its empty picture shows).
                    if (!e.node._nodePhotoUrl && it.pic) { delete it.pic; changed = true; }
                    // A text idea's box has room for its picture (empty or not).
                    if (it.h < it.w * 0.9) { it.h = it.w; changed = true; }
                } else if (photo && it.src !== photo) { it.src = photo; changed = true; }
            });
            if (changed) this.autosave();
            return changed;
        },
        // ... and the matrix's edits go to the node: its text, its picture, and
        // the criterion it's under (moved to another row).
        vmCritWriteBack(it) {
            if (!it || !it.cnode) return;
            const e = this.vmCritIndex().get(it.cnode);
            if (!e) return;
            if (this.vmCardMode()) { this.vmCardWriteBack(it, e); return; }
            if (it.type === 'note' && typeof it.text === 'string' && it.text.trim()) e.node.name = it.text.trim();
            // A picture put in here (a drawing is still a drawing there).
            // (A picture idea's own picture only when it was just changed here.)
            const pic = it.type === 'note' ? it.pic : it._picSet ? it.src : '';
            delete it._picSet;
            if (pic && pic !== e.node._nodePhotoUrl) {
                e.node._nodePhotoUrl = pic;
                if (it._draw) e.node._nodePhotoIsDrawing = true; else delete e.node._nodePhotoIsDrawing;
            }
            delete it._draw;
            // Moved to another row: in the flowchart, under that row's node (a
            // criterion's own row: straight under the criterion).
            const sub = it.sub || '';
            if (!it.crit || (it.crit === e.crit && sub === (e.sub || '')) || !this.vmCrits().some(c => c.id === it.crit)) return;
            const to = sub && this._vmSubHosts ? this._vmSubHosts.get(sub) : null;
            if (sub && !to) return;
            const opts = Array.isArray(this.criteriaOptions) ? this.criteriaOptions : (this.criteriaOptions = []);
            if (!e.arr) {
                // Straight under a criterion now.
                if (!to) { e.node._home = it.crit; return; }
                const o = e.node;
                const i = opts.indexOf(o);
                if (i >= 0) opts.splice(i, 1);
                const node = { name: o.name || '', color: o.color || '#0074d9', children: [], _vmId: uid('vm') };
                if (o._nodePhotoUrl) { node._nodePhotoUrl = o._nodePhotoUrl; if (o._nodePhotoIsDrawing) node._nodePhotoIsDrawing = true; }
                if (!to._crit || typeof to._crit !== 'object') to._crit = {};
                if (!Array.isArray(to._crit[it.crit])) to._crit[it.crit] = [];
                this.vmPushIdea(to._crit[it.crit], node);
                it.cnode = node._vmId;
                return;
            }
            const at = e.arr.indexOf(e.node);
            if (at >= 0) e.arr.splice(at, 1);
            if (to) {
                if (!to._crit || typeof to._crit !== 'object') to._crit = {};
                if (!Array.isArray(to._crit[it.crit])) to._crit[it.crit] = [];
                this.vmPushIdea(to._crit[it.crit], e.node);
                return;
            }
            const o = this.vmIdeaOption(it.crit, e.node);
            const kids = (e.node.children || []).filter(Boolean);
            if (kids.length) o._crit[it.crit] = kids;
            opts.push(o);
            it.cnode = `opt-${o.id}`;
        },
        // The same in a card's matrix: the bullet node renamed, given the picture,
        // or moved under another item's node (or sub-row's); the notes follow.
        vmCardWriteBack(it, e) {
            if (it.type === 'note' && typeof it.text === 'string' && it.text.trim()) e.node.name = it.text.trim();
            const pic = it.type === 'note' ? it.pic : it._picSet ? it.src : '';
            delete it._picSet;
            if (pic && pic !== e.node._nodePhotoUrl) {
                e.node._nodePhotoUrl = pic;
                if (it._draw) e.node._nodePhotoIsDrawing = true; else delete e.node._nodePhotoIsDrawing;
            }
            delete it._draw;
            const sub = it.sub || '';
            if (it.crit && (it.crit !== e.crit || sub !== (e.sub || ''))) {
                const row = this.vmCardRows(this.vmCardMode()).find(r => r.item.id === it.crit);
                const to = sub ? this._vmSubHosts && this._vmSubHosts.get(sub) : row && row.node;
                if (to && to !== e.node) {
                    const at = e.arr.indexOf(e.node);
                    if (at >= 0) e.arr.splice(at, 1);
                    // A new bullet where it lands (its old one goes from the old note).
                    const unmark = (n) => { if (typeof n._kanban === 'string' && n._kanban.startsWith('bl:')) delete n._kanban; delete n._kbBl; (n.children || []).forEach(c => c && unmark(c)); };
                    unmark(e.node);
                    this.vmPushIdea(kidsArr(to), e.node);
                    this._vmSubs = null;
                }
            }
            this.vmCardPull();
        },
        // 🖼 on a Pugh column: a picture for the option. A card's option (a
        // checklist item) keeps it on its flowchart node - so the flowchart, the
        // card's pictures, the Pugh heading and the ranking all show it; an idea
        // of the morph matrix on itself, written back to its node.
        vmOptionPicBtn(id) {
            const cm = this.vmCardMode();
            let has;
            let it = null;
            if (cm) { const r = this.vmCardRows(cm).find(x => x.item.id === id); if (!r || !r.node) return null; has = !!r.node._nodePhotoUrl; } else {
                it = (this.vmorph.items || []).find(x => x.id === id);
                if (!it || it.type !== 'note') return null;
                has = !!it.pic;
            }
            const b = el('button', { class: 'ib-btn ib-ui', type: 'button', text: has ? '🖼' : '＋🖼', title: has ? 'Change its picture (Shift + click: take it off)' : 'Add a picture' });
            b.addEventListener('pointerdown', e => e.stopPropagation());
            // Puts the picture in (src), or takes it off (off).
            const apply = (src, off) => {
                if (it) {
                    if (off) { this.ibBefore('morph'); delete it.pic; this.vmCritWriteBack(it); this.ibChanged(); this.renderIdeaView(); } else this.ibSetPic(it, src);
                    return;
                }
                const r = this.vmCardRows(this.vmCardMode()).find(x => x.item.id === id);
                if (!r || !r.node) return;
                if (typeof this.pushUndo === 'function') this.pushUndo();
                if (off) { delete r.node._nodePhotoUrl; delete r.node._nodePhotoIsDrawing; } else { r.node._nodePhotoUrl = src; delete r.node._nodePhotoIsDrawing; }
                this.autosave();
                this.renderMorphView();
            };
            // Click: from the device or from a node's picture; Shift + click takes it off.
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                if (e.shiftKey && has) { apply(null, true); return; }
                document.querySelectorAll('.ib-menu').forEach(m => m.remove());
                const menu = el('div', { class: 'ib-menu' });
                const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); };
                const away = (ev) => { if (!menu.contains(ev.target)) close(); };
                const item = (label, fn) => menu.append(el('button', { type: 'button', text: label, onclick: (ev) => { ev.stopPropagation(); close(); fn(); } }));
                item('🖼 Insert picture', async () => { const got = await this.ibImagesFrom(await pickFiles(false)); if (got.length) apply(got[0].src, false); });
                item('🌿 From nodes', () => pickNodes(this, { photos: true, title: 'A picture from the flowchart\'s nodes', onDone: async (ns) => { const got = await this.ibFromNodes(ns); if (got.length) apply(got[0].src, false); } }));
                if (has) item('✕ Take the picture off', () => apply(null, true));
                menu.addEventListener('pointerdown', ev => ev.stopPropagation());
                document.body.append(menu);
                const r0 = b.getBoundingClientRect();
                menu.style.left = `${Math.max(8, Math.min(r0.left, window.innerWidth - menu.offsetWidth - 8))}px`;
                menu.style.top = `${Math.min(r0.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
                setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
            });
            return b;
        },
        // A picture above a text box's text.
        async ibAddPic(it) {
            const f = await pickFiles(false);
            const got = await this.ibImagesFrom(f);
            if (!got.length) return;
            this.ibSetPic(it, got[0].src);
        },
        ibSetPic(it, src, drawing) {
            const kind = this._ibMode;
            this.ibBefore(kind);
            const had = !!it.pic;
            it.pic = src;
            if (drawing) it._draw = true;
            // Room for the picture above the text (a text idea in the matrix has it already).
            if (!had && it.h < it.w * 0.9) it.h = Math.max(it.h, it.w * 0.75 + it.h);
            if (kind === 'morph') this.vmCritWriteBack(it);
            this.ibChanged();
            this.renderIdeaView();
        },
        ibShowCritNode(vmId) {
            if (this._ibMode) this.toggleIdeaView(this._ibMode, false, true);
            this.renderFlowchart(this.rootData);
            const find = () => (typeof d3 !== 'undefined' ? d3.select('#flowchart').selectAll('g.node').data().find(d => d && d.data && d.data._vmId === vmId) : null);
            let d = find();
            if (!d) {
                const path = [];
                const walk = (n, trail) => { if (!n || typeof n !== 'object') return false; if (n._vmId === vmId) { path.push(...trail); return true; } return (n.children || []).some(c => walk(c, [...trail, n])); };
                walk(this.rootData, []);
                path.forEach((n) => { n._collapsed = false; });
                this.renderFlowchart(this.rootData);
                d = find();
            }
            if (!d) { this.showNotification('That node isn\'t shown in the flowchart.'); return; }
            setTimeout(() => { if (typeof this.critFocusNode === 'function') this.critFocusNode(d.data); }, 60);
        },
        // A criterion's node in the flowchart (the global criteria group).
        ibShowCriterion(id) {
            if (this._ibMode) this.toggleIdeaView(this._ibMode, false, true);
            const find = () => {
                const ds = typeof d3 !== 'undefined' ? d3.select('#flowchart').selectAll('g.node').data() : [];
                return ds.find(d => d && d.data && d.data._critId === id && d.data._critG) || ds.find(d => d && d.data && d.data._critId === id);
            };
            this.renderFlowchart(this.rootData);
            let d = find();
            if (!d) {
                // Folded away: open the branch down to it.
                const path = [];
                const walk = (n, trail) => { if (!n || typeof n !== 'object') return false; if (n._critId === id) { path.push(...trail); return true; } return (n.children || []).some(c => walk(c, [...trail, n])); };
                walk(this.rootData, []);
                path.forEach((n) => { n._collapsed = false; });
                this.renderFlowchart(this.rootData);
                d = find();
            }
            if (!d) { this.showNotification('That criterion isn\'t shown in the flowchart.'); return; }
            setTimeout(() => { if (typeof this.critFocusNode === 'function') this.critFocusNode(d.data); }, 60);
        },
        // New things where the canvas was right-clicked.
        // ask: the text is asked for (the new box may be out of view).
        ibInsertMenu(e, p, ask) {
            document.querySelectorAll('.ib-menu').forEach(m => m.remove());
            const kind = this._ibMode;
            if (kind === 'board' && this._ibOverview) return;
            if (kind === 'morph' && this.vmOnPugh(p)) return;
            if (kind === 'morph') {
                // The row / combination under the click becomes the target.
                const vm = this.vmorph;
                if (this.vmOnCombos(p)) {
                    const c = this.vmComboAt(p);
                    if (!c) return;
                    this._vmCombo = c.id;
                } else {
                    const rows = this.vmRows();
                    if (!rows.length) return;
                    const r = rows[clamp(this.vmRowAtY(p.y), 0, rows.length - 1)];
                    this._vmTarget = r ? r.id : null;
                    this._vmCombo = null;
                }
                this.renderMorphView();
            }
            const add = items => (kind === 'board' ? this.boardAddItems(items, p) : this.morphAddItems(items, p));
            const cv = kind === 'board' ? this._ibBoardCv : this._ibMorphCv;
            const menu = el('div', { class: 'ib-menu' });
            const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); };
            const away = (ev) => { if (!menu.contains(ev.target)) close(); };
            const item = (label, fn) => menu.append(el('button', { type: 'button', text: label, onclick: () => { close(); fn(); } }));
            item('🖼 Insert picture', async () => { const f = await pickFiles(true); const items = await this.ibImagesFrom(f); if (items.length) add(items); });
            item('🎨 Drawing', () => this.ibDraw(url => sizeOf(url).then(s => add([{ id: uid('it'), type: 'img', draw: true, src: url, ...fitSize(s.w, s.h, 360), x: 0, y: 0 }]))));
            item('🌿 From nodes', () => pickNodes(this, { photos: true, title: 'Pictures in the flowchart\'s nodes', onDone: async ns => add(await this.ibFromNodes(ns)) }));
            item(kind === 'board' ? '🗒 Sticky note' : '🔤 Text', () => {
                if (ask) {
                    const t = prompt(ask);
                    if (t && t.trim()) add([{ id: uid('it'), type: 'note', text: t.trim(), color: '#ffffff', w: 240, h: 180, x: 0, y: 0 }]);
                    return;
                }
                const note = kind === 'board'
                    ? { id: uid('it'), type: 'note', text: '', color: NOTE_COLORS[0], w: 220, h: 220, x: 0, y: 0 }
                    : { id: uid('it'), type: 'note', text: '', color: '#ffffff', w: 240, h: 180, x: 0, y: 0 };
                add([note]);
                setTimeout(() => cv.editNote(note), 30);
            });
            if (kind === 'board') item('🔤 Text box', () => { const note = { id: uid('it'), type: 'note', text: '', color: '#ffffff', w: 260, h: 180, x: 0, y: 0 }; add([note]); setTimeout(() => cv.editNote(note), 30); });
            document.body.append(menu);
            menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
            menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)}px`;
            setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
        },
        // The app's drawing overlay, its Done handing the picture back here.
        ibDraw(done) {
            if (typeof this.openDrawingOverlay !== 'function' || !this.drawingOverlay) { this.showNotification('Drawing isn\'t available here.'); return; }
            this._ibDrawDone = done;
            this.openDrawingOverlay(null, null);
        },
        // A drawing (or any picture) on a board or in the matrix, opened to draw on.
        async ibEditDrawing(it) {
            if (typeof this.openDrawingOverlay !== 'function' || !this.drawingOverlay) { this.showNotification('Drawing isn\'t available here.'); return; }
            const src = this.ibSrc(it.src);
            if (!src) { this.showNotification('The picture is still loading - try again in a moment.'); return; }
            const kind = this._ibMode;
            const was = await sizeOf(src);
            // (By its id: undo or a sync may have put another copy in its place meanwhile.)
            const list = () => (kind === 'board' ? (this.ibBoard() || {}).items : (this.vmorph || {}).items) || [];
            const now = () => list().find(x => x.id === it.id);
            this._ibDrawDone = async (url) => {
                const cur = now();
                if (!cur) return;
                const s = await sizeOf(url);
                // The picture keeps its scale: a canvas made bigger makes it bigger on the board.
                const bw = Math.max(1600, Math.min(4000, was.w));
                const bh = Math.max(1000, Math.min(4000, was.h));
                const per = cur.w / Math.max(1, was.w * Math.min(bw / was.w, bh / was.h));
                if (kind === 'morph') {
                    this.vmSetIdeaPic(cur, url, true);
                    cur.draw = true;
                    cur.h = Math.round(cur.w * s.h / s.w);
                    this.ibChanged();
                    this.renderMorphView();
                    return;
                }
                this.ibBefore('board');
                cur.src = url;
                cur.draw = true;
                cur.w = Math.round(s.w * per);
                cur.h = Math.round(s.h * per);
                // Linked to a node: its picture is the same one (or the node's would come back here).
                const f = cur.nodeId && this.ibAllNodes().get(cur.nodeId);
                if (f && f.n._nodePhotoUrl) { f.n._nodePhotoUrl = url; f.n._nodePhotoIsDrawing = true; }
                this.ibChanged();
                this.renderBoardView();
            };
            // (🗑 in the drawing screen: off the board.)
            this._ibDrawDelete = () => {
                if (!now()) return;
                const cv = kind === 'board' ? this._ibBoardCv : this._ibMorphCv;
                cv.select([it.id]);
                this.ibDelete(cv);
            };
            this.openDrawingOverlay(null, { _nodePhotoUrl: src, _nodePhotoIsDrawing: true });
        },
        // The Pugh matrix's idea at the top of a column: the same menu as ＋ idea,
        // for that idea - a picture or drawing for it (a text idea gets it above
        // its text), or its text (a picture gets a caption). Its node follows.
        vmIdeaMenu(e, it) {
            document.querySelectorAll('.ib-menu').forEach(m => m.remove());
            const menu = el('div', { class: 'ib-menu' });
            const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); };
            const away = (ev) => { if (!menu.contains(ev.target)) close(); };
            const item = (label, fn) => menu.append(el('button', { type: 'button', text: label, onclick: () => { close(); fn(); } }));
            item('🖼 Insert picture', async () => { const f = await pickFiles(false); const got = await this.ibImagesFrom(f); if (got.length) this.vmSetIdeaPic(it, got[0].src, false); });
            item('🎨 Drawing', () => { if (it.type === 'note') this.vmDrawPic(it); else this.ibDraw(url => this.vmSetIdeaPic(it, url, true)); });
            item('🌿 From nodes', () => pickNodes(this, { photos: true, title: 'A picture from the flowchart\'s nodes', onDone: async (ns) => { const got = await this.ibFromNodes(ns); if (got.length) this.vmSetIdeaPic(it, got[0].src, false); } }));
            item('🔤 Text', () => {
                const t = prompt(it.type === 'note' ? 'The idea\'s text' : 'A caption for the picture', it.type === 'note' ? (it.text || '') : '');
                if (t === null || !t.trim()) return;
                this.ibBefore('morph');
                if (it.type === 'img') {
                    // A picture with a caption: a text idea with its picture above the text.
                    it.type = 'note';
                    it.pic = it.src;
                    delete it.src;
                    it.color = '#ffffff';
                    it.h = Math.max(it.h, it.w);
                }
                it.text = t.trim();
                this.vmCritCreate();
                this.vmCritWriteBack(it);
                this.ibChanged();
                this.renderMorphView();
            });
            document.body.append(menu);
            menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
            menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)}px`;
            setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
        },
        vmSetIdeaPic(it, src, drawing) {
            if (it.type === 'note') { this.ibSetPic(it, src, drawing); return; }
            this.ibBefore('morph');
            it.src = src;
            it._picSet = true;
            if (drawing) it._draw = true;
            this.vmCritWriteBack(it);
            this.ibChanged();
            this.renderMorphView();
        },
        // A node into a list of the flowchart's, before its empty "+" at the end.
        vmPushIdea(arr, node) {
            const last = arr[arr.length - 1];
            if (last && this.isPlaceholderNodeData(last) && !String(last.name || '').trim() && !last._nodePhotoUrl && !(last.children || []).length) arr.splice(arr.length - 1, 0, node);
            else arr.push(node);
        },
        // An idea straight under a criterion in the flowchart: an option shown
        // under that criterion only (criteria.js critShowsUnder).
        vmIdeaOption(critId, n) {
            const name = String((n && n.name) || '').replace(/\s*\(Simplify\?\)\s*$/, '').trim();
            const color = n && n.color && n.color !== this.getPlaceholderColor() ? n.color : '#0074d9';
            const o = { id: uid('op'), name, color, _crit: {}, _home: critId, _homeOnly: true };
            if (n && n._nodePhotoUrl) { o._nodePhotoUrl = n._nodePhotoUrl; if (n._nodePhotoIsDrawing) o._nodePhotoIsDrawing = true; }
            return o;
        },
        // Ideas made in the matrix used to wait under a "Morph matrix" option
        // (VM_HOST) shown under every criterion: each moves straight under its
        // criterion, the matrix's pictures following them. True if anything moved.
        vmMigrateHost() {
            const opts = this.criteriaOptions;
            const i = Array.isArray(opts) ? opts.findIndex(o => o && o.id === VM_HOST) : -1;
            if (i < 0) return false;
            const [host] = opts.splice(i, 1);
            const remap = new Map();
            const real = x => x && (String(x.name || '').trim() || x._nodePhotoUrl || (x.children || []).some(real));
            Object.entries(host._crit && typeof host._crit === 'object' ? host._crit : {}).forEach(([cid, arr]) => {
                (Array.isArray(arr) ? arr : []).forEach((n) => {
                    if (!real(n)) return;
                    const o = this.vmIdeaOption(cid, n);
                    const kids = (n.children || []).filter(real);
                    if (kids.length) o._crit[cid] = kids;
                    if (n._vmId) remap.set(n._vmId, `opt-${o.id}`);
                    opts.push(o);
                });
            });
            (this.vmorphs ? this.vmorphs.list : []).forEach((m) => {
                m.items.forEach((it) => { if (it.cnode && remap.has(it.cnode)) it.cnode = remap.get(it.cnode); });
                if (Array.isArray(m.skip)) m.skip = m.skip.map(s => remap.get(s) || s);
            });
            this._vmSubs = null;
            return true;
        },
        // 🎨 on a text idea: a drawing for it (the node's own drawing to go on
        // with, if it has one), put on the idea and its flowchart node.
        vmDrawPic(it) {
            if (typeof this.openDrawingOverlay !== 'function' || !this.drawingOverlay) { this.showNotification('Drawing isn\'t available here.'); return; }
            const e = it.cnode ? this.vmCritIndex(true).get(it.cnode) : null;
            const node = e && e.node && e.node._nodePhotoIsDrawing && e.node._nodePhotoUrl ? e.node : null;
            this._ibDrawDone = url => this.ibSetPic(it, url, true);
            this.openDrawingOverlay(null, node);
        },
        // ----- The "🧩 Morph" note tab -----
        // Follows the morph matrices: each criterion a heading, under it the ideas
        // in its own row, then its sub-rows (the nodes under it in the flowchart)
        // as bullets with their ideas under them; then the rows and combinations
        // made in the matrix itself. Written from the matrix - not to type in.
        vmNotesSoon() {
            clearTimeout(this._vmNotesTimer);
            this._vmNotesTimer = setTimeout(() => {
                try { this.vmUpdateNotesTab(); } catch (e) { console.error('Morph note:', e); }
                try { this.vmWritePughNotesTab(); } catch (e) { console.error('Pugh note:', e); }
            }, 700);
        },
        // (The criteria matrices only: a card's matrix is in the card's notes already.)
        vmUpdateNotesTab() {
            const keep = [this._vmSubs, this._vmSubHosts];
            this._vmCritOnly = true;
            try { this.vmWriteNotesTab(); } finally {
                this._vmCritOnly = false;
                if (this.vmCardMode()) [this._vmSubs, this._vmSubHosts] = keep;
            }
        },
        vmWriteNotesTab() {
            if (this._critView || this._bakPreview || !Array.isArray(this.notesTabs)) return;
            const NAME = '🧩 Morph';
            const mats = (this.vmorphs ? this.vmorphs.list : []).filter(m => !m.card);
            const hasCrit = (this.criteria || []).length > 0;
            let tab = this.notesTabs.find(t => t && t.name === NAME);
            if (!tab && !hasCrit && !mats.some(m => m.items.length || m.combos.length)) return;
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
            const subs = this.vmSubRows(true);
            const idx = this.vmCritIndex(true);
            const label = it => (it.type === 'note' ? String(it.text || '').trim() : '') || (it.cnode && idx.get(it.cnode) ? idx.get(it.cnode).name : '') || '(picture)';
            const li = (text, kids) => `<li>${esc(text)}${kids && kids.length ? `<ul>${kids.join('')}</ul>` : ''}</li>`;
            const one = (m) => {
                const crits = this.vmCrits(m);
                const skip = new Set(m.skip || []);
                const known = new Set(crits.map(c => c.id));
                const ideas = [...idx.entries()].filter(([id]) => !skip.has(id));
                // Made in the matrix, not (yet) a node: by their row.
                const own = m.items.filter(it => !it.combo && !it.cnode);
                let html = crits.map((c) => {
                    const here = ideas.filter(([, e]) => e.crit === c.id);
                    const rows = (subs.get(c.id) || []).map(s => li(s.name, here.filter(([, e]) => e.sub === s.key).map(([, e]) => li(e.name || '(picture)'))));
                    const main = here.filter(([, e]) => !e.sub || !(subs.get(c.id) || []).some(s => s.key === e.sub)).map(([, e]) => li(e.name || '(picture)'))
                        .concat(own.filter(it => it.crit === c.id).map(it => li(label(it))));
                    const all = main.concat(rows);
                    return `<h4>${esc(c.name || '(no name)')}</h4>${all.length ? `<ul>${all.join('')}</ul>` : ''}`;
                }).join('');
                // Rows that aren't the flowchart's criteria.
                const loose = own.filter(it => !known.has(it.crit || ''));
                if (loose.length) html += `<h4>${esc(m.loose || 'Not in a criterion')}</h4><ul>${loose.map(it => li(label(it))).join('')}</ul>`;
                if (m.combos.length) {
                    const byId = new Map(m.items.map(it => [it.id, it]));
                    html += `<h4>Combinations</h4><ul>${m.combos.map(q => li(q.name, q.picks.map(p => byId.get(p)).filter(Boolean).map(it => li(label(it))))).join('')}</ul>`;
                }
                return html;
            };
            const list = mats.length ? mats : [{ name: 'Morph matrix', items: [], combos: [] }];
            let html = list.map(m => (list.length > 1 ? `<h3>${esc(m.name || 'Morph matrix')}</h3>` : '') + one(m)).join('')
                + '<p><i>Written from the morph matrix and the flowchart\'s criteria - edit them there.</i></p>';
            if (typeof this.keepNoteFolds === 'function') html = this.keepNoteFolds(tab.content, html);
            if (tab.content === html) return;
            tab.content = html;
            try { if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
            try { if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, html); } catch (e) { /* drawn next time */ }
        },
        // ----- The "⚖️ Pugh" note tab -----
        // The comparison notes written while ranking (🏆 Rank), from every matrix:
        // each criterion a heading, under it each pair compared ("A vs B") with
        // its notes. Written from the matrices - the notes are typed on the Rank card.
        // The ⚖️ Pugh notes tab: per criterion - its options best first with their
        // scores (✓ / ✗ for a pass / fail check), then the comparison notes. A
        // criterion in several matrices (cards) gets one part per matrix.
        vmWritePughNotesTab() {
            if (this._critView || this._bakPreview || !Array.isArray(this.notesTabs)) return;
            const NAME = '⚖️ Pugh';
            const all = (this.vmorphs ? this.vmorphs.list : []).filter(m => !m.card || (this.kbCard && this.kbCard(m.card)));
            const has = m => (m.cmpNotes && Object.keys(m.cmpNotes).length) || (m.cardScores && Object.keys(m.cardScores).length)
                || (m.gatePass && Object.keys(m.gatePass).length) || (m.items || []).concat(m.combos || []).some(it => it.scores && Object.keys(it.scores).length);
            const mats = all.filter(has);
            let tab = this.notesTabs.find(t => t && t.name === NAME);
            if (!tab && !mats.length) return;
            if (!tab) {
                if (typeof this.getDefaultNotesTab !== 'function') return;
                tab = this.getDefaultNotesTab(NAME);
                this.notesTabs.push(tab);
                if (Array.isArray(this.notesPinned)) this.notesPinned.push(`chart:${tab.id}`);
                try { this.renderNotesTabBar(); } catch (e) { /* drawn with the notes */ }
            }
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            if (t && t.tabId === tab.id && t.editor && t.editor.ui.focusTracker.isFocused) return;
            const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            const para = x => esc(x).split(/\n+/).filter(l => l.trim()).join('<br>');
            const info = mats.map((m) => {
                const card = m.card && this.kbCard ? this.kbCard(m.card) : null;
                const crits = m.card ? this.vmCardCrits(m) : this.vmCrits(m);
                const fold = new Set(m.foldItems || []);
                const opts = card ? (card.checklist || []).filter(it => String(it.text || '').trim() && !fold.has(it.id)).map(it => ({ id: it.id, name: String(it.text).trim() }))
                    : (m.items || []).filter(it => !it.combo && !it.fold).concat((m.combos || []).filter(c => !c.fold))
                        .map(o => ({ id: o.id, name: String(o.name || o.text || '').trim() || (o.type === 'note' ? 'Text' : 'Picture') }));
                const nameOf = (id) => { const o = opts.find(x => x.id === id); if (o) return o.name; if (card) { const it = (card.checklist || []).find(x => x.id === id); if (it) return String(it.text || '').trim() || '(no name)'; } return '(removed)'; };
                const score = (id, cid) => {
                    if (this.vmIsGate(cid, m)) return null;
                    if (m.datum === id) return 0;
                    const n = card ? (m.cardScores && m.cardScores[id] && m.cardScores[id][cid]) : ((m.items || []).concat(m.combos || []).find(x => x.id === id) || {}).scores?.[cid];
                    return Number.isFinite(n) ? n : null;
                };
                return { m, card, crits, opts, nameOf, score, title: card ? `🃏 ${card.title || 'Card'}` : (m.name || 'Morph matrix') };
            });
            // Every criterion, in order: the global ones, then each card's own.
            const order = [];
            const seen = new Set();
            (this.criteria || []).forEach((c) => { seen.add(c.id); order.push({ id: c.id, name: c.name }); });
            info.forEach(x => x.crits.forEach((c) => { if (!seen.has(c.id)) { seen.add(c.id); order.push({ id: c.id, name: c.name, local: x.title }); } }));
            const html = order.map((c) => {
                const parts = info.filter(x => x.crits.some(k => k.id === c.id)).map((x) => {
                    const { m } = x;
                    const gate = this.vmIsGate(c.id, m);
                    let rows;
                    if (gate) {
                        const res = x.opts.map(o => ({ o, p: this.vmGatePass(o.id, c.id, m) })).filter(e => e.p !== null);
                        rows = res.map(e => `<li>${e.p ? '✓' : '✗'} ${esc(e.o.name)}</li>`);
                    } else {
                        const sc = x.opts.map(o => ({ o, s: x.score(o.id, c.id) })).filter(e => e.s !== null).sort((a, b) => b.s - a.s);
                        const top = sc.length ? sc[0].s : null;
                        const fmt = (e) => {
                            const n = m.datum ? (e.s > 0 ? `+${e.s}` : `${e.s}`) : `${e.s}`;
                            return `<li><strong>${esc(n)}</strong> ${esc(e.o.name)}${m.datum === e.o.id ? ' <i>(datum)</i>' : ''}${e.s === top && sc.length > 1 && !(m.datum && top <= 0) ? ' 🏆' : ''}</li>`;
                        };
                        rows = sc.map(fmt);
                    }
                    const notes = m.cmpNotes && m.cmpNotes[c.id] ? Object.keys(m.cmpNotes[c.id]).map((k) => { const [a, b] = k.split('|'); return { a: x.nameOf(a), b: x.nameOf(b), text: m.cmpNotes[c.id][k] }; })
                        .filter(n => String(n.text || '').trim()).sort((p, q) => (p.a + p.b).localeCompare(q.a + q.b)) : [];
                    if (!rows.length && !notes.length) return '';
                    const w = m.weights && Number.isFinite(m.weights[c.id]) ? m.weights[c.id] : 1;
                    const kind = gate ? 'pass / fail' : `weight ×${w}`;
                    let out = `<h4>${esc(x.title)} <i>(${esc(kind)})</i></h4>`;
                    out += rows.length ? `<ul>${rows.join('')}</ul>` : '<p><i>Not scored yet.</i></p>';
                    if (notes.length) out += `<p><strong>Comparisons</strong></p><ul>${notes.map(n => `<li><strong>${esc(n.a)}</strong> vs <strong>${esc(n.b)}</strong><ul><li>${para(n.text)}</li></ul></li>`).join('')}</ul>`;
                    return out;
                }).filter(Boolean);
                if (!parts.length) return '';
                return `<h3>${esc(c.name || '(no name)')}${c.local ? ` <i>(${esc(c.local)} only)</i>` : ''}</h3>${parts.join('')}`;
            }).filter(Boolean).join('') || '<p>(Nothing scored yet.)</p>';
            let out = `${html}<p><i>Written from the Pugh matrices, per criterion: best first (highest score). Type a comparison's notes on the 🏆 Rank card.</i></p>`;
            if (typeof this.keepNoteFolds === 'function') out = this.keepNoteFolds(tab.content, out);
            if (tab.content === out) return;
            tab.content = out;
            try { if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
            try { if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, out); } catch (e) { /* drawn next time */ }
        },
        // 🧬 on a node: it becomes a criterion (a row of the open morph matrix), its
        // children the criterion's sub-rows and what's under them their ideas -
        // in the flowchart too (with the criteria, at the right).
        vmNodeToCriterion(d) {
            const data = d && d.data;
            if (!data || !d.parent) return;
            const name = String(data.name || '').replace(/<[^>]*>/g, '').replace(/\s*\(Simplify\?\)\s*$/, '').trim();
            if (!name) { this.showNotification('Name the node first.'); return; }
            if (typeof this.pushUndo === 'function') this.pushUndo();
            const parent = d.parent.data;
            const field = parent._critOn ? '_critSaved' : parent._kbColView ? '_kbColSaved' : 'children';
            const kids = Array.isArray(parent[field]) ? parent[field] : [];
            const at = kids.indexOf(data);
            if (at >= 0) kids.splice(at, 1);
            const empty = x => !x || (this.isPlaceholderNodeData(x) && !String(x.name || '').trim() && !x._nodePhotoUrl && !(x.children || []).length);
            const c = { id: `cr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name };
            if (!Array.isArray(this.criteria)) this.criteria = [];
            this.criteria.push(c);
            if (!Array.isArray(this.criteriaOptions)) this.criteriaOptions = [];
            // Its children: straight under the criterion (only that one) - a sub-row
            // each if something is under it, an idea in the criterion's row if not.
            const under = (data.children || []).filter(x => !empty(x));
            under.forEach((ch) => {
                const o = this.vmIdeaOption(c.id, ch);
                const kids = (ch.children || []).filter(x => !empty(x));
                if (kids.length) o._crit[c.id] = kids;
                this.criteriaOptions.push(o);
            });
            this.vmRowAdd(c.id);
            try { this.syncPughCriteria(); } catch (e) { /* synced next time */ }
            this._vmSubs = null;
            if (typeof this.deselectNode === 'function' && this.selectedNode) this.deselectNode();
            this.renderFlowchart(this.rootData);
            this.autosave();
            const vm = this.vmorph;
            this.showNotification(`"${name}" is a criterion now: a row of ${vm ? `"${vm.name}"` : 'the morph matrix'}${under.length ? `, with ${under.length} sub-row${under.length === 1 ? '' : 's'}` : ''}.`);
        },
        // The row of what's in no criterion: a name of its own (empty: the usual one).
        vmRenameLoose() {
            const n = prompt('Name of this row', this.vmorph.loose || 'Not in a criterion');
            if (n === null) return;
            this.ibBefore('morph');
            if (n.trim() && n.trim() !== 'Not in a criterion') this.vmorph.loose = n.trim(); else delete this.vmorph.loose;
            this.ibChanged();
            this.renderMorphView();
        },
        morphRenameAt(p) {
            if (p.x > LABEL_W || p.y > this.vmRowsEnd()) return;
            const rows = this.vmRows();
            const r = rows[this.vmRowAtY(p.y)];
            if (r && r.loose) { this.vmRenameLoose(); return; }
            // A sub-row: the flowchart node it is.
            const h = r && r.sub && this._vmSubHosts && this._vmSubHosts.get(r.sub);
            if (h) {
                const n = prompt('Name (of the node in the flowchart)', r.name);
                if (n === null || !n.trim()) return;
                h.name = n.trim();
                if (this.vmCardMode()) this.vmCardPull();
                this.autosave();
                this.renderMorphView();
                return;
            }
            // A card's matrix: the checklist item.
            const cm = this.vmCardMode();
            if (cm) {
                const card = r && this.kbCard(cm.card);
                const item = card && card.checklist.find(x => x.id === r.id);
                if (!item) return;
                const t = prompt('Checklist item', item.text);
                if (t === null || !t.trim()) return;
                item.text = t.trim();
                this.kanbanChanged();
                this.renderMorphView();
                return;
            }
            const c = r && (this.criteria || []).find(x => x.id === r.id);
            if (!c) return;
            const lab = [...document.querySelectorAll('#ib-morph-view .ib-rowlabel')].find(l => l.dataset.crit === c.id);
            const span = lab && lab.querySelector(':scope > span');
            if (span) { this.vmEditCritName(span, c.id); return; }
            const n = prompt('Criterion', c.name);
            if (n === null || !n.trim()) return;
            this.vmRenameCrit(c.id, n);
        },
        // ----- Pugh mode -----
        // One Pugh matrix, under the combinations: every criterion is a
        // row, every idea in the morph matrix (picture, drawing, text box) is a
        // column, the totals are underneath. Scores: the highest is the best (the highest total
        // wins), kept on the idea as it.scores[criterion id], each times the
        // criterion's weight (vmorph.weights[criterion id], 1 if not set). The
        // best total goes to the left, in the morph rows too.
        vmRowItems(critId) {
            return (this.vmorph ? this.vmorph.items : []).filter(it => !it.combo && it.crit === critId).sort((a, b) => a.x - b.x);
        },
        vmScore(it, critId) {
            if (this.vmIsGate(critId)) return null;
            if (this.vmorph && this.vmorph.datum === it.id) return 0;
            const s = it.scores && it.scores[critId]; return Number.isFinite(s) ? s : null;
        },
        // ----- Pass / fail checks and the datum -----
        // A criterion can be a pass / fail check (vm.gates): its row shows ✓ / ✗
        // (vm.gatePass[option][criterion]) instead of scores, it's left out of the
        // totals, and an option with a ✗ is marked "fails" and goes to the right.
        // The datum (vm.datum): the reference option, 0 on every criterion, the
        // others scored against it (+1 better, 0 the same, -1 worse).
        vmIsGate(critId, vm) { const m = vm || this.vmorph; return !!(m && Array.isArray(m.gates) && m.gates.includes(critId)); },
        vmSetGate(critId, on) {
            const vm = this.vmEnsure();
            const g = new Set(vm.gates || []);
            if (on) g.add(critId); else g.delete(critId);
            if (g.size) vm.gates = [...g]; else delete vm.gates;
        },
        vmGatePass(id, critId, vm) { const m = vm || this.vmorph; const p = m && m.gatePass && m.gatePass[id]; return p && typeof p[critId] === 'boolean' ? p[critId] : null; },
        vmSetGatePass(id, critId, v) {
            const vm = this.vmEnsure();
            const all = vm.gatePass || {};
            const one = Object.assign({}, all[id]);
            if (v === null) delete one[critId]; else one[critId] = !!v;
            if (Object.keys(one).length) all[id] = one; else delete all[id];
            if (Object.keys(all).length) vm.gatePass = all; else delete vm.gatePass;
        },
        vmFailsGate(id, vm) { const m = vm || this.vmorph; return !!(m && Array.isArray(m.gates) && m.gates.some(c => this.vmGatePass(id, c, m) === false)); },
        vmSetDatum(id) { const vm = this.vmEnsure(); if (id) vm.datum = id; else delete vm.datum; },
        // The row's ✓ / ✗ chip (click: – → ✓ → ✗ → –).
        vmGateChip(id, critId) {
            const v = this.vmGatePass(id, critId);
            const chip = el('button', { class: `ib-score ib-gate ib-ui${v === true ? ' pass' : v === false ? ' fail' : ' none'}`, type: 'button', text: v === true ? '✓' : v === false ? '✗' : '–', title: 'Pass / fail check: click for ✓ passes, again for ✗ fails, again to clear' });
            chip.addEventListener('pointerdown', e => e.stopPropagation());
            chip.addEventListener('click', (e) => {
                e.stopPropagation();
                this.ibBefore('morph');
                this.vmSetGatePass(id, critId, v === null ? true : v === true ? false : null);
                if (typeof this.vmReorder === 'function' && !this.vmCardMode()) this.vmReorder();
                this.ibChanged();
                this.renderMorphView();
            });
            return chip;
        },
        // The Pugh matrix's rows: the pass / fail checks together at the top
        // (each option is checked first), then the scored criteria.
        vmPughRowOrder(crits, vm) {
            return crits.filter(c => this.vmIsGate(c.id, vm)).concat(crits.filter(c => !this.vmIsGate(c.id, vm)));
        },
        // A check's weight cell: "pass / fail" (click: scored again, with a weight).
        vmGateWt(critId, name) {
            const b = el('button', { class: 'ib-gate-wt ib-ui', type: 'button', text: 'pass / fail', title: `"${name}" is a pass / fail check - click to score it with a weight again` });
            b.addEventListener('pointerdown', e => e.stopPropagation());
            b.addEventListener('click', (e) => { e.stopPropagation(); this.ibBefore('morph'); this.vmSetGate(critId, false); if (!this.vmCardMode()) this.vmReorder(); this.ibChanged(); this.renderMorphView(); });
            return b;
        },
        // A row's "pass / fail" switch (in its tools).
        vmGateToggle(critId, name) {
            const on = this.vmIsGate(critId);
            const b = el('button', { class: `ib-btn ib-rowadd ib-gate-tgl ib-ui${on ? ' ib-on' : ''}`, type: 'button', text: '✓✗', title: on ? `Score "${name}" again (it counts in the totals)` : `Make "${name}" a pass / fail check: ✓ or ✗ per option, not in the totals` });
            b.addEventListener('pointerdown', e => e.stopPropagation());
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                this.ibBefore('morph');
                this.vmSetGate(critId, !on);
                if (typeof this.vmReorder === 'function' && !this.vmCardMode()) this.vmReorder();
                this.ibChanged();
                this.renderMorphView();
            });
            return b;
        },
        // A column's "datum" switch (in its heading).
        vmDatumBtn(id) {
            const on = this.vmorph && this.vmorph.datum === id;
            const b = el('button', { class: `ib-btn ib-ui ib-datum-tgl${on ? ' ib-on' : ''}`, type: 'button', text: on ? '◎ Datum' : '◎', title: on ? 'The datum (reference, 0 everywhere) - click to stop using a datum' : 'Make this the datum: the reference the others are scored against (+1 better, 0 same, -1 worse)' });
            b.addEventListener('pointerdown', e => e.stopPropagation());
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                this.ibBefore('morph');
                this.vmSetDatum(on ? null : id);
                if (typeof this.vmReorder === 'function' && !this.vmCardMode()) this.vmReorder();
                this.ibChanged();
                this.renderMorphView();
            });
            return b;
        },
        vmWeight(critId) { const n = this.vmorph && this.vmorph.weights && this.vmorph.weights[critId]; return Number.isFinite(n) && n >= 0 ? n : 1; },
        vmSetWeight(critId, n) {
            this.ibBefore('morph');
            const ws = Object.assign({}, this.vmEnsure().weights);
            if (n === 1) delete ws[critId]; else ws[critId] = n;
            if (Object.keys(ws).length) this.vmorph.weights = ws; else delete this.vmorph.weights;
            this.vmReorder();
            this.ibChanged();
            this.renderMorphView();
        },
        // The morph rows take the Pugh matrix's order.
        vmReorder() {
            this.vmIdeas().forEach((it, i) => { if (!it.picks) it.x = LABEL_W + i; });
            this.vmLayout();
        },
        vmTotal(it) {
            const others = this.vmCrits().filter(c => !this.vmIsGate(c.id));
            const got = others.map(c => ({ s: this.vmScore(it, c.id), w: this.vmWeight(c.id) })).filter(e => e.s !== null);
            const sum = got.reduce((a, e) => a + e.s * e.w, 0);
            const ws = got.reduce((a, e) => a + e.w, 0);
            return { sum: Math.round(sum * 1000) / 1000, avg: ws ? sum / ws : null, n: got.length, of: others.length, full: others.length > 0 && got.length === others.length };
        },
        // Every idea, best on the left: highest total first, then the ones not fully
        // scored by their average so far, then the unscored, then the folded ones.
        vmIdeas() {
            const list = (this.vmorph ? this.vmorph.items : []).filter(it => !it.combo).map(it => ({ it, x: it.x, row: this.vmRowIndex(it), t: this.vmTotal(it) }));
            // Every combination is an idea too.
            (this.vmorph ? this.vmorph.combos : []).forEach((c, i) => { list.push({ it: c, x: i, row: 1e6, t: this.vmTotal(c) }); });
            // Highest total on the left (as in the results row); unscored after.
            const full = (a, b) => (a.t.n ? 0 : 1) - (b.t.n ? 0 : 1) || b.t.sum - a.t.sum;
            const fails = e => (this.vmFailsGate(e.it.id) ? 1 : 0);
            return list.sort((a, b) => (a.it.fold ? 1 : 0) - (b.it.fold ? 1 : 0) || fails(a) - fails(b) || full(a, b) || a.row - b.row || a.x - b.x).map(e => e.it);
        },
        // Folded ideas are left out: not ranked, no total.
        vmActive() { return this.vmIdeas().filter(it => !it.fold); },
        vmFold(items, on) {
            this.ibBefore('morph');
            items.forEach((it) => { if (on) it.fold = true; else delete it.fold; });
            this.ibChanged();
            this.renderMorphView();
        },
        vmSetScores(critId, scores) {
            this.ibBefore('morph');
            this.vmIdeas().forEach((it) => {
                if (!(it.id in scores)) return;
                const s = Object.assign({}, it.scores);
                if (scores[it.id] === null) delete s[critId]; else s[critId] = scores[it.id];
                if (Object.keys(s).length) it.scores = s; else delete it.scores;
            });
            this.vmReorder();
            this.ibChanged();
            this.renderMorphView();
        },
        // At the right of the morph rows (after the widest), its top at their top.
        vmPughX() { return this.vmWidth() + 80; },
        // ＋ combination, under the last one.
        vmComboAddY() {
            const c = this.vmorph ? this.vmorph.combos : [];
            const last = c[c.length - 1];
            return last ? this.vmComboY(last.id) + this.vmComboH(last) + 10 : this.vmCombosTop();
        },
        vmPughY() { return 0; },
        vmOnPugh(p) { if (!this._vmPugh) return false; const Y = this.vmPughY(); return p.x > this.vmPughX() - 40 && p.y > Y - 90 && p.y < Y + this.vmPughSize().h + 80; },
        vmPughSize() {
            const cm = this.vmCardMode();
            if (cm) {
                const all = this.vmCardRows(cm).length;
                const nf = this.vmCardRows(cm).filter(r => (cm.foldItems || []).includes(r.item.id)).length;
                return { w: LABEL_W + PUGH_WT + (all - nf) * PUGH_COL + nf * PUGH_FOLD + PUGH_ADD, h: PUGH_HEAD + this.vmCardCrits(cm).length * PUGH_ROW + PUGH_NEWROW };
            }
            const ideas = this.vmIdeas();
            const on = ideas.filter(it => !it.fold).length;
            return { w: LABEL_W + PUGH_WT + on * PUGH_COL + (ideas.length - on) * PUGH_FOLD + PUGH_ADD, h: PUGH_HEAD + this.vmCrits().length * PUGH_ROW + PUGH_NEWROW };
        },
        vmPughBounds() {
            const z = this.vmPughSize();
            const x = this.vmPughX();
            return { x0: x - 20, x1: x + Math.max(760, z.w) + 20, y0: this.vmPughY() - 90, y1: this.vmPughY() + z.h + 80 };
        },
        // An idea, to fit its box: the picture, or the text (its picture above it).
        // A combination as an idea: its first render, else the pictures that make it.
        vmComboThumb(c, cls) {
            const items = this.vmorph ? this.vmorph.items : [];
            const own = items.filter(x => x.combo === c.id && (x.type === 'img' || x.pic)).slice(0, 1);
            const parts = own.length ? own : c.picks.map(id => items.find(x => x.id === id)).filter(Boolean).sort((a, b) => this.vmRowIndex(a) - this.vmRowIndex(b));
            const grid = el('div', { class: 'ib-th-parts', style: `--n:${Math.ceil(Math.sqrt(parts.length || 1))}` });
            parts.forEach((x) => {
                const src = this.ibSrc((x.type === 'img' ? x.src : x.pic) || '');
                grid.append(src ? el('img', { src, alt: '', draggable: 'false' }) : el('span', { text: x.text || '' }));
            });
            return el('div', { class: `ib-th ib-th-combo${cls ? ` ${cls}` : ''}` }, parts.length ? grid : null, el('div', { class: 'ib-th-text', text: c.name }));
        },
        // An idea's image in the Pugh matrix picked for a combination (Shift + click,
        // or a click in Combinations mode). A combination: all its pictures.
        vmPickIdea(it, shift) {
            const ids = it.picks ? it.picks.filter(id => this.vmorph.items.some(x => x.id === id)) : [it.id];
            if (!ids.length) { this.showNotification('That combination has no pictures to pick.'); return; }
            if (!this._vmComboMode) { this._vmPick.clear(); this._vmEditCombo = null; this._vmComboMode = true; }
            const on = !ids.every(id => this._vmPick.has(id));
            ids.forEach((id) => { if (on) this._vmPick.add(id); else this._vmPick.delete(id); });
            // The last one unpicked: done with it.
            if (shift && !this._vmPick.size && !this._vmEditCombo) this._vmComboMode = false;
            if (this._ibMorphCv) this._ibMorphCv.sel.clear();
            this.renderMorphView();
        },
        vmThumb(it, cls) {
            if (it.picks) return this.vmComboThumb(it, cls);
            const t = el('div', { class: `ib-th${it.type === 'note' ? ' ib-th-note' : ''}${cls ? ` ${cls}` : ''}` });
            const raw = it.type === 'img' ? it.src : it.pic;
            const src = raw ? this.ibSrc(raw) : '';
            if (src) t.append(el('img', { src, alt: '', draggable: 'false' }));
            if (it.type === 'note') t.append(el('div', { class: 'ib-th-text', text: it.text || '(empty text box)' }));
            return t;
        },
        // A new criterion, after another one (or last).
        vmAddCriterion(afterId) {
            const n = prompt('New criterion');
            if (!n || !n.trim()) return;
            if (!Array.isArray(this.criteria)) this.criteria = [];
            const i = this.criteria.findIndex(c => c.id === afterId);
            const c = { id: `cr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name: n.trim() };
            this.criteria.splice(i < 0 ? this.criteria.length : i + 1, 0, c);
            // In this matrix, after the row it was asked under.
            const vm = this.vmorph;
            if (vm && Array.isArray(vm.rows)) { const at = vm.rows.indexOf(afterId); vm.rows.splice(at < 0 ? vm.rows.length : at + 1, 0, c.id); }
            this.autosave();
            this.renderMorphView();
        },
        // A new idea under a criterion, from the Pugh matrix: a node in the
        // flowchart, in the criterion's morph row, and a column here.
        vmPughAdd(e, crit) {
            const ri = this.vmRows().findIndex(r => r.id === crit.id);
            if (ri >= 0) this.ibInsertMenu(e, { x: this.vmWidth() - 100, y: this.vmRowMid(ri) }, `New idea under "${crit.name}"`);
        },
        // ----- A Kanban card's Pugh matrix -----
        // Its rows are the criteria: the global ones, then the card's own (local)
        // ones from its Criteria node in the flowchart (kanban.js). Its columns
        // are the card's checklist items, best total on the left. Scores are
        // scores (highest = best), kept on the matrix as cardScores[item][criterion].
        vmCardCrits(m) {
            const out = (this.criteria || []).map(c => ({ id: c.id, name: c.name }));
            const card = m && typeof this.kbFindNode === 'function' ? this.kbFindNode(m.card) : null;
            const g = card ? kidsOf(card).find(x => x && x._cardCritG) : null;
            (g ? g.children || [] : []).forEach((x) => {
                if (x && x._cardCritL && typeof x._cardCritL === 'string') out.push({ id: x._cardCritL, name: String(x.name || '').replace(/(\s*\(Simplify\?\))+\s*$/, ''), local: true });
            });
            return out;
        },
        vmCardScore(m, itemId, critId) {
            if (this.vmIsGate(critId, m)) return null;
            if (m.datum === itemId) return 0;
            const n = m.cardScores && m.cardScores[itemId] && m.cardScores[itemId][critId];
            return Number.isFinite(n) ? n : null;
        },
        // Several at once (a ranking): { item id: score or null }.
        vmCardSetScores(m, critId, scores) {
            this.ibBefore('morph');
            const all = Object.assign({}, m.cardScores);
            Object.entries(scores).forEach(([iid, n]) => {
                const one = Object.assign({}, all[iid]);
                if (n === null) delete one[critId]; else one[critId] = n;
                if (Object.keys(one).length) all[iid] = one; else delete all[iid];
            });
            if (Object.keys(all).length) m.cardScores = all; else delete m.cardScores;
            this.ibChanged();
            this.renderMorphView();
        },
        vmCardSetScore(m, itemId, critId, n) {
            this.ibBefore('morph');
            const all = Object.assign({}, m.cardScores);
            const one = Object.assign({}, all[itemId]);
            if (n === null) delete one[critId]; else one[critId] = n;
            if (Object.keys(one).length) all[itemId] = one; else delete all[itemId];
            if (Object.keys(all).length) m.cardScores = all; else delete m.cardScores;
            this.ibChanged();
            this.renderMorphView();
        },
        // A criterion for this card only: a local criterion node under its
        // Criteria node in the flowchart.
        vmCardAddCrit(m) {
            const n = prompt('New criterion for this card only');
            if (!n || !n.trim() || typeof this.kbCardCritGroup !== 'function') return;
            const card = this.kbFindNode(m.card);
            const g = card && this.kbCardCritGroup(card);
            if (!g) { this.showNotification('Make a global criterion first, then this card can have its own.'); return; }
            if (typeof this.pushUndo === 'function') this.pushUndo();
            let at = g.children.length;
            while (at > 0 && g.children[at - 1] && this.isPlaceholderNodeData(g.children[at - 1])) at--;
            g.children.splice(at, 0, { name: n.trim(), _cardCritL: uid('lc'), color: '#0c66e4', children: [] });
            this.renderFlowchart(this.rootData);
            this.autosave();
            this.renderMorphView();
        },
        // ＋ criterion on a card's Pugh matrix: for this card only, or global.
        vmCardAddCritMenu(e, m) {
            document.querySelectorAll('.ib-menu').forEach(x => x.remove());
            const menu = el('div', { class: 'ib-menu' });
            const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); };
            const away = (ev) => { if (!menu.contains(ev.target)) close(); };
            const item = (label, tip, fn) => menu.append(el('button', { type: 'button', text: label, title: tip, onclick: () => { close(); fn(); } }));
            item('🃏 Kanban - this card only', 'A criterion just for this card (blue, under its Criteria node)', () => this.vmCardAddCrit(m));
            item('🌐 Global - every card and the flowchart', 'A criterion on every card and in the global criteria', () => {
                const n = prompt('New global criterion');
                if (!n || !n.trim()) return;
                if (typeof this.pushUndo === 'function') this.pushUndo();
                if (!Array.isArray(this.criteria)) this.criteria = [];
                this.criteria.push({ id: uid('cr'), name: n.trim() });
                try { this.syncPughCriteria(); } catch (err) { /* synced next time */ }
                this.renderFlowchart(this.rootData);
                this.autosave();
                this.renderMorphView();
            });
            document.body.append(menu);
            menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
            menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)}px`;
            setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
        },
        pughCardBack(layer, m) {
            const X = this.vmPughX();
            const Y = this.vmPughY();
            const crits = this.vmPughRowOrder(this.vmCardCrits(m), m);
            const rows = this.vmCardRows(m);
            if (!crits.length || !rows.length) {
                layer.append(el('div', { class: 'ib-cat', style: `left:${X}px;top:${Y - 64}px`, text: 'Pugh matrix' }));
                layer.append(el('div', { class: 'ib-empty', style: `left:${X}px;top:${Y}px;width:760px`, html: !crits.length ? '<b>No criteria yet</b><br>Add criteria (the rows) - global ones, or this card\'s own under its Criteria node in the flowchart.' : '<b>Nothing to score yet</b><br>Add checklist items to the card (the columns).' }));
                if (!crits.length) return;
            }
            // Best total on the left: fully scored ones by their total, then the
            // part-scored by their average, then the unscored.
            const scored = crits.filter(c => !this.vmIsGate(c.id, m));
            const total = (it) => {
                const got = scored.map(c => ({ s: this.vmCardScore(m, it.id, c.id), w: this.vmWeight(c.id) })).filter(e => e.s !== null);
                const sum = got.reduce((a, e) => a + e.s * e.w, 0);
                const ws = got.reduce((a, e) => a + e.w, 0);
                return { sum, avg: ws ? sum / ws : null, full: got.length === scored.length };
            };
            let items = rows.map((r, i) => ({ it: r.item, i, t: total(r.item) })).sort((a, b) => {
                // Highest total on the left (as in the results row); failing a
                // check, or not scored at all, after.
                const fa = this.vmFailsGate(a.it.id, m) ? 1 : 0;
                const fb = this.vmFailsGate(b.it.id, m) ? 1 : 0;
                if (fa !== fb) return fa - fb;
                const na = a.t.avg === null ? 1 : 0;
                const nb = b.t.avg === null ? 1 : 0;
                if (na !== nb) return na - nb;
                return b.t.sum - a.t.sum || a.i - b.i;
            }).map(e => e.it);
            const foldSet = new Set(m.foldItems || []);
            const foldedItems = items.filter(it => foldSet.has(it.id));
            items = items.filter(it => !foldSet.has(it.id));
            const setFold = (ids, on) => {
                this.ibBefore('morph');
                const f = new Set(m.foldItems || []);
                ids.forEach(id => (on ? f.add(id) : f.delete(id)));
                if (f.size) m.foldItems = [...f]; else delete m.foldItems;
                ids.forEach(id => this.vmRankSel().delete(id));
                this.ibChanged();
                this.renderMorphView();
            };
            const { w: W, h: H } = this.vmPughSize();
            const box = (cls, x, y, w, h, ...kids) => el('div', { class: cls, style: `left:${x}px;top:${y}px;width:${w}px;height:${h}px` }, ...kids);
            const button = (b) => { b.addEventListener('pointerdown', e => e.stopPropagation()); return b; };
            const frame = box('ib-pugh', X, Y, W, H);
            const TW = W - PUGH_ADD;
            const IX = LABEL_W + PUGH_WT;
            frame.append(pughCrop(box('ib-frame ib-pugh-table', 0, 0, W, H), LABEL_W + PUGH_WT, W, H, PUGH_HEAD + crits.length * PUGH_ROW, LABEL_W, LABEL_W + PUGH_WT + items.length * PUGH_COL));
            frame.append(box('ib-pugh-headline', 0, PUGH_HEAD - 1, W, 2));
            const head = box('ib-pugh-head', 0, 0, W, PUGH_HEAD);
            head.append(el('div', { class: 'ib-pugh-title', style: `left:0;top:0;width:${LABEL_W}px;height:${PUGH_HEAD}px`, text: 'Pugh matrix' }));
            head.append(box('ib-pugh-wthead', LABEL_W, 0, PUGH_WT, PUGH_HEAD, el('span', { text: 'Weight' })));
            const sel = this.vmRankSel();
            items.forEach((it, k) => {
                // A click on the item selects it (🏆 Rank → "Rank selection" compares those).
                const rowOf = this.vmCardRows(m).find(x => x.item.id === it.id);
                const th = button(this.vmThumb({ type: 'note', text: it.text, pic: rowOf && rowOf.node && rowOf.node._nodePhotoUrl }, 'ib-th-idea ib-th-pick'));
                th.title = sel.has(it.id) ? 'Selected for ranking - click to leave it out' : 'Click to select for ranking (🏆 Rank → Rank selection)';
                th.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (sel.has(it.id)) sel.delete(it.id); else sel.add(it.id);
                    this.vmClearMorphPick();
                    this.renderMorphView();
                });
                const f = button(el('button', { class: 'ib-btn ib-ui', type: 'button', text: '⇥ Fold', title: 'Fold this column away (not ranked while folded)' }));
                f.addEventListener('click', (e) => { e.stopPropagation(); setFold([it.id], true); });
                const tags = el('div', { class: 'ib-pugh-coltags' }, this.vmFailsGate(it.id, m) ? el('span', { class: 'ib-tag-fail', text: '✗ fails a check' }) : null);
                head.append(box(`ib-pugh-fold col ib-pugh-hovfold${sel.has(it.id) ? ' ib-pugh-selcol' : ''}${m.datum === it.id ? ' ib-datum-on' : ''}`, IX + k * PUGH_COL, 0, PUGH_COL, PUGH_HEAD, el('div', { class: 'ib-pugh-colbtns' }, f, this.vmOptionPicBtn(it.id), this.vmDatumBtn(it.id)), th, tags));
            });
            if (foldedItems.length) {
                const all = button(el('button', { class: 'ib-btn ib-ui', type: 'button', text: `Unfold all (${foldedItems.length})`, title: 'Bring every folded column back' }));
                all.addEventListener('click', (e) => { e.stopPropagation(); setFold(foldedItems.map(x => x.id), false); });
                head.append(box('ib-pugh-fold', 0, 0, LABEL_W, PUGH_HEAD, all));
            }
            frame.append(head);
            crits.forEach((c, i) => {
                const y = PUGH_HEAD + i * PUGH_ROW;
                const best = (() => { const l = items.filter(it => it.id !== m.datum).map(it => this.vmCardScore(m, it.id, c.id)).filter(x => x !== null); const b = l.length ? Math.max(...l) : null; return m.datum && !(b > 0) ? null : b; })();
                const wt = this.vmWeight(c.id);
                const weigh = button(el('button', { class: `ib-pugh-wt ib-ui${wt !== 1 ? ' ib-on' : ''}`, type: 'button', text: `×${wt}`, title: `How much "${c.name}" counts: its scores are multiplied by this (click to change; type "pf" to make it a pass / fail check)` }));
                weigh.addEventListener('click', (e) => {
                    e.stopPropagation();
                    editInPlace(weigh, String(wt), (v) => {
                        // "pf" / "pass" / "✓": a pass / fail check instead.
                        if (/^\s*(p|pf|p\/f|pass|pass\/fail|gate|✓|✓✗)\s*$/i.test(v || '')) { this.ibBefore('morph'); this.vmSetGate(c.id, true); if (!this.vmCardMode()) this.vmReorder(); this.ibChanged(); this.renderMorphView(); return; }
                        const n = v ? Number(v.replace(/^[x×]/i, '').replace(',', '.')) : 1;
                        if (!Number.isFinite(n) || n < 0) { this.showNotification('A weight is a number, 0 or more.'); this.renderMorphView(); return; }
                        this.vmSetWeight(c.id, n);
                    });
                });
                frame.append(box('ib-row', 0, y, TW, PUGH_ROW));
                const rank = button(el('button', { class: 'ib-btn ib-rowadd ib-pugh-rank ib-ui', type: 'button', text: '🏆 Rank', title: `Compare the checklist items two at a time on "${c.name}"` }));
                rank.addEventListener('click', (e) => { e.stopPropagation(); this.vmRankMenu(e, c.id); });
                if (items.length < 2) { rank.disabled = true; rank.title = 'Needs at least two checklist items'; }
                const gate = this.vmIsGate(c.id, m);
                if (gate) rank.style.display = 'none';
                const label = box(`ib-rowlabel${c.local ? ' ib-pugh-local' : ''}${isAssump(c.name) ? ' assump' : ''}${gate ? ' ib-gate-row' : ''}`, 0, y, LABEL_W, PUGH_ROW, el('span', { text: c.name || '(no name)', title: c.name || '', class: labelSize(c.name) }), el('div', { class: 'ib-pugh-tools' }, rank, this.vmGateToggle(c.id, c.name)));
                if (c.local) label.title = 'This card\'s own criterion';
                this.vmRowSelHook(label, c.id);
                frame.append(label);
                frame.append(box('ib-pugh-wtcell', LABEL_W, y, PUGH_WT, PUGH_ROW, gate ? this.vmGateWt(c.id, c.name) : weigh));
                items.forEach((it, k) => {
                    const failCol = this.vmFailsGate(it.id, m) ? ' ib-pugh-failcol' : '';
                    if (gate) { frame.append(box(`ib-pugh-cell${sel.has(it.id) ? ' ib-pugh-selcol' : ''}${failCol}`, IX + k * PUGH_COL, y, PUGH_COL, PUGH_ROW, this.vmGateChip(it.id, c.id))); return; }
                    const s = this.vmCardScore(m, it.id, c.id);
                    if (m.datum === it.id) { frame.append(box('ib-pugh-cell ib-datum-cell', IX + k * PUGH_COL, y, PUGH_COL, PUGH_ROW, el('button', { class: 'ib-score ib-datum-0 ib-ui', type: 'button', tabindex: '-1', text: '0', title: 'The datum: the others are scored against it' }))); return; }
                    const chip = button(el('button', { class: `ib-score ib-ui${s !== null && s === best ? ' best' : ''}${s !== null && s < 0 ? ' neg' : ''}${s === null ? ' none' : ''}`, type: 'button', text: s === null ? '–' : (this.vmorph && this.vmorph.datum && s > 0 ? `+${s}` : String(s)), title: this.vmorph && this.vmorph.datum ? 'Click and type a score against the datum: +1 better, 0 the same, -1 worse (empty clears it)' : 'Click and type a score (highest = best; empty clears it)' }));
                    chip.addEventListener('click', (e) => {
                        e.stopPropagation();
                        editInPlace(chip, s === null ? '' : String(s), (v) => {
                            if (v && !Number.isFinite(+v.replace(',', '.'))) { this.showNotification('A score is a number.'); this.renderMorphView(); return; }
                            this.vmCardSetScore(m, it.id, c.id, v ? +v.replace(',', '.') : null);
                        });
                    });
                    frame.append(box(`ib-pugh-cell${sel.has(it.id) ? ' ib-pugh-selcol' : ''}${failCol}`, IX + k * PUGH_COL, y, PUGH_COL, PUGH_ROW, chip, wt !== 1 && s !== null ? el('small', { text: `×${wt} = ${Math.round(s * wt * 100) / 100}` }) : null));
                });
            });
            // Folded columns: thin strips, a click brings one back.
            foldedItems.forEach((it, k) => {
                const f = button(el('button', { class: 'ib-pugh-strip ib-ui', type: 'button', title: 'Folded (not ranked) - click to unfold' }, el('span', { text: it.text })));
                f.style.cssText = `left:${IX + items.length * PUGH_COL + k * PUGH_FOLD}px;top:${PUGH_HEAD}px;width:${PUGH_FOLD}px;height:${crits.length * PUGH_ROW}px`;
                f.addEventListener('click', (e) => { e.stopPropagation(); setFold([it.id], false); });
                frame.append(f);
            });
            // ＋ item: a thin empty column after the last one.
            const add = button(el('button', { class: 'ib-pugh-addcol ib-ui', type: 'button', text: '＋', 'aria-label': 'New checklist item', title: 'New checklist item on the card (a column here)' }));
            add.addEventListener('click', (e) => { e.stopPropagation(); this.vmAddCriterionPick(); });
            // A column of its own, the ＋ in its middle.
            add.style.cssText = `left:${TW}px;top:${PUGH_HEAD}px;width:${PUGH_ADD}px;height:${crits.length * PUGH_ROW}px`;
            frame.append(add);
            // ＋ criterion: this card's own.
            const addRow = button(el('button', { class: 'ib-addrow ib-ui', type: 'button', text: '＋ criterion', title: 'New criterion: for this card only, or global', style: `left:0;top:${PUGH_HEAD + crits.length * PUGH_ROW + 10}px;width:${LABEL_W}px` }));
            addRow.addEventListener('click', (e) => { e.stopPropagation(); this.vmCardAddCritMenu(e, m); });
            frame.append(addRow);
            // A selected column: one highlight around all of it.
            items.forEach((it, k) => {
                if (!this.vmRankSel().has(it.id)) return;
                const hl = box('ib-pugh-selframe', IX + k * PUGH_COL, 0, PUGH_COL, PUGH_HEAD + crits.length * PUGH_ROW);
                hl.style.pointerEvents = 'none';
                frame.append(hl);
            });
            this.vmPughRankHL(frame, box, items, crits, IX, layer, X + W + 60, Y);
            this.vmPughResults(frame, box, items, crits, IX, (it, cid) => this.vmCardScore(m, it.id, cid));
            layer.append(frame);
        },
        pughBack(layer) {
            const cm = this.vmCardMode();
            if (cm) { this.pughCardBack(layer, cm); return; }
            const X = this.vmPughX();
            const Y = this.vmPughY();
            const crits = this.vmPughRowOrder(this.vmCrits());
            if (!crits.length) {
                layer.append(el('div', { class: 'ib-cat', style: `left:${X}px;top:${Y - 64}px`, text: 'Pugh matrix' }));
                layer.append(el('div', { class: 'ib-empty', style: `left:${X}px;top:${Y}px;width:760px`, html: this.vmCardMode() ? '<b>Nothing to score yet</b><br>Add checklist items (the rows) and put ideas in them first.' : '<b>Nothing to score yet</b><br>Add criteria (the rows) and put ideas in them first.' }));
                return;
            }
            const ideas = this.vmActive();
            const folded = this.vmIdeas().filter(it => it.fold);
            const { w: W, h: H } = this.vmPughSize();
            const box = (cls, x, y, w, h, ...kids) => el('div', { class: cls, style: `left:${x}px;top:${y}px;width:${w}px;height:${h}px` }, ...kids);
            const button = (b) => { b.addEventListener('pointerdown', e => e.stopPropagation()); return b; };
            // The ideas float above the table (no box round them).
            const frame = box('ib-pugh', X, Y, W, H);
            const TW = W - PUGH_ADD;
            // The ideas' columns start after the criteria and their weights.
            const IX = LABEL_W + PUGH_WT;
            // One box round the ideas' row and the table, with the title in its corner.
            frame.append(pughCrop(box('ib-frame ib-pugh-table', 0, 0, W, H), LABEL_W + PUGH_WT, W, H, PUGH_HEAD + crits.length * PUGH_ROW, LABEL_W, LABEL_W + PUGH_WT + ideas.length * PUGH_COL));
            frame.append(box('ib-pugh-headline', 0, PUGH_HEAD - 1, W, 2));
            // The ideas at the top, with their fold buttons (each while the mouse is over its column).
            const foldBtns = [];
            const overCol = (n, k) => {
                n.addEventListener('mouseenter', () => foldBtns[k].classList.add('hov'));
                n.addEventListener('mouseleave', () => foldBtns[k].classList.remove('hov'));
                return n;
            };
            const head = box('ib-pugh-head', 0, 0, W, PUGH_HEAD);
            head.append(el('div', { class: 'ib-pugh-title', style: `left:0;top:0;width:${LABEL_W}px;height:${PUGH_HEAD}px`, text: 'Pugh matrix' }));
            if (folded.length) {
                const all = button(el('button', { class: 'ib-btn ib-ui', type: 'button', text: `Unfold all (${folded.length})`, title: 'Bring every folded idea back' }));
                all.addEventListener('click', (e) => { e.stopPropagation(); this.vmFold(folded, false); });
                head.append(box('ib-pugh-fold', 0, 0, LABEL_W, PUGH_HEAD, all));
            }
            head.append(box('ib-pugh-wthead', LABEL_W, 0, PUGH_WT, PUGH_HEAD, el('span', { text: 'Weight' })));
            ideas.forEach((it, k) => {
                const f = button(el('button', { class: 'ib-btn ib-ui', type: 'button', text: '⇥ Fold', title: 'Fold this idea away (not ranked while folded)' }));
                f.addEventListener('click', (e) => { e.stopPropagation(); this.vmFold([it], true); });
                foldBtns[k] = f;
                const ids = it.picks ? it.picks.filter(id => this.vmorph.items.some(x => x.id === id)) : [it.id];
                const picked = this._vmComboMode && ids.length && ids.every(id => this._vmPick.has(id));
                const th = this.vmThumb(it, `ib-th-idea${this._vmComboMode ? ' picking' : ''}${picked ? ' picked' : ''}`);
                th.title = this._vmComboMode ? 'Click to pick it for the combination' : 'Shift + click to pick it for a combination';
                const picks = e => e.button === 0 && (e.shiftKey || this._vmComboMode);
                th.addEventListener('pointerdown', (e) => { if (picks(e)) { e.stopPropagation(); e.preventDefault(); } });
                th.addEventListener('click', (e) => { if (picks(e)) { e.stopPropagation(); this.vmPickIdea(it, e.shiftKey); } });
                // A plain click (not the end of a pan): select it for 🏆 Rank →
                // "Rank selection" (or leave it out again). Double-click: its
                // picture / drawing / text.
                const sel = this.vmRankSel();
                let down = null;
                th.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
                th.addEventListener('click', (e) => {
                    if (picks(e) || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
                    e.stopPropagation();
                    clearTimeout(this._vmSelTimer);
                    // (Held back a moment, so a double-click doesn't flip it twice.)
                    this._vmSelTimer = setTimeout(() => {
                        if (sel.has(it.id)) sel.delete(it.id); else sel.add(it.id);
                        this.vmClearMorphPick();
                        this.renderMorphView();
                    }, 220);
                });
                if (!it.picks) {
                    th.addEventListener('dblclick', (e) => { e.stopPropagation(); clearTimeout(this._vmSelTimer); this.vmIdeaMenu(e, it); });
                    th.classList.add('ib-th-menu');
                }
                th.classList.add('ib-th-pick');
                th.title = `${sel.has(it.id) ? 'Selected for ranking - click to leave it out' : 'Click to select for ranking (🏆 Rank → Rank selection)'}${it.picks ? '' : ' · double-click: picture, drawing or text'} · ${this._vmComboMode ? 'click to pick it for the combination' : 'Shift + click to pick it for a combination'}`;
                const isDatum = this.vmorph.datum === it.id;
                const tags = el('div', { class: 'ib-pugh-coltags' }, this.vmFailsGate(it.id) ? el('span', { class: 'ib-tag-fail', text: '✗ fails a check' }) : null);
                const colBox = overCol(box(`ib-pugh-fold col${sel.has(it.id) ? ' ib-pugh-selcol' : ''}${isDatum ? ' ib-datum-on' : ''}`, IX + k * PUGH_COL, 0, PUGH_COL, PUGH_HEAD, el('div', { class: 'ib-pugh-colbtns' }, f, it.picks ? null : this.vmOptionPicBtn(it.id), this.vmDatumBtn(it.id)), th, tags), k);
                head.append(colBox);
            });
            frame.append(head);
            // The criterion each idea comes from (a combination: its pictures' ones).
            const home = ideas.map(it => new Set(it.picks ? it.picks.map(p => (this.vmorph.items.find(x => x.id === p) || {}).crit) : [it.crit]));
            const best = {};
            crits.forEach((c) => { const l = ideas.filter(it => it.id !== this.vmorph.datum).map(it => this.vmScore(it, c.id)).filter(x => x !== null); const b = l.length ? Math.max(...l) : null; best[c.id] = this.vmorph.datum && !(b > 0) ? null : b; });
            crits.forEach((c, i) => {
                const y = PUGH_HEAD + i * PUGH_ROW;
                const rank = button(el('button', { class: 'ib-btn ib-rowadd ib-pugh-rank ib-ui', type: 'button', text: '🏆 Rank', title: `Compare the ideas two at a time on "${c.name}"` }));
                rank.addEventListener('click', (e) => { e.stopPropagation(); this.vmRankMenu(e, c.id); });
                if (ideas.length < 2) { rank.disabled = true; rank.title = 'Needs at least two ideas'; }
                const gate = this.vmIsGate(c.id);
                if (gate) rank.style.display = 'none';
                const addCrit = button(el('button', { class: 'ib-btn ib-rowadd ib-pugh-add ib-ui', type: 'button', text: '＋', 'aria-label': 'New criterion', title: `New criterion below "${c.name}": a row here, in the morph matrix and in the flowchart` }));
                addCrit.addEventListener('click', (e) => { e.stopPropagation(); this.vmAddCriterionPick(c.id); });
                const wt = this.vmWeight(c.id);
                // Its weight: a column of its own (click to change it).
                const weigh = button(el('button', { class: `ib-pugh-wt ib-ui${wt !== 1 ? ' ib-on' : ''}`, type: 'button', text: `×${wt}`, title: `How much "${c.name}" counts: its scores are multiplied by this (click to change; type "pf" to make it a pass / fail check)` }));
                weigh.addEventListener('click', (e) => {
                    e.stopPropagation();
                    editInPlace(weigh, String(wt), (v) => {
                        // "pf" / "pass" / "✓": a pass / fail check instead.
                        if (/^\s*(p|pf|p\/f|pass|pass\/fail|gate|✓|✓✗)\s*$/i.test(v || '')) { this.ibBefore('morph'); this.vmSetGate(c.id, true); if (!this.vmCardMode()) this.vmReorder(); this.ibChanged(); this.renderMorphView(); return; }
                        const n = v ? Number(v.replace(/^[x×]/i, '').replace(',', '.')) : 1;
                        if (!Number.isFinite(n) || n < 0) { this.showNotification('A weight is a number, 0 or more.'); this.renderMorphView(); return; }
                        this.vmSetWeight(c.id, n);
                    });
                });
                frame.append(box('ib-row', 0, y, TW, PUGH_ROW));
                const label = box(`ib-rowlabel${isAssump(c.name) ? ' assump' : ''}${gate ? ' ib-gate-row' : ''}`, 0, y, LABEL_W, PUGH_ROW, el('span', { text: c.name || '(no name)', title: c.name || '', class: labelSize(c.name) }), el('div', { class: 'ib-pugh-tools' }, rank, this.vmGateToggle(c.id, c.name), addCrit));
                this.vmRowSelHook(label, c.id);
                frame.append(label);
                frame.append(box('ib-pugh-wtcell', LABEL_W, y, PUGH_WT, PUGH_ROW, gate ? this.vmGateWt(c.id, c.name) : weigh));
                ideas.forEach((it, k) => {
                    const x = IX + k * PUGH_COL;
                    const failCol = this.vmFailsGate(it.id) ? ' ib-pugh-failcol' : '';
                    if (gate) { frame.append(overCol(box(`ib-pugh-cell${this.vmRankSel().has(it.id) ? ' ib-pugh-selcol' : ''}${failCol}`, x, y, PUGH_COL, PUGH_ROW, this.vmGateChip(it.id, c.id)), k)); return; }
                    const s = this.vmScore(it, c.id);
                    if (this.vmorph.datum === it.id) { frame.append(overCol(box('ib-pugh-cell ib-datum-cell', x, y, PUGH_COL, PUGH_ROW, el('button', { class: 'ib-score ib-datum-0 ib-ui', type: 'button', tabindex: '-1', text: '0', title: 'The datum: the others are scored against it' })), k)); return; }
                    const chip = button(el('button', { class: `ib-score ib-ui${s !== null && s === best[c.id] ? ' best' : ''}${s !== null && s < 0 ? ' neg' : ''}${s === null ? ' none' : ''}`, type: 'button', text: s === null ? '–' : (this.vmorph && this.vmorph.datum && s > 0 ? `+${s}` : String(s)), title: this.vmorph && this.vmorph.datum ? 'Click and type a score against the datum: +1 better, 0 the same, -1 worse (empty clears it)' : 'Click and type a score (highest = best; empty clears it)' }));
                    chip.addEventListener('click', (e) => {
                        e.stopPropagation();
                        editInPlace(chip, s === null ? '' : String(s), (v) => {
                            if (v && !Number.isFinite(+v.replace(',', '.'))) { this.showNotification('A score is a number.'); this.renderMorphView(); return; }
                            this.vmSetScores(c.id, { [it.id]: v ? +v.replace(',', '.') : null });
                        });
                    });
                    const own = home[k].has(c.id);
                    const cell = box(`ib-pugh-cell${own ? ' own' : ''}${this.vmRankSel().has(it.id) ? ' ib-pugh-selcol' : ''}${failCol}`, x, y, PUGH_COL, PUGH_ROW, chip, wt !== 1 && s !== null ? el('small', { text: `×${wt} = ${Math.round(s * wt * 100) / 100}` }) : null);
                    if (own) cell.title = `This idea comes from "${c.name}"`;
                    frame.append(overCol(cell, k));
                });
            });
            // Folded ideas: thin strips, a click brings one back.
            folded.forEach((it, k) => {
                const f = button(el('button', { class: 'ib-pugh-strip ib-ui', type: 'button', title: 'Folded (not ranked) - click to unfold' }, it.picks ? null : this.vmThumb(it.type === 'note' && !it.pic ? { type: 'img' } : { type: 'img', src: it.src || it.pic }), el('span', { text: it.picks ? it.name : it.type === 'note' ? (it.text || 'Text box') : 'Picture' })));
                f.style.cssText = `left:${IX + ideas.length * PUGH_COL + k * PUGH_FOLD}px;top:${PUGH_HEAD}px;width:${PUGH_FOLD}px;height:${crits.length * PUGH_ROW}px`;
                f.addEventListener('click', (e) => { e.stopPropagation(); this.vmFold([it], false); });
                frame.append(f);
            });
            // A new idea: an empty square after the last one (its criterion is asked for).
            const add = button(el('button', { class: 'ib-pugh-addcol ib-ui', type: 'button', text: '＋', 'aria-label': 'New idea', title: 'New idea: choose the criterion it belongs to' }));
            add.addEventListener('click', (e) => { e.stopPropagation(); pickRow(this, this.vmCardMode() ? 'Which checklist item does the new idea belong to?' : 'Which criterion does the new idea belong to?', (id, name) => this.vmPughAdd(e, { id, name })); });
            // A thin empty column after the last idea's, the ＋ level with the ideas.
            // A column of its own, the ＋ in its middle.
            add.style.cssText = `left:${TW}px;top:${PUGH_HEAD}px;width:${PUGH_ADD}px;height:${crits.length * PUGH_ROW}px`;
            frame.append(add);
            // ＋ criterion after the last criterion: the Pugh matrix's last row (the
            // totals aren't drawn; they still put the best ideas on the left, vmIdeas).
            const addRow = button(el('button', { class: 'ib-addrow ib-ui', type: 'button', text: this.vmCardMode() ? '＋ item' : '＋ criterion', title: this.vmCardMode() ? 'New checklist item on the card: a row here and in the morph matrix' : 'New criterion: a row here, in the morph matrix and in the flowchart', style: `left:0;top:${PUGH_HEAD + crits.length * PUGH_ROW + 10}px;width:${LABEL_W}px` }));
            addRow.addEventListener('click', (e) => { e.stopPropagation(); this.vmAddCriterionPick(); });
            frame.append(addRow);
            // A selected column: one highlight around all of it.
            ideas.forEach((it, k) => {
                if (!this.vmRankSel().has(it.id)) return;
                const hl = box('ib-pugh-selframe', IX + k * PUGH_COL, 0, PUGH_COL, PUGH_HEAD + crits.length * PUGH_ROW);
                hl.style.pointerEvents = 'none';
                frame.append(hl);
            });
            this.vmPughRankHL(frame, box, ideas, crits, IX, layer, X + W + 60, Y);
            this.vmPughResults(frame, box, ideas, crits, IX, (it, cid) => this.vmScore(it, cid));
            layer.append(frame);
        },
        // Rank mode: two cards, the baseline at the left and the one being
        // compared at the right (worse / same / better). The same method as the
        // left panel's Pugh matrix: everything is compared with the baseline,
        // then the better ones and the worse ones are sorted the same way.
        // The columns ticked for ranking (ideas still there and not folded).
        vmRankSel() {
            if (!this._vmRankSel) this._vmRankSel = new Set();
            const cm = this.vmCardMode();
            const live = new Set(cm ? this.vmCardRows(cm).map(r => r.item.id) : this.vmActive().map(it => it.id));
            [...this._vmRankSel].forEach((id) => { if (!live.has(id)) this._vmRankSel.delete(id); });
            return this._vmRankSel;
        },
        // Notes on one comparison (two ideas / checklist items on a criterion),
        // kept with the matrix: cmpNotes[critId]["a|b"] (ids sorted).
        vmCmpKey(a, b) { return [a, b].sort().join('|'); },
        vmCmpNote(critId, a, b) {
            const n = this.vmorph && this.vmorph.cmpNotes && this.vmorph.cmpNotes[critId];
            return (n && n[this.vmCmpKey(a, b)]) || '';
        },
        vmSetCmpNote(critId, a, b, text) {
            const vm = this.vmorph;
            if (!vm || !a || !b) return;
            const all = vm.cmpNotes || (vm.cmpNotes = {});
            const n = all[critId] || (all[critId] = {});
            if (text.trim()) n[this.vmCmpKey(a, b)] = text; else delete n[this.vmCmpKey(a, b)];
            if (!Object.keys(n).length) delete all[critId];
            if (!Object.keys(all).length) delete vm.cmpNotes;
            clearTimeout(this._vmNoteSave);
            this._vmNoteSave = setTimeout(() => { this.autosave(); this.vmNotesSoon(); }, 400);
        },
        // An item's notes on a criterion: [{ other: id, text }].
        vmCmpNotesFor(critId, id) {
            const n = this.vmorph && this.vmorph.cmpNotes && this.vmorph.cmpNotes[critId];
            if (!n) return [];
            return Object.keys(n).filter(k => k.split('|').includes(id)).map(k => ({ other: k.split('|').find(x => x !== id) || id, text: n[k] }));
        },
        // Rename a criterion everywhere: the criteria list (every matrix's rows
        // and Pugh), its nodes in the flowchart and in every card's Criteria
        // group; a card-only one: its node in that card's group.
        vmRenameCrit(critId, name) {
            name = String(name || '').trim();
            if (!name) return false;
            if (typeof this.pushUndo === 'function') this.pushUndo();
            const g = (this.criteria || []).find(c => c.id === critId);
            if (g) g.name = name;
            const walk = (n) => {
                if (!n || typeof n !== 'object') return;
                if ((g && (n._critId === critId || n._cardCrit === critId)) || n._cardCritL === critId) n.name = name;
                (n.children || []).forEach(walk);
                if (n._children) n._children.forEach(walk);
            };
            walk(this.rootData);
            if (g && typeof this.critSpread === 'function') this.critSpread(critId);
            if (typeof this.critUpdateNotesTab === 'function') { try { this.critUpdateNotesTab(); } catch (e) { /* next time */ } }
            this.autosave();
            if (this._ibMode === 'morph') this.renderMorphView();
            else if (this.rootData) this.renderFlowchart(this.rootData);
            return true;
        },
        // 🗑 on a criterion (morph row or Pugh row): deleted everywhere, once confirmed.
        vmDeleteCritAsk(critId, name, local) {
            const msg = local
                ? `Delete "${name}" from this card?\n\nIts ideas and its Pugh scores on this card go with it.`
                : `Delete the criterion "${name}" everywhere?\n\nIt goes from the flowchart (with the ideas under it), every Kanban card's criteria, every morph matrix and every Pugh matrix (weights, scores, comparison notes).`;
            if (!confirm(msg)) return;
            if (typeof this.critDeleteEverywhere === 'function') this.critDeleteEverywhere(critId);
        },
        // A criterion's name, edited in place (Enter saves, Escape cancels).
        vmEditCritName(span, critId) {
            if (span.isContentEditable) return;
            const was = span.textContent;
            span.contentEditable = 'true';
            span.classList.add('ib-lab-edit');
            span.focus();
            const r = document.createRange(); r.selectNodeContents(span);
            const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
            let over = false;
            const done = (save) => {
                if (over) return;
                over = true;
                span.contentEditable = 'false';
                span.classList.remove('ib-lab-edit');
                const t = span.textContent.replace(/\s+/g, ' ').trim();
                if (save && t && t !== was) this.vmRenameCrit(critId, t);
                else span.textContent = was;
            };
            ['pointerdown', 'mousedown', 'click', 'dblclick'].forEach(t => span.addEventListener(t, e => { if (span.isContentEditable) e.stopPropagation(); }));
            span.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Enter') { e.preventDefault(); done(true); }
                else if (e.key === 'Escape') { e.preventDefault(); done(false); }
            });
            span.addEventListener('paste', (e) => { e.preventDefault(); document.execCommand('insertText', false, (e.clipboardData.getData('text/plain') || '').replace(/\s+/g, ' ')); });
            span.addEventListener('blur', () => done(true), { once: true });
        },
        // Picking in the Pugh matrix: what's picked in the morph matrix (its row,
        // its ideas) goes, and the other way round - one at a time.
        vmClearMorphPick() {
            let any = false;
            if (this._vmTarget) { this._vmTarget = null; any = true; }
            const cv = this._ibMorphCv;
            if (cv && cv.sel && cv.sel.size) { cv.sel.clear(); any = true; }
            if (any) { this.vmShowTarget(); if (cv && cv.render) cv.render(); this.renderMorphBar(); }
            return any;
        },
        vmClearPughPick() {
            const had = (this._vmRankSel && this._vmRankSel.size) || (this._vmRowSel && this._vmRowSel.size);
            if (this._vmRankSel) this._vmRankSel.clear();
            if (this._vmRowSel) this._vmRowSel.clear();
            return !!had;
        },
        // Pugh rows (criteria) picked with Shift + click: 🏆 Rank goes through them in turn.
        vmRowSel() {
            if (!this._vmRowSel) this._vmRowSel = new Set();
            const cm = this.vmCardMode();
            const live = new Set((cm ? this.vmCardCrits(cm) : this.vmCrits()).map(c => c.id));
            [...this._vmRowSel].forEach((id) => { if (!live.has(id)) this._vmRowSel.delete(id); });
            return this._vmRowSel;
        },
        // A Pugh row's label: Shift + click picks it (or leaves it out again).
        vmRowSelHook(label, critId) {
            const rs = this.vmRowSel();
            if (rs.has(critId)) label.classList.add('ib-pugh-rowsel');
            label.title = `${label.title ? `${label.title} · ` : ''}Click: select this criterion (🏆 Rank then goes through the selected ones in turn)`;
            label.classList.add('ib-pugh-rowpick');
            // A click (not a pan, not on a button, not while renaming) selects it or
            // leaves it out.
            let down = null;
            label.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; if (e.shiftKey) e.preventDefault(); });
            // (Kept from the canvas, which would take the pointer and the click.)
            label.addEventListener('pointerdown', e => e.stopPropagation());
            label.addEventListener('click', (e) => {
                if (e.button !== 0 || (e.target.closest && e.target.closest('button, [contenteditable="true"]'))) return;
                if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
                e.stopPropagation();
                // At once (only the label changes). A double-click's two clicks
                // cancel out, so renaming leaves the selection as it was.
                if (rs.has(critId)) rs.delete(critId); else rs.add(critId);
                label.classList.toggle('ib-pugh-rowsel', rs.has(critId));
                this.vmClearMorphPick();
            }, true);
            // 🗑 (on hover): delete it everywhere.
            const nm = (label.querySelector(':scope > span') || {}).textContent || '';
            const del = el('button', { class: 'ib-btn ib-rowadd ib-crit-del ib-ui', type: 'button', text: '🗑', title: label.classList.contains('ib-pugh-local') ? `Delete "${nm}" from this card` : `Delete "${nm}" everywhere` });
            del.addEventListener('pointerdown', e => e.stopPropagation());
            del.addEventListener('click', (e) => { e.stopPropagation(); this.vmDeleteCritAsk(critId, nm, label.classList.contains('ib-pugh-local')); });
            const tools = label.querySelector('.ib-pugh-tools');
            if (tools) tools.append(del); else label.append(del);
            // Double-click the name: rename it (everywhere).
            const span = label.querySelector(':scope > span');
            if (span) {
                label.title = `${label.title} · double-click the name to rename it everywhere`;
                span.addEventListener('dblclick', (e) => { e.stopPropagation(); e.preventDefault(); this.vmEditCritName(span, critId); });
            }
        },
        // 🏆 Rank: every idea, or only the ticked columns.
        vmRankMenu(e, critId) {
            document.querySelectorAll('.ib-menu').forEach(m => m.remove());
            const cm = this.vmCardMode();
            // (Folded columns aren't ranked.)
            const n = cm ? this.vmCardRows(cm).filter(r => !(cm.foldItems || []).includes(r.item.id)).length : this.vmActive().length;
            const sel = this.vmRankSel();
            const menu = el('div', { class: 'ib-menu' });
            const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); };
            const away = (ev) => { if (!menu.contains(ev.target)) close(); };
            const item = (label, fn, off, tip) => {
                const b = el('button', { type: 'button', text: label, title: tip || '' });
                if (off) b.disabled = true; else b.addEventListener('click', () => { close(); fn(); });
                menu.append(b);
            };
            // Selected rows: each of them in turn (this one first), in the matrix's order.
            const rs = this.vmRowSel();
            const order = (cm ? this.vmCardCrits(cm) : this.vmCrits()).map(c => c.id);
            const queue = rs.size ? [critId, ...order.filter(id => rs.has(id) && id !== critId)] : [critId];
            const on = queue.length > 1 ? ` on ${queue.length} criteria in turn` : '';
            item(`🏆 Rank visible (${n})${on}`, () => this.vmRankOpen(queue[0], undefined, queue.slice(1)), n < 2);
            item(`☑ Rank selection (${sel.size})${on}`, () => this.vmRankOpen(queue[0], new Set(sel), queue.slice(1)), sel.size < 2, sel.size < 2 ? 'Click at least two columns (the items or ideas at the top) first' : 'Only the selected columns; the others keep their scores');
            if (sel.size) item('Clear column selection', () => { sel.clear(); this.renderMorphView(); });
            if (rs.size) item(`Clear row selection (${rs.size})`, () => { rs.clear(); this.renderMorphView(); });
            document.body.append(menu);
            menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
            menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)}px`;
            setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
        },
        // only: a Set of idea ids - rank just those (the rest keep their scores).
        // queue: criteria to rank next, one after another.
        vmRankOpen(critId, only, queue) {
            queue = (queue || []).filter(id => id !== critId);
            // A card's matrix: its checklist items are what's ranked, on its
            // criteria (global and its own), scores in cardScores.
            const cm = this.vmCardMode();
            const critsNow = () => (cm ? this.vmCardCrits(cm) : this.vmCrits());
            const crit = critsNow().find(c => c.id === critId);
            const pool = () => (cm
                ? this.vmCardRows(cm).filter(r => !(cm.foldItems || []).includes(r.item.id) && (!only || only.has(r.item.id))).map(r => ({ id: r.item.id, type: 'note', text: r.item.text }))
                : this.vmActive().filter(it => !only || only.has(it.id)));
            const scoreOf = (it, cid) => (cm ? this.vmCardScore(cm, it.id, cid) : this.vmScore(it, cid));
            if (!crit || pool().length < 2) return;
            if (this._vmRank) this._vmRank.dispose();
            // The Pugh matrix stays in view: the criterion's row and the two
            // columns being compared are highlighted there, and their node
            // trees are drawn to its right (vmPughRankHL).
            let byId = new Map(pool().map(it => [it.id, it]));
            let st;
            let hist = [];
            const start = () => {
                hist = [];
                st = { s: { taskStack: [{ type: 'sort', pool: Array.from(byId.keys()) }], settledGroups: [], baselineId: null, pool: [], selections: {}, finished: false }, ans: {} };
                this.advanceRankTaskStack(st.s);
            };
            start();
            // The round's answers split its pool: better, level with the baseline, worse.
            const resolve = (x) => {
                const others = x.s.pool.filter(id => id !== x.s.baselineId);
                const better = others.filter(id => x.ans[id] === '+');
                const worse = others.filter(id => x.ans[id] === '-');
                const level = [x.s.baselineId, ...others.filter(id => x.ans[id] !== '+' && x.ans[id] !== '-')];
                x.s.taskStack.pop();
                if (worse.length) x.s.taskStack.push({ type: 'sort', pool: worse });
                x.s.taskStack.push({ type: 'emit', group: level });
                if (better.length) x.s.taskStack.push({ type: 'sort', pool: better });
                x.ans = {};
            };
            // The order so far, best first (what isn't settled counts as level).
            const groupsNow = () => {
                const x = deep(st);
                if (!x.s.finished) resolve(x);
                const out = x.s.settledGroups.slice();
                while (x.s.taskStack.length) { const t = x.s.taskStack.pop(); out.push(t.type === 'emit' ? t.group : t.pool); }
                return out.filter(g => g.length);
            };
            // A folded idea's old score was against another set: gone once this is ranked again.
            const save = () => {
                const sc = {};
                if (!only && !cm) this.vmIdeas().forEach((it) => { if (it.fold) sc[it.id] = null; });
                // The best group gets the highest score (the number of groups), the worst 1.
                const gs = groupsNow();
                gs.forEach((g, i) => g.forEach((id) => { sc[id] = gs.length - i; }));
                if (cm) this.vmCardSetScores(cm, critId, sc); else this.vmSetScores(critId, sc);
            };
            const dock = el('div', { class: 'ib-modal ib-rank ib-rank-dock', role: 'dialog', 'aria-label': `Rank on ${crit.name}` });
            const current = () => st.s.pool.find(id => id !== st.s.baselineId && !st.ans[id]);
            const settle = () => {
                if (st.s.finished || current()) return;
                resolve(st);
                this.advanceRankTaskStack(st.s);
                if (st.s.finished) {
                    save();
                    // Straight on to the next criterion (the selected rows', else the
                    // next one not scored yet, pass / fail checks left out); none left:
                    // back to the matrix.
                    const qn = queue.find(id => critsNow().some(c => c.id === id));
                    const next = qn || (critsNow().find(c => c.id !== critId && !this.vmIsGate(c.id) && pool().some(it => scoreOf(it, c.id) === null)) || {}).id;
                    setTimeout(() => {
                        if (!this._vmRank || this._vmRank.critId !== critId) return;
                        if (next) this.vmRankOpen(next, only, qn ? queue.slice(queue.indexOf(qn) + 1) : []);
                        else close();
                    }, 0);
                }
            };
            const answer = (a) => {
                const id = current();
                if (st.s.finished || !id) return;
                hist.push(deep(st));
                st.ans[id] = a;
                settle();
                draw();
            };
            const undo = () => { if (hist.length && !st.s.finished) { st = hist.pop(); draw(); } };
            // The keys answer while the cards were clicked last; else they're the flowchart's.
            let active = true;
            const where = (e) => { active = dock.contains(e.target); dock.classList.toggle('active', active); if (active && this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') setTimeout(() => { if (this.nodeBeingEdited) this.hideNodeEditPopup(true); }, 0); };
            const key = (e) => {
                if (!active || e.ctrlKey || e.metaKey || e.altKey) return;
                // Typing a comparison note.
                if (e.target && e.target.closest && e.target.closest('.ib-rank-note')) { if (e.key === 'Escape') e.target.blur(); e.stopImmediatePropagation(); return; }
                const k = e.key;
                if (k === 'Tab' || k === 'Enter' || k === ' ') { e.stopImmediatePropagation(); return; }
                e.preventDefault();
                e.stopImmediatePropagation();
                if (k === 'Escape') close();
                else if (k === 'ArrowLeft' || k === '-') answer('-');
                else if (k === 'ArrowDown' || k === 'ArrowUp' || k === 's' || k === 'S' || k === '=') answer('S');
                else if (k === 'ArrowRight' || k === '+') answer('+');
                else if (k === 'Backspace') undo();
            };
            const panelOn = () => !!this.reflectionPanel && getComputedStyle(this.reflectionPanel).display !== 'none' && this.reflectionPanel.getBoundingClientRect().width > 0;
            const hadPanel = panelOn();
            const dispose = () => {
                dock.remove();
                document.body.classList.remove('ib-ranking');
                // Picking nodes opened the side panel behind the cards: closed again.
                if (!hadPanel && panelOn() && typeof this.hideReflectionPanel === 'function') this.hideReflectionPanel();
                window.removeEventListener('keydown', key, true);
                window.removeEventListener('pointerdown', where, true);
                this._vmRank = null;
                // The highlights go.
                if (this._ibMode === 'morph') this.renderMorphView();
            };
            // Back to the matrix (it never left).
            const close = () => {
                dispose();
                if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') this.hideNodeEditPopup(true);
            };
            // After a change in the flowchart: ideas renamed, added or deleted.
            let late = [];
            let sig = '';
            const signOf = () => JSON.stringify([crit.name, late, Array.from(byId.values()).map(it => [it.id, it.text, it.name, String(it.picks), (it.src || it.pic || '').length, (it.src || it.pic || '').slice(-24)])]);
            const sync = () => {
                if (cm ? !critsNow().some(c => c.id === critId) : !this.vmCrits().includes(crit)) { close(); return; }
                if (!cm) { this.vmSyncCrit(); this.vmLayout(); }
                const now = pool();
                const live = new Set(now.map(it => it.id));
                const had = new Set([...byId.keys()].filter(id => live.has(id)));
                const gone = had.size < byId.size;
                byId = new Map(now.map(it => [it.id, it]));
                if (byId.size < 2) { close(); return; }
                const fix = (x) => {
                    const only = a => a.filter(id => live.has(id));
                    x.s.taskStack.forEach((t) => { if (t.pool) t.pool = only(t.pool); if (t.group) t.group = only(t.group); });
                    x.s.settledGroups = x.s.settledGroups.map(only).filter(g => g.length);
                    x.s.pool = only(x.s.pool);
                    Object.keys(x.ans).forEach((id) => { if (!live.has(id)) delete x.ans[id]; });
                    if (!x.s.finished && (!live.has(x.s.baselineId) || x.s.pool.length < 2)) { x.ans = {}; this.advanceRankTaskStack(x.s); }
                };
                if (gone) { fix(st); hist.forEach(fix); hist = hist.filter(x => !x.s.finished); settle(); }
                // A new idea joins while the first round is on; later it needs a new start.
                const fresh = [...byId.keys()].filter(id => !had.has(id));
                fresh.forEach((id) => {
                    if (!st.s.finished && st.s.taskStack.length === 1 && !st.s.settledGroups.length) {
                        [st, ...hist].forEach((x) => { x.s.taskStack[0].pool = [...new Set([...x.s.taskStack[0].pool, id])]; x.s.pool = x.s.taskStack[0].pool.slice(); });
                    } else late.push(id);
                });
                late = late.filter(id => live.has(id));
                if (signOf() !== sig) draw();
            };
            const B = (label, title, fn, cls) => el('button', { class: `ib-btn ${cls || ''}`, type: 'button', text: label, title, onclick: fn });
            const draw = () => {
                sig = signOf();
                dock.textContent = '';
                const done = st.s.finished;
                dock.append(el('div', { class: 'ib-modal-head' }, el('b', { text: `Rank on "${crit.name}"${queue.length ? ` · ${queue.length} more after this` : ''}` }), B('✕', done ? 'Back to the matrix' : 'Back to the matrix without saving (Esc)', close)));
                const cur = current();
                if (!done) {
                    const side = (title, id, cls) => el('div', { class: `ib-rank-card ${cls}` }, el('div', { class: 'ib-rank-cap', text: title }), this.vmThumb(byId.get(id)));
                    dock.append(el('div', { class: 'ib-rank-cards' }, side('Baseline', st.s.baselineId, 'base'), side('Compared with it', cur, 'cmp')));
                    // "<compared> is  [worse | same | better]  than <baseline>" (on the criterion).
                    const nm = (id) => { const it = byId.get(id); const t = String((it && (it.picks ? it.name : it.text)) || 'Picture').replace(/\s+/g, ' ').trim(); return t.length > 70 ? `${t.slice(0, 68)}…` : t; };
                    dock.append(el('div', { class: 'ib-rank-q' }, el('b', { class: 'ib-rank-cmpname', text: nm(cur) }), el('span', { text: ' is' })));
                    dock.append(el('div', { class: 'ib-rank-btns' }, B('− Worse', 'Left arrow', () => answer('-'), 'ib-rank-worse'), B('S Same', 'Down arrow', () => answer('S')), B('+ Better', 'Right arrow', () => answer('+'), 'ib-rank-better')));
                    dock.append(el('div', { class: 'ib-rank-q ib-rank-than' }, el('span', { text: 'than ' }), el('b', { class: 'ib-rank-basename', text: nm(st.s.baselineId) }), el('span', { class: 'ib-rank-wrt', text: ' for ' }), el('b', { class: `ib-rank-wrtname${crit.local ? ' local' : ''}`, text: crit.name })));
                    // Notes on this comparison (kept with the matrix; 💬 on the Pugh cells).
                    const ta = el('textarea', { class: 'ib-rank-note', rows: '2', placeholder: 'Notes on this comparison (why one is better or worse)…' });
                    ta.value = this.vmCmpNote(critId, st.s.baselineId, cur);
                    ta.addEventListener('input', () => this.vmSetCmpNote(critId, st.s.baselineId, cur, ta.value));
                    ['pointerdown', 'wheel'].forEach(t => ta.addEventListener(t, e => e.stopPropagation()));
                    dock.append(ta);
                }
                if (late.length) {
                    dock.append(el('div', { class: 'ib-rank-late' }, el('span', { text: `${late.length} new idea${late.length === 1 ? ' is' : 's are'} not in this ranking.` }), B('Start again with all', 'Rank every idea from the start', () => { late = []; start(); draw(); })));
                }
                const strip = el('div', { class: 'ib-rank-strip' });
                // Each with the score it gets: the best (left) the highest.
                const gs = groupsNow();
                gs.forEach((g, i) => g.forEach((id) => {
                    strip.append(el('div', { class: `ib-rank-mini${!done && id === st.s.baselineId ? ' base' : ''}${!done && id === cur ? ' cmp' : ''}` }, el('b', { text: String(gs.length - i) }), this.vmThumb(byId.get(id))));
                }));
                dock.append(el('div', { class: 'ib-rank-cap', text: done ? 'Final order, best on the left (saved)' : 'Order so far, best on the left' }), strip);
                const foot = el('div', { class: 'ib-modal-foot' }, B('🎯 Centre', 'Bring the row, the two columns and their node trees into view', () => this.vmRankPughFocus()), el('span', { class: 'ib-grow' }));
                if (done) {
                    const qn = queue.map(id => critsNow().find(c => c.id === id)).find(Boolean);
                    const next = qn || critsNow().find(c => c.id !== critId && pool().some(it => scoreOf(it, c.id) === null));
                    if (next) foot.append(B(`Next: ${next.name}`, only ? 'Rank the same selection on the next criterion' : 'Rank on the next criterion', () => this.vmRankOpen(next.id, only, qn ? queue.slice(queue.indexOf(next.id) + 1) : []), 'ib-primary'));
                    foot.append(B('Done', 'Back to the matrix', close, next ? '' : 'ib-primary'));
                } else {
                    const u = B('↶ Back', 'Back one answer (Backspace)', undo);
                    u.disabled = !hist.length;
                    const s = B('Save so far', 'Stop here: what isn\'t compared yet counts as level', () => { save(); close(); });
                    s.disabled = !hist.length;
                    foot.append(u, s);
                }
                dock.append(foot);
                if (this._vmRank) isolate();
            };
            // The flowchart shows only the two being compared; each new pair is brought in view.
            let shown = '';
            let known = new Set();
            // (The flowchart isn't narrowed: the Pugh matrix shows the pair.)
            const pair = () => null;
            const isolate = () => {
                const now = st.s.finished ? 'done' : `${st.s.baselineId} ${current()}`;
                if (now === shown || !this._vmRank) return;
                shown = now;
                // Redrawn in place: the view only moves if what's compared is out of sight.
                if (this._ibMode === 'morph') { this.renderMorphView(); this.vmRankPughFocus(false, true); }
            };
            draw();
            dock.classList.add('active');
            window.addEventListener('keydown', key, true);
            window.addEventListener('pointerdown', where, true);
            document.body.append(dock);
            document.body.classList.add('ib-ranking');
            this._vmRank = { sync, close, dispose, dock, critId, pair, known: () => known, answer: a => answer(a), hl: () => (st.s.finished ? { crit: critId } : { crit: critId, base: st.s.baselineId, cmp: current() }) };
            isolate();
        },
        // The results: each column's weighted total under the table (pass /
        // fail checks left out), the best highlighted, "n/m" while part-scored,
        // ✗ when it fails a check.
        vmPughResults(frame, box, cols, crits, IX, scoreOf) {
            if (!cols.length) return;
            const scored = crits.filter(c => !this.vmIsGate(c.id));
            const y = PUGH_HEAD + crits.length * PUGH_ROW + 10;
            const res = cols.map((it) => {
                const got = scored.map(c => ({ s: scoreOf(it, c.id), w: this.vmWeight(c.id) })).filter(e => e.s !== null);
                return { n: got.length, sum: Math.round(got.reduce((a, e) => a + e.s * e.w, 0) * 100) / 100, fails: this.vmFailsGate(it.id) };
            });
            const ok = res.filter(r => r.n && !r.fails).map(r => r.sum);
            const best = ok.length > 1 ? Math.max(...ok) : null;
            frame.append(box('ib-pugh-reslabel', LABEL_W, y, PUGH_WT, 56, el('span', { text: 'Total' })));
            res.forEach((r, k) => {
                const datum = this.vmorph && this.vmorph.datum === cols[k].id;
                const txt = r.n || datum ? (r.sum > 0 && this.vmorph && this.vmorph.datum ? `+${r.sum}` : String(r.sum)) : '–';
                frame.append(box(`ib-pugh-res${r.fails ? ' fails' : ''}`, IX + k * PUGH_COL, y, PUGH_COL, 56,
                    el('span', { class: `ib-res-num${!r.fails && r.n && r.sum === best ? ' best' : ''}${r.sum < 0 ? ' neg' : ''}`, text: txt, title: r.n < scored.length && !datum ? `Only ${r.n} of ${scored.length} criteria scored` : 'Weighted total (higher is better)' }),
                    r.fails ? el('small', { text: '✗ fails a check' }) : r.n < scored.length && !datum ? el('small', { text: `${r.n}/${scored.length} scored` }) : null));
            });
        },
        // What's being compared, for the Pugh matrix's highlights: { crit, base, cmp }.
        vmRankHL() { return this._vmRank && this._vmRank.hl ? this._vmRank.hl() : null; },
        // An option's node(s) in the flowchart: a checklist item's node, an
        // idea's node, a combination's pictures' nodes.
        vmOptionNodes(id) {
            const cm = this.vmCardMode();
            if (cm) { const r = this.vmCardRows(cm).find(x => x.item.id === id); return r && r.node ? [r.node] : []; }
            const idx = this.vmCritIndex();
            const it = (this.vmorph.items || []).find(x => x.id === id) || (this.vmorph.combos || []).find(x => x.id === id);
            if (!it) return [];
            const keys = it.picks ? it.picks.map(p => (this.vmorph.items.find(x => x.id === p) || {}).cnode) : [it.cnode];
            return keys.map(k => k && idx.get(k)).filter(Boolean).map(e => e.node);
        },
        // A node and what's under it, as an indented list.
        vmTreeEl(nodes) {
            const plain = n => String(n || '').replace(/<[^>]*>/g, '').replace(/\s*\(Simplify\?\)\s*$/, '').trim();
            const list = (arr, depth) => {
                const ul = el('ul', { class: 'ib-tree-ul' });
                arr.forEach((n) => {
                    if (!n || typeof n !== 'object' || this.isPlaceholderNodeData(n) || n._cardCritG) return;
                    const nm = plain(n.name);
                    if (!nm && !n._nodePhotoUrl) return;
                    const li = el('li', { class: `ib-tree-li${/^Assumption:/i.test(nm) ? ' assump' : ''}` }, el('span', { text: nm || '(picture)' }), n._nodePhotoUrl ? el('img', { class: 'ib-tree-pic', src: n._nodePhotoUrl, alt: '' }) : null);
                    const kids = kidsOf(n);
                    if (kids.length && depth < 12) li.append(list(kids, depth + 1));
                    ul.append(li);
                });
                return ul;
            };
            // One node: what's under it (its name is the heading); a combination: each part.
            const top = nodes.length === 1 ? kidsOf(nodes[0]) : nodes;
            return nodes.length ? (top.length ? list(top, 0) : el('div', { class: 'ib-tree-none', text: 'Nothing under it yet' })) : el('div', { class: 'ib-tree-none', text: 'No nodes in the flowchart' });
        },
        // While ranking: the criterion's row, the baseline's column and the one
        // compared with it outlined on the Pugh matrix, and the two node trees
        // to its right (x, y: where they start, in the canvas).
        vmPughRankHL(frame, box, cols, crits, IX, layer, x, y) {
            const hl = this.vmRankHL();
            if (!hl) return;
            const H = PUGH_HEAD + crits.length * PUGH_ROW;
            const i = crits.findIndex(c => c.id === hl.crit);
            if (i >= 0) {
                const r = box('ib-rank-rowhl', 0, PUGH_HEAD + i * PUGH_ROW, IX + cols.length * PUGH_COL, PUGH_ROW);
                r.style.pointerEvents = 'none';
                frame.append(r);
            }
            const sides = [['base', 'Baseline'], ['cmp', 'Compared']];
            sides.forEach(([k, label]) => {
                const at = cols.findIndex(it => it.id === hl[k]);
                if (at < 0) return;
                const f = box(`ib-rank-colhl ${k}`, IX + at * PUGH_COL, 0, PUGH_COL, H, el('span', { class: 'ib-rank-coltag', text: label }));
                f.style.pointerEvents = 'none';
                frame.append(f);
            });
            if (!hl.base || !hl.cmp || !layer) return;
            const name = (id) => { const c = cols.find(it => it.id === id); return c ? (c.text || c.name || 'Option') : 'Option'; };
            // Read as a sentence: <compared> is [worse | same | better] than <baseline>.
            const wrap = el('div', { class: 'ib-rank-trees', style: `left:${x}px;top:${y}px` });
            const picOf = (id) => {
                const ns = this.vmOptionNodes(id);
                const src = ns.length === 1 && ns[0]._nodePhotoUrl ? ns[0]._nodePhotoUrl : '';
                return src ? el('img', { class: 'ib-rank-optpic', src: this.ibSrc(src), alt: '', draggable: 'false' }) : null;
            };
            // Cards (each option's node tree) or thumbnails (its picture and name,
            // as at the top of the Pugh matrix): the user's pick, kept.
            const thumbs = localStorage.getItem('flowchart-rank-view') === 'thumbs';
            const thumbOf = (id) => {
                const cm = this.vmCardMode();
                if (cm) {
                    const ns = this.vmOptionNodes(id);
                    return this.vmThumb({ type: 'note', text: name(id), pic: ns.length === 1 ? ns[0]._nodePhotoUrl : '' }, 'ib-rank-thumb');
                }
                const it = (this.vmorph.items || []).find(x => x.id === id) || (this.vmorph.combos || []).find(x => x.id === id);
                return it ? this.vmThumb(it, 'ib-rank-thumb') : el('div', { text: name(id) });
            };
            const tree = ([k, label]) => thumbs
                ? el('div', { class: `ib-rank-tree ib-rank-thumbcard ${k}` }, el('div', { class: 'ib-rank-treehead' }, el('span', { class: 'ib-rank-coltag', text: label })), thumbOf(hl[k]))
                : el('div', { class: `ib-rank-tree ${k}` }, el('div', { class: 'ib-rank-treehead' }, el('span', { class: 'ib-rank-coltag', text: label }), el('b', { text: name(hl[k]) })), picOf(hl[k]), this.vmTreeEl(this.vmOptionNodes(hl[k])));
            const viewBtn = (v, text) => {
                const b = el('button', { class: `ib-btn ib-ui${(v === 'thumbs') === thumbs ? ' ib-on' : ''}`, type: 'button', text, title: v === 'thumbs' ? 'Compare their pictures' : 'Compare their node trees' });
                b.addEventListener('click', (e) => { e.stopPropagation(); localStorage.setItem('flowchart-rank-view', v); this.renderMorphView(); });
                return b;
            };
            const viewTgl = el('div', { class: 'ib-rank-viewtgl' }, viewBtn('cards', '☰ Cards'), viewBtn('thumbs', '▦ Thumbnails'));
            const btn = (text, a, cls, title) => { const b = el('button', { class: `ib-btn ib-ui ${cls}`, type: 'button', text, title }); b.addEventListener('click', (e) => { e.stopPropagation(); if (this._vmRank && this._vmRank.answer) this._vmRank.answer(a); }); return b; };
            const cr = crits.find(c => c.id === hl.crit) || {};
            // <compared>  is [worse | same | better] than  <baseline>  for <criterion>
            const line = el('div', { class: 'ib-rank-treemid' },
                el('div', { class: 'ib-rank-treeline' },
                    el('span', { class: 'ib-rank-is', text: 'is' }),
                    btn('− Worse', '-', 'ib-rank-worse', 'Worse (left arrow)'), btn('S Same', 'S', '', 'Same (down arrow)'), btn('+ Better', '+', 'ib-rank-better', 'Better (right arrow)'),
                    el('span', { class: 'ib-rank-is', text: 'than' })));
            const wrt = el('div', { class: 'ib-rank-treemid ib-rank-wrtline' }, el('div', { class: 'ib-rank-treeline' }, el('span', { class: 'ib-rank-is', text: 'for' }), el('b', { class: `ib-rank-wrtname${cr.local ? ' local' : ''}`, text: cr.name || '' })));
            wrap.append(el('div', { class: 'ib-rank-treerow' }, viewTgl, tree(sides[1]), line, tree(sides[0]), wrt));
            wrap.querySelectorAll('button').forEach(b => b.addEventListener('pointerdown', e => e.stopPropagation()));
            layer.append(wrap);
        },
        // The highlighted row, columns and trees brought into view, beside the cards.
        vmRankPughFocus(again, onlyIfHidden) {
            const cv = this._ibMorphCv;
            if (!cv || this._ibMode !== 'morph') return;
            requestAnimationFrame(() => {
                if (onlyIfHidden) {
                    // Left alone while the row and the two columns are in sight (not behind the cards).
                    const host = cv.host.getBoundingClientRect();
                    const dock = this._vmRank && this._vmRank.dock.getBoundingClientRect();
                    const free = { l: host.left, t: host.top, r: host.right, b: host.bottom };
                    if (dock && dock.width) { if (dock.width < window.innerWidth * 0.7) free.r = Math.min(free.r, dock.left); else free.b = Math.min(free.b, dock.top); }
                    const seen = (e) => { const r = e.getBoundingClientRect(); return r.right > free.l + 10 && r.left < free.r - 10 && r.bottom > free.t + 10 && r.top < free.b - 10; };
                    // Any of it in sight (the row, the two columns or their trees): left alone.
                    const parts = [...document.querySelectorAll('.ib-pugh .ib-rank-rowhl, .ib-pugh .ib-rank-colhl, .ib-rank-tree, .ib-rank-treeline')];
                    if (!parts.length || parts.some(seen)) return;
                    again = true; // (moved, never zoomed)
                }
                const els = [...document.querySelectorAll('.ib-pugh .ib-rank-rowhl, .ib-pugh .ib-rank-colhl, .ib-rank-trees')];
                if (!els.length) return;
                const rs = els.map(e => e.getBoundingClientRect());
                const b = { x0: Math.min(...rs.map(r => r.left)), y0: Math.min(...rs.map(r => r.top)), x1: Math.max(...rs.map(r => r.right)), y1: Math.max(...rs.map(r => r.bottom)) };
                const host = cv.host.getBoundingClientRect();
                const dock = this._vmRank && this._vmRank.dock.getBoundingClientRect();
                let x1 = host.right - 24;
                let y1 = host.bottom - 24;
                if (dock && dock.width) { if (dock.width < window.innerWidth * 0.7) x1 = Math.min(x1, dock.left - 24); else y1 = Math.min(y1, dock.top - 24); }
                const x0 = host.left + 24;
                const y0 = host.top + 24;
                // Smaller if it doesn't fit, then centred (its top in view).
                const f = Math.min(1, (x1 - x0) / (b.x1 - b.x0), (y1 - y0) / (b.y1 - b.y0));
                if (f < 0.98 && !again) { cv.zoomBy(Math.max(f, 0.3)); this.vmRankPughFocus(true); return; }
                cv.v.x += (x0 + x1) / 2 - (b.x0 + b.x1) / 2;
                cv.v.y += Math.max(y0 - b.y0, (y0 + y1) / 2 - (b.y0 + b.y1) / 2);
                cv.zoomBy(1);
            });
        },
        // The nodes the flowchart draws while two are compared: those two with what's
        // under them, ideas added meanwhile, and the way down to them.
        isolatedNodes() {
            const pair = this._vmRank && this._vmRank.pair();
            if (!pair || this._critView || !this.rootData) return null;
            const idx = this.vmCritIndex();
            const known = this._vmRank.known();
            const want = [...new Set([...pair, ...[...idx.keys()].filter(id => !known.has(id))])];
            const recs = this.critGState().recs;
            const path = new Set();
            const whole = new Set();
            const find = (n, hit, trail, crit) => {
                if (!n || typeof n !== 'object') return null;
                if (hit(n, crit)) return [...trail, n];
                // The criteria's own group (the last one) before the rest.
                const kids = (n.children || []).slice().reverse();
                for (const c of kids) { const got = find(c, hit, [...trail, n], n._critId || crit); if (got) return got; }
                return null;
            };
            for (const id of want) {
                const e = idx.get(id);
                const opt = id.startsWith('opt-');
                const way = e && find(this.rootData, (n, crit) => (opt ? crit === e.crit && recs.has(n) && recs.get(n).host === e.node : n === e.node), [], '');
                if (!way) continue;
                whole.add(way.pop());
                way.forEach(n => path.add(n));
            }
            if (!whole.size) return null;
            whole.forEach(n => path.delete(n));
            return { path, whole };
        },
        // What's compared (or, done, the criterion and what's under it), fitted in
        // the room the cards leave.
        vmRankFocus(critId) {
            const all = () => d3.select('#flowchart').selectAll('g.node').data();
            // A card's matrix: its checklist item's node.
            const cm = this.vmCardMode();
            const row = cm && this.vmCardRows(cm).find(r => r.item.id === critId);
            const mine = n => (row ? n === row.node : n._critId === critId);
            const find = () => all().find(d => d && d.data && (row ? d.data === row.node : d.data._critId === critId && d.data._critG));
            const only = this.isolatedNodes();
            const critOf = x => x.ancestors().filter(n => n.data._critId && n.data._critG).pop();
            let d = only && !row ? all().filter(x => critOf(x) === x)[0] : find();
            if (!d && only && row) d = all().find(x => x && x.data && only.whole.has(x.data));
            if (!d && !only) {
                const path = [];
                const walk = (n, trail) => { if (!n || typeof n !== 'object') return false; if (mine(n)) { path.push(...trail); return true; } return (n.children || []).some(c => walk(c, [...trail, n])); };
                walk(this.rootData, []);
                path.forEach((n) => { n._collapsed = false; });
                this.renderFlowchart(this.rootData);
                d = find();
            }
            const svg = d3.select('#flowchart svg');
            if (!d || !this._zoomBehavior || svg.empty()) return;
            const under = new Set(only ? all().filter(x => (row ? only.whole.has(x.data) || x.ancestors().some(a => only.whole.has(a.data)) : critOf(x))) : d.descendants());
            let b = null;
            let top = null;
            d3.select('#flowchart').selectAll('g.node').each(function (x) {
                if (!under.has(x)) return;
                const r = this.getBoundingClientRect();
                if (!r.width) return;
                if (x === d) top = r;
                b = b ? { x0: Math.min(b.x0, r.left), y0: Math.min(b.y0, r.top), x1: Math.max(b.x1, r.right), y1: Math.max(b.y1, r.bottom) } : { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom };
            });
            if (!b || !top) return;
            const o = svg.node().getBoundingClientRect();
            const free = { x0: Math.max(o.left, this.flowchartPanel.getBoundingClientRect().left) + 24, y0: o.top + 24, x1: Math.min(o.right, window.innerWidth) - 70, y1: Math.min(o.bottom, window.innerHeight) - 24 };
            const panel = this.reflectionPanel && this.reflectionPanel.offsetParent !== null ? this.reflectionPanel.getBoundingClientRect() : null;
            if (panel && panel.width && panel.left <= free.x0 && panel.right < free.x1 - 200) free.x0 = Math.max(free.x0, panel.right + 24);
            const dock = this._vmRank && this._vmRank.dock.getBoundingClientRect();
            if (dock) { if (dock.width < window.innerWidth * 0.7) free.x1 = Math.min(free.x1, dock.left - 24); else free.y1 = Math.min(free.y1, dock.top - 24); }
            const t = this.transform;
            const f = Math.min((free.x1 - free.x0) / (b.x1 - b.x0), (free.y1 - free.y0) / (b.y1 - b.y0));
            const k = clamp(t.k * f, 0.35, 1);
            const world = (x, y) => ({ x: (x - o.left - t.x) / t.k, y: (y - o.top - t.y) / t.k });
            const a0 = world(b.x0, b.y0);
            const a1 = world(b.x1, b.y1);
            const at = world((top.left + top.right) / 2, top.top);
            const W = free.x1 - free.x0;
            const H = free.y1 - free.y0;
            // Centred if it fits, else the criterion itself in view.
            const cx = (a1.x - a0.x) * k <= W ? (a0.x + a1.x) / 2 : at.x;
            const tx = free.x0 - o.left + W / 2 - cx * k;
            const ty = (a1.y - a0.y) * k <= H ? free.y0 - o.top + (H - (a1.y - a0.y) * k) / 2 - a0.y * k : free.y0 - o.top - at.y * k;
            svg.transition().duration(350).call(this._zoomBehavior.transform, d3.zoomIdentity.translate(tx, ty).scale(k));
        },
        // The tabs of the morph matrices, along the top of the matrix as its title
        // (the open one underlined; click opens one, double-click renames it, ✕
        // deletes, ＋ makes a new one). Never smaller on screen than a toolbar's
        // text: they grow as the view zooms out (ideaboard.css .ib-cvtabs).
        vmCanvasTabs() {
            this.vmCardNames();
            const vm = this.vmorph;
            const mats = this.vmMatrices();
            const row = el('div', { class: 'ib-cvtabs ib-ui', role: 'tablist' });
            ['pointerdown', 'dblclick'].forEach(t => row.addEventListener(t, e => e.stopPropagation()));
            const shown = mats.filter(m => !m.hidden || (vm && m.id === vm.id));
            (shown.length ? shown : [{ id: '', name: (vm && vm.name) || 'Morph matrix' }]).forEach((m) => {
                const on = vm ? m.id === vm.id : true;
                const st = m.card ? this.vmCardState(m) : '';
                const name = `${m.card ? '🃏 ' : ''}${m.name || 'Morph matrix'}${st === 'gone' ? ' (card deleted)' : st === 'archived' ? ' (archived)' : ''}`;
                const tab = el('button', { class: `ib-cvtab${on ? ' on' : ''}${st && st !== 'live' ? ' gone' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(on),
                    title: on ? `"${m.name}" - double-click to rename${st === 'live' ? ' the card' : ''}` : `Open "${m.name}"${m.card ? ' (a Kanban card\'s matrix)' : ''}` }, el('span', { text: name }));
                tab.addEventListener('click', (e) => { e.stopPropagation(); if (!on && m.id) this.vmMatrixOpen(m.id); });
                tab.addEventListener('dblclick', (e) => { e.stopPropagation(); if (!m.id) return; if (!on) this.vmMatrixOpen(m.id); this.vmMatrixRename(); });
                if (m.id && (mats.length > 1 || m.card)) {
                    // A card: its tab goes (its scores and combinations are kept; ＋ brings it back).
                    const x = el('span', { class: 'ib-cvtab-x', role: 'button', text: '✕', title: m.card ? `Remove "${m.name}" from the tabs (its scores and combinations are kept - ＋ brings it back)` : `Delete "${m.name}" (its criteria and ideas stay in the flowchart)` });
                    x.addEventListener('click', (e) => { e.stopPropagation(); if (m.card) { this.vmMatrixHide(m.id); return; } if (!on) this.vmMatrixOpen(m.id); this.vmMatrixDelete(); });
                    tab.append(x);
                }
                row.append(tab);
            });
            row.append(el('button', { class: 'ib-cvtab add', type: 'button', text: '＋', title: 'Add a Kanban card\'s matrix, or a new morph matrix', onclick: (e) => { e.stopPropagation(); this.vmMatrixAddMenu(e); } }));
            return row;
        },
        morphBack(layer) {
            if (this._vmPugh) this.pughBack(layer);
            const rows = this.vmRows();
            const W = this.vmWidth();
            const vm = this.vmorph;
            const cm = this.vmCardMode();
            const own = vm && !cm && Array.isArray(vm.rows);
            const WORD = cm ? 'item' : 'criterion';
            // Its heading, above the rows (which matrix it is: the tabs in the bar).
            layer.append(el('div', { class: 'ib-cat', style: 'left:0;top:-64px', text: 'Morph matrix' }));
            const gone = cm && this.vmCardState(cm);
            if (gone && gone !== 'live') {
                const del = el('button', { class: 'ib-btn ib-ui', type: 'button', text: '🗑 Delete this matrix', title: 'Delete this morph matrix (its combinations and scores)' });
                del.addEventListener('pointerdown', e => e.stopPropagation());
                del.addEventListener('click', (e) => { e.stopPropagation(); this.vmMatrixDelete(); });
                layer.append(el('div', { class: 'ib-empty', style: `left:0;top:0;width:${W}px`, html: gone === 'archived' ? '<b>This card is archived</b><br>Restore it on the Kanban board (🗄) to use its matrix, or delete the matrix.<br>' : '<b>This card was deleted</b><br>Its morph matrix has nothing to show. Delete it?<br>' }, del));
            } else if (!rows.length) {
                layer.append(el('div', { class: 'ib-empty', style: `left:0;top:0;width:${W}px`, html: cm ? '<b>This card has no checklist items yet</b><br>Its checklist items are the rows (＋ item adds one), the bullets in their notes the ideas.' : own ? '<b>No criteria in this matrix yet</b><br>＋ Criterion adds one: a new one, or one of the flowchart\'s criteria.' : '<b>No criteria yet</b><br>The rows are the flowchart\'s criteria (🎯 on a node, or ＋ Criterion here).' }));
            }
            const picOfRow = new Map(cm ? this.vmCardRows(cm).filter(x => x.node && x.node._nodePhotoUrl).map(x => [x.item.id, x.node._nodePhotoUrl]) : []);
            rows.forEach((r, i) => {
                const y = this.vmRowTop(i);
                const folded = this.vmRowFolded(i);
                const RH = folded ? ROW_FOLD : ROW_H;
                const on = !this._vmCombo && this._vmTarget === r.id;
                const band = el('div', { class: `ib-row${i % 2 ? ' alt' : ''}${r.loose ? ' loose' : ''}${on ? ' on' : ''}`, style: `left:0;top:${y}px;width:${W}px;height:${RH}px` });
                band.dataset.row = r.id;
                if (folded) band.classList.add('folded');
                // The matrix's outer corners are rounded.
                if (i === 0) band.classList.add('first');
                if (i === rows.length - 1) band.classList.add('last');
                layer.append(band);
                const IND = r.sub ? 36 : 0; // a sub-row starts further in, under its criterion
                const nIdeas = folded ? (vm ? vm.items.filter(it => !it.combo && this.vmRowIndex(it) === i).length : 0) : 0;
                // A card's option: its picture (on its flowchart node) above its name.
                const rowPic = cm && !folded && !r.loose ? (picOfRow.get(r.id) || '') : '';
                const lab = el('div', { class: `ib-rowlabel${r.loose ? ' loose' : ''}${folded ? ' folded' : ''}${isAssump(r.name) ? ' assump' : ''}${rowPic ? ' ib-haspic' : ''}`, style: `left:${IND}px;top:${y}px;width:${LABEL_W - IND}px;height:${RH}px` }, rowPic ? el('img', { class: 'ib-rowpic', src: this.ibSrc(rowPic), alt: '', draggable: 'false' }) : null, el('span', { text: r.name || '(no name)', title: r.name || '', class: labelSize(r.name) }), folded ? el('small', { class: 'ib-foldcount', text: `${nIdeas} idea${nIdeas === 1 ? '' : 's'} folded` }) : null);
                if (i === 0 && !IND) lab.classList.add('first');
                if (i === rows.length - 1 && !IND) lab.classList.add('last');
                if (!cm && !r.loose && !r.sub) lab.dataset.crit = r.id;
                // Fold / unfold the row (a thin strip, its ideas hidden).
                const foldB = el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: folded ? '▾ Unfold' : '▴ Fold', title: folded ? `Show "${r.name}" again` : `Fold "${r.name}" to a thin strip (its ideas hidden)` });
                foldB.addEventListener('click', (e) => { e.stopPropagation(); this.vmToggleRowFold(r.id); });
                // Shown while the mouse is over the row (always on touch screens).
                const tools = el('div', { class: 'ib-rowtools ib-ui' });
                const add = el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: '＋ picture', title: `Add pictures to "${r.name}"` });
                add.addEventListener('click', async (e) => { e.stopPropagation(); this._vmTarget = r.id; this._vmCombo = null; const f = await pickFiles(true); this.ibAddFiles(f); });
                const go = el('button', { class: 'ib-btn ib-rowadd', type: 'button', html: window.FLOW_ICON_SVG, title: `Show "${r.name}" in the flowchart` });
                go.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (!cm) { this.ibShowCriterion(r.crit || r.id); return; }
                    // The morph view is closed first, so it's the flowchart that shows.
                    if (this._ibMode) this.toggleIdeaView(this._ibMode, false, true);
                    this.showKanbanCardInFlowchart(cm.card);
                });
                tools.addEventListener('pointerdown', e => e.stopPropagation());
                const crit = el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: `＋ ${WORD}`, title: cm ? `New checklist item below "${r.name}"` : `New criterion below "${r.name}"` });
                crit.addEventListener('click', (e) => { e.stopPropagation(); this.vmAddCriterionPick(r.crit || r.id); });
                const brd = el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: '🖼 Board', title: `Show "${r.name}" on the idea board` });
                brd.addEventListener('click', (e) => { e.stopPropagation(); this.ibShowBoard(r.crit || r.id); });
                // Out of this matrix (when it has criteria of its own); it stays in the flowchart.
                const out = own && !r.loose && !r.sub ? el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: '✕', title: `Take "${r.name}" out of this matrix (it stays in the flowchart)` }) : null;
                if (out) out.addEventListener('click', (e) => { e.stopPropagation(); this.vmRowRemove(r.id); });
                if (r.sub) {
                    // A sub-row: indented under its criterion.
                    band.classList.add('sub');
                    lab.classList.add('sub');
                }
                // A criterion row: ✎ renames it (everywhere).
                let renC = null;
                if (!cm && !r.loose && !r.sub) {
                    renC = el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: '✎ Rename', title: `Rename "${r.name}" everywhere (or double-click its name)` });
                    renC.addEventListener('click', (e) => { e.stopPropagation(); const sp = lab.querySelector(':scope > span'); if (sp) this.vmEditCritName(sp, r.id); });
                }
                let delC = null;
                if (!cm && !r.loose && !r.sub) {
                    delC = el('button', { class: 'ib-btn ib-rowadd ib-crit-del', type: 'button', text: '🗑', title: `Delete "${r.name}" everywhere` });
                    delC.addEventListener('click', (e) => { e.stopPropagation(); this.vmDeleteCritAsk(r.id, r.name, false); });
                }
                if (folded) { tools.append(foldB); lab.append(tools); } else if (!r.loose) { tools.append(...[foldB, renC, add, go, cm ? null : brd, crit, out, delC].filter(Boolean)); lab.append(tools); } else {
                    const ren = el('button', { class: 'ib-btn ib-rowadd', type: 'button', text: '✎ Rename', title: 'Give this row another name' });
                    ren.addEventListener('click', (e) => { e.stopPropagation(); this.vmRenameLoose(); });
                    tools.append(foldB, ren);
                    lab.append(tools);
                }
                // An empty square, ＋ idea, after the row's last picture.
                let end = LABEL_W;
                (vm ? vm.items : []).forEach((it) => {
                    if (it.combo || this.vmRowIndex(it) !== i) return;
                    const rr = (it.r || 0) * Math.PI / 180;
                    end = Math.max(end, it.x + (Math.abs(it.w * Math.cos(rr)) + Math.abs(it.h * Math.sin(rr))) / 2);
                });
                const S = 160;
                const slot = el('div', { class: 'ib-rowslot ib-ui', title: `New idea under "${r.name}": a picture, a drawing or text`, style: `left:${end + ROW_GAP}px;top:${y + (ROW_H - S) / 2}px;width:${S}px;height:${S}px`, text: '＋ idea' });
                slot.addEventListener('pointerdown', e => e.stopPropagation());
                slot.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this._vmTarget = r.id; this._vmCombo = null;
                    this.ibInsertMenu(e, { x: end + ROW_GAP + S / 2, y: y + ROW_H / 2 });
                });
                if (!r.loose && !folded) layer.append(slot);
                const hov = (on2) => { lab.classList.toggle('hov', on2); slot.classList.toggle('hov', on2); };
                slot.addEventListener('mouseenter', () => hov(true));
                slot.addEventListener('mouseleave', () => hov(false));
                [band, lab].forEach((x) => { x.addEventListener('mouseenter', () => hov(true)); x.addEventListener('mouseleave', () => hov(false)); });
                layer.append(lab);
            });
            // A new criterion at the bottom of the matrix.
            const addRow = el('button', { class: 'ib-addrow ib-ui', type: 'button', text: `＋ ${WORD}`, title: cm ? 'New checklist item on the card (a row)' : 'New criterion (a row), also in the flowchart', style: `left:0;top:${(rows.length ? this.vmRowTop(rows.length) : ROW_H) + 10}px;width:${LABEL_W}px` });
            addRow.addEventListener('pointerdown', e => e.stopPropagation());
            addRow.addEventListener('click', (e) => { e.stopPropagation(); this.vmAddCriterionPick(); });
            if (!gone || gone === 'live') layer.append(addRow);
            const CX = this.vmComboX();
            const combos = vm ? vm.combos : [];
            layer.append(el('div', { class: 'ib-cat', style: `left:${CX}px;top:${this.vmCombosTop() - 64}px`, text: 'Combinations' }));
            const n = this._vmPick.size;
            const save = this._vmComboMode && n > 0;
            const addCombo = el('button', { class: `ib-addrow ib-ui${save ? ' on' : ''}`, type: 'button', text: save ? `💾 save (${n})` : this._vmComboMode ? 'pick ideas' : '＋ combination',
                title: save ? 'Save the picked ideas as a combination' : this._vmComboMode ? 'Click ideas in the matrix to pick them (click here to cancel)' : 'New combination: click the ideas that make it, then save', style: `left:${CX}px;top:${this.vmComboAddY()}px;width:${LABEL_W}px` });
            addCombo.addEventListener('pointerdown', e => e.stopPropagation());
            addCombo.addEventListener('click', (e) => {
                e.stopPropagation();
                if (save) { this.vmSaveCombo(); return; }
                this._vmComboMode = !this._vmComboMode;
                this._vmEditCombo = null;
                this.renderMorphView();
                if (this._vmComboMode) this.showNotification('Click the ideas that make the combination, then save it');
            });
            layer.append(addCombo);
            if (combos.length > 1) {
                const open = combos.some(c => !c.shut);
                const all = el('button', { class: 'ib-btn ib-ui ib-combo-all', type: 'button', text: open ? 'Fold all' : 'Unfold all', title: open ? 'Fold every combination' : 'Unfold every combination', style: `left:${CX + this.vmComboW() - 110}px;top:${this.vmCombosTop() - 52}px` });
                all.addEventListener('pointerdown', e => e.stopPropagation());
                all.addEventListener('click', (e) => { e.stopPropagation(); this.vmShutCombo(combos, open); });
                layer.append(all);
            }
            const byId = new Map((vm ? vm.items : []).map(it => [it.id, it]));
            const CW = this.vmComboW();
            const PW = 720;
            combos.forEach((c) => {
                const y = this.vmComboY(c.id);
                const fold = el('button', { class: 'ib-btn ib-ui ib-combo-fold', type: 'button', text: c.shut ? '▸' : '▾', title: c.shut ? 'Unfold this combination' : 'Fold this combination', 'aria-expanded': String(!c.shut) });
                fold.addEventListener('pointerdown', e => e.stopPropagation());
                fold.addEventListener('click', (e) => { e.stopPropagation(); this.vmShutCombo([c], !c.shut); });
                const frame = el('div', { class: `ib-frame ib-combo${this._vmCombo === c.id ? ' cur' : ''}`, style: `left:${CX}px;top:${y}px;width:${CW}px;height:${this.vmComboH(c)}px` },
                    el('div', { class: 'ib-frame-head' }, fold, el('b', { text: c.name }), el('span', { text: ` · ${c.picks.length} picture${c.picks.length === 1 ? '' : 's'}` })));
                if (c.shut) { layer.append(frame); return; }
                // The pictures that make it, by row.
                const picks = c.picks.map(id => byId.get(id)).filter(Boolean).sort((a, b) => this.vmRowIndex(a) - this.vmRowIndex(b));
                // (One more place: the "+" after them.)
                const n = picks.length + 1;
                const cols = Math.ceil(Math.sqrt(n * (PW / (COMBO_H - 70))));
                const cell = Math.min(200, (PW - 20) / cols, (COMBO_H - 80) / Math.ceil(n / cols));
                picks.forEach((it, k) => {
                    const row = rows[this.vmRowIndex(it)];
                    const tile = el('div', { class: 'ib-combo-pick', style: `left:${12 + (k % cols) * cell}px;top:${60 + Math.floor(k / cols) * cell}px;width:${cell - 10}px;height:${cell - 10}px` },
                        it.type === 'img' ? el('img', { src: this.ibSrc(it.src) || '', alt: '' }) : el('div', { class: 'ib-note-text', style: `background:${it.color}`, text: it.text || '' }),
                        el('span', { text: row ? row.name : '' }));
                    frame.append(tile);
                });
                // ＋ after the pictures: pick more ideas from the matrix for it.
                const k = picks.length;
                const morePicks = el('button', { class: 'ib-combo-add ib-ui', type: 'button', text: '＋', title: 'Add ideas to this combination: click them in the matrix, then save',
                    style: `left:${12 + (k % cols) * cell}px;top:${60 + Math.floor(k / cols) * cell}px;width:${cell - 10}px;height:${cell - 10}px` });
                morePicks.addEventListener('pointerdown', e => e.stopPropagation());
                morePicks.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this._vmComboMode = true;
                    this._vmEditCombo = c.id;
                    this._vmPick = new Set(c.picks);
                    this.renderMorphView();
                    this.showNotification('Click the ideas to add (or take out), then save');
                });
                frame.append(morePicks);
                frame.append(el('div', { class: 'ib-combo-split', style: `left:${PW}px` }));
                // ＋ on the right: renders and sketches of it, from the device.
                const hasRenders = vm.items.some(it => it.combo === c.id);
                const addRender = el('button', { class: 'ib-combo-add ib-ui', type: 'button', text: '＋', title: 'Add renders or sketches of this combination (or select the frame and paste or drop them)',
                    style: `left:${hasRenders ? CW - 150 : PW + 30}px;top:60px;width:130px;height:130px` });
                addRender.addEventListener('pointerdown', e => e.stopPropagation());
                addRender.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    this._vmCombo = c.id;
                    const files = await pickFiles(true);
                    if (files.length) this.ibAddFiles(files, null);
                });
                frame.append(addRender);
                if (!hasRenders) frame.append(el('div', { class: 'ib-combo-drop', style: `left:${PW + 30}px`, text: 'Select this frame, then paste or drop renders and sketches of this idea here' }));
                layer.append(frame);
            });
        },

        // ===== Badges on linked nodes in the flowchart =====
        paintIdeaBadges() {
            if (typeof d3 === 'undefined') return;
            const links = new Map();
            this.ibLinkedItems().forEach((l) => { if (!links.has(l.it.nodeId)) links.set(l.it.nodeId, []); links.get(l.it.nodeId).push(l); });
            const app = this;
            d3.selectAll('#flowchart g.node').each(function (d) {
                const old = this.querySelector('.ib-node-badge');
                if (old) old.remove();
                const id = d && d.data && d.data._id;
                const ls = id && links.get(id);
                if (!ls) return;
                const rect = this.querySelector('rect');
                if (!rect) return;
                const x = +rect.getAttribute('x') + 4;
                const y = +rect.getAttribute('y') + 4;
                const g = d3.select(this).append('g').attr('class', 'ib-node-badge').style('cursor', 'pointer');
                g.append('title').text(ls.map(l => (l.kind === 'board' ? `Board: ${((app.boards.list.find(b => b.id === l.board) || {}).name) || ''}` : `Morph matrix: ${((app.vmMatrices().find(m => m.id === l.mx) || {}).name) || ''}`)).join('\n'));
                g.append('circle').attr('cx', x).attr('cy', y).attr('r', 9).attr('fill', '#2b3343').attr('stroke', 'rgba(255,255,255,0.35)');
                g.append('text').attr('x', x).attr('y', y + 3.5).attr('text-anchor', 'middle').style('font-size', '10px').text(ls[0].kind === 'board' ? '🖼' : '🧩');
                // Acts on the press, not the click: a redraw between press and
                // release (a selected node's tools, a closing name box) replaces
                // the badge, and the click then lands on the node and opens its
                // name box. The node skips that click.
                const go = (ev) => {
                    ev.stopPropagation();
                    ev.preventDefault();
                    if (ev.button !== undefined && ev.button !== 0) return;
                    app.skipNextNodeClick = true;
                    clearTimeout(app._ibSkipTimer);
                    app._ibSkipTimer = setTimeout(() => { app.skipNextNodeClick = false; }, 700);
                    if (app.nodeBeingEdited && typeof app.hideNodeEditPopup === 'function') app.hideNodeEditPopup(true);
                    setTimeout(() => app.ibOpenLink(ls[0]), 0);
                };
                g.on('pointerdown', go).on('mousedown', ev => ev.stopPropagation()).on('click', ev => ev.stopPropagation()).on('dblclick', ev => ev.stopPropagation());
            });
        }
    };
    Object.assign(proto, methods);

    // this.vmorph: the open morph matrix (vmorphs.active). Set (an undo, the
    // first one made): it takes the open one's place.
    Object.defineProperty(proto, 'vmorph', {
        configurable: true,
        get() {
            const L = this.vmorphs;
            return L && L.list.length ? (L.list.find(m => m.id === L.active) || L.list[0]) : null;
        },
        set(v) {
            const L = this.vmorphs;
            if (!L || !L.list.length) {
                if (!v) { this.vmorphs = null; return; }
                if (!v.id) v.id = uid('mx');
                if (!v.name) v.name = 'Morph matrix';
                this.vmorphs = { list: [v], active: v.id, hiBest: true };
                return;
            }
            const cur = this.vmorph;
            const i = L.list.indexOf(cur);
            if (!v) {
                // Back to before the first was made.
                if (L.list.length === 1) { this.vmorphs = null; return; }
                v = { id: cur.id, name: cur.name, rows: [], items: [], combos: [] };
            }
            if (!v.id) v.id = cur.id;
            if (!v.name) v.name = cur.name;
            L.list[i] = v;
            L.active = v.id;
        }
    });

    // ----- Hooks into the rest of the app -----
    const wrap = (name, fn) => { const orig = proto[name]; if (!orig) return; proto[name] = function (...args) { return fn.call(this, orig, args); }; };

    // Opening the Gantt chart or the Kanban board leaves these views.
    ['toggleGanttMode', 'toggleKanbanMode'].forEach((name) => {
        wrap(name, function (orig, args) {
            const flag = name === 'toggleGanttMode' ? this._ganttMode : this._kanbanMode;
            const want = args[0] === undefined ? !flag : !!args[0];
            if (want && this._ibMode) this.toggleIdeaView(this._ibMode, false, true);
            if (want && this._vmRank) this._vmRank.dispose();
            return orig.apply(this, args);
        });
    });
    // 🧩 on the selected node's button row - only for a node with a picture.
    wrap('criteriaRowButton', function (orig, args) {
        const r = orig.apply(this, args);
        const d = args[0];
        const data = d && d.data;
        if (this._critView || !data) return r;
        const out = r ? (Array.isArray(r) ? [...r] : [r]) : [];
        // 🧬 Add to morph criteria: an ordinary node (not the criteria's own, Gantt or Kanban ones).
        let plain = d.parent && !this.isPlaceholderNodeData(data) && !data._kanban && !data._critOn;
        for (let a = d; a && plain; a = a.parent) if (a.data && (a.data._critId || a.data._critG || a.data._gantt || a.data._colViewId || a.data._critTop || a.data._critHost !== undefined)) plain = false;
        if (plain) out.push({ label: '🧬', title: 'Add to morph criteria: this node becomes a criterion (a row of the morph matrix), its children sub-rows under it, and what\'s under them ideas', activate: () => this.vmNodeToCriterion(d), fontSize: 18 });
        if (data._nodePhotoUrl && !data._critG && !data._critId) out.push({ label: '🧩', title: 'Add this picture to the morph matrix', activate: () => this.ibNodeToMorph(data), fontSize: 18 });
        // A Kanban card's node: the card's morph matrix (its checklist items the rows).
        const kb = typeof data._kanban === 'string' && !/^(ck|bl|col|row):/.test(data._kanban) && data._kanban !== 'root' && typeof this.kbCard === 'function' && this.kbCard(data._kanban);
        if (kb) out.push({ label: '🧩', title: `Morph matrix of "${kb.title}": its checklist items are the rows, the bullets in their notes the ideas`, activate: () => this.vmCardMatrix(kb.id), fontSize: 18 });
        // ⚖️ Add to Pugh: the node becomes a column of a Pugh matrix.
        const pugh = this.vmPughNodeTarget(d);
        if (pugh) out.push({ label: '⚖️', title: pugh.card ? `Add to Pugh: a new checklist item on "${pugh.card.title}" (a column of its Pugh matrix)` : 'Add to Pugh: a new idea in the morph matrix (a column of its Pugh matrix) - you choose its criterion', activate: () => this.vmNodeToPugh(d), fontSize: 18 });
        return out.length ? (out.length === 1 ? out[0] : out) : r;
    });
    wrap('renderFlowchart', function (orig, args) {
        // No "Morph matrix" node under every criterion: its ideas go straight under theirs.
        try { if (!this._critView && this.vmMigrateHost()) this.autosave(); } catch (e) { console.error('Morph ideas:', e); }
        // Connections to nodes not drawn while ranking are kept.
        const links = this._vmRank && this.customConnections;
        const r = orig.apply(this, args);
        if (links) this.customConnections = links;
        try { this.paintIdeaBadges(); } catch (e) { /* drawn next time */ }
        // The 🧩 Morph note follows the flowchart's criteria.
        if (!this._critView && this.vmNotesSoon) this.vmNotesSoon();
        // The cards being ranked follow the flowchart's edits.
        if (this._vmRank) { clearTimeout(this._vmRankTimer); this._vmRankTimer = setTimeout(() => { if (this._vmRank) this._vmRank.sync(); }, 60); }
        return r;
    });
    // ⤢ Reset view: whatever is showing, all of it fitted on the screen.
    wrap('resetView', function (orig, args) {
        if (this._ibMode && this.viewHasKeys(this._ibMode)) { const cv = this._ibMode === 'board' ? this._ibBoardCv : this._ibMorphCv; if (cv) cv.fit(); return undefined; }
        if (this._kanbanMode && this.viewHasKeys('kanban')) {
            const view = document.getElementById('kanban-view');
            const sc = view && (view.querySelector('.kb-rows') || view.querySelector('.kb-board'));
            if (sc) sc.scrollTo({ left: 0, top: 0, behavior: 'smooth' });
            if (view) view.querySelectorAll('.kb-cell').forEach((c) => { c.scrollTop = 0; });
            return undefined;
        }
        if (this._ganttMode && this.viewHasKeys('gantt') && typeof this.fitGantt === 'function') return this.fitGantt();
        if (this._vmRank) { this.vmRankFocus(this._vmRank.critId); return undefined; }
        return orig.apply(this, args);
    });
    wrap('loadFlowchartFromList', function (orig, args) {
        const before = this.currentSlotIndex;
        const r = orig.apply(this, args);
        if (before !== this.currentSlotIndex && this._vmRank) this._vmRank.dispose();
        if (before !== this.currentSlotIndex) { this.ibResetHistory(); this._vmPick = new Set(); this._vmCombo = null; this._vmEditCombo = null; this._vmPugh = true; }
        if (this._ibMode) this.renderIdeaView(before !== this.currentSlotIndex);
        return r;
    });
    wrap('createNewFlowchart', function (orig, args) {
        if (this._vmRank) this._vmRank.dispose();
        const r = orig.apply(this, args);
        this.ibResetHistory();
        if (this._ibMode) this.renderIdeaView(true);
        return r;
    });
    // A drawing started from a board / the matrix comes back here on Done.
    wrap('closeDrawingOverlay', function (orig, args) {
        const done = this._ibDrawDone;
        if (!done) return orig.apply(this, args);
        this._ibDrawDone = null;
        this._ibDrawDelete = null;
        if (!args[0]) return orig.call(this, false);
        return (async () => {
            const raw = this.drawingCanvas.toDataURL('image/png');
            const url = typeof this.compressImageDataUrl === 'function' ? await this.compressImageDataUrl(raw, { maxDim: 4000 }) : raw;
            if (this._drawingState) this._drawingState.nodeTarget = null;
            this.drawingOverlay.style.display = 'none';
            done(url);
        })();
    });
    // Its 🗑: the drawing goes from the board too, and the next drawing (a note's, a
    // node's) is not taken for this one.
    wrap('deleteCurrentDrawing', function (orig, args) {
        const del = this._ibDrawDelete;
        this._ibDrawDone = null;
        this._ibDrawDelete = null;
        if (!del) return orig.apply(this, args);
        if (this._drawingState) { this._drawingState.nodeTarget = null; this._drawingState.editingNodeDrawing = false; }
        this.drawingOverlay.style.display = 'none';
        del();
        return undefined;
    });
    const ibKeys = app => !!app._ibMode && app.viewHasKeys(app._ibMode);
    wrap('undo', function (orig, args) { if (ibKeys(this)) return this.ibStep(-1); return orig.apply(this, args); });
    wrap('redo', function (orig, args) { if (ibKeys(this)) return this.ibStep(1); return orig.apply(this, args); });
    wrap('updateUndoRedoButtons', function (orig, args) {
        if (!ibKeys(this) || !this._ibHist) return orig.apply(this, args);
        const h = this._ibHist[this._ibMode];
        [[this.undoBtn, h.undo.length], [this.topUndoBtn, h.undo.length], [this.redoBtn, h.redo.length], [this.topRedoBtn, h.redo.length]].forEach(([b, on]) => {
            if (!b) return;
            b.style.opacity = on ? '1' : '0.5';
            b.style.pointerEvents = on ? 'auto' : 'none';
        });
        return undefined;
    });

    // Keys while a view shows: on the window (ahead of the flowchart's and the
    // board's own handlers, which would act on hidden nodes).
    window.addEventListener('keydown', (e) => {
        const app = window.__flowchartApp;
        if (!app || !ibKeys(app)) return;
        if (document.querySelector('.ib-modal-back, .ib-preview')) return;
        if (app.drawingOverlay && app.drawingOverlay.style.display === 'block') return;
        if (e.key === 'Escape') document.querySelectorAll('.ib-menu').forEach(m => m.remove());
        const a = document.activeElement;
        const typing = a && ((a.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(a.type)) || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable);
        if (typing) return;
        // Not while the notes panel has the keyboard.
        if (a && a.closest && a.closest('#reflection-panel')) return;
        const cv = app._ibMode === 'board' ? app._ibBoardCv : app._ibMorphCv;
        if (!cv) return;
        const k = (e.key || '').toLowerCase();
        const mod = e.ctrlKey || e.metaKey;
        let used = true;
        if (e.key === 'Delete' || e.key === 'Backspace') app.ibDelete(cv);
        else if (e.key === 'Escape') { cv.select([]); if (app._vmComboMode) { app._vmComboMode = false; app._vmPick.clear(); app.renderMorphView(); } }
        else if (mod && k === 'z' && !e.shiftKey) app.ibStep(-1);
        else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) app.ibStep(1);
        else if (mod && k === 'd') app.ibDuplicate(cv);
        else if (mod && k === 'a') cv.select(cv.selected().length ? [] : (app._ibMode === 'board' ? ((app.ibBoard() || {}).items || []) : (app.vmorph ? app.vmorph.items : [])).map(i => i.id));
        else if (e.key === 'Tab' && !e.shiftKey && !mod && !app._splitOn) app.toggleIdeaView(app._ibMode, false);
        else if (!mod && (k === '+' || k === '=')) cv.zoomBy(1.25);
        else if (!mod && (k === '-' || k === '_')) cv.zoomBy(0.8);
        else if (!mod && k === '0') cv.fit();
        else used = false;
        if (used) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);

    // Pasted pictures (and text, as a note on a board).
    window.addEventListener('paste', (e) => {
        const app = window.__flowchartApp;
        if (!app || !ibKeys(app)) return;
        if (app.drawingOverlay && app.drawingOverlay.style.display === 'block') return;
        const a = document.activeElement;
        if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return;
        if (a && a.closest && a.closest('#reflection-panel')) return;
        const files = Array.from((e.clipboardData && e.clipboardData.files) || []).filter(f => /^image\//.test(f.type));
        if (files.length) {
            e.preventDefault();
            e.stopImmediatePropagation();
            app.ibAddFiles(files);
            return;
        }
        const text = e.clipboardData && e.clipboardData.getData('text/plain');
        if (text && text.trim() && app._ibMode === 'board' && !app._ibOverview) {
            e.preventDefault();
            e.stopImmediatePropagation();
            app.boardAddItems([{ id: uid('it'), type: 'note', text: text.trim().slice(0, 2000), color: NOTE_COLORS[0], w: 240, h: 240, x: 0, y: 0 }]);
        } else if (text && text.trim() && app._ibMode === 'morph') {
            // A text box in the row (or combination) last clicked; double-click edits it.
            e.preventDefault();
            e.stopImmediatePropagation();
            const t = text.trim().slice(0, 2000);
            const w = clamp(Math.round(Math.sqrt(t.length) * 34), 200, 420);
            app.morphAddItems([{ id: uid('it'), type: 'note', text: t, color: '#ffffff', w, h: Math.round(w * 0.75), x: 0, y: 0 }]);
        }
    }, true);

    // Started once the app exists (script.js makes it on DOMContentLoaded).
    const start = () => {
        const app = window.__flowchartApp;
        if (!app) { setTimeout(start, 50); return; }
        if (app._ibStarted) return;
        app._ibStarted = true;
        app.setupIdeaViews();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 0));
    else setTimeout(start, 0);
})();
