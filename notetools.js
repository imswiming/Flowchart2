// ===== Notes tools =====
// - Search in the open note (marks every match without touching the note itself,
//   so it stays quick on a phone) and in the other notes.
// - Pictures and drawings in a note dragged to another place (touch: press and
//   hold first).
// - Notes come back at the place the cursor was last in each note.
// - The page itself doesn't zoom on a phone (the flowchart and boards still do).
(function () {
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;
    const el = (tag, props, ...kids) => {
        const e = document.createElement(tag);
        Object.entries(props || {}).forEach(([k, v]) => {
            if (v === undefined || v === null || v === false) return;
            if (k === 'class') e.className = v;
            else if (k === 'text') e.textContent = v;
            else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
            else e.setAttribute(k, v === true ? '' : v);
        });
        kids.flat().forEach((k) => { if (k) e.append(k); });
        return e;
    };
    const style = document.createElement('style');
    style.textContent = `
        ::highlight(note-find) { background-color: rgba(255, 214, 64, 0.45); }
        ::highlight(note-find-now) { background-color: #ff9d2e; color: #1d2430; }
        #notes-search-bar { flex-wrap: wrap; }
        #notes-search-bar input { flex: 1 1 120px; }
        #notes-search-bar select { max-width: 130px; padding: 5px 4px; font-size: 13px; color: var(--text); background: var(--bg, #1d2430); border: 1px solid var(--border, #3a4252); border-radius: 6px; }
        html.theme-paper #notes-search-bar select { background: #fffdf6; border-color: #cfc6b4; color: #262622; }
        #notes-search-bar .ns-more { flex: 1 1 100%; max-height: 38vh; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; font-size: 13px; }
        #notes-search-bar .ns-more:empty { display: none; }
        #notes-search-bar .ns-chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; color: var(--muted); }
        #notes-search-bar .ns-tab { font-weight: 600; padding: 6px 2px 2px; color: var(--text); }
        #notes-search-bar .ns-more button.ns-hit { border: 0; text-align: left; padding: 5px 8px; line-height: 1.35; overflow-wrap: anywhere; }
        #notes-search-bar .ns-more button.ns-hit:hover { background: rgba(127, 127, 127, 0.18); }
        #notes-search-bar .ns-hit b { background: rgba(255, 214, 64, 0.45); font-weight: 600; }
        .note-media-widget-img { -webkit-touch-callout: none; -webkit-user-drag: none; }
        .note-media-widget.nm-moving { opacity: 0.35; }
        #nm-ghost { position: fixed; z-index: 7000; pointer-events: none; opacity: 0.8; max-width: 140px; max-height: 110px; border-radius: 6px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4); transform: translate(12px, 12px); }
        #nm-drop { position: fixed; z-index: 6999; pointer-events: none; width: 3px; border-radius: 2px; background: #2f8cff; }
        body.nm-dragging, body.nm-dragging * { cursor: grabbing !important; }
        @media (max-width: 600px), (pointer: coarse) { html { touch-action: pan-x pan-y !important; } }
    `;
    document.head.append(style);
    // iPhone: the page's own pinch zoom is asked for with these.
    ['gesturestart', 'gesturechange'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));

    // ----- Search -----
    const canMark = typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && !!CSS.highlights;
    const unmark = () => { if (canMark) { CSS.highlights.delete('note-find'); CSS.highlights.delete('note-find-now'); } };
    const BLOCK = /^(P|LI|H[1-6]|TD|TH|TR|TABLE|UL|OL|DIV|BLOCKQUOTE|FIGURE)$/;
    // The note's text as it is on screen, and where each piece of it is.
    const readNote = (root) => {
        const parts = [];
        const bits = [];
        let len = 0;
        let last = null;
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            let b = n.parentElement;
            while (b && b !== root && !BLOCK.test(b.tagName)) b = b.parentElement;
            if (last && b !== last) { bits.push('\n'); len++; }
            last = b;
            parts.push({ n, at: len });
            bits.push(n.data);
            len += n.data.length;
        }
        return { parts, low: bits.join('').replace(/ /g, ' ').toLowerCase() };
    };
    const MAX = 2000;
    const findAll = (low, q) => {
        const out = [];
        for (let i = low.indexOf(q); i >= 0 && out.length < MAX; i = low.indexOf(q, i + q.length)) out.push(i);
        return out;
    };
    const rangeAt = (note, at, len) => {
        const spot = (pos, end) => {
            let lo = 0;
            let hi = note.parts.length - 1;
            while (lo < hi) {
                const m = (lo + hi + 1) >> 1;
                if (note.parts[m].at < pos || (!end && note.parts[m].at === pos)) lo = m; else hi = m - 1;
            }
            const p = note.parts[lo];
            return [p.n, Math.max(0, Math.min(p.n.data.length, pos - p.at))];
        };
        const r = document.createRange();
        r.setStart(...spot(at, false));
        r.setEnd(...spot(at + len, true));
        return r;
    };
    // Another note's text, from what's saved.
    const texts = new Map();
    const decoder = document.createElement('textarea');
    const textOf = (key, html) => {
        const had = texts.get(key);
        if (had && had.html === html) return had;
        decoder.innerHTML = String(html || '')
            .replace(/\[\[(?:image|drawing):[^\]]*\]\]/g, '')
            .replace(/<\/(p|li|h[1-6]|td|th|label|figure)>|<br[^>]*>/gi, '\n')
            .replace(/<[^>]*>/g, '');
        const text = decoder.value.replace(/ /g, ' ').replace(/[⁠-⁤​]/g, '').replace(/[ \t]*\n\s*/g, '\n').trim();
        const got = { html, text, low: text.toLowerCase() };
        texts.set(key, got);
        return got;
    };
    proto.notesToSearch = function () {
        const out = [];
        ['chart', 'global'].forEach((scope) => {
            if (scope === 'global' && this.globalNotesHidden()) return;
            (this.getNotesTabsList(scope) || []).forEach((tab) => {
                if (typeof this.isHiddenNotesTab === 'function' && this.isHiddenNotesTab(tab)) return;
                out.push({ scope, tab, key: `${scope}:${tab.id}`, name: `${scope === 'global' ? '🌐 ' : ''}${tab.name || 'Note'}` });
            });
        });
        return out;
    };

    proto.openNotesSearch = function () {
        const here = () => this.getActiveNotesTarget();
        if (!here().editor) { this.showNotification('Search needs the note open.'); return; }
        const old = document.getElementById('notes-search-bar');
        if (old) { old.querySelector('input').focus(); return; }
        const THIS = '';
        const ALL = '*';
        const input = el('input', { type: 'search', placeholder: 'Search this note', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false' });
        const where = el('select', { title: 'Where to search' });
        const count = el('span', { class: 'notes-search-count' });
        const more = el('div', { class: 'ns-more' });
        const btn = (text, title, fn) => el('button', { type: 'button', text, title, onmousedown: e => e.preventDefault(), onclick: fn });
        let note = null;
        let hits = [];
        let at = -1;
        let t = null;
        const q = () => input.value.replace(/ /g, ' ').toLowerCase();
        const enough = () => q().trim().length >= 2;
        const hereKey = () => { const ed = here().editor; const ref = ed && ed._noteTabRef; return ref ? `${ref.scope}:${ref.tabId}` : ''; };
        const look = () => {
            const ed = here().editor;
            const root = ed && ed.editing.view.getDomRoot();
            note = root && enough() ? readNote(root) : null;
            hits = note ? findAll(note.low, q()) : [];
        };
        const paint = () => {
            unmark();
            if (!canMark || !note) return;
            const all = new Highlight();
            hits.slice(0, 400).forEach((h) => { all.add(rangeAt(note, h, q().length)); });
            CSS.highlights.set('note-find', all);
            if (hits[at] === undefined) return;
            const now = new Highlight(rangeAt(note, hits[at], q().length));
            now.priority = 1;
            CSS.highlights.set('note-find-now', now);
        };
        const tell = () => {
            count.textContent = !enough() ? '' : hits.length ? `${at + 1} / ${hits.length}${hits.length >= MAX ? '+' : ''}` : 'No matches';
        };
        const go = (retry) => {
            paint();
            tell();
            if (hits[at] === undefined) return;
            const r = rangeAt(note, hits[at], q().length);
            const box = r.startContainer.parentElement;
            // Folded away: its Title opens first.
            if (box && !box.getClientRects().length && !retry) {
                const ed = here().editor;
                const root = ed.editing.view.getDomRoot();
                let top = box;
                while (top.parentElement && top.parentElement !== root) top = top.parentElement;
                for (let n = top; n; n = n.previousElementSibling) {
                    if (!/^H[1-6]$/.test(n.tagName)) continue;
                    const v = ed.editing.view.domConverter.mapDomToView(n);
                    const m = v && ed.editing.mapper.toModelElement(v);
                    if (m && m.getAttribute('folded')) { this.toggleTitleFold(ed, m, false); break; }
                }
                setTimeout(() => { const keep = at; look(); at = Math.min(keep, hits.length - 1); go(true); }, 60);
                return;
            }
            if (this.lockNotesMenu) this.lockNotesMenu(1000);
            if (box) { box.scrollIntoView({ block: 'center' }); if (this.keepNotesHardLeft) this.keepNotesHardLeft(box); }
            if (!canMark) { const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }
        };
        // Opens another note at its nth match.
        const openAt = (n, nth) => {
            this.switchNotesTab(n.scope, n.tab.id);
            where.value = THIS;
            input.placeholder = 'Search this note';
            more.textContent = '';
            const wait = (left) => {
                if (hereKey() !== n.key) { if (left > 0) setTimeout(() => wait(left - 1), 100); return; }
                setTimeout(() => { look(); at = hits.length ? Math.min(nth, hits.length - 1) : -1; go(); others(); }, 80);
            };
            wait(80);
        };
        const snippet = (text, i, len) => {
            const a = Math.max(0, text.lastIndexOf('\n', i) + 1, i - 40);
            const nl = text.indexOf('\n', i + len);
            const z = Math.min(nl < 0 ? text.length : nl, i + len + 60);
            return [a && text[a - 1] !== '\n' ? '…' : '', text.slice(a, i), el('b', { text: text.slice(i, i + len) }), text.slice(i + len, z)];
        };
        // The other notes: how many there (this note searched), or every line found.
        const others = () => {
            more.textContent = '';
            if (!enough()) return;
            const s = q();
            const mine = hereKey();
            const list = this.notesToSearch()
                .filter(n => (where.value === THIS ? n.key !== mine : where.value === ALL || n.key === where.value))
                .map((n) => { const txt = textOf(n.key, n.tab.content); return { n, txt, found: findAll(txt.low, s) }; })
                .filter(x => x.found.length);
            if (where.value === THIS) {
                if (list.length) more.append(el('div', { class: 'ns-chips' }, el('span', { text: 'Also in:' }), list.map(x => btn(`${x.n.name} (${x.found.length})`, `Open "${x.n.name}" at the first match`, () => openAt(x.n, 0)))));
                return;
            }
            const total = list.reduce((k, x) => k + x.found.length, 0);
            count.textContent = total ? `${total} found` : 'No matches';
            const each = where.value === ALL ? 8 : 60;
            list.forEach((x) => {
                more.append(el('div', { class: 'ns-tab', text: `${x.n.name} (${x.found.length})` }));
                x.found.slice(0, each).forEach((i, k) => {
                    const b = btn('', 'Open it', () => openAt(x.n, k));
                    b.className = 'ns-hit';
                    b.append(...snippet(x.txt.text, i, s.length));
                    more.append(b);
                });
                if (where.value === ALL && x.found.length > each) more.append(btn(`Show all in ${x.n.name}`, 'Search only that note', () => { where.value = x.n.key; run(); }));
            });
        };
        const run = () => {
            if (where.value === THIS) {
                look();
                at = hits.length ? 0 : -1;
                go();
            } else { note = null; hits = []; at = -1; unmark(); count.textContent = ''; }
            others();
        };
        input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { t = null; run(); }, 250); });
        where.addEventListener('change', () => {
            input.placeholder = where.value === THIS ? 'Search this note' : where.value === ALL ? 'Search all notes' : `Search ${where.selectedOptions[0].textContent}`;
            run();
        });
        const step = (dir) => {
            if (where.value !== THIS || !enough()) return;
            // (Read again: the note may have been typed in meanwhile.)
            const was = at;
            look();
            at = hits.length ? (was + dir + hits.length) % hits.length : -1;
            go();
        };
        const close = () => { clearTimeout(t); unmark(); bar.remove(); };
        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                if (t) { clearTimeout(t); t = null; run(); } else step(e.shiftKey ? -1 : 1);
            }
            if (e.key === 'Escape') { e.preventDefault(); close(); }
        });
        const bar = el('div', { id: 'notes-search-bar' }, input, where, count,
            btn('↑', 'Previous (Shift+Enter)', () => step(-1)), btn('↓', 'Next (Enter)', () => step(1)), btn('✕', 'Close (Esc)', close), more);
        try { this.flushNotesEditors(); } catch (e) { /* as saved */ }
        where.append(el('option', { value: THIS, text: 'This note' }), el('option', { value: ALL, text: 'All notes' }),
            ...this.notesToSearch().map(n => el('option', { value: n.key, text: n.name })));
        const toolbar = document.querySelector('.notes-toolbar-row');
        if (toolbar && toolbar.parentNode) toolbar.parentNode.insertBefore(bar, toolbar.nextSibling); else document.body.append(bar);
        // Taken away with the toolbar (the panel drawn again): the marks go too.
        const gone = setInterval(() => { if (!bar.isConnected) { clearInterval(gone); if (!document.getElementById('notes-search-bar')) unmark(); } }, 1000);
        setTimeout(() => input.focus(), 0);
    };

    // ----- Dragging a picture or drawing to another place in its note -----
    // The place under the pointer, as a place in the note.
    const placeAt = (editor, x, y) => {
        const root = editor.editing.view.getDomRoot();
        const box = root.getBoundingClientRect();
        const cx = Math.max(box.left + 4, Math.min(box.right - 4, x));
        let node = null;
        let offset = 0;
        if (document.caretPositionFromPoint) {
            const p = document.caretPositionFromPoint(cx, y);
            if (p) { node = p.offsetNode; offset = p.offset; }
        } else if (document.caretRangeFromPoint) {
            const r = document.caretRangeFromPoint(cx, y);
            if (r) { node = r.startContainer; offset = r.startOffset; }
        }
        if (!node || !root.contains(node)) return null;
        const { view, mapper } = editor.editing;
        const on = node.nodeType === 1 ? node : node.parentElement;
        const over = document.elementFromPoint(cx, y);
        const widget = on.closest('.note-media-widget') || (over && over.closest('.note-media-widget'));
        if (widget && root.contains(widget)) {
            // Beside another picture: before or after it.
            const v = view.domConverter.mapDomToView(widget);
            const m = v && mapper.toModelElement(v);
            if (!m) return null;
            const rect = widget.getBoundingClientRect();
            const after = x > rect.left + rect.width / 2;
            return { pos: editor.model.createPositionAt(m, after ? 'after' : 'before'), x: after ? rect.right + 1 : rect.left - 3, top: rect.top, h: rect.height };
        }
        let pos = null;
        try {
            const vp = view.domConverter.domPositionToView(node, offset);
            if (!vp) return null;
            pos = mapper.toModelPosition(vp);
        } catch (e) { return null; }
        if (!editor.model.schema.checkChild(pos, 'noteMediaMarker')) {
            const near = editor.model.schema.getNearestSelectionRange(pos);
            pos = near && near.start;
            if (!pos || !editor.model.schema.checkChild(pos, 'noteMediaMarker')) return null;
        }
        let rect = null;
        try {
            const r = document.createRange();
            r.setStart(node, offset);
            r.collapse(true);
            rect = r.getClientRects()[0];
        } catch (e) { rect = null; }
        if (!rect || !rect.height) { const b = on.getBoundingClientRect(); rect = { left: b.left, top: b.top, height: Math.min(b.height, 24) }; }
        return { pos, x: rect.left - 1, top: rect.top, h: rect.height };
    };
    proto.wireNoteMediaDrag = function (editor, img) {
        img.setAttribute('draggable', 'false');
        img.addEventListener('contextmenu', (e) => { if (img._pressing) e.preventDefault(); });
        // (The click that ends a drag doesn't open the picture.)
        img.addEventListener('click', (e) => {
            if (!img._dragged) return;
            img._dragged = false;
            e.preventDefault();
            e.stopImmediatePropagation();
        }, true);
        img.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || img._pressing) return;
            const widget = img.closest('.note-media-widget');
            if (!widget) return;
            const touch = e.pointerType === 'touch';
            const sx = e.clientX;
            const sy = e.clientY;
            let x = sx;
            let y = sy;
            let on = false;
            let to = null;
            let ghost = null;
            let line = null;
            let box = null;
            let raf = 0;
            let hold = 0;
            img._pressing = true;
            img._dragged = false;
            // Let go outside the notes: the picture goes to whatever is under it
            // there (a node, a card, a board - see dropNotePicture).
            const app = this;
            const outside = () => {
                const over = document.elementFromPoint(x, y);
                return !!over && !over.closest('.ck-editor__editable, .ck-content');
            };
            const show = () => {
                ghost.style.left = `${x}px`;
                ghost.style.top = `${y}px`;
                to = outside() ? null : placeAt(editor, x, y);
                line.style.cssText = to ? `left:${to.x}px;top:${to.top}px;height:${to.h}px` : 'display:none';
            };
            // Near the top or bottom: the note scrolls along.
            const scroller = () => {
                for (let n = widget.parentElement; n && n !== document.body; n = n.parentElement) {
                    if (n.scrollHeight > n.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return n;
                }
                return document.scrollingElement;
            };
            const tick = () => {
                if (!on) return;
                const r = box === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : box.getBoundingClientRect();
                const d = y < r.top + 60 ? -10 : y > r.bottom - 60 ? 10 : 0;
                if (d) { box.scrollTop += d; show(); }
                raf = requestAnimationFrame(tick);
            };
            const begin = () => {
                on = true;
                ghost = el('img', { id: 'nm-ghost', src: img.src, alt: '' });
                line = el('div', { id: 'nm-drop' });
                document.body.append(ghost, line);
                document.body.classList.add('nm-dragging');
                widget.classList.add('nm-moving');
                if (touch && navigator.vibrate) { try { navigator.vibrate(20); } catch (err) { /* no */ } }
                box = scroller();
                show();
                raf = requestAnimationFrame(tick);
            };
            const still = (ev) => { if (on) ev.preventDefault(); }; // (no scrolling while it's dragged)
            const move = (ev) => {
                if (ev.pointerId !== e.pointerId) return;
                x = ev.clientX;
                y = ev.clientY;
                if (!on) {
                    if (Math.hypot(x - sx, y - sy) < 7) return;
                    if (touch) { end(); return; } // a scroll, not a hold
                    begin();
                }
                ev.preventDefault();
                show();
            };
            const key = (ev) => { if (ev.key === 'Escape' && on) { ev.preventDefault(); ev.stopPropagation(); cancel(); } };
            const up = (ev) => {
                if (ev.pointerId !== e.pointerId) return;
                const was = on;
                if (on) { x = ev.clientX; y = ev.clientY; img._dragged = true; show(); }
                const target = to;
                const away = was && outside();
                end();
                if (away && typeof app.dropNotePicture === 'function') {
                    const media = widget.closest('[data-note-media]') || widget;
                    app.dropNotePicture(img.src, x, y, /drawing/i.test(widget.getAttribute('title') || '') || (media.dataset && media.dataset.noteMedia === 'drawing'));
                    return;
                }
                if (!was || !target) return;
                const v = editor.editing.view.domConverter.mapDomToView(widget);
                const m = v && editor.editing.mapper.toModelElement(v);
                if (!m) return;
                const from = m.parent;
                editor.model.change((w) => {
                    const range = w.createRangeOn(m);
                    if (range.start.isEqual(target.pos) || range.end.isEqual(target.pos)) return;
                    w.move(range, target.pos);
                    // The plain line it stood on alone goes with it.
                    if (from !== m.parent && from.isEmpty && from.is('element', 'paragraph') && !from.hasAttribute('listItemId') && from.parent.childCount > 1) w.remove(from);
                    w.setSelection(m, 'after');
                });
            };
            const cancel = () => { if (on) img._dragged = true; end(); };
            const end = () => {
                clearTimeout(hold);
                cancelAnimationFrame(raf);
                window.removeEventListener('pointermove', move, true);
                window.removeEventListener('pointerup', up, true);
                window.removeEventListener('pointercancel', cancel, true);
                window.removeEventListener('keydown', key, true);
                img.removeEventListener('touchmove', still);
                if (ghost) ghost.remove();
                if (line) line.remove();
                document.body.classList.remove('nm-dragging');
                widget.classList.remove('nm-moving');
                on = false;
                setTimeout(() => { img._pressing = false; img._dragged = false; }, 60);
            };
            if (touch) hold = setTimeout(begin, 380);
            window.addEventListener('pointermove', move, true);
            window.addEventListener('pointerup', up, true);
            window.addEventListener('pointercancel', cancel, true);
            window.addEventListener('keydown', key, true);
            img.addEventListener('touchmove', still, { passive: false });
        });
    };

    // ----- Back to the last place -----
    // Whenever Notes comes on screen (opened, another view left, the page loaded)
    // the open note is at the place the cursor was last in it.
    let jumpedAt = 0;
    let touchedAt = 0;
    const setup = () => {
        const app = window.__flowchartApp;
        if (!app || !app.notesPanelBody) { setTimeout(setup, 300); return; }
        // (Not when something else sent the notes to a place of its own.)
        ['jumpToNotesTitle', 'openKbCardNotes'].forEach((name) => {
            const orig = proto[name];
            if (!orig) return;
            proto[name] = function (...args) { jumpedAt = Date.now(); return orig.apply(this, args); };
        });
        ['pointerdown', 'wheel', 'keydown', 'touchstart'].forEach(t => app.notesPanelBody.addEventListener(t, () => { touchedAt = Date.now(); }, { passive: true, capture: true }));
        const back = () => {
            const shownAt = Date.now();
            [60, 350, 900].forEach(ms => setTimeout(() => {
                if (touchedAt > shownAt || Date.now() - jumpedAt < 2500 || document.getElementById('notes-search-bar')) return;
                const entry = app._embeddedEditors && app._embeddedEditors.get(app._embeddedWanted);
                if (!entry || !entry.editor || !app.notesPanelBody.clientWidth) return;
                app.restoreNoteCaret(entry, true);
            }, ms));
        };
        let seen = false;
        if (typeof ResizeObserver !== 'undefined') {
            new ResizeObserver(() => {
                const on = app.notesPanelBody.clientWidth > 0;
                if (on && !seen) back();
                seen = on;
            }).observe(app.notesPanelBody);
        }
        // Closing the page straight after moving the cursor: kept too.
        const keep = () => {
            if (!app._embeddedEditors) return;
            app._embeddedEditors.forEach((en) => {
                if (!en.caretMoved || !en.editor || en.editor.state === 'destroyed') return;
                en.caretMoved = false;
                app.saveNoteCaret(en, en.editor);
            });
        };
        window.addEventListener('pagehide', keep);
        document.addEventListener('visibilitychange', () => { if (document.hidden) keep(); });
    };
    setup();
})();
