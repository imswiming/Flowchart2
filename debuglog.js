// 🐞 Copy debug log: everything an AI needs to troubleshoot the app, in one
// block to paste: what's running, which view is open, recent errors, the last
// actions, the list of flowcharts and the open one's live tree (with the runtime
// flags that aren't saved). Pictures are left out (only their size). Capped at
// about 200 KB so it can be pasted.
(function () {
    // ----- Recent errors, from page load -----
    const LOG = [];
    const MAX = 60;
    const push = (kind, args) => {
        try {
            const text = Array.from(args).map((a) => {
                if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack || ''}`;
                if (typeof a === 'object') { try { return JSON.stringify(a).slice(0, 2000); } catch (e) { return String(a); } }
                return String(a);
            }).join(' ');
            LOG.push({ at: new Date().toISOString(), kind, text: text.slice(0, 4000) });
            if (LOG.length > MAX) LOG.shift();
        } catch (e) { /* never break the page */ }
    };
    ['error', 'warn'].forEach((k) => {
        const orig = console[k];
        console[k] = function (...args) { push(k, args); return orig.apply(this, args); };
    });
    window.addEventListener('error', (e) => push('uncaught', [e.error || `${e.message} (${e.filename}:${e.lineno}:${e.colno})`]));
    window.addEventListener('unhandledrejection', (e) => push('unhandled promise', [e.reason]));

    // ----- Building the log -----
    const noPics = s => String(s).replace(/"data:([a-z/+.-]*)[^"]*"/gi, (m, type) => `"<${type || 'data'} picture, ${Math.round(m.length / 1024)} KB>"`);
    const SKIP = new Set(['parent', 'x0', 'y0']);
    // A node tree as it is in memory: every field (runtime flags included),
    // no parent links, cycles or DOM.
    const liveTree = (root) => {
        const seen = new WeakSet();
        const walk = (v, depth) => {
            if (v === null || typeof v !== 'object') return typeof v === 'function' ? undefined : v;
            if (typeof Node !== 'undefined' && v instanceof Node) return '<DOM>';
            if (seen.has(v)) return '<repeat>';
            if (depth > 200) return '<too deep>';
            seen.add(v);
            if (Array.isArray(v)) return v.map(x => walk(x, depth + 1));
            const out = {};
            Object.keys(v).forEach((k) => { if (!SKIP.has(k)) { const w = walk(v[k], depth + 1); if (w !== undefined) out[k] = w; } });
            return out;
        };
        return walk(root, 0);
    };
    const json = (v) => { try { return noPics(JSON.stringify(v, null, 1)); } catch (e) { return `<could not write: ${e.message}>`; } };

    // Caps, so the log stays short enough to paste into a chat.
    const LIVE_MAX = 120000, TOTAL_MAX = 200000, ACTIONS_MAX = 80;
    const cap = (t, n) => (t && t.length > n) ? t.slice(0, n) + `\n… (cut: ${Math.round((t.length - n) / 1024)} KB more not shown)` : t;

    const build = async (app) => {
        const L = [];
        L.push('# Flowchart app debug log');
        L.push('');
        L.push('For troubleshooting: paste this to an AI along with what went wrong. Pictures are replaced by their size.');
        L.push('');
        L.push('## Running');
        let cache = '?';
        try { cache = (await caches.keys()).join(', ') || '(none)'; } catch (e) { /* no caches */ }
        L.push(`- Time: ${new Date().toISOString()}`);
        L.push(`- App version: ${window.APP_VERSION || '?'} · cache: ${cache}`);
        L.push(`- Page: ${location.origin}${location.pathname}`);
        L.push(`- Browser: ${navigator.userAgent}`);
        L.push(`- Window: ${innerWidth} x ${innerHeight} @${devicePixelRatio}x · touch points: ${navigator.maxTouchPoints || 0}`);
        L.push(`- Theme / body classes: ${document.documentElement.className || '-'} | ${document.body.className || '-'}`);
        L.push('');
        if (!app) { L.push('_(The app had not started.)_'); return L.join('\n'); }

        const f = app.flowchartList || [];
        const pick = (keys) => { const o = {}; keys.forEach((k) => { const v = app[k]; if (v !== undefined && typeof v !== 'function') o[k] = (v && typeof v === 'object') ? liveTree(v) : v; }); return o; };
        L.push('## State');
        L.push('```json');
        L.push(json(Object.assign(pick(['currentSlotIndex', '_ibMode', '_kanbanMode', '_ganttMode', '_critView', '_vmPugh', '_vmComboMode', '_vmLeft', '_vmEnteredPick',
            '_kbSelected', '_kbCardTabFor', 'orientation', 'arrangement', 'showPlaceholders', 'transform']), {
            openFlowchart: f[app.currentSlotIndex] ? f[app.currentSlotIndex].title : null,
            selectedNode: app.selectedNode && app.selectedNode.data ? app.selectedNode.data.name : (app.selectedNode && app.selectedNode.name) || null,
            ranking: app._vmRank ? { open: true } : null,
            morphActive: app.vmorphs ? app.vmorphs.active : null,
        })));
        L.push('```');
        L.push('');

        L.push(`## Recent errors and warnings (${LOG.length})`);
        if (!LOG.length) L.push('_(none since the page loaded)_');
        // The same error again is counted, not written out again.
        const seen = new Map();
        LOG.forEach((e) => {
            const k = e.kind + '|' + e.text;
            const s = seen.get(k);
            if (s) { s.n++; s.last = e.at; } else seen.set(k, { e, n: 1, last: e.at });
        });
        seen.forEach(({ e, n, last }) => L.push(`- [${e.at}]${n > 1 ? ` (x${n}, last ${last})` : ''} ${e.kind}: ${cap(e.text, 1500).replace(/\n/g, '\n    ')}`));
        L.push('');

        L.push('## Open flowchart: live data (in memory, runtime flags included)');
        L.push('```json');
        L.push(cap(json(Object.assign({ tree: liveTree(app.rootData) }, pick(['kanban', 'criteria', 'criteriaOptions', 'vmorphs', 'pughMatrices', 'boards', 'gantt']))), LIVE_MAX));
        L.push('```');
        L.push('');

        // Only the names and sizes of the flowcharts: all their saved data made the log far too long.
        L.push(`## Every flowchart (${f.length})`);
        f.forEach((c, i) => {
            L.push(`- ${i + 1}. ${c.title || '(untitled)'}${i === app.currentSlotIndex ? ' (open)' : ''}: ${Math.round((c.data || '').length / 1024)} KB saved`);
        });
        L.push('');

        // The last things the user did (actionlog.js), newest last.
        try {
            const al = window.flowchartActionLog && typeof window.flowchartActionLog.text === 'function' ? window.flowchartActionLog.text() : '';
            if (al) {
                const lines = al.split('\n').filter(Boolean).slice(-ACTIONS_MAX);
                L.push(`## Last actions (${lines.length})`);
                L.push('```');
                lines.forEach(l => L.push(l.length > 400 ? l.slice(0, 400) + '…' : l));
                L.push('```');
                L.push('');
            }
        } catch (e) { /* no action log */ }

        L.push('## Stored (localStorage keys and sizes)');
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                L.push(`- ${k}: ${(localStorage.getItem(k) || '').length} chars`);
            }
        } catch (e) { L.push('_(not readable)_'); }
        return cap(L.join('\n'), TOTAL_MAX);
    };

    // ----- The window -----
    const open = async () => {
        const app = window.__flowApp;
        try { if (app && typeof app.flushNotesEditors === 'function') app.flushNotesEditors(); } catch (e) { /* fine */ }
        const text = await build(app);
        document.querySelectorAll('.dbg-back').forEach(m => m.remove());
        const back = document.createElement('div');
        back.className = 'ib-modal-back ai-x-back dbg-back';
        back.innerHTML = '<div class="ib-modal ai-x"><div class="ib-modal-head"><b>🐞 Debug log</b><button class="ib-btn" type="button" data-x title="Close">✕</button></div>'
            + '<div class="ai-x-note"></div><textarea class="ai-x-text" readonly></textarea>'
            + '<div class="ib-modal-foot ai-x-foot"><button class="ib-btn" type="button" data-dl>⬇ Download .md</button><button class="ib-btn ib-primary" type="button" data-copy>📋 Copy</button><button class="ib-btn" type="button" data-x>Close</button></div></div>';
        const close = () => back.remove();
        back.querySelector('.ai-x-note').textContent = `For troubleshooting: paste this to an AI with what went wrong. ${Math.round(text.length / 1024)} KB · copied to the clipboard.`;
        const ta = back.querySelector('textarea');
        ta.value = text;
        const copy = back.querySelector('[data-copy]');
        const doCopy = async () => {
            try { await navigator.clipboard.writeText(text); } catch (e) { ta.select(); document.execCommand('copy'); }
            copy.textContent = '✓ Copied';
        };
        copy.addEventListener('click', doCopy);
        back.querySelector('[data-dl]').addEventListener('click', () => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
            a.download = `flowchart-debug-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`;
            document.body.append(a); a.click(); a.remove();
        });
        back.querySelectorAll('[data-x]').forEach(b => b.addEventListener('click', close));
        back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
        document.body.append(back);
        doCopy();
    };
    window.flowDebugLog = open;
    window.flowDebugLogText = () => build(window.__flowApp);

    document.addEventListener('click', (e) => {
        const b = e.target.closest && e.target.closest('[data-debug-log]');
        if (!b) return;
        e.stopPropagation();
        const more = document.getElementById('more-menu');
        if (more) more.hidden = true;
        const hb = document.getElementById('hamburger-menu');
        if (hb) hb.classList.remove('active');
        document.querySelectorAll('.hamburger-dropdown.open').forEach(d => d.classList.remove('open'));
        open();
    }, true);
})();
