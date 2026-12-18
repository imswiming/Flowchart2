// ===== Themes =====
// "Original" is the app as it always was. "Paper" is the light one: warm paper,
// sage, tan and rust (themes.css). The choice is kept on this device; index.html
// sets the class before the first paint. Themes only change how things are
// drawn - no colour in a flowchart is ever changed by one.
(function () {
    const KEY = 'flowchart-theme';
    const THEMES = [
        { id: 'original', name: 'Original', note: 'Dark', sw: ['#323a4a', '#0f1724', '#00a67e', '#e75480'] },
        { id: 'paper', name: 'Paper', note: 'Light', sw: ['#fbfaf2', '#e2cda3', '#6f8f69', '#a4502f'] }
    ];
    const current = () => {
        let t = null;
        try { t = localStorage.getItem(KEY); } catch (e) { /* private mode */ }
        return THEMES.some(x => x.id === t) ? t : 'original';
    };
    // (Paper's own colours - nodes, labels - only on paper itself; the dark theme keeps the originals.)
    const isPaper = () => document.documentElement.classList.contains('theme-paper') && !document.documentElement.classList.contains('theme-dark');

    // ----- Node colours on paper -----
    // (Red is for assumptions - pink nodes - and nothing else.)
    // The node palette: C1D2E6 949EC3 8B7099 F49595 F6C094 FFEBB0 D3E1A0 A1C698.
    const PAL = ['#c1d2e6', '#949ec3', '#8b7099', '#f49595', '#f6c094', '#ffebb0', '#d3e1a0', '#a1c698'];
    const MAP = {
        '#00a67e': '#a1c698', '#2f8f6e': '#a1c698', // green
        '#e75480': '#f49595', // pink: assumptions
        '#0074d9': '#949ec3', '#0c66e4': '#949ec3', '#3d7fd9': '#949ec3', '#4c9aff': '#c1d2e6', // blue
        '#ffcc00': '#ffebb0', // yellow (requirements)
        '#ffcc01': '#ffebb0', // ... and an assumption criterion (red outline, criteria.js)
        '#5e6c84': '#c1d2e6', // row
        '#6e5dc6': '#8b7099', // card
        '#2e9e5b': '#d3e1a0', // done
        '#c9372c': '#f6c094', // over its limit
        '#323a4a': '#f6f1e5' // placeholder
    };
    const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
    let app = null;
    // The Kanban branch by what each node is: rows, columns, cards.
    const kanbanColor = (id, col) => {
        const k = app && app.kanban;
        if (id === 'root') return '#a1c698';
        // Rows and columns all have the one colour.
        if (id.startsWith('row:')) return '#c1d2e6';
        if (id.startsWith('col:')) return '#c1d2e6';
        if (col === '#2e9e5b' || col === '#c9372c') return null;
        if (id.startsWith('ck:')) return ['#8b7099', '#f6c094', '#a1c698', '#949ec3', '#d3e1a0'][hash(id) % 5];
        return ['#8b7099', '#a1c698'][hash(id) % 2];
    };
    // Which card a node is under (not the card's own node): found by walking the Kanban
    // branch, remembered for a moment so drawing the chart walks it once.
    let ownerCache = null;
    const cardOwnerOf = (data) => {
        const root = app && app.rootData;
        if (!root) return null;
        const now = Date.now();
        if (!ownerCache || ownerCache.root !== root || now - ownerCache.at > 150) {
            const map = new Map();
            const walk = (n, owner) => {
                if (!n || typeof n !== 'object') return;
                const id = typeof n._kanban === 'string' ? n._kanban : null;
                let next = owner;
                if (id && !/^(root|row:|col:|ck:|bl:)/.test(id)) next = id;
                else if (owner) map.set(n, owner);
                const kids = new Set();
                ['children', '_children', '_critSaved', '_kbColSaved'].forEach((f) => { if (Array.isArray(n[f])) n[f].forEach(x => kids.add(x)); });
                kids.forEach(x => walk(x, next));
            };
            walk(root, null);
            ownerCache = { root, at: now, map };
        }
        return ownerCache.map.get(data) || null;
    };
    // Node text is white, each colour deepened just until white stands out on it.
    // Only the requirements' yellow keeps its colour, with dark text.
    const rgbOf = (hex) => { const m = /^#([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return null; const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
    const lum = (rgb) => { const f = rgb.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
    const toHsl = ([r, g, b]) => {
        r /= 255; g /= 255; b /= 255;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
        if (!d) return [0, 0, l];
        const h = mx === r ? ((g - b) / d + 6) % 6 : (mx === g ? (b - r) / d + 2 : (r - g) / d + 4);
        return [h * 60, d / (1 - Math.abs(2 * l - 1)), l];
    };
    const fromHsl = (h, s, l) => {
        const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
        return [0, 8, 4].map(n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))));
    };
    const isLight = rgb => rgb[0] > 240 && rgb[1] > 200 && rgb[2] < 110;
    const toHex = rgb => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
    // A little of the paper in every colour.
    const pastel = (hex) => {
        const rgb = rgbOf(hex);
        return rgb ? toHex(rgb.map((v, i) => Math.round(v + ([246, 241, 229][i] - v) * 0.2))) : hex;
    };
    // Every node colour is one of the palette's, the nearest by hue (blues by how light
    // they are; greys a blue). The pink is the assumptions': a red becomes the peach.
    const HUES = [[27, '#f6c094'], [45, '#ffebb0'], [73, '#d3e1a0'], [108, '#a1c698'], [215, null], [280, '#8b7099'], [360, '#f6c094']];
    const snap = (hex) => {
        const c = String(hex || '').toLowerCase();
        if (PAL.includes(c) || c === '#f6f1e5' || c === '#323a4a') return c;
        const rgb = rgbOf(c);
        if (!rgb) return hex;
        const [h, sat, l] = toHsl(rgb);
        const blue = () => (l > 0.6 ? '#c1d2e6' : '#949ec3');
        if (sat < 0.15) return blue();
        let best = HUES[0], bd = 999;
        HUES.forEach((x) => { const d = Math.min(Math.abs(h - x[0]), 360 - Math.abs(h - x[0])); if (d < bd) { bd = d; best = x; } });
        if (h < 14 || h > 330) return '#f6c094';
        return best[1] || blue();
    };
    const readable = hex => snap(hex);
    const deepen = (hex) => {
        const rgb = rgbOf(hex);
        if (!rgb || isLight(rgb) || hex === '#4db8f0') return hex; // (baby blue stays as it is)
        let [h, s, l] = toHsl(rgb);
        let out = fromHsl(h, s, l);
        while (l > 0.1 && 1.05 / (lum(out) + 0.05) < 2.8) { l -= 0.01; out = fromHsl(h, s, l); }
        return '#' + out.map(v => v.toString(16).padStart(2, '0')).join('');
    };
    // Text: dark or white, whichever stands out more on the fill.
    window.flowThemeTextColor = (fill) => {
        const rgb = isPaper() && rgbOf(fill);
        if (!rgb) return null;
        const L = lum(rgb);
        return 1.05 / (L + 0.05) > (L + 0.05) / (lum([32, 48, 42]) + 0.05) ? '#ffffff' : '#20302a';
    };
    // The Gantt's red phases are drawn orange (a red picked by hand stays red).
    const notRed = (hex, data) => {
        const rgb = data && data._gantt && rgbOf(hex);
        if (!rgb) return hex;
        const [h, sat, l] = toHsl(rgb);
        return sat > 0.25 && hex.toLowerCase() !== '#e75480' && (h >= 325 || h <= 24) ? toHex(fromHsl(30, sat, l)) : hex;
    };
    // An empty node's dashed outline: a tint of what it hangs from.
    window.flowThemePlaceholderStroke = (parent) => {
        if (!isPaper()) return null;
        const p = parent && parent.data;
        const rgb = p && !p._isPlaceholder && rgbOf(window.flowThemeNodeColor(p.color, p));
        if (!rgb) return '#b5b7a0';
        const [h, sat, l] = toHsl(rgb);
        return toHex(fromHsl(h, sat * 0.55, Math.min(0.66, l)));
    };
    window.flowThemeNodeColor = (col, data) => {
        if (!isPaper()) return null;
        const c = (col || '#00a67e').toLowerCase();
        // An empty node in the empty-node grey (one holding the criteria, say) is
        // drawn like the "+" ones - paper with a dashed outline (themes.css) - not
        // that grey's paper colour deepened into a brown box.
        if (c === '#323a4a' && !String((data && data.name) || '').trim()) return '#323a4a';
        // A colour picked by hand on a Kanban node stays that colour.
        const auto = ['#0c66e4', '#5e6c84', '#6e5dc6', '#2e9e5b', '#c9372c'].includes(c);
        // Everything under a card (its checklist items, their bullets, nodes added by
        // hand) is drawn in the card's own colour.
        if (data && c === '#6e5dc6' && !(data._kanban && !/^(ck|bl):/.test(data._kanban))) {
            const own = cardOwnerOf(data);
            const card = own && app && typeof app.kbCard === 'function' ? app.kbCard(own) : null;
            // (A done card is slate, never green.)
            if (card && typeof app.kbIsDone === 'function' && app.kbIsDone(card)) return '#d3e1a0';
            const k = own && kanbanColor(own, c);
            if (k) return readable(k);
        }
        if (data && data._kanban && auto) { const k = kanbanColor(data._kanban, c); if (k) return readable(k); }
        if (MAP[c]) return MAP[c];
        return readable(notRed(c, data));
    };

    // Kanban labels (and their tags and event dots).
    const LABELS = {
        '#1f845a': '#5f8258', '#0c66e4': '#64788a', '#6e5dc6': '#7d6474', '#e2b203': '#d29a42',
        '#c9372c': '#a4452b', '#227d9b': '#6d8f8c', '#ae4787': '#9a6068', '#5b7f24': '#8d9a5f', '#4c9aff': '#a9b98c'
    };
    window.flowThemeLabelColor = (c) => (isPaper() && LABELS[String(c).toLowerCase()]) || c;

    // ----- Choosing -----
    const meta = (name, value) => { const m = document.querySelector(`meta[name="${name}"]`); if (m) m.setAttribute('content', value); };
    const apply = (id, redraw) => {
        const paper = id === 'paper';
        // Both themes have the paper look; dark adds its colours (themes-dark.css).
        document.documentElement.classList.add('theme-paper');
        document.documentElement.classList.toggle('theme-dark', !paper);
        meta('color-scheme', paper ? 'light' : 'dark');
        meta('theme-color', paper ? '#f3eee2' : '#1a1e27');
        if (redraw && app && app.rootData) {
            try {
                app.renderFlowchart(app.rootData);
                if (app._kanbanMode && typeof app.renderKanban === 'function') app.renderKanban();
                if (app._ganttMode && typeof app.renderGantt === 'function') app.renderGantt();
                if (app.notesEditor && typeof app.notesEditor._noteDecorate === 'function') app.notesEditor._noteDecorate();
                if (typeof app.refreshRadialButtons === 'function') app.refreshRadialButtons();
            } catch (e) { console.error('Theme:', e); }
        }
    };
    const choose = (id) => {
        try { localStorage.setItem(KEY, id); } catch (e) { /* not kept */ }
        apply(id, true);
    };
    const close = () => {
        const m = document.getElementById('themes-menu');
        if (m) m.remove();
        document.removeEventListener('mousedown', outside, true);
        document.removeEventListener('keydown', onKey, true);
    };
    const outside = (e) => { if (!e.target.closest('#themes-menu, #more-themes')) close(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const open = (anchor) => {
        if (document.getElementById('themes-menu')) { close(); return; }
        const m = document.createElement('div');
        m.id = 'themes-menu';
        const h = document.createElement('div');
        h.className = 'tm-title';
        h.textContent = 'Themes';
        m.append(h);
        THEMES.forEach((t) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'tm-item' + (current() === t.id ? ' on' : '');
            const sw = document.createElement('span');
            sw.className = 'tm-sw';
            t.sw.forEach((c) => { const i = document.createElement('i'); i.style.background = c; sw.append(i); });
            const n = document.createElement('span');
            n.className = 'tm-name';
            n.textContent = t.name;
            const s = document.createElement('small');
            s.textContent = t.note;
            b.append(sw, n, s);
            b.addEventListener('click', () => { choose(t.id); close(); });
            m.append(b);
        });
        document.body.append(m);
        const r = anchor && anchor.offsetParent !== null ? anchor.getBoundingClientRect() : null;
        const w = m.offsetWidth;
        const ht = m.offsetHeight;
        const left = r ? (r.left - w - 8 > 4 ? r.left - w - 8 : r.right + 8) : (window.innerWidth - w) / 2;
        const top = r ? r.top : 70;
        m.style.left = `${Math.max(6, Math.min(left, window.innerWidth - w - 6))}px`;
        m.style.top = `${Math.max(6, Math.min(top, window.innerHeight - ht - 6))}px`;
        setTimeout(() => {
            document.addEventListener('mousedown', outside, true);
            document.addEventListener('keydown', onKey, true);
        }, 0);
    };

    const addButtons = () => {
        // In the toolbar's ☰ menu (not a toolbar button of its own); the list opens beside ☰.
        const more = document.getElementById('more-menu');
        if (more && !document.getElementById('more-themes')) {
            const b = document.createElement('button');
            b.className = 'menu-item';
            b.type = 'button';
            b.id = 'more-themes';
            b.textContent = '🎨 Themes';
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                more.hidden = true;
                open(document.getElementById('top-more-btn'));
            });
            more.insertBefore(b, more.firstChild);
        }
        const menu = document.getElementById('hamburger-dropdown');
        if (menu && !document.getElementById('hamburger-themes')) {
            const b = document.createElement('button');
            b.className = 'menu-item';
            b.id = 'hamburger-themes';
            b.textContent = '🎨 Themes';
            b.addEventListener('click', () => {
                menu.classList.remove('open');
                const h = document.getElementById('hamburger-menu');
                if (h) h.classList.remove('active');
                open(null);
            });
            menu.insertBefore(b, document.getElementById('hamburger-help'));
        }
    };

    apply(current(), false);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addButtons); else addButtons();
    // Another tab of the app changed it.
    window.addEventListener('storage', (e) => { if (e.key === KEY) apply(current(), true); });

    if (typeof FlowchartViewer !== 'undefined') {
        const orig = FlowchartViewer.prototype.renderFlowchart;
        FlowchartViewer.prototype.renderFlowchart = function (...args) { app = this; return orig.apply(this, args); };
    }
})();
