// Flowchart fast note - desktop. A tray app: press the hotkey (or the floating
// button) from any program, type a note, pick where it goes, and it lands in the
// flowchart app's notes. Favourites can be kept per program (whichever window was
// in front when the box was opened).
'use strict';
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Cloud, checkProjectUrl } = require('./lib/cloud');
const { hoverOpacity, distanceToCentre } = require('./lib/hover');
const { hotCorners, cornerPoint, inCorner, distance, overRect } = require('./lib/corners');
const { mergeFavs, active, mix } = require('./lib/favs');

const END = '__end__';
const DEFAULT_HOTKEY = 'CommandOrControl+Alt+N';

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

// ----- Saved settings -----
const dir = () => app.getPath('userData');
const file = n => path.join(dir(), n);
const readJson = (n, dflt) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch (e) { return dflt; } };
const writeJson = (n, v) => { try { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(file(n), JSON.stringify(v, null, 2)); } catch (e) { console.error('Could not save', n, e); } };
let settings = {};
let queue = [];
const saveSettings = () => writeJson('settings.json', settings);
const saveQueue = () => writeJson('queue.json', queue);
let cloud = null;
const makeCloud = () => {
    cloud = new Cloud({ url: settings.url, key: settings.key, syncId: settings.syncId });
};

// ----- Which program is in front -----
let activeWinFn = null;
let lastExternal = null;
const own = (w) => !!(w && w.owner && (w.owner.processId === process.pid || (w.owner.path || '').toLowerCase() === process.execPath.toLowerCase()));
const pollActive = async () => {
    try {
        if (!activeWinFn) activeWinFn = (await import('active-win')).activeWindow;
        const w = await activeWinFn();
        if (w && !own(w)) lastExternal = w;
        return w;
    } catch (e) { return null; }
};
const programOf = (w) => {
    if (!w || !w.owner) return { key: '', name: 'Any program', title: '' };
    const exe = path.basename(w.owner.path || w.owner.name || '').toLowerCase();
    return { key: exe || String(w.owner.name || '').toLowerCase(), name: w.owner.name || exe, title: String(w.title || '').slice(0, 120) };
};
let boxProgram = { key: '', name: 'Any program', title: '' };

// ----- Windows -----
let tray = null;
let boxWin = null;
let buttonWin = null;
const dev = !app.isPackaged;

const icon = () => {
    // A little yellow note drawn in code (no image files needed).
    const S = 32;
    const buf = Buffer.alloc(S * S * 4);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const i = (y * S + x) * 4;
        const inside = x >= 4 && x < 28 && y >= 3 && y < 29;
        const line = inside && x >= 8 && x < 24 && [10, 15, 20].includes(y);
        const c = line ? [60, 50, 10] : inside ? [255, 204, 0] : null;
        if (c) { buf[i] = c[2]; buf[i + 1] = c[1]; buf[i + 2] = c[0]; buf[i + 3] = 255; }
    }
    return nativeImage.createFromBitmap(buf, { width: S, height: S });
};

const makeBox = () => {
    boxWin = new BrowserWindow({
        width: 420, height: 380, show: false, frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true,
        fullscreenable: false, backgroundColor: '#ffffff', webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
    });
    boxWin.setAlwaysOnTop(true, 'screen-saver');
    boxWin.loadFile('box.html');
    boxWin.on('blur', () => { if (boxWin && boxWin.isVisible() && !boxWin.__keepOpen) boxWin.hide(); });
    boxWin.on('closed', () => { boxWin = null; });
};

// Where the box goes: top middle of the screen the pointer is on, or - when it was opened
// by resting the mouse in a bottom corner - in that corner, above the taskbar.
const placeBox = (corner) => {
    const b = boxWin.getBounds();
    if (corner) {
        const wa = corner.display.workArea;
        boxWin.setPosition(corner.side === 'right' ? wa.x + wa.width - b.width - 8 : wa.x + 8, wa.y + wa.height - b.height - 8);
        return;
    }
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    boxWin.setPosition(Math.round(d.workArea.x + (d.workArea.width - b.width) / 2), d.workArea.y + 8);
};

const openBox = async (fresh, corner) => {
    // Which program was in front: asked for right now (the hotkey leaves it in front), else the last one seen.
    const w = (await pollActive()) || lastExternal;
    boxProgram = programOf(own(w) ? lastExternal : (w || lastExternal));
    if (!boxWin) makeBox();
    placeBox(corner);
    // Opened from a corner it stays until the mouse leaves the corner, whatever else gets focus.
    boxWin.__keepOpen = !!corner;
    boxWin.webContents.send('open', { fresh: fresh !== false, corner: !!corner });
    boxWin.show();
    boxWin.focus();
    boxWin.webContents.focus();
};
const toggleBox = () => { if (boxWin && boxWin.isVisible()) boxWin.hide(); else openBox(); };

const makeButton = () => {
    const d = screen.getPrimaryDisplay().workArea;
    const pos = settings.button || { x: d.x + d.width - 60, y: d.y + d.height - 120 };
    buttonWin = new BrowserWindow({
        x: pos.x, y: pos.y, width: 44, height: 44, frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true,
        focusable: false, hasShadow: false, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
    });
    buttonWin.setAlwaysOnTop(true, 'screen-saver');
    buttonWin.loadFile('button.html');
    buttonWin.on('closed', () => { buttonWin = null; });
};
// ----- Settings kept the same on every PC (see lib/favs.js) -----
const UI_FIELDS = ['buttonVisible', 'hoverMode', 'hoverRadius', 'lastAny', 'cornerMode', 'cornerSide'];
let syncing = false;
let syncAgain = false;
let syncTimer = null;
const scheduleSync = () => { clearTimeout(syncTimer); syncTimer = setTimeout(() => syncUi(), 1500); };
// A setting changed here: remember when, then share it.
const touch = (field) => {
    settings.stamps = settings.stamps || {};
    settings.stamps[field] = Date.now();
    saveSettings();
    scheduleSync();
};
const uiLocal = () => {
    const out = {};
    UI_FIELDS.forEach((f) => {
        const at = (settings.stamps || {})[f];
        if (at > 0 && settings[f] !== undefined) out[f] = { v: settings[f], at };
    });
    return out;
};
// Settings that arrived from another PC: taken over, and shown in effect straight away.
const applyUi = (ui) => {
    settings.stamps = settings.stamps || {};
    let changed = false;
    UI_FIELDS.forEach((f) => {
        const e = ui[f];
        if (!e || !(e.at > (settings.stamps[f] || 0))) return;
        const before = settings[f];
        settings[f] = e.v;
        settings.stamps[f] = e.at;
        changed = true;
        if (f === 'buttonVisible' && before !== e.v) {
            if (e.v === false) { if (buttonWin) buttonWin.hide(); } else if (!buttonWin) makeButton(); else buttonWin.show();
        }
    });
    if (changed) { hoverTick(); buildTrayMenu(); }
};
const syncUi = async () => {
    if (!cloud || !cloud.ready) return null;
    if (syncing) { syncAgain = true; return null; }
    syncing = true;
    try {
        await cloud.syncUi((remote) => {
            const m = mix(uiLocal(), settings.programs || {}, remote);
            applyUi(m.ui);
            settings.programs = m.programs;
            saveSettings();
            return { data: m.data, changed: m.changed };
        });
    } catch (e) {
        console.error('Syncing the settings failed:', e && e.message);
    } finally {
        syncing = false;
        if (syncAgain) { syncAgain = false; scheduleSync(); }
    }
    return state();
};

const showButton = (on) => {
    settings.buttonVisible = on;
    touch('buttonVisible');
    if (on) { if (!buttonWin) makeButton(); else buttonWin.show(); } else if (buttonWin) buttonWin.hide();
    buildTrayMenu();
};

// ----- Show only when the mouse is near -----
// The button fades in as the pointer comes within a radius of it and out again beyond it;
// the circle is centred on the button, so it moves when the button is dragged. While it is
// invisible, clicks pass straight through it.
const hoverRadius = () => settings.hoverRadius || 300;
let lastOpacity = 1;
let ignoring = false;
const applyOpacity = (o) => {
    if (!buttonWin) return;
    if (Math.abs(o - lastOpacity) > 0.02 || o === 0 || o === 1) {
        lastOpacity = o;
        try { buttonWin.setOpacity(o); } catch (e) { /* unsupported */ }
    }
    const shouldIgnore = o < 0.05;
    if (shouldIgnore !== ignoring) { ignoring = shouldIgnore; buttonWin.setIgnoreMouseEvents(shouldIgnore); }
};
const hoverTick = () => {
    if (!buttonWin || !buttonWin.isVisible()) return;
    if (!settings.hoverMode) { applyOpacity(1); return; }
    applyOpacity(hoverOpacity(distanceToCentre(screen.getCursorScreenPoint(), buttonWin.getBounds()), hoverRadius()));
};
const setHoverMode = (on) => {
    settings.hoverMode = !!on;
    touch('hoverMode');
    hoverTick();
    buildTrayMenu();
};

// ----- Bottom corner mode -----
// Rest the mouse in the bottom-right corner of the right-hand monitor (or the bottom-left corner of
// the left-hand one) and the note box opens with the cursor in the text. Type and press Enter to add
// the note (Esc cancels). Moving the mouse away only closes the box if nothing has been typed or
// pasted into it. The tab and heading are the ones last used for the program in front.
const CORNER_SIZE = 6;        // px: the hot square at the very corner
const CORNER_DWELL_MS = 250;  // how long the pointer rests there
const CORNER_LEAVE_PX = 90;   // how far away counts as "moved away"
const CORNER_LEAVE_MS = 200;
const corner = { state: 'idle', since: 0, leaveSince: 0, active: null, needLeave: false, holdUntil: 0, draft: false };
const endCorner = (close) => {
    const was = corner.active;
    corner.state = 'idle';
    corner.since = 0;
    corner.leaveSince = 0;
    corner.active = null;
    corner.holdUntil = 0;
    if (boxWin) boxWin.__keepOpen = false;
    corner.draft = false;
    if (close && boxWin && boxWin.isVisible()) boxWin.hide();
    return was;
};
const startCorner = async (c) => {
    corner.state = 'active';
    corner.active = c;
    corner.leaveSince = 0;
    corner.draft = false;
    await openBox(true, c);
};
const startCornerForTest = (c) => startCorner(c);
const cornerTick = () => {
    if (!settings.cornerMode || !cloud || !cloud.ready) {
        if (corner.state === 'active') endCorner(false);
        corner.since = 0;
        return;
    }
    const pt = screen.getCursorScreenPoint();
    const now = Date.now();
    if (corner.state === 'active') {
        // closed some other way (Esc, Cancel, the hotkey): over, and the corner must be left before it can open again
        if (!boxWin || !boxWin.isVisible()) { endCorner(false); corner.needLeave = true; return; }
        // Still "at the corner" while the pointer is near it, or over the box itself (so the notes can
        // be looked at and the tab or heading picked), or a tab/heading list is open.
        const away = distance(pt, cornerPoint(corner.active)) > CORNER_LEAVE_PX && !overRect(pt, boxWin.getBounds(), 4) && now >= corner.holdUntil;
        if (away) {
            if (!corner.leaveSince) corner.leaveSince = now;
            else if (now - corner.leaveSince >= CORNER_LEAVE_MS && !corner.draft) endCorner(true); // nothing typed: just close
        } else corner.leaveSince = 0;
        return;
    }
    const corners = hotCorners(screen.getAllDisplays(), settings.cornerSide);
    if (corner.needLeave) {
        if (!corners.some(c => distance(pt, cornerPoint(c)) <= CORNER_LEAVE_PX)) corner.needLeave = false;
        return;
    }
    const c = corners.find(x => inCorner(pt, x, CORNER_SIZE));
    if (!c || (boxWin && boxWin.isVisible())) { corner.since = 0; return; }
    if (!corner.since) corner.since = now;
    else if (now - corner.since >= CORNER_DWELL_MS) { corner.since = 0; startCorner(c); }
};
const setCornerSide = (side) => {
    settings.cornerSide = side;
    touch('cornerSide');
    corner.needLeave = true;
    if (corner.state === 'active') endCorner(false);
    buildTrayMenu();
};
const setCornerMode = (on) => {
    settings.cornerMode = !!on;
    touch('cornerMode');
    if (!on && corner.state === 'active') endCorner(false);
    buildTrayMenu();
};

const buildTrayMenu = () => {
    if (!tray) return;
    const hk = settings.hotkey || DEFAULT_HOTKEY;
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: `New note (${hk.replace('CommandOrControl', 'Ctrl')})`, click: () => openBox() },
        { label: 'Floating button', type: 'checkbox', checked: settings.buttonVisible !== false, click: (m) => showButton(m.checked) },
        { label: 'Show button only when the mouse is near', type: 'checkbox', checked: !!settings.hoverMode, click: (m) => setHoverMode(m.checked) },
        { label: 'Bottom corner mode (rest the mouse in a bottom corner)', type: 'checkbox', checked: !!settings.cornerMode, click: (m) => setCornerMode(m.checked) },
        { label: 'Corner when there is one monitor', submenu: [['right', 'Bottom right'], ['left', 'Bottom left'], ['both', 'Both bottom corners']].map(([v, label]) => ({
            label, type: 'radio', checked: (settings.cornerSide || 'right') === v, click: () => setCornerSide(v)
        })) },
        { label: 'How near', submenu: [150, 300, 500].map((r) => ({
            label: r === 150 ? 'Near (150 px)' : r === 300 ? 'Large (300 px)' : 'Very large (500 px)',
            type: 'radio', checked: hoverRadius() === r, click: () => { settings.hoverRadius = r; touch('hoverRadius'); buildTrayMenu(); }
        })) },
        { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (m) => app.setLoginItemSettings({ openAtLogin: m.checked }) },
        { type: 'separator' },
        { label: 'Change connection (URL, key, Sync ID)', click: () => { settings.syncId = ''; saveSettings(); makeCloud(); openBox(); } },
        { type: 'separator' },
        { label: 'Quit', click: () => app.quit() }
    ]));
};

// ----- Sending (with a queue for when there's no connection) -----
const sentWaiting = []; // sent, not yet seen in the website's preview of the note
let flushing = false;
const flush = async () => {
    if (flushing || !queue.length || !cloud || !cloud.ready) return { ok: queue.length === 0 };
    flushing = true;
    let err = null;
    try {
        while (queue.length) {
            await cloud.addToInbox(queue[0]);
            // Shown in the panel as waiting until the website has put it in the note.
            sentWaiting.push(queue[0]);
            if (sentWaiting.length > 20) sentWaiting.shift();
            queue.shift();
            saveQueue();
        }
    } catch (e) { err = e; } finally { flushing = false; }
    return { ok: !err, error: err && err.message };
};

const refreshTargets = async () => {
    try {
        if (!cloud || !cloud.ready) return null;
        const t = await cloud.getTargets();
        if (t) { settings.targets = t; saveSettings(); }
        return t;
    } catch (e) { return null; }
};

const programData = () => {
    settings.programs = settings.programs || {};
    const k = boxProgram.key || '*';
    const p = settings.programs[k] = settings.programs[k] || { name: boxProgram.name, favs: [] };
    p.name = boxProgram.name || p.name;
    p.favs = p.favs || [];
    return p;
};

// What the box starts on for the program in front, best first: the pick last made for that program
// (chosen or sent), then that program's favourites; only a program with neither borrows the last pick
// made anywhere. Nothing is taken from other programs' favourites.
const picksFor = () => {
    const p = programData();
    const out = [];
    if (p.last && p.last.tab) out.push({ tab: p.last.tab, heading: p.last.heading || END });
    active(p.favs).forEach(f => out.push({ tab: f.tab, heading: f.heading || END }));
    if (!out.length && settings.lastAny && settings.lastAny.tab) out.push(settings.lastAny);
    return out;
};

const state = () => ({
    configured: !!(settings.url && settings.key && settings.syncId),
    url: settings.url || '', key: settings.key || '', syncId: settings.syncId || '',
    program: boxProgram,
    targets: settings.targets || null,
    programFavs: active(programData().favs).map(f => ({ tab: f.tab, heading: f.heading })),
    picks: picksFor(),
    queued: queue.length,
    hotkey: settings.hotkey || DEFAULT_HOTKEY,
    version: app.getVersion(), where: __dirname
});

const handle = (name, fn) => ipcMain.handle(name, async (e, arg) => { try { return await fn(arg || {}); } catch (err) { return { error: err.message || String(err) }; } });

handle('state', async () => { const s = state(); return s; });
// The chosen tab's note for the box's panel, plus the notes sent to it that the website
// hasn't taken in yet (shown as waiting). Fetched at most every few seconds.
let previewCache = null;
let previewAt = 0;
handle('preview', async ({ tab, force }) => {
    if (cloud && cloud.ready && (force || !previewCache || Date.now() - previewAt > 4000)) {
        try { previewCache = await cloud.getPreview(); previewAt = Date.now(); } catch (e) { /* the last one */ }
    }
    const t = previewCache && previewCache.tabs && previewCache.tabs[tab];
    // An edit made in the panel shows as made until the website has taken it in (a preview made after it).
    const ed = edits[tab];
    if (ed && previewCache && previewCache.at > ed.at && !queue.some(i => i && i.kind === 'edit' && i.tab === tab)) delete edits[tab];
    const html = edits[tab] ? edits[tab].html : (t ? t.html : null);
    // A sent note is in the note once a preview made after it has its first line.
    const plain = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
    const inNote = (i) => {
        const p = previewCache && previewCache.tabs && previewCache.tabs[i.tab];
        if (!p || !(previewCache.at > i.at)) return false;
        const first = String(i.text || '').split(/\n/).map(x => x.trim()).filter(Boolean)[0];
        return first ? plain(p.html).includes(first.replace(/\s+/g, ' ')) : true;
    };
    for (let n = sentWaiting.length - 1; n >= 0; n--) if (inNote(sentWaiting[n])) sentWaiting.splice(n, 1);
    const waiting = queue.concat(sentWaiting).filter(i => i && i.tab === tab && i.kind !== 'edit').map(i => ({ text: i.text, heading: i.heading, images: i.images || [] }));
    return { html, media: t ? t.media || {} : {}, at: previewCache ? previewCache.at : 0, waiting, edited: !!edits[tab] };
});
// The panel's note was edited (text, bullets, checklists): the whole note as edited, with the version it was
// edited from (`base`), goes to the inbox; the website puts it in the tab (keeping anything added there since).
const edits = {}; // tab -> { html, at }: the last edit made here, shown until the website has it
handle('send-edit', async ({ tab, base, html }) => {
    if (typeof tab !== 'string' || typeof html !== 'string' || typeof base !== 'string') throw new Error('Nothing to save.');
    if (html.length > 2000000) throw new Error('The note is too big to send from here.');
    const target = settings.targets && settings.targets.tabs.find(x => x.key === tab);
    if (!target) throw new Error('That tab is not one the website shares.');
    const at = Date.now();
    edits[tab] = { html, at };
    // Still waiting to go: the newest edit of the same tab replaces it (keeping where it started from).
    const last = queue[queue.length - 1];
    if (last && last.kind === 'edit' && last.tab === tab && !flushing) { last.html = html; last.at = at; }
    else queue.push({ id: crypto.randomUUID(), at, kind: 'edit', tab, chart: target.chart || null, base, html, text: '', from: boxProgram.name || '' });
    saveQueue();
    const r = await flush();
    return { ok: true, sent: r.ok, error: r.error };
});
handle('refresh-targets', async () => { await Promise.all([refreshTargets(), syncUi()]); return state(); });
handle('save-config', async ({ url, key, syncId }) => {
    const u = checkProjectUrl(url);
    const k = String(key || '').trim();
    const id = String(syncId || '').trim();
    if (!k) throw new Error('Enter the anon / public key too.');
    if (!id) throw new Error('Enter the Sync ID too.');
    const probe = new Cloud({ url: u, key: k, syncId: id });
    await probe.check(); // the key works and the Sync ID is one the website uses
    settings.url = u; settings.key = k; settings.syncId = id;
    saveSettings();
    makeCloud();
    await refreshTargets();
    syncUi();
    flush();
    return state();
});
handle('send', async ({ text, tab, heading, images }) => {
    const t = String(text || '').replace(/\s+$/, '');
    const pics = (Array.isArray(images) ? images : []).filter(u => typeof u === 'string' && /^data:image\//.test(u)).slice(0, 8);
    if (!t.trim() && !pics.length) throw new Error('Type a note or paste a picture first.');
    if (pics.reduce((n, u) => n + u.length, 0) > 12000000) throw new Error('The pictures are too big - paste fewer or smaller ones.');
    const target = settings.targets && settings.targets.tabs.find(x => x.key === tab);
    if (!target) throw new Error('Pick a tab first.');
    const item = {
        id: crypto.randomUUID(), at: Date.now(), text: t, tab, heading: heading || END,
        chart: target.chart || null, from: boxProgram.name || ''
    };
    if (pics.length) item.images = pics;
    queue.push(item);
    saveQueue();
    const pick = { tab, heading: heading || END };
    programData().last = Object.assign({ at: Date.now() }, pick);
    settings.lastAny = pick;
    touch('lastAny'); // also saves, and shares the program's last pick
    const r = await flush();
    return { ok: true, sent: r.ok, queued: queue.length, error: r.error };
});
// The person chose a tab/heading (or a favourite) in the box: remembered for this program, so coming
// back to it later starts on the same choice - even if no note was added.
handle('select', async ({ tab, heading }) => {
    if (typeof tab !== 'string' || !tab) return {};
    programData().last = { tab, heading: heading || END, at: Date.now() };
    saveSettings();
    scheduleSync();
    return {};
});
handle('fav-add', async ({ tab, heading }) => {
    const p = programData();
    p.favs = mergeFavs(p.favs, [{ tab, heading: heading || END, at: Date.now() }]);
    saveSettings();
    scheduleSync();
    return state();
});
handle('fav-del', async ({ tab, heading }) => {
    const p = programData();
    // kept as a deletion mark, so the other PCs drop it too
    p.favs = mergeFavs(p.favs, [{ tab, heading: heading || END, at: Date.now(), del: true }]);
    saveSettings();
    scheduleSync();
    return state();
});
handle('resize', async ({ height, full }) => {
    if (boxWin && full) {
        // The note's panel is showing: the box runs from the top of the screen to the bottom (above the taskbar).
        const b = boxWin.getBounds();
        const wa = (corner.state === 'active' && corner.active) ? corner.active.display.workArea : screen.getDisplayMatching(b).workArea;
        boxWin.setBounds({ x: b.x, y: wa.y + 8, width: b.width, height: wa.height - 16 });
        return {};
    }
    if (boxWin && height) {
        const b = boxWin.getBounds();
        const h = Math.min(Math.max(120, Math.round(height)), 700);
        let y = b.y;
        // In a corner the box grows upwards: its bottom edge stays put.
        if (corner.state === 'active' && corner.active) { const wa = corner.active.display.workArea; y = wa.y + wa.height - h - 8; }
        // Wherever it is, it never runs off the bottom (or top) of the screen it is on.
        const wa2 = screen.getDisplayMatching(b).workArea;
        if (y + h > wa2.y + wa2.height - 8) y = wa2.y + wa2.height - h - 8;
        if (y < wa2.y) y = wa2.y;
        boxWin.setBounds({ x: b.x, y, width: b.width, height: h });
    }
    return {};
});
// A tab/heading list being open (it's drawn outside the box): hold the corner session for a few seconds.
// What the box tells us about its contents: text typed or a picture pasted in.
handle('draft', async ({ has }) => { corner.draft = !!has; return {}; });
handle('corner-hold', async ({ on }) => { corner.holdUntil = on ? Date.now() + 8000 : 0; return {}; });
handle('keep-open', async ({ on }) => { if (boxWin) boxWin.__keepOpen = !!on; return {}; });
handle('hide', async () => { if (boxWin) boxWin.hide(); return {}; });
handle('open-box', async () => { openBox(); return {}; });
handle('button-move', async ({ dx, dy }) => {
    if (!buttonWin) return {};
    const b = buttonWin.getBounds();
    buttonWin.setPosition(b.x + Math.round(dx), b.y + Math.round(dy));
    return {};
});
handle('button-menu', async () => {
    // Right-click on the floating button: close it (or the whole app).
    if (!buttonWin) return {};
    Menu.buildFromTemplate([
        { label: 'New note', click: () => openBox() },
        { label: 'Show only when the mouse is near', type: 'checkbox', checked: !!settings.hoverMode, click: (m) => setHoverMode(m.checked) },
        { label: 'Bottom corner mode', type: 'checkbox', checked: !!settings.cornerMode, click: (m) => setCornerMode(m.checked) },
        { label: 'Hide this button', click: () => showButton(false) },
        { type: 'separator' },
        { label: 'Quit fast note', click: () => app.quit() }
    ]).popup({ window: buttonWin });
    return {};
});
handle('button-drop', async () => {
    if (buttonWin) { const b = buttonWin.getBounds(); settings.button = { x: b.x, y: b.y }; saveSettings(); }
    return {};
});

// ----- Start -----
app.on('second-instance', () => openBox());
app.on('window-all-closed', (e) => e.preventDefault());

app.whenReady().then(() => {
    settings = readJson('settings.json', {});
    queue = readJson('queue.json', []);
    // Settings and favourites saved before they were shared get their first time stamp now.
    settings.stamps = settings.stamps || {};
    UI_FIELDS.forEach((f) => { if (settings[f] !== undefined && !settings.stamps[f]) settings.stamps[f] = Date.now(); });
    Object.keys(settings.programs || {}).forEach((k) => {
        const pr = settings.programs[k];
        pr.favs = (pr.favs || []).map(f => (f.at ? f : Object.assign({}, f, { at: Date.now() })));
        if (pr.last && !pr.last.at) pr.last.at = Date.now();
    });
    makeCloud();
    tray = new Tray(icon());
    tray.setToolTip('Flowchart fast note v' + app.getVersion());
    tray.on('click', () => openBox());
    buildTrayMenu();
    const hk = settings.hotkey || DEFAULT_HOTKEY;
    if (!globalShortcut.register(hk, () => toggleBox())) console.error('The hotkey', hk, 'is taken by another program.');
    if (settings.buttonVisible !== false) makeButton();
    makeBox();
    setInterval(pollActive, 800);
    setInterval(hoverTick, 80);
    setInterval(cornerTick, 60);
    setInterval(() => { flush(); }, 20000);
    setInterval(() => { if (boxWin && boxWin.isVisible()) refreshTargets(); }, 60000);
    refreshTargets();
    syncUi();
    setInterval(() => { syncUi(); }, 45000);
    flush();
    if (process.argv.includes('--selftest')) {
        // Opens the box and the button's page for real and asks the page for its state over IPC.
        setTimeout(async () => {
            try {
                await openBox();
                await new Promise(r => setTimeout(r, 1500));
                const st = await boxWin.webContents.executeJavaScript('window.fn.state().then(s => JSON.stringify({ configured: s.configured, program: s.program.name, hotkey: s.hotkey }))');
                const shown = await boxWin.webContents.executeJavaScript('document.getElementById("setup").classList.contains("hidden") ? "note" : "setup"');
                const btn = buttonWin ? await buttonWin.webContents.executeJavaScript('typeof window.fn.openBox') : 'no button';
                console.log('selftest ok', JSON.stringify({ program: programOf(await pollActive()), hotkey: hk, state: JSON.parse(st), view: shown, button: btn }));
                // Opened the way the corner mode does, with no key press or click from the person:
                // does the box come up in the corner with the cursor in a text field?
                boxWin.hide();
                await new Promise(r => setTimeout(r, 300));
                const c = hotCorners(screen.getAllDisplays(), settings.cornerSide)[0];
                await startCornerForTest(c);
                await new Promise(r => setTimeout(r, 1200));
                const info = {
                    focused: boxWin.isFocused(),
                    docFocus: await boxWin.webContents.executeJavaScript('document.hasFocus()'),
                    active: await boxWin.webContents.executeJavaScript('(document.activeElement && (document.activeElement.id || document.activeElement.tagName))'),
                    hint: await boxWin.webContents.executeJavaScript('!document.getElementById("hint").classList.contains("hidden")'),
                    box: boxWin.getBounds(), workArea: c.display.workArea, side: c.side
                };
                console.log('cornertest', JSON.stringify(info));
                // The mouse "leaves": nothing typed, so the box just closes.
                endCorner(true);
                await new Promise(r => setTimeout(r, 800));
                console.log('cornertest after leaving, box visible:', boxWin.isVisible());
                // The pointer's position is faked from here (the real mouse is left alone): near the corner,
                // then over the box, then far away.
                settings.cornerMode = true;
                cloud = { ready: true };
                const realPoint = screen.getCursorScreenPoint;
                let fake = null;
                screen.getCursorScreenPoint = () => fake || realPoint.call(screen);
                const cp = cornerPoint(c);
                const wait = ms => new Promise(r => setTimeout(r, ms));
                fake = { x: cp.x - 1, y: cp.y - 1 };
                await startCorner(c);
                await wait(700);
                const stages = { atCorner: corner.state };
                const bb = boxWin.getBounds();
                fake = { x: bb.x + 60, y: bb.y + 60 };       // away from the corner, but over the box
                await wait(900);
                stages.overBox = corner.state + '/' + boxWin.isVisible();
                fake = { x: bb.x - 300, y: bb.y - 300 };     // away from both
                await wait(900);
                stages.away = corner.state + '/' + boxWin.isVisible();
                console.log('cornertest stages', JSON.stringify(stages));
                // The same again with something typed: moving away must leave the box open.
                fake = { x: cp.x - 1, y: cp.y - 1 };
                corner.needLeave = false;
                await startCorner(c);
                await wait(300);
                corner.draft = true;
                fake = { x: bb.x - 300, y: bb.y - 300 };
                await wait(900);
                console.log('cornertest typed, mouse away:', corner.state + '/' + boxWin.isVisible());
                // A real paste of a picture (a screenshot on the system clipboard) into the box.
                endCorner(false);
                await openBox(true);
                await wait(800);
                await boxWin.webContents.executeJavaScript("document.getElementById('setup').classList.add('hidden'); document.getElementById('note').classList.remove('hidden'); document.getElementById('text').focus();");
                // A picture on the system clipboard (put there from the page, as a screenshot tool would).
                await boxWin.webContents.executeJavaScript(`(async () => {
                    const c = document.createElement('canvas'); c.width = 300; c.height = 160;
                    const g = c.getContext('2d'); g.fillStyle = '#c85028'; g.fillRect(0, 0, 300, 160);
                    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
                    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                })()`, true);
                boxWin.webContents.paste();
                await wait(1500);
                const pasted = await boxWin.webContents.executeJavaScript("JSON.stringify({ thumbs: document.querySelectorAll('#pics img').length, status: document.getElementById('status').textContent, loaded: Array.from(document.querySelectorAll('#pics img')).map(i => i.naturalWidth + 'x' + i.naturalHeight) })");
                console.log('pastetest', pasted);
                // However tall the box is asked to grow, it stays on the screen: from the top-middle spot,
                // from a spot near the bottom of the screen, and from the bottom corner.
                const waNow = screen.getDisplayMatching(boxWin.getBounds()).workArea;
                const fits = () => { const b = boxWin.getBounds(); return b.y >= waNow.y && b.y + b.height <= waNow.y + waNow.height; };
                const clamp = {};
                await boxWin.webContents.executeJavaScript('window.fn.resize({ height: 640 })');
                clamp.top = fits();
                boxWin.setPosition(boxWin.getBounds().x, waNow.y + waNow.height - 150);
                await boxWin.webContents.executeJavaScript('window.fn.resize({ height: 640 })');
                clamp.nearBottom = fits() + ' y=' + boxWin.getBounds().y + ' h=' + boxWin.getBounds().height;
                endCorner(false);
                await startCorner(c);
                await wait(500);
                await boxWin.webContents.executeJavaScript('window.fn.resize({ height: 640 })');
                clamp.corner = fits();
                console.log('clamptest', JSON.stringify(clamp));
                // Each program has its own favourites and its own remembered choice. Windows are faked
                // (what active-win would report) for three different programs.
                endCorner(false);
                boxWin.hide();
                cloud = null;
                settings.url = 'https://x.supabase.co'; settings.key = 'k'; settings.syncId = 'id';
                settings.targets = { chart: 'C', favs: [{ tab: 'global:g1', heading: '4|Ideas' }], tabs: [
                    { key: 'chart:t1', label: 'Notes 1', chart: 'C', headings: [{ value: '4|Alpha', label: 'Alpha' }, { value: '4|Beta', label: 'Beta' }] },
                    { key: 'chart:t2', label: 'Notes 2', chart: 'C', headings: [{ value: '4|Gamma', label: 'Gamma' }] },
                    { key: 'global:g1', label: 'Global', chart: null, headings: [{ value: '4|Ideas', label: 'Ideas' }] }] };
                settings.programs = {
                    'code.exe': { name: 'Visual Studio Code', favs: [{ tab: 'chart:t1', heading: '4|Beta', at: 1 }] },
                    'chrome.exe': { name: 'Google Chrome', favs: [{ tab: 'chart:t2', heading: '4|Gamma', at: 1 }, { tab: 'chart:t1', heading: '4|Alpha', at: 2 }] }
                };
                settings.lastAny = { tab: 'global:g1', heading: '4|Ideas' };
                const fakeWin = (exe, name) => async () => ({ title: name, owner: { name, path: 'C:\\Apps\\' + exe, processId: 4242 } });
                const look = async () => JSON.parse(await boxWin.webContents.executeJavaScript(`JSON.stringify({
                    prog: document.querySelector('#prog b').textContent,
                    tab: document.getElementById('tab').value, heading: document.getElementById('heading').value,
                    chips: Array.from(document.querySelectorAll('#favs .fav button:not(.del)')).map(b => b.textContent)
                })`));
                const openAs = async (exe, name) => { activeWinFn = fakeWin(exe, name); await openBox(true); await wait(1200); return look(); };
                const per = {};
                per.code = await openAs('Code.exe', 'Visual Studio Code');
                per.chrome = await openAs('chrome.exe', 'Google Chrome');
                per.unseen = await openAs('notepad.exe', 'Notepad');
                // In Chrome, pick the other favourite by clicking its chip - then use VS Code, then come back to Chrome
                activeWinFn = fakeWin('chrome.exe', 'Google Chrome');
                await openBox(true); await wait(900);
                await boxWin.webContents.executeJavaScript(`Array.from(document.querySelectorAll('#favs .fav button:not(.del)')).find(b => b.textContent.includes('Alpha')).click()`);
                await wait(400);
                per.chromeChose = await look();
                per.codeAgain = await openAs('Code.exe', 'Visual Studio Code');
                per.chromeBack = await openAs('chrome.exe', 'Google Chrome');
                // picking a tab with the list (no favourite) is remembered too
                await boxWin.webContents.executeJavaScript(`(() => { const b = document.querySelectorAll('.picker-btn')[0]; b.click(); document.querySelectorAll('.picker-list')[0].children[2].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); })()`);
                await wait(500);
                per.notepadChose = null;
                per.chromeAfterList = await look();
                per.chromeReopen = await openAs('chrome.exe', 'Google Chrome');
                console.log('perprogram', JSON.stringify(per));
                screen.getCursorScreenPoint = realPoint;
            } catch (e) { console.log('selftest FAILED', e && e.message); }
            app.exit(0);
        }, 2500);
    }
});

app.on('will-quit', () => globalShortcut.unregisterAll());
