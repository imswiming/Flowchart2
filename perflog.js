// ===== Lag log =====
// Every stall on the site - a moment the page couldn't respond (it couldn't
// scroll, a tap didn't register) - with how long it lasted, why, and on which
// device: so slowness on any device can be read back and fixed (by a person, or
// by Claude; see CLAUDE.md).
//
// Why it happened, as far as the browser can tell:
//   - Chrome / Edge (Android and computers): the code that ran during the stall,
//     by function and file, and how much of it was the browser laying the page
//     out (from the browser's own "long animation frame" reports);
//   - every browser (Safari too): which of the app's own steps were running then
//     (renderFlowchart, renderNotesPanel... - its main functions are timed);
//   - and what was on screen and what was done just before (the action log).
// Also once per visit: how long start-up took (page shown, app ready, note ready).
//
// Where it goes - one place for all devices:
//   - Cloud Sync's database (when Cloud Sync is set up on this device): a row of
//     its own for each device, `<sync id>::perflog::<device id>`, its newest
//     MAX lines, sent a minute after a stall and when the page is put away;
//   - ☰ More > "🐢 Lag log (all devices)": every device's lines, merged in time
//     order, downloaded as a text file;
//   - the 📁 Folder (localfolder.js), when one is connected: that same merged
//     file, kept up to date as logs/lag-all-devices.log.
(function () {
    if (typeof FlowchartViewer === 'undefined') return;
    const proto = FlowchartViewer.prototype;

    const KEY = 'flowchart-lag-log';
    const MAX = 1000;
    // A stall: the page unable to respond for this long.
    const STALL_MS = 150;
    const VISIT = Math.random().toString(36).slice(2, 7);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const stamp = (ms) => {
        const d = new Date(ms);
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    };
    const secs = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
    const app = () => window.__flowApp || window.__flowchartApp;

    // ----- This device -----
    const deviceId = () => {
        let id = localStorage.getItem('flowchart-device-id');
        if (!id) {
            id = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            try { localStorage.setItem('flowchart-device-id', id); } catch (e) { /* this visit only */ }
        }
        return id;
    };
    const deviceName = () => {
        const ua = navigator.userAgent || '';
        const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
            : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Mac OS X/.test(ua) ? 'Mac'
            : /Linux/.test(ua) ? 'Linux' : 'device';
        const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
            : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
        const model = (/Android [\d.]+; ([^;)]+)/.exec(ua) || [])[1];
        return `${br} on ${os}${model && model !== 'K' ? ` (${model})` : ''}`;
    };
    const DEVICE = `${deviceName()} ${screen.width}x${screen.height}`;
    const DEV_ID = deviceId();
    const SHORT_ID = DEV_ID.replace(/[^a-z0-9]/gi, '').slice(0, 6);

    let entries = [];
    try { entries = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { entries = []; }
    if (!Array.isArray(entries)) entries = [];
    let dirty = false;
    const lineOf = e => `${stamp(e.t)} [${e.v}] ${DEVICE} #${SHORT_ID} · ${e.m}`;

    let saveTimer = null;
    let sendTimer = null;
    const add = (text) => {
        entries.push({ t: Date.now(), v: VISIT, m: text });
        if (entries.length > MAX) entries.splice(0, entries.length - MAX);
        dirty = true;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(save, 1000);
        if (!sendTimer) sendTimer = setTimeout(send, 60000);
    };
    const save = () => {
        try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch (e) {
            entries = entries.slice(Math.floor(entries.length / 2));
            try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch (e2) { /* next time */ }
        }
    };

    // ----- The app's own steps, timed -----
    // (Only the outermost call: what the app was doing, by name. Kept for a minute.)
    const ops = [];
    let depth = 0;
    Object.getOwnPropertyNames(proto).forEach((name) => {
        const d = Object.getOwnPropertyDescriptor(proto, name);
        if (!d || typeof d.value !== 'function' || name === 'constructor' || !d.writable) return;
        const f = d.value;
        const timed = function () {
            if (depth) return f.apply(this, arguments);
            depth = 1;
            const t0 = performance.now();
            try { return f.apply(this, arguments); } finally {
                depth = 0;
                const dt = performance.now() - t0;
                if (dt >= 40) {
                    ops.push({ name, start: t0, dur: dt });
                    if (ops.length > 200) ops.splice(0, ops.length - 200);
                }
            }
        };
        try { proto[name] = timed; } catch (e) { /* left as it is */ }
    });
    const opsDuring = (start, end) => {
        const got = new Map();
        ops.forEach((o) => {
            const from = Math.max(o.start, start), to = Math.min(o.start + o.dur, end);
            if (to - from > 5) got.set(o.name, (got.get(o.name) || 0) + (to - from));
        });
        return Array.from(got.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, ms]) => `${n} ${secs(ms)}`);
    };

    // ----- What was going on -----
    const context = () => {
        const a = app();
        const bits = [];
        try {
            const view = a && (a._kanbanMode ? 'kanban' : a._ganttMode ? 'gantt' : a._ibMode ? 'idea boards'
                : document.body.classList.contains('notes-doc-scroll') ? 'notes' : 'flowchart');
            if (view) bits.push(`view ${view}`);
            const n = document.querySelectorAll('#flowchart g.node').length;
            if (n) bits.push(`${n} nodes drawn`);
            const tab = a && a.getActiveNotesTab && a.getActiveNotesTab();
            if (tab && tab.content && tab.content.length > 20000) bits.push(`note ${Math.round(tab.content.length / 1000)}k chars`);
        } catch (e) { /* as much as is known */ }
        try {
            const log = window.flowchartActionLog && window.flowchartActionLog.entries();
            const last = log && log.length ? log[log.length - 1] : null;
            if (last && Date.now() - Date.parse(last.t) < 10000) bits.push(`after: ${last.k} ${String(last.m).slice(0, 90)}`);
        } catch (e) { /* none */ }
        return bits.join(' · ');
    };

    // ----- Spotting stalls -----
    // (While the page is out of sight the browser slows it down on purpose: not a stall.)
    let hiddenSince = document.hidden ? performance.now() : null;
    let shownAt = document.hidden ? null : 0;
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) hiddenSince = performance.now();
        else { hiddenSince = null; shownAt = performance.now(); }
    });
    const seenHidden = (start, end) => hiddenSince !== null || (shownAt !== null && shownAt > start - 50 && shownAt < end + 50) || shownAt === null;

    const report = (start, dur, why) => {
        if (dur < STALL_MS || seenHidden(start, start + dur)) return;
        const mine = opsDuring(start, start + dur);
        const parts = [`stall ${secs(dur)}`];
        if (why) parts.push(`why: ${why}`);
        if (mine.length) parts.push(`app: ${mine.join(', ')}`);
        const c = context();
        if (c) parts.push(c);
        add(parts.join(' · '));
    };

    let loaf = false;
    try {
        if (PerformanceObserver.supportedEntryTypes && PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
            loaf = true;
            new PerformanceObserver((list) => {
                list.getEntries().forEach((e) => {
                    const blocking = e.blockingDuration || e.duration;
                    if (blocking < STALL_MS) return;
                    const scripts = (e.scripts || []).slice().sort((a, b) => b.duration - a.duration).slice(0, 3).map((s) => {
                        const file = String(s.sourceURL || '').split('/').pop().split('?')[0];
                        const fn = s.sourceFunctionName || '';
                        const what = [fn || '(anonymous)', file && `in ${file}`, s.invoker && `from ${String(s.invoker).slice(0, 60)}`].filter(Boolean).join(' ');
                        const lay = s.forcedStyleAndLayoutDuration > 20 ? `, ${secs(s.forcedStyleAndLayoutDuration)} of it forced layout` : '';
                        return `${what} ${secs(s.duration)}${lay}`;
                    });
                    const render = e.renderStart && e.styleAndLayoutStart ? (e.startTime + e.duration) - e.styleAndLayoutStart : 0;
                    if (render > 40) scripts.push(`page layout/paint ${secs(render)}`);
                    report(e.startTime, e.duration, scripts.join('; ') || 'browser work (no script named)');
                });
            }).observe({ type: 'long-animation-frame', buffered: true });
        }
    } catch (e) { loaf = false; }
    if (!loaf) {
        // Elsewhere (Safari, Firefox): a timer that should fire every 50ms, and
        // didn't for a while, means the page was held up.
        let last = performance.now();
        setInterval(() => {
            const now = performance.now();
            const gap = now - last - 50;
            last = now;
            if (gap >= STALL_MS) report(now - gap, gap, '');
        }, 50);
    }

    // ----- Start-up, once a visit -----
    const startup = () => {
        const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        const bits = [];
        const paint = performance.getEntriesByName && performance.getEntriesByName('first-contentful-paint')[0];
        if (paint) bits.push(`first shown ${secs(paint.startTime)}`);
        if (nav) bits.push(`page loaded ${secs(nav.domContentLoadedEventEnd)}`);
        if (window.__lagAppReadyAt) bits.push(`app ready ${secs(window.__lagAppReadyAt)}`);
        if (window.__lagNoteReadyAt) bits.push(`note editor ready ${secs(window.__lagNoteReadyAt)}`);
        const c = context();
        add(`start-up: ${bits.join(', ')}${c ? ` · ${c}` : ''}`);
    };
    const waitReady = () => {
        const t0 = performance.now();
        const tick = () => {
            const a = app();
            if (a && !window.__lagAppReadyAt) window.__lagAppReadyAt = performance.now();
            if (a && a.notesEditor && !window.__lagNoteReadyAt) window.__lagNoteReadyAt = performance.now();
            if ((window.__lagNoteReadyAt || performance.now() - t0 > 30000) && window.__lagAppReadyAt) { startup(); return; }
            setTimeout(tick, 100);
        };
        tick();
    };
    if (document.readyState === 'complete') waitReady(); else window.addEventListener('load', waitReady);

    // ----- To Cloud Sync's database: one row per device -----
    const cloud = () => {
        const a = app();
        return a && a.cloudProjectUrl && a.cloudApiKey && a.cloudSyncId
            ? { url: a.cloudProjectUrl, key: a.cloudApiKey, id: a.cloudSyncId, table: a.CLOUD_TABLE || 'flowchart_sync' } : null;
    };
    const headers = c => ({ apikey: c.key, Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' });
    let sending = false;
    const send = async (leaving) => {
        sendTimer = null;
        const c = cloud();
        if (!c || !dirty || sending || !navigator.onLine) return;
        sending = true;
        dirty = false;
        try {
            const body = JSON.stringify([{
                id: `${c.id}::perflog::${DEV_ID}`,
                updated_at: Date.now(),
                data: { device: DEVICE, deviceId: DEV_ID, userAgent: navigator.userAgent, lines: entries.map(lineOf) },
            }]);
            const res = await fetch(`${c.url}/rest/v1/${c.table}`, {
                method: 'POST',
                headers: { ...headers(c), Prefer: 'resolution=merge-duplicates,return=minimal' },
                body,
                // (Sent even as the page closes, if it's small enough to be allowed.)
                keepalive: !!leaving && body.length < 60000,
            });
            if (!res.ok) dirty = true;
        } catch (e) {
            dirty = true;
        } finally {
            sending = false;
        }
    };
    const away = () => { save(); send(true); };
    window.addEventListener('pagehide', away);
    document.addEventListener('visibilitychange', () => { if (document.hidden) away(); });
    // (What was logged before Cloud Sync was ready, sent once it is.)
    setTimeout(() => { if (entries.length) { dirty = true; send(); } }, 20000);

    // ----- All devices, merged -----
    const allDevices = async () => {
        const c = cloud();
        let lines = entries.map(lineOf);
        if (c) {
            const res = await fetch(`${c.url}/rest/v1/${c.table}?id=like.${encodeURIComponent(c.id + '::perflog::')}*&select=id,data`, { headers: headers(c) });
            if (res.ok) {
                const rows = await res.json();
                const mine = `${c.id}::perflog::${DEV_ID}`;
                rows.forEach((r) => { if (r.id !== mine && r.data && Array.isArray(r.data.lines)) lines = lines.concat(r.data.lines); });
            }
        }
        // (Each line starts with its date and time: in time order.)
        return lines.sort();
    };
    const textOf = lines => `Flowchart lag log - every device${cloud() ? '' : ' (this device only: Cloud Sync is not set up here)'} - ${lines.length} lines, oldest first\n`
        + 'Each line: when · [visit] device #id · stall (how long) · why (code that ran) · app (its steps then) · view and last action\n\n'
        + lines.join('\n') + '\n';
    const download = async () => {
        save();
        let lines;
        try { lines = await allDevices(); } catch (e) { lines = entries.map(lineOf); }
        const d = new Date();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([textOf(lines)], { type: 'text/plain' }));
        a.download = `flowchart-lag-log-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.txt`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    };

    // ----- Into the 📁 Folder, every few minutes -----
    const toFolder = async () => {
        const a = app();
        if (!a || typeof a.folderConnected !== 'function' || !a.folderConnected() || !a._lf || !a._lf.handle || document.hidden) return;
        try {
            await send();
            const lines = await allDevices();
            const dir = await a._lf.handle.getDirectoryHandle('logs', { create: true });
            const fh = await dir.getFileHandle('lag-all-devices.log', { create: true });
            const w = await fh.createWritable();
            await w.write(textOf(lines));
            await w.close();
        } catch (e) { /* next time */ }
    };
    setTimeout(toFolder, 30000);
    setInterval(toFolder, 5 * 60000);

    // The ☰ More menu's item.
    const addMenu = () => {
        const menu = document.getElementById('more-menu');
        if (!menu || document.getElementById('more-lag-log')) return;
        const b = document.createElement('button');
        b.className = 'menu-item';
        b.type = 'button';
        b.id = 'more-lag-log';
        b.textContent = '🐢 Lag log (all devices)';
        b.title = 'Every time the site stalled, on every device using this Cloud Sync - how long, why, and what was going on - as a text file.';
        b.addEventListener('click', () => { menu.hidden = true; download(); });
        menu.appendChild(b);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addMenu); else addMenu();

    // For the console (and tests): window.flowchartLagLog.text()
    window.flowchartLagLog = { entries: () => entries.slice(), text: () => entries.map(lineOf).join("\n"), ops: () => ops.slice(), allDevices, download, send, add };
})();
