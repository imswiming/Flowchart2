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
    const resize = () => window.fn.resize({ height: $('root').scrollHeight + 2 });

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
                const at = Array.from(sel.options).findIndex(o => o.textContent.trim().replace(/^\u21B3\s*/, '').toLowerCase().startsWith(typed));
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
        const choose = (f) => { $('tab').value = f.tab; fillHeadsFor(f.tab, f.heading); drawFavs(); remember(); };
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
    };

    // ----- Pictures pasted into the note -----
    const pictures = [];
    const MAX_SIDE = 1600;
    const tellDraft = () => window.fn.draft({ has: !!($('text').value.trim() || pictures.length) });
    const drawPics = () => {
        const box = $('pics');
        box.replaceChildren(...pictures.map((url, i) => {
            const wrap = el('div', { className: 'pic' });
            const img = el('img', { src: url, alt: 'pasted picture' });
            const x = el('button', { type: 'button', textContent: '\u2715', title: 'Remove this picture' });
            x.addEventListener('click', () => { pictures.splice(i, 1); drawPics(); tellDraft(); resize(); });
            wrap.append(img, x);
            return wrap;
        }));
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

    const submit = async () => {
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
    $('cancel').addEventListener('click', () => window.fn.hide());
    $('tab').addEventListener('change', () => {
        const t = tabByKey($('tab').value);
        $('heading').replaceChildren(el('option', { value: END, textContent: '(top of the note)' }), ...((t && t.headings) || []).map(h => el('option', { value: h.value, textContent: h.label })));
        drawFavs();
        remember();
    });
    $('heading').addEventListener('change', () => { drawFavs(); remember(); });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); window.fn.hide(); return; }
        // Enter adds the note; Shift+Enter is a new line (each line becomes a checklist item).
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target && e.target.id === 'text') { e.preventDefault(); submit(); return; }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });
    window.fn.onOpen(async ({ fresh, corner }) => {
        $('hint').classList.toggle('hidden', !corner);
        S = await window.fn.state();
        $('ver').textContent = `Fast note v${S.version || '?'} - ${S.where || ''}`;
        if (fresh) { $('text').value = ''; pictures.length = 0; drawPics(); }
        tellDraft();
        render(!!fresh);
        if (S.configured) {
            $('text').focus();
            window.fn.refreshTargets().then((s2) => { if (s2 && !s2.error) { S = s2; render(false); } });
        } else $('s-url').focus();
    });
    window.fn.state().then((s) => { S = s; });
})();
