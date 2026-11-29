'use strict';
(() => {
    const END = '__end__';
    const $ = id => document.getElementById(id);
    let S = null;          // the app's state (see main.js)

    const el = (tag, props, ...kids) => {
        const e = document.createElement(tag);
        Object.assign(e, props || {});
        kids.forEach(k => e.append(k));
        return e;
    };
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    // With the note's panel showing, the box runs the full height of the screen (the panel takes the spare
    // room); otherwise it is as tall as what's in it.
    const panelShown = () => !$('note').classList.contains('hidden') && !$('panelwrap').classList.contains('hidden');
    const resize = () => {
        const full = panelShown();
        $('root').classList.toggle('full', full);
        if (full) window.fn.resize({ full: true }).then(() => requestAnimationFrame(() => { if (pinned()) scrollPanelTo($('heading').value, false); }));
        else window.fn.resize({ height: $('root').scrollHeight + 2 });
    };

    // ----- Pick lists drawn inside the box -----
    // The tab and heading choices are shown as a list inside the window (which grows to fit and is kept
    // on the screen), not as a system drop-down that can run off the bottom of the screen. The real
    // <select> stays, hidden, as the place the value lives.
    const pickers = [];
    const enhance = (sel) => {
        sel.style.display = 'none';
        const wrap = el('div', { className: 'picker' });
        const btn = el('button', { type: 'button', className: 'picker-btn' });
        const list = el('div', { className: 'picker-list hidden', role: 'listbox' });
        wrap.append(btn, list);
        sel.after(wrap);
        let hi = -1;
        let typed = '';
        let typedAt = 0;
        const isOpen = () => !list.classList.contains('hidden');
        const label = () => { const o = sel.options[sel.selectedIndex]; btn.textContent = o ? o.textContent.trim() : ''; };
        const mark = (i) => {
            hi = i;
            Array.from(list.children).forEach((c, k) => c.classList.toggle('hi', k === i));
            const c = list.children[i];
            if (c && c.scrollIntoView) c.scrollIntoView({ block: 'nearest' });
        };
        const build = () => {
            list.replaceChildren(...Array.from(sel.options).map((o, i) => {
                const item = el('div', { className: 'picker-item' + (i === sel.selectedIndex ? ' sel' : ''), textContent: o.textContent, role: 'option' });
                item.addEventListener('mousedown', (e) => { e.preventDefault(); choose(i); });
                item.addEventListener('mousemove', () => { if (hi !== i) mark(i); });
                return item;
            }));
        };
        const close = () => { if (!isOpen()) return; list.classList.add('hidden'); resize(); };
        const open = () => {
            pickers.forEach(p => { if (p.sel !== sel) p.close(); });
            build();
            list.classList.remove('hidden');
            mark(Math.max(0, sel.selectedIndex));
            resize();
        };
        const choose = (i) => {
            sel.selectedIndex = i;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            label();
            close();
            btn.focus();
        };
        btn.addEventListener('click', () => { if (isOpen()) close(); else open(); });
        btn.addEventListener('keydown', (e) => {
            const n = sel.options.length;
            if (e.key === 'Escape' && isOpen()) { e.preventDefault(); e.stopPropagation(); close(); return; }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!isOpen()) { open(); return; }
                mark(Math.min(n - 1, Math.max(0, hi + (e.key === 'ArrowDown' ? 1 : -1))));
            } else if ((e.key === 'Enter' || e.key === ' ') && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                if (isOpen()) choose(Math.max(0, hi)); else open();
            } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                // typing jumps to the first entry that starts with what was typed
                const now = Date.now();
                typed = (now - typedAt > 800 ? '' : typed) + e.key.toLowerCase();
                typedAt = now;
                const at = Array.from(sel.options).findIndex(o => o.textContent.trim().replace(/^↳\s*/, '').toLowerCase().startsWith(typed));
                if (at >= 0) { if (!isOpen()) open(); mark(at); }
            }
        });
        document.addEventListener('mousedown', (e) => { if (isOpen() && !wrap.contains(e.target)) close(); });
        const sync = () => { label(); if (isOpen()) build(); };
        new MutationObserver(sync).observe(sel, { childList: true });
        label();
        pickers.push({ sel, sync, close });
    };
    const refreshPickers = () => pickers.forEach(p => p.sync());
    const tabs = () => (S && S.targets && S.targets.tabs) || [];
    // What was chosen is remembered for the program in front, so coming back to it starts on the same choice.
    const remember = () => window.fn.select({ tab: $('tab').value, heading: $('heading').value });
    const tabByKey = k => tabs().find(t => t.key === k);
    const headLabel = (t, value) => {
        if (!value || value === END) return 'top';
        const h = t && t.headings.find(x => x.value === value);
        return h ? h.label.replace(/^\s*↳\s*/, '') : value.split('|').slice(1).join('|');
    };

    // ----- Set-up -----
    const showSetup = (msg, err) => {
        $('note').classList.add('hidden');
        $('setup').classList.remove('hidden');
        window.fn.keepOpen({ on: true });
        $('s-url').value = S.url || '';
        $('s-key').value = S.key || '';
        $('s-id').value = S.syncId || '';
        const st = $('s-status');
        st.textContent = msg || '';
        st.classList.toggle('err', !!err);
        resize();
    };
    const setupStatus = (t, err) => { $('s-status').textContent = t; $('s-status').classList.toggle('err', !!err); resize(); };

    const connect = async () => {
        setupStatus('Checking...');
        const r = await window.fn.saveConfig({ url: $('s-url').value, key: $('s-key').value, syncId: $('s-id').value });
        if (r.error) { setupStatus(r.error, true); return; }
        S = r;
        $('setup').classList.add('hidden');
        window.fn.keepOpen({ on: false });
        render(true);
        $('text').focus();
    };
    $('s-save').addEventListener('click', connect);
    ['s-url', 's-key', 's-id'].forEach(id => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); }));

    // ----- The note box -----
    const render = (fresh) => {
        if (!S.configured) { showSetup('', false); return; }
        $('setup').classList.add('hidden');
        $('note').classList.remove('hidden');
        window.fn.keepOpen({ on: false });
        const p = S.program;
        $('prog').replaceChildren('Note for ', el('b', { textContent: p.name }), p.title ? ` - ${p.title}` : '');
        $('prog').title = p.title || '';

        const prevTab = $('tab').value;
        const prevHead = $('heading').value;
        const tabSel = $('tab');
        tabSel.replaceChildren(...tabs().map(t => el('option', { value: t.key, textContent: (t.chart ? t.chart + ' - ' : '') + t.label })));
        const fillHeads = (keep) => {
            const t = tabByKey(tabSel.value);
            const sel = $('heading');
            sel.replaceChildren(el('option', { value: END, textContent: '(top of the note)' }), ...((t && t.headings) || []).map(h => el('option', { value: h.value, textContent: h.label })));
            if (keep && Array.from(sel.options).some(o => o.value === keep)) sel.value = keep;
        };
        if (fresh || !prevTab || !tabByKey(prevTab)) {
            // the choice remembered for this program, else one of its favourites (see picksFor in main.js)
            const pick = (S.picks || []).find(x => tabByKey(x.tab));
            if (pick) { tabSel.value = pick.tab; fillHeads(pick.heading); }
            else fillHeads(null);
        } else { tabSel.value = prevTab; fillHeads(prevHead); }
        if (fresh || tabSel.value !== prevTab || $('heading').value !== prevHead) scrollToTarget = true;
        drawFavs();
        refreshPickers();
        $('add').disabled = !tabs().length;
        if (!tabs().length) setStatus('Open the flowchart website once (with the same Sync ID) so it can publish your note tabs here.', true);
        else if (S.queued) setStatus(`${S.queued} note${S.queued === 1 ? '' : 's'} waiting to send.`, false);
        else setStatus('', false);
        resize();
    };

    const setStatus = (t, err) => { $('status').textContent = t; $('status').classList.toggle('err', !!err); };

    const drawFavs = () => {
        const box = $('favs');
        const cur = { tab: $('tab').value, heading: $('heading').value };
        const chips = [];
        const choose = (f) => { $('tab').value = f.tab; fillHeadsFor(f.tab, f.heading); scrollToTarget = true; drawFavs(); remember(); };
        const fillHeadsFor = (tab, heading) => {
            $('tab').value = tab;
            const t = tabByKey(tab);
            const sel = $('heading');
            sel.replaceChildren(el('option', { value: END, textContent: '(top of the note)' }), ...((t && t.headings) || []).map(h => el('option', { value: h.value, textContent: h.label })));
            if (Array.from(sel.options).some(o => o.value === heading)) sel.value = heading;
        };
        const chip = (f, own) => {
            const t = tabByKey(f.tab);
            if (!t) return null;
            const on = f.tab === cur.tab && (f.heading || END) === cur.heading;
            const c = el('span', { className: 'fav' + (on ? ' on' : '') + (own ? '' : ' web') });
            const b = el('button', { type: 'button', textContent: `★ ${t.label} › ${headLabel(t, f.heading)}`, title: own ? `A favourite for ${S.program.name}` : 'A favourite from the website' });
            b.addEventListener('click', () => choose(f));
            // Pointing at a favourite brings its Title / Subtitle to the top of the panel (if it's in the tab shown).
            b.addEventListener('mouseenter', () => { if (f.tab === previewFor) scrollPanelTo(f.heading || END, true); });
            b.addEventListener('mouseleave', () => { scrollPanelTo($('heading').value, true); });
            c.append(b);
            if (own) {
                const d = el('button', { type: 'button', className: 'del', textContent: '✕', title: 'Delete this favourite' });
                d.addEventListener('click', async () => { S = await window.fn.favDel({ tab: f.tab, heading: f.heading }); render(false); });
                c.append(d);
            }
            return c;
        };
        // Only this program's own favourites - each program has its own.
        const own = S.programFavs || [];
        own.forEach(f => chips.push(chip(f, true)));
        const exists = own.some(f => f.tab === cur.tab && (f.heading || END) === cur.heading);
        const add = el('button', { type: 'button', className: 'addfav', disabled: exists || !cur.tab, textContent: exists ? `★ Favourite for ${S.program.name}` : `☆ Add favourite for ${S.program.name}` });
        add.addEventListener('click', async () => { S = await window.fn.favAdd({ tab: cur.tab, heading: cur.heading }); render(false); });
        box.replaceChildren(...chips.filter(Boolean), add);
        refreshPickers();
        // The panel follows the tab and heading chosen.
        if (previewFor !== $('tab').value) { saveEdit(); loadPreview(false); } else drawPreview();
    };

    // ----- Pictures pasted into the note -----
    const pictures = [];
    const MAX_SIDE = 1600;
    const tellDraft = () => window.fn.draft({ has: !!($('text').value.trim() || pictures.length || dirty) });
    const drawPics = () => {
        const box = $('pics');
        box.replaceChildren(...pictures.map((url, i) => {
            const wrap = el('div', { className: 'pic' });
            const img = el('img', { src: url, alt: 'pasted picture' });
            const x = el('button', { type: 'button', textContent: '✕', title: 'Remove this picture' });
            x.addEventListener('click', () => { pictures.splice(i, 1); drawPics(); tellDraft(); resize(); });
            wrap.append(img, x);
            return wrap;
        }));
        if (previewFor === $('tab').value) drawPreview();
        resize();
    };
    // A pasted picture is shrunk first (longest side 1600 px, JPEG) so the note stays small.
    const shrink = (blob) => new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(img.naturalWidth * k));
            c.height = Math.max(1, Math.round(img.naturalHeight * k));
            const g = c.getContext('2d');
            g.fillStyle = '#ffffff';            // transparent parts become white in a JPEG
            g.fillRect(0, 0, c.width, c.height);
            g.drawImage(img, 0, 0, c.width, c.height);
            URL.revokeObjectURL(url);
            resolve(c.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That picture could not be read.')); };
        img.src = url;
    });
    $('text').addEventListener('paste', async (e) => {
        const items = Array.from((e.clipboardData && e.clipboardData.items) || []).filter(i => i.kind === 'file' && /^image\//.test(i.type));
        if (!items.length) return; // plain text pastes as usual
        e.preventDefault();
        for (const it of items) {
            const blob = it.getAsFile();
            if (!blob) continue;
            try {
                if (pictures.length >= 8) { setStatus('That is the most pictures one note can hold (8).', true); break; }
                pictures.push(await shrink(blob));
            } catch (err) { setStatus(err.message, true); }
        }
        drawPics();
        tellDraft();
    });
    $('text').addEventListener('input', tellDraft);

    // ----- The panel: the chosen tab's note (editable), and where this note will go -----
    const ALLOWED = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'MARK', 'SPAN', 'BR', 'BLOCKQUOTE', 'CODE', 'PRE', 'TABLE', 'TBODY', 'THEAD', 'TR', 'TD', 'TH', 'LABEL', 'INPUT', 'FIGURE']);
    const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'BASE', 'FORM', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'MATH', 'IMG', 'VIDEO', 'AUDIO']);
    const MARKS = /[⁠-⁤​]/g;
    // The note as plain formatting only: no scripts, links, styles or other attributes.
    const tidy = (root) => {
        Array.from(root.childNodes).forEach((n) => {
            if (n.nodeType === 3) { n.textContent = n.textContent.replace(MARKS, ''); return; }
            if (n.nodeType !== 1) { n.remove(); return; }
            if (DROP.has(n.tagName)) { n.remove(); return; }
            tidy(n);
            if (!ALLOWED.has(n.tagName)) { n.replaceWith(...Array.from(n.childNodes)); return; }
            const keep = {};
            if (n.tagName === 'INPUT') { if (n.getAttribute('type') !== 'checkbox') { n.remove(); return; } keep.type = 'checkbox'; keep.disabled = ''; if (n.hasAttribute('checked')) keep.checked = ''; }
            if (n.tagName === 'UL' && /\btodo-list\b/.test(n.getAttribute('class') || '')) keep.class = 'todo-list';
            // a highlight keeps its colour
            if (n.tagName === 'MARK' && /^marker-[a-z]+$/.test(n.getAttribute('class') || '')) keep.class = n.getAttribute('class');
            Array.from(n.attributes).forEach(at => n.removeAttribute(at.name));
            Object.entries(keep).forEach(([k, v]) => n.setAttribute(k, v));
        });
    };
    // Its picture markers as the small copies the website sent (each remembers its marker, so an edited
    // note goes back with the marker, not the picture).
    const showPictures = (root, media) => {
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const hits = [];
        while (walk.nextNode()) if (/\[\[(image|drawing):[A-Za-z0-9_-]+\]\]/.test(walk.currentNode.textContent)) hits.push(walk.currentNode);
        hits.forEach((t) => {
            const frag = document.createDocumentFragment();
            t.textContent.split(/(\[\[(?:image|drawing):[A-Za-z0-9_-]+\]\])/).forEach((part) => {
                const m = /^\[\[(image|drawing):([A-Za-z0-9_-]+)\]\]$/.exec(part);
                if (!m) { if (part) frag.append(part); return; }
                const src = media[`${m[1]}:${m[2]}`];
                const pic = (src && /^data:image\//.test(src)) ? el('img', { src, alt: m[1] }) : el('span', { textContent: m[1] === 'drawing' ? '🎨' : '🖼' });
                pic.dataset.m = part;
                pic.contentEditable = 'false';
                frag.append(pic);
            });
            t.replaceWith(frag);
        });
    };
    let lastPreview = null;
    const headingOf = (h) => `${h.tagName === 'H4' ? 4 : 5}|${h.textContent.replace(MARKS, '').replace(/\s+/g, ' ').trim()}`;

    // What the panel was drawn from: each top-level block's original HTML (an untouched block goes back
    // exactly as it came, with everything the website keeps on it) and how it looked when drawn.
    let rawBlocks = [];
    let drawnBlocks = [];
    let baseHtml = '';       // the note the panel shows (what an edit is made from)
    let editTab = '';        // the tab the panel shows
    let dirty = false;       // edited here, not sent yet
    let scrollToTarget = true;
    // Just after the box opens the chosen Title / Subtitle is kept at the top of the panel - through the box
    // growing to full height and the fresh copy of the note coming in - until the panel is scrolled by hand.
    let pinUntil = 0;
    const pinned = () => Date.now() < pinUntil;
    const pin = () => { pinUntil = Date.now() + 2500; };
    ['wheel', 'mousedown', 'keydown', 'touchstart'].forEach(t => $('preview').addEventListener(t, () => { pinUntil = 0; }, { passive: true }));
    const norm = (n) => {
        const c = n.cloneNode(true);
        const strip = (x) => {
            if (x.nodeType !== 1) return;
            x.removeAttribute('data-b');
            x.removeAttribute('title');
            x.classList.remove('target');
            if (x.getAttribute('class') === '') x.removeAttribute('class');
            Array.from(x.children).forEach(strip);
        };
        strip(c);
        return c.outerHTML;
    };
    const markTarget = () => {
        const box = $('preview');
        const want = $('heading').value;
        let target = null;
        box.querySelectorAll('h4, h5').forEach((h) => {
            const on = headingOf(h) === want;
            h.classList.toggle('target', on);
            if (on && !target) target = h;
        });
        return target;
    };
    // Scrolls the panel so a heading (a "4|Title" / "5|Subtitle" value) is at the top.
    const scrollPanelTo = (value, smooth) => {
        const box = $('preview');
        if (!value || value === END) { box.scrollTo({ top: 0, behavior: smooth ? 'smooth' : 'auto' }); return; }
        const h = Array.from(box.querySelectorAll('h4, h5')).find(x => headingOf(x) === value);
        if (h) box.scrollTo({ top: Math.max(0, h.offsetTop - 4), behavior: smooth ? 'smooth' : 'auto' });
    };
    const editing = () => document.activeElement === $('preview') || dirty;

    const drawPreview = () => {
        const box = $('preview');
        const wrap = $('panelwrap');
        const p = lastPreview;
        if (!p || (p.html === null && !(p.waiting || []).length)) { wrap.classList.add('hidden'); resize(); return; }
        const wasHidden = wrap.classList.contains('hidden');
        wrap.classList.remove('hidden');
        if (wasHidden) resize();
        // Being edited: left as it is (only the chosen heading is marked).
        if (editing() && editTab === previewFor) { markTarget(); return; }
        const keepScroll = box.scrollTop;
        editTab = previewFor;
        baseHtml = p.html || '';
        box.contentEditable = p.html === null ? 'false' : 'true';
        box.dataset.ph = p.html === null ? 'This note hasn\'t been shared by the website yet - open the website once.' : '(empty note - click to write in it)';
        const doc = new DOMParser().parseFromString(`<body>${p.html || ''}</body>`, 'text/html');
        rawBlocks = [];
        const shown = [];
        Array.from(doc.body.childNodes).forEach((n) => {
            if (n.nodeType === 3) { if (!n.textContent.trim()) return; const pp = doc.createElement('p'); pp.textContent = n.textContent; rawBlocks.push(esc(n.textContent)); shown.push(pp); return; }
            if (n.nodeType !== 1) return;
            rawBlocks.push(n.outerHTML);
            shown.push(n.cloneNode(true));
        });
        // Each block keeps its number, so an untouched one goes back exactly as it came. (A block that
        // tidying turns into something else - several pieces, or nothing - is shown inside a holder.)
        box.replaceChildren();
        drawnBlocks = [];
        shown.forEach((n, i) => {
            const w = document.createElement('div');
            w.append(n);
            tidy(w);
            showPictures(w, p.media || {});
            const one = w.childNodes.length === 1 && w.firstChild.nodeType === 1 ? w.firstChild : null;
            const k = one || w;
            k.dataset.b = String(i);
            drawnBlocks[i] = norm(k);
            box.append(k);
        });
        const target = markTarget();
        box.querySelectorAll('h4, h5').forEach((h) => { h.title = 'Alt+click: put the note under this heading'; });
        // Where it will go: notes sent but not in yet, then what's being typed / pasted.
        const want = $('heading').value;
        const block = (text, images, tag) => {
            const d = el('div', { className: 'pending' });
            d.contentEditable = 'false';
            d.append(el('div', { className: 'tag', textContent: tag }));
            String(text || '').split(/\n/).map(l => l.trim()).filter(Boolean).forEach(l => d.append(el('div', { textContent: `☐ ${l}` })));
            (images || []).forEach(src => d.append(el('img', { src, alt: 'picture' })));
            return d;
        };
        const blocks = [];
        (p.waiting || []).filter(w => (w.heading || END) === want).forEach(w => blocks.push(block(w.text, w.images, 'Sent - waiting for the website to add it')));
        if ($('text').value.trim() || pictures.length) blocks.push(block($('text').value, pictures, 'This note goes here'));
        if (target) {
            let at = target;
            // (under the blank line a heading keeps below it, as the website puts it)
            const nx = target.nextElementSibling;
            if (nx && nx.tagName === 'P' && !nx.textContent.trim() && !nx.querySelector('img')) at = nx;
            at.after(...blocks);
        } else box.prepend(...blocks);
        // The chosen Title / Subtitle comes to the top when the box opens or the choice changes.
        if (scrollToTarget || pinned()) { scrollToTarget = false; scrollPanelTo(want, false); return; }
        box.scrollTop = keepScroll;
        if (blocks.length && blocks[blocks.length - 1].offsetTop + blocks[blocks.length - 1].offsetHeight > box.scrollTop + box.clientHeight) blocks[blocks.length - 1].scrollIntoView({ block: 'nearest' });
    };
    let previewFor = '';
    const loadPreview = async (force) => {
        const tab = $('tab').value;
        if (!tab) { lastPreview = null; drawPreview(); return; }
        const r = await window.fn.preview({ tab, force: !!force });
        if (!r || r.error || $('tab').value !== tab) return;
        if (previewFor !== tab) scrollToTarget = true;
        lastPreview = r;
        previewFor = tab;
        drawPreview();
    };
    // While the box is open the panel keeps up with the note.
    setInterval(() => { if (document.visibilityState === 'visible' && !$('note').classList.contains('hidden')) loadPreview(false); }, 5000);
    $('text').addEventListener('input', () => { if (previewFor === $('tab').value) drawPreview(); });

    // ----- Editing the panel -----
    // The edited note goes back as HTML the website's notes understand: paragraphs, Title/Subtitle headings,
    // bullet lists and checklists (with their tick boxes), pictures as their [[image:id]] markers.
    const todoItem = (li, doc) => {
        const checked = !!li.querySelector(':scope > input[type=checkbox][checked], :scope > label > input[type=checkbox][checked]');
        const nested = Array.from(li.children).filter(c => c.tagName === 'UL' || c.tagName === 'OL');
        nested.forEach(n => n.remove());
        li.querySelectorAll('input').forEach(i => i.remove());
        li.querySelectorAll('label').forEach(l => l.replaceWith(...Array.from(l.childNodes)));
        const out = doc.createElement('li');
        const lab = doc.createElement('label');
        lab.className = 'todo-list__label';
        const box = doc.createElement('input');
        box.type = 'checkbox';
        box.setAttribute('disabled', 'disabled');
        if (checked) box.setAttribute('checked', 'checked');
        const span = doc.createElement('span');
        span.className = 'todo-list__label__description';
        // (a span that only wraps the text is the old description: its insides are used)
        const only = li.childNodes.length === 1 && li.firstChild.nodeType === 1 && li.firstChild.tagName === 'SPAN' ? li.firstChild : li;
        span.append(...Array.from(only.childNodes));
        if (span.firstChild && span.firstChild.nodeType === 3) span.firstChild.textContent = span.firstChild.textContent.replace(/^[\s​]+/, '');
        lab.append(box, span);
        out.append(lab, ...nested);
        return out;
    };
    const cleanBlock = (n) => {
        const doc = document.implementation.createHTMLDocument('');
        let c = doc.importNode(n, true);
        // pictures back to their markers; anything else pasted as a picture is left out
        if (c.nodeType === 1 && c.dataset.m) c = doc.createTextNode(c.dataset.m);
        if (c.nodeType === 3) { const pp = doc.createElement('p'); pp.append(c); c = pp; }
        c.querySelectorAll('[data-m]').forEach(x => x.replaceWith(doc.createTextNode(x.dataset.m)));
        // a DIV the editor made for a new line is a paragraph
        if (c.tagName === 'DIV') { const pp = doc.createElement('p'); pp.append(...Array.from(c.childNodes)); c = pp; }
        c.querySelectorAll('div').forEach((d) => { d.after(doc.createElement('br')); d.replaceWith(...Array.from(d.childNodes)); });
        const w = doc.createElement('div');
        w.append(c);
        // a paragraph the editor put a list (or other block) inside: the blocks stand on their own, the text around them in paragraphs
        const BLOCK = /^(UL|OL|P|H[1-6]|BLOCKQUOTE|PRE|TABLE|FIGURE|DIV)$/;
        Array.from(w.querySelectorAll('p')).reverse().forEach((pp) => {
            if (!Array.from(pp.children).some(k => BLOCK.test(k.tagName))) return;
            const parts = [];
            let run = null;
            Array.from(pp.childNodes).forEach((k) => {
                if (k.nodeType === 1 && BLOCK.test(k.tagName)) { run = null; parts.push(k); return; }
                if (!run) { run = doc.createElement('p'); parts.push(run); }
                run.append(k);
            });
            pp.replaceWith(...parts.filter(x => x.tagName !== 'P' || x.textContent.trim() || x.querySelector('br') || x.children.length));
        });
        tidy(w);
        // a list put straight inside a list (what indenting makes) goes into the item above it
        w.querySelectorAll('ul > ul, ul > ol, ol > ul, ol > ol').forEach((inner) => {
            const prev = inner.previousElementSibling;
            if (prev && prev.tagName === 'LI') prev.append(inner); else { const li = doc.createElement('li'); inner.before(li); li.append(inner); }
        });
        // nested lists inside a checklist are checklists too
        w.querySelectorAll('ul.todo-list ul:not(.todo-list)').forEach(u => u.classList.add('todo-list'));
        w.querySelectorAll('ul.todo-list > li').forEach(li => li.replaceWith(todoItem(li, doc)));
        // an empty paragraph keeps a line break, as the notes do
        w.querySelectorAll('p').forEach((pp) => { if (!pp.textContent.trim() && !pp.querySelector('br')) pp.innerHTML = '<br>'; });
        return w.innerHTML;
    };
    // The panel as the note's HTML, and the blocks renumbered for the next edit.
    const serialize = () => {
        const box = $('preview');
        const out = [];
        const nextRaw = [];
        const nextDrawn = [];
        const used = new Set();
        Array.from(box.childNodes).forEach((n) => {
            if (n.nodeType === 1 && n.classList.contains('pending')) return;
            if (n.nodeType === 3 && !n.textContent.trim()) return;
            if (n.nodeType !== 1 && n.nodeType !== 3) return;
            let html;
            const i = n.nodeType === 1 ? n.dataset.b : undefined;
            if (i !== undefined && !used.has(i) && rawBlocks[i] !== undefined && norm(n) === drawnBlocks[i]) { html = rawBlocks[i]; used.add(i); }
            else html = cleanBlock(n);
            if (!html) return;
            out.push(html);
            if (n.nodeType === 1) { n.dataset.b = String(nextRaw.length); nextRaw.push(html); nextDrawn.push(norm(n)); }
        });
        return { html: out.join(''), nextRaw, nextDrawn };
    };
    let saveTimer = null;
    let saving = null;
    const savedNote = (t, err) => { $('saved').textContent = t; $('saved').classList.toggle('err', !!err); };
    const saveEdit = async () => {
        clearTimeout(saveTimer);
        if (!dirty) return;
        if (saving) { await saving; if (!dirty) return; }
        const tab = editTab;
        const s = serialize();
        dirty = false;
        tellDraft();
        if (s.html === baseHtml) { savedNote(''); return; }
        const base = baseHtml;
        rawBlocks = s.nextRaw;
        drawnBlocks = s.nextDrawn;
        baseHtml = s.html;
        if (lastPreview && previewFor === tab) lastPreview.html = s.html;
        savedNote('Saving...');
        saving = window.fn.sendEdit({ tab, base, html: s.html });
        const r = await saving;
        saving = null;
        if (r && r.error) savedNote(r.error, true);
        else if (r && !r.sent) savedNote('Saved here - goes to the website when there is a connection');
        else savedNote('Saved - the website takes it in within a few seconds');
    };
    const changed = () => {
        dirty = true;
        tellDraft();
        savedNote('Editing...');
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveEdit, 1500);
    };
    const panel = $('preview');
    try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch (e) { /* the default */ }
    panel.addEventListener('input', changed);
    panel.addEventListener('blur', () => { saveEdit(); });
    window.addEventListener('blur', () => { saveEdit(); });
    // Pasting into the panel pastes the text only.
    panel.addEventListener('paste', (e) => {
        e.preventDefault();
        const t = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
        if (t) document.execCommand('insertText', false, t);
    });
    // Alt+click on a Title / Subtitle puts the note under it.
    panel.addEventListener('click', (e) => {
        if (!e.altKey) return;
        const h = e.target.closest && e.target.closest('h4, h5');
        if (!h || !panel.contains(h)) return;
        const v = headingOf(h);
        const sel = $('heading');
        if (!Array.from(sel.options).some(o => o.value === v)) return;
        e.preventDefault();
        sel.value = v;
        sel.dispatchEvent(new Event('change'));
    });
    // Where the cursor is in the panel.
    const caretBlock = () => {
        const s = window.getSelection();
        if (!s || !s.rangeCount) return null;
        let n = s.anchorNode;
        if (!n || !panel.contains(n)) return null;
        if (n.nodeType === 3) n = n.parentNode;
        return n;
    };
    const listOf = (n) => { const l = n && n.closest && n.closest('ul, ol'); return l && panel.contains(l) ? l : null; };
    const asTodo = (ul, on) => {
        ul.classList.toggle('todo-list', on);
        if (!ul.classList.length) ul.removeAttribute('class');
        Array.from(ul.children).forEach((li) => {
            if (li.tagName !== 'LI') return;
            const box = li.querySelector(':scope > input[type=checkbox], :scope > label > input[type=checkbox]');
            if (on && !box) { const i = document.createElement('input'); i.type = 'checkbox'; i.disabled = true; i.contentEditable = 'false'; li.prepend(i, ' '); }
            if (!on && box) { box.remove(); li.querySelectorAll(':scope > label').forEach(l => l.replaceWith(...Array.from(l.childNodes))); }
        });
    };
    const tool = (id, fn) => {
        const b = $(id);
        b.addEventListener('mousedown', e => e.preventDefault()); // the cursor stays in the panel
        b.addEventListener('click', () => {
            if (panel.contentEditable !== 'true') return;
            if (document.activeElement !== panel) panel.focus();
            fn();
            changed();
        });
    };
    tool('t-text', () => {
        const l = listOf(caretBlock());
        if (l) document.execCommand(l.tagName === 'OL' ? 'insertOrderedList' : 'insertUnorderedList');
        document.execCommand('formatBlock', false, 'p');
    });
    tool('t-bullet', () => {
        const l = listOf(caretBlock());
        if (l && l.classList.contains('todo-list')) { asTodo(l, false); return; }
        document.execCommand('insertUnorderedList');
    });
    tool('t-todo', () => {
        let l = listOf(caretBlock());
        if (l && l.classList.contains('todo-list')) return;
        if (!l) { document.execCommand('insertUnorderedList'); l = listOf(caretBlock()); }
        if (l) asTodo(l, true);
    });
    tool('t-in', () => document.execCommand('indent'));
    tool('t-out', () => document.execCommand('outdent'));
    panel.addEventListener('keydown', (e) => {
        // Tab / Shift+Tab indent a list item
        if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            if (listOf(caretBlock())) { document.execCommand(e.shiftKey ? 'outdent' : 'indent'); changed(); }
            return;
        }
        // "- " or "* " at the start of a line starts a bulleted list, "[] " a checklist
        if (e.key === ' ' && !listOf(caretBlock())) {
            const s = window.getSelection();
            const n = s && s.anchorNode;
            if (n && n.nodeType === 3 && s.isCollapsed) {
                const before = n.textContent.slice(0, s.anchorOffset);
                const blk = n.parentNode && n.parentNode.closest ? n.parentNode.closest('p, div, h4, h5, h6') || panel : panel;
                const atStart = !(n.previousSibling) && (n.parentNode === blk || n.parentNode.firstChild === n);
                if (atStart && /^\s*[-*]$|^\s*\[\]$/.test(before)) {
                    e.preventDefault();
                    const todo = /\[\]$/.test(before);
                    n.textContent = n.textContent.slice(s.anchorOffset);
                    if (!n.textContent) n.textContent = '​';
                    const r = document.createRange();
                    r.setStart(n, 0);
                    r.collapse(true);
                    s.removeAllRanges();
                    s.addRange(r);
                    document.execCommand('insertUnorderedList');
                    const l = listOf(caretBlock());
                    if (todo && l) asTodo(l, true);
                    changed();
                }
            }
        }
        // Esc leaves the panel (and the box, as everywhere else) - saving first
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); saveEdit().finally(() => window.fn.hide()); }
    });

    const submit = async () => {
        await saveEdit();
        const text = $('text').value;
        if (!text.trim() && !pictures.length) { $('text').focus(); return; }
        $('add').disabled = true;
        const r = await window.fn.send({ text, tab: $('tab').value, heading: $('heading').value, images: pictures.slice() });
        $('add').disabled = false;
        if (r.error) { setStatus(r.error, true); return; }
        $('text').value = '';
        pictures.length = 0;
        drawPics();
        tellDraft();
        await window.fn.hide();
    };
    const hideBox = () => saveEdit().finally(() => window.fn.hide());

    // A tab/heading list that is open is drawn by the system, outside this window: while one is
    // open, the pointer being over it doesn't count as leaving the corner.
    ['tab', 'heading'].forEach((id) => {
        $(id).addEventListener('mousedown', () => window.fn.cornerHold({ on: true }));
        $(id).addEventListener('keydown', () => window.fn.cornerHold({ on: true }));
        $(id).addEventListener('change', () => window.fn.cornerHold({ on: false }));
        $(id).addEventListener('blur', () => window.fn.cornerHold({ on: false }));
    });

    ['tab', 'heading'].forEach(id => enhance($(id)));

    $('add').addEventListener('click', submit);
    $('cancel').addEventListener('click', hideBox);
    $('tab').addEventListener('change', () => {
        const t = tabByKey($('tab').value);
        $('heading').replaceChildren(el('option', { value: END, textContent: '(top of the note)' }), ...((t && t.headings) || []).map(h => el('option', { value: h.value, textContent: h.label })));
        scrollToTarget = true;
        drawFavs();
        remember();
    });
    $('heading').addEventListener('change', () => { drawFavs(); scrollPanelTo($('heading').value, true); remember(); });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); hideBox(); return; }
        // Enter adds the note; Shift+Enter is a new line (each line becomes a checklist item).
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target && e.target.id === 'text') { e.preventDefault(); submit(); return; }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });
    window.fn.onOpen(async ({ fresh, corner }) => {
        $('hint').classList.toggle('hidden', !corner);
        S = await window.fn.state();
        $('ver').textContent = `Fast note v${S.version || '?'} - ${S.where || ''}`;
        if (fresh) { $('text').value = ''; pictures.length = 0; drawPics(); }
        scrollToTarget = true;
        pin();
        savedNote('');
        tellDraft();
        render(!!fresh);
        if (S.configured) {
            loadPreview(true);
            $('text').focus();
            window.fn.refreshTargets().then((s2) => { if (s2 && !s2.error) { S = s2; render(false); } });
        } else $('s-url').focus();
    });
    window.fn.state().then((s) => { S = s; });
})();
