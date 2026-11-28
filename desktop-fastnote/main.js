// Flowchart fast note - desktop. A tray app: press the hotkey (or the floating
// button) from any program, type a note, pick where it goes, and it lands in the
// flowchart app's notes. Favourites can be kept per program (whichever window was
// in front when the box was opened).
'use strict';
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, screen, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Cloud, AuthError, checkProjectUrl } = require('./lib/cloud');

const END = '__end__';
const DEFAULT_HOTKEY = 'CommandOrControl+Alt+N';

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

// ----- Saved settings (not secret) and the sign-in (encrypted) -----
const dir = () => app.getPath('userData');
const file = n => path.join(dir(), n);
const readJson = (n, dflt) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch (e) { return dflt; } };
const writeJson = (n, v) => { try { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(file(n), JSON.stringify(v, null, 2)); } catch (e) { console.error('Could not save', n, e); } };
let settings = {};
let queue = [];
const saveSettings = () => writeJson('settings.json', settings);
const saveQueue = () => writeJson('queue.json', queue);
const loadSession = () => {
    try {
        const raw = fs.readFileSync(file('session.bin'));
        const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
        return JSON.parse(text);
    } catch (e) { return null; }
};
const saveSession = (s) => {
    try {
        fs.mkdirSync(dir(), { recursive: true });
        if (!s) { fs.rmSync(file('session.bin'), { force: true }); return; }
        const text = JSON.stringify(s);
        fs.writeFileSync(file('session.bin'), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text));
    } catch (e) { console.error('Could not save the sign-in', e); }
};

let cloud = null;
const makeCloud = () => {
    cloud = new Cloud({ url: settings.url, key: settings.key, session: loadSession(), onSession: saveSession });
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
        fullscreenable: false, backgroundColor: '#222833', webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
    });
    boxWin.setAlwaysOnTop(true, 'screen-saver');
    boxWin.loadFile('box.html');
    boxWin.on('blur', () => { if (boxWin && boxWin.isVisible() && !boxWin.__keepOpen) boxWin.hide(); });
    boxWin.on('closed', () => { boxWin = null; });
};

const placeBox = () => {
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const b = boxWin.getBounds();
    boxWin.setPosition(Math.round(d.workArea.x + (d.workArea.width - b.width) / 2), d.workArea.y + 8);
};

const openBox = async (fresh) => {
    // Which program was in front: asked for right now (the hotkey leaves it in front), else the last one seen.
    const w = (await pollActive()) || lastExternal;
    boxProgram = programOf(own(w) ? lastExternal : (w || lastExternal));
    if (!boxWin) makeBox();
    placeBox();
    boxWin.webContents.send('open', { fresh: fresh !== false });
    boxWin.show();
    boxWin.focus();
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
const showButton = (on) => {
    settings.buttonVisible = on;
    saveSettings();
    if (on) { if (!buttonWin) makeButton(); else buttonWin.show(); } else if (buttonWin) buttonWin.hide();
    buildTrayMenu();
};

const buildTrayMenu = () => {
    if (!tray) return;
    const hk = settings.hotkey || DEFAULT_HOTKEY;
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: `New note (${hk.replace('CommandOrControl', 'Ctrl')})`, click: () => openBox() },
        { label: 'Floating button', type: 'checkbox', checked: settings.buttonVisible !== false, click: (m) => showButton(m.checked) },
        { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (m) => app.setLoginItemSettings({ openAtLogin: m.checked }) },
        { type: 'separator' },
        { label: 'Sign out / change account', click: () => { if (cloud) cloud.setSession(null); openBox(); } },
        { type: 'separator' },
        { label: 'Quit', click: () => app.quit() }
    ]));
};

// ----- Sending (with a queue for when there's no connection) -----
let flushing = false;
const flush = async () => {
    if (flushing || !queue.length || !cloud || !cloud.signedIn) return { ok: queue.length === 0 };
    flushing = true;
    let err = null;
    try {
        while (queue.length) {
            await cloud.addToInbox(queue[0]);
            queue.shift();
            saveQueue();
        }
    } catch (e) { err = e; } finally { flushing = false; }
    return { ok: !err, error: err && err.message, auth: err instanceof AuthError };
};

const refreshTargets = async () => {
    try {
        if (!cloud || !cloud.signedIn) return null;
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
    return p;
};

const state = () => ({
    configured: !!(settings.url && settings.key),
    signedIn: !!(cloud && cloud.signedIn),
    email: (cloud && cloud.session && cloud.session.user && cloud.session.user.email) || settings.email || '',
    url: settings.url || '', key: settings.key || '',
    program: boxProgram,
    targets: settings.targets || null,
    programFavs: programData().favs,
    last: programData().last || settings.lastAny || null,
    queued: queue.length,
    hotkey: settings.hotkey || DEFAULT_HOTKEY
});

const handle = (name, fn) => ipcMain.handle(name, async (e, arg) => { try { return await fn(arg || {}); } catch (err) { return { error: err.message || String(err) }; } });

handle('state', async () => { const s = state(); return s; });
handle('refresh-targets', async () => { await refreshTargets(); return state(); });
handle('save-config', async ({ url, key }) => {
    settings.url = checkProjectUrl(url);
    settings.key = String(key || '').trim();
    if (!settings.key) throw new Error('Enter the anon / public key too.');
    saveSettings();
    makeCloud();
    return state();
});
handle('send-code', async ({ email }) => {
    if (!settings.url || !settings.key) throw new Error('Enter the project URL and key first.');
    settings.email = String(email || '').trim().toLowerCase();
    saveSettings();
    makeCloud();
    await cloud.sendCode(settings.email);
    return { ok: true };
});
handle('verify', async ({ code }) => {
    await cloud.verify(settings.email, code);
    await refreshTargets();
    flush();
    return state();
});
handle('send', async ({ text, tab, heading }) => {
    const t = String(text || '').replace(/\s+$/, '');
    if (!t.trim()) throw new Error('Type a note first.');
    const target = settings.targets && settings.targets.tabs.find(x => x.key === tab);
    if (!target) throw new Error('Pick a tab first.');
    const item = {
        id: crypto.randomUUID(), at: Date.now(), text: t, tab, heading: heading || END,
        chart: target.chart || null, from: boxProgram.name || ''
    };
    queue.push(item);
    saveQueue();
    const pick = { tab, heading: heading || END };
    programData().last = pick;
    settings.lastAny = pick;
    saveSettings();
    const r = await flush();
    return { ok: true, sent: r.ok, queued: queue.length, error: r.error, auth: r.auth };
});
handle('fav-add', async ({ tab, heading }) => {
    const p = programData();
    if (!p.favs.some(f => f.tab === tab && f.heading === heading)) p.favs.push({ tab, heading });
    saveSettings();
    return state();
});
handle('fav-del', async ({ tab, heading }) => {
    const p = programData();
    p.favs = p.favs.filter(f => !(f.tab === tab && f.heading === heading));
    saveSettings();
    return state();
});
handle('resize', async ({ height }) => {
    if (boxWin && height) { const b = boxWin.getBounds(); boxWin.setBounds({ x: b.x, y: b.y, width: b.width, height: Math.min(Math.max(120, Math.round(height)), 700) }); }
    return {};
});
handle('keep-open', async ({ on }) => { if (boxWin) boxWin.__keepOpen = !!on; return {}; });
handle('hide', async () => { if (boxWin) boxWin.hide(); return {}; });
handle('open-box', async () => { openBox(); return {}; });
handle('button-move', async ({ dx, dy }) => {
    if (!buttonWin) return {};
    const b = buttonWin.getBounds();
    buttonWin.setPosition(b.x + Math.round(dx), b.y + Math.round(dy));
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
    makeCloud();
    tray = new Tray(icon());
    tray.setToolTip('Flowchart fast note');
    tray.on('click', () => openBox());
    buildTrayMenu();
    const hk = settings.hotkey || DEFAULT_HOTKEY;
    if (!globalShortcut.register(hk, () => toggleBox())) console.error('The hotkey', hk, 'is taken by another program.');
    if (settings.buttonVisible !== false) makeButton();
    makeBox();
    setInterval(pollActive, 800);
    setInterval(() => { flush(); }, 20000);
    setInterval(() => { if (boxWin && boxWin.isVisible()) refreshTargets(); }, 60000);
    refreshTargets();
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
            } catch (e) { console.log('selftest FAILED', e && e.message); }
            app.exit(0);
        }, 2500);
    }
});

app.on('will-quit', () => globalShortcut.unregisterAll());
