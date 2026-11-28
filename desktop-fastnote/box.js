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
    const tabs = () => (S && S.targets && S.targets.tabs) || [];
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
            const last = S.last && tabByKey(S.last.tab) ? S.last : null;
            if (last) { tabSel.value = last.tab; fillHeads(last.heading); }
            else fillHeads(null);
        } else { tabSel.value = prevTab; fillHeads(prevHead); }
        drawFavs();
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
        const choose = (f) => { $('tab').value = f.tab; fillHeadsFor(f.tab, f.heading); drawFavs(); };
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
        const own = S.programFavs || [];
        own.forEach(f => chips.push(chip(f, true)));
        ((S.targets && S.targets.favs) || []).forEach((f) => {
            if (!own.some(o => o.tab === f.tab && (o.heading || END) === (f.heading || END))) chips.push(chip(f, false));
        });
        const exists = own.some(f => f.tab === cur.tab && (f.heading || END) === cur.heading);
        const add = el('button', { type: 'button', className: 'addfav', disabled: exists || !cur.tab, textContent: exists ? `★ Favourite for ${S.program.name}` : `☆ Add favourite for ${S.program.name}` });
        add.addEventListener('click', async () => { S = await window.fn.favAdd({ tab: cur.tab, heading: cur.heading }); render(false); });
        box.replaceChildren(...chips.filter(Boolean), add);
    };

    const submit = async () => {
        const text = $('text').value;
        if (!text.trim()) { $('text').focus(); return; }
        $('add').disabled = true;
        const r = await window.fn.send({ text, tab: $('tab').value, heading: $('heading').value });
        $('add').disabled = false;
        if (r.error) { setStatus(r.error, true); return; }
        $('text').value = '';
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

    $('add').addEventListener('click', submit);
    $('cancel').addEventListener('click', () => window.fn.hide());
    $('tab').addEventListener('change', () => {
        const t = tabByKey($('tab').value);
        $('heading').replaceChildren(el('option', { value: END, textContent: '(top of the note)' }), ...((t && t.headings) || []).map(h => el('option', { value: h.value, textContent: h.label })));
        drawFavs();
    });
    $('heading').addEventListener('change', drawFavs);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); window.fn.hide(); }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });

    // Opened from a screen corner: the mouse leaving the corner adds what was typed.
    window.fn.onCornerEnd(async () => {
        $('hint').classList.add('hidden');
        if (!$('text').value.trim()) { window.fn.hide(); return; }
        await submit();
        // Couldn't be added (e.g. no tabs known yet): the box stays, with what was typed.
        if ($('text').value.trim()) window.fn.keepOpen({ on: true });
    });

    window.fn.onOpen(async ({ fresh, corner }) => {
        $('hint').classList.toggle('hidden', !corner);
        S = await window.fn.state();
        $('ver').textContent = `Fast note v${S.version || '?'} - ${S.where || ''}`;
        if (fresh) $('text').value = '';
        render(!!fresh);
        if (S.configured) {
            $('text').focus();
            window.fn.refreshTargets().then((s2) => { if (s2 && !s2.error) { S = s2; render(false); } });
        } else $('s-url').focus();
    });
    window.fn.state().then((s) => { S = s; });
})();
