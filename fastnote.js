// ===== Fast note =====
// A button always at the bottom left (every view, the drawing one too - hidden
// only while typing or while the on-screen keyboard is up). It opens a box to
// type a note in, and pickers for which note tab it goes in (only tabs shown in
// the notes' tab bar) and which heading in it (a Title or Subtitle, or the end).
// The note goes at the end of that heading's part. The last tab and heading are
// remembered for the next note.
(function () {
    if (typeof FlowchartViewer === 'undefined') return;
    const LAST_KEY = 'fast-note-last';
    const END = '__end__';
    const clean = s => String(s || '').replace(/[⁠-⁤​]/g, '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const Z = 2147483000;

    const style = document.createElement('style');
    style.textContent = `
        #fast-note-btn { position: fixed; left: 14px; bottom: 56px; z-index: ${Z}; width: 46px; height: 46px; border-radius: 50%;
            border: none; background: #ffcc00; color: #1d2430; font-size: 22px; cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,0.35);
            display: flex; align-items: center; justify-content: center; padding: 0; }
        #fast-note-btn.fn-hidden { display: none; }
        #fast-note-pop { position: fixed; left: 14px; bottom: 110px; z-index: ${Z}; width: min(360px, calc(100vw - 28px));
            padding: 12px; border-radius: 12px; background: var(--panel-bg, #222833); color: var(--text, #e6eef8);
            border: 1px solid rgba(255,255,255,0.14); box-shadow: 0 10px 30px rgba(0,0,0,0.4); font: 14px Arial, sans-serif;
            display: flex; flex-direction: column; gap: 8px; }
        html.theme-paper #fast-note-pop { background: #faf7ee; color: #2b2b27; border-color: #d8d2c0; }
        #fast-note-pop textarea { width: 100%; box-sizing: border-box; min-height: 90px; resize: vertical; padding: 8px; border-radius: 8px;
            border: 1px solid rgba(127,127,127,0.4); font: 14px Arial, sans-serif; background: transparent; color: inherit; }
        #fast-note-pop label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; opacity: 0.85; }
        #fast-note-pop select { padding: 6px; border-radius: 6px; font: 14px Arial, sans-serif; }
        #fast-note-pop .fn-row { display: flex; gap: 8px; justify-content: flex-end; }
        #fast-note-pop button { padding: 6px 14px; border-radius: 8px; border: 1px solid rgba(127,127,127,0.4); background: transparent;
            color: inherit; cursor: pointer; font: inherit; }
        #fast-note-pop button.fn-add { background: #ffcc00; border-color: #ffcc00; color: #1d2430; font-weight: bold; }
    `;
    document.head.append(style);

    const app = () => window.__flowchartApp;

    // The tabs shown in the notes' tab bar (not the hidden card-notes tab).
    const tabsInView = (a) => {
        const list = typeof a.getPinnedNotes === 'function' ? a.getPinnedNotes() : [];
        return list.filter(e => e && e.tab && !(typeof a.isHiddenNotesTab === 'function' && a.isHiddenNotesTab(e.tab)));
    };
    const headingsOf = (tab) => {
        const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
        return Array.from(doc.body.children).filter(n => n.tagName === 'H4' || n.tagName === 'H5')
            .map(n => ({ text: clean(n.textContent), level: n.tagName === 'H4' ? 4 : 5 })).filter(h => h.text);
    };
    const readLast = () => { try { return JSON.parse(localStorage.getItem(LAST_KEY) || 'null') || {}; } catch (e) { return {}; } };

    // Puts the text in the tab, at the end of the heading's part (or the note's end).
    const addNote = (a, entry, heading, text) => {
        if (typeof a.flushNotesEditors === 'function') { try { a.flushNotesEditors(); } catch (e) { /* as it is */ } }
        const tab = entry.tab;
        const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
        const html = text.split(/\n/).map(l => `<p>${l.trim() ? esc(l) : '&nbsp;'}</p>`).join('');
        const frag = doc.createElement('template');
        frag.innerHTML = html;
        const kids = Array.from(doc.body.children);
        let at = null; // insert before this (null: at the end)
        if (heading && heading !== END) {
            const [lv, ...rest] = heading.split('|');
            const want = rest.join('|');
            const level = Number(lv);
            const i = kids.findIndex(n => (n.tagName === `H${level}`) && clean(n.textContent) === want);
            if (i >= 0) {
                for (let j = i + 1; j < kids.length; j++) {
                    const t = kids[j].tagName;
                    if (t === 'H4' || (level === 5 && t === 'H5')) { at = kids[j]; break; }
                }
                // (Before any blank lines at the end of the part.)
                let prev = at ? at.previousElementSibling : doc.body.lastElementChild;
                while (prev && prev !== kids[i] && prev.tagName === 'P' && !clean(prev.textContent) && !prev.querySelector('img')) { at = prev; prev = prev.previousElementSibling; }
            }
        }
        if (at) doc.body.insertBefore(frag.content, at); else doc.body.append(frag.content);
        tab.content = doc.body.innerHTML;
        try { if (typeof a.refreshEmbeddedEditors === 'function') a.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
        try { if (typeof a.syncNotesPanesShowingTab === 'function') a.syncNotesPanesShowingTab(entry.scope, tab.id, tab.content); } catch (e) { /* drawn next time */ }
        if (entry.scope === 'global' && typeof a.saveGlobalNotesTabs === 'function') a.saveGlobalNotesTabs();
        if (typeof a.autosave === 'function') a.autosave();
        if (typeof a.scheduleCloudPush === 'function') { try { a.scheduleCloudPush(); } catch (e) { /* synced later */ } }
    };

    const closePop = () => { const p = document.getElementById('fast-note-pop'); if (p) p.remove(); update(); };

    const openPop = () => {
        const a = app();
        if (!a) return;
        if (document.getElementById('fast-note-pop')) { closePop(); return; }
        const tabs = tabsInView(a);
        if (!tabs.length) { if (a.showNotification) a.showNotification('No note tabs to add to - open one in the notes first.'); return; }
        const last = readLast();
        const pop = document.createElement('div');
        pop.id = 'fast-note-pop';
        const ta = document.createElement('textarea');
        ta.placeholder = 'Note...';
        const tabSel = document.createElement('select');
        tabs.forEach((e) => {
            const o = document.createElement('option');
            o.value = `${e.scope}:${e.tab.id}`;
            o.textContent = `${e.scope === 'global' ? '🌐 ' : ''}${clean(e.tab.name) || 'Note'}`;
            tabSel.append(o);
        });
        if (tabs.some(e => `${e.scope}:${e.tab.id}` === last.tab)) tabSel.value = last.tab;
        const headSel = document.createElement('select');
        const fillHeads = (keep) => {
            const e = tabs.find(x => `${x.scope}:${x.tab.id}` === tabSel.value);
            headSel.innerHTML = '';
            const end = document.createElement('option');
            end.value = END;
            end.textContent = '(end of the note)';
            headSel.append(end);
            (e ? headingsOf(e.tab) : []).forEach((h) => {
                const o = document.createElement('option');
                o.value = `${h.level}|${h.text}`;
                o.textContent = (h.level === 5 ? '    ↳ ' : '') + h.text;
                headSel.append(o);
            });
            if (keep && Array.from(headSel.options).some(o => o.value === keep)) headSel.value = keep;
        };
        fillHeads(last.tab === tabSel.value ? last.heading : null);
        tabSel.addEventListener('change', () => fillHeads(null));
        const lab = (text, el) => { const l = document.createElement('label'); l.append(text, el); return l; };
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'fn-add';
        add.textContent = 'Add note';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Cancel';
        const submit = () => {
            const text = ta.value.replace(/\s+$/, '');
            if (!text.trim()) { ta.focus(); return; }
            const e = tabs.find(x => `${x.scope}:${x.tab.id}` === tabSel.value);
            if (!e) return;
            try { localStorage.setItem(LAST_KEY, JSON.stringify({ tab: tabSel.value, heading: headSel.value })); } catch (err) { /* not kept */ }
            addNote(a, e, headSel.value, text);
            closePop();
            if (a.showNotification) a.showNotification(`Note added to "${clean(e.tab.name) || 'Note'}".`);
        };
        add.addEventListener('click', submit);
        cancel.addEventListener('click', closePop);
        ta.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
            if (e.key === 'Escape') { e.preventDefault(); closePop(); }
            e.stopPropagation();
        });
        const row = document.createElement('div');
        row.className = 'fn-row';
        row.append(cancel, add);
        pop.append(ta, lab('Tab', tabSel), lab('Under heading', headSel), row);
        ['mousedown', 'pointerdown', 'touchstart', 'click', 'keydown', 'wheel'].forEach(t => pop.addEventListener(t, e => e.stopPropagation()));
        document.body.append(pop);
        update();
        setTimeout(() => ta.focus(), 0);
    };

    // ----- The button: hidden while typing (outside the fast note) or with the keyboard up -----
    let btn = null;
    const typing = () => {
        const el = document.activeElement;
        if (!el || el === document.body) return false;
        if (el.closest && el.closest('#fast-note-pop')) return false;
        return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
            || (el.tagName === 'INPUT' && !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/i.test(el.type || ''));
    };
    const keyboardUp = () => {
        const vv = window.visualViewport;
        return !!(vv && window.innerHeight - vv.height > 150 && window.matchMedia('(pointer: coarse)').matches);
    };
    function update() {
        if (!btn) return;
        const pop = document.getElementById('fast-note-pop');
        btn.classList.toggle('fn-hidden', !!pop || typing() || keyboardUp());
    }
    const setup = () => {
        if (document.getElementById('fast-note-btn')) return;
        btn = document.createElement('button');
        btn.id = 'fast-note-btn';
        btn.type = 'button';
        btn.title = 'Fast note';
        btn.textContent = '🗒';
        btn.addEventListener('mousedown', e => e.preventDefault());
        btn.addEventListener('click', (e) => { e.stopPropagation(); openPop(); });
        document.body.append(btn);
        document.addEventListener('focusin', () => setTimeout(update, 0));
        document.addEventListener('focusout', () => setTimeout(update, 0));
        if (window.visualViewport) window.visualViewport.addEventListener('resize', update);
        // Keeps it on top of anything added later (the drawing screen, popups).
        new MutationObserver(() => { if (btn.nextSibling && !document.getElementById('fast-note-pop')) document.body.append(btn); })
            .observe(document.body, { childList: true });
        update();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup); else setup();
})();
