// ===== Fast note =====
// A button always at the bottom left (every view, the drawing one too - hidden
// only while typing or while the on-screen keyboard is up). It opens a box to
// type a note in, and pickers for which note tab it goes in (only tabs shown in
// the notes' tab bar) and which heading in it (a Title or Subtitle, or the end).
// The note goes at the top, straight under that heading. Phones and the wide site. The last tab and heading are
// remembered for the next note - for each view (flowchart, Kanban, Gantt, Notes, drawing...) on its
// own, and favourites can be kept for one view or for all of them.
(function () {
    if (typeof FlowchartViewer === 'undefined') return;
    const LAST_KEY = 'fast-note-last';
    const END = '__end__';
    const clean = s => String(s || '').replace(/[⁠-⁤​]/g, '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const Z = 2147483000;

    const style = document.createElement('style');
    style.textContent = `
        /* The same look as the node edit buttons (#node-tools-strip .nts-btn). */
        #fast-note-btn { position: fixed; left: 14px; bottom: 56px; z-index: ${Z}; width: 40px; height: 40px; border-radius: 10px;
            border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.06); color: #e6eef8; font-size: 18px; cursor: pointer;
            box-shadow: none; display: flex; align-items: center; justify-content: center; padding: 0; user-select: none; }
        html.theme-paper #fast-note-btn { border-color: #cfc4a9; background: rgba(0,0,0,0.05); color: #2b2b27; }
        #fast-note-btn.fn-hidden { display: none; }
        /* On a wide screen the button sits at the bottom right (the left side is the notes panel). */
        @media (min-width: 601px) { #fast-note-btn { left: auto; right: 14px; bottom: 14px; } }
        #fast-note-pop { position: fixed; top: 0; left: 50%; transform: translateX(-50%); z-index: ${Z}; width: min(360px, calc(100vw - 16px));
            max-height: 100vh; overflow-y: auto; box-sizing: border-box; overscroll-behavior: contain;
            padding: 8px 12px 12px; padding-top: max(8px, env(safe-area-inset-top)); border-radius: 0 0 12px 12px; background: var(--panel-bg, #222833); color: var(--text, #e6eef8);
            border: 1px solid rgba(255,255,255,0.14); box-shadow: 0 10px 30px rgba(0,0,0,0.4); font: 14px Arial, sans-serif;
            display: flex; flex-direction: column; gap: 8px; }
        html.theme-paper #fast-note-pop { background: #faf7ee; color: #2b2b27; border-color: #d8d2c0; }
        #fast-note-pop textarea { width: 100%; box-sizing: border-box; min-height: 90px; resize: vertical; padding: 8px; border-radius: 8px;
            border: 1px solid rgba(127,127,127,0.4); font: 14px Arial, sans-serif; background: transparent; color: inherit; }
        #fast-note-pop label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; opacity: 0.85; }
        #fast-note-pop select { padding: 6px; border-radius: 6px; font: 14px Arial, sans-serif; }
        #fast-note-pop .fn-row { display: flex; gap: 8px; justify-content: flex-end; position: sticky; top: 0; z-index: 1; padding-bottom: 2px; background: inherit; }
        #fast-note-pop button { padding: 6px 14px; border-radius: 8px; border: 1px solid rgba(127,127,127,0.4); background: transparent;
            color: inherit; cursor: pointer; font: inherit; }
        #fast-note-pop .fn-preview { max-height: 38vh; min-height: 80px; overflow-y: auto; border-radius: 8px;
            border: 1px solid rgba(127,127,127,0.35); padding: 4px 8px; background: var(--popup-bg, transparent); }
        #fast-note-pop .fn-preview .notes-editor-holder { display: block; }
        #fast-note-pop .fn-pic { align-self: flex-start; padding: 4px 10px; font-size: 13px; border-radius: 14px; }
        #fast-note-pop .fn-thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
        #fast-note-pop .fn-thumbs:empty { display: none; }
        #fast-note-pop .fn-thumb { position: relative; width: 56px; height: 56px; border-radius: 8px; overflow: hidden; border: 1px solid rgba(127,127,127,0.45); }
        #fast-note-pop .fn-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
        #fast-note-pop .fn-thumb button { position: absolute; top: 2px; right: 2px; width: 18px; height: 18px; padding: 0; border-radius: 50%; border: none; background: rgba(0,0,0,0.65); color: #fff; font-size: 11px; line-height: 18px; }
        #fast-note-pop .fn-favs { display: flex; flex-wrap: wrap; gap: 6px; }
        #fast-note-pop .fn-fav { display: inline-flex; align-items: center; border: 1px solid rgba(255,204,0,0.7); border-radius: 14px; overflow: hidden; }
        #fast-note-pop .fn-fav.on { background: rgba(255,204,0,0.25); }
        #fast-note-pop .fn-fav button { border: none; border-radius: 0; padding: 4px 8px; font-size: 13px; max-width: 220px;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #fast-note-pop .fn-fav .fn-fav-del { padding: 4px 8px; opacity: 0.7; }
        #fast-note-pop .fn-fav-add { padding: 4px 10px; font-size: 13px; border-radius: 14px; }
        #fast-note-pop .fn-fav-add:disabled { opacity: 0.55; cursor: default; }
        #fast-note-pop button.fn-add { background: #ffcc00; border-color: #ffcc00; color: #1d2430; font-weight: bold; }
    `;
    document.head.append(style);

    const app = () => window.__flowchartApp;

    // The menu's "Hide / Show quick note button" (phone menu only): kept on this device.
    // On a phone it is the phone menu's item, on a wide screen the ☰ menu's; each screen size keeps its own choice.
    const isPhone = () => window.matchMedia('(max-width: 600px)').matches;
    const hideKey = () => (isPhone() ? 'fast-note-button-hidden' : 'fast-note-button-hidden-wide');
    const buttonHidden = () => { try { return localStorage.getItem(hideKey()) === '1'; } catch (e) { return false; } };

    // ----- Views: favourites and the last pick are kept per view -----
    const VIEW_NAMES = { flowchart: 'Flowchart', notes: 'Notes', questions: 'Questions', pugh: 'Pugh matrix', morph: 'Morph matrix', kanban: 'Kanban', gantt: 'Gantt', drawing: 'Drawing' };
    // Where the last click (or tap) was: in the left panel, or anywhere else. (A click on the quick note itself
    // doesn't count.)
    let lastClick = 'chart';
    document.addEventListener('pointerdown', (e) => {
        const t = e.target;
        if (!t || !t.closest || t.closest('#fast-note-btn, #fast-note-pop')) return;
        lastClick = t.closest('#reflection-panel, #notes-panel-body, #notes-resize-handle') ? 'panel' : 'chart';
    }, true);
    // Which view is on screen right now.
    const currentView = (a) => {
        const ov = document.getElementById('drawing-overlay');
        if (ov && getComputedStyle(ov).display !== 'none') return 'drawing';
        // (Split screen: the one of the two last clicked.)
        const split = a && a._splitOn;
        if (split ? a._splitFocusKind === 'gantt' : document.body.classList.contains('gantt-mode')) return 'gantt';
        if (split ? a._splitFocusKind === 'kanban' : document.body.classList.contains('kanban-mode')) return 'kanban';
        const full = document.getElementById('notes-fullscreen-overlay');
        if (full && getComputedStyle(full).display !== 'none') return 'notes';
        const mode = a && a._leftPanelMode;
        const open = mode === 'pugh' ? a._pughPanelActive : mode === 'morph' ? a._morphPanelActive : mode === 'notes' ? a._notesTabActive : (a && a._reflectionPanelActive);
        // On a wide screen that panel (Notes / Pugh / Morph / Questions) sits beside the flowchart: which one you are
        // in is wherever you last clicked. A phone shows them one at a time, as views of their own.
        if (!isPhone() && lastClick !== 'panel') return 'flowchart';
        if (open) return VIEW_NAMES[mode] ? mode : 'questions';
        return 'flowchart';
    };
    const viewName = v => VIEW_NAMES[v] || 'this view';

    // The tabs shown in the notes' tab bar (not the hidden card-notes tab).
    const tabsInView = (a) => {
        const list = typeof a.getPinnedNotes === 'function' ? a.getPinnedNotes() : [];
        return list.filter(e => e && e.tab && !(typeof a.isHiddenNotesTab === 'function' && a.isHiddenNotesTab(e.tab)));
    };
    const headingsOf = (tab) => {
        const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
        // A heading whose name comes up more than once (each column in card notes) is
        // told apart by which one it is (nth, 0 = the first): its value says so.
        const seen = new Map();
        return Array.from(doc.body.children).filter(n => n.tagName === 'H4' || n.tagName === 'H5')
            .map(n => ({ text: clean(n.textContent), level: n.tagName === 'H4' ? 4 : 5 })).filter(h => h.text)
            .map((h) => { const k = `${h.level}|${h.text}`; const nth = seen.get(k) || 0; seen.set(k, nth + 1); return Object.assign(h, { nth }); });
    };
    // A heading's value (what a pick and a favourite keep): "level|text", and for a
    // repeated name which one it is after \u0001 - older values (no number) mean the first.
    const headVal = h => `${h.level}|${h.text}${h.nth ? `\u0001${h.nth}` : ''}`;
    const headText = v => String(v || '').split('\u0001')[0].split('|').slice(1).join('|');
    const headShown = (h, all) => (h.level === 5 ? '    ↳ ' : '') + h.text + (all.filter(x => x.level === h.level && x.text === h.text).length > 1 ? ` (${h.nth + 1})` : '');
    const FAV_KEY = 'fast-note-favourites';
    // Kept with the flowchart (fastNoteFavs in its data), so they sync. Ones kept
    // on this device before then move there the first time.
    const favId = () => `fav-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const readFavs = () => {
        const a = app();
        if (!a) return [];
        if (!Array.isArray(a.fastNoteFavs)) a.fastNoteFavs = [];
        try {
            const old = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
            if (Array.isArray(old) && old.length) {
                old.forEach((f) => { if (f && typeof f.tab === 'string' && !a.fastNoteFavs.some(x => x.tab === f.tab && x.heading === f.heading)) a.fastNoteFavs.push({ id: favId(), tab: f.tab, heading: f.heading || '' }); });
                localStorage.removeItem(FAV_KEY);
                if (typeof a.autosave === 'function') a.autosave();
            }
        } catch (e) { /* none */ }
        return a.fastNoteFavs.slice();
    };
    const saveFavs = (list) => {
        const a = app();
        if (!a) return;
        a.fastNoteFavs = list.map(f => (f.view ? { id: f.id || favId(), tab: f.tab, heading: f.heading || '', view: f.view } : { id: f.id || favId(), tab: f.tab, heading: f.heading || '' }));
        if (typeof a.autosave === 'function') a.autosave();
    };
    // The last tab/heading used: for the view asked about if there is one, else the last overall.
    const VIEWS_LAST_KEY = 'fast-note-last-views';
    // Kept in the flowchart's own data (fastNoteLast), so it syncs with everything else; what an earlier
    // version kept in this browser is used until there is something there.
    const readLast = (view) => {
        try {
            const a = app();
            const synced = (a && a.fastNoteLast) || {};
            if (view && synced[view] && synced[view].tab) return synced[view];
            if (synced.any && synced.any.tab) return synced.any;
            const byView = JSON.parse(localStorage.getItem(VIEWS_LAST_KEY) || 'null') || {};
            if (view && byView[view]) return byView[view];
            return JSON.parse(localStorage.getItem(LAST_KEY) || 'null') || {};
        } catch (e) { return {}; }
    };
    const saveLast = (view, pick) => {
        try {
            const a = app();
            if (a) {
                const at = Date.now();
                a.fastNoteLast = Object.assign({}, a.fastNoteLast, { [view]: { tab: pick.tab, heading: pick.heading, at }, any: { tab: pick.tab, heading: pick.heading, at } });
                if (typeof a.autosave === 'function') a.autosave();
                if (typeof a.scheduleCloudPush === 'function') a.scheduleCloudPush();
            }
            const byView = JSON.parse(localStorage.getItem(VIEWS_LAST_KEY) || 'null') || {};
            byView[view] = pick;
            localStorage.setItem(VIEWS_LAST_KEY, JSON.stringify(byView));
            localStorage.setItem(LAST_KEY, JSON.stringify(pick));
        } catch (e) { /* not kept */ }
    };

    // ----- Where a quick note goes -----
    // The first one goes to the top of the part, the next ones under each other, in
    // the order they were made - until something else is written in that part: then
    // the next one starts at the top again. What was added last is kept with the
    // flowchart (fastNoteLast['run|...']), so it is the same on every device.
    const unitText = (n) => {
        if (n.tagName !== 'LI') return clean(n.textContent);
        const c = n.cloneNode(true);
        c.querySelectorAll('ul, ol').forEach(x => x.remove());
        return clean(c.textContent);
    };
    // The lines of a part: its list items and its other blocks (not the blank ones).
    const unitsOf = nodes => nodes.flatMap(n => (/^(UL|OL)$/.test(n.tagName) ? Array.from(n.querySelectorAll('li')) : [n]))
        .map(n => ({ n, t: unitText(n) })).filter(u => u.t);
    const RUN_MAX = 60;
    // The line the next note goes under (null: at the top).
    const runEnd = (run, units) => {
        if (!run || !Array.isArray(run.lines) || !run.lines.length || !units.length || units.length > run.n) return null;
        const at = t => units.find(u => u.t === t);
        // Something else is on top of them now.
        if (!run.lines.includes(units[0].t) && at(run.lines[0])) return null;
        for (let i = run.lines.length - 1; i >= 0; i--) { const u = at(run.lines[i]); if (u) return u.n; }
        return null;
    };
    const putAfter = (n, frag) => {
        if (n.tagName !== 'LI') { n.after(frag); return; }
        let li = n;
        while (li.parentElement.closest('li')) li = li.parentElement.closest('li');
        const list = li.parentElement;
        // In the middle of a list: the list is split there (the editor joins it again).
        if (li.nextElementSibling) {
            const tail = list.cloneNode(false);
            while (li.nextSibling) tail.append(li.nextSibling);
            list.after(tail);
        }
        list.after(frag);
    };

    // Puts the text in the tab, under the heading (or at the note's start).
    const addNote = (a, entry, heading, text, imageIds = []) => {
        if (typeof a.flushNotesEditors === 'function') { try { a.flushNotesEditors(); } catch (e) { /* as it is */ } }
        const tab = entry.tab;
        const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
        // Each line a checklist item (the notes' own checklist).
        const lines = text.split(/\n/).map(l => l.trim()).filter(Boolean);
        const listHtml = !lines.length ? '' : `<ul class="todo-list">${lines.map(l => `<li><label class="todo-list__label"><input type="checkbox" disabled="disabled"><span class="todo-list__label__description">${esc(l)}</span></label></li>`).join('')}</ul>`;
        // Pictures pasted in the desktop app: each on its own line, as the notes' own picture marker.
        const html = listHtml + imageIds.map(id => `<p>[[image:${id}]]</p>`).join('');
        const frag = doc.createElement('template');
        frag.innerHTML = html;
        const kids = Array.from(doc.body.children);
        // At the top: straight under the heading (or at the start of the note).
        let at = kids[0] || null; // insert before this (null: at the end)
        let placed = true;
        let head = null; // the heading it goes under
        if (heading && heading !== END) {
            const [main, nthRaw] = heading.split('\u0001');
            const [lv, ...rest] = main.split('|');
            const want = rest.join('|');
            const level = Number(lv);
            // The nth heading of that name (the right column in card notes, not the first).
            const nth = Number(nthRaw) || 0;
            const matches = kids.map((n, j) => ((n.tagName === `H${level}`) && clean(n.textContent) === want ? j : -1)).filter(j => j >= 0);
            const i = matches.length ? matches[Math.min(nth, matches.length - 1)] : -1;
            if (i < 0) placed = false;
            if (i >= 0) {
                head = kids[i];
                at = kids[i + 1] || null;
                // The blank line every heading keeps under it stays; the note goes below it.
                if (at && at.tagName === 'P' && !clean(at.textContent) && !at.querySelector('img')) at = at.nextElementSibling;
            }
        }
        // The part it's in: to the next heading as big as its own (the note's start: to the first heading).
        const part = () => {
            const all = Array.from(doc.body.children);
            const from = head ? all.indexOf(head) + 1 : 0;
            const lv = head ? Number(head.tagName[1]) : 6;
            const len = all.slice(from).findIndex(n => /^H[1-6]$/.test(n.tagName) && Number(n.tagName[1]) <= lv);
            return all.slice(from, len < 0 ? undefined : from + len);
        };
        const runKey = `run|${entry.scope}:${tab.id}|${head ? heading : ''}`;
        const run = (a.fastNoteLast || {})[runKey];
        const after = runEnd(run, unitsOf(part()));
        if (after) putAfter(after, frag.content);
        else if (at) doc.body.insertBefore(frag.content, at); else doc.body.append(frag.content);
        const added = lines.map(clean).concat(imageIds.map(id => `[[image:${id}]]`));
        a.fastNoteLast = Object.assign({}, a.fastNoteLast, {
            [runKey]: { tab: `${entry.scope}:${tab.id}`, heading: head ? heading : '', at: Date.now(), n: unitsOf(part()).length, lines: (after ? run.lines : []).concat(added).slice(-RUN_MAX) }
        });
        tab.content = doc.body.innerHTML;
        try { if (typeof a.refreshEmbeddedEditors === 'function') a.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
        try { if (typeof a.syncNotesPanesShowingTab === 'function') a.syncNotesPanesShowingTab(entry.scope, tab.id, tab.content); } catch (e) { /* drawn next time */ }
        if (entry.scope === 'global' && typeof a.saveGlobalNotesTabs === 'function') a.saveGlobalNotesTabs();
        if (typeof a.autosave === 'function') a.autosave();
        if (typeof a.scheduleCloudPush === 'function') { try { a.scheduleCloudPush(); } catch (e) { /* synced later */ } }
        // (False: that heading wasn't found - the note went to the top of the note.)
        return placed;
    };

    // ----- A note edited in the desktop app's panel -----
    // It sends the whole note as edited and the note it was edited from (`base`). Unchanged since: the
    // edited note replaces it. Changed here in the meantime: merged block by block - the desktop's version,
    // less the blocks deleted here, plus the blocks added or changed here (each after the block it followed).
    const blocksOf = (html) => {
        const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
        return Array.from(doc.body.childNodes).map(n => (n.nodeType === 1 ? n.outerHTML : n.nodeType === 3 && n.textContent.trim() ? esc(n.textContent) : null)).filter(Boolean);
    };
    const countOf = (list) => { const m = new Map(); list.forEach(b => m.set(b, (m.get(b) || 0) + 1)); return m; };
    const mergeEdit = (base, edited, current) => {
        if (current === base) return edited;
        const B = blocksOf(base);
        const E = blocksOf(edited);
        const C = blocksOf(current);
        const baseLeft = countOf(B);
        const added = []; // { block, after }: added (or changed) here, after the block before it
        let prev = null;
        C.forEach((b) => {
            if (baseLeft.get(b) > 0) { baseLeft.set(b, baseLeft.get(b) - 1); prev = b; return; }
            added.push({ block: b, after: prev });
            prev = b;
        });
        // baseLeft now holds the blocks of `base` deleted (or changed) here: dropped where the desktop left them as they were
        const out = E.filter((b) => { if (baseLeft.get(b) > 0) { baseLeft.set(b, baseLeft.get(b) - 1); return false; } return true; });
        let lastAt = -1;
        added.forEach(({ block, after }) => {
            let at = after === null ? -1 : out.indexOf(after);
            if (after !== null && at < 0) at = lastAt; // what it followed is gone: after the last one put back
            out.splice(at + 1, 0, block);
            lastAt = at + 1;
        });
        return out.join('');
    };
    // Only what the notes hold: no scripts, frames, event handlers or script links.
    const safeHtml = (html) => {
        const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
        doc.body.querySelectorAll('script, style, iframe, object, embed, link, meta, base, form, svg, math').forEach(n => n.remove());
        doc.body.querySelectorAll('*').forEach((n) => {
            Array.from(n.attributes).forEach((at) => {
                if (/^on/i.test(at.name) || /^\s*(javascript|vbscript|data):/i.test(at.value) && /^(href|src|action|formaction|xlink:href)$/i.test(at.name)) n.removeAttribute(at.name);
            });
        });
        return doc.body.innerHTML;
    };
    const applyEdit = (a, entry, base, html) => {
        if (typeof a.flushNotesEditors === 'function') { try { a.flushNotesEditors(); } catch (e) { /* as it is */ } }
        const tab = entry.tab;
        tab.content = mergeEdit(String(base || ''), safeHtml(html), String(tab.content || ''));
        try { if (typeof a.refreshEmbeddedEditors === 'function') a.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
        try { if (typeof a.syncNotesPanesShowingTab === 'function') a.syncNotesPanesShowingTab(entry.scope, tab.id, tab.content); } catch (e) { /* drawn next time */ }
        if (entry.scope === 'global' && typeof a.saveGlobalNotesTabs === 'function') a.saveGlobalNotesTabs();
        if (typeof a.autosave === 'function') a.autosave();
        if (typeof a.scheduleCloudPush === 'function') { try { a.scheduleCloudPush(); } catch (e) { /* synced later */ } }
    };

    // ----- The chosen tab's note, shown (and editable) above the box -----
    // Its own editor is borrowed: moved into the box while it's open, and back to
    // the notes when the box closes (or another tab is chosen).
    let borrowed = null; // { entry, home }
    const giveBack = () => {
        const a = app();
        if (!borrowed) return;
        const { entry, home } = borrowed;
        borrowed = null;
        if (home && entry.holder) { entry.holder.style.display = 'none'; home.appendChild(entry.holder); }
        if (a && a._notesDrawingInsertTarget && a._notesDrawingInsertTarget.editor === entry.editor) a._notesDrawingInsertTarget = null;
        // The note that's open in the notes shows again as it was.
        try {
            const want = a && a._embeddedWanted && a._embeddedEditors && a._embeddedEditors.get(a._embeddedWanted);
            if (want && want.editor) a.activateEmbeddedEntry(want);
        } catch (e) { /* shown next time */ }
    };
    const showPreview = (box, entryInView) => {
        const a = app();
        if (borrowed && entryInView && borrowed.entry.key === `${entryInView.scope}:${entryInView.tab.id}`) return;
        giveBack();
        box.innerHTML = '';
        if (!a || !entryInView || typeof a.createEmbeddedEditor !== 'function') { box.style.display = 'none'; return; }
        if (!a._embeddedEditors) a._embeddedEditors = new Map();
        const key = `${entryInView.scope}:${entryInView.tab.id}`;
        let entry = a._embeddedEditors.get(key);
        if (!entry) {
            if (!document.getElementById('notes-editor-wrap') && typeof a.renderNotesPanel === 'function') { try { a.renderNotesPanel(); } catch (e) { /* no notes yet */ } }
            entry = a.createEmbeddedEditor(entryInView.scope, entryInView.tab.id);
        }
        if (!entry || !entry.holder) { box.style.display = 'none'; return; }
        borrowed = { entry, home: entry.holder.parentNode };
        entry.holder.style.display = '';
        box.append(entry.holder);
        box.style.display = '';
        try { if (entry.editor) a.syncEmbeddedEntry(entry); } catch (e) { /* as it is */ }
    };

    const closePop = () => { giveBack(); const p = document.getElementById('fast-note-pop'); if (p) p.remove(); update(); };

    const openPop = () => {
        const a = app();
        if (!a) return;
        if (document.getElementById('fast-note-pop')) { closePop(); return; }
        const tabs = tabsInView(a);
        if (!tabs.length) { if (a.showNotification) a.showNotification('No note tabs to add to - open one in the notes first.'); return; }
        const view = currentView(a);
        const last = readLast(view);
        const pop = document.createElement('div');
        pop.id = 'fast-note-pop';
        const ta = document.createElement('textarea');
        ta.placeholder = isPhone() ? 'Note...' : 'Note... Enter adds it, Shift+Enter for a new line.';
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
            end.textContent = '(top of the note)';
            headSel.append(end);
            const heads = e ? headingsOf(e.tab) : [];
            heads.forEach((h) => {
                const o = document.createElement('option');
                o.value = headVal(h);
                o.textContent = headShown(h, heads);
                headSel.append(o);
            });
            if (keep && Array.from(headSel.options).some(o => o.value === keep)) headSel.value = keep;
        };
        fillHeads(last.tab === tabSel.value ? last.heading : null);
        // ----- Favourites: a tab and heading kept to pick with one tap -----
        const favBox = document.createElement('div');
        favBox.className = 'fn-favs';
        const tabName = key => { const e = tabs.find(x => `${x.scope}:${x.tab.id}` === key); return e ? (clean(e.tab.name) || 'Note') : null; };
        const headName = h => (h && h !== END ? headText(h) : 'top');
        const same = (x, f) => x.tab === f.tab && x.heading === f.heading && (x.view || '') === (f.view || '');
        const drawFavs = () => {
            favBox.innerHTML = '';
            const favs = readFavs();
            // This view's favourites first, then the ones kept for every view; other views' are left out.
            const shown = favs.filter(f => tabName(f.tab) && (!f.view || f.view === view))
                .sort((x, y) => (y.view === view ? 1 : 0) - (x.view === view ? 1 : 0));
            shown.forEach((f) => {
                const on = f.tab === tabSel.value && f.heading === headSel.value;
                const chip = document.createElement('span');
                chip.className = 'fn-fav' + (on ? ' on' : '');
                const pick = document.createElement('button');
                pick.type = 'button';
                pick.textContent = `★ ${tabName(f.tab)} › ${headName(f.heading)}`;
                pick.title = f.view ? `A favourite for ${viewName(f.view)}` : 'A favourite for every view';
                pick.addEventListener('click', () => { tabSel.value = f.tab; fillHeads(f.heading); drawFavs(); });
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'fn-fav-del';
                del.textContent = '✕';
                del.title = 'Delete this favourite';
                del.addEventListener('click', () => { saveFavs(readFavs().filter(x => !same(x, f))); drawFavs(); });
                chip.append(pick, del);
                favBox.append(chip);
            });
            // Add: for this view, or for all of them.
            const addBtn = (label, scope, title) => {
                const entry = { tab: tabSel.value, heading: headSel.value };
                if (scope) entry.view = scope;
                const exists = favs.some(x => same(x, entry));
                const star = document.createElement('button');
                star.type = 'button';
                star.className = 'fn-fav-add';
                star.textContent = exists ? `★ ${label}` : `☆ ${label}`;
                star.title = exists ? 'Already a favourite' : title;
                star.disabled = exists;
                star.addEventListener('click', () => { saveFavs(readFavs().concat(entry)); drawFavs(); });
                favBox.append(star);
            };
            addBtn(`For ${viewName(view)}`, view, `Keep this tab and heading as a favourite for ${viewName(view)}`);
            addBtn('For all views', '', 'Keep this tab and heading as a favourite in every view');
        };
        // The chosen tab's note above the box, with a button to add a picture to it.
        const preview = document.createElement('div');
        preview.className = 'fn-preview notes-editor-wrap-el';
        const pic = document.createElement('button');
        pic.type = 'button';
        pic.className = 'fn-pic';
        pic.textContent = '🖼 Add a picture to the note';
        // Pictures go with the note: under the chosen heading, after its text (shown
        // here as thumbnails until then). A note can be just a picture.
        const picked = [];
        const thumbsBox = document.createElement('div');
        thumbsBox.className = 'fn-thumbs';
        const drawThumbs = () => {
            thumbsBox.replaceChildren(...picked.map((src, i) => {
                const w = document.createElement('span');
                w.className = 'fn-thumb';
                const im = document.createElement('img');
                im.src = src;
                const x = document.createElement('button');
                x.type = 'button';
                x.textContent = '✕';
                x.title = 'Take this picture out';
                x.addEventListener('click', () => { picked.splice(i, 1); drawThumbs(); });
                w.append(im, x);
                return w;
            }));
        };
        pic.addEventListener('click', () => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/*';
            input.multiple = true;
            input.style.display = 'none';
            document.body.appendChild(input);
            input.addEventListener('change', () => {
                const files = Array.from(input.files || []).slice(0, 8);
                input.remove();
                files.forEach((file) => {
                    const reader = new FileReader();
                    reader.onload = async () => {
                        const dataUrl = await a.compressImageDataUrl(reader.result);
                        if (picked.length < 8) { picked.push(dataUrl); drawThumbs(); }
                    };
                    reader.readAsDataURL(file);
                });
            });
            input.click();
        });
        const refreshPreview = () => showPreview(preview, tabs.find(x => `${x.scope}:${x.tab.id}` === tabSel.value));
        tabSel.addEventListener('change', () => { fillHeads(null); drawFavs(); refreshPreview(); });
        headSel.addEventListener('change', drawFavs);
        drawFavs();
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
            if (!text.trim() && !picked.length) { ta.focus(); return; }
            const e = tabs.find(x => `${x.scope}:${x.tab.id}` === tabSel.value);
            if (!e) return;
            let placed = true;
            try {
                // The pictures into the notes' picture store of the tab's place.
                const ids = picked.map((dataUrl) => {
                    const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
                    a.getNotesMediaMap('image', e.scope)[id] = { dataUrl };
                    return id;
                });
                if (ids.length && e.scope === 'global' && typeof a.saveGlobalNotesMedia === 'function') a.saveGlobalNotesMedia();
                placed = addNote(a, e, headSel.value, text, ids) !== false;
                // Make sure it really is in the note now (the note's text is what was typed, line by line).
                const first = text.split(/\n/).map(l => l.trim()).filter(Boolean)[0] || '';
                if (first && !String(e.tab.content || '').includes(esc(first))) throw new Error('the note did not end up in the tab');
                if (ids.length && !String(e.tab.content || '').includes(`[[image:${ids[0]}]]`)) throw new Error('the picture did not end up in the tab');
                picked.length = 0;
            } catch (err) {
                console.error('Quick note failed:', err);
                if (a.showNotification) a.showNotification(`The note could not be added: ${err.message}. Your text is still in the box.`, 6000);
                return;
            }
            saveLast(view, { tab: tabSel.value, heading: headSel.value });
            closePop();
            const where = headSel.value && headSel.value !== END ? ` under "${headText(headSel.value)}"` : '';
            if (a.showNotification) a.showNotification(placed
                ? `Note added to "${clean(e.tab.name) || 'Note'}"${where}.`
                : `The heading "${headText(headSel.value)}" wasn't found in "${clean(e.tab.name) || 'Note'}" - the note went to the top of it.`, placed ? 3000 : 6000);
        };
        add.addEventListener('click', submit);
        cancel.addEventListener('click', closePop);
        ta.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
            else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isPhone()) { e.preventDefault(); submit(); }
            if (e.key === 'Escape') { e.preventDefault(); closePop(); }
            e.stopPropagation();
        });
        const row = document.createElement('div');
        row.className = 'fn-row';
        row.append(cancel, add);
        // The buttons come first (and stay in view when the box scrolls) so they can never
        // end up under the keyboard.
        // The chosen tab's note sits just above the box.
        pop.append(row, preview, ta, pic, thumbsBox, favBox, lab('Tab', tabSel), lab('Under heading', headSel));
        ['mousedown', 'pointerdown', 'touchstart', 'click', 'keydown', 'wheel'].forEach(t => pop.addEventListener(t, e => e.stopPropagation()));
        document.body.append(pop);
        refreshPreview();
        // (A favourite picked changes the tab without a change event.)
        favBox.addEventListener('click', () => setTimeout(refreshPreview, 0));
        // Kept in the part of the screen the keyboard leaves free.
        const vv = window.visualViewport;
        const vk = navigator.virtualKeyboard;
        const place = () => {
            if (!pop.isConnected) {
                if (vv) { vv.removeEventListener('resize', place); vv.removeEventListener('scroll', place); }
                if (vk) vk.removeEventListener('geometrychange', place);
                return;
            }
            // Hard against the top of what's visible, centred, and never taller than
            // what the keyboard leaves free (the rest scrolls inside the box).
            const inset = typeof a.getKeyboardInset === 'function' ? a.getKeyboardInset() : 0;
            const top = vv ? vv.offsetTop : 0;
            pop.style.top = `${top}px`;
            pop.style.maxHeight = `${Math.max(140, window.innerHeight - inset - top)}px`;
            ta.style.minHeight = inset > 0 ? '56px' : '90px';
        };
        if (vv) { vv.addEventListener('resize', place); vv.addEventListener('scroll', place); }
        if (vk) vk.addEventListener('geometrychange', place);
        place();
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
        btn.classList.toggle('fn-hidden', buttonHidden() || !!pop || (isPhone() && (typing() || keyboardUp())));
        // (Hidden from the menu: the view buttons above it move down into its place - splitview.css.)
        document.body.classList.toggle('fast-note-off', buttonHidden());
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
        // The phone menu's item that shows or hides the button.
        const items = [document.getElementById('hamburger-fast-note'), document.getElementById('more-fast-note')].filter(Boolean);
        const labels = () => { items.forEach((mi) => { mi.textContent = buttonHidden() ? '🗒 Show quick note button' : '🗒 Hide quick note button'; }); };
        labels();
        items.forEach((mi) => mi.addEventListener('click', (e) => {
            e.stopPropagation();
            try { localStorage.setItem(hideKey(), buttonHidden() ? '0' : '1'); } catch (err) { /* not kept */ }
            labels();
            update();
            const hb = document.getElementById('hamburger-menu');
            const dd = document.getElementById('hamburger-dropdown');
            const more = document.getElementById('more-menu');
            if (hb) hb.classList.remove('active');
            if (dd) dd.classList.remove('open');
            if (more) more.hidden = true;
        }));
        // The label follows the screen size (a phone and a wide window keep separate choices).
        window.addEventListener('resize', () => { labels(); update(); });
        document.addEventListener('focusin', () => setTimeout(update, 0));
        document.addEventListener('focusout', () => setTimeout(update, 0));
        if (window.visualViewport) window.visualViewport.addEventListener('resize', update);
        // Keeps it on top of anything added later (the drawing screen, popups).
        new MutationObserver(() => { if (btn.nextSibling && !document.getElementById('fast-note-pop')) document.body.append(btn); })
            .observe(document.body, { childList: true });
        update();
    };
    // ===== Notes from the desktop app (desktop-fastnote/) =====
    // The desktop app can't edit the flowcharts itself, so it appends each note to a
    // small "inbox" row of the account (<id>::inbox). This page takes them out and
    // puts them in the chosen tab and heading - claiming them first (a compare-and-swap
    // on the row), so two open copies of the app never add the same note twice. And it
    // publishes the tabs and headings the desktop app can choose from (<id>::fastnote-targets).
    const SEEN_KEY = 'fast-note-seen';
    const connected = (a) => !!(a && a.cloudApiKey && a.cloudProjectUrl && a.cloudSyncId && a.CLOUD_TABLE);
    const rowUrl = (a, id, select) => `${a.cloudProjectUrl}/rest/v1/${a.CLOUD_TABLE}?id=eq.${encodeURIComponent(id)}${select ? '&select=' + select : ''}`;
    const readSeen = () => { try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch (e) { return new Set(); } };
    const saveSeen = (set) => { try { localStorage.setItem(SEEN_KEY, JSON.stringify(Array.from(set).slice(-300))); } catch (e) { /* not kept */ } };
    const chartTitle = (a) => { const it = a.flowchartList && a.flowchartList[a.currentSlotIndex]; return it ? it.title : ''; };
    let drainBusy = false;
    const drainInbox = async () => {
        const a = app();
        if (drainBusy || !connected(a) || document.hidden) return;
        drainBusy = true;
        try {
            const id = `${a.cloudSyncId}::inbox`;
            const res = await fetch(rowUrl(a, id, 'updated_at,data'), { headers: a.cloudHeaders({ 'Accept': 'application/json' }) });
            if (!res.ok) return;
            const row = (await res.json())[0];
            const items = row && row.data && Array.isArray(row.data.items) ? row.data.items : [];
            if (!items.length) return;
            const seen = readSeen();
            const tabs = tabsInView(a);
            const title = chartTitle(a);
            const find = (it) => tabs.find(e => `${e.scope}:${e.tab.id}` === it.tab && (e.scope === 'global' || !it.chart || it.chart === title));
            const isEdit = it => it.kind === 'edit' && typeof it.html === 'string' && typeof it.base === 'string';
            const claim = items.filter(it => it && typeof it.id === 'string' && !seen.has(it.id) && find(it)
                && (isEdit(it) || (typeof it.text === 'string' && (it.text.trim() || (Array.isArray(it.images) && it.images.length)))));
            const gone = items.filter(it => !it || typeof it.id !== 'string' || seen.has(it.id));
            if (!claim.length && !gone.length) return;
            const drop = new Set(claim.concat(gone));
            const remaining = items.filter(it => !drop.has(it));
            const ts = Number(row.updated_at) || 0;
            const patch = await fetch(`${rowUrl(a, id)}&updated_at=eq.${ts}`, {
                method: 'PATCH',
                headers: a.cloudHeaders({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }),
                body: JSON.stringify({ updated_at: Math.max(Date.now(), ts + 1), data: { items: remaining } })
            });
            if (!patch.ok) return;
            const written = await patch.json();
            if (!Array.isArray(written) || !written.length) return; // another copy got there first - try again next time
            let edited = 0;
            for (const it of claim.sort((x, y) => (x.at || 0) - (y.at || 0))) {
                const e = find(it);
                if (!e) continue;
                if (isEdit(it)) { applyEdit(a, e, it.base, it.html); seen.add(it.id); edited++; continue; }
                // Pictures that came with the note go into the notes' picture store of that tab's place.
                const ids = [];
                for (const url of (Array.isArray(it.images) ? it.images : []).slice(0, 8)) {
                    if (typeof url !== 'string' || !/^data:image\//.test(url) || url.length > 8000000) continue;
                    try {
                        const small = typeof a.compressImageDataUrl === 'function' ? await a.compressImageDataUrl(url) : url;
                        const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
                        a.getNotesMediaMap('image', e.scope)[id] = { dataUrl: small };
                        ids.push(id);
                    } catch (err) { console.error('A picture from the desktop could not be added:', err); }
                }
                if (ids.length && e.scope === 'global' && typeof a.saveGlobalNotesMedia === 'function') a.saveGlobalNotesMedia();
                addNote(a, e, it.heading || END, it.text, ids);
                seen.add(it.id);
            }
            saveSeen(seen);
            const notes = claim.length - edited;
            if (notes && a.showNotification) a.showNotification(`${notes} note${notes === 1 ? '' : 's'} added from the desktop.`);
            else if (edited && a.showNotification) a.showNotification('A note was edited from the desktop.');
        } catch (err) {
            console.error('Fast notes from the desktop failed:', err);
        } finally {
            drainBusy = false;
        }
    };

    let lastTargets = '';
    const publishTargets = async () => {
        const a = app();
        if (!connected(a) || document.hidden) return;
        try {
            const tabs = tabsInView(a);
            if (!tabs.length) return;
            const title = chartTitle(a);
            const payload = {
                chart: title,
                tabs: tabs.map(e => ({
                    key: `${e.scope}:${e.tab.id}`,
                    label: `${e.scope === 'global' ? '🌐 ' : ''}${clean(e.tab.name) || 'Note'}`,
                    scope: e.scope,
                    chart: e.scope === 'global' ? null : title,
                    headings: (() => { const hs = headingsOf(e.tab); return hs.map(h => ({ value: headVal(h), label: headShown(h, hs) })); })()
                })),
                favs: readFavs().filter(f => !f.view).map(f => ({ tab: f.tab, heading: f.heading || END }))
            };
            const json = JSON.stringify(payload);
            if (json === lastTargets) return;
            const res = await fetch(`${a.cloudProjectUrl}/rest/v1/${a.CLOUD_TABLE}`, {
                method: 'POST',
                headers: a.cloudHeaders({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }),
                body: JSON.stringify([{ id: `${a.cloudSyncId}::fastnote-targets`, updated_at: Date.now(), data: payload }])
            });
            if (res.ok) lastTargets = json;
        } catch (err) {
            console.error('Publishing the fast-note targets failed:', err);
        }
    };
    // ----- What each tab's note looks like, for the desktop box's panel -----
    // <id>::fastnote-preview: every tab the desktop app can choose, its note (the
    // notes' own text, pictures as their [[image:id]] markers) and a small copy of
    // each picture in it. Kept apart from the targets so that row stays small, and
    // only written when a note changed.
    const thumbs = new Map(); // "type:id" -> small data URL
    const thumbOf = async (a, type, id) => {
        const key = `${type}:${id}`;
        if (thumbs.has(key)) return thumbs.get(key);
        const m = typeof a.findNotesMedia === 'function' ? a.findNotesMedia(type, id) : null;
        const src = m && m.dataUrl;
        let small = null;
        if (typeof src === 'string' && src.startsWith('data:image/')) {
            try { small = await a.compressImageDataUrl(src, { maxDim: 360, quality: 0.6 }); } catch (e) { small = null; }
            // (A picture that couldn't be shrunk comes back whole: not sent.)
            if (small && small.length > 200000) small = null;
        }
        thumbs.set(key, small);
        return small;
    };
    let lastPreview = '';
    let previewBusy = false;
    const publishPreview = async () => {
        const a = app();
        if (previewBusy || !connected(a) || document.hidden) return;
        previewBusy = true;
        try {
            const tabs = tabsInView(a);
            if (!tabs.length) return;
            const sig = tabs.map(e => `${e.scope}:${e.tab.id}:${(e.tab.content || '').length}:${e.tab.content || ''}`).join('\u0001');
            if (sig === lastPreview) return;
            const out = {};
            let size = 0;
            for (const e of tabs) {
                const html = String(e.tab.content || '');
                const media = {};
                const re = /\[\[(image|drawing):([A-Za-z0-9_-]+)\]\]/g;
                let m;
                while ((m = re.exec(html))) {
                    const k = `${m[1]}:${m[2]}`;
                    if (k in media) continue;
                    const t = await thumbOf(a, m[1], m[2]);
                    if (t) { media[k] = t; size += t.length; }
                }
                size += html.length;
                out[`${e.scope}:${e.tab.id}`] = { html, media };
            }
            // (A row the size of a few megabytes is too much to send every time.)
            if (size > 3000000) return;
            const res = await fetch(`${a.cloudProjectUrl}/rest/v1/${a.CLOUD_TABLE}`, {
                method: 'POST',
                headers: a.cloudHeaders({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }),
                body: JSON.stringify([{ id: `${a.cloudSyncId}::fastnote-preview`, updated_at: Date.now(), data: { chart: chartTitle(a), at: Date.now(), tabs: out } }])
            });
            if (res.ok) lastPreview = sig;
        } catch (err) {
            console.error('Publishing the fast-note preview failed:', err);
        } finally {
            previewBusy = false;
        }
    };
    // Notes taken in from the desktop show in its panel straight away.
    const drainThenPreview = async () => { await drainInbox(); publishPreview(); };

    setInterval(() => { drainThenPreview(); }, 10000);
    setInterval(() => { publishTargets(); }, 30000);
    setTimeout(() => { drainThenPreview(); publishTargets(); }, 6000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { drainThenPreview(); setTimeout(publishTargets, 3000); } });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup); else setup();
})();
