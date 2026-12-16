// ===== Action log =====
// A record of what's done on the site - clicks, shortcuts, edits, undo / redo,
// node deletes and moves, view switches, errors - so that when something goes
// wrong the steps that led there can be read back (by a person, or by Claude
// helping to fix it; see CLAUDE.md).
//
// Where it goes:
//   - this browser: the newest MAX entries, in localStorage (always);
//   - the 📁 Folder (localfolder.js), when one is connected: appended to
//     logs/actions-YYYY-MM-DD.log, one line per action, a few seconds after it;
//   - ☰ More > "📜 Download action log": everything this browser holds, as a
//     text file (for when no folder is connected).
//
// What's typed is not logged key by key: a node's new name is logged when
// it's saved, and a note only as "edited" (with its tab's name).
(function () {
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;

    const KEY = 'flowchart-action-log';
    const FLUSHED_KEY = 'flowchart-action-log-flushed';
    const MAX = 5000;
    const FLUSH_MS = 4000;
    // One id per page load, to tell visits apart in the file.
    const VISIT = Math.random().toString(36).slice(2, 7);

    let entries = [];
    try { entries = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { entries = []; }
    if (!Array.isArray(entries)) entries = [];
    // Written to the folder up to (and including) this time.
    let flushedTo = localStorage.getItem(FLUSHED_KEY) || '';

    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const localTime = (iso) => {
        const d = new Date(iso);
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    };
    const lineOf = e => `${localTime(e.t)} [${e.v}] ${e.k.padEnd(7)} ${e.m}`;
    const clip = (s, n = 160) => {
        const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
        return t.length > n ? t.slice(0, n - 1) + '…' : t;
    };

    let saveTimer = null;
    let flushTimer = null;
    let inLog = false;
    const log = (kind, text) => {
        if (inLog) return;
        inLog = true;
        try {
            // Same thing twice in a row (a double-fired event): once.
            const last = entries[entries.length - 1];
            const m = clip(text, 400);
            if (last && last.v === VISIT && last.k === kind && last.m === m && Date.now() - Date.parse(last.t) < 150) return;
            entries.push({ t: new Date().toISOString(), v: VISIT, k: kind, m });
            if (entries.length > MAX) entries.splice(0, entries.length - MAX);
            clearTimeout(saveTimer);
            saveTimer = setTimeout(save, 800);
            if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
        } finally {
            inLog = false;
        }
    };
    const save = () => {
        try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch (e) {
            // Full: keep the newer half.
            entries = entries.slice(Math.floor(entries.length / 2));
            try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch (e2) { /* give up until next time */ }
        }
    };

    // ----- To the folder -----
    const app = () => window.__flowchartApp;
    let flushing = false;
    const flush = async () => {
        flushTimer = null;
        const a = app();
        if (flushing || !a || typeof a.folderConnected !== 'function' || !a.folderConnected() || !a._lf || !a._lf.handle) return;
        const todo = entries.filter(e => e.t > flushedTo);
        if (!todo.length) return;
        flushing = true;
        try {
            const dir = await a._lf.handle.getDirectoryHandle('logs', { create: true });
            // One file per (local) day.
            const byDay = new Map();
            todo.forEach((e) => {
                const day = localTime(e.t).slice(0, 10);
                if (!byDay.has(day)) byDay.set(day, []);
                byDay.get(day).push(lineOf(e));
            });
            for (const [day, lines] of byDay) {
                const fh = await dir.getFileHandle(`actions-${day}.log`, { create: true });
                const size = (await fh.getFile()).size;
                const w = await fh.createWritable({ keepExistingData: true });
                await w.seek(size);
                await w.write(lines.join('\n') + '\n');
                await w.close();
            }
            flushedTo = todo[todo.length - 1].t;
            localStorage.setItem(FLUSHED_KEY, flushedTo);
        } catch (e) {
            // Tried again with the next action.
        } finally {
            flushing = false;
        }
    };
    window.addEventListener('pagehide', () => { save(); flush(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) { save(); flush(); } });

    // ----- Download -----
    const download = () => {
        save();
        const text = `Flowchart action log - ${entries.length} entries, oldest first\n\n` + entries.map(lineOf).join('\n') + '\n';
        const d = new Date();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
        a.download = `flowchart-action-log-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.txt`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    };

    // ----- What a clicked thing is -----
    const nodeLabel = (data) => {
        if (!data) return 'node';
        const bits = [`"${clip(data.name, 80)}"`];
        if (data._kanban) bits.push(`kanban=${data._kanban}`);
        if (data._cardCrit) bits.push('card criterion');
        if (data._cardCritHead) bits.push('Criteria nodes');
        if (data._critId) bits.push('criterion');
        if (data._isPlaceholder) bits.push('placeholder');
        return `node ${bits.join(' ')}`;
    };
    const AREAS = [
        ['#kanban-view', 'kanban'], ['#gantt-view', 'gantt'], ['#notes-tab-bar', 'note tabs'],
        ['.ck-editor__editable', 'notes'], ['#reflection-panel', 'side panel'], ['#more-menu', 'more menu'],
        ['#flowchart', 'flowchart']
    ];
    const areaOf = (el) => {
        // (A key pressed with nothing focused comes from the document itself.)
        if (!el || typeof el.closest !== 'function') return 'page';
        for (const [sel, name] of AREAS) if (el.closest(sel)) return name;
        const box = el.closest('[id]');
        return box ? `#${box.id}` : 'page';
    };
    const describe = (target) => {
        if (!target || !target.closest) return null;
        const nodeEl = target.closest('#flowchart g.node');
        if (nodeEl && typeof d3 !== 'undefined') {
            const d = d3.select(nodeEl).datum();
            const btn = target.closest('[title], .fold-arrow-btn, .kb-ck-box');
            const what = btn && btn !== nodeEl ? ` (${clip(btn.getAttribute('title') || btn.getAttribute('class'), 50)})` : '';
            return `${nodeLabel(d && d.data)}${what}`;
        }
        const radial = target.closest('.radial-add-btn');
        if (radial) {
            let d = null;
            try { d = typeof d3 !== 'undefined' ? d3.select(radial).datum() : null; } catch (e) { d = null; }
            const label = clip(radial.getAttribute('title') || radial.textContent, 60);
            const sel = app() && app().selectedNode;
            return `node button "${label}" on ${nodeLabel((sel && sel.data) || (d && d.data))}`;
        }
        const el = target.closest('button, a, [role="button"], .menu-item, .matrix-tab, .kb-card, .zoom-btn, .reset-view-btn, [title], input[type="checkbox"], input[type="radio"], select, summary, label');
        if (!el) return null;
        const text = clip(el.getAttribute('aria-label') || el.textContent || el.value, 60);
        const title = clip(el.getAttribute('title'), 70);
        let s = el.tagName.toLowerCase();
        if (el.classList.contains('matrix-tab')) s = 'tab';
        if (el.classList.contains('kb-card')) s = 'card';
        if (text) s += ` "${text}"`;
        if (title && title !== text) s += ` [${title}]`;
        if (el.type === 'checkbox' || el.type === 'radio') s += el.checked ? ' (on)' : ' (off)';
        return `${s} in ${areaOf(el)}`;
    };

    // ----- Clicks, keys, edits -----
    document.addEventListener('click', (e) => {
        const what = describe(e.target);
        if (what) log('click', (e.shiftKey ? 'Shift+' : '') + what);
    }, true);
    document.addEventListener('dblclick', (e) => {
        const what = describe(e.target);
        if (what) log('dblclk', what);
    }, true);
    document.addEventListener('contextmenu', (e) => {
        const what = describe(e.target);
        if (what) log('menu', what);
    }, true);
    const editable = el => !!(el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)));
    document.addEventListener('keydown', (e) => {
        const mods = [e.ctrlKey && 'Ctrl', e.metaKey && 'Cmd', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
        const special = ['Delete', 'Backspace', 'Escape', 'Enter', 'Tab', 'F2'].includes(e.key);
        // Typing itself isn't logged; shortcuts are, and special keys outside text.
        if (!(mods.some(m => m !== 'Shift') || (special && !editable(e.target)))) return;
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
        log('key', `${mods.concat(e.key.length === 1 ? e.key.toUpperCase() : e.key).join('+')} in ${areaOf(e.target)}`);
    }, true);
    // A text box or note left after being changed.
    const startValue = new WeakMap();
    document.addEventListener('focusin', (e) => {
        const el = e.target;
        if (editable(el)) startValue.set(el, el.isContentEditable ? el.innerText : el.value);
    }, true);
    document.addEventListener('focusout', (e) => {
        const el = e.target;
        if (!editable(el) || !startValue.has(el)) return;
        const before = startValue.get(el);
        const after = el.isContentEditable ? el.innerText : el.value;
        startValue.delete(el);
        if (before === after) return;
        if (el.isContentEditable) {
            const a = app();
            const tab = a && typeof a.getActiveNotesTab === 'function' ? a.getActiveNotesTab() : null;
            log('edit', `notes edited${tab ? ` (tab "${clip(tab.name, 50)}")` : ''}, ${String(before).length} -> ${String(after).length} chars`);
        } else {
            const name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.id || el.name || el.tagName.toLowerCase();
            log('edit', `${clip(name, 50)}: "${clip(before, 80)}" -> "${clip(after, 80)}" in ${areaOf(el)}`);
        }
    }, true);

    // ----- Errors -----
    window.addEventListener('error', (e) => log('ERROR', `${e.message} at ${(e.filename || '').split('/').pop()}:${e.lineno}:${e.colno}`));
    window.addEventListener('unhandledrejection', (e) => log('ERROR', `unhandled promise: ${e.reason && (e.reason.stack || e.reason.message) || e.reason}`));
    const origConsoleError = console.error;
    console.error = function (...args) {
        try { log('ERROR', args.map(a => (a && a.stack) || (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')); } catch (e) { /* not loggable */ }
        return origConsoleError.apply(this, args);
    };

    // ----- The app's own actions -----
    // Which of the app's functions led to an undo step: the stack's names,
    // without the wrappers in between.
    const callers = () => {
        const names = [];
        String(new Error().stack || '').split('\n').slice(1).forEach((l) => {
            const m = /at (?:async )?(?:[\w$]+\.)*([\w$]+) [(]/.exec(l);
            const n = m && m[1];
            if (n && !/^(callers|after|before|pushUndo|log|wrap|apply|call|Object|Array|HTMLDocument|HTMLButtonElement|HTMLDivElement|SVGGElement)$/.test(n) && !names.includes(n)) names.push(n);
        });
        return names.slice(0, 4).join(' < ');
    };
    const countNodes = (n) => {
        let c = 0;
        const walk = (x) => { if (!x || typeof x !== 'object') return; c++; ['children', '_critSaved', '_kbColSaved'].forEach(f => (Array.isArray(x[f]) ? x[f] : []).forEach(walk)); };
        walk(n);
        return c;
    };
    const boardSummary = (a) => {
        const k = a && a.kanban;
        if (!k || !Array.isArray(k.cards)) return '';
        const items = k.cards.reduce((s, c) => s + (Array.isArray(c.checklist) ? c.checklist.length : 0), 0);
        return `, board ${k.cards.length} cards / ${items} items`;
    };
    const wrap = (name, describeCall) => {
        const orig = proto[name];
        if (typeof orig !== 'function') return;
        proto[name] = function (...args) {
            let pre = null;
            try { pre = describeCall.before ? describeCall.before.call(this, ...args) : null; } catch (e) { pre = null; }
            const r = orig.apply(this, args);
            try { const text = describeCall.after.call(this, pre, ...args); if (text) log(describeCall.kind || 'action', text); } catch (e) { /* not loggable */ }
            return r;
        };
    };
    const dName = d => nodeLabel(d && d.data);
    const stateText = a => `${countNodes(a.rootData)} nodes${boardSummary(a)}`;

    // Wrapped once every script has added its own versions (these run last).
    const install = () => {
        wrap('pushUndo', { kind: 'step', after() { return `undo step saved by ${callers() || '?'}`; } });
        ['undo', 'redo'].forEach((n) => wrap(n, {
            kind: n,
            before() { return `${stateText(this)}, undo ${this.undoStack.length} / redo ${this.redoStack.length}`; },
            after(pre) { return `${n}: ${pre} -> ${stateText(this)}, undo ${this.undoStack.length} / redo ${this.redoStack.length}${this._kanbanMode ? ' (board view)' : ''}`; }
        }));
        wrap('deleteNode', { before: d => dName(d), after: pre => `delete ${pre}` });
        wrap('deleteNodeAndPromoteChildren', { before: d => `${dName(d)} (${(d && d.data && d.data.children || []).length} children)`, after: pre => `delete keeping children: ${pre}` });
        wrap('moveNodeTo', { before: (m, p) => `${dName(m)} under ${dName(p)}`, after: pre => `move ${pre}` });
        wrap('kbMoveCard', { before(id, col) { const c = this.kbCard(id); const to = this.kbColumn && this.kbColumn(col); return `card "${clip(c && c.title, 60)}" to "${clip(to && to.name, 40)}"`; }, after: pre => `move ${pre}` });
        wrap('switchNotesTab', { kind: 'view', after(pre, scope, id) { const t = this.getNotesTab && this.getNotesTab(scope, id); return `notes tab "${clip(t && t.name, 50)}"`; } });
        wrap('toggleKanbanMode', { kind: 'view', after() { return `Kanban board ${this._kanbanMode ? 'shown' : 'hidden'}`; } });
        wrap('toggleGanttMode', { kind: 'view', after() { return `Gantt chart ${this._ganttMode ? 'shown' : 'hidden'}`; } });
        wrap('loadFlowchartFromList', { kind: 'view', after() { const it = this.flowchartList && this.flowchartList[this.currentSlotIndex]; return `flowchart "${clip(it && it.title, 60)}" opened (${stateText(this)})`; } });
        wrap('createNewFlowchart', { kind: 'view', after() { return 'new flowchart'; } });
        wrap('toggleCriteriaInline', { after: (pre, host) => `criteria shown/hidden on ${nodeLabel(host)}` });
        wrap('kbAddCardCriteriaIdea', { after: (pre, id, text) => `💡 idea "${clip(text, 60)}" under card ${id}'s criteria` });
        wrap('hideNodeEditPopup', {
            before() { const d = this.nodeBeingEdited; return d && d.data ? { data: d.data, name: d.data.name } : null; },
            after(pre) { return pre && pre.data.name !== pre.name ? `rename ${nodeLabel(pre.data)} (was "${clip(pre.name, 60)}")` : null; }
        });
        log('visit', `page opened (${(window.APP_VERSION || 'dev')}), ${navigator.userAgent.replace(/^Mozilla\/5\.0 /, '')}`);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install);
    else install();

    // The ☰ More menu's item.
    document.addEventListener('DOMContentLoaded', () => {
        const menu = document.getElementById('more-menu');
        if (!menu || document.getElementById('more-action-log')) return;
        const b = document.createElement('button');
        b.className = 'menu-item';
        b.type = 'button';
        b.id = 'more-action-log';
        b.textContent = '📜 Download action log';
        b.title = 'Everything done on the site lately (clicks, edits, undo...), as a text file - for tracking down a problem. With a 📁 Folder connected it is also written to its logs folder.';
        b.addEventListener('click', () => { menu.hidden = true; download(); });
        menu.appendChild(b);
    });

    // For the console (and tests): window.flowchartActionLog.text()
    window.flowchartActionLog = { entries: () => entries.slice(), text: () => entries.map(lineOf).join('\n'), download, flush, log };
})();
