// ===== Saving to a folder (📁 Folder) =====
// With the File System Access API (Chrome and Edge on a computer), a folder on this
// computer - or a shared one: Google Drive / OneDrive / Dropbox for desktop, a
// network drive - can hold every flowchart as plain files:
//
//   flowcharts/<title>.json         one per flowchart: the chart, its notes, matrices,
//                                   boards... (pictures as "@img:<hash>" references)
//   media/<hash>.<png|jpg|...>      the pictures and drawings, each saved once
//   backups/<title>/<time>.json     earlier versions (at most one per half hour while
//                                   it's being edited, the newest 30 kept per chart)
//
// Writing happens a moment after each autosave. Changes made by others (the files
// change underneath) are picked up when the tab is opened or comes back into view,
// and every 15 seconds while it's visible; they're merged with this browser's copy
// using the same three-way merge Cloud Sync uses (what the file held when this
// browser last saw it = the common ancestor). Whenever this browser's own changes
// had to be merged with someone else's, its copy is first kept in backups/.
//
// The folder's handle is kept in IndexedDB so it doesn't have to be picked again;
// the browser asks again for permission on a new visit, which needs a click -
// hence the "Reconnect folder" bar.
//
// Each flowchart can also be taken out of Cloud Sync ("localOnly": kept in this
// browser and the folder only) or out of the folder ("noFolder"). Both are settings
// of this browser, stored on the flowchart's entry in the list. Nothing here runs
// unless a folder has been chosen, and browsers without the API just get an
// explanation in the popup.
(function () {
    if (typeof FlowchartViewer === 'undefined') return;

    const supported = () => typeof window.showDirectoryPicker === 'function' && window.isSecureContext !== false;
    const POLL_MS = 15000;
    const SAVE_DELAY = 1500;
    const BACKUP_EVERY = 30 * 60000;
    const BACKUPS_KEPT = 30;

    // ----- The offline copy of the app -----
    // Ticked in the popup, the folder also gets the app itself, in flowchart-app/,
    // with "Open Flowchart (offline).html" beside it: opened from the disk, it runs
    // without the website (or GitHub, or a connection). Each time the website is
    // opened with the folder connected and it's a newer version than the copy,
    // the copy is replaced - so it follows every update. The offline copy, once
    // pointed at the same folder, saves its flowcharts there like the website
    // does, and the website (checking the folder every 15 seconds) takes them in.
    const OFFLINE_DIR = 'flowchart-app';
    const OFFLINE_OPEN = 'Open Flowchart (offline).html';
    const OFFLINE_KEY = 'flowchart-offline-copy';
    const OFFLINE_EXTRA = [
        'cloud-config.js', 'manifest.webmanifest', 'vendor/fonts/fraunces-OFL.txt',
        'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
        'help-images/layout-controls.svg', 'help-images/node-colors.svg', 'help-images/panels.svg',
        'help-images/saving-sharing.svg', 'help-images/tree-building.svg'
    ];
    const isOfflineCopy = () => location.protocol === 'file:';
    const offlineWanted = () => { try { return localStorage.getItem(OFFLINE_KEY) === '1'; } catch (e) { return false; } };
    const LAUNCHER_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Flowchart (offline)</title>
<meta http-equiv="refresh" content="0; url=${OFFLINE_DIR}/index.html"></head>
<body style="font-family:sans-serif"><p>Opening the offline Flowchart... <a href="${OFFLINE_DIR}/index.html">Open it</a></p></body></html>
`;

    // ----- A small key/value store of its own (the folder handle and what each file held) -----
    let dbPromise = null;
    const openDb = () => dbPromise || (dbPromise = new Promise((resolve) => {
        if (!window.indexedDB) { resolve(null); return; }
        try {
            const req = indexedDB.open('flowchart-folder', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('kv');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
            req.onblocked = () => resolve(null);
        } catch (err) {
            resolve(null);
        }
    }));
    const kv = async (mode, fn) => {
        const db = await openDb();
        if (!db) return undefined;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('kv', mode);
                const req = fn(tx.objectStore('kv'));
                tx.oncomplete = () => resolve(req ? req.result : undefined);
                tx.onerror = () => resolve(undefined);
                tx.onabort = () => resolve(undefined);
            } catch (err) {
                resolve(undefined);
            }
        });
    };
    const kvGet = key => kv('readonly', s => s.get(key));
    const kvSet = (key, value) => kv('readwrite', s => s.put(value, key));
    const kvDel = key => kv('readwrite', s => s.delete(key));

    // ----- Files -----
    const safeName = (title) => {
        let s = String(title || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 80).replace(/[. ]+$/, '');
        if (!s) s = 'Untitled';
        if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = '_' + s;
        return s;
    };
    const uniqueName = (base, used) => {
        let name = `${base}.json`;
        for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n}).json`;
        return name;
    };
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const stamp = (at) => {
        const d = new Date(at);
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
    };
    const stampLabel = (name) => {
        const m = /^(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)/.exec(name);
        if (!m) return name;
        const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        return d.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    };
    const writeFile = async (dir, name, content) => {
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(content);
        await w.close();
        return fh;
    };
    const chartFileText = (title, stripped) => {
        let data;
        try { data = JSON.parse(stripped); } catch (err) { data = stripped; }
        return JSON.stringify({ app: 'flowchart', format: 1, title, savedAt: new Date().toISOString(), data }, null, 2);
    };
    // A flowchart file (ours, or a bare chart dropped in) -> { title, data }.
    const readChartFile = (parsed, name) => {
        if (!parsed || typeof parsed !== 'object') return null;
        const fallback = name.replace(/\.json$/i, '');
        if (parsed.app === 'flowchart' && parsed.data) {
            const data = typeof parsed.data === 'string' ? parsed.data : JSON.stringify(parsed.data, null, 2);
            return { title: typeof parsed.title === 'string' && parsed.title ? parsed.title : fallback, data };
        }
        if (parsed.tree) return { title: fallback, data: JSON.stringify(parsed, null, 2) };
        return null;
    };

    // Pictures are stored as real image files where the data URL is a plain base64
    // one of a known type (so they can be opened outside the app); anything else is
    // kept as the data URL text itself.
    const EXT = {
        'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
        'image/bmp': 'bmp', 'image/avif': 'avif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3',
        'audio/ogg': 'ogg', 'audio/wav': 'wav', 'application/pdf': 'pdf'
    };
    const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
    const toB64 = (bytes) => {
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s);
    };
    const fromB64 = (str) => {
        const s = atob(str);
        const b = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
        return b;
    };
    const mediaBlob = (dataUrl) => {
        const m = /^data:([a-z0-9.+\/-]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(dataUrl);
        if (m && EXT[m[1]]) {
            try { return { ext: EXT[m[1]], blob: new Blob([fromB64(m[2])], { type: m[1] }) }; } catch (err) { /* not valid base64 */ }
        }
        return { ext: 'dataurl', blob: new Blob([dataUrl], { type: 'text/plain' }) };
    };
    const fileToDataUrl = async (file, ext) => {
        if (ext === 'dataurl' || !MIME[ext]) return file.text();
        return `data:${MIME[ext]};base64,${toB64(new Uint8Array(await file.arrayBuffer()))}`;
    };

    const methods = {
        // ----- The offline copy (see the top of this file) -----
        // The app's files: those the service worker keeps (sw.js's lists, so a
        // file added there is copied too), and a few more.
        async offlineFileList() {
            const sw = await (await fetch('sw.js', { cache: 'no-cache' })).text();
            const listOf = (name) => {
                const m = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`).exec(sw);
                return m ? Array.from(m[1].matchAll(/'([^']+)'/g)).map(x => x[1]) : [];
            };
            const cache = (/const CACHE_NAME = '([^']+)'/.exec(sw) || [])[1] || '';
            const files = [...new Set([...listOf('IMMUTABLE'), ...listOf('REFRESHED'), ...OFFLINE_EXTRA])].filter(f => f && f !== './' && !/^\.\.|^\//.test(f));
            if (!files.includes('index.html')) throw new Error('the list of the app\'s files could not be read');
            return { files, version: `${window.APP_VERSION || 'dev'} ${cache}` };
        },
        async offlineCopyVersion() {
            try {
                const dir = await this._lf.handle.getDirectoryHandle(OFFLINE_DIR);
                return (await (await (await dir.getFileHandle('offline-version.txt')).getFile()).text()).trim();
            } catch (e) { return ''; }
        },
        // Writes (or brings up to date) the copy. force: even when it's the same version.
        async writeOfflineCopy(force) {
            if (isOfflineCopy() || !this.folderConnected() || (!offlineWanted() && !force)) return false;
            if (this._offlineBusy) return this._offlineBusy;
            const lf = this._lf;
            this._offlineBusy = (async () => {
                try {
                    const { files, version } = await this.offlineFileList();
                    if (!force && (await this.offlineCopyVersion()) === version) return true;
                    // Everything fetched first: a copy is never left half old, half new.
                    const got = await Promise.all(files.map(async (f) => {
                        const res = await fetch(f, { cache: 'no-cache' });
                        if (!res.ok) throw new Error(`${f}: ${res.status}`);
                        return [f, await res.blob()];
                    }));
                    const root = await lf.handle.getDirectoryHandle(OFFLINE_DIR, { create: true });
                    for (const [f, blob] of got) {
                        const parts = f.split('/');
                        let dir = root;
                        for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
                        await writeFile(dir, parts[parts.length - 1], blob);
                    }
                    await writeFile(root, 'offline-version.txt', version + '\n');
                    await writeFile(lf.handle, OFFLINE_OPEN, LAUNCHER_HTML);
                    this._offlineState = { ok: true, version, at: Date.now() };
                    return true;
                } catch (err) {
                    console.error('Offline copy failed:', err);
                    this._offlineState = { ok: false, error: err.message || String(err) };
                    return false;
                } finally {
                    this._offlineBusy = null;
                    this.renderLocalFolderPopup();
                }
            })();
            return this._offlineBusy;
        },
        offlineCopyAfterSync() {
            if (this._offlineChecked || isOfflineCopy() || !offlineWanted() || !this.folderConnected()) return;
            this._offlineChecked = true;
            this.writeOfflineCopy(false);
        },

        // ----- Start-up -----
        setupLocalFolder() {
            const open = () => this.showLocalFolderPopup();
            const btn = document.getElementById('local-folder-btn');
            if (btn) btn.addEventListener('click', open);
            const fromCloud = document.getElementById('cloud-open-folder-btn');
            if (fromCloud) fromCloud.addEventListener('click', () => {
                if (this.cloudSyncPopup) this.cloudSyncPopup.style.display = 'none';
                open();
            });
            if (!supported()) return;
            (async () => {
                const handle = await kvGet('handle');
                if (!handle) { if (isOfflineCopy()) setTimeout(() => this.showLocalFolderPopup(), 800); return; }
                const state = (await kvGet('state')) || {};
                let perm = 'prompt';
                try { perm = await handle.queryPermission({ mode: 'readwrite' }); } catch (err) { /* treat as prompt */ }
                this._lf = this.newFolderState(handle, state.files || {}, perm);
                this.watchLocalFolder();
                if (perm === 'granted') this.folderSync();
                else this.showFolderReconnect();
            })().catch(err => console.error('Folder: could not start:', err));
        },

        newFolderState(handle, files, perm) {
            return { handle, name: handle.name, perm, files: files || {}, media: null, backupAt: {}, busy: null, again: false, lastSync: 0, lastError: '', timer: null };
        },

        folderConnected() {
            return !!(this._lf && this._lf.perm === 'granted');
        },

        // Re-checks the folder when the tab comes back, and every so often while it's seen.
        watchLocalFolder() {
            if (this._lfWatching) return;
            this._lfWatching = true;
            const check = () => { if (!document.hidden && this.folderConnected()) this.folderSync(); };
            document.addEventListener('visibilitychange', check);
            window.addEventListener('focus', check);
            setInterval(check, POLL_MS);
        },

        scheduleFolderSync(delay = SAVE_DELAY) {
            if (!this.folderConnected()) return;
            clearTimeout(this._lf.timer);
            this._lf.timer = setTimeout(() => this.folderSync(), delay);
        },

        // ----- Choosing / reconnecting / forgetting the folder -----
        async chooseLocalFolder() {
            if (!supported()) { this.showLocalFolderPopup(); return; }
            let handle;
            try {
                handle = await window.showDirectoryPicker({ id: 'flowchart-folder', mode: 'readwrite' });
            } catch (err) {
                if (err && err.name !== 'AbortError') this.setFolderStatus('Could not open that folder: ' + err.message, true);
                return;
            }
            try {
                let perm = await handle.queryPermission({ mode: 'readwrite' });
                if (perm !== 'granted') perm = await handle.requestPermission({ mode: 'readwrite' });
                if (perm !== 'granted') { this.setFolderStatus('The browser was not allowed to save in that folder.', true); return; }
                let same = false;
                if (this._lf && this._lf.handle) {
                    try { same = await this._lf.handle.isSameEntry(handle); } catch (err) { same = false; }
                }
                if (!same) {
                    // What's in the new folder already, and what's in this browser.
                    let onDisk = 0;
                    try {
                        const dir = await handle.getDirectoryHandle('flowcharts');
                        for await (const [name, h] of dir.entries()) if (h.kind === 'file' && /\.json$/i.test(name)) onDisk++;
                    } catch (err) { /* no flowcharts folder yet */ }
                    const here = this.folderEligible().filter(i => !i.noFolder);
                    if (onDisk > 0 && here.length > 0) {
                        const copy = confirm(
                            `This folder already has ${onDisk} flowchart${onDisk === 1 ? '' : 's'}; ${onDisk === 1 ? 'it' : 'they'} will be loaded into this browser.\n\n` +
                            `Also save the ${here.length} flowchart${here.length === 1 ? '' : 's'} already in this browser into the folder?\n\n` +
                            `OK = yes, save them there too.  Cancel = keep them in this browser only (you can change this per flowchart later).`
                        );
                        if (!copy) {
                            here.forEach((i) => { i.noFolder = true; });
                            this.saveFlowchartList();
                        }
                    }
                }
                await kvSet('handle', handle);
                if (!same) await kvSet('state', { files: {} });
                clearTimeout(this._lf && this._lf.timer);
                this._lf = this.newFolderState(handle, same ? this._lf.files : {}, 'granted');
                this._offlineChecked = false;
                this.hideFolderReconnect();
                this.watchLocalFolder();
                this.setFolderStatus('Connected. Saving...');
                const ok = await this.folderSync();
                this.setFolderStatus(ok ? 'Connected - everything is saved in the folder.' : 'Connected, but saving failed: ' + (this._lf.lastError || 'unknown error'), !ok);
                this.renderLocalFolderPopup();
            } catch (err) {
                console.error('Folder: connecting failed:', err);
                this.setFolderStatus('Could not use that folder: ' + err.message, true);
            }
        },

        async reconnectLocalFolder() {
            const lf = this._lf;
            if (!lf) return;
            try {
                const perm = await lf.handle.requestPermission({ mode: 'readwrite' });
                lf.perm = perm;
                if (perm === 'granted') {
                    this.hideFolderReconnect();
                    await this.folderSync();
                    this.showNotification(`Saving to the folder "${lf.name}" again.`);
                } else {
                    this.showNotification('The folder was not reconnected - flowcharts are still saved in this browser.', 4000);
                }
            } catch (err) {
                console.error('Folder: reconnect failed:', err);
                this.showNotification('Could not reconnect the folder: ' + err.message + ' - choose it again from 📁 Folder.', 5000);
                this.hideFolderReconnect();
            }
            this.renderLocalFolderPopup();
        },

        async disconnectLocalFolder() {
            if (!this._lf) return;
            if (!confirm(`Stop saving to the folder "${this._lf.name}"?\n\nThe files already there are left as they are, and your flowcharts stay in this browser.`)) return;
            clearTimeout(this._lf.timer);
            this._lf = null;
            await kvDel('handle');
            await kvDel('state');
            this.hideFolderReconnect();
            this.setFolderStatus('Disconnected - the folder is no longer used.');
            this.renderLocalFolderPopup();
        },

        showFolderReconnect() {
            if (!this._lf || document.getElementById('lf-reconnect')) return;
            this.injectLocalFolderStyles();
            const bar = document.createElement('div');
            bar.id = 'lf-reconnect';
            bar.className = 'lf-bar';
            const text = document.createElement('span');
            text.textContent = `📁 Keep saving to the folder "${this._lf.name}"?`;
            const go = document.createElement('button');
            go.type = 'button';
            go.className = 'cs-btn cs-primary cs-small-btn';
            go.textContent = 'Reconnect folder';
            go.addEventListener('click', () => this.reconnectLocalFolder());
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'cs-btn cs-small-btn';
            close.textContent = '×';
            close.title = 'Not now (flowcharts are still saved in this browser)';
            close.addEventListener('click', () => bar.remove());
            bar.append(text, go, close);
            document.body.appendChild(bar);
        },

        hideFolderReconnect() {
            const bar = document.getElementById('lf-reconnect');
            if (bar) bar.remove();
        },

        // Folder access lost (folder moved, permission taken back): back to the bar.
        folderLost(err) {
            if (!this._lf) return;
            this._lf.perm = 'prompt';
            this._lf.lastError = err ? err.message : '';
            this.showFolderReconnect();
        },

        // Flowcharts that can live in the folder (shared ones sync with their share).
        folderEligible() {
            return this.flowchartList.filter(i => i && !i.share && typeof i.title === 'string');
        },

        // ----- The sync itself -----
        async folderSync() {
            const lf = this._lf;
            if (!lf || lf.perm !== 'granted' || this._bakPreview) return false;
            if (lf.busy) { lf.again = true; return lf.busy; }
            lf.busy = (async () => {
                try {
                    const ok = await this.folderSyncOnce(lf);
                    if (ok) { lf.lastSync = Date.now(); lf.lastError = ''; setTimeout(() => this.offlineCopyAfterSync(), 2000); }
                    return ok;
                } catch (err) {
                    console.error('Folder sync failed:', err);
                    lf.lastError = err.message || String(err);
                    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError' || err.name === 'NotFoundError')) this.folderLost(err);
                    return false;
                } finally {
                    lf.busy = null;
                    if (lf.again && this._lf === lf) { lf.again = false; this.scheduleFolderSync(300); }
                    this.renderLocalFolderStatus();
                }
            })();
            return lf.busy;
        },

        async folderSyncOnce(lf) {
            const root = lf.handle;
            const dirs = {
                charts: await root.getDirectoryHandle('flowcharts', { create: true }),
                media: await root.getDirectoryHandle('media', { create: true }),
                backups: await root.getDirectoryHandle('backups', { create: true })
            };
            await this.folderWriteReadme(root);

            // 1. What's in the folder now.
            const disk = new Map();
            for await (const [name, h] of dirs.charts.entries()) {
                if (h.kind !== 'file' || !/\.json$/i.test(name)) continue;
                try {
                    const f = await h.getFile();
                    disk.set(name, { h, f, mod: f.lastModified, size: f.size });
                } catch (err) { /* being written right now - next time */ }
            }

            // 2. Read the files that changed since this browser last saw them.
            const incoming = [];
            const titlesSeen = new Set();
            for (const [name, d] of disk) {
                const rec = lf.files[name];
                if (rec && rec.mod === d.mod && rec.size === d.size) { titlesSeen.add(rec.title); continue; }
                let parsed;
                try { parsed = JSON.parse(await d.f.text()); } catch (err) { continue; } // half-synced or not ours
                const r = readChartFile(parsed, name);
                if (!r || titlesSeen.has(r.title)) continue;
                titlesSeen.add(r.title);
                incoming.push({ name, title: r.title, data: r.data, mod: d.mod, size: d.size });
            }
            // Flowcharts whose file was removed by someone else (an empty listing is
            // more likely a drive hiccup than everything deleted at once).
            const gone = disk.size === 0 ? [] : Object.keys(lf.files).filter(n => !disk.has(n));

            // 3. Their pictures, from this browser's store or the folder.
            if (incoming.length) {
                if (!this._imageCache) this._imageCache = {};
                const need = new Set();
                incoming.forEach(i => this.findImageRefsInDataString(i.data).forEach((h) => { if (!this._imageCache[h]) need.add(h); }));
                if (need.size) {
                    const have = await this.imageDbGetMany(Array.from(need));
                    const still = Array.from(need).filter(h => !have[h]);
                    if (still.length) Object.assign(this._imageCache, await this.folderReadMedia(dirs.media, still));
                }
            }

            // 4. Merge them in - not in the middle of typing a node's name or a cloud sync.
            if ((incoming.length || gone.length) && (this.nodeBeingEdited || this._cloudSyncInFlight)) {
                setTimeout(() => this.scheduleFolderSync(0), 3000);
                return true;
            }
            const toBackUp = [];
            if (incoming.length || gone.length) this.folderApply(lf, incoming, gone, toBackUp);

            // 5. Write out what changed here.
            const used = new Set(Array.from(disk.keys()).map(n => n.toLowerCase()));
            const nameOf = new Map();
            disk.forEach((d, name) => { const rec = lf.files[name]; if (rec && !nameOf.has(rec.title)) nameOf.set(rec.title, name); });
            for (const b of toBackUp) {
                await this.folderWriteMedia(dirs.media, b.imageMap || {}, b.data);
                await this.folderBackup(dirs.backups, b.title, chartFileText(b.title, b.data), true);
            }
            const wanted = this.folderEligible().filter(i => !i.noFolder);
            const wantedTitles = new Set();
            for (const item of wanted) {
                if (wantedTitles.has(item.title)) continue;
                wantedTitles.add(item.title);
                const { stripped, imageMap } = this.stripImagesFromDataString(item.data || '');
                let name = nameOf.get(item.title);
                const rec = name ? lf.files[name] : null;
                if (rec && rec.data === stripped) continue;
                const d = name ? disk.get(name) : null;
                if (!name) {
                    name = uniqueName(safeName(item.title), used);
                    used.add(name.toLowerCase());
                }
                await this.folderWriteMedia(dirs.media, imageMap, stripped);
                if (d) {
                    // Changed by someone since it was read: merged on the next round instead.
                    let now;
                    try { now = await d.h.getFile(); } catch (err) { continue; }
                    if (!rec || now.lastModified !== rec.mod || now.size !== rec.size) { lf.again = true; continue; }
                    await this.folderBackup(dirs.backups, item.title, now, false);
                }
                const fh = await writeFile(dirs.charts, name, chartFileText(item.title, stripped));
                const f = await fh.getFile();
                lf.files[name] = { title: item.title, data: stripped, mod: f.lastModified, size: f.size };
            }

            // Flowcharts deleted (or renamed) in this browser: their file goes too, into backups/ first.
            const allTitles = new Set(this.flowchartList.map(i => i && i.title));
            const removals = Object.keys(lf.files).filter(n => !wantedTitles.has(lf.files[n].title) && !allTitles.has(lf.files[n].title));
            const known = Object.keys(lf.files).length;
            if (this.flowchartList.length === 0 || (removals.length > 3 && removals.length > known / 2)) {
                if (removals.length) console.warn('Folder: not removing', removals.length, 'flowchart files at once - this looks like a mistake.');
            } else {
                for (const name of removals) {
                    const rec = lf.files[name];
                    const d = disk.get(name);
                    if (d) {
                        let now;
                        try { now = await d.h.getFile(); } catch (err) { continue; }
                        if (now.lastModified !== rec.mod || now.size !== rec.size) continue; // edited by someone: it comes back
                        await this.folderBackup(dirs.backups, rec.title, now, true);
                        await dirs.charts.removeEntry(name);
                    }
                    delete lf.files[name];
                }
            }

            await kvSet('state', { files: lf.files });
            return true;
        },

        // Folds the files others changed into the flowchart list (synchronous, so
        // nothing typed meanwhile can slip between the snapshot and the merge).
        folderApply(lf, incoming, gone, toBackUp) {
            this._lfApplying = true;
            try {
                this.autosaveNow();
                if (this.currentSlotIndex !== null && this.flowchartList[this.currentSlotIndex]) this.saveCurrentFlowchart();
                const strip = s => this.stripImagesFromDataString(s || '');
                const cur = this.flowchartList[this.currentSlotIndex];
                const curTitle = cur ? cur.title : null;
                const curBefore = cur ? strip(cur.data).stripped : null;
                const wasInNotes = this._leftPanelMode === 'notes' && this._notesTabActive;
                const images = this._imageCache || {};
                const names = [];
                let added = 0;
                let changed = 0;
                let removed = 0;

                incoming.forEach((inc) => {
                    const rec = lf.files[inc.name];
                    const local = this.flowchartList.find(i => i && !i.share && i.title === inc.title);
                    const record = () => { lf.files[inc.name] = { title: inc.title, data: inc.data, mod: inc.mod, size: inc.size }; };
                    if (local && local.noFolder) { record(); return; } // kept out of the folder here
                    if (!local) {
                        // Deleted here since, and nobody changed it: it'll be removed from the folder.
                        if (rec && rec.title === inc.title && rec.data === inc.data) { Object.assign(rec, { mod: inc.mod, size: inc.size }); return; }
                        this.flowchartList.push({ title: inc.title, data: this.rehydrateImagesInDataString(inc.data, images) });
                        added++;
                        names.push(inc.title);
                        record();
                        return;
                    }
                    const mine = strip(local.data);
                    if (mine.stripped !== inc.data) {
                        const base = rec && rec.title === inc.title ? { title: inc.title, data: rec.data } : null;
                        if (!base || base.data !== mine.stripped) toBackUp.push({ title: inc.title, data: mine.stripped, imageMap: mine.imageMap });
                        const baseParsed = base ? this.parseFlowchartData(base) : null;
                        const baseTabs = baseParsed && Array.isArray(baseParsed.notesTabs) ? baseParsed.notesTabs : undefined;
                        const merged = this.mergeFlowchartItem(base, local, mine.stripped, { title: inc.title, data: inc.data }, mine.imageMap, baseTabs);
                        local.data = this.rehydrateImagesInDataString(merged.data, Object.assign({}, images, mine.imageMap));
                        changed++;
                        names.push(inc.title);
                    }
                    record();
                });

                gone.forEach((name) => {
                    const rec = lf.files[name];
                    delete lf.files[name];
                    if (!rec) return;
                    const idx = this.flowchartList.findIndex(i => i && !i.share && !i.noFolder && i.title === rec.title);
                    if (idx === -1 || this.flowchartList.length <= 1) return;
                    const mine = strip(this.flowchartList[idx].data);
                    if (mine.stripped !== rec.data) return; // changed here since: written back
                    toBackUp.push({ title: rec.title, data: mine.stripped, imageMap: mine.imageMap });
                    this.flowchartList.splice(idx, 1);
                    removed++;
                });

                if (!added && !changed && !removed) return;
                this.saveFlowchartList();
                const keep = curTitle === null ? -1 : this.flowchartList.findIndex(i => i && i.title === curTitle);
                if (keep !== -1) this.currentSlotIndex = keep;
                else if (this.currentSlotIndex === null || this.currentSlotIndex >= this.flowchartList.length) this.currentSlotIndex = 0;
                const after = keep !== -1 ? strip(this.flowchartList[keep].data).stripped : null;
                if (keep !== -1 && after === curBefore) {
                    this.saveActiveFlowchartIndex();
                } else if (this.flowchartList.length) {
                    this._applyingRemote = true;
                    try { this.loadFlowchartFromList(this.currentSlotIndex); } finally { this._applyingRemote = false; }
                    if (wasInNotes && typeof this.openNotesPanel === 'function') this.openNotesPanel();
                }
                this.scheduleCloudPush();
                const parts = [];
                if (added) parts.push(`${added} new`);
                if (changed) parts.push(`${changed} updated`);
                if (removed) parts.push(`${removed} removed`);
                const list = names.slice(0, 3).map(t => `"${t}"`).join(', ') + (names.length > 3 ? ', ...' : '');
                this.showNotification(`📁 Loaded from the folder: ${parts.join(', ')}${list ? ' - ' + list : ''}.`, 4000);
            } finally {
                this._lfApplying = false;
            }
        },

        async folderWriteReadme(root) {
            const lf = this._lf;
            if (!lf || lf.readmeDone) return;
            lf.readmeDone = true;
            try {
                await root.getFileHandle('README.txt');
            } catch (err) {
                await writeFile(root, 'README.txt',
                    'This folder is used by the Flowchart app (📁 Folder).\r\n\r\n' +
                    'flowcharts/  one file per flowchart, with its notes and everything in it\r\n' +
                    'media/       its pictures and drawings (named by content, each kept once)\r\n' +
                    'backups/     earlier versions of each flowchart, newest 30 kept\r\n\r\n' +
                    'Anyone who opens the app and points it at this folder gets these flowcharts,\r\n' +
                    'and changes made by each person are merged.\r\n');
            }
        },

        async folderMediaIndex(mediaDir, refresh) {
            const lf = this._lf;
            if (lf.media && !refresh) return lf.media;
            const map = new Map();
            for await (const [name, h] of mediaDir.entries()) {
                if (h.kind !== 'file') continue;
                const dot = name.lastIndexOf('.');
                if (dot > 0) map.set(name.slice(0, dot), name);
            }
            lf.media = map;
            return map;
        },

        async folderWriteMedia(mediaDir, imageMap, stripped) {
            const lf = this._lf;
            const index = await this.folderMediaIndex(mediaDir);
            const all = Object.assign({}, imageMap);
            // Pictures not in memory right now (never opened since a cloud pull) may
            // still be in this browser's picture store.
            const missing = Array.from(this.findImageRefsInDataString(stripped || '')).filter(h => !all[h] && !index.has(h));
            if (missing.length) Object.assign(all, await this.imageDbGetMany(missing));
            for (const hash of Object.keys(all)) {
                if (index.has(hash) || typeof all[hash] !== 'string') continue;
                const { ext, blob } = mediaBlob(all[hash]);
                await writeFile(mediaDir, `${hash}.${ext}`, blob);
                index.set(hash, `${hash}.${ext}`);
            }
            return lf;
        },

        async folderReadMedia(mediaDir, hashes) {
            const out = {};
            let index = await this.folderMediaIndex(mediaDir);
            if (hashes.some(h => !index.has(h))) index = await this.folderMediaIndex(mediaDir, true);
            for (const hash of hashes) {
                const name = index.get(hash);
                if (!name) continue;
                try {
                    const f = await (await mediaDir.getFileHandle(name)).getFile();
                    out[hash] = await fileToDataUrl(f, name.slice(name.lastIndexOf('.') + 1).toLowerCase());
                } catch (err) { /* still syncing to this computer - next time */ }
            }
            return out;
        },

        // Keeps a copy in backups/<title>/: always when forced (before a merge or a
        // removal), otherwise at most once per BACKUP_EVERY per flowchart.
        async folderBackup(backupsDir, title, fileOrText, force) {
            const lf = this._lf;
            const now = Date.now();
            const dir = await backupsDir.getDirectoryHandle(safeName(title), { create: true });
            const names = [];
            for await (const [n, h] of dir.entries()) if (h.kind === 'file' && /\.json$/i.test(n)) names.push(n);
            names.sort();
            if (!force) {
                if (lf.backupAt[title] === undefined) {
                    const last = names.length ? names[names.length - 1] : '';
                    const m = /^(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)/.exec(last);
                    lf.backupAt[title] = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
                }
                if (now - lf.backupAt[title] < BACKUP_EVERY) return;
            }
            const text = typeof fileOrText === 'string' ? fileOrText : await fileOrText.text();
            const name = `${stamp(now)}.json`;
            await writeFile(dir, name, text);
            lf.backupAt[title] = now;
            names.push(name);
            while (names.length > BACKUPS_KEPT) {
                try { await dir.removeEntry(names.shift()); } catch (err) { /* ignore */ }
            }
        },

        async listFolderBackups() {
            const lf = this._lf;
            const backups = await lf.handle.getDirectoryHandle('backups', { create: true });
            const out = [];
            for await (const [dirName, dh] of backups.entries()) {
                if (dh.kind !== 'directory') continue;
                const files = [];
                for await (const [n, h] of dh.entries()) if (h.kind === 'file' && /\.json$/i.test(n)) files.push({ name: n, h });
                files.sort((a, b) => (a.name < b.name ? 1 : -1));
                if (files.length) out.push({ dirName, files });
            }
            out.sort((a, b) => a.dirName.localeCompare(b.dirName));
            return out;
        },

        async openFolderBackup(dirName, file) {
            try {
                const parsed = JSON.parse(await (await file.h.getFile()).text());
                const r = readChartFile(parsed, dirName + '.json');
                if (!r) throw new Error('not a flowchart file');
                const media = await this._lf.handle.getDirectoryHandle('media', { create: true });
                const refs = Array.from(this.findImageRefsInDataString(r.data));
                const found = refs.length ? await this.imageDbGetMany(refs) : {};
                const still = refs.filter(h => !found[h]);
                if (still.length) Object.assign(found, await this.folderReadMedia(media, still));
                let n = 1;
                const label = stampLabel(file.name);
                const make = () => `${r.title} (backup ${label}${n > 1 ? ' ' + n : ''})`;
                while (this.flowchartList.some(i => i.title === make())) n++;
                this.autosaveNow();
                this.flowchartList.push({ title: make(), data: this.rehydrateImagesInDataString(r.data, Object.assign({}, this._imageCache || {}, found)) });
                this.saveFlowchartList();
                this.loadFlowchartFromList(this.flowchartList.length - 1);
                this.autosave();
                this.showNotification(`Opened "${make()}" - your current version is unchanged.`, 4000);
            } catch (err) {
                console.error('Folder: opening a backup failed:', err);
                this.showNotification('Could not open that backup: ' + err.message, 4000);
            }
        },

        // ----- Popup -----
        injectLocalFolderStyles() {
            if (document.getElementById('lf-styles')) return;
            const st = document.createElement('style');
            st.id = 'lf-styles';
            st.textContent = `
#local-folder-popup { position: fixed; top: 60px; z-index: 3500; }
.lf-bar { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 3600; display: flex; gap: 8px; align-items: center;
  padding: 8px 12px; background: var(--popup-bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px;
  box-shadow: 0 6px 20px rgba(0,0,0,0.35); font-size: 13px; max-width: 94vw; flex-wrap: wrap; }
.lf-table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 6px; }
.lf-table th, .lf-table td { padding: 5px 4px; border-top: 1px solid rgba(128,128,128,0.25); text-align: center; }
.lf-table th:first-child, .lf-table td:first-child { text-align: left; overflow-wrap: anywhere; }
.lf-table input[disabled] { opacity: 0.4; }
.lf-folder-name { font-weight: bold; overflow-wrap: anywhere; }
.lf-offline { margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(128,128,128,0.25); display: flex; flex-direction: column; gap: 4px; align-items: flex-start; }
`;
            document.head.appendChild(st);
        },

        showLocalFolderPopup() {
            this.injectLocalFolderStyles();
            let pop = document.getElementById('local-folder-popup');
            if (!pop) {
                pop = document.createElement('div');
                pop.id = 'local-folder-popup';
                pop.className = 'cs-popup';
                document.body.appendChild(pop);
            }
            this.autosaveNow();
            pop.style.display = 'block';
            this.renderLocalFolderPopup();
        },

        setFolderStatus(text, isError) {
            this._lfStatus = { text: text || '', isError: !!isError };
            const el = document.getElementById('lf-status');
            if (el) {
                el.textContent = this._lfStatus.text;
                el.style.color = isError ? '#ff8a80' : '#4cd9a8';
            }
        },

        renderLocalFolderStatus() {
            const el = document.getElementById('lf-state');
            if (!el) return;
            const lf = this._lf;
            if (!lf) { el.textContent = 'No folder chosen - flowcharts are saved in this browser only.'; return; }
            if (lf.perm !== 'granted') { el.textContent = 'Needs your permission again - press Reconnect.'; return; }
            const n = Object.keys(lf.files).length;
            const when = lf.lastSync ? new Date(lf.lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
            el.textContent = lf.lastError ? `Last save failed: ${lf.lastError}` : `${n} flowchart file${n === 1 ? '' : 's'}${when ? ` - checked ${when}` : ''}.`;
        },

        offlineCopySection(el, button) {
            const box = el('div', 'cs-text lf-offline');
            if (isOfflineCopy()) {
                box.append(el('div', 'lf-folder-name', '💻 This is the offline copy'));
                box.append(el('p', 'cs-small cs-muted', `Version ${window.APP_VERSION || '?'}. It runs from the disk - no website or connection needed. ` +
                    (this._lf ? 'Your changes are saved in this folder, and the website takes them in when it\'s open with the same folder. ' : 'Choose the folder this copy is in (the one with flowcharts/ in it) to open your flowcharts and save changes there - the website, connected to the same folder, takes them in. ') +
                    'It\'s updated whenever the website is opened with that folder connected.'));
                return box;
            }
            const lab = el('label', 'cs-small');
            const cb = el('input');
            cb.type = 'checkbox';
            cb.checked = offlineWanted();
            cb.disabled = !this.folderConnected();
            cb.addEventListener('change', async () => {
                try { localStorage.setItem(OFFLINE_KEY, cb.checked ? '1' : '0'); } catch (e) { /* storage blocked */ }
                if (cb.checked) { this._offlineState = { busy: true }; this.renderLocalFolderPopup(); await this.writeOfflineCopy(false); }
                else this.renderLocalFolderPopup();
            });
            lab.append(cb, document.createTextNode(' 💻 Keep an offline copy of the app in this folder'));
            box.append(lab);
            const st = this._offlineState;
            let text = 'Open "' + OFFLINE_OPEN + '" in the folder to use the app without the website (or a connection). It\'s updated each time the website opens with a newer version, and changes made in it come back here through the folder.';
            if (st && st.busy) text = 'Writing the offline copy...';
            else if (st && st.ok) text = `Offline copy up to date (${st.version.split(' ')[0]}). Open "${OFFLINE_OPEN}" in the folder; there, choose this same folder once to open your flowcharts.`;
            else if (st && st.error) text = 'The offline copy could not be written: ' + st.error;
            if (offlineWanted() || st) box.append(el('div', 'cs-small cs-muted', text));
            if (offlineWanted() && this.folderConnected()) box.append(button('Write it again now', 'cs-small-btn', async () => { this._offlineState = { busy: true }; this.renderLocalFolderPopup(); await this.writeOfflineCopy(true); }));
            return box;
        },

        renderLocalFolderPopup() {
            const pop = document.getElementById('local-folder-popup');
            if (!pop || pop.style.display === 'none') return;
            const lf = this._lf;
            const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
            const button = (text, cls, fn, title) => { const b = el('button', 'cs-btn ' + (cls || ''), text); b.type = 'button'; if (title) b.title = title; b.addEventListener('click', fn); return b; };
            pop.textContent = '';
            pop.append(el('div', 'cs-title', '📁 Folder'));

            if (!supported()) {
                const note = el('p', 'cs-note');
                note.textContent = 'This browser can\'t save to a folder. That needs Chrome or Edge on a computer - Firefox, Safari and phone browsers don\'t allow websites to use a folder. ' +
                    'Your flowcharts are still saved in this browser, and Cloud Sync works everywhere.';
                pop.append(note);
            } else {
                pop.append(el('p', 'cs-text', 'Save every flowchart - its notes, pictures and everything in it - as files in a folder on this computer. ' +
                    'Pick a shared folder (Google Drive, OneDrive or Dropbox for desktop, a network drive) and anyone who points the app at it gets the same flowcharts - no account needed. ' +
                    'Changes are saved as you work; other people\'s changes are loaded when you come back to this tab, and every 15 seconds while it\'s open.'));
                const where = el('div', 'cs-text');
                if (lf) {
                    where.append(document.createTextNode('Folder: '), el('span', 'lf-folder-name', lf.name));
                } else {
                    where.textContent = '';
                }
                const state = el('div', 'cs-muted cs-small');
                state.id = 'lf-state';
                where.append(state);
                pop.append(where);
                const row = el('div', 'cs-row');
                row.append(button(lf ? 'Change folder...' : 'Choose folder...', lf ? '' : 'cs-primary', () => this.chooseLocalFolder()));
                if (lf && lf.perm !== 'granted') row.append(button('Reconnect', 'cs-primary', () => this.reconnectLocalFolder()));
                if (lf && lf.perm === 'granted') row.append(button('Save & check now', '', async () => {
                    this.autosaveNow();
                    this.setFolderStatus('Saving...');
                    const ok = await this.folderSync();
                    this.setFolderStatus(ok ? 'Up to date.' : 'Failed: ' + (this._lf && this._lf.lastError), !ok);
                }));
                if (lf) row.append(button('Disconnect', 'cs-danger', () => this.disconnectLocalFolder(), 'Stop using the folder (its files are left as they are)'));
                pop.append(row);
                pop.append(this.offlineCopySection(el, button));
                const status = el('div', 'cs-status');
                status.id = 'lf-status';
                pop.append(status);
                if (this._lfStatus) this.setFolderStatus(this._lfStatus.text, this._lfStatus.isError);
                this.renderLocalFolderStatus();

                if (lf && lf.perm === 'granted') {
                    const det = el('details', 'cs-details');
                    det.append(el('summary', '', 'Folder backups'));
                    const body = el('div', 'cs-text');
                    body.append(el('p', '', 'Earlier versions of each flowchart are kept in the folder\'s backups/ (one per half hour of editing, and before anything is merged or removed; the newest 30 per flowchart).'));
                    const list = el('div', 'cs-backup-list');
                    body.append(button('Show backups', 'cs-small-btn', () => this.renderFolderBackups(list)), list);
                    det.append(body);
                    pop.append(det);
                }
            }

            // Per flowchart: cloud and/or folder.
            const cloudOn = !!(this.cloudApiKey && this.cloudProjectUrl && this.cloudSyncId);
            const folderOn = !!lf;
            const det = el('details', 'cs-details');
            det.open = true;
            det.append(el('summary', '', 'Where each flowchart is saved'));
            det.append(el('p', 'cs-text cs-small cs-muted', 'Every flowchart is always saved in this browser. ' +
                (cloudOn ? 'Untick ☁ to stop syncing one to the cloud (it\'s removed from the cloud and your other devices, and kept here). ' : 'Cloud Sync isn\'t set up on this device. ') +
                (folderOn ? 'Untick 📁 to keep one out of the folder (its file there is left alone).' : '')));
            const table = el('table', 'lf-table');
            const head = el('tr');
            head.append(el('th', '', 'Flowchart'), el('th', '', '☁ Cloud'), el('th', '', '📁 Folder'));
            table.append(head);
            this.flowchartList.forEach((item) => {
                if (!item || typeof item.title !== 'string') return;
                const tr = el('tr');
                tr.append(el('td', '', item.title + (item.share ? ' (shared)' : '')));
                const cloud = el('input');
                cloud.type = 'checkbox';
                cloud.checked = !item.localOnly;
                cloud.disabled = !cloudOn || !!item.share;
                cloud.title = item.share ? 'Shared flowcharts sync with their share' : (cloudOn ? 'Sync this flowchart with Cloud Sync' : 'Cloud Sync isn\'t set up');
                cloud.addEventListener('change', () => this.setFlowchartCloud(item, cloud.checked, cloud));
                const folder = el('input');
                folder.type = 'checkbox';
                folder.checked = !item.noFolder;
                folder.disabled = !folderOn || !!item.share;
                folder.title = item.share ? 'Shared flowcharts sync with their share' : (folderOn ? 'Save this flowchart in the folder' : 'No folder chosen');
                folder.addEventListener('change', () => this.setFlowchartFolder(item, folder.checked));
                const td1 = el('td'); td1.append(cloud);
                const td2 = el('td'); td2.append(folder);
                tr.append(td1, td2);
                table.append(tr);
            });
            det.append(table);
            pop.append(det);

            const close = el('div', 'cs-row');
            close.style.justifyContent = 'flex-end';
            close.style.marginTop = '12px';
            close.append(button('Close', '', () => { pop.style.display = 'none'; }));
            pop.append(close);
        },

        setFlowchartCloud(item, on, box) {
            if (!on) {
                if (!confirm(`Stop syncing "${item.title}" to the cloud?\n\nIt is removed from the cloud - and from your other devices on their next sync - and kept in this browser${this._lf ? ' and the folder' : ''}. Tick it again to put it back.`)) {
                    if (box) box.checked = true;
                    return;
                }
                item.localOnly = true;
            } else {
                delete item.localOnly;
            }
            this.saveFlowchartList();
            this.scheduleCloudPush();
        },

        setFlowchartFolder(item, on) {
            if (on) {
                delete item.noFolder;
                // Merged afresh with whatever the folder holds for it now (no common
                // ancestor: the folder's version wins where the two disagree).
                if (this._lf) Object.keys(this._lf.files).forEach((n) => { if (this._lf.files[n].title === item.title) delete this._lf.files[n]; });
            } else {
                item.noFolder = true;
            }
            this.saveFlowchartList();
            this.scheduleFolderSync(200);
        },

        async renderFolderBackups(box) {
            box.textContent = 'Loading...';
            let groups;
            try {
                groups = await this.listFolderBackups();
            } catch (err) {
                box.textContent = 'Could not read the backups: ' + err.message;
                return;
            }
            box.textContent = '';
            if (!groups.length) { box.textContent = 'No backups yet.'; return; }
            groups.forEach((g) => {
                const row = document.createElement('div');
                row.className = 'cs-backup-row';
                const title = document.createElement('b');
                title.textContent = g.dirName;
                row.append(title);
                const pick = document.createElement('div');
                pick.className = 'cs-row';
                const sel = document.createElement('select');
                sel.className = 'cs-input';
                g.files.forEach((f, i) => {
                    const o = document.createElement('option');
                    o.value = String(i);
                    o.textContent = stampLabel(f.name);
                    sel.append(o);
                });
                const open = document.createElement('button');
                open.type = 'button';
                open.className = 'cs-btn cs-small-btn';
                open.textContent = 'Open as copy';
                open.title = 'Adds this version next to your flowcharts. Nothing you have is changed.';
                open.addEventListener('click', () => this.openFolderBackup(g.dirName, g.files[Number(sel.value)]));
                pick.append(sel, open);
                row.append(pick);
                box.append(row);
            });
        }
    };

    Object.assign(FlowchartViewer.prototype, methods);

    // Every save of the flowchart list is followed, a moment later, by writing
    // what changed to the folder.
    const proto = FlowchartViewer.prototype;
    const origSaveList = proto.saveFlowchartList;
    if (origSaveList) {
        proto.saveFlowchartList = function (...args) {
            const result = origSaveList.apply(this, args);
            if (this._lf && !this._lfApplying && !this._bakPreview) this.scheduleFolderSync();
            return result;
        };
    }
})();
