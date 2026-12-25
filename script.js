// Node pictures that failed to load this session, by URL. A node with one is
// drawn as if it had no picture (no broken-image icon, no empty space).
(function () {
    const broken = new Set();
    let timer = null;
    window.nodePhotoOk = url => Boolean(url) && !broken.has(url);
    window.nodePhotoBroken = (url, redraw) => {
        if (!url || broken.has(url)) return;
        broken.add(url);
        clearTimeout(timer);
        timer = setTimeout(redraw, 50);
    };
})();

// ===== Big saved data lives in IndexedDB, not localStorage =====
// A browser gives localStorage only about 5 MB in total (less on some phones), and
// the flowchart list, the notes and the copies kept for merging between devices
// together outgrew it: "failed to execute setItem on storage" / "storage limit
// reached" - and sync stopped. IndexedDB has far more room. This swaps in, for just
// the keys below, a store that behaves exactly like localStorage to the rest of the
// app (getItem / setItem / removeItem, read straight from memory) but saves to
// IndexedDB. What a device already holds in localStorage is moved across (and taken
// out of localStorage, freeing the space) the first time it starts. If IndexedDB
// isn't available, nothing changes. Every other key is untouched, except that a
// full localStorage no longer throws errors in the middle of a sync.
const BigStore = (() => {
    const KEYS = new Set([
        'flowchart-list', 'cloud-sync-base-list', 'flowchart-notes-bases', 'flowchart-share-sync',
        'cloud-sync-known-remote-at', 'flowchart-global-notes-known-remote-at',
        'flowchart-global-notes-media', 'flowchart-global-notes-media-base', 'flowchart-global-notes-base',
        'flowchart-global-notes-tabs', 'flowchart-branch-clipboard'
    ]);
    const mem = new Map();
    const pending = new Map();
    let db = null;
    let ready = false;
    let timer = null;
    const ls = window.localStorage;
    const rawGet = Storage.prototype.getItem;
    const rawSet = Storage.prototype.setItem;
    const rawRemove = Storage.prototype.removeItem;
    const isQuota = (err) => !!err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22 || err.code === 1014);

    const openDb = () => new Promise((resolve) => {
        if (!window.indexedDB) { resolve(null); return; }
        try {
            const req = indexedDB.open('flowchart-kv', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('kv');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
            req.onblocked = () => resolve(null);
        } catch (err) {
            resolve(null);
        }
    });

    const readAll = () => new Promise((resolve) => {
        const out = {};
        try {
            const tx = db.transaction('kv', 'readonly');
            const req = tx.objectStore('kv').openCursor();
            req.onsuccess = () => {
                const c = req.result;
                if (c) { out[c.key] = c.value; c.continue(); }
            };
            tx.oncomplete = () => resolve(out);
            tx.onerror = () => resolve(out);
            tx.onabort = () => resolve(out);
        } catch (err) {
            resolve(out);
        }
    });

    const flush = () => {
        timer = null;
        if (!db || pending.size === 0) return;
        const batch = new Map(pending);
        pending.clear();
        const fallback = () => batch.forEach((v, k) => {
            // IndexedDB refused: keep it in localStorage as before rather than lose it.
            try { if (v === null) rawRemove.call(ls, k); else rawSet.call(ls, k, v); } catch (err) { storageFull(k); }
        });
        try {
            const tx = db.transaction('kv', 'readwrite');
            const st = tx.objectStore('kv');
            batch.forEach((v, k) => { if (v === null) st.delete(k); else st.put(v, k); });
            tx.onerror = fallback;
            tx.onabort = fallback;
        } catch (err) {
            fallback();
        }
    };
    const persist = (k, v) => {
        pending.set(k, v);
        if (!timer) timer = setTimeout(flush, 120);
    };
    const storageFull = (k) => {
        console.error('Browser storage is full (could not save ' + k + ').');
        try { window.dispatchEvent(new CustomEvent('flowchart-storage-full', { detail: k })); } catch (e) { /* ignore */ }
    };

    Storage.prototype.getItem = function (k) {
        if (this === ls && ready && KEYS.has(k)) return mem.has(k) ? mem.get(k) : null;
        return rawGet.call(this, k);
    };
    Storage.prototype.setItem = function (k, v) {
        if (this === ls && ready && KEYS.has(k)) {
            const str = String(v);
            mem.set(k, str);
            persist(k, str);
            return;
        }
        try {
            return rawSet.call(this, k, v);
        } catch (err) {
            if (this === ls && isQuota(err)) { storageFull(k); return; }
            throw err;
        }
    };
    Storage.prototype.removeItem = function (k) {
        if (this === ls && ready && KEYS.has(k)) {
            mem.delete(k);
            persist(k, null);
        }
        return rawRemove.call(this, k);
    };

    const init = async () => {
        try {
            db = await openDb();
            if (!db) return;
            const all = await readAll();
            Object.keys(all).forEach(k => { if (typeof all[k] === 'string') mem.set(k, all[k]); });
            // Whatever localStorage still holds for these keys is the newest write
            // (an older cached copy of the app may have written it) - it wins, and
            // moves across.
            KEYS.forEach((k) => {
                let v = null;
                try { v = rawGet.call(ls, k); } catch (err) { /* unreadable */ }
                if (v !== null) {
                    mem.set(k, v);
                    persist(k, v);
                    try { rawRemove.call(ls, k); } catch (err) { /* ignore */ }
                }
            });
            ready = true;
            flush();
            document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
            window.addEventListener('pagehide', flush);
        } catch (err) {
            console.error('Could not set up the saved-data store:', err);
        }
    };
    return { init };
})();

// Three-way merge for Notes, so devices that edited the same note (at the same
// time, or one long after the other) combine their changes instead of one
// whole version overwriting the other. Given the last version both sides
// agreed on (base) plus each side's current text, anything only one side
// changed is kept, and edits to different places merge cleanly. Works on the
// note's saved HTML by splitting it into one chunk per paragraph/list
// item/title (merged like lines of text) and, where both sides touched the same
// chunk, word by word. Only when both changed the very same words does it keep
// both versions (never silently dropping either). Returns null if the result
// can't be proven well-formed, so the caller can keep both copies instead.
const NotesMerge = (() => {
    const BREAK_BEFORE = /(<(?:ul|ol|li|p|h[1-6]|figure|div|table|blockquote)\b|<\/(?:ul|ol)>)/g;
    const BREAK_AFTER = /(<\/(?:p|li|h[1-6]|figure|div|table|blockquote)>)/g;
    const VOID_TAGS = new Set(['br', 'img', 'hr', 'input', 'meta', 'link']);
    const MAX_CELLS = 9e6;

    const splitBlocks = (html) => html.replace(BREAK_BEFORE, '\u0001$1').replace(BREAK_AFTER, '$1\u0001')
        .split('\u0001').filter(s => s !== '');
    const splitWords = (text) => text.split(/(<[^>]*>|\s+)/).filter(s => s !== '');
    const stripItemIds = (html) => html.replace(/\sdata-list-item-id="[^"]*"/g, '');
    const sameArr = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

    // matchA[i] = index in b that a[i] is paired with in a longest common
    // subsequence, or -1.
    function lcsMatch(a, b) {
        const n = a.length, m = b.length;
        const match = new Array(n).fill(-1);
        let s = 0;
        while (s < n && s < m && a[s] === b[s]) { match[s] = s; s++; }
        let ea = n, eb = m;
        while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; match[ea] = eb; }
        const N = ea - s, M = eb - s;
        if (N === 0 || M === 0) return match;
        if (N * M > MAX_CELLS) throw new Error('too large to merge');
        const w = M + 1;
        const t = new Uint16Array((N + 1) * w);
        for (let i = N - 1; i >= 0; i--) {
            for (let j = M - 1; j >= 0; j--) {
                t[i * w + j] = a[s + i] === b[s + j]
                    ? t[(i + 1) * w + j + 1] + 1
                    : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
            }
        }
        let i = 0, j = 0;
        while (i < N && j < M) {
            if (a[s + i] === b[s + j]) { match[s + i] = s + j; i++; j++; }
            else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++;
            else j++;
        }
        return match;
    }

    function diff3(base, local, remote, resolve) {
        const mL = lcsMatch(base, local);
        const mR = lcsMatch(base, remote);
        const out = [];
        let bi = 0, li = 0, ri = 0;
        const hunk = (b, l, r) => {
            const B = base.slice(bi, b), L = local.slice(li, l), R = remote.slice(ri, r);
            if (sameArr(L, B)) out.push(...R);
            else if (sameArr(R, B) || sameArr(L, R)) out.push(...L);
            else out.push(...resolve(B, L, R));
        };
        for (let b = 0; b < base.length; b++) {
            if (mL[b] < 0 || mR[b] < 0 || mL[b] < li || mR[b] < ri) continue;
            hunk(b, mL[b], mR[b]);
            out.push(base[b]);
            bi = b + 1; li = mL[b] + 1; ri = mR[b] + 1;
        }
        hunk(base.length, local.length, remote.length);
        return out;
    }

    const CONFLICT = new Error('conflict');
    function mergeWords(base, local, remote) {
        try {
            return diff3(splitWords(base), splitWords(local), splitWords(remote), () => { throw CONFLICT; }).join('');
        } catch (err) {
            if (err === CONFLICT) return null;
            throw err;
        }
    }

    // Both sides changed the same stretch: an edit beats a deletion; two
    // different edits try a word-level merge, and failing that keep both.
    function resolveBlocks(B, L, R) {
        if (L.length === 0) return R;
        if (R.length === 0) return L;
        const words = mergeWords(B.join(''), L.join(''), R.join(''));
        if (words !== null) return [words];
        return [...R, stripItemIds(L.join(''))];
    }

    function isBalanced(html) {
        const stack = [];
        const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g;
        let m;
        while ((m = re.exec(html))) {
            const tag = m[2].toLowerCase();
            if (VOID_TAGS.has(tag) || m[3]) continue;
            if (!m[1]) stack.push(tag);
            else if (stack.pop() !== tag) return false;
        }
        return stack.length === 0;
    }

    // base may be null/undefined (never synced before): then the parts both
    // sides still share stand in for it, which merges as a union - nothing
    // from either side is dropped.
    function mergeHtml(base, local, remote) {
        if (local === remote) return local;
        if (typeof base === 'string') {
            if (local === base) return remote;
            if (remote === base) return local;
        }
        try {
            const L = splitBlocks(local), R = splitBlocks(remote);
            let B;
            if (typeof base === 'string') B = splitBlocks(base);
            else {
                const m = lcsMatch(L, R);
                B = L.filter((_, i) => m[i] >= 0);
            }
            const merged = diff3(B, L, R, resolveBlocks).join('');
            return isBalanced(merged) ? merged : null;
        } catch (err) {
            return null;
        }
    }

    // A note's edit history: [{id, t: first edit, e: last edit, s: snippet, c: comment,
    // m: when the comment was last changed, k: 'm' for a hand-made time stamp}].
    // Entries are matched by id; the same entry edited on both sides keeps the widest
    // time span and the more recently changed comment. An entry one side deleted is
    // only dropped if the other side didn't touch it since the base.
    function mergeLogs(base, local, remote) {
        // A side with no history field at all (a device on an older version of the app,
        // which doesn't carry it) knows nothing - that isn't the same as having deleted
        // every entry, so the other side's history stands.
        if (!Array.isArray(local) && !Array.isArray(remote)) return undefined;
        if (!Array.isArray(local)) return remote;
        if (!Array.isArray(remote)) return local;
        const index = (arr) => new Map((arr || []).map(x => [x.id, x]));
        const bm = index(base), lm = index(local), rm = index(remote);
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const ids = new Set([...(remote || []).map(x => x.id), ...(local || []).map(x => x.id)]);
        const out = [];
        ids.forEach((id) => {
            const l = lm.get(id), r = rm.get(id), b = bm.get(id);
            if (l && r) {
                const win = (l.m || 0) > (r.m || 0) ? l : r;
                const other = win === l ? r : l;
                const merged = Object.assign({}, win, { t: Math.min(l.t, r.t), e: Math.max(l.e || l.t, r.e || r.t) });
                if (!merged.s && other.s) merged.s = other.s;
                out.push(merged);
                return;
            }
            const only = l || r;
            if (b && same(b, only)) return; // deleted on the other side, untouched here
            out.push(only);
        });
        out.sort((a, b) => a.t - b.t);
        return out;
    }

    // Tabs are {id, name, content, log?}. Returns the merged list plus any tabs that
    // had to be split off as conflict copies (already included in tabs).
    function mergeTabs(baseTabs, localTabs, remoteTabs, makeId) {
        const index = (arr) => new Map((arr || []).map(t => [t.id, t]));
        const bm = index(baseTabs), lm = index(localTabs), rm = index(remoteTabs);
        const out = [];
        const conflicts = [];
        (remoteTabs || []).forEach((r) => {
            const l = lm.get(r.id), b = bm.get(r.id);
            if (!l) {
                // Deleted on this device: honour it unless the other side edited it since.
                if (b && b.content === r.content) return;
                out.push(r);
                return;
            }
            const name = (b && l.name !== b.name) ? l.name : r.name;
            const content = mergeHtml(b ? b.content : null, l.content, r.content);
            const log = mergeLogs(b ? b.log : null, l.log, r.log);
            const withLog = (tab) => { if (log) tab.log = log; return tab; };
            if (content === null) {
                out.push(withLog({ id: r.id, name, content: r.content }));
                conflicts.push({ id: makeId(), name: `${l.name} (conflict copy)`, content: l.content });
            } else {
                out.push(withLog({ id: r.id, name, content }));
            }
        });
        (localTabs || []).forEach((l) => {
            if (rm.has(l.id)) return;
            const b = bm.get(l.id);
            // Deleted elsewhere: honour it unless this device edited it since.
            if (b && b.content === l.content) return;
            out.push(l);
        });
        conflicts.forEach(c => out.push(c));
        return { tabs: out, conflicts };
    }

    return { mergeHtml, mergeTabs, mergeLogs, splitBlocks };
})();

// Line icons for the Notes toolbar (24x24, drawn in currentColor - see
// .notes-icon-btn in style.css).
// ===== Three-way merge for everything that isn't notes text =====
// Same idea as NotesMerge, for the flowchart itself: given what the cloud held at the
// last sync (base), what this device has now (local) and what the cloud holds now
// (remote), keep every change either side made instead of one copy replacing the other.
//  - Nodes are matched by a stable id (`_id`, added to every node when it is saved),
//    so adding, removing, renaming, recolouring, moving and re-ordering nodes on two
//    devices combine. A node one side deleted is only dropped if the other side didn't
//    touch it; if both changed the same thing, this device's change wins.
//  - Matrices, connections and the other fields are merged field by field; lists of
//    items with ids (matrix tabs, columns, rows, criteria, ideas) are merged by id.
// Everything is plain JSON in, plain JSON out.
// ----- Node look (renderFlowchart / refreshRadialButtons) -----
const NODE_FONT_FAMILY = '"Segoe UI", system-ui, -apple-system, Roboto, Arial, sans-serif';
// The default green is drawn a little softer than the stored colour.
const nodeDisplayColor = (c, data) => {
    const col = c || '#00a67e';
    const themed = typeof window.flowThemeNodeColor === 'function' ? window.flowThemeNodeColor(col, data) : null; // themes.js
    if (themed) return themed;
    return col.toLowerCase() === '#00a67e' ? '#2f8f6e' : col;
};
const mixWithWhite = (hex, amt) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#999999';
    const n = parseInt(m[1], 16);
    const mix = v => Math.round(v + (255 - v) * amt);
    return '#' + [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => mix(v).toString(16).padStart(2, '0')).join('');
};
// The node edit menu's buttons: 24x24 line icons (or a character), and the
// tints of their tiles.
const NODE_BTN_TONES = {
    plain: { bg: 'rgba(255,255,255,0.06)', fg: '#e6eef8' },
    soft: { bg: 'rgba(52,62,80,0.94)', fg: '#c9d4e3', rim: 'rgba(255,255,255,0.12)' },
    blue: { bg: 'rgba(76,154,255,0.20)', fg: '#5aa7ff' },
    red: { bg: 'rgba(248,113,104,0.17)', fg: '#f87168' },
    yellow: { bg: 'rgba(255,204,0,0.16)', fg: '#ffcc00' },
    orange: { bg: 'rgba(255,140,26,0.18)', fg: '#ff8c1a' }
};
// The node menu's highlighter outline.
const NODE_HIGHLIGHT = '#ffcc00';
const NODE_BTN_ICONS = {
    // Coloured, solid icons (emoji), like the drawing one.
    // (The + and the move arrows stay line icons.)
    '+': { d: 'M12 5v14M5 12h14' },
    '←': { d: 'M19 12H5M11 18l-6-6 6-6' },
    '→': { d: 'M5 12h14M13 6l6 6-6 6' },
    fold: { title: 'Fold', text: '🔼' },
    unfold: { title: 'Unfold', text: '🔽' },
    '⊟': { title: 'Fold everything below', text: '⏫' },
    '⊞': { title: 'Unfold everything below', text: '⏬' },
    C: { title: 'Connect to another node', text: '🔌' },
    M: { title: 'Move to another parent', tone: 'blue', d: 'M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20' },
    '✕': { title: 'Delete with everything under it', tone: 'red', text: '🗑️' },
    P: { title: 'Delete, keeping its children', tone: 'red', text: '✂️' },
    H: { title: 'Highlight the node (yellow outline) - again to take it off', tone: 'yellow', text: '🖍️' },
    '🔗': { title: 'Links and files', text: '🔗' },
    '📝': { title: 'Edit the notes of this card', text: '📝' },
    '📷': { title: 'Picture from the clipboard', text: '📷' },
    '🎨': { title: 'Drawing', text: '🎨' },
    '🎯': { title: 'Criteria view', tone: 'yellow', text: '🎯' },
    '✎': { title: 'Edit the list of criteria', tone: 'yellow', text: '✏️' },
    '↩': { title: 'Back to the flowchart', tone: 'yellow', text: '↩️' }
};

// The flowchart icon (as the notes' Flowchart button draws it), for buttons and
// labels that say "flowchart" (gantt.js, kanban.js).
window.FLOW_ICON_SVG = '<svg viewBox="0 0 24 24" width="1.05em" height="1.05em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-0.15em" aria-hidden="true"><rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 16v-2h12v2"/></svg>';
// The views' icons (drawn in splitview.css, as the view buttons at the bottom right):
// flow (a leaf), kanban (a spade), morph (an orange jigsaw), board (a picture),
// gantt (a bar chart), notes (a pencil).
window.VIEW_ICON = kind => `<span class="vi vi-${kind}" aria-hidden="true"></span>`;
window.viewIconLabel = (elm, kind, text) => { elm.innerHTML = window.VIEW_ICON(kind) + (text ? ' ' : ''); if (text) elm.append(text); return elm; };
window.FLOW_ICON_SVG = window.VIEW_ICON('flow');
window.viewIconEl = (kind) => { const t = document.createElement('template'); t.innerHTML = window.VIEW_ICON(kind); return t.content.firstChild; };
window.flowIconLabel = (elm, text) => { elm.innerHTML = window.FLOW_ICON_SVG + (text ? ' ' : ''); if (text) elm.append(text); return elm; };

const FlowchartMerge = (() => {
    const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    // Key-order-independent text form, so equal values compare equal.
    const stable = (v) => {
        if (v === undefined) return 'undefined';
        if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
        if (isObj(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
        return JSON.stringify(v);
    };
    const eq = (a, b) => stable(a) === stable(b);

    // The order two copies of a list should end up in: follow this device's order if
    // it re-ordered or added to the list, otherwise the cloud's; anything only the
    // other copy has is slotted in after the item that preceded it there.
    const mergeOrder = (baseKeys, localKeys, remoteKeys, finalSet) => {
        const primary = stable(localKeys) === stable(baseKeys || []) ? remoteKeys : localKeys;
        const secondary = primary === localKeys ? remoteKeys : localKeys;
        const out = primary.filter(k => finalSet.has(k));
        const placed = new Set(out);
        secondary.forEach((k, i) => {
            if (placed.has(k) || !finalSet.has(k)) return;
            let at = 0;
            for (let j = i - 1; j >= 0; j--) {
                const idx = out.indexOf(secondary[j]);
                if (idx !== -1) { at = idx + 1; break; }
            }
            out.splice(at, 0, k);
            placed.add(k);
        });
        finalSet.forEach((k) => {
            if (!placed.has(k)) { out.push(k); placed.add(k); }
        });
        return out;
    };

    const keyOfEl = el => ((isObj(el) && typeof el.id === 'string' && el.id) ? 'id:' + el.id : 'v:' + stable(el));

    // Lists: items with an id are matched by it, anything else by its value (so a
    // plain list of strings or connections behaves like a set).
    const mergeArray = (b, l, r) => {
        const toMap = (arr) => {
            const m = new Map();
            (arr || []).forEach((el) => { const k = keyOfEl(el); if (!m.has(k)) m.set(k, el); });
            return m;
        };
        const B = toMap(b);
        const L = toMap(l);
        const R = toMap(r);
        const final = new Set();
        new Set([...B.keys(), ...L.keys(), ...R.keys()]).forEach((k) => {
            const inB = B.has(k);
            const inL = L.has(k);
            const inR = R.has(k);
            if (inL && inR) final.add(k);
            else if (inL) { if (!inB || stable(L.get(k)) !== stable(B.get(k))) final.add(k); }
            else if (inR) { if (!inB || stable(R.get(k)) !== stable(B.get(k))) final.add(k); }
        });
        return mergeOrder([...B.keys()], [...L.keys()], [...R.keys()], final).map((k) => {
            if (L.has(k) && R.has(k)) return mergeValue(B.get(k), L.get(k), R.get(k));
            return clone(L.has(k) ? L.get(k) : R.get(k));
        });
    };

    // `atomic`: don't look inside objects/lists - whichever side changed it wins
    // (this device's if both did).
    const mergeValue = (b, l, r, atomic) => {
        if (eq(l, r)) return clone(l);
        if (l === undefined) return (b !== undefined && eq(b, r)) ? undefined : clone(r);
        if (r === undefined) return (b !== undefined && eq(b, l)) ? undefined : clone(l);
        if (b !== undefined && eq(b, l)) return clone(r);
        if (b !== undefined && eq(b, r)) return clone(l);
        if (!atomic) {
            if (isObj(l) && isObj(r)) {
                const bo = isObj(b) ? b : {};
                const out = {};
                new Set([...Object.keys(r), ...Object.keys(l)]).forEach((k) => {
                    const v = mergeValue(bo[k], l[k], r[k]);
                    if (v !== undefined) out[k] = v;
                });
                return out;
            }
            if (Array.isArray(l) && Array.isArray(r)) return mergeArray(Array.isArray(b) ? b : [], l, r);
        }
        return clone(l);
    };

    // ----- the node tree -----
    const placeholderLike = n => Boolean(n && n._isPlaceholder && !n._nodePhotoUrl);

    // The automatic "empty slot" at the end of every row is regenerated on load, so
    // it takes no part in merging (two devices' copies of it must not pile up).
    const stripTrailingPlaceholders = (n) => {
        if (!n || !Array.isArray(n.children)) return;
        n.children.forEach(stripTrailingPlaceholders);
        while (n.children.length) {
            const last = n.children[n.children.length - 1];
            if (placeholderLike(last) && !(last.children && last.children.length)) n.children.pop();
            else break;
        }
        if (!n.children.length) delete n.children;
    };

    const randomId = () => 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    // Gives every node without an id one (and a repeated id - from a copied node - a
    // fresh one). A tree where nothing has an id yet (saved before ids existed) gets
    // ids worked out from each node's position, so two devices holding the same old
    // tree arrive at the same ids rather than treating each other's nodes as new.
    const ensureIds = (root) => {
        if (!root || typeof root !== 'object') return;
        const nodes = [];
        const walk = (n, path) => {
            nodes.push({ n, path });
            (n.children || []).forEach((c, i) => { if (c && typeof c === 'object') walk(c, path.concat(i)); });
        };
        walk(root, []);
        const anyId = nodes.some(({ n }) => typeof n._id === 'string' && n._id);
        if (root._isPlaceholder) root._id = '__root__';
        const used = new Set();
        nodes.forEach(({ n }) => {
            if (typeof n._id !== 'string' || !n._id) { delete n._id; return; }
            if (used.has(n._id)) delete n._id; else used.add(n._id);
        });
        nodes.forEach(({ n, path }) => {
            if (n._id) return;
            // Always position-based, never random: the base, local and cloud copies are
            // each given ids separately, so a random id gave the same id-less node a
            // different id in every copy - it then looked deleted and re-added on both
            // sides, and every sync duplicated it.
            let id = 'L' + path.join('.') + ':' + String(n.name == null ? '' : n.name).slice(0, 40);
            while (used.has(id)) id = randomId();
            n._id = id;
            used.add(id);
        });
    };

    const NODE_KEY_ORDER = ['name', 'color', '_collapsed', '_isPlaceholder', '_nodePhotoUrl', '_nodePhotoIsDrawing', '_reflectionAnswers', '_id'];

    const indexTree = (root) => {
        const map = new Map();
        const walk = (n, parentId) => {
            const fields = {};
            Object.keys(n).forEach((k) => { if (k !== 'children' && k !== '_id') fields[k] = n[k]; });
            const kids = (n.children || []).filter(c => c && typeof c === 'object');
            map.set(n._id, { fields, parent: parentId, childIds: kids.map(c => c._id) });
            kids.forEach(c => walk(c, n._id));
        };
        if (root) walk(root, null);
        return map;
    };

    const mergeNodeFields = (bf, lf, rf) => {
        if (!lf) return clone(rf);
        if (!rf) return clone(lf);
        const out = {};
        new Set([...Object.keys(rf), ...Object.keys(lf)]).forEach((k) => {
            const bv = bf ? bf[k] : undefined;
            let v;
            if (k === '_reflectionAnswers' && Array.isArray(lf[k]) && Array.isArray(rf[k])) {
                // One answer per question, by position.
                const bArr = Array.isArray(bv) ? bv : [];
                v = [];
                for (let i = 0; i < Math.max(lf[k].length, rf[k].length); i++) {
                    const x = mergeValue(bArr[i], lf[k][i], rf[k][i], true);
                    v.push(x === undefined ? '' : x);
                }
            } else {
                v = mergeValue(bv, lf[k], rf[k], true);
            }
            if (v !== undefined) out[k] = v;
        });
        return out;
    };

    // Returns the merged tree, or null if the three trees can't be lined up.
    const mergeTrees = (baseRoot, localRoot, remoteRoot) => {
        const prep = (t) => {
            if (!t || typeof t !== 'object') return null;
            const c = clone(t);
            stripTrailingPlaceholders(c);
            ensureIds(c);
            return c;
        };
        const b = prep(baseRoot);
        const l = prep(localRoot);
        const r = prep(remoteRoot);
        if (!l || !r || l._id !== r._id) return null;
        const B = indexTree(b);
        const L = indexTree(l);
        const R = indexTree(r);
        const rootId = l._id;

        // Which nodes survive.
        const untouched = (side, id) => {
            const bn = B.get(id);
            const sn = side.get(id);
            return Boolean(bn && sn && bn.parent === sn.parent
                && stable(bn.fields) === stable(sn.fields) && stable(bn.childIds) === stable(sn.childIds));
        };
        const final = new Set([rootId]);
        new Set([...B.keys(), ...L.keys(), ...R.keys()]).forEach((id) => {
            if (id === rootId) return;
            const inB = B.has(id);
            const inL = L.has(id);
            const inR = R.has(id);
            if (inL && inR) final.add(id);
            else if (inL) { if (!inB || !untouched(L, id)) final.add(id); }
            else if (inR) { if (!inB || !untouched(R, id)) final.add(id); }
        });

        // Where each survivor sits: a move on one side only is honoured; moved on both
        // sides to different places, this device's move wins. A parent that didn't
        // survive is replaced by the nearest ancestor that did.
        const parentOf = new Map();
        final.forEach((id) => {
            if (id === rootId) return;
            const lp = L.has(id) ? L.get(id).parent : undefined;
            const rp = R.has(id) ? R.get(id).parent : undefined;
            const bp = B.has(id) ? B.get(id).parent : undefined;
            let p;
            if (lp !== undefined && rp !== undefined) {
                if (lp === rp) p = lp;
                else if (lp === bp) p = rp;
                else if (rp === bp) p = lp;
                else p = lp;
            } else {
                p = lp !== undefined ? lp : rp;
            }
            let guard = 0;
            while (p !== undefined && p !== null && !final.has(p) && guard++ < 100000) {
                const up = L.has(p) ? L.get(p).parent : (R.has(p) ? R.get(p).parent : (B.has(p) ? B.get(p).parent : null));
                p = up;
            }
            parentOf.set(id, final.has(p) ? p : rootId);
        });
        // Two devices moving nodes into each other would make a loop - cut it.
        final.forEach((id) => {
            const seen = new Set();
            let cur = id;
            while (cur !== rootId && cur !== undefined) {
                if (seen.has(cur)) { parentOf.set(cur, rootId); break; }
                seen.add(cur);
                cur = parentOf.get(cur);
            }
        });

        const childrenOf = new Map();
        final.forEach((id) => {
            if (id === rootId) return;
            const p = parentOf.get(id);
            if (!childrenOf.has(p)) childrenOf.set(p, new Set());
            childrenOf.get(p).add(id);
        });

        const build = (id) => {
            const fields = mergeNodeFields(
                B.has(id) ? B.get(id).fields : undefined,
                L.has(id) ? L.get(id).fields : undefined,
                R.has(id) ? R.get(id).fields : undefined
            );
            fields._id = id;
            const node = {};
            NODE_KEY_ORDER.forEach((k) => { if (fields[k] !== undefined) node[k] = fields[k]; });
            Object.keys(fields).forEach((k) => { if (!(k in node)) node[k] = fields[k]; });
            const set = childrenOf.get(id);
            if (set && set.size) {
                const order = mergeOrder(
                    B.has(id) ? B.get(id).childIds : [],
                    L.has(id) ? L.get(id).childIds : [],
                    R.has(id) ? R.get(id).childIds : [],
                    set
                );
                node.children = order.map(build);
            }
            return node;
        };
        return build(rootId);
    };

    // A whole flowchart's saved data (already parsed). skipKeys: taken from the cloud
    // as they are (notes are merged separately); localKeys: this device's own view
    // state (pan/zoom), never taken from another device.
    const mergeData = (b, l, r, { skipKeys = [], localKeys = [] } = {}) => {
        const out = {};
        new Set([...Object.keys(r), ...Object.keys(l)]).forEach((k) => {
            if (skipKeys.includes(k)) {
                const v = r[k] !== undefined ? r[k] : l[k];
                if (v !== undefined) out[k] = clone(v);
                return;
            }
            if (localKeys.includes(k)) {
                const v = l[k] !== undefined ? l[k] : r[k];
                if (v !== undefined) out[k] = clone(v);
                return;
            }
            if (k === 'tree') {
                const merged = mergeTrees(b && b.tree, l.tree, r.tree);
                if (merged) out.tree = merged;
                else out.tree = clone(eq(b && b.tree, l.tree) ? r.tree : l.tree);
                return;
            }
            const v = mergeValue(b ? b[k] : undefined, l[k], r[k]);
            if (v !== undefined) out[k] = v;
        });
        return out;
    };

    // A flowchart's saved data reduced to what counts as an edit: pan/zoom is just this
    // device's view, and the empty slots at the end of rows are regenerated on every
    // load (with new ids), so neither means the flowchart changed. Two copies with the
    // same canon are the same flowchart - without this an idle device kept "changing"
    // its copy, pushing it, and making every other device reload what was on screen.
    const canon = (dataStr) => {
        try {
            const o = JSON.parse(dataStr || '');
            if (!isObj(o)) return dataStr || '';
            delete o.transform;
            if (o.tree) stripTrailingPlaceholders(o.tree);
            return stable(o);
        } catch (err) {
            return dataStr || '';
        }
    };

    return { mergeOrder, mergeValue, mergeTrees, mergeData, ensureIds, stable, canon };
})();

// The highlight colours in the Notes toolbar. Highlighting text also time stamps it
// (see applyNotesHighlight).
const NOTES_HIGHLIGHT_COLORS = [
    { model: 'yellowMarker', cls: 'marker-yellow', title: 'Yellow', color: '#ffee00', dot: '\uD83D\uDFE8' },
    { model: 'greenMarker', cls: 'marker-green', title: 'Green', color: '#6ee7a0', dot: '\uD83D\uDFE9' },
    { model: 'blueMarker', cls: 'marker-blue', title: 'Blue', color: '#7cc4ff', dot: '\uD83D\uDFE6' },
    { model: 'orangeMarker', cls: 'marker-orange', title: 'Orange', color: '#ffb35c', dot: '\uD83D\uDFE7' },
    { model: 'purpleMarker', cls: 'marker-purple', title: 'Purple', color: '#d4a5ff', dot: '\uD83D\uDFEA' },
];
const NOTES_LOG_MAX = 1000;

const NOTES_ICONS = (() => {
    const svg = (body) => `<svg viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
    return {
        titles: svg('<path d="M4 6h16M4 12h16M4 18h10"/>'),
        photo: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5L6 19"/>'),
        cardCheck: svg('<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 12l3.5 3.5L17 9"/>'),
        history: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
        undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
        redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>'),
        drawing: svg('<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.6-.8 1.6-1.6 0-.5-.3-.9-.5-1.3-.3-.4-.4-.8-.4-1.2 0-1 .8-1.6 1.8-1.6H17a4 4 0 0 0 4-4c0-4.4-4-8.3-9-8.3z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10.5" cy="7" r="1"/><circle cx="15.5" cy="7.5" r="1"/>'),
        table: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16M15 4v16"/>'),
        checklist: svg('<rect x="3" y="4" width="6" height="6" rx="1"/><path d="M4.5 7l1.5 1.5L8 6"/><path d="M13 7h8"/><rect x="3" y="14" width="6" height="6" rx="1"/><path d="M13 17h8"/>'),
        clearDone: svg('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9l6 6M15 9l-6 6"/>'),
        title: svg('<path d="M5 6V4h14v2"/><path d="M12 4v16"/><path d="M9 20h6"/>'),
        kanbanView: window.VIEW_ICON('kanban'),
        flowchart: window.VIEW_ICON('flow'),
        flowchartOld: svg('<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 16v-2h12v2"/>'),
        search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),
        card: svg('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h5"/><circle cx="16" cy="16" r="1.4"/>'),
        subtitle: svg('<path d="M4 7V5h10v2"/><path d="M9 5v12"/><path d="M7 17h4"/><path d="M15 12h6M15 16h6M15 20h4"/>'),
        highlight: svg('<path d="M9 11l7.5-7.5 4 4L13 15z"/><path d="M9 11l-5 5v4h4l5-5"/><path d="M14.5 5.5l4 4"/>'),
        foldAll: svg('<path d="M7 20l5-5 5 5"/><path d="M7 4l5 5 5-5"/>'),
        unfoldAll: svg('<path d="M7 15l5 5 5-5"/><path d="M7 9l5-5 5 5"/>'),
        outdent: svg('<path d="M4 6h16M10 12h10M4 18h16"/><path d="M7 9l-3 3 3 3"/>'),
        indent: svg('<path d="M4 6h16M10 12h10M4 18h16"/><path d="M4 9l3 3-3 3"/>'),
        fullscreen: svg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
        splitRow: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>'),
        splitColumn: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/>'),
        close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
        move: svg('<path d="M12 3v18M3 12h18"/><path d="M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>'),
    };
})();

const isPlainObjectForMerge = v => v !== null && typeof v === 'object' && !Array.isArray(v);

class FlowchartViewer {
    constructor() {
        // Shared with computeIndentedContour/updateStickyAncestors/renderFlowchart so
        // there's one source of truth for the node box's width in local (pre-zoom)
        // units, rather than three separately hardcoded copies of the same number.
        this.NODE_WIDTH = 120;
        // A node with no name of its own and a photo attached fills its whole
        // box with the photo at this fixed height instead of a small
        // thumbnail-under-text layout - shared so renderFlowchart's node
        // rendering, its photo-fill clip path, quickPatchNodeText, and the
        // radial add-button positioning all agree on the same box size.
        this.PHOTO_FILL_HEIGHT = 80;
        this.flowchartContainer = document.getElementById('flowchart');
        this.flowchartPanel = document.getElementById('flowchart-panel');
        // Top-right controls: previously zoom in/out/reset, now undo/redo/open.
        // Zooming itself is still available via scroll-wheel / pinch (see setupZoom).
        this.topUndoBtn = document.getElementById('top-undo-btn');
        this.topRedoBtn = document.getElementById('top-redo-btn');
        this.topOpenBtn = document.getElementById('top-open-btn');
        this.topTogglePlaceholdersBtn = document.getElementById('top-toggle-placeholders-btn');
        this.reflectionPanel = document.getElementById('reflection-panel');
        this.reflectionPanelBody = document.getElementById('reflection-panel-body');
        this.reflectionPanelClose = document.getElementById('reflection-panel-close');
        this.reflectionPanelResizeHandle = document.getElementById('reflection-panel-resize-handle');
        this.leftPanelTabQuestions = document.getElementById('left-panel-tab-questions');
        this.leftPanelTabPugh = document.getElementById('left-panel-tab-pugh');
        this.leftPanelTabMorph = document.getElementById('left-panel-tab-morph');
        this.leftPanelTabNotes = document.getElementById('left-panel-tab-notes');
        this.leftPanelTabsContainer = document.getElementById('left-panel-tabs');
        this.notesUnfoldBtn = document.getElementById('notes-unfold-btn');
        this.leftPanelZoomOutBtn = document.getElementById('left-panel-zoom-out');
        this.leftPanelZoomInBtn = document.getElementById('left-panel-zoom-in');
        this.leftPanelZoomLevel = document.getElementById('left-panel-zoom-level');
        this.leftPanelZoomControls = document.getElementById('left-panel-zoom-controls');
        this.leftPanelMain = document.getElementById('left-panel-main');
        this.pughPanelBody = document.getElementById('pugh-panel-body');
        this.morphPanelBody = document.getElementById('morph-panel-body');
        this.notesPanelBody = document.getElementById('notes-panel-body');
        this.notesResizeHandle = document.getElementById('notes-resize-handle');
        this.pughMatrixBtn = document.getElementById('pugh-matrix-btn');
        this.topPughMatrixBtn = document.getElementById('top-pugh-matrix-btn');
        this.notesBtn = document.getElementById('notes-btn');
        this.topNotesBtn = document.getElementById('top-notes-btn');
        this.resetViewBtn = document.getElementById('reset-view');
        this.orientationBtn = document.getElementById('orientation-btn');
        this.hamburgerOrientationBtn = document.getElementById('hamburger-orientation');

        // Layout arrangement (centered vs indented-list). This is a display preference,
        // not part of any individual chart's data, so it lives in localStorage and stays
        // the same across every chart and across browser sessions.
        this.arrangementBtn = document.getElementById('arrangement-btn');
        this.hamburgerArrangementBtn = document.getElementById('hamburger-arrangement');
        this.panelDockBtn = document.getElementById('panel-dock-btn');
        this.panelSideBtn = document.getElementById('panel-side-btn');
        this.hamburgerPanelDockBtn = document.getElementById('hamburger-panel-dock');
        this.foldAllBtn = document.getElementById('fold-all-btn');
        this.hamburgerFoldAllBtn = document.getElementById('hamburger-fold-all');
        // Indented layout is the default. One time only, a device that had
        // been left on Centered is moved over to it (it can still be switched
        // back with the layout button, and that choice is then kept).
        if (!localStorage.getItem('flowchart-arrangement-indented-default')) {
            localStorage.setItem('flowchart-arrangement', 'indented');
            localStorage.setItem('flowchart-arrangement-indented-default', '1');
        }
        this.arrangement = localStorage.getItem('flowchart-arrangement') === 'centered' ? 'centered' : 'indented';
        this.undoBtn = document.getElementById('undo-btn');
        this.redoBtn = document.getElementById('redo-btn');
        this.exportBtn = document.getElementById('export-btn');
        this.exportChartBtn = document.getElementById('export-chart-btn');
        this.importBtn = document.getElementById('import-btn');
        this.exportPopup = document.getElementById('export-popup');
        this.exportTextarea = document.getElementById('export-textarea');
        this.closeExportBtn = document.getElementById('close-export-btn');
        this.importPopup = document.getElementById('import-popup');
        this.importTextarea = document.getElementById('import-textarea');
        this.importConfirmBtn = document.getElementById('import-confirm-btn');
        this.closeImportBtn = document.getElementById('close-import-btn');
        this.openBtn = document.getElementById('open-btn');
        this.storagePopup = document.getElementById('storage-popup');
        this.storageSlots = document.getElementById('storage-slots');
        this.closeStorageBtn = document.getElementById('close-storage-btn');
        this.newFlowchartBtn = document.getElementById('new-flowchart-btn');

        // Show/hide non-root placeholder ("add new") nodes
        this.showPlaceholders = true;
        this.togglePlaceholdersBtn = document.getElementById('toggle-placeholders-btn');
        this.hamburgerTogglePlaceholdersBtn = document.getElementById('hamburger-toggle-placeholders');

        // AI Export/Import
        window.__flowApp = this; // for the debug log (debuglog.js)
        this.aiExportBtn = document.getElementById('ai-export-btn');
        this.aiImportBtn = document.getElementById('ai-import-btn');

        // Cloud Sync (Supabase) - free Postgres-backed key/value storage via the
        // auto-generated REST API, no login flow for the app itself (just a project
        // URL + anon key pasted once). The whole flowchart list is stored as one
        // row; last-write-wins by timestamp.
        this.cloudSyncBtn = document.getElementById('cloud-sync-btn');
        this.topCloudSyncBtn = document.getElementById('top-cloud-sync-btn');
        this.cloudSyncPopup = document.getElementById('cloud-sync-popup');
        this.cloudSyncUrlInput = document.getElementById('cloud-sync-url-input');
        this.cloudSyncKeyInput = document.getElementById('cloud-sync-key-input');
        this.cloudSyncBinInput = document.getElementById('cloud-sync-bin-input');
        this.cloudSyncCreateBinBtn = document.getElementById('cloud-sync-create-bin-btn');
        this.cloudSyncSaveBtn = document.getElementById('cloud-sync-save-btn');
        this.cloudSyncDisconnectBtn = document.getElementById('cloud-sync-disconnect-btn');
        this.closeCloudSyncBtn = document.getElementById('close-cloud-sync-btn');
        this.cloudSyncPopupStatus = document.getElementById('cloud-sync-popup-status');
        this.cloudUsageBox = document.getElementById('cloud-usage');
        const usageRefreshBtn = document.getElementById('cloud-usage-refresh-btn');
        if (usageRefreshBtn) usageRefreshBtn.addEventListener('click', () => this.refreshCloudUsage(true));
        const usageCopyBtn = document.getElementById('cloud-usage-copy-btn');
        if (usageCopyBtn) {
            usageCopyBtn.addEventListener('click', async () => {
                const code = document.getElementById('cloud-usage-sql-code');
                try {
                    await navigator.clipboard.writeText(code.textContent);
                    usageCopyBtn.textContent = 'Copied';
                } catch (err) {
                    // No clipboard access: select the text so it can be copied by hand.
                    const range = document.createRange();
                    range.selectNodeContents(code);
                    const sel = window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                    usageCopyBtn.textContent = 'Press Ctrl+C';
                }
                setTimeout(() => { usageCopyBtn.textContent = 'Copy SQL'; }, 2000);
            });
        }
        this.cloudSyncStatusBadge = document.getElementById('cloud-sync-status');
        this.cloudSyncStatusText = document.getElementById('cloud-sync-status-text');
        this.cloudUsageMini = document.getElementById('cloud-usage-mini');
        if (this.cloudUsageMini) this.cloudUsageMini.addEventListener('click', () => this.showCloudSyncPopup());
        this.cloudProjectUrl = (localStorage.getItem('cloud-sync-project-url') || '').replace(/\/+$/, '');
        this.cloudApiKey = localStorage.getItem('cloud-sync-api-key') || '';
        this.cloudSyncId = localStorage.getItem('cloud-sync-id') || '';
        try { localStorage.removeItem('cloud-auth'); localStorage.removeItem('cloud-last-email'); } catch (e) { /* ignore */ }
        this._cloudPushTimer = null;
        this._cloudPollTimer = null;
        this._cloudSyncInFlight = false;
        this._applyingRemote = false;
        this.setupCloudSync();
        this.setupNotesTablePlus();

        this.selectedConnection = null;
        this.connectionMoveStep = 10;
        this.connectionControlsRow = document.getElementById('connection-controls-row');
        this.connectionControls = document.getElementById('connection-controls');
        this.moveLeftBtn = document.getElementById('move-connection-left');
        this.moveRightBtn = document.getElementById('move-connection-right');
        this.deleteConnectionBtn = document.getElementById('delete-connection-btn');
        this.nodeControlsRow = document.getElementById('node-controls-row');
        this.deleteNodeBtn = document.getElementById('delete-node-btn');

        // Zoom/pan variables
        this.transform = d3.zoomIdentity;

        // Tracks whether a pan/zoom gesture on the chart is currently in progress.
        // Capture-phase so it fires before the browser's native "blur the focused input"
        // default action for a mousedown/touchstart elsewhere on the page - this lets
        // the node-edit textarea's blur handler reliably tell whether it's being blurred
        // because of a pan gesture (and should defer its render) versus some other
        // reason (and can render immediately).
        this._gestureActive = false;
        const markGestureActive = (e) => {
            if (this.flowchartContainer && this.flowchartContainer.contains(e.target)) {
                this._gestureActive = true;
            }
        };
        const markGestureInactive = () => {
            this._gestureActive = false;
            if (this._deferredRenderPending) {
                this._deferredRenderPending = false;
                try {
                    this.renderFlowchart(this.rootData);
                } catch (err) {
                    console.error('Error flushing deferred render:', err);
                }
            }
        };
        document.addEventListener('mousedown', markGestureActive, true);
        document.addEventListener('touchstart', markGestureActive, true);
        document.addEventListener('mouseup', markGestureInactive, true);
        document.addEventListener('touchend', markGestureInactive, true);
        document.addEventListener('touchcancel', markGestureInactive, true);

        // Reflection panel: guided questions shown for Assumption (pink, #e75480) and
        // Simplify (green, #00a67e) nodes. Answers are stored per-node in
        // node.data._reflectionAnswers and persisted like any other node field.
        this.ASSUMPTION_QUESTIONS = [
            'What problem am I actually trying to solve?',
            'If this assumption was true is it really a problem needing to be solved? What would be the worst case scenario if I kept it?',
            'What evidence do I have that this is true? Is it evidence or interpretation?',
            'What is externally attached to this component or affecting this component? Can I alter that to solve the assumption?',
            'What constraints have I imposed with this assumption?',
            'What alternatives might I be overlooking?',
            'What can I do to make this problem worse?'
        ];
        this.SIMPLIFY_QUESTIONS = [
            'Is there anything I can remove to make this simpler?',
            'What alternatives could be simpler than this design?'
        ];
        this._reflectionNodeData = null;
        this._reflectionQuestions = null;
        this._reflectionPanelActive = false;
        this._reflectionPanelWidth = parseInt(localStorage.getItem('reflection-panel-width'), 10) || 340;
        // Where the panel is docked on desktop: 'left' (default), 'right' or 'bottom'.
        // _panelSide remembers which side it returns to when it comes back up from the bottom.
        const savedDock = localStorage.getItem('panel-dock');
        this._panelSide = savedDock === 'right' ? 'right'
            : (savedDock === 'left' ? 'left' : (localStorage.getItem('panel-side') === 'right' ? 'right' : 'left'));
        this._panelDock = savedDock === 'bottom' ? 'bottom' : this._panelSide;
        this._panelBottomHeight = parseInt(localStorage.getItem('reflection-panel-height'), 10) || 0;
        this.setupReflectionPanel();

        // Pugh Matrix: lives in the same left-hand panel as the reflection questions,
        // switchable via the Questions/Pugh Matrix/Morph Matrix tabs. Data is
        // per-flowchart (saved and loaded alongside the tree) so each chart can carry
        // its own matrices.
        this._leftPanelMode = 'questions'; // 'questions' | 'pugh' | 'morph'
        this._pughPanelActive = false;
        this._morphPanelActive = false;
        this._pughIdCounter = 0;
        this.pughMatrices = this.getDefaultPughMatrices();
        this.activePughMatrixId = this.pughMatrices[0].id;
        // Morphological Analysis matrix: each row is a "parameter" (a parent node's
        // name), its columns are that parent's immediate green children (candidate
        // options) - see addNodeToMorph/renderMorphPanel.
        this._morphIdCounter = 0;
        this.morphMatrices = this.getDefaultMorphMatrices();
        this.activeMorphMatrixId = this.morphMatrices[0].id;
        // Ranking mode: a pairwise "beat the baseline" tournament for ordering the
        // solutions (columns) under whichever single criteria is currently active -
        // see startOrResumeRankSession/handlePughReRank for the algorithm.
        this._pughRankMode = false;
        this._pughActiveCriteriaId = null;

        // Notes: a free-form text field, global to the whole flowchart (not tied to
        // any node). Lives in a persistent strip at the bottom of the same left-hand
        // panel, visible under both the Questions and Pugh Matrix tabs. Its height is
        // user-resizable (drag the handle above it) and remembered across sessions,
        // same as the panel's own width. Supports multiple independent tabs (like the
        // Pugh/Morph Matrix tabs) - this.globalNotes is a read/write view of whichever
        // tab is currently active (see the get/set globalNotes accessors), so the
        // large majority of existing code reading/writing it keeps working unchanged.
        //
        // Two separate tab collections feed that one active tab: notesTabs, private to
        // whichever flowchart is open (saved/loaded alongside its tree, as before), and
        // globalNotesTabs, shared across every flowchart instead - persisted straight to
        // localStorage rather than any one flowchart's own save data, so switching
        // flowcharts never touches it. _activeNotesScope ('chart'|'global') plus
        // activeNotesTabId/activeGlobalNotesTabId together say which single tab, from
        // either collection, is the one currently live in the editor - see
        // getActiveNotesTab/buildNotesTabBar.
        this._notesIdCounter = 0;
        this.notesTabs = this.getDefaultNotesTabs();
        this.activeNotesTabId = this.notesTabs[0].id;
        // Which notes show as tab buttons for this flowchart: null = all of
        // them (nothing chosen yet), otherwise an array of "scope:tabId" keys
        // picked from the notes list. Saved with the flowchart.
        this.notesPinned = null;
        this.globalNotesTabs = this.loadGlobalNotesTabs();
        this.activeGlobalNotesTabId = (() => {
            const saved = localStorage.getItem('flowchart-active-global-notes-tab');
            return (saved && this.globalNotesTabs.some(t => t.id === saved)) ? saved : this.globalNotesTabs[0].id;
        })();
        this._activeNotesScope = localStorage.getItem('flowchart-active-notes-scope') === 'global' ? 'global' : 'chart';
        this._globalNotesJson = JSON.stringify(this.globalNotesTabs);
        // Drawings and pasted images that live in global notes (the chart-scoped
        // ones below are saved with each flowchart): { drawings: {id: {dataUrl}}, images: {...} }.
        this.globalNotesMedia = this.loadGlobalNotesMedia();
        // Drawings inserted into the notes, keyed by the [[drawing:ID]] marker in
        // globalNotes that references them - see renderNotesDrawingsStrip.
        this.notesDrawings = {};
        // Pasted images/photo links, keyed by the [[image:ID]] marker in globalNotes.
        // Each entry is either { dataUrl } for an actually-pasted image, or { url }
        // for a pasted link to one - links are stored as just the URL string (no
        // bytes at all), which also keeps them out of the cloud-sync payload size,
        // unlike embedded image data.
        this.notesImages = {};
        this._notesPanelHeight = parseInt(localStorage.getItem('notes-panel-height'), 10) || 200;

        // No spell-check underlines anywhere (node text, Pugh/Morph cells, etc.) -
        // applied as fields gain focus so dynamically-built ones are covered too.
        document.addEventListener('focusin', (e) => {
            const t = e.target;
            if (t && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && /^(text|search|)$/.test(t.type))) && t.spellcheck !== false) {
                t.spellcheck = false;
            }
        });
        const flushNotes = () => {
            this.autosaveNow();
            if (this.flushNotesEditors()) this._pendingNotesSave = true;
            if (this._pendingNotesSave) {
                this._pendingNotesSave = false;
                this.autosave();
            }
        };
        document.addEventListener('visibilitychange', () => { if (document.hidden) flushNotes(); });
        window.addEventListener('pagehide', flushNotes);
        this.calibrateNotesLineWidth();
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => this.calibrateNotesLineWidth());
        window.addEventListener('flowchart-storage-full', () => this.handleStorageFull());
        this.setupKeyboardTracking();
        window.matchMedia('(max-width: 600px)').addEventListener('change', () => this.applyMobileViewState());
        this.setupPughPanel();
        this.setupLeftPanelZoom();
        this.updateLeftPanelTabs();
        this.renderNotesPanel();
        this.setupNotesResizeHandle();
        this.setupDrawingOverlay();
        this.setupNotesFullscreen();

        // Persisting a Notes edit normally waits for a blur (see autosave() call
        // sites in the editor setup) - reloading, closing the tab, or navigating
        // away while a Notes editor still has focus can beat that blur, silently
        // dropping whatever was just typed. in-memory tab .content is always
        // current (every editor's change:data listener updates it on every
        // keystroke, not just on blur), so this just has to persist it one more
        // time on the way out, regardless of whether a blur got there first.
        window.addEventListener('beforeunload', () => {
            this.autosaveNow();
            if (this.flushNotesEditors()) this._pendingNotesSave = true;
            if (this._pendingNotesSave) this.autosave();
        });

        this.orientation = 'TB';
        this.lrNodeSpacing = 150;
        this.tbNodeSpacing = 150;
        this.tbHorizontalSpacing = 150;
        this.tbVerticalSpacing = 160;
        this.minZoom = 0.1;
        this.maxZoom = 5;
        this.zoomStep = 0.2;
        this.currentZoom = null;

        // Context menu
        this.contextMenu = null;

        // Moving node state
        this.isMovingNode = false;
        this.movingNodeDatum = null;
        this.movingNodeAncestors = null;

        // Ctrl+drag reparent state
        this.ctrlDragState = null;
        this.skipNextNodeClick = false;

        // A picture dragged onto a node (from any notes, a file, a web page) goes into it.
        this.initNodePictureDrop();

        // Making connection state
        this.isMakingConnection = false;
        this.connectionSourceNode = null;

        // Custom connections storage
        this.customConnections = [];

        // Undo/redo stacks
        this.undoStack = [];
        this.redoStack = [];

        // Node edit popup elements
        this.nodeEditPopup = document.getElementById('node-edit-popup');
        this.nodeEditInput = document.getElementById('node-edit-input');
        this.nodeEditForm = document.getElementById('node-edit-form');
        this.nodeBeingEdited = null;
        // Set the instant a brand-new node's data is created (before it's even in a
        // rendered hierarchy yet), so childrenAccessor can keep it visible despite
        // "hide placeholders" being on - nodeBeingEdited itself isn't set until
        // showNodeEditPopup runs afterwards, which is too late for that first render.
        this._pendingEditData = null;

        // Current active flowchart index
        this.currentSlotIndex = null;
        this.flowchartList = [];
        this.loadFlowchartList();
        this.rehydrateAllFromImageDb().catch(err => console.error('Could not read saved pictures:', err));
        // Flowcharts shared with other people (sharing.js).
        if (typeof this.setupSharing === 'function') this.setupSharing();
        // Saving to a folder on this computer / a shared drive (localfolder.js).
        if (typeof this.setupLocalFolder === 'function') this.setupLocalFolder();
        // Gantt chart view (gantt.js) and Kanban board (kanban.js).
        this.gantt = null;
        this.kanban = null;
        this.boards = null; this.vmorphs = null;
        this.criteria = [];
        this.criteriaOptions = [];
        this.fastNoteFavs = []; this.fastNoteLast = {};
        this.events = [];
        if (typeof this.setupGantt === 'function') this.setupGantt();

        // Set up event listeners
        if (this.topUndoBtn) this.topUndoBtn.addEventListener('click', () => this.undo());
        if (this.topRedoBtn) this.topRedoBtn.addEventListener('click', () => this.redo());
        if (this.topOpenBtn) this.topOpenBtn.addEventListener('click', () => this.showStoragePopup());
        if (this.topTogglePlaceholdersBtn) this.topTogglePlaceholdersBtn.addEventListener('click', () => this.togglePlaceholders());
        this.resetViewBtn.addEventListener('click', () => this.resetView());
        this.orientationBtn.addEventListener('click', () => this.toggleOrientation());
        this.hamburgerOrientationBtn.addEventListener('click', () => this.toggleOrientation());
        if (this.arrangementBtn) {
            this.arrangementBtn.addEventListener('click', () => this.toggleArrangement());
        }
        if (this.panelDockBtn) this.panelDockBtn.addEventListener('click', () => this.togglePanelDock());
        if (this.panelSideBtn) this.panelSideBtn.addEventListener('click', () => this.swapPanelSide());
        if (this.hamburgerPanelDockBtn) {
            this.hamburgerPanelDockBtn.addEventListener('click', () => {
                this.togglePanelDock();
                const dd = document.getElementById('hamburger-dropdown');
                const hb = document.getElementById('hamburger-menu');
                if (dd) dd.classList.remove('open');
                if (hb) hb.classList.remove('active');
            });
        }
        if (this.foldAllBtn) this.foldAllBtn.addEventListener('click', () => this.toggleFoldAllNodes());
        // The toolbar's copy (the notes' fold-all icon: arrows in when folding, out when unfolding).
        this.topFoldAllBtn = document.getElementById('top-fold-all-btn');
        if (this.topFoldAllBtn) this.topFoldAllBtn.addEventListener('click', () => this.toggleFoldAllNodes());
        if (this.hamburgerFoldAllBtn) {
            this.hamburgerFoldAllBtn.addEventListener('click', () => {
                this.toggleFoldAllNodes();
                const dd = document.getElementById('hamburger-dropdown');
                const hb = document.getElementById('hamburger-menu');
                if (dd) dd.classList.remove('open');
                if (hb) hb.classList.remove('active');
            });
        }
        if (this.hamburgerArrangementBtn) {
            this.hamburgerArrangementBtn.addEventListener('click', () => this.toggleArrangement());
        }
        this.undoBtn.addEventListener('click', () => this.undo());
        this.redoBtn.addEventListener('click', () => this.redo());
        this.exportBtn.addEventListener('click', () => this.showExportPopup());
        if (this.exportChartBtn) this.exportChartBtn.addEventListener('click', () => this.showExportPopup('chart'));
        this.closeExportBtn.addEventListener('click', () => this.exportPopup.style.display = 'none');
        this.importBtn.addEventListener('click', () => this.showImportPopup());
        this.closeImportBtn.addEventListener('click', () => this.importPopup.style.display = 'none');
        this.importConfirmBtn.addEventListener('click', () => this.importFromText());
        this.openBtn.addEventListener('click', () => this.showStoragePopup());
        this.closeStorageBtn.addEventListener('click', () => this.storagePopup.style.display = 'none');
        this.newFlowchartBtn.addEventListener('click', () => this.createNewFlowchart());
        if (this.togglePlaceholdersBtn) {
            this.togglePlaceholdersBtn.addEventListener('click', () => this.togglePlaceholders());
        }
        if (this.hamburgerTogglePlaceholdersBtn) {
            this.hamburgerTogglePlaceholdersBtn.addEventListener('click', () => this.togglePlaceholders());
        }

        // Cloud Sync event listeners
        if (this.cloudSyncBtn) this.cloudSyncBtn.addEventListener('click', () => this.showCloudSyncPopup());
        if (this.topCloudSyncBtn) this.topCloudSyncBtn.addEventListener('click', () => this.showCloudSyncPopup());
        if (this.closeCloudSyncBtn) this.closeCloudSyncBtn.addEventListener('click', () => this.cloudSyncPopup.style.display = 'none');
        if (this.cloudSyncSaveBtn) this.cloudSyncSaveBtn.addEventListener('click', () => this.saveCloudSyncSettings());
        if (this.cloudSyncCreateBinBtn) this.cloudSyncCreateBinBtn.addEventListener('click', () => this.createCloudBin());
        if (this.cloudSyncDisconnectBtn) this.cloudSyncDisconnectBtn.addEventListener('click', () => this.disconnectCloudSync());
        const cloudEl = id => document.getElementById(id);
        const onClick = (id, fn) => { const e = cloudEl(id); if (e) e.addEventListener('click', fn); };
        onClick('cloud-backup-show-btn', () => this.showServerBackups());
        onClick('cloud-sync-now-btn', () => {
            this.setCloudPopupStatus('Syncing...');
            this.cloudPull().then(() => this.cloudPush()).then((ok) => {
                this.setCloudPopupStatus(ok ? 'Synced!' : 'The last sync failed - check your connection.', !ok);
            });
        });

        // Help popup
        this.helpBtn = document.getElementById('help-btn');
        this.topHelpBtn = document.getElementById('top-help-btn');
        this.helpPopup = document.getElementById('help-popup');
        this.closeHelpBtn = document.getElementById('close-help-btn');
        const showHelp = () => { if (this.helpPopup) this.helpPopup.style.display = 'flex'; };
        const hideHelp = () => { if (this.helpPopup) this.helpPopup.style.display = 'none'; };
        if (this.helpBtn) this.helpBtn.addEventListener('click', showHelp);
        if (this.topHelpBtn) this.topHelpBtn.addEventListener('click', showHelp);
        // Phone: the top-right ? is replaced by Reset View (Help moved into the menu).
        const topResetViewBtn = document.getElementById('top-reset-view-btn');
        if (topResetViewBtn) topResetViewBtn.addEventListener('click', () => this.resetView());
        const topSearchBtn = document.getElementById('top-search-btn');
        if (topSearchBtn) topSearchBtn.addEventListener('click', () => this.openNodeSearch());
        if (this.closeHelpBtn) this.closeHelpBtn.addEventListener('click', hideHelp);
        if (this.helpPopup) {
            this.helpPopup.addEventListener('click', (e) => {
                if (e.target === this.helpPopup) hideHelp();
            });
        }

        // Pugh Matrix event listeners
        if (this.pughMatrixBtn) this.pughMatrixBtn.addEventListener('click', () => this.openPughPanel());
        if (this.topPughMatrixBtn) this.topPughMatrixBtn.addEventListener('click', () => this.openPughPanel());

        // Notes event listeners
        if (this.notesBtn) this.notesBtn.addEventListener('click', () => this.openNotesPanel());
        if (this.topNotesBtn) this.topNotesBtn.addEventListener('click', () => this.openNotesPanel());

        // AI Export/Import event listeners
        this.aiExportBtn.addEventListener('click', () => this.exportToAi());
        this.aiImportBtn.addEventListener('click', () => this.importFromAi());

        // Node edit popup handlers
        this.nodeEditForm.addEventListener('submit', (e) => {
            e.preventDefault();
            // Do nothing on enter, let blur or background click handle save
        });

        // Save on every keystroke in the node name input
        this.nodeEditInput.addEventListener('input', () => {
            if (this.nodeBeingEdited) {
                this._pendingNodeSave = true;
            }
            this.resizeNodeEditInput();
        });

        // Save on blur (clicking away from the input). If a pan/zoom gesture is
        // currently in progress, defer the render just like the zoom behavior's own
        // 'start' handler does - a full render mid-gesture breaks the gesture's pointer
        // tracking. Whichever of the two (this blur handler or the zoom 'start' handler)
        // fires first does the save; nodeBeingEdited is null by the time the other runs,
        // so there's no double-save.
        this.nodeEditInput.addEventListener('blur', () => {
            if (this._pendingNodeSave && this.nodeBeingEdited) {
                this._pendingNodeSave = false;
                try {
                    this.saveNodeEdit(this._gestureActive);
                } catch (err) {
                    console.error('Error saving node edit on blur:', err);
                }
            }
        });

        // The edit field is a wrapping textarea now (so long names wrap at the popup's
        // width instead of overflowing); Enter still commits/blurs rather than adding a
        // newline, matching how the old single-line input behaved.
        this.nodeEditInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                this.nodeEditInput.blur();
            }
        });

        // On first ever load seed with sample data; otherwise restore the last opened flowchart
        if (this.flowchartList.length > 0) {
            const initialIndex = this.getPreferredFlowchartIndex();
            // On a phone Notes is what's on screen at startup (see openNotesPanel
            // below), so don't make it wait for a large flowchart to be drawn -
            // draw the chart right after Notes has painted instead.
            this.loadFlowchartFromList(initialIndex, { deferRender: window.matchMedia('(max-width: 600px)').matches });
        } else {
            this.renderFlowchart(this.getSampleData(), { fitView: true });
            this.currentSlotIndex = 0;
            this.saveCurrentFlowchart();
        }

        this.updateOrientationButtonLabels();
        this.updateTogglePlaceholdersLabels();
        this.updateArrangementButtonLabels();
        this.applyMobileViewState();

        // The Notes section is what opens first, on every screen size.
        this.openNotesPanel();

        // Re-render on real window resizes and orientation changes so the SVG's
        // viewBox/width/height actually track the container's new size - otherwise the
        // chart stays pinned to whatever size it was first drawn at, leaving a stale
        // border/gap once the window or device orientation actually changes.
        let resizeRenderTimer = null;
        let lastRenderWidth = window.innerWidth;
        const rerenderForResize = () => {
            if (this.rootData) {
                this.renderFlowchart(this.rootData);
            }
            if (this.nodeBeingEdited) {
                this.positionNodeEditPopupForMobile();
            }
        };
        window.addEventListener('resize', () => {
            // Ignore height-only changes (e.g. the on-screen keyboard opening/closing);
            // only width changes indicate an actual window resize or orientation change.
            const widthChanged = window.innerWidth !== lastRenderWidth;
            if (!widthChanged && window.visualViewport) return;
            lastRenderWidth = window.innerWidth;
            clearTimeout(resizeRenderTimer);
            resizeRenderTimer = setTimeout(rerenderForResize, 150);
        });
        window.addEventListener('orientationchange', () => {
            lastRenderWidth = window.innerWidth;
            clearTimeout(resizeRenderTimer);
            resizeRenderTimer = setTimeout(rerenderForResize, 250);
        });

        this.setupNodeImagePaste();

        // Keyboard shortcuts for undo/redo and delete
        document.addEventListener('keydown', (e) => {
            // Handle Delete key always (even when an input is focused) to remove selected node
            if (e.key === 'Delete' || e.key === 'Del') {
                if (this.selectedNode) {
                    e.preventDefault();
                    this.deleteNode(this.selectedNode);
                    this.deselectNode();
                }
                return;
            }

            // Escape closes the node edit popup (even while the text input is focused).
            if (e.key === 'Escape' || e.key === 'Esc') {
                if (this.nodeBeingEdited) {
                    e.preventDefault();
                    this.hideNodeEditPopup(true);
                }
                return;
            }

            // Ignore other shortcuts if focus is in an input/textarea, or in a
            // contenteditable element (the CKEditor-based Notes editor).
            const tag = document.activeElement.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement.isContentEditable) return;

            if (e.ctrlKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
                e.preventDefault();
                this.undo();
            } else if (e.ctrlKey && e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
                e.preventDefault();
                this.redo();
            }
        });

        // Add event listeners for connection move buttons
        this.moveLeftBtn.addEventListener('click', () => this.moveSelectedConnection(-this.connectionMoveStep));
        this.moveRightBtn.addEventListener('click', () => this.moveSelectedConnection(this.connectionMoveStep));
        this.deleteConnectionBtn.addEventListener('click', () => this.deleteSelectedConnection());
    }

    // Load flowchart list from localStorage
    loadFlowchartList() {
        const saved = localStorage.getItem('flowchart-list');
        if (saved) {
            try {
                this.flowchartList = JSON.parse(saved);
                // Ensure each entry has a title and data
                this.flowchartList = this.flowchartList.filter(item => item && item.data);
                // The saved list holds small picture references (see
                // saveFlowchartList); put back any picture already known this session.
                if (this._imageCache) {
                    this.flowchartList.forEach((it) => { it.data = this.rehydrateImagesInDataString(it.data, this._imageCache); });
                }
            } catch (e) {
                this.flowchartList = [];
            }
        } else {
            this.flowchartList = [];
        }
    }

    // Where the pictures live on this device. localStorage holds only about 5 MB
    // in total (less on some phones), and a handful of photos and drawings
    // inside the flowchart list blew through it - "setting the value of
    // flowchart-list exceeded the quota". So the list saved to localStorage has
    // each picture swapped for a small "@img:<hash>" reference (the same form
    // Cloud Sync uses), and the pictures themselves are kept in IndexedDB, which
    // has room for far more. In memory a flowchart still holds its real pictures.
    openImageDb() {
        if (this._imageDbPromise) return this._imageDbPromise;
        this._imageDbPromise = new Promise((resolve) => {
            if (!window.indexedDB) { resolve(null); return; }
            try {
                const req = indexedDB.open('flowchart-images', 1);
                req.onupgradeneeded = () => req.result.createObjectStore('images');
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
                req.onblocked = () => resolve(null);
            } catch (err) {
                resolve(null);
            }
        });
        return this._imageDbPromise;
    }

    async imageDbPutMany(map) {
        const db = await this.openImageDb();
        if (!db) return false;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('images', 'readwrite');
                const store = tx.objectStore('images');
                Object.keys(map).forEach(hash => store.put(map[hash], hash));
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
                tx.onabort = () => resolve(false);
            } catch (err) {
                resolve(false);
            }
        });
    }

    async imageDbGetMany(hashes) {
        const found = {};
        const db = await this.openImageDb();
        if (!db || hashes.length === 0) return found;
        return new Promise((resolve) => {
            const finish = () => {
                if (!this._imageCache) this._imageCache = {};
                Object.assign(this._imageCache, found);
                resolve(found);
            };
            try {
                const tx = db.transaction('images', 'readonly');
                const store = tx.objectStore('images');
                hashes.forEach((hash) => {
                    const req = store.get(hash);
                    req.onsuccess = () => { if (typeof req.result === 'string') found[hash] = req.result; };
                });
                tx.oncomplete = finish;
                tx.onerror = finish;
                tx.onabort = finish;
            } catch (err) {
                resolve(found);
            }
        });
    }

    // Fills every flowchart's pictures in from this device's image store - called
    // once at start-up so the whole list behaves exactly as it did when the
    // pictures were kept in the list itself (exports, cloud pushes, switching).
    async rehydrateAllFromImageDb() {
        const all = new Set();
        this.flowchartList.forEach(it => this.findImageRefsInDataString(it.data).forEach(h => all.add(h)));
        if (all.size === 0) return;
        const found = await this.imageDbGetMany(Array.from(all));
        this.flowchartList.forEach((it) => { it.data = this.rehydrateImagesInDataString(it.data, found); });
    }

    handleStorageFull() {
        if (this._storageFullShown) return;
        this._storageFullShown = true;
        this.showNotification('This browser is out of storage space, so recent changes may not be saved on this device. Delete large pictures or old flowcharts to free some up.');
    }

    // Save flowchart list to localStorage (pictures go to IndexedDB - see above)
    saveFlowchartList() {
        this._saveSeq = (this._saveSeq || 0) + 1;
        const seq = this._saveSeq;
        if (!this._imageDbKnown) this._imageDbKnown = new Set();
        const images = {};
        // Pictures are taken out of each flowchart's text before it's stored -
        // worked out again only for flowcharts whose text has changed.
        if (!this._stripCache) this._stripCache = new WeakMap();
        const slim = this.flowchartList.map((item) => {
            const data = item.data || '';
            let hit = this._stripCache.get(item);
            if (!hit || hit.data !== data) {
                hit = { data, ...this.stripImagesFromDataString(data) };
                this._stripCache.set(item, hit);
            }
            Object.assign(images, hit.imageMap);
            return Object.assign({}, item, { data: hit.stripped });
        });
        if (!this._imageCache) this._imageCache = {};
        Object.assign(this._imageCache, images);
        const json = JSON.stringify(slim);
        const fresh = {};
        let anyFresh = false;
        Object.keys(images).forEach((hash) => {
            if (!this._imageDbKnown.has(hash)) { fresh[hash] = images[hash]; anyFresh = true; }
        });
        const commit = () => {
            try {
                localStorage.setItem('flowchart-list', json);
            } catch (err) {
                console.error('Could not save the flowchart list:', err);
                this.handleStorageFull(err);
            }
        };
        if (!anyFresh) { commit(); return; }
        // New pictures are written first, then the list that points at them.
        this.imageDbPutMany(fresh).then((ok) => {
            if (seq !== this._saveSeq) return; // a newer save has taken over
            if (ok) {
                Object.keys(fresh).forEach(h => this._imageDbKnown.add(h));
                commit();
            } else {
                // No IndexedDB here - keep the pictures in the list itself, as before.
                try {
                    localStorage.setItem('flowchart-list', JSON.stringify(this.flowchartList));
                } catch (err) {
                    console.error('Could not save the flowchart list:', err);
                    this.handleStorageFull(err);
                }
            }
        });
    }

    getPreferredFlowchartIndex() {
        if (!Array.isArray(this.flowchartList) || this.flowchartList.length === 0) {
            return 0;
        }

        const savedIndex = Number(localStorage.getItem('flowchart-last-index'));
        if (Number.isInteger(savedIndex) && savedIndex >= 0 && savedIndex < this.flowchartList.length) {
            return savedIndex;
        }

        return 0;
    }

    saveActiveFlowchartIndex() {
        if (this.currentSlotIndex !== null && this.currentSlotIndex >= 0) {
            localStorage.setItem('flowchart-last-index', String(this.currentSlotIndex));
        }
    }

    // Save current flowchart to the list
    // Notes typed in the last moment, not yet taken as HTML (see the editors'
    // change handler), are taken now.
    flushNotesEditors() {
        let any = false;
        try { (this.getAllNotesEditors ? this.getAllNotesEditors() : []).forEach((ed) => { if (ed && ed._flushNotes && ed._flushNotes()) any = true; }); } catch (e) { /* nothing to take */ }
        return any;
    }

    saveCurrentFlowchart() {
        this.flushNotesEditors();
        // Recover from null index if we have a list
        if (this.currentSlotIndex === null) {
            if (this.flowchartList.length > 0) {
                this.currentSlotIndex = this.flowchartList.length - 1;
            } else {
                return;
            }
        }
        const data = this.exportAsJSON();
        if (this.currentSlotIndex < this.flowchartList.length) {
            this.flowchartList[this.currentSlotIndex].data = data;
        } else {
            // If index is out of bounds, add a new entry
            this.flowchartList.push({
                title: `Flowchart ${this.flowchartList.length + 1}`,
                data: data
            });
            this.currentSlotIndex = this.flowchartList.length - 1;
        }
        this.saveFlowchartList();
        this.saveActiveFlowchartIndex();
    }

    // Autosave wrapper - call after any edit. The save itself runs a moment
    // later (and once for a burst of changes): saving goes through every
    // flowchart and writes them all to storage, which on a big account froze
    // each click for a few hundred milliseconds before anything showed.
    // Leaving the page, opening another flowchart or syncing saves first
    // (autosaveNow).
    autosave() {
        this._autosaveDue = true;
        if (this._applyingRemote) this._autosaveRemote = true;
        clearTimeout(this._autosaveTimer);
        this._autosaveTimer = setTimeout(() => this.autosaveNow(), 250);
    }

    autosaveNow() {
        clearTimeout(this._autosaveTimer);
        this._autosaveTimer = null;
        if (!this._autosaveDue) return;
        this._autosaveDue = false;
        const remote = this._autosaveRemote || this._applyingRemote;
        this._autosaveRemote = false;
        this.saveCurrentFlowchart();
        this.saveGlobalNotesTabs();
        if (!remote) this.scheduleCloudPush();
    }

    // Fast, non-cryptographic hash (djb2) used only to de-duplicate identical
    // image/drawing blobs before upload - collisions are irrelevant here since the
    // worst case is just an unnecessary re-upload, never a security concern.
    hashImageString(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) {
            h = ((h << 5) + h + str.charCodeAt(i)) | 0;
        }
        return (h >>> 0).toString(36);
    }

    // Every embedded image/drawing (_nodePhotoUrl on a node, or a notesDrawings/
    // notesImages entry's dataUrl) is a JSON string value starting with "data:" -
    // base64 never contains a quote or backslash, so the whole quoted value can be
    // found and swapped for a small "@img:<hash>" reference directly in the raw
    // JSON text, without parsing/rebuilding the tree. Returns the stripped string
    // plus a { hash: rawDataUrl } map of everything it found.
    stripImagesFromDataString(dataStr) {
        const imageMap = {};
        if (!dataStr) return { stripped: dataStr, imageMap };
        const stripped = dataStr.replace(/"data:[^"]*"/g, (match) => {
            const raw = match.slice(1, -1);
            const hash = this.hashImageString(raw);
            imageMap[hash] = raw;
            return `"@img:${hash}"`;
        });
        return { stripped, imageMap };
    }

    // Reverses stripImagesFromDataString: swaps each "@img:<hash>" reference back
    // for its real data URL, using whatever's in resolvedMap. A hash with no entry
    // (couldn't be fetched) is left as-is rather than corrupting the JSON - better a
    // missing image than a broken flowchart load.
    rehydrateImagesInDataString(dataStr, resolvedMap) {
        if (!dataStr) return dataStr;
        return dataStr.replace(/"@img:([a-z0-9]+)"/g, (match, hash) => {
            const raw = resolvedMap[hash];
            return raw === undefined ? match : JSON.stringify(raw);
        });
    }

    // All the distinct image hashes referenced (as "@img:<hash>") in one flowchart's
    // serialized data string - used to know what to fetch when actually loading it.
    findImageRefsInDataString(dataStr) {
        const hashes = new Set();
        if (!dataStr) return hashes;
        const re = /"@img:([a-z0-9]+)"/g;
        let m;
        while ((m = re.exec(dataStr))) hashes.add(m[1]);
        return hashes;
    }

    // Fetches and substitutes back in whichever images/drawings a single
    // flowchart's data string references, so they're only ever pulled down when
    // that flowchart is actually about to be viewed - not for every other saved
    // flowchart just because the sync row happened to include them too. Hashes
    // already confirmed present on the server (self._uploadedImageHashes) are
    // marked so a later push never needlessly re-uploads what was just downloaded.
    async rehydrateFlowchartImages(index) {
        const item = this.flowchartList[index];
        if (!item || !item.data) return;
        let hashes = Array.from(this.findImageRefsInDataString(item.data));
        if (hashes.length === 0) return;
        // This device's own picture store first.
        const local = await this.imageDbGetMany(hashes);
        if (Object.keys(local).length) {
            item.data = this.rehydrateImagesInDataString(item.data, local);
            hashes = Array.from(this.findImageRefsInDataString(item.data));
            if (hashes.length === 0) return;
        }
        // A shared flowchart's pictures are kept with it (sharing.js).
        if (item.share && typeof this.fetchShareImages === 'function') {
            try {
                const got = await this.fetchShareImages(item, hashes);
                item.data = this.rehydrateImagesInDataString(item.data, got);
            } catch (err) {
                console.error('Failed to fetch shared images/drawings:', err);
            }
            return;
        }
        // Anything still missing has to come from the cloud, if connected.
        if (!(this.cloudApiKey && this.cloudProjectUrl && this.cloudSyncId)) return;
        if (!this._uploadedImageHashes) this._uploadedImageHashes = new Set();
        const prefix = `${this.cloudSyncId}::img::`;
        try {
            const idsFilter = hashes.map(h => encodeURIComponent(prefix + h)).join(',');
            const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=in.(${idsFilter})&select=id,data`, {
                headers: {
                    'apikey': this.cloudApiKey,
                    'Authorization': `Bearer ${this.cloudBearer()}`,
                    'Accept': 'application/json'
                }
            });
            if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
            const rows = await res.json();
            const resolvedMap = {};
            rows.forEach(row => {
                if (!row.id.startsWith(prefix)) return;
                const hash = row.id.slice(prefix.length);
                if (row.data && typeof row.data.dataUrl === 'string') {
                    resolvedMap[hash] = row.data.dataUrl;
                    this._uploadedImageHashes.add(hash);
                }
            });
            item.data = this.rehydrateImagesInDataString(item.data, resolvedMap);
        } catch (err) {
            console.error('Failed to fetch synced images/drawings:', err);
        }
    }

    // ===== CLOUD SYNC (Supabase) =====
    // Free Postgres-backed key/value storage via Supabase's auto-generated REST
    // API (PostgREST). No login flow for the app itself (just a project URL and
    // anon/public API key pasted once). The main flowchart list (text/structure
    // only - see below) is one row in a `flowchart_sync` table keyed by a Sync ID.
    // Each distinct image/drawing is its own separate row, keyed by a content hash
    // (see stripImagesFromDataString) - so pasting one photo uploads it exactly
    // once no matter how many times the flowchart is edited afterward, instead of
    // re-uploading every embedded image's bytes on every single autosave. Pulling
    // a flowchart likewise only fetches the specific images it actually references,
    // and only once it's actually being opened. Last-write-wins by timestamp.
    setupCloudSync() {
        this.CLOUD_TABLE = 'flowchart_sync';
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && this.cloudApiKey && this.cloudProjectUrl && this.cloudSyncId) this.cloudPull();
        });
        if (this.cloudApiKey && this.cloudProjectUrl && this.cloudSyncId) {
            this.updateCloudSyncStatus('idle');
            this.startCloudPolling();
            // Pick up anything saved from another device shortly after boot.
            setTimeout(() => this.cloudPull(), 800);
            // Fill in the storage bar next to the sync status once things have
            // settled, then keep it current - only while the exact size is
            // available, since the estimate means reading every row.
            setTimeout(() => this.refreshCloudUsage(false), 3000);
            setInterval(() => {
                if (!document.hidden && this._cloudUsage && this._cloudUsage.exact) this.refreshCloudUsage(false);
            }, 10 * 60 * 1000 + 5000);
        }
    }

    startCloudPolling() {
        clearInterval(this._cloudPollTimer);
        this._cloudPollTimer = setInterval(() => {
            if (!document.hidden) this.cloudPull();
        }, 8000);
    }

    scheduleCloudPush() {
        // Shared flowcharts sync on their own (sharing.js), signed in or not.
        if (typeof this.scheduleSharePush === 'function') this.scheduleSharePush();
        if (!this.cloudApiKey || !this.cloudProjectUrl || !this.cloudSyncId) return;
        clearTimeout(this._cloudPushTimer);
        this._cloudPushTimer = setTimeout(() => this.cloudPush(), 2000);
    }

    setCloudPopupStatus(text, isError = false) {
        if (!this.cloudSyncPopupStatus) return;
        this.cloudSyncPopupStatus.textContent = text || '';
        this.cloudSyncPopupStatus.style.color = isError ? '#ff8a80' : '#4cd9a8';
    }

    updateCloudSyncStatus(state, message) {
        const badge = this.cloudSyncStatusBadge;
        if (!badge) return;
        if (!this.cloudApiKey || !this.cloudProjectUrl || !this.cloudSyncId) {
            badge.style.display = 'none';
            return;
        }
        badge.style.display = 'flex';
        const label = this.cloudSyncStatusText || badge;
        if (state === 'syncing') label.textContent = '☁ Syncing...';
        // With when changes last went up or came down (not just a check that
        // found nothing new): the time today, else the date and time.
        else if (state === 'synced') {
            const at = Number(localStorage.getItem('cloud-last-change-sync')) || 0;
            let when = '';
            if (at) {
                const d = new Date(at);
                const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                when = d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${hm}`;
            }
            label.textContent = `☁ Synced${when ? ' ' + when : ''}`;
            label.title = (at ? `Changes last synced ${new Date(at).toLocaleString()}` : 'Synced') + (window.APP_VERSION ? ` - app version ${window.APP_VERSION}` : '');
        }
        else if (state === 'error') label.textContent = `☁ Sync error${message ? ': ' + message : ''}`;
        else label.textContent = '☁ Cloud sync on';
    }

    // ===== The project connection =====
    // The Project URL and public key come from what was typed in the Cloud Sync menu
    // (or from cloud-config.js); the Sync ID names the set of rows this device uses.
    getCloudConfig() {
        const cfg = window.CLOUD_CONFIG || {};
        const url = String(cfg.url || localStorage.getItem('cloud-sync-project-url') || '').trim().replace(/\/+$/, '');
        const key = String(cfg.anonKey || localStorage.getItem('cloud-sync-api-key') || '').trim();
        return { url, key };
    }

    // Cloud Sync talks to the project with its public (anon) key - no sign-in.
    cloudBearer() {
        return this.cloudApiKey;
    }

    showCloudSyncPopup() {
        if (!this.cloudSyncPopup) return;
        this.cloudSyncUrlInput.value = this.cloudProjectUrl || '';
        this.cloudSyncKeyInput.value = this.cloudApiKey || '';
        this.cloudSyncBinInput.value = this.cloudSyncId || '';
        this.setCloudPopupStatus(this.cloudApiKey && this.cloudProjectUrl && this.cloudSyncId ? 'Connected.' : '');
        this.cloudSyncPopup.style.display = 'block';
        this.refreshCloudUsage(false);
    }

    // How much of the Supabase free tier's database (500 MB) is used. If the
    // one-off get_db_size() function has been added in Supabase (see the SQL shown
    // in the popup), the database is asked for its real size - everything in it,
    // and cheap to ask. Without it the API key can't see sizes, so this falls back
    // to adding up the size of every row's stored JSON in this app's table: an
    // estimate (Postgres also keeps indexes and overhead), and it has to read all
    // the rows, so it's re-measured at most every 10 minutes unless Refresh is
    // pressed.
    async refreshCloudUsage(force) {
        const box = this.cloudUsageBox;
        if (!box) return;
        if (!this.cloudApiKey || !this.cloudProjectUrl || !this.cloudSyncId) {
            box.style.display = 'none';
            return;
        }
        const QUOTA_BYTES = 500 * 1024 * 1024;
        const textEl = document.getElementById('cloud-usage-text');
        const barEl = document.getElementById('cloud-usage-bar');
        const noteEl = document.getElementById('cloud-usage-note');
        const refreshBtn = document.getElementById('cloud-usage-refresh-btn');
        const fmt = (bytes) => bytes >= 1024 * 1024 * 1024 ? (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
            : bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB'
            : Math.max(1, Math.round(bytes / 1024)) + ' KB';
        const sqlHelp = document.getElementById('cloud-usage-sql');
        const show = (bytes, rows, at, exact) => {
            const pct = Math.min(100, bytes / QUOTA_BYTES * 100);
            barEl.style.width = Math.max(pct, bytes > 0 ? 1 : 0) + '%';
            barEl.style.background = pct >= 90 ? '#d9362b' : pct >= 70 ? '#e8a317' : '#00a67e';
            textEl.textContent = `${fmt(bytes)} of ${fmt(QUOTA_BYTES)} (${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%)`;
            const when = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            noteEl.textContent = exact
                ? `Exact size of the whole database, measured ${when}. Free plan limit.`
                : `Estimate from this app's ${rows} stored item${rows === 1 ? '' : 's'} only, measured ${when}. Free plan limit.`;
            if (sqlHelp) sqlHelp.style.display = exact ? 'none' : 'block';
            const mini = this.cloudUsageMini;
            const miniFill = document.getElementById('cloud-usage-mini-fill');
            if (mini && miniFill) {
                mini.style.display = 'block';
                miniFill.style.width = Math.max(pct, bytes > 0 ? 3 : 0) + '%';
                miniFill.style.background = barEl.style.background;
                mini.title = `Cloud storage: ${textEl.textContent}${exact ? '' : ' (estimate)'} - click for details`;
            }
        };
        box.style.display = 'block';
        const last = this._cloudUsage;
        if (!force && last && Date.now() - last.at < 10 * 60 * 1000) {
            show(last.bytes, last.rows, last.at, last.exact);
            return;
        }
        if (this._cloudUsageBusy) return;
        this._cloudUsageBusy = true;
        refreshBtn.disabled = true;
        textEl.textContent = 'Measuring...';
        try {
            // The exact size, if the database has the helper function.
            try {
                const rpc = await fetch(`${this.cloudProjectUrl}/rest/v1/rpc/get_db_size`, {
                    method: 'POST',
                    headers: this.cloudHeaders({ 'Content-Type': 'application/json', 'Accept': 'application/json' }),
                    body: '{}'
                });
                if (rpc.ok) {
                    const size = Number(await rpc.json());
                    if (Number.isFinite(size) && size >= 0) {
                        this._cloudUsage = { bytes: size, rows: 0, at: Date.now(), exact: true };
                        show(size, 0, this._cloudUsage.at, true);
                        return;
                    }
                }
            } catch (err) { /* no helper function - estimate below */ }

            let bytes = 0;
            let rows = 0;
            const PAGE = 40;
            for (let offset = 0; ; offset += PAGE) {
                const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?select=id,data&order=id&limit=${PAGE}&offset=${offset}`, {
                    headers: this.cloudHeaders({ 'Accept': 'application/json' })
                });
                if (!res.ok) throw new Error(`Supabase API error ${res.status}`);
                const page = await res.json();
                page.forEach((row) => {
                    bytes += (row.id || '').length + JSON.stringify(row.data === undefined ? null : row.data).length + 32;
                });
                rows += page.length;
                if (page.length < PAGE) break;
            }
            this._cloudUsage = { bytes, rows, at: Date.now(), exact: false };
            show(bytes, rows, this._cloudUsage.at, false);
        } catch (err) {
            console.error('Could not measure cloud storage:', err);
            textEl.textContent = 'Couldn\'t measure';
            noteEl.textContent = 'Check the connection and press Refresh.';
        } finally {
            this._cloudUsageBusy = false;
            refreshBtn.disabled = false;
        }
    }

    saveCloudSyncSettings() {
        const url = (this.cloudSyncUrlInput.value || '').trim().replace(/\/+$/, '');
        const key = (this.cloudSyncKeyInput.value || '').trim();
        const syncId = (this.cloudSyncBinInput.value || '').trim();
        if (!url || !key || !syncId) {
            this.setCloudPopupStatus('Enter the Project URL, API key, and a Sync ID (or click "Create New Sync").', true);
            return;
        }
        // A different Sync ID than this device was last synced with: forget the old
        // one's sync bookmarks so nothing is mistaken for already-synced.
        if (this.cloudSyncId && this.cloudSyncId !== syncId) {
            ['cloud-sync-known-remote-at', 'flowchart-global-notes-known-remote-at', 'flowchart-global-notes-base',
                'flowchart-global-notes-media-base', 'flowchart-notes-bases', 'cloud-sync-base-list'].forEach(k => localStorage.removeItem(k));
            this._lastPushedDataJson = null;
            this._lastPushedViewKey = null;
            this._uploadedImageHashes = new Set();
        }
        // A different Sync ID than this device was last synced with: forget the old
        // one's sync bookmarks so nothing is mistaken for already-synced.
        if (this.cloudSyncId && this.cloudSyncId !== syncId) {
            ['cloud-sync-known-remote-at', 'flowchart-global-notes-known-remote-at', 'flowchart-global-notes-base',
                'flowchart-global-notes-media-base', 'flowchart-notes-bases', 'cloud-sync-base-list'].forEach(k => localStorage.removeItem(k));
            this._lastPushedDataJson = null;
            this._lastPushedViewKey = null;
            this._uploadedImageHashes = new Set();
        }
        this.cloudProjectUrl = url;
        this.cloudApiKey = key;
        this.cloudSyncId = syncId;
        localStorage.setItem('cloud-sync-project-url', url);
        localStorage.setItem('cloud-sync-api-key', key);
        localStorage.setItem('cloud-sync-id', syncId);
        this.setCloudPopupStatus('Connected. Syncing...');
        this.startCloudPolling();

        // Race the sync against a timeout so the popup always resolves to something
        // concrete - "Synced", a specific error, or "taking longer than expected" -
        // instead of sitting on "Syncing..." forever if a request stalls.
        const timeout = new Promise(resolve => setTimeout(() => resolve('timeout'), 15000));
        Promise.race([
            this.cloudPull().then(() => this.cloudPush()),
            timeout
        ]).then((result) => {
            if (result === 'timeout') {
                this.setCloudPopupStatus('Still trying to reach Supabase - check your connection and try again.', true);
            } else if (result) {
                this.setCloudPopupStatus('Synced!');
            } else {
                this.setCloudPopupStatus('Connected, but the last sync failed - double check the URL, key, and Sync ID.', true);
            }
        });
    }

    disconnectCloudSync() {
        this.cloudProjectUrl = '';
        this.cloudApiKey = '';
        this.cloudSyncId = '';
        localStorage.removeItem('cloud-sync-project-url');
        localStorage.removeItem('cloud-sync-api-key');
        localStorage.removeItem('cloud-sync-id');
        localStorage.removeItem('cloud-sync-known-remote-at');
        localStorage.removeItem('flowchart-global-notes-known-remote-at');
        localStorage.removeItem('flowchart-global-notes-base');
        localStorage.removeItem('flowchart-global-notes-media-base');
        localStorage.removeItem('flowchart-notes-bases');
        localStorage.removeItem('cloud-sync-base-list');
        clearTimeout(this._cloudPushTimer);
        clearInterval(this._cloudPollTimer);
        this._cloudPollTimer = null;
        this._cloudUsage = null;
        if (this.cloudUsageMini) this.cloudUsageMini.style.display = 'none';
        if (this.cloudSyncUrlInput) this.cloudSyncUrlInput.value = '';
        if (this.cloudSyncKeyInput) this.cloudSyncKeyInput.value = '';
        if (this.cloudSyncBinInput) this.cloudSyncBinInput.value = '';
        this.setCloudPopupStatus('Disconnected.');
        this.updateCloudSyncStatus('idle');
    }

    async createCloudBin() {
        const url = (this.cloudSyncUrlInput.value || '').trim().replace(/\/+$/, '');
        const key = (this.cloudSyncKeyInput.value || '').trim();
        if (!url || !key) {
            this.setCloudPopupStatus('Enter the Project URL and API key first.', true);
            return;
        }
        this.setCloudPopupStatus('Creating sync row...');
        try {
            const newId = (crypto.randomUUID && crypto.randomUUID()) ||
                `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const updatedAt = Date.now();
            const res = await fetch(`${url}/rest/v1/${this.CLOUD_TABLE}`, {
                method: 'POST',
                headers: {
                    'apikey': key,
                    'Authorization': `Bearer ${key}`,
                    'Content-Type': 'application/json',
                    'Prefer': 'return=minimal'
                },
                body: JSON.stringify([{ id: newId, updated_at: updatedAt, data: { flowchartList: this.flowchartList } }])
            });
            if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
            this.cloudSyncBinInput.value = newId;
            this.setCloudPopupStatus('Sync row created! Click "Save & Sync Now" to connect.');
        } catch (err) {
            console.error('Create sync row failed:', err);
            this.setCloudPopupStatus('Failed to create sync row: ' + err.message, true);
        }
    }

    async cloudPush() {
        this.autosaveNow();
        if (!this.cloudApiKey || !this.cloudProjectUrl || !this.cloudSyncId) return false;
        if (this._cloudSyncInFlight) {
            this._cloudPushTimer = setTimeout(() => this.cloudPush(), 1500);
            return false;
        }
        this._cloudSyncInFlight = true;
        this.updateCloudSyncStatus('syncing');
        try {
            // Never write over the cloud blindly: first pull in and merge whatever
            // other devices have pushed since we last looked, so this device's
            // (possibly stale) copy builds on theirs instead of replacing it.
            try {
                await this.pullGlobalNotes();
            } catch (err) {
                console.error('Global notes pull failed:', err);
            }
            if (!(await this.cloudPullMain())) return false;

            if (!this._uploadedImageHashes) this._uploadedImageHashes = new Set();

            // Strip every embedded image/drawing out of each flowchart's data string
            // before touching the network at all - the main row's payload is then
            // just text/structure, typically tiny regardless of how many photos or
            // drawings are attached anywhere in the flowchart list.
            const newImageMap = {};
            const strippedList = this.cloudFlowcharts().map(item => {
                const { stripped, imageMap } = this.stripImagesFromDataString(item.data || '');
                Object.assign(newImageMap, imageMap);
                return { title: item.title, data: stripped };
            });

            // Never below the cloud's own timestamp, however far this device's clock is off.
            const updatedAt = Math.max(Date.now(), (Number(localStorage.getItem('cloud-sync-known-remote-at')) || 0) + 1);
            const dataJson = JSON.stringify({ flowchartList: strippedList });

            // Upload whichever images aren't yet confirmed present on the server -
            // each is its own tiny row, upserted by content hash, so re-encountering
            // one already uploaded (e.g. reusing the same photo in two nodes, or the
            // very common case of *nothing* image-related having changed at all)
            // costs nothing but a Set lookup, never a network request.
            const hashesToUpload = Object.keys(newImageMap).filter(h => !this._uploadedImageHashes.has(h));
            for (const hash of hashesToUpload) {
                const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}`, {
                    method: 'POST',
                    headers: {
                        'apikey': this.cloudApiKey,
                        'Authorization': `Bearer ${this.cloudBearer()}`,
                        'Content-Type': 'application/json',
                        'Prefer': 'resolution=merge-duplicates,return=minimal'
                    },
                    body: JSON.stringify([{
                        id: `${this.cloudSyncId}::img::${hash}`,
                        updated_at: Date.now(),
                        data: { dataUrl: newImageMap[hash] }
                    }])
                });
                if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
                this._uploadedImageHashes.add(hash);
            }

            await this.pushGlobalNotes();

            // Skip the main-row upload entirely if the (now image-free) payload is
            // identical to what was last pushed - the ~2s debounce can fire on
            // things like a blur event that didn't change any data.
            // (Nor when only this device's pan / zoom changed: that's not sent on its own.)
            const viewKey = this.cloudCompareKey(strippedList);
            if (dataJson === this._lastPushedDataJson || (this._lastPushedViewKey && viewKey === this._lastPushedViewKey)) {
                this._cloudSyncInFlight = false;
                this.updateCloudSyncStatus('synced');
                return true;
            }
            const serialized = JSON.stringify({ updated_at: updatedAt, data: { flowchartList: strippedList } });
            // With images no longer inlined here, this limit is now essentially just
            // a sanity check against runaway text content, not a real ceiling.
            if (serialized.length > 8000000) {
                this.updateCloudSyncStatus('error', 'data too large (>8MB) - remove some old flowcharts');
                this._cloudSyncInFlight = false;
                return false;
            }
            // The first sync of each day keeps the copy about to be replaced (backups.js).
            if (typeof this.ensureServerBackup === 'function') await this.ensureServerBackup();
            // Compare-and-swap: only replace the row if it still has the timestamp we
            // just merged against. If another device pushed in the meantime, nothing
            // is written - the retry below merges their change in first.
            const knownAt = Number(localStorage.getItem('cloud-sync-known-remote-at')) || 0;
            const swapFilter = knownAt ? `&updated_at=eq.${knownAt}` : '';
            const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${encodeURIComponent(this.cloudSyncId)}${swapFilter}`, {
                method: 'PATCH',
                headers: {
                    'apikey': this.cloudApiKey,
                    'Authorization': `Bearer ${this.cloudBearer()}`,
                    'Content-Type': 'application/json',
                    'Prefer': 'return=representation'
                },
                body: serialized
            });
            if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
            if (knownAt) {
                const written = await res.json();
                if (!Array.isArray(written) || written.length === 0) {
                    this._cloudPushTimer = setTimeout(() => this.cloudPush(), 300);
                    return false;
                }
            }
            localStorage.setItem('cloud-sync-known-remote-at', String(updatedAt));
            this.saveSyncBase(strippedList);
            this._syncedThisSession = true;
            this.saveNotesBasesFromList(this.flowchartList);
            this._lastPushedDataJson = dataJson;
            this._lastPushedViewKey = viewKey;
            // (Only when it's different from what went up last - a reload sends it
            // again without anything having changed.)
            let h = 0;
            for (let i = 0; i < dataJson.length; i++) h = (h * 31 + dataJson.charCodeAt(i)) | 0;
            const sig = `${dataJson.length}:${h}`;
            if (localStorage.getItem('cloud-last-pushed-sig') !== sig) {
                localStorage.setItem('cloud-last-pushed-sig', sig);
                localStorage.setItem('cloud-last-change-sync', String(Date.now()));
            }
            this.updateCloudSyncStatus('synced');
            return true;
        } catch (err) {
            console.error('Cloud push failed:', err);
            this.updateCloudSyncStatus('error', err.message);
            return false;
        } finally {
            this._cloudSyncInFlight = false;
        }
    }

    async cloudPull() {
        this.autosaveNow();
        if (!this.cloudApiKey || !this.cloudProjectUrl || !this.cloudSyncId) return false;
        if (this._cloudSyncInFlight) return false;
        this._cloudSyncInFlight = true;
        try {
            try {
                await this.pullGlobalNotes();
            } catch (err) {
                console.error('Global notes pull failed:', err);
            }
            return await this.cloudPullMain();
        } finally {
            this._cloudSyncInFlight = false;
        }
    }

    // The flowchart list half of a pull. Callers hold _cloudSyncInFlight (see
    // cloudPull and cloudPush) - cloudPush runs this before writing, so a push
    // always starts from the merged result of whatever other devices did first.
    async cloudPullMain() {
        try {
            // Two-step check: first ask for just updated_at (a few bytes) rather than
            // the full row. Every poll used to download the entire data blob - drawings
            // included - just to see if anything had changed, even though almost every
            // poll finds nothing new. Only fetching the (potentially multi-MB) `data`
            // column once we already know the remote copy is actually newer cuts
            // routine idle-tab bandwidth by roughly the size of that blob, every cycle.
            const headRes = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${encodeURIComponent(this.cloudSyncId)}&select=updated_at`, {
                headers: {
                    'apikey': this.cloudApiKey,
                    'Authorization': `Bearer ${this.cloudBearer()}`,
                    'Accept': 'application/json'
                }
            });
            if (!headRes.ok) throw new Error(`Supabase API error ${headRes.status}: ${await headRes.text()}`);
            const headRows = await headRes.json();
            const headRow = headRows && headRows[0];
            if (!headRow) {
                throw new Error('sync row not found - check the Sync ID');
            }
            const remoteUpdatedAt = Number(headRow.updated_at) || 0;
            // Without the saved copy of what the cloud held last time (cleared storage,
            // a first sign-in), "already seen" can't be trusted: always merge first.
            const knownRemoteAt = (this.loadSyncBase() || this._syncedThisSession) ? (Number(localStorage.getItem('cloud-sync-known-remote-at')) || 0) : 0;

            if (remoteUpdatedAt > knownRemoteAt) {
                const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${encodeURIComponent(this.cloudSyncId)}&select=updated_at,data`, {
                    headers: {
                        'apikey': this.cloudApiKey,
                        'Authorization': `Bearer ${this.cloudBearer()}`,
                        'Accept': 'application/json'
                    }
                });
                if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
                const rows = await res.json();
                const row = rows && rows[0];
                const remoteList = row && row.data && row.data.flowchartList;
                if (Array.isArray(remoteList)) {
                    // rankSession is intentionally ephemeral (see the Pugh ranking
                    // mode block comment) - never written to flowchartList.data, so
                    // it doesn't survive re-parsing that JSON. That's fine for a
                    // genuine slot switch, but this reload targets the *same*
                    // flowchart the person may currently be mid-ranking - without
                    // carrying these over, the periodic background poll (every 8s,
                    // see startCloudPolling) would silently reset an in-progress
                    // ranking back to its fresh "everything tied" starting state
                    // right under the person's feet, so the very next round they
                    // ran would have nothing to compare against and settle
                    // everyone into one group - i.e. everyone scoring 1st.
                    const oldRankSessions = {};
                    if (this.pughMatrix && Array.isArray(this.pughMatrix.criteria)) {
                        this.pughMatrix.criteria.forEach(c => {
                            if (c.rankSession) oldRankSessions[c.id] = c.rankSession;
                        });
                    }

                    // Applying a remote update reloads the flowchart, which closes
                    // the left panel - reopen Notes afterwards if that's where the
                    // person was (e.g. the Notes-first start on a phone).
                    const wasInNotes = this._leftPanelMode === 'notes' && this._notesTabActive;
                    // (And the place the note was scrolled to, put back after: it used to
                    // jump to the top of the note each time a sync came in.)
                    const keepPlace = wasInNotes ? this.captureNotesPlace() : null;

                    // Snapshot the open flowchart so its live state counts as this
                    // device's copy.
                    this.saveCurrentFlowchart();
                    const currentItem = this.flowchartList[this.currentSlotIndex];
                    const currentTitle = currentItem ? currentItem.title : null;
                    const currentBefore = currentItem ? this.stripImagesFromDataString(currentItem.data || '').stripped : null;

                    // Without a record of what the cloud held at the last sync (the
                    // first sync after this was added), a flowchart that's only on this
                    // device can't be told apart from one deleted elsewhere, so ask.
                    const base = this.loadSyncBase();
                    let keepLocalOnly = true;
                    if (!base) {
                        const localOnlyItems = this.cloudFlowcharts().filter(local =>
                            !remoteList.some(r => r.title === local.title)
                        );
                        if (localOnlyItems.length > 0) {
                            const plural = localOnlyItems.length > 1;
                            const names = localOnlyItems.map(i => `"${i.title}"`).join(', ');
                            keepLocalOnly = confirm(
                                `${localOnlyItems.length} flowchart${plural ? 's' : ''} on this device ` +
                                `${plural ? "aren't" : "isn't"} in the cloud list yet: ${names}.\n\n` +
                                `Click OK to add ${plural ? 'them' : 'it'} to the cloud, or Cancel to discard ` +
                                `${plural ? 'them' : 'it'} and use the cloud's list instead.`
                            );
                        }
                    }

                    // Whatever was changed here since the last sync is merged with the
                    // cloud's copy (three-way: what the cloud held then, this device
                    // now, the cloud now) instead of the cloud's list replacing it.
                    const merged = this.mergeFlowchartLists(base, this.cloudFlowcharts(), remoteList, { keepLocalOnly });
                    this.saveNotesBasesFromList(remoteList);
                    this.saveSyncBase(remoteList);
                    this._syncedThisSession = true;

                    this._applyingRemote = true;
                    this.flowchartList = this.withSharedFlowcharts(merged.list);
                    this._lastPushedDataJson = JSON.stringify({ flowchartList: remoteList.map(i => ({ title: i.title, data: i.data })) });
                    this._lastPushedViewKey = this.cloudCompareKey(remoteList);
                    this.saveFlowchartList();
                    localStorage.setItem('cloud-sync-known-remote-at', String(remoteUpdatedAt));
                    // If this device's own changes were merged in, the cloud row doesn't
                    // have them yet - push right away so they aren't at risk of being
                    // "lost" again by the very next poll before a routine autosave
                    // would otherwise push them.
                    if (merged.changedFromRemote) this.scheduleCloudPush();
                    // Stay on the same flowchart even if the list order changed.
                    let keepIndex = currentTitle === null ? -1 : this.flowchartList.findIndex(i => i.title === currentTitle);
                    if (keepIndex !== -1) this.currentSlotIndex = keepIndex;
                    else if (this.currentSlotIndex === null || this.currentSlotIndex >= this.flowchartList.length) this.currentSlotIndex = 0;
                    // Nothing about the open flowchart changed (the cloud's edits were
                    // to other flowcharts): leave what's on screen alone.
                    const currentAfter = keepIndex !== -1 ? this.stripImagesFromDataString(this.flowchartList[keepIndex].data || '').stripped : null;
                    const openChartUnchanged = keepIndex !== -1 && (currentAfter === currentBefore ||
                        FlowchartMerge.canon(currentAfter) === FlowchartMerge.canon(currentBefore));
                    // Only fetch the images/drawings actually referenced by the
                    // flowchart about to be opened - the rest of the list may
                    // reference plenty more, but there's no reason to pull those
                    // bytes down until (if ever) that other flowchart is opened too.
                    if (openChartUnchanged) {
                        this.saveActiveFlowchartIndex();
                    } else {
                        // The notes as they were when this sync took its copy of them.
                        const tabsOf = (data) => { try { const p = JSON.parse(data || '{}'); return Array.isArray(p.notesTabs) ? p.notesTabs : []; } catch (e) { return []; } };
                        const snapTabs = currentItem ? tabsOf(currentItem.data) : [];
                        await this.rehydrateFlowchartImages(this.currentSlotIndex);
                        // Typed while the pictures were fetched: merged in now, not lost
                        // when the flowchart is loaded again from the merged copy.
                        try {
                            this.flushNotesEditors();
                            const item = this.flowchartList[this.currentSlotIndex];
                            const p = item && JSON.parse(item.data || '{}');
                            let touched = false;
                            if (p && Array.isArray(p.notesTabs)) {
                                (this.notesTabs || []).forEach((live) => {
                                    const snap = snapTabs.find(t => t && t.id === live.id);
                                    const into = p.notesTabs.find(t => t && t.id === live.id);
                                    if (!snap || !into || live.content === snap.content) return;
                                    into.content = NotesMerge.mergeHtml(snap.content || '', live.content || '', into.content || '');
                                    touched = true;
                                });
                            }
                            if (touched) { item.data = JSON.stringify(p, null, 2); this.saveFlowchartList(); this.scheduleCloudPush(); }
                        } catch (err) { console.error('Keeping notes typed during a sync:', err); }
                        this.loadFlowchartFromList(this.currentSlotIndex);
                    }

                    if (Object.keys(oldRankSessions).length > 0 && this.pughMatrix && Array.isArray(this.pughMatrix.criteria)) {
                        this.pughMatrix.criteria.forEach(c => {
                            if (oldRankSessions[c.id] && !c.rankSession) c.rankSession = oldRankSessions[c.id];
                        });
                        this.renderPughPanel();
                    }

                    this._applyingRemote = false;
                    if (wasInNotes && !openChartUnchanged) { this.openNotesPanel(); this.reapplyNotesPlace(keepPlace); }
                    localStorage.setItem('cloud-last-change-sync', String(Date.now()));
                    // Said only when what's open changed (a change to other flowcharts
                    // is taken quietly), and logged with which parts changed.
                    try {
                        const pa = JSON.parse(currentBefore || '{}'), pb = JSON.parse(currentAfter || '{}');
                        const diff = Object.keys(Object.assign({}, pa, pb)).filter(k => JSON.stringify(pa[k]) !== JSON.stringify(pb[k]));
                        if (window.flowchartActionLog && window.flowchartActionLog.log) window.flowchartActionLog.log('sync', 'pulled from the cloud: ' + (openChartUnchanged ? 'open chart unchanged' : 'open chart changed in ' + (diff.join(', ') || '?')));
                    } catch (err) { /* the log is optional */ }
                    if (!openChartUnchanged) this.showNotification('Synced latest changes from another device.');
                }
            }
            this.updateCloudSyncStatus('synced');
            return true;
        } catch (err) {
            console.error('Cloud pull failed:', err);
            this.updateCloudSyncStatus('error', err.message);
            return false;
        }
    }

    // ----- Merging the flowchart list (see FlowchartMerge) -----
    // `cloud-sync-base-list` is the list as the cloud last held it (image-free, so
    // small) - the common ancestor for the three-way merge.
    // Flowcharts shared with other people (sharing.js) sync through rows of their
    // own, so the account's own list row leaves them out...
    ownFlowcharts() {
        return this.flowchartList.filter(item => !(item && item.share));
    }

    // What the account's list row holds: the own flowcharts, less any set to
    // "don't sync to the cloud" (localOnly - see localfolder.js).
    cloudFlowcharts() {
        return this.ownFlowcharts().filter(item => !(item && item.localOnly));
    }

    // ...and they're put back where they were after that list is merged (a
    // cloud-free one wins over a same-titled flowchart from the cloud).
    withSharedFlowcharts(ownList) {
        const kept = this.flowchartList.filter(item => item && item.localOnly && !item.share);
        const list = ownList.filter(o => !kept.some(k => k.title === o.title));
        this.flowchartList.forEach((item, i) => {
            if (item && (item.share || kept.includes(item))) list.splice(Math.min(i, list.length), 0, item);
        });
        // Per-device storage choices (localfolder.js) stay with their flowchart.
        list.forEach((item) => {
            const was = this.flowchartList.find(o => o && o.title === item.title);
            if (was && was !== item && was.noFolder && !item.noFolder) item.noFolder = true;
        });
        // Titles must stay unique (flowcharts are matched by title).
        list.forEach((item) => {
            if (item.share && ownList.some(o => o.title === item.title)) {
                let n = 1;
                const t = () => (n === 1 ? `${item.share.title} (shared)` : `${item.share.title} (shared ${n})`);
                while (list.some(o => o !== item && o.title === t())) n++;
                item.title = t();
            }
        });
        return list;
    }

    loadSyncBase() {
        try {
            const v = JSON.parse(localStorage.getItem('cloud-sync-base-list') || 'null');
            return Array.isArray(v) ? v : null;
        } catch (err) {
            return null;
        }
    }

    saveSyncBase(list) {
        try {
            localStorage.setItem('cloud-sync-base-list', JSON.stringify((list || []).map(i => ({ title: i.title, data: i.data }))));
        } catch (err) {
            // Storage full: without a base the next sync still merges, just without
            // being able to tell a deletion from something never added.
            try { localStorage.removeItem('cloud-sync-base-list'); } catch (e) { /* ignore */ }
        }
    }

    // The list as compared for "anything new to send?": without each flowchart's pan
    // and zoom (its "transform"), which is this device's own view and never taken
    // from another device (mergeData's localKeys). Counting it made two open devices
    // push to each other for ever: each kept its own view when merging the other's
    // copy, so its list always differed from the cloud's, so it pushed, so the other
    // pulled ("Synced latest changes from another device"), reloaded and did the same.
    cloudCompareKey(list) {
        return JSON.stringify((list || []).map(i => ({
            title: i && i.title,
            data: FlowchartMerge.canon(String((i && i.data) || '')),
        })));
    }

    // Flowcharts are matched by title. One added here or there is kept; one removed
    // on a side is dropped only if the other side left it untouched; the rest are
    // merged flowchart by flowchart (mergeFlowchartItem). Returns the new list and
    // whether it differs from the cloud's (i.e. has something to push).
    mergeFlowchartLists(baseList, localList, remoteList, { keepLocalOnly = true } = {}) {
        const hasBase = Array.isArray(baseList);
        const toMap = (list) => {
            const m = new Map();
            (list || []).forEach((it) => { if (it && typeof it.title === 'string' && !m.has(it.title)) m.set(it.title, it); });
            return m;
        };
        const B = toMap(baseList);
        const L = toMap(localList);
        const R = toMap(remoteList);

        // Compare without the (large) embedded pictures: their hashes stand in for them.
        const localImages = {};
        const localStripped = new Map();
        L.forEach((it, title) => {
            const { stripped, imageMap } = this.stripImagesFromDataString(it.data || '');
            Object.assign(localImages, imageMap);
            localStripped.set(title, stripped);
        });
        const changedSinceBase = (title, data) => !B.has(title) || FlowchartMerge.canon(B.get(title).data || '') !== FlowchartMerge.canon(data);

        const final = new Set();
        new Set([...B.keys(), ...L.keys(), ...R.keys()]).forEach((title) => {
            const inB = B.has(title);
            const inL = L.has(title);
            const inR = R.has(title);
            if (inL && inR) final.add(title);
            else if (inL) {
                if (!hasBase) { if (keepLocalOnly) final.add(title); }
                else if (!inB || changedSinceBase(title, localStripped.get(title))) final.add(title);
            } else if (inR) {
                if (!hasBase || !inB || changedSinceBase(title, R.get(title).data || '')) final.add(title);
            }
        });

        const notesBases = this.loadJSONFromStorage('flowchart-notes-bases', {});
        const order = FlowchartMerge.mergeOrder([...B.keys()], [...L.keys()], [...R.keys()], final);
        const list = order.map((title) => {
            if (L.has(title) && R.has(title)) {
                return this.mergeFlowchartItem(B.get(title), L.get(title), localStripped.get(title), R.get(title), localImages, notesBases[title]);
            }
            if (L.has(title)) return L.get(title);
            return { title, data: R.get(title).data };
        });

        // Compared by what counts as an edit (FlowchartMerge.canon), not byte for byte.
        const canonList = (items, strip) => JSON.stringify(items.map(i => ({
            title: i.title,
            data: FlowchartMerge.canon(strip ? this.stripImagesFromDataString(i.data || '').stripped : (i.data || ''))
        })));
        return { list, changedFromRemote: canonList(list, true) !== canonList(remoteList || [], false) };
    }

    // One flowchart present on both sides. localStripped is localItem's data with
    // pictures swapped for their hashes, like the cloud's copy.
    mergeFlowchartItem(baseItem, localItem, localStripped, remoteItem, localImages, baseNotesTabs) {
        const remoteData = remoteItem.data || '';
        const baseData = baseItem ? (baseItem.data || '') : null;
        const cLocal = FlowchartMerge.canon(localStripped);
        const cRemote = FlowchartMerge.canon(remoteData);
        if (localStripped === remoteData || cLocal === cRemote) return localItem;
        if (baseData !== null && cLocal === FlowchartMerge.canon(baseData)) {
            // Nothing edited here: take the cloud's copy, keeping this device's own view.
            try {
                const l = JSON.parse(localStripped);
                const r = JSON.parse(remoteData);
                if (isPlainObjectForMerge(l) && isPlainObjectForMerge(r) && l.transform !== undefined) {
                    r.transform = l.transform;
                    return { title: remoteItem.title, data: JSON.stringify(r, null, 2) };
                }
            } catch (err) { /* fall through to the cloud's copy as it is */ }
            return { title: remoteItem.title, data: remoteData };
        }
        if (baseData !== null && cRemote === FlowchartMerge.canon(baseData)) return localItem; // nothing changed in the cloud
        try {
            const local = JSON.parse(localStripped);
            const remote = JSON.parse(remoteData);
            const baseObj = baseData !== null ? JSON.parse(baseData) : null;
            if (!isPlainObjectForMerge(local) || !isPlainObjectForMerge(remote)) throw new Error('not an object');
            const skipKeys = ['notesTabs', 'activeNotesTabId', 'notesPinned', 'notesDrawings', 'notesImages'];
            let mergedObj;
            if (isPlainObjectForMerge(baseObj)) {
                mergedObj = FlowchartMerge.mergeData(baseObj, local, remote, { skipKeys, localKeys: ['transform'] });
            } else {
                // No record of what the cloud held at the last sync (this device never
                // synced this flowchart - a new sign-in, an old computer coming back):
                // nothing says this device's copy is the newer one, and it is far more
                // likely the older. So both copies' additions are kept, but wherever
                // the two disagree the CLOUD's version stands - an out-of-date device
                // can no longer overwrite the others' newer work.
                mergedObj = FlowchartMerge.mergeData(null, remote, local, { skipKeys: [], localKeys: [] });
                skipKeys.forEach((k) => {
                    const v = remote[k] !== undefined ? remote[k] : local[k];
                    if (v !== undefined) mergedObj[k] = JSON.parse(JSON.stringify(v)); else delete mergedObj[k];
                });
                if (local.transform !== undefined) mergedObj.transform = local.transform;
            }
            // Notes text has its own, finer merge.
            let item = this.mergeFlowchartNotes({ title: remoteItem.title, data: JSON.stringify(mergedObj, null, 2) }, localItem, baseNotesTabs);
            // Put back the pictures this device already has in full.
            item = { title: item.title, data: this.rehydrateImagesInDataString(item.data, localImages) };
            return item;
        } catch (err) {
            console.error('Could not merge flowchart "' + remoteItem.title + '", keeping the cloud copy (plus notes):', err);
            return this.mergeFlowchartNotes(remoteItem, localItem, baseNotesTabs);
        }
    }

    // ----- Per-flowchart notes merging (see NotesMerge) -----
    // `flowchart-notes-bases` remembers, per flowchart title, the notes tabs as
    // the cloud last held them - the common ancestor for the three-way merge.
    parseFlowchartData(item) {
        try {
            const parsed = JSON.parse(item.data || '');
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (err) {
            return null;
        }
    }

    saveNotesBasesFromList(list) {
        const bases = {};
        (list || []).forEach(item => {
            const parsed = this.parseFlowchartData(item);
            if (parsed && Array.isArray(parsed.notesTabs)) bases[item.title] = parsed.notesTabs;
        });
        try {
            localStorage.setItem('flowchart-notes-bases', JSON.stringify(bases));
        } catch (err) { /* storage full - next sync just merges without a base */ }
    }

    // Returns remoteItem with its notes tabs (and the images/drawings they
    // reference) merged with this device's copy; everything else about the
    // flowchart stays as the cloud has it.
    mergeFlowchartNotes(remoteItem, localItem, baseTabs) {
        const remote = this.parseFlowchartData(remoteItem);
        const local = this.parseFlowchartData(localItem);
        if (!remote || !local || !Array.isArray(local.notesTabs) || !Array.isArray(remote.notesTabs)) return remoteItem;
        const localJson = JSON.stringify(local.notesTabs);
        if (Array.isArray(baseTabs) && JSON.stringify(baseTabs) === localJson) return remoteItem; // nothing edited here
        if (localJson === JSON.stringify(remote.notesTabs)) return remoteItem;
        const { tabs } = NotesMerge.mergeTabs(Array.isArray(baseTabs) ? baseTabs : null, local.notesTabs, remote.notesTabs, () => this.nextNotesId('tab'));
        if (tabs.length === 0) return remoteItem;
        remote.notesTabs = tabs;
        if (!tabs.some(t => t.id === remote.activeNotesTabId)) remote.activeNotesTabId = tabs[0].id;
        ['notesDrawings', 'notesImages'].forEach((key) => {
            if (local[key] && typeof local[key] === 'object') {
                remote[key] = Object.assign({}, local[key], remote[key] || {});
            }
        });
        return { title: remoteItem.title, data: JSON.stringify(remote) };
    }

    // ===== Global notes cloud sync =====
    // Global notes tabs (shared across every flowchart) aren't part of any
    // flowchart's own data, so they never rode along in flowchartList. They get
    // their own row in the same table, `<syncId>::globalnotes`, with the same
    // last-write-wins-by-timestamp model as everything else. When both sides
    // have unsynced changes, tabs are merged by tab id (the newer side wins a
    // shared tab, tabs only one side has are kept) instead of one side's whole
    // set overwriting the other's.
    globalNotesRowId() {
        return `${this.cloudSyncId}::globalnotes`;
    }

    // What global notes' drawings/images look like in the cloud row: just
    // { id: { t: type, h: content hash } }, sorted so two copies compare equal.
    // The pictures themselves are separate `<syncId>::img::<hash>` rows (the same
    // ones flowchart images use), uploaded once and fetched only when missing.
    globalMediaManifest() {
        const out = {};
        [['drawing', this.globalNotesMedia.drawings], ['image', this.globalNotesMedia.images]].forEach(([type, map]) => {
            Object.keys(map).sort().forEach((id) => {
                const src = map[id] && map[id].dataUrl;
                if (typeof src === 'string' && src) out[id] = { t: type, h: this.hashImageString(src) };
            });
        });
        return out;
    }

    async uploadImageRow(hash, dataUrl) {
        const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}`, {
            method: 'POST',
            headers: this.cloudHeaders({
                'Content-Type': 'application/json',
                'Prefer': 'resolution=merge-duplicates,return=minimal'
            }),
            body: JSON.stringify([{ id: `${this.cloudSyncId}::img::${hash}`, updated_at: Date.now(), data: { dataUrl } }])
        });
        if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
    }

    // { hash: dataUrl } for whichever of these hashes the cloud has.
    async fetchImageRows(hashes) {
        const out = {};
        if (hashes.length === 0) return out;
        const prefix = `${this.cloudSyncId}::img::`;
        const idsFilter = hashes.map(h => encodeURIComponent(prefix + h)).join(',');
        const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=in.(${idsFilter})&select=id,data`, {
            headers: this.cloudHeaders({ 'Accept': 'application/json' })
        });
        if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
        (await res.json()).forEach((row) => {
            if (row.id.startsWith(prefix) && row.data && typeof row.data.dataUrl === 'string') {
                out[row.id.slice(prefix.length)] = row.data.dataUrl;
            }
        });
        return out;
    }

    cloudHeaders(extra) {
        return Object.assign({
            'apikey': this.cloudApiKey,
            'Authorization': `Bearer ${this.cloudBearer()}`
        }, extra || {});
    }

    // Pushes global notes only when they differ from what the cloud last held (the
    // base), and never blindly: it first merges whatever another device has pushed
    // since, then writes with a compare-and-swap on the row's timestamp, so two
    // devices pushing at once can't overwrite each other - the loser re-merges
    // and tries again.
    async pushGlobalNotes() {
        const rowId = encodeURIComponent(this.globalNotesRowId());
        for (let attempt = 0; attempt < 3; attempt++) {
            const tabs = this.globalNotesTabs;
            const json = JSON.stringify(tabs);
            const base = this.loadJSONFromStorage('flowchart-global-notes-base', null);
            const manifest = this.globalMediaManifest();
            const manifestJson = JSON.stringify(manifest);
            const mediaBase = this.loadJSONFromStorage('flowchart-global-notes-media-base', null);
            const mediaSame = manifestJson === JSON.stringify(mediaBase || {});
            if (Array.isArray(base) && JSON.stringify(base) === json && mediaSame) return;
            const pristine = tabs.length === 1 && !tabs[0].content;
            if (!Array.isArray(base) && pristine && Object.keys(manifest).length === 0) return;

            const headRes = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${rowId}&select=updated_at`, {
                headers: this.cloudHeaders({ 'Accept': 'application/json' })
            });
            if (!headRes.ok) throw new Error(`Supabase API error ${headRes.status}: ${await headRes.text()}`);
            const headRow = (await headRes.json())[0];
            const knownTs = Number(localStorage.getItem('flowchart-global-notes-known-remote-at')) || 0;

            if (headRow && (Number(headRow.updated_at) || 0) !== knownTs) {
                // Someone pushed since we last looked - merge theirs in, then re-check.
                await this.pullGlobalNotes();
                const nowKnown = Number(localStorage.getItem('flowchart-global-notes-known-remote-at')) || 0;
                if (nowKnown !== (Number(headRow.updated_at) || 0)) {
                    this.scheduleCloudPush();
                    return;
                }
                continue;
            }

            // Pictures first, so no other device ever sees a reference it can't fetch.
            if (!this._uploadedImageHashes) this._uploadedImageHashes = new Set();
            for (const id of Object.keys(manifest)) {
                const { t, h } = manifest[id];
                if (this._uploadedImageHashes.has(h)) continue;
                await this.uploadImageRow(h, this.getNotesMediaMap(t, 'global')[id].dataUrl);
                this._uploadedImageHashes.add(h);
            }

            const ts = Math.max(Date.now(), knownTs + 1);
            let res;
            if (!headRow) {
                res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}`, {
                    method: 'POST',
                    headers: this.cloudHeaders({
                        'Content-Type': 'application/json',
                        'Prefer': 'return=minimal'
                    }),
                    body: JSON.stringify([{ id: this.globalNotesRowId(), updated_at: ts, data: { tabs, media: manifest } }])
                });
                // Another device created the row first - go round again and merge.
                if (res.status === 409) continue;
            } else {
                res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${rowId}&updated_at=eq.${knownTs}`, {
                    method: 'PATCH',
                    headers: this.cloudHeaders({
                        'Content-Type': 'application/json',
                        'Prefer': 'return=representation'
                    }),
                    body: JSON.stringify({ updated_at: ts, data: { tabs, media: manifest } })
                });
            }
            if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
            if (headRow) {
                const written = await res.json();
                if (!Array.isArray(written) || written.length === 0) continue; // lost the race
            }
            localStorage.setItem('flowchart-global-notes-base', json);
            localStorage.setItem('flowchart-global-notes-media-base', manifestJson);
            localStorage.setItem('flowchart-global-notes-known-remote-at', String(ts));
            return;
        }
        this.scheduleCloudPush();
    }

    async pullGlobalNotes() {
        const id = encodeURIComponent(this.globalNotesRowId());
        const headRes = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${id}&select=updated_at`, {
            headers: this.cloudHeaders({ 'Accept': 'application/json' })
        });
        if (!headRes.ok) throw new Error(`Supabase API error ${headRes.status}: ${await headRes.text()}`);
        const headRow = (await headRes.json())[0];
        if (!headRow) return;
        const remoteTs = Number(headRow.updated_at) || 0;
        const knownTs = Number(localStorage.getItem('flowchart-global-notes-known-remote-at')) || 0;
        if (remoteTs === knownTs) return;

        const res = await fetch(`${this.cloudProjectUrl}/rest/v1/${this.CLOUD_TABLE}?id=eq.${id}&select=updated_at,data`, {
            headers: this.cloudHeaders({ 'Accept': 'application/json' })
        });
        if (!res.ok) throw new Error(`Supabase API error ${res.status}: ${await res.text()}`);
        const row = (await res.json())[0];
        const rawRemoteTabs = row && row.data && row.data.tabs;
        if (!Array.isArray(rawRemoteTabs) || rawRemoteTabs.length === 0) return;
        const remoteTabs = this.sanitizeNotesTabs(rawRemoteTabs);

        // Don't swap the text out while the person is actively typing in it (the next
        // poll retries); if the note is merely open/focused, it's updated in place.
        const typingNow = Date.now() - (this._lastNotesTypingAt || 0) < 3000;
        if (this._activeNotesScope === 'global' && this.notesEditor && this.notesEditor.ui.focusTracker.isFocused && typingNow) return;

        // Drawings/images: ones the other device added come across, one this
        // device changed itself is kept, anything else takes the cloud's picture.
        // Fetched before anything is applied, so a failed download retries next poll.
        const remoteManifest = (row.data.media && typeof row.data.media === 'object') ? row.data.media : {};
        const mediaBase = this.loadJSONFromStorage('flowchart-global-notes-media-base', null) || {};
        const localManifest = this.globalMediaManifest();
        const wanted = {};
        Object.keys(remoteManifest).forEach((id) => {
            const r = remoteManifest[id];
            if (!r || (r.t !== 'drawing' && r.t !== 'image') || typeof r.h !== 'string') return;
            const l = localManifest[id];
            if (l && l.h === r.h) return;
            if (l && !(mediaBase[id] && mediaBase[id].h === l.h)) return; // edited here since the last sync
            wanted[id] = r;
        });
        const missingHashes = Array.from(new Set(Object.values(wanted).map(r => r.h)));
        const fetched = await this.fetchImageRows(missingHashes);
        let mediaChanged = false;
        Object.keys(wanted).forEach((id) => {
            const r = wanted[id];
            if (fetched[r.h] === undefined) return;
            this.getNotesMediaMap(r.t, 'global')[id] = { dataUrl: fetched[r.h] };
            if (!this._uploadedImageHashes) this._uploadedImageHashes = new Set();
            this._uploadedImageHashes.add(r.h);
            mediaChanged = true;
        });
        if (mediaChanged) this.saveGlobalNotesMedia();
        localStorage.setItem('flowchart-global-notes-media-base', JSON.stringify(remoteManifest));

        // Three-way merge: what the cloud held last time we synced (base), what
        // this device has now, and what the cloud holds now. A device that never
        // changed a note adopts the cloud's version; one that did keeps its edits
        // alongside whatever the other device changed - an old copy can never
        // wipe out newer text.
        const localTabs = this.globalNotesTabs;
        const localPristine = localTabs.length === 1 && !localTabs[0].content;
        const base = this.loadJSONFromStorage('flowchart-global-notes-base', null);
        let merged;
        if (localPristine && !Array.isArray(base)) {
            merged = remoteTabs;
        } else {
            merged = NotesMerge.mergeTabs(Array.isArray(base) ? base : null, localTabs, remoteTabs, () => this.nextNotesId('tab')).tabs;
            if (merged.length === 0) merged = remoteTabs;
            merged = this.sanitizeNotesTabs(merged);
        }
        const remoteJson = JSON.stringify(remoteTabs);

        this._applyingRemoteGlobalNotes = true;
        try {
            this.globalNotesTabs = merged;
            if (!merged.some(t => t.id === this.activeGlobalNotesTabId)) this.activeGlobalNotesTabId = merged[0].id;
            this._globalNotesJson = JSON.stringify(merged);
            this.saveGlobalNotesTabs();
        } finally {
            this._applyingRemoteGlobalNotes = false;
        }
        localStorage.setItem('flowchart-global-notes-base', remoteJson);
        localStorage.setItem('flowchart-global-notes-known-remote-at', String(remoteTs));

        // Every open global note's editor (not just the visible one) is brought up
        // to date; the stored content is left as the merge produced it, so this
        // isn't mistaken for a local edit and bounced back.
        this._applyingRemoteGlobalNotes = true;
        try {
            this.refreshEmbeddedEditors();
        } finally {
            this._applyingRemoteGlobalNotes = false;
        }
        // A global note that was merged away entirely, or its sibling whose id changed.
        if (this._activeNotesScope === 'global') this.showEmbeddedEditor('global', this.getActiveNotesTab().id);
        // Nothing of this device's own was merged in: whatever shape the editor
        // normalized the HTML to is the baseline, so that isn't pushed back as an edit.
        if (JSON.stringify(merged) === remoteJson) {
            localStorage.setItem('flowchart-global-notes-base', JSON.stringify(this.globalNotesTabs));
        }
        this.renderNotesTabBar();
        if (this._notesPaneEditors && this._notesPaneEditors.size) {
            merged.forEach(t => this.syncNotesPanesShowingTab('global', t.id, t.content));
        }
        // The merge brought in something the cloud doesn't have yet (this device's
        // own edits) - send it back.
        if (JSON.stringify(merged) !== remoteJson || JSON.stringify(this.globalMediaManifest()) !== JSON.stringify(remoteManifest)) this.scheduleCloudPush();
    }

    // Helper methods for leaf node and green node detection
    isLeafNode(node) {
        // A node is a leaf if it has no children AND no outgoing custom connections
        const hasChildren = node.children && node.children.length > 0;
        const hasOutgoingConnections = this.customConnections.some(conn => conn.source === node.data);
        return !hasChildren && !hasOutgoingConnections;
    }

    isGreenNode(node) {
        return this.isGreenNodeData(node.data);
    }

    // Same fallback rendering already relies on (d.data.color || '#00a67e') - a node
    // with no explicit color field at all (e.g. every node in the default new-flowchart
    // template) still renders green, so it needs to count as green here too. A strict
    // `=== '#00a67e'` check with no fallback was silently treating those nodes as
    // "not green" everywhere that mattered (Simplify? suffix, the Green button's
    // outline, and - most visibly - the Morph Matrix's green-children filter, which
    // excluded exactly the branch nodes in the starter template since they're the ones
    // that never got an explicit color written to them).
    isGreenNodeData(nodeData) {
        if (!nodeData) return false;
        return (nodeData.color || '#00a67e') === '#00a67e';
    }

    hasVisibleChildren(node) {
        return Boolean(
            node.data.children &&
            node.data.children.some(child => !this.isPlaceholderNodeData(child) && (child.name || '').trim())
        );
    }

    toggleNodeCollapse(d, keepSelection = false) {
        if (!d || !d.data || !d.data.children || d.data.children.length === 0) return;
        this.pushUndo();
        const nodeData = d.data;
        nodeData._collapsed = !Boolean(nodeData._collapsed);
        if (keepSelection) {
            // Used by the radial "F" button: re-render, then re-find and re-select the
            // same node (its d3.hierarchy wrapper is a new object after every render)
            // so the radial menu stays open and can be toggled again immediately,
            // instead of silently disappearing after one use.
            this.renderFlowchart(this.rootData);
            let found = null;
            d3.hierarchy(this.rootData).each(node => {
                if (node.data === nodeData) found = node;
            });
            this.selectedNode = found || null;
            this.refreshRadialButtons();
        } else {
            // Hide the radial add-buttons after a fold/unfold; they only reappear if the
            // node is clicked again.
            this.selectedNode = null;
            this.renderFlowchart(this.rootData);
        }
        this.autosave();
    }

    // Update all leaf node names with "(Simplify?)" suffix if they're green
    updateSimplifyPrefixes(node) {
        if (!node) return;
        
        // One "(Simplify?)" on a green leaf, none otherwise. Every copy already
        // there is taken off first (with any space or new line after it from
        // the edit box), so the suffix can't end up doubled.
        const SUFFIX_RUN = /(\s*\(Simplify\?\))+\s*$/;
        const name = String(node.data.name || '');
        const base = SUFFIX_RUN.test(name) ? name.replace(SUFFIX_RUN, '') : name;
        const want = (this.isGreenNode(node) && this.isLeafNode(node)) ? base + ' (Simplify?)' : base;
        if (want !== name) node.data.name = want;
        
        // Recursively process children
        if (node.children) {
            node.children.forEach(child => {
                this.updateSimplifyPrefixes(child);
            });
        }
    }

    showStoragePopup() {
        this.loadFlowchartList();
        this.storageSlots.innerHTML = '';
        
        // Display existing flowcharts
        if (this.flowchartList.length === 0) {
            const emptyMsg = document.createElement('div');
            emptyMsg.textContent = 'No flowcharts saved. Click "New Flowchart" to create one.';
            emptyMsg.style.padding = '20px';
            emptyMsg.style.textAlign = 'center';
            emptyMsg.style.color = '#9aa6b2';
            this.storageSlots.appendChild(emptyMsg);
        } else {
            this.flowchartList.forEach((item, index) => {
                const slot = document.createElement('div');
                slot.className = 'storage-slot';
                if (index === this.currentSlotIndex) {
                    slot.classList.add('active-slot');
                }
                
                const titleSpan = document.createElement('span');
                titleSpan.textContent = item.title || `Flowchart ${index + 1}`;
                titleSpan.style.flex = '1';
                titleSpan.style.padding = '4px 8px';
                
                const selectBtn = document.createElement('button');
                selectBtn.textContent = 'Select';
                selectBtn.style.padding = '4px 12px';
                selectBtn.style.background = '#e0f0ff';
                selectBtn.style.border = '1px solid #aaa';
                selectBtn.style.borderRadius = '4px';
                selectBtn.style.cursor = 'pointer';
                
                selectBtn.onclick = () => {
                    this.loadFlowchartFromList(index);
                    this.storagePopup.style.display = 'none';
                };
                
                const renameBtn = document.createElement('button');
                renameBtn.textContent = 'Rename';
                renameBtn.style.padding = '4px 12px';
                renameBtn.style.background = '#fff0d0';
                renameBtn.style.border = '1px solid #aaa';
                renameBtn.style.borderRadius = '4px';
                renameBtn.style.cursor = 'pointer';
                
                renameBtn.onclick = () => {
                    const newTitle = prompt('Enter new name:', item.share ? item.share.title : titleSpan.textContent);
                    if (newTitle && newTitle.trim()) {
                        if (item.share && this.renameSharedFlowchart(index, newTitle.trim())) {
                            this.showStoragePopup();
                            return;
                        }
                        this.flowchartList[index].title = newTitle.trim();
                        this.saveFlowchartList();
                        this.showStoragePopup();
                    }
                };
                
                const deleteBtn = document.createElement('button');
                deleteBtn.textContent = 'Delete';
                deleteBtn.style.padding = '4px 12px';
                deleteBtn.style.background = '#ffe0e0';
                deleteBtn.style.border = '1px solid #ffaaaa';
                deleteBtn.style.borderRadius = '4px';
                deleteBtn.style.cursor = 'pointer';
                
                deleteBtn.onclick = () => {
                    if (item.share) {
                        this.deleteSharedFlowchart(index);
                        return;
                    }
                    if (confirm(`Delete "${titleSpan.textContent}"?`)) {
                        this.flowchartList.splice(index, 1);
                        if (this.currentSlotIndex === index) {
                            this.currentSlotIndex = null;
                        } else if (this.currentSlotIndex > index) {
                            this.currentSlotIndex--;
                        }
                        this.saveFlowchartList();
                        this.showStoragePopup();
                        if (this.flowchartList.length === 0) {
                            this.gantt = null;
                            this.kanban = null;
                            this.boards = null; this.vmorphs = null;
                            this.criteria = [];
                            this.criteriaOptions = [];
                            this.fastNoteFavs = []; this.fastNoteLast = {};
                            this.events = [];
                            this.renderFlowchart(this.getSampleData());
                            this.currentSlotIndex = 0;
                            this.saveCurrentFlowchart();
                        } else if (this.currentSlotIndex === null) {
                            this.loadFlowchartFromList(0);
                        }
                    }
                };
                
                // Sharing (sharing.js): who it's shared with, and Manage access.
                const shareBtn = document.createElement('button');
                shareBtn.className = 'storage-share-btn';
                shareBtn.textContent = item.share ? (item.share.role === 'owner' ? '👥 Access' : '👥 Shared') : '👥 Share';
                shareBtn.title = item.share
                    ? (item.share.role === 'owner' ? 'Shared - manage who has access' : `Shared with you (${item.share.role === 'edit' ? 'can edit' : 'view only'})`)
                    : 'Share this flowchart with other people';
                shareBtn.onclick = () => this.openSharePanel(index);
                if (item.share) {
                    deleteBtn.textContent = item.share.role === 'owner' ? 'Delete' : 'Leave';
                    const badge = document.createElement('span');
                    badge.className = 'storage-share-badge';
                    badge.textContent = item.share.role === 'owner' ? 'shared' : (item.share.role === 'edit' ? 'shared with you' : 'view only');
                    titleSpan.appendChild(badge);
                }

                slot.appendChild(titleSpan);
                slot.appendChild(selectBtn);
                if (typeof this.openSharePanel === 'function') slot.appendChild(shareBtn);
                slot.appendChild(renameBtn);
                slot.appendChild(deleteBtn);
                this.storageSlots.appendChild(slot);
            });
        }
        
        this.storagePopup.style.display = 'block';
    }
    
    createNewFlowchart() {
        if (this.currentSlotIndex !== null && this.flowchartList[this.currentSlotIndex]) {
            this.saveCurrentFlowchart();
        }
        this.resetReflectionState();
        this.gantt = null;
        this.kanban = null;
        this.boards = null; this.vmorphs = null;
        this.criteria = [];
        this.criteriaOptions = [];
        this.fastNoteFavs = []; this.fastNoteLast = {};
        this.events = [];

        const defaultData = {
            name: "New Flowchart",
            color: '#00a67e',
            children: [
                { name: "Start", color: '#00a67e' }
            ]
        };
        
        this.flowchartList.push({
            title: `Flowchart ${this.flowchartList.length + 1}`,
            data: JSON.stringify({
                tree: defaultData,
                customConnections: [],
                orientation: 'TB',
                showPlaceholders: true
            })
        });
        
        this.currentSlotIndex = this.flowchartList.length - 1;
        this.saveFlowchartList();
        
        if (this.currentSlotIndex !== null && this.flowchartList[this.currentSlotIndex]) {
            this.saveCurrentFlowchart();
        }
        
        this.customConnections = [];
        this.rootData = defaultData;
        this.orientation = 'TB';
        this.showPlaceholders = true;
        this.transform = d3.zoomIdentity;
        this._zoomBehavior = null;
        this.updateOrientationButtonLabels();
        this.updateTogglePlaceholdersLabels();
        
        // fitView is required here, not just the transform reset above: renderFlowchart
        // otherwise calls syncTransform(), which reads whatever pan/zoom the *previous*
        // flowchart's still-on-screen SVG was left at and overwrites this reset with it -
        // so without this, a new flowchart silently opened wherever the last one had been
        // scrolled to, instead of centered on its own (tiny, single "Start" node) content.
        this.renderFlowchart(this.rootData, { fitView: true });
        this.currentSlotIndex = this.flowchartList.length - 1;
        this.saveCurrentFlowchart();
        
        this.storagePopup.style.display = 'none';
        this.showNotification('New flowchart created!');
    }
    
    loadFlowchartFromList(index, opts = {}) {
        if (index >= this.flowchartList.length) return;
        if (!this._applyingRemote) this.autosaveNow();

        // A flowchart pulled from cloud sync only has the *opened* slot's images
        // actually fetched (see cloudPull) - if this is some other slot that still
        // has unresolved "@img:<hash>" placeholders sitting in its data string,
        // fetch those first and then re-run this same load once they're back,
        // rather than rendering broken image references.
        const item0 = this.flowchartList[index];
        if (!this._imagesTried) this._imagesTried = new WeakSet();
        if (item0 && item0.data && /"@img:/.test(item0.data) && !this._imagesTried.has(item0)) {
            // Tried once per flowchart: if some picture can't be found anywhere,
            // load it without that picture rather than retrying forever.
            this._imagesTried.add(item0);
            this.rehydrateFlowchartImages(index).then(() => this.loadFlowchartFromList(index, opts));
            return;
        }
        
        // Applying an incoming remote pull (see cloudPull) always targets the *same*
        // slot index it just wrote into flowchartList - if that also happens to be
        // whatever this.currentSlotIndex already was (the common case: syncing
        // updates to the flowchart currently open), saving "current" here would
        // export the stale, not-yet-refreshed in-memory rootData right back over
        // the remote data that was just fetched, silently discarding the pull
        // (images included) before it's even read below.
        if (!this._applyingRemote && this.rootData && this.currentSlotIndex !== null && this.flowchartList[this.currentSlotIndex]) {
            this.saveCurrentFlowchart();
        }
        
        const item = this.flowchartList[index];
        if (!item || !item.data) return;
        
        this.resetReflectionState();
        try {
            const parsed = JSON.parse(item.data);
            if (parsed.tree) {
                if (this.rootData) this.pushUndo();
                this.orientation = parsed.orientation || 'TB';
                this.showPlaceholders = parsed.showPlaceholders !== false;
                this.updateTogglePlaceholdersLabels();
                const savedTransform = parsed.transform;
                const hasSavedTransform = savedTransform &&
                    typeof savedTransform.x === 'number' &&
                    typeof savedTransform.y === 'number' &&
                    typeof savedTransform.k === 'number';
                this.transform = hasSavedTransform
                    ? d3.zoomIdentity.translate(savedTransform.x, savedTransform.y).scale(savedTransform.k)
                    : d3.zoomIdentity;
                const renderOpts = hasSavedTransform ? { keepTransform: true } : { fitView: true };
                this._zoomBehavior = null;
                this.updateOrientationButtonLabels();
                
                let treeData = parsed.tree;
                if (this.isPlaceholderNodeData(treeData) || 
                    (treeData.name === '' && treeData.color === this.getPlaceholderColor() && treeData.children && treeData.children.length > 0)) {
                    this.rootData = treeData;
                } else {
                    this.rootData = this.wrapRootWithPlaceholder(treeData);
                    this.ensureRightmostPlaceholderNodes(this.rootData);
                }

                this.pughMatrices = this.sanitizePughMatrices(parsed.pughMatrices, parsed.pughMatrix);
                this.activePughMatrixId = (typeof parsed.activePughMatrixId === 'string' && this.pughMatrices.some(t => t.id === parsed.activePughMatrixId))
                    ? parsed.activePughMatrixId
                    : this.pughMatrices[0].id;
                this.morphMatrices = this.sanitizeMorphMatrices(parsed.morphMatrices, parsed.morphMatrix);
                this.activeMorphMatrixId = (typeof parsed.activeMorphMatrixId === 'string' && this.morphMatrices.some(t => t.id === parsed.activeMorphMatrixId))
                    ? parsed.activeMorphMatrixId
                    : this.morphMatrices[0].id;
                // rootData and morphMatrix were both just rebuilt fresh from this
                // flowchart's saved JSON, so any _morphNodeRefs left over from
                // whatever was open before are pointing at now-detached node objects
                // from the *previous* tree - relink them to the freshly-parsed nodes
                // (matched by name, same as when a row is first added) so
                // resyncMorphRows has something live to actually follow.
                this.relinkMorphNodeRefs();
                // This flowchart's Gantt chart (gantt.js), if it has one.
                this.gantt = typeof this.sanitizeGantt === 'function' ? this.sanitizeGantt(parsed.gantt) : (parsed.gantt || null);
                // ... and its Kanban board (kanban.js).
                this.kanban = typeof this.sanitizeKanban === 'function' ? this.sanitizeKanban(parsed.kanban) : (parsed.kanban || null);
                // ... its idea boards and visual morph matrix (ideaboard.js).
                this.boards = typeof this.sanitizeBoards === 'function' ? this.sanitizeBoards(parsed.boards) : (parsed.boards || null);
                // Its morph matrices (one, saved as vmorph, before there could be more).
                this.vmorphs = typeof this.sanitizeVMorphs === 'function' ? this.sanitizeVMorphs(parsed.vmorphs, parsed.vmorph) : (parsed.vmorphs || null);
                // ... and its criteria (criteria.js).
                this.criteria = typeof this.sanitizeCriteria === 'function' ? this.sanitizeCriteria(parsed.criteria) : [];
                this.criteriaOptions = typeof this.sanitizeCriteriaOptions === 'function' ? this.sanitizeCriteriaOptions(parsed.criteriaOptions) : [];
                this.fastNoteFavs = (Array.isArray(parsed.fastNoteFavs) ? parsed.fastNoteFavs : []).filter(x => x && typeof x.id === 'string' && typeof x.tab === 'string').map(x => (typeof x.view === 'string' && x.view ? { id: x.id, tab: x.tab, heading: typeof x.heading === 'string' ? x.heading : '', view: x.view } : { id: x.id, tab: x.tab, heading: typeof x.heading === 'string' ? x.heading : '' }));
                // The last tab/heading the quick note used, per view (fastnote.js).
                this.fastNoteLast = {};
                if (parsed.fastNoteLast && typeof parsed.fastNoteLast === 'object' && !Array.isArray(parsed.fastNoteLast)) {
                    Object.keys(parsed.fastNoteLast).forEach((k) => {
                        const v = parsed.fastNoteLast[k];
                        if (v && typeof v.tab === 'string' && typeof v.heading === 'string') {
                            this.fastNoteLast[k] = { tab: v.tab, heading: v.heading, at: Number(v.at) || 0 };
                            // The quick notes added last, one under the other (fastnote.js).
                            if (Array.isArray(v.lines)) Object.assign(this.fastNoteLast[k], { n: Number(v.n) || 0, lines: v.lines.filter(x => typeof x === 'string') });
                        }
                    });
                }
                this.events = typeof this.sanitizeEvents === 'function' ? this.sanitizeEvents(parsed.events) : [];
                // Legacy saves (from before Notes became a rich-text editor) store a
                // plain-text bullet/checklist format that never starts with "<" -
                // migrate those to HTML once on load; anything already HTML (or
                // empty) passes through untouched. Applied per-tab for the current
                // multi-tab save shape, or to the single older "globalNotes" string
                // (pre-Notes-tabs) as a fallback, wrapped into one tab.
                const migrateIfLegacy = (text) => (text && !/^\s*</.test(text)) ? this.migrateLegacyNotesToHtml(text) : (text || '');
                if (Array.isArray(parsed.notesTabs) && parsed.notesTabs.length > 0) {
                    const migratedTabs = parsed.notesTabs.map(t => ({
                        id: t && t.id,
                        name: t && t.name,
                        content: migrateIfLegacy((t && typeof t.content === 'string') ? t.content : ''),
                        log: t && t.log,
                    }));
                    this.notesTabs = this.sanitizeNotesTabs(migratedTabs);
                } else {
                    const rawNotes = (typeof parsed.globalNotes === 'string') ? parsed.globalNotes : '';
                    this.notesTabs = this.sanitizeNotesTabs(null, migrateIfLegacy(rawNotes));
                }
                this.activeNotesTabId = (typeof parsed.activeNotesTabId === 'string' && this.notesTabs.some(t => t.id === parsed.activeNotesTabId))
                    ? parsed.activeNotesTabId
                    : this.notesTabs[0].id;
                this.notesPinned = Array.isArray(parsed.notesPinned) ? parsed.notesPinned.filter(k => typeof k === 'string') : null;
                this.notesDrawings = (parsed.notesDrawings && typeof parsed.notesDrawings === 'object') ? parsed.notesDrawings : {};
                this.notesImages = (parsed.notesImages && typeof parsed.notesImages === 'object') ? parsed.notesImages : {};
                this.renderNotesPanel();
                
                if (parsed.customConnections) {
                    const nodeMap = new Map();
                    d3.hierarchy(this.rootData).each(d => nodeMap.set(d.data.name, d.data));
                    
                    // Links between nodes of different trees were taken out: none are loaded.
                    this.customConnections = [] || parsed.customConnections
                        .map(conn => {
                            const source = nodeMap.get(conn.source);
                            const target = nodeMap.get(conn.target);
                            if (source && target) {
                                return {
                                    source,
                                    target,
                                    _offset: conn._offset || 0
                                };
                            }
                            return null;
                        })
                        .filter(Boolean);
                }

                // deferRender (used for the very first load on a phone): everything
                // above - the flowchart's data and its Notes - is already in place,
                // but drawing a big chart takes seconds, so it waits until after the
                // Notes panel has had a chance to paint (see the constructor).
                // While Notes fills the phone's screen the chart isn't drawn at all (it's
                // out of sight, and a big one froze the page for seconds): it's drawn as
                // soon as Notes is left for it (updateNotesDocScrollMode), or by any render.
                if (opts.deferRender) {
                    this.rootData = this.wrapRootWithPlaceholder(this.rootData);
                    this._pendingPhoneRender = () => {
                        this._pendingPhoneRender = null;
                        if (this.currentSlotIndex === index && this.rootData) this.renderFlowchart(this.rootData, renderOpts);
                    };
                    requestAnimationFrame(() => setTimeout(() => {
                        if (this._pendingPhoneRender && !document.body.classList.contains('notes-doc-scroll')) this._pendingPhoneRender();
                    }, 0));
                } else {
                    this.renderFlowchart(this.rootData, renderOpts);
                }
                this.currentSlotIndex = index;
                this.saveCurrentFlowchart();
                this.autosave();
            }
        } catch (e) {
            console.error('Error loading saved flowchart:', e);
            alert('Failed to load saved flowchart');
        }
    }

    getSampleData() {
        return {
            name: "Root",
            children: [
                {
                    name: "Node A",
                    children: [
                        { name: "Node A1" },
                        { name: "Node A2" }
                    ]
                },
                {
                    name: "Node B",
                    children: [
                        { name: "Node B1" },
                        { name: "Node B2" }
                    ]
                }
            ]
        };
    }

    // Phone: dragging the chart up (the view moving up under the finger, as when
    // scrolling down a page) slides the top buttons out of the way; dragging back
    // down brings them back.
    // Only straight pans count - pinch-zooming and programmatic moves (Reset
    // View, centering on a node) just show them again.
    updateChartButtonsForPan(event) {
        const panel = this.flowchartPanel;
        if (!panel) return;
        const t = event.transform;
        const last = this._lastPanTransform;
        this._lastPanTransform = { y: t.y, k: t.k };
        const mobile = window.matchMedia('(max-width: 600px)').matches;
        if (!mobile || !event.sourceEvent || !last || last.k !== t.k) {
            this._panDelta = 0;
            if (!mobile || !event.sourceEvent) panel.classList.remove('chart-buttons-hidden');
            return;
        }
        const dy = t.y - last.y;
        // Direction flipped: start counting afresh.
        if (dy !== 0 && Math.sign(dy) !== Math.sign(this._panDelta || 0)) this._panDelta = 0;
        this._panDelta = (this._panDelta || 0) + dy;
        if (this._panDelta < -14) {
            panel.classList.add('chart-buttons-hidden');
            const dd = document.getElementById('hamburger-dropdown');
            const hb = document.getElementById('hamburger-menu');
            if (dd) dd.classList.remove('open');
            if (hb) hb.classList.remove('active');
        } else if (this._panDelta > 14) {
            panel.classList.remove('chart-buttons-hidden');
        }
    }

    setupZoom(svg, g) {
        if (!this._zoomBehavior) {
            this._zoomBehavior = d3.zoom()
                .scaleExtent([this.minZoom, this.maxZoom])
                .clickDistance(10)
                .on('start', (event) => {
                    // The edge nodes dock at doesn't move during a drag: measured once.
                    if (event.sourceEvent) this._panBound = this.orientation === 'LR' ? this.getStickyTopBound() : this.getStickyLeftBound();
                    // Real user gesture starting to pan/zoom while a node's text is being
                    // edited: save that edit instead of discarding it. Only fires once per
                    // gesture, before any 'zoom' ticks. The render is deferred (see below)
                    // so the SVG isn't torn down and rebuilt while this same gesture is
                    // still actively tracking - doing that mid-drag broke d3-zoom's pointer
                    // state and made the *next* pan jump. Wrapped in try/catch since an
                    // uncaught exception here would abort d3-zoom's own gesture setup
                    // partway through, freezing the drag entirely rather than just this save.
                    if (event.sourceEvent && this.nodeBeingEdited && !this._suppressPopupHide) {
                        try {
                            this.hideNodeEditPopup(true, true);
                        } catch (err) {
                            console.error('Error saving node edit at gesture start:', err);
                        }
                    }
                })
                .on('zoom', (event) => {
                    this.updateChartButtonsForPan(event);
                    this.transform = event.transform;
                    // A glide to a node (e.g. the notes' Flowchart button) can still be
                    // running on a chart the render has just replaced: the new one must
                    // know where the view went too, or the next drag starts from where
                    // it was and the view jumps back.
                    const curSvg = d3.select('#flowchart svg').node();
                    if (curSvg && curSvg.__zoom !== event.transform) curSvg.__zoom = event.transform;
                    const flowGroup = d3.select('#flowchart g').node();
                    if (flowGroup) {
                        d3.select(flowGroup).attr('transform', this.transform);
                    }
                    // Once a frame however often the mouse moves.
                    if (!this._stickyRaf) this._stickyRaf = requestAnimationFrame(() => { this._stickyRaf = 0; this.updateStickyAncestors(); });
                    this.hideContextMenu();
                    // Dragging/zooming the background hides the radial add-buttons too;
                    // they only come back if the node is clicked again. Gated to real user
                    // gestures (sourceEvent set) so our own programmatic transform calls -
                    // e.g. the mobile centering that now runs after the keyboard opens -
                    // don't immediately wipe out buttons that were just shown.
                    if (event.sourceEvent && this.selectedNode) {
                        this.selectedNode = null;
                        d3.selectAll('.radial-add-btn-layer').remove();
                        if (this.removeNodeToolsStrip) this.removeNodeToolsStrip();
                        this.removeNodeToolsStrip();
                    }
                })
                .on('end', (event) => {
                    this._panBound = null;
                    // Only persist on a real user gesture (sourceEvent set) - our own
                    // programmatic transform calls (initial setup, mobile centering,
                    // restoring a saved view) also fire 'end' but shouldn't trigger a save.
                    if (event.sourceEvent) {
                        try {
                            this.autosave();
                        } catch (err) {
                            console.error('Error autosaving at gesture end:', err);
                        }
                    }
                    // Now that the gesture has fully finished, it's safe to flush any
                    // render that a mid-gesture text save deferred.
                    if (this._deferredRenderPending) {
                        this._deferredRenderPending = false;
                        try {
                            this.renderFlowchart(this.rootData);
                        } catch (err) {
                            console.error('Error flushing deferred render at gesture end:', err);
                        }
                    }
                });
        }

        svg.call(this._zoomBehavior);
        svg.call(this._zoomBehavior.transform, this.transform);

        svg.on('dblclick.zoom', null);

        svg.on('click', (event) => {
            if (event.target === svg.node()) {
                this.hideContextMenu();
                this.hideNodeEditPopup(true);
                this.deselectNode();
                if (this.isMovingNode) this.cancelMoveNode();
                if (this.isMakingConnection) this.cancelMakeConnection();
            }
        });
    }

    zoom(factor) {
        const svg = d3.select('#flowchart svg');
        if (!this._zoomBehavior || svg.empty()) return;
        const container = this.flowchartContainer.getBoundingClientRect();
        const cx = container.width / 2;
        const cy = container.height / 2;
        svg.call(this._zoomBehavior.scaleBy, factor, [cx, cy]);
    }

    resetZoom() {
        const svg = d3.select('#flowchart svg');
        if (!this._zoomBehavior || svg.empty()) return;
        svg.transition().duration(300)
            .call(this._zoomBehavior.scaleTo, 1);
    }

    // On mobile, tapping a node centers it horizontally and vertically in the middle of
    // the top half of the screen, and opens the keyboard via showNodeEditPopup's focus
    // call. This happens instantly, synchronously alongside opening the popup. On
    // desktop, nothing is re-centered (the person's own pan/zoom is left alone) - but
    // ensureNodeInView still nudges the view just enough to keep the node on-screen, so
    // e.g. adding a child far out along an already-scrolled-to-the-edge branch doesn't
    // leave the brand new node clipped off the visible canvas.
    centerNodeOnMobile(d, callback) {
        const isMobile = window.matchMedia('(max-width: 600px)').matches;
        const svg = d3.select('#flowchart svg');
        if (!isMobile || !this._zoomBehavior || svg.empty() || !d ||
            !Number.isFinite(d.x) || !Number.isFinite(d.y)) {
            if (!isMobile) this.ensureNodeInView(d);
            callback();
            return;
        }

        const width = this.flowchartPanel.clientWidth;
        const height = this.flowchartPanel.clientHeight;
        const k = this.transform.k;
        const tx = width / 2 - d.x * k;
        // Center of the top half of the screen: 1/4 of the height.
        const ty = (height * 0.25) - d.y * k;
        const newTransform = d3.zoomIdentity.translate(tx, ty).scale(k);
        svg.call(this._zoomBehavior.transform, newTransform);
        callback();
    }

    // Pans (never zooms) just enough to bring node `d` fully into view within the
    // current viewport, if it isn't already - used after adding a node so a newly
    // created node can never end up positioned outside/clipped by the visible canvas
    // just because the person had already panned or zoomed in on a different area.
    // A no-op if the node is already fully visible.
    ensureNodeInView(d, margin = 60) {
        if (!d || !Number.isFinite(d.x) || !Number.isFinite(d.y)) return;
        const svg = d3.select('#flowchart svg');
        if (!this._zoomBehavior || svg.empty()) return;

        const width = this.flowchartPanel.clientWidth;
        const height = this.flowchartPanel.clientHeight;
        const k = this.transform.k;
        const screenX = d.x * k + this.transform.x;
        const screenY = d.y * k + this.transform.y;

        // Generous half-width/height allowance (actual node box is smaller, but
        // multi-line text can grow it, and it's better to over- than under-estimate
        // here) so the whole node box clears the edge, not just its center point.
        const halfNodeW = 70 * k;
        const halfNodeH = 50 * k;

        let dx = 0;
        let dy = 0;
        if (screenX - halfNodeW < margin) {
            dx = margin - (screenX - halfNodeW);
        } else if (screenX + halfNodeW > width - margin) {
            dx = (width - margin) - (screenX + halfNodeW);
        }
        if (screenY - halfNodeH < margin) {
            dy = margin - (screenY - halfNodeH);
        } else if (screenY + halfNodeH > height - margin) {
            dy = (height - margin) - (screenY + halfNodeH);
        }

        if (dx === 0 && dy === 0) return;

        const newTransform = d3.zoomIdentity
            .translate(this.transform.x + dx, this.transform.y + dy)
            .scale(k);
        svg.call(this._zoomBehavior.transform, newTransform);
    }

    // Split screen (splitview.js): with two views on screen, the keyboard, undo /
    // redo and Reset view go to the one last clicked ('flow', 'kanban', 'gantt',
    // 'board' or 'morph'). With one view, to whichever is showing.
    viewHasKeys(kind) {
        return !this._splitOn || this._splitFocusKind === kind;
    }

    resetView() {
        // fitView (not just an identity transform) recomputes pan/zoom from the
        // tree's actual bounding box, so this centers and scales the whole
        // flowchart to fill the chart view instead of just returning to a fixed
        // 1:1 origin that may not show all of it.
        this._zoomBehavior = null;
        this.renderFlowchart(this.rootData, { fitView: true });
    }

    toggleOrientation() {
        this.orientation = this.orientation === 'LR' ? 'TB' : 'LR';
        this.updateOrientationButtonLabels();
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    updateOrientationButtonLabels() {
        const label = this.orientation === 'LR' ? '↔ Left-Right' : '↕ Top-Down';
        if (this.orientationBtn) this.orientationBtn.textContent = label;
        if (this.hamburgerOrientationBtn) this.hamburgerOrientationBtn.textContent = label;
    }

    toggleArrangement() {
        this.arrangement = this.arrangement === 'indented' ? 'centered' : 'indented';
        localStorage.setItem('flowchart-arrangement', this.arrangement);
        this.updateArrangementButtonLabels();
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    // Every branch that can be folded: nodes with children, below the real root (the
    // invisible wrapper above it and the root itself stay open, so folding all
    // leaves the first level visible as an overview).
    getFoldableNodes() {
        const out = [];
        const walk = (n, depth) => {
            if (!n || typeof n !== 'object') return;
            const kids = (n.children || []).filter(c => c && typeof c === 'object');
            const skipDepth = this.rootData && this.rootData._isPlaceholder ? 1 : 0;
            if (kids.length && depth > skipDepth) out.push(n);
            kids.forEach(c => walk(c, depth + 1));
        };
        walk(this.rootData, 0);
        return out;
    }

    // One button for both directions: while anything is still open it folds
    // everything, and once everything is folded it unfolds everything.
    toggleFoldAllNodes() {
        const foldable = this.getFoldableNodes();
        const anyOpen = foldable.some(n => !n._collapsed);
        if (foldable.length === 0 && !this.hasAnyCollapsedNode()) return;
        this.pushUndo();
        if (anyOpen) {
            foldable.forEach((n) => { n._collapsed = true; });
        } else {
            const clear = (n) => {
                if (!n || typeof n !== 'object') return;
                delete n._collapsed;
                (n.children || []).forEach(clear);
            };
            clear(this.rootData);
        }
        this.selectedNode = null;
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    // The branches below one node (not the node itself) that have children of their own.
    getFoldableDescendants(nodeData) {
        const out = [];
        const walk = (n) => {
            (n.children || []).forEach((c) => {
                if (!c || typeof c !== 'object') return;
                if (c.children && c.children.some(k => k && typeof k === 'object')) out.push(c);
                walk(c);
            });
        };
        if (nodeData) walk(nodeData);
        return out;
    }

    // Fold/unfold toggle for everything below a node: while any of its branches is still
    // open it folds them all (the node itself is left open, so its children show as
    // folded); once they are all folded it unfolds the whole subtree.
    toggleChildrenFold(d, keepSelection = false) {
        if (!d || !d.data || !d.data.children || d.data.children.length === 0) return;
        const nodeData = d.data;
        const below = this.getFoldableDescendants(nodeData);
        const anyOpen = below.some(n => !n._collapsed);
        if (below.length === 0 && !nodeData._collapsed) return;
        this.pushUndo();
        if (anyOpen) {
            below.forEach((n) => { n._collapsed = true; });
            delete nodeData._collapsed;
        } else {
            const clear = (n) => {
                delete n._collapsed;
                (n.children || []).forEach(c => { if (c && typeof c === 'object') clear(c); });
            };
            clear(nodeData);
        }
        this.renderFlowchart(this.rootData);
        if (keepSelection) {
            let found = null;
            d3.hierarchy(this.rootData).each((node) => { if (node.data === nodeData) found = node; });
            this.selectedNode = found || null;
            this.refreshRadialButtons();
        } else {
            this.selectedNode = null;
        }
        this.autosave();
    }

    hasAnyCollapsedNode() {
        let found = false;
        const walk = (n) => {
            if (found || !n || typeof n !== 'object') return;
            if (n._collapsed) { found = true; return; }
            (n.children || []).forEach(walk);
        };
        walk(this.rootData);
        return found;
    }

    updateFoldAllLabels() {
        const anyOpen = this.getFoldableNodes().some(n => !n._collapsed);
        const label = anyOpen || !this.hasAnyCollapsedNode() ? '⊟ Fold All' : '⊞ Unfold All';
        if (this.foldAllBtn) this.foldAllBtn.textContent = label;
        if (this.hamburgerFoldAllBtn) this.hamburgerFoldAllBtn.textContent = label;
        const tb = this.topFoldAllBtn;
        if (tb) {
            const fold = label.includes('Unfold') ? false : true;
            if (tb.dataset.fold !== String(fold)) {
                tb.dataset.fold = String(fold);
                tb.querySelector('svg').innerHTML = fold ? '<path d="M7 20l5-5 5 5"/><path d="M7 4l5 5 5-5"/>' : '<path d="M7 15l5 5 5-5"/><path d="M7 9l5-5 5 5"/>';
                tb.title = fold ? 'Fold every branch' : 'Unfold every branch';
            }
        }
    }

    updateArrangementButtonLabels() {
        const label = this.arrangement === 'indented' ? '📐 Indented Layout' : '📐 Centered Layout';
        if (this.arrangementBtn) this.arrangementBtn.textContent = label;
        if (this.hamburgerArrangementBtn) this.hamburgerArrangementBtn.textContent = label;
    }

    // Positions a d3 hierarchy in "indented list" style instead of the default centered
    // tree: each node's first child continues straight along the depth axis (same
    // secondary-axis coordinate as its parent), and any additional siblings fan out
    // along the secondary axis starting from that first child, rather than being
    // centered as a group under the parent. Operates in the pre-LR-swap coordinate
    // frame (x = secondary/sibling-spread axis, y = primary/depth axis), same as
    // d3.tree(), so the existing LR swap that runs after layout still applies.
    //
    // Each *real* (non-empty) sibling after the first starts only once the entire
    // previous sibling's subtree has been cleared - i.e. at the point its
    // deepest-reaching leaf ended, not just wherever the two subtrees would first
    // collide row-by-row - so no real subtree ever ends up positioned above/left of
    // a neighboring subtree's children. Empty/placeholder siblings are exempt from
    // this and keep the old tight, row-by-row packing (they're just visual stubs
    // with no children of their own, so there's nothing for them to visually
    // collide with - no reason to waste space waiting for a whole neighboring
    // subtree to clear). This is done with a contour: for each node,
    // node._contour[r] tracks the min/max secondary-axis extent reached by its
    // subtree r rows below itself, and combinedMax tracks the single furthest
    // extent reached by anything already placed, across every row.
    isEmptyIndentedNode(node) {
        const data = node && node.data;
        if (!data) return true;
        return this.isPlaceholderNodeData(data) || !(data.name || '').trim();
    }

    computeIndentedContour(node, secondarySpacing) {
        // The gap actually left between two boxes' edges - secondarySpacing is a
        // center-to-center figure sized for the default NODE_WIDTH, so a node
        // widened past the 5-line cap (see measureNodeBoxHeights) needs its own
        // real half-width counted on top of this fixed gap, not folded into it.
        const gapPx = secondarySpacing - this.NODE_WIDTH;
        const halfWidth = (node._boxWidth || this.NODE_WIDTH) / 2;
        const children = node.children;
        if (!children || children.length === 0) {
            node._contour = [{ min: -halfWidth, max: halfWidth }];
            return node._contour;
        }

        children.forEach(child => this.computeIndentedContour(child, secondarySpacing));

        // Contour of everything placed under this node so far, in this node's own
        // local frame (this node sits at local x = 0).
        const combined = [];
        let combinedMax = 0;
        const mergeInto = (childContour, offset) => {
            childContour.forEach((c, row) => {
                if (!c) return;
                const parentRow = row + 1;
                const shifted = { min: c.min + offset, max: c.max + offset };
                if (!combined[parentRow]) {
                    combined[parentRow] = { min: shifted.min, max: shifted.max };
                } else {
                    combined[parentRow].min = Math.min(combined[parentRow].min, shifted.min);
                    combined[parentRow].max = Math.max(combined[parentRow].max, shifted.max);
                }
                combinedMax = Math.max(combinedMax, shifted.max);
            });
        };

        // First child always continues flush with the parent (offset 0) - that's what
        // keeps the "first entry stays in line with its parent" look.
        children[0]._secondaryOffset = 0;
        mergeInto(children[0]._contour, 0);

        for (let i = 1; i < children.length; i++) {
            const child = children[i];
            const childContour = child._contour;
            let offset;

            if (this.isEmptyIndentedNode(child)) {
                // Empty/placeholder: pack in tightly, row by row - only rows where it
                // would actually collide with something already placed push it further out.
                offset = 0;
                for (let row = 0; row < childContour.length; row++) {
                    const c = childContour[row];
                    if (!c) continue;
                    const parentRow = row + 1;
                    const existing = combined[parentRow];
                    if (existing) {
                        const required = (existing.max + gapPx) - c.min;
                        if (required > offset) offset = required;
                    }
                }
            } else {
                // Real node: start only once the previous sibling's entire subtree - down
                // to its deepest leaf - has been cleared.
                let childMin = Infinity;
                childContour.forEach(c => {
                    if (c) childMin = Math.min(childMin, c.min);
                });
                if (!isFinite(childMin)) childMin = 0;
                offset = (combinedMax + gapPx) - childMin;
            }

            child._secondaryOffset = offset;
            mergeInto(childContour, offset);
        }

        const contour = [{ min: -halfWidth, max: halfWidth }];
        for (let row = 1; row < combined.length; row++) {
            contour[row] = combined[row];
        }
        node._contour = contour;
        return contour;
    }

    assignIndentedPositions(node, secondaryStart, depth, primarySpacing) {
        node.x = secondaryStart;
        node.y = depth * primarySpacing;
        (node.children || []).forEach(child => {
            this.assignIndentedPositions(child, secondaryStart + (child._secondaryOffset || 0), depth + 1, primarySpacing);
        });
    }

    // The parent-to-child connector path (rounded elbow, or a straight line when
    // source/target line up) for the main hierarchy links. Pulled out into its own
    // method so updateStickyAncestors can redraw a link using an adjusted (sticky)
    // endpoint instead of a node's true position, using the exact same path shape.
    // A small gap between a line and the boxes it joins (as in the parents' chain).
    linkEnds(d) {
        if (!d || !d.source || !d.target) return null;
        const GAP = 4;
        const off = v => (v == null ? 0 : v - Math.round(v / 10) * 10);
        if (this.orientation === 'LR') {
            // (Out of the box's right side, into the next one's left.)
            const ws = (d.source._boxWidth || this.NODE_WIDTH) / 2;
            const wt = (d.target._boxWidth || this.NODE_WIDTH) / 2;
            return { from: ws + GAP + off(d.source.x), to: wt + GAP - off(d.target.x) };
        }
        const s = d.source._bottomExtent;
        const t = d.target._topExtent;
        if (s == null || t == null) return null;
        // The line joining the siblings sits halfway between the parent and the tops of its
        // children - above the tallest one's top (a picture or a long name), not across it.
        // (Ordinary boxes: 15 high above their middle, so 80 as before.)
        const kids = (d.source.children || []).filter(c => !c._hidden);
        const maxTop = Math.max(t, ...kids.map(c => (c._topExtent != null ? c._topExtent : 15)));
        // (The lines' ends are rounded to tens, the boxes are not: measured from the rounded end.)
        return { from: s + GAP + off(d.source.y), to: t + GAP - off(d.target.y), bus: Math.max(80, maxTop + 65) };
    }

    computeLinkPathD(sourceX, sourceY, targetX, targetY, cornerRadius = 10, ends = null) {
        if (this.orientation === 'LR') {
            // Any link whose source and target sit at the same height gets a plain
            // horizontal line. This covers a lone child, an odd-count symmetric middle
            // child under the centered layout, AND the first child under the indented
            // layout (which is deliberately kept flush with its parent's row) - so the
            // parent-to-first-child segment is a straight line rather than the mismatched
            // up/down curve pair that appeared when sourceY and targetY were nearly
            // equal but not treated as a straight case.
            const isStraightLink = Math.abs(sourceY - targetY) < 1;
            const dir = Math.sign(targetX - sourceX) || 1;
            const connectionX = Math.round((sourceX + dir * 80) / 10) * 10;
            // (Trimmed short of the boxes - never past the corners.)
            if (ends) {
                const x0 = sourceX + dir * ends.from;
                const x1 = targetX - dir * ends.to;
                if (isStraightLink) { if ((x1 - x0) * dir > 0) { sourceX = x0; targetX = x1; } }
                else {
                    if ((connectionX - dir * cornerRadius - x0) * dir >= 0) sourceX = x0;
                    if ((x1 - (connectionX + dir * cornerRadius)) * dir >= 0) targetX = x1;
                }
            }

            if (isStraightLink) {
                return `M ${sourceX},${sourceY} L ${targetX},${targetY}`;
            }

            if (Math.abs(targetY - sourceY) < cornerRadius * 2) {
                return `M ${sourceX},${sourceY} L ${connectionX - dir * cornerRadius},${sourceY} C ${connectionX},${sourceY} ${connectionX},${targetY} ${connectionX + dir * cornerRadius},${targetY} L ${targetX},${targetY}`;
            }
            const yDirection = sourceY < targetY ? 1 : -1;
            const curveStartY = sourceY + yDirection * cornerRadius;
            const curveEndY = targetY - yDirection * cornerRadius;
            return `
                M ${sourceX},${sourceY}
                L ${connectionX - dir * cornerRadius},${sourceY}
                Q ${connectionX},${sourceY} ${connectionX},${curveStartY}
                L ${connectionX},${curveEndY}
                Q ${connectionX},${targetY} ${connectionX + dir * cornerRadius},${targetY}
                L ${targetX},${targetY}
            `;
        }

        const dir = Math.sign(targetX - sourceX) || 1;
        const connectionY = Math.round((targetY - ((ends && ends.bus) || 80)) / 10) * 10;
        // (Trimmed short of the boxes - never past the corners.)
        if (ends) {
            const y0 = sourceY + ends.from;
            const y1 = targetY - ends.to;
            if (sourceX === targetX) { if (y1 > y0) { sourceY = y0; targetY = y1; } }
            else {
                if (y0 <= connectionY - cornerRadius) sourceY = y0;
                if (y1 >= connectionY + cornerRadius) targetY = y1;
            }
        }
        if (sourceX === targetX) {
            return `M ${sourceX},${sourceY} L ${targetX},${targetY}`;
        }
        // A short step sideways (under a parent pinned to the edge, say): one smooth S,
        // not two corners overlapping in a kink.
        if (Math.abs(targetX - sourceX) < cornerRadius * 2) {
            return `M ${sourceX},${sourceY} L ${sourceX},${connectionY - cornerRadius} C ${sourceX},${connectionY} ${targetX},${connectionY} ${targetX},${connectionY + cornerRadius} L ${targetX},${targetY}`;
        }
        return `
            M ${sourceX},${sourceY}
            L ${sourceX},${connectionY - cornerRadius}
            Q ${sourceX},${connectionY} ${sourceX + dir * cornerRadius},${connectionY}
            L ${targetX - dir * cornerRadius},${connectionY}
            Q ${targetX},${connectionY} ${targetX},${connectionY + cornerRadius}
            L ${targetX},${targetY}
        `;
    }

    // How far from the left edge of the flowchart viewport sticky nodes/labels should
    // stop - accounts for the Questions/Pugh Matrix panel, which is an absolutely
    // positioned overlay on the left rather than something that shrinks the flowchart,
    // so without this a sticky node would end up rendered underneath it.
    getStickyLeftBound() {
        const margin = 20;
        // Docked along the bottom, the panel is no obstruction on the left (it spans the
        // whole width underneath the chart), so nodes dock against the plain margin.
        const awayFromLeft = (document.body.classList.contains('panel-bottom') || document.body.classList.contains('panel-right'))
            && !window.matchMedia('(max-width: 600px)').matches;
        if (awayFromLeft) return margin;
        if (this.reflectionPanel && this.flowchartPanel) {
            const panelStyle = window.getComputedStyle(this.reflectionPanel);
            if (panelStyle.display !== 'none') {
                const panelRect = this.reflectionPanel.getBoundingClientRect();
                const flowRect = this.flowchartPanel.getBoundingClientRect();
                const panelRightEdge = panelRect.right - flowRect.left;
                if (panelRect.width > 0 && panelRightEdge > margin) {
                    return panelRightEdge + margin;
                }
            }
        }
        return margin;
    }

    // How far from the top edge of the flowchart viewport sticky nodes/labels should
    // stop, when docking along the vertical axis (see updateStickyAncestors). Unlike
    // the left bound, the Questions/Pugh Matrix panel spans the full height along the
    // left rather than occupying a horizontal band across the top, so it isn't a
    // vertical obstruction the same way - just a flat margin from the top.
    getStickyTopBound() {
        return 20;
    }

    // Keeps a node "docked" at the edge of the visible flowchart area while its true
    // position has been panned off-screen, as long as at least one of its *real*
    // (non-empty) children is still on-screen or itself docked - i.e. there's a
    // connector line to real content the person would otherwise lose track of.
    // Docking happens along whichever axis *siblings spread on*, not the depth axis -
    // that's the axis where this actually comes up: a parent sits at one particular
    // spot relative to its (possibly many, spread-out) children, and panning along
    // that spread to browse them can scroll the parent out of view while some of its
    // children remain visible. For the default Top-Down orientation, siblings spread
    // horizontally, so docking happens against the left edge, following the pan
    // left/right. For Left-Right, siblings spread vertically instead, so docking
    // happens against the top edge, following the pan up/down. Docked nodes/links
    // shift with the pan along that axis, and release back to their true position
    // once panning brings that position back past the docking point. Runs after every
    // render and on every pan/zoom tick.
    updateStickyAncestors() {
        const root = this._lastRenderedRoot;
        const g = this._flowchartG;
        if (!root || !g || g.empty()) return;

        const isLR = this.orientation === 'LR';
        const k = this.transform.k;
        // t is the pan offset along the sibling-spread axis; bound is the edge sticky
        // nodes dock against on that same axis.
        const t = isLR ? this.transform.y : this.transform.x;
        const bound = typeof this._panBound === 'number' ? this._panBound : (isLR ? this.getStickyTopBound() : this.getStickyLeftBound());
        // Nodes are drawn centered on their position along this axis - docking a node
        // exactly at bound would put its center right on the boundary and hide half of
        // it, so a docked node's normal resting spot is one full node-width/height
        // clearance past it instead. (There's no fixed NODE_HEIGHT the way there's a
        // fixed NODE_WIDTH, since box height depends on line count - this is a
        // reasonable single-line approximation.)
        const nodeClearance = isLR ? 40 : this.NODE_WIDTH;
        const dockedScreenPos = bound + nodeClearance * k;
        const getPos = d => isLR ? d.y : d.x;

        root.eachAfter(d => {
            const truePos = getPos(d) * k + t;
            // Placeholder/empty children (typically a trailing "add new" stub) don't
            // count as a reason to keep the parent docked - otherwise the parent would
            // stay stuck to the edge even once every *real* child has scrolled out of
            // view, just because an empty stub is still hanging on screen. Real
            // children are checked against bound (not dockedScreenPos) here - any
            // child visible at all past the boundary is reason enough to keep the
            // parent docked, even if that child itself hasn't reached full clearance.
            const relevantChildren = d.children
                ? d.children.filter(child => !this.isEmptyIndentedNode(child) && child._effectiveScreenPos >= bound)
                : [];

            if (relevantChildren.length === 0) {
                d._effectiveScreenPos = truePos;
                d._stickyRenderPos = getPos(d);
                d._docked = false;
                return;
            }

            // Each child contributes either its own true position (if it isn't itself
            // docked - it's just sitting wherever it naturally is, so tracking it makes
            // sense) or the standard clearance offset (if it's ALREADY docked - its own
            // compressed/tracked position must not propagate further up the chain, or
            // every ancestor above a terminating branch would compress together with
            // it, one after another, instead of only the immediate parent doing so).
            //
            // Tracking (compressing toward a child's position, rather than sitting
            // still at the normal offset) only kicks in once there's exactly ONE
            // relevant child left. With multiple children still relevant, using the
            // minimum across all of them meant the parent started lagging/compressing
            // as soon as *any single* child got close to the boundary - producing a
            // lag-then-jump pattern for every child it passed, one after another,
            // instead of staying put until only the final child remains. Now the
            // parent stays fixed at the normal offset the whole time multiple
            // children are still relevant, and only starts tracking/compressing once
            // it's down to that last one - i.e. lags off-screen only as it reaches
            // the final non-empty leaf among its children, not for every child along
            // the way.
            let dockCeiling;
            if (relevantChildren.length === 1) {
                const onlyChild = relevantChildren[0];
                // "Leaf" here is judged from the underlying *data*'s real (non-
                // placeholder) children, not onlyChild.children - the latter comes
                // from the placeholder-filtered hierarchy (see childrenAccessor), so
                // with placeholders hidden, a node whose only child was a trailing
                // placeholder stub would otherwise get silently reclassified as a
                // leaf the moment that stub is filtered out - purely because of the
                // show/hide toggle, not because the tree's actual shape changed. That
                // caused this node to start tracking a "leaf" that wasn't really one,
                // compressing toward it and colliding with unrelated content, only
                // when placeholders happened to be hidden.
                const realGrandchildren = (onlyChild.data.children || []).filter(c => !this.isPlaceholderNodeData(c));
                const isLeafChild = realGrandchildren.length === 0;
                // Only an actual *leaf* child's raw position should be tracked - it's
                // the one genuinely about to scroll out of view. A non-leaf child that
                // hasn't started docking itself yet is just sitting wherever the tree
                // layout naturally put it, which (especially in compact/indented
                // layouts) can be much closer to this node than the normal offset -
                // tracking it anyway was pulling this node right into that child's
                // (or an unrelated sibling's) territory instead of waiting at the
                // clean offset. Once that child *does* start docking, it already
                // contributes a flat dockedScreenPos below (via the "not docked?" —
                // no, via the leaf check on *its own* eachAfter pass propagating up
                // through this same "non-leaf children stay flat" rule), so tracking
                // only ever happens one level at a time, right above the terminating
                // leaf - never bumping into content further up the chain.
                const childContribution = isLeafChild ? onlyChild._effectiveScreenPos : dockedScreenPos;
                dockCeiling = Math.min(dockedScreenPos, childContribution);
            } else {
                dockCeiling = dockedScreenPos;
            }

            if (truePos < dockCeiling) {
                d._effectiveScreenPos = dockCeiling;
                d._stickyRenderPos = (dockCeiling - t) / k;
                d._docked = true;
            } else {
                d._effectiveScreenPos = truePos;
                d._stickyRenderPos = getPos(d);
                d._docked = false;
            }
        });

        // An empty placeholder moves along with its docked sibling (the nearest real one
        // before it), keeping its usual gap, instead of being run over by it - until the
        // sibling lets go.
        root.each(d => {
            const kids = d.children || [];
            if (kids.length < 2) return;
            const sorted = kids.slice().sort((p, q) => getPos(p) - getPos(q));
            let lead = null;
            sorted.forEach(c => {
                if (!this.isEmptyIndentedNode(c)) { lead = c; return; }
                if (!lead || !lead._docked) return;
                const follow = lead._stickyRenderPos + (getPos(c) - getPos(lead));
                if (follow > c._stickyRenderPos) {
                    c._stickyRenderPos = follow;
                    c._effectiveScreenPos = follow * k + t;
                }
            });
        });

        const snap10 = v => Math.round(v / 10) * 10;

        // Only what really moved is touched: setting an attribute, even to what it
        // already is, makes the browser redo that element's work.
        const set = (el, name, v) => { if (el.getAttribute(name) !== v) el.setAttribute(name, v); };
        g.selectAll('.node').each(function (d) {
            set(this, 'transform', isLR
                ? `translate(${d.x},${snap10(d._stickyRenderPos)})`
                : `translate(${snap10(d._stickyRenderPos)},${d.y})`);
        });

        const self = this;
        g.selectAll('path.link:not(.custom-link)').each(function (d) {
            const before = this.getAttribute('d');
            set(this, 'd', isLR
                ? self.computeLinkPathD(
                    snap10(d.source.x), snap10(d.source._stickyRenderPos),
                    snap10(d.target.x), snap10(d.target._stickyRenderPos), 10, self.linkEnds(d))
                : self.computeLinkPathD(
                    snap10(d.source._stickyRenderPos), snap10(d.source.y),
                    snap10(d.target._stickyRenderPos), snap10(d.target.y), 10, self.linkEnds(d)));
            if (this.getAttribute('d') !== before) self._linksDirty = true;
        });
        this.dedupeLinkTrunks();
    }

    // A parent's lines to its children each run down from it, so the stretch they share
    // (down from the parent, and along to each side) was drawn once per child, looking
    // heavier above the fork than below. Each stretch is drawn once now: by the line to
    // the farthest child on each side (one of them taking the part down from the parent),
    // the others starting only where they turn off down to their own child. Run again
    // when the lines move or some are hidden (so a hidden one never takes a stretch with it).
    dedupeLinkTrunks() {
        // (Only when a line moved, or some were hidden or shown: not every frame of a pan.)
        if (this._linksDirty === false) return;
        this._linksDirty = false;
        const groups = new Map();
        d3.selectAll('#flowchart path.link:not(.custom-link)').each(function (l) {
            if (!l || !l.source) return;
            const hidden = this.classList.contains('sticky-hidden') || this.style.display === 'none';
            if (hidden) { if (this.style.strokeDasharray) this.style.strokeDasharray = ''; return; }
            // (Lines cut off at the parents' chain, and ones not, each share only among themselves.)
            let key = groups.get(l.source);
            if (!key) { key = { cut: [], whole: [] }; groups.set(l.source, key); }
            (this.classList.contains('sticky-clipped') ? key.cut : key.whole).push(this);
        });
        const lists = [];
        groups.forEach((k) => { if (k.cut.length) lists.push(k.cut); if (k.whole.length) lists.push(k.whole); });
        lists.forEach((els) => {
            const info = els.map((el) => {
                const dd = el.getAttribute('d') || '';
                const cmds = (dd.match(/[MLQC]/g) || []).join('');
                const n = (dd.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
                if (n.length < 4) return null;
                const x0 = n[0], y0 = n[1], x1 = n[2], y1 = n[3];
                const tx = n[n.length - 2], ty = n[n.length - 1];
                // (The trunk runs down, or across in the left-to-right layout.)
                const down = Math.abs(x1 - x0) < 0.01;
                const off = down ? tx - x0 : ty - y0;
                const trunk = Math.hypot(x1 - x0, y1 - y0);
                let r = 10;
                if (cmds === 'MLQLQL') r = down ? Math.abs(n[6] - n[4]) : Math.abs(n[7] - n[5]);
                return { el, cmds, off, side: cmds === 'ML' ? 0 : Math.sign(off), trunk, r };
            }).filter(Boolean);
            if (info.length < 2) { info.forEach(i => { if (i.el.style.strokeDasharray) i.el.style.strokeDasharray = ''; }); return; }
            const far = {};
            info.forEach((i) => { if (i.side && (!far[i.side] || Math.abs(i.off) > Math.abs(far[i.side].off))) far[i.side] = i; });
            const trunkOwner = info.find(i => i.side === 0) || far[1] || far[-1];
            info.forEach((i) => {
                let skip = 0;
                if (i.side === 0) skip = i === trunkOwner ? 0 : i.trunk;
                else if (far[i.side] === i || i.cmds !== 'MLQLQL') skip = i === trunkOwner ? 0 : i.trunk;
                // (Down from the parent, round its corner, and along to where it turns off.)
                else skip = i.trunk + 1.1478 * i.r + Math.max(0, Math.abs(i.off) - 2 * i.r);
                const v = skip > 0.5 ? `0 ${skip.toFixed(2)} 1000000` : '';
                if (i.el.style.strokeDasharray !== v) i.el.style.strokeDasharray = v;
            });
        });
    }

    applyIndentedLayout(root, secondarySpacing, primarySpacing) {
        this.computeIndentedContour(root, secondarySpacing);
        this.assignIndentedPositions(root, 0, 0, primarySpacing);
    }

    // Measures each node's wrapped text (and photo, if any) to get its real
    // on-screen box extents, stashed as d._topExtent/d._bottomExtent - the same
    // quantities the main render computes later (as cappedHalfHeight/boxTop+
    // totalBoxHeight there), just available earlier, before layout runs, so
    // applyPrimaryAxisSpacing can space rows by actual box size instead of
    // assuming every node is one line tall. Mirrors the "top edge pinned past 5
    // lines, only the bottom keeps growing" rule from the main render exactly,
    // so a tall node's extra height pushes its children down by however much its
    // own bottom edge actually grew, not by the much smaller amount its capped
    // top edge did.
    // Width of a piece of node text at the node font. Every render measures every word
    // of every node, so this keeps one hidden <svg> text element around (instead of
    // building and removing one per measurement) and remembers what it has measured.
    // A node text's width, measured on an off-screen canvas in the nodes' own
    // font. (It used to be measured in an element on the page, which made the
    // browser lay out the whole page - notes and all - for every new piece of
    // text: seconds on a big chart with a long note open.)
    // A node's starting width: wide enough for its longest word (a long word like
    // "Manufacturability/cost" can't wrap, so it would spill past the box's
    // sides), in steps of 20, up to 600.
    nodeFitWidth(name, minWidth, inset = 0) {
        let widest = 0;
        String(name || '').split(/\s+/).forEach((w) => { if (w) widest = Math.max(widest, this.measureNodeTextWidth(w)); });
        const need = widest + 24 + inset;
        if (need <= minWidth) return minWidth;
        return Math.min(600, minWidth + Math.ceil((need - minWidth) / 20) * 20);
    }

    measureNodeTextWidth(text) {
        // Same font as the nodes draw with (see `.node text` in style.css) - bold
        // in the paper theme (themes.css), which is wider.
        const weight = document.documentElement.classList.contains('theme-paper') ? 600 : 400;
        if (!this._textWidthCache || this._measureWeight !== weight) { this._textWidthCache = new Map(); this._measureCtx = null; this._measureWeight = weight; }
        const cached = this._textWidthCache.get(text);
        if (cached !== undefined) return cached;
        if (!this._measureCtx) {
            this._measureCtx = document.createElement('canvas').getContext('2d');
            this._measureCtx.font = `${weight} 13px ${NODE_FONT_FAMILY}`;
        }
        const width = this._measureCtx.measureText(String(text)).width;
        if (this._textWidthCache.size > 20000) this._textWidthCache.clear();
        this._textWidthCache.set(text, width);
        return width;
    }

    measureNodeBoxHeights(root) {
        const NODE_WIDTH = this.NODE_WIDTH;
        const LINE_HEIGHT = 18;
        const PADDING_Y = 12;
        const FONT_SIZE = 13;
        const FONT_FAMILY = 'Arial, sans-serif';
        const PHOTO_H = 80;
        const PHOTO_GAP = 14;
        const PHOTO_FILL_HEIGHT = this.PHOTO_FILL_HEIGHT;
        const MAX_CENTERED_LINES = 5;
        const WIDTH_STEP = 20;

        const measureTextWidth = (text) => this.measureNodeTextWidth(text);

        const wrapAtWidth = (name, width) => {
            const words = (name || '').split(/(\s+)/);
            let lines = [];
            let current = '';
            words.forEach(word => {
                const testLine = (current + word).trim();
                if (testLine && measureTextWidth(testLine) > width - 24) {
                    if (current) lines.push(current.trim());
                    current = word.trim();
                } else {
                    current += word;
                }
            });
            if (current.trim()) lines.push(current.trim());
            return lines.length ? lines : [name || ''];
        };

        root.each(d => {
            const rawName = d.data.name || '';
            // Matches the main render's own capitalize-first-letter mutation
            // (harmless to run twice - idempotent) so this wraps against the
            // exact same text the main render will.
            if (rawName) {
                d.data.name = rawName.replace(/^\s*\S/, ch => ch.toUpperCase());
            }
            // Past MAX_CENTERED_LINES, growing the box wider (instead of just
            // taller) keeps it from getting disproportionately tall - the box
            // widens only as much as it takes to fit the text back within the
            // line cap.
            let boxWidth = this.nodeFitWidth(rawName, NODE_WIDTH);
            let finalLines = wrapAtWidth(d.data.name, boxWidth);
            while (finalLines.length > MAX_CENTERED_LINES) {
                boxWidth += WIDTH_STEP;
                finalLines = wrapAtWidth(d.data.name, boxWidth);
            }
            d._boxWidth = boxWidth;

            const hasPhoto = window.nodePhotoOk(d.data._nodePhotoUrl);
            const isPhotoFillNode = hasPhoto && !(d.data.name || '').trim();
            const photoExtra = (hasPhoto && !isPhotoFillNode) ? (PHOTO_H + PHOTO_GAP) : 0;
            const totalBoxHeight = isPhotoFillNode ? PHOTO_FILL_HEIGHT : (finalLines.length * LINE_HEIGHT + PADDING_Y + photoExtra);
            const cappedHalfHeight = isPhotoFillNode
                ? PHOTO_FILL_HEIGHT / 2
                : (Math.min(finalLines.length, MAX_CENTERED_LINES) * LINE_HEIGHT + PADDING_Y + photoExtra) / 2;

            d._topExtent = cappedHalfHeight;
            d._bottomExtent = -cappedHalfHeight + totalBoxHeight;
        });

    }

    // Overrides the depth-axis position d3 (or the indented layout) assigned each
    // node, recomputing it parent-first from real box sizes (see
    // measureNodeBoxHeights) so the gap between a parent's bottom edge and its
    // child's top edge stays constant everywhere - including under a node whose
    // own box grew, whose entire subtree needs to shift down by that same growth
    // to preserve every gap below it, not just the immediate parent-child one.
    // Every set of siblings shares one row position, computed only from their
    // own parent's box and their own heights - not each node positioned
    // independently from its own parent alone (which let two siblings land at
    // different heights whenever one had a taller box), and not one shared row
    // per depth across the *entire* tree (which let an unrelated branch's tall
    // node push down every other branch's row at that same depth too). Each
    // parent's children are only ever aligned with each other.
    applyPrimaryAxisSpacing(root, primarySpacing) {
        const orientation = this.orientation;
        // In LR mode the depth axis runs through each box's fixed width, not its
        // (variable) height, so this collapses back to the old constant
        // per-depth spacing - only TB, where the depth axis runs through the
        // variable height, actually changes behavior.
        // (A box widened for a long word - measureNodeBoxHeights - counts its real
        // width in LR, so it doesn't eat into the gap to its parent or children.)
        const DEFAULT_EXTENT = orientation === 'LR' ? (this.NODE_WIDTH / 2) : ((18 + 12) / 2);
        const gap = primarySpacing - DEFAULT_EXTENT * 2;
        const halfWidth = d => (d._boxWidth || this.NODE_WIDTH) / 2;
        const bottomExtent = d => orientation === 'LR' ? halfWidth(d) : (d._bottomExtent != null ? d._bottomExtent : DEFAULT_EXTENT);
        const topExtent = d => orientation === 'LR' ? halfWidth(d) : (d._topExtent != null ? d._topExtent : DEFAULT_EXTENT);

        const assignRow = (node, y) => {
            node.y = y;
            if (node.children && node.children.length) {
                const childY = y + bottomExtent(node) + gap + Math.max(...node.children.map(topExtent));
                node.children.forEach(child => assignRow(child, childY));
            }
        };
        assignRow(root, 0);
    }

    togglePlaceholders() {
        this.showPlaceholders = !this.showPlaceholders;
        this.updateTogglePlaceholdersLabels();
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    updateTogglePlaceholdersLabels() {
        const label = this.showPlaceholders ? '👻 Hide Placeholders' : '👻 Show Placeholders';
        if (this.togglePlaceholdersBtn) this.togglePlaceholdersBtn.textContent = label;
        if (this.hamburgerTogglePlaceholdersBtn) this.hamburgerTogglePlaceholdersBtn.textContent = label;
    }

    updateFlowchart() {
        this.renderFlowchart(this.rootData);
    }

    getNodeLevel(node) {
        let level = 0;
        while (node.parent) {
            level++;
            node = node.parent;
        }
        return level;
    }

    getPlaceholderColor() {
        return '#323a4a';
    }

    isPlaceholderNodeData(nodeData) {
        if (!nodeData) return false;
        return Boolean(nodeData._isPlaceholder);
    }

    markNodeAsReal(nodeData) {
        if (nodeData) {
            delete nodeData._isPlaceholder;
            if (nodeData.color === this.getPlaceholderColor()) {
                nodeData.color = '#00a67e';
            }
        }
    }

    createPlaceholderNode() {
        return {
            name: '',
            color: this.getPlaceholderColor(),
            _isPlaceholder: true
        };
    }

    wrapRootWithPlaceholder(data) {
        if (!data || typeof data !== 'object') return this.createPlaceholderNode();
        if (this.isPlaceholderNodeData(data)) return data;
        
        if (data.children && data.children.length > 0) {
            if (data.name === '' && data.color === this.getPlaceholderColor()) {
                const hasRealChild = data.children.some(child => !this.isPlaceholderNodeData(child));
                if (hasRealChild) {
                    return data;
                }
            }
        }
        
        return {
            ...this.createPlaceholderNode(),
            children: [data]
        };
    }

    isRootPlaceholderNode(node) {
        return Boolean(
            node &&
            node.parent === null &&
            this.isPlaceholderNodeData(node.data)
        );
    }

    ensureRightmostPlaceholderNodes(nodeData) {
        if (!nodeData || typeof nodeData !== 'object') return;

        if (!Array.isArray(nodeData.children) || nodeData.children.length === 0) {
            return;
        }

        nodeData.children.forEach(child => {
            this.ensureRightmostPlaceholderNodes(child);
        });

        if (nodeData._skipAutoPlaceholder) {
            return;
        }

        const lastChild = nodeData.children[nodeData.children.length - 1];

        if (
            lastChild &&
            (
                this.isPlaceholderNodeData(lastChild) ||
                !(lastChild.name || '').trim()
            )
        ) {
            return;
        }

        nodeData.children.push(this.createPlaceholderNode());
    }

    // Generic helpers that operate directly on the plain-object tree by object reference,
    // independent of any particular d3.hierarchy snapshot.
    removeNodeDataFromTree(nodeData) {
        const removeFrom = (node) => {
            if (!node || !Array.isArray(node.children)) return false;
            const idx = node.children.indexOf(nodeData);
            if (idx !== -1) {
                node.children.splice(idx, 1);
                if (node.children.length === 0) delete node.children;
                return true;
            }
            for (const child of node.children) {
                if (removeFrom(child)) return true;
            }
            return false;
        };
        removeFrom(this.rootData);
    }

    unwrapNodeInTree(wrapData, replacementData) {
        if (this.rootData === wrapData) {
            this.rootData = replacementData;
            return;
        }
        const replace = (node) => {
            if (!node || !Array.isArray(node.children)) return false;
            const idx = node.children.indexOf(wrapData);
            if (idx !== -1) {
                node.children[idx] = replacementData;
                return true;
            }
            for (const child of node.children) {
                if (replace(child)) return true;
            }
            return false;
        };
        replace(this.rootData);
    }

    showContextMenu(event, d) {
        // Context menu removed per user request
    }

    hideContextMenu() {
        if (this.contextMenu) {
            this.contextMenu.remove();
            this.contextMenu = null;
            document.removeEventListener('mousedown', this._contextMenuListener);
            this._contextMenuListener = null;
        }
    }

    startCtrlDragNode(event, d) {
        event.preventDefault();
        event.stopPropagation();
        this.skipNextNodeClick = true;
        this.ctrlDragState = {
            source: d,
            startX: event.clientX,
            startY: event.clientY
        };

        d3.selectAll('.node')
            .filter(nd => d.descendants().includes(nd))
            .selectAll('rect')
            .attr('opacity', 0.4);

        const svg = d3.select('svg');
        svg.on('mousemove.ctrlDrag', (moveEvent) => {
            if (!this.ctrlDragState) return;

            const dx = moveEvent.clientX - this.ctrlDragState.startX;
            const dy = moveEvent.clientY - this.ctrlDragState.startY;
            if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
                this.ctrlDragState.hasMoved = true;
            }

            const hoveredNode = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest('.node');
            const hoveredDatum = hoveredNode ? d3.select(hoveredNode).datum() : null;
            const sourceD = this.ctrlDragState.source;

            d3.selectAll('.node')
                .selectAll('rect')
                .attr('stroke', d => d === sourceD ? '#ff9900' : '#999')
                .attr('stroke-width', d => d === sourceD ? '3px' : '1.5px');

            if (hoveredDatum && hoveredDatum !== sourceD && !sourceD.descendants().includes(hoveredDatum)) {
                d3.select(hoveredNode)
                    .selectAll('rect')
                    .attr('stroke', '#00a67e')
                    .attr('stroke-width', '3px');
            }
        });

        svg.on('mouseup.ctrlDrag', (upEvent) => {
            if (!this.ctrlDragState) return;
            const nodeEl = document.elementFromPoint(upEvent.clientX, upEvent.clientY)?.closest('.node');
            const targetD = nodeEl ? d3.select(nodeEl).datum() : null;
            const sourceD = this.ctrlDragState.source;

            if (targetD && targetD !== sourceD && !sourceD.descendants().includes(targetD)) {
                this.moveNodeTo(sourceD, targetD);
            }

            this.finishCtrlDrag();
        });

        svg.on('mouseleave.ctrlDrag', () => this.finishCtrlDrag());
    }

    finishCtrlDrag() {
        if (!this.ctrlDragState) return;
        const svg = d3.select('svg');
        svg.on('mousemove.ctrlDrag', null);
        svg.on('mouseup.ctrlDrag', null);
        svg.on('mouseleave.ctrlDrag', null);
        d3.selectAll('.node rect')
            .attr('opacity', 1)
            .attr('stroke', '#999')
            .attr('stroke-width', '1.5px');
        this.ctrlDragState = null;
    }

    startMoveNode(d) {
        this.isMovingNode = true;
        this.movingNodeDatum = d;
        this.movingNodeAncestors = new Set(d.ancestors().map(a => a.data));
        d3.selectAll('.node')
            .filter(nd => d.descendants().includes(nd))
            .selectAll('rect')
            .attr('opacity', 0.4);
        this.showMoveInstruction();
        d3.selectAll('.node')
            .on('click.move', (event, targetD) => {
                if (d === targetD || d.descendants().includes(targetD)) {
                    this.cancelMoveNode();
                    return;
                }
                this.moveNodeTo(d, targetD);
                this.cancelMoveNode();
            });
        d3.select('svg').on('click.cancelmove', (event) => {
            if (event.target.tagName === 'svg') {
                this.cancelMoveNode();
            }
        });
    }

    showMoveInstruction() {
        if (!document.getElementById('move-instruction')) {
            const instr = document.createElement('div');
            instr.id = 'move-instruction';
            instr.style.position = 'absolute';
            instr.style.left = '50%';
            instr.style.bottom = '30px';
            instr.style.transform = 'translateX(-50%)';
            instr.style.background = 'rgba(255,255,255,0.95)';
            instr.style.border = '1px solid #ccc';
            instr.style.padding = '14px 28px';
            instr.style.borderRadius = '8px';
            instr.style.zIndex = 2000;
            instr.style.fontSize = '16px';
            instr.style.boxShadow = '0 2px 12px rgba(0,0,0,0.15)';
            instr.style.display = 'flex';
            instr.style.alignItems = 'center';
            instr.style.gap = '18px';

            const msg = document.createElement('span');
            msg.innerText = 'Select a new parent node';

            const cancelBtn = document.createElement('button');
            cancelBtn.innerText = 'Cancel';
            cancelBtn.style.fontSize = '15px';
            cancelBtn.style.padding = '6px 18px';
            cancelBtn.style.border = '1px solid #aaa';
            cancelBtn.style.borderRadius = '5px';
            cancelBtn.style.background = '#f8f8f8';
            cancelBtn.style.cursor = 'pointer';
            cancelBtn.addEventListener('click', () => this.cancelMoveNode());

            instr.appendChild(msg);
            instr.appendChild(cancelBtn);

            this.flowchartContainer.appendChild(instr);
        }
    }

    hideMoveInstruction() {
        const instr = document.getElementById('move-instruction');
        if (instr) instr.remove();
    }

    cancelMoveNode() {
        this.isMovingNode = false;
        this.movingNodeDatum = null;
        this.movingNodeAncestors = null;
        d3.selectAll('.node rect').attr('opacity', 1);
        d3.selectAll('.node').on('click.move', null);
        d3.select('svg').on('click.cancelmove', null);
        this.hideMoveInstruction();
    }

    startMakeConnection(d) {
        this.isMakingConnection = true;
        this.connectionSourceNode = d;
        d3.selectAll('.node')
            .filter(nd => nd === d)
            .selectAll('rect')
            .attr('stroke', '#ff9900')
            .attr('stroke-width', '2px');
        this.showConnectionInstruction();
        d3.selectAll('.node')
            .on('click.connect', (event, targetD) => {
                if (d === targetD) {
                    this.cancelMakeConnection();
                    return;
                }
                this.createConnection(d, targetD);
                this.hideNodeEditPopup(false);
                this.cancelMakeConnection();
            });
        d3.select('svg').on('click.cancelconnect', (event) => {
            if (event.target.tagName === 'svg') {
                this.cancelMakeConnection();
            }
        });
    }

    showConnectionInstruction() {
        if (!document.getElementById('connection-instruction')) {
            const instr = document.createElement('div');
            instr.id = 'connection-instruction';
            instr.style.position = 'absolute';
            instr.style.left = '50%';
            instr.style.bottom = '30px';
            instr.style.transform = 'translateX(-50%)';
            instr.style.background = 'rgba(255,255,255,0.95)';
            instr.style.border = '1px solid #ccc';
            instr.style.padding = '14px 28px';
            instr.style.borderRadius = '8px';
            instr.style.zIndex = 2000;
            instr.style.fontSize = '16px';
            instr.style.boxShadow = '0 2px 12px rgba(0,0,0,0.15)';
            instr.style.display = 'flex';
            instr.style.alignItems = 'center';
            instr.style.gap = '18px';

            const msg = document.createElement('span');
            msg.innerText = 'Select a target node to connect to';

            const cancelBtn = document.createElement('button');
            cancelBtn.innerText = 'Cancel';
            cancelBtn.style.fontSize = '15px';
            cancelBtn.style.padding = '6px 18px';
            cancelBtn.style.border = '1px solid #aaa';
            cancelBtn.style.borderRadius = '5px';
            cancelBtn.style.background = '#f8f8f8';
            cancelBtn.style.cursor = 'pointer';
            cancelBtn.addEventListener('click', () => this.cancelMakeConnection());

            instr.appendChild(msg);
            instr.appendChild(cancelBtn);

            this.flowchartContainer.appendChild(instr);
        }
    }

    hideConnectionInstruction() {
        const instr = document.getElementById('connection-instruction');
        if (instr) instr.remove();
    }

    cancelMakeConnection() {
        this.isMakingConnection = false;
        if (this.connectionSourceNode) {
            d3.selectAll('.node')
                .filter(nd => nd === this.connectionSourceNode)
                .selectAll('rect')
                .attr('stroke', '#999')
                .attr('stroke-width', '1.5px');
        }
        this.connectionSourceNode = null;
        d3.selectAll('.node').on('click.connect', null);
        d3.select('svg').on('click.cancelconnect', null);
        this.hideConnectionInstruction();
    }

    createConnection(sourceD, targetD) {
        this.pushUndo();

        const sourceLevel = this.getNodeLevel(sourceD);
        const targetLevel = this.getNodeLevel(targetD);

        if (sourceLevel <= targetLevel) {
            this.customConnections.push({
                source: sourceD.data,
                target: targetD.data
            });
        } else {
            this.customConnections.push({
                source: targetD.data,
                target: sourceD.data
            });
        }

        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    // A copy of the tree (for undo): every object and list is new, but text is
    // shared, not duplicated - a node's photo is megabytes of text, and the JSON
    // round trip copied all of it for every undo step (hundreds of MB on a big
    // chart, slow to make and to clear away). Text can't be changed in place, so
    // sharing it is safe. Same result as the JSON copy otherwise (functions and
    // undefined values are left out).
    cloneData(data) {
        const copy = (v) => {
            if (v === null || typeof v !== 'object') return (typeof v === 'function' || v === undefined) ? undefined : v;
            if (Array.isArray(v)) return v.map(x => { const c = copy(x); return c === undefined ? null : c; });
            if (typeof v.toJSON === 'function') return JSON.parse(JSON.stringify(v));
            const out = {};
            Object.keys(v).forEach((k) => { const c = copy(v[k]); if (c !== undefined) out[k] = c; });
            return out;
        };
        return copy(data);
    }

    pushUndo() {
        const state = {
            data: this.cloneData(this.rootData),
            connections: JSON.parse(JSON.stringify(this.customConnections))
        };
        this.undoStack.push(state);
        if (this.undoStack.length > 100) this.undoStack.shift();
        this.redoStack = [];
        this.updateUndoRedoButtons();
    }

    updateUndoRedoButtons() {
        this.undoBtn.style.opacity = this.undoStack.length > 0 ? "1" : "0.5";
        this.undoBtn.style.pointerEvents = this.undoStack.length > 0 ? "auto" : "none";
        this.redoBtn.style.opacity = this.redoStack.length > 0 ? "1" : "0.5";
        this.redoBtn.style.pointerEvents = this.redoStack.length > 0 ? "auto" : "none";
        if (this.topUndoBtn) {
            this.topUndoBtn.style.opacity = this.undoStack.length > 0 ? "1" : "0.5";
            this.topUndoBtn.style.pointerEvents = this.undoStack.length > 0 ? "auto" : "none";
        }
        if (this.topRedoBtn) {
            this.topRedoBtn.style.opacity = this.redoStack.length > 0 ? "1" : "0.5";
            this.topRedoBtn.style.pointerEvents = this.redoStack.length > 0 ? "auto" : "none";
        }
    }

    undo() {
        if (this.undoStack.length === 0) return;
        const currentState = {
            data: this.cloneData(this.rootData),
            connections: JSON.parse(JSON.stringify(this.customConnections))
        };
        this.redoStack.push(currentState);
        const prev = this.undoStack.pop();
        this.rootData = prev.data;
        this.customConnections = prev.connections;
        this.relinkMorphNodeRefs();
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        this.autosave();
    }

    redo() {
        if (this.redoStack.length === 0) return;
        const currentState = {
            data: this.cloneData(this.rootData),
            connections: JSON.parse(JSON.stringify(this.customConnections))
        };
        this.undoStack.push(currentState);
        const next = this.redoStack.pop();
        this.rootData = next.data;
        this.customConnections = next.connections;
        this.relinkMorphNodeRefs();
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        this.autosave();
    }

    moveNodeTo(movingD, newParentD) {
        if (movingD === newParentD || movingD.descendants().includes(newParentD)) {
            return;
        }

        this.pushUndo();
        
        const movingData = movingD.data;
        const parent = movingD.parent;
        
        if (parent) {
            parent.data.children = (parent.data.children || []).filter(child => child !== movingData);
            if (parent.data.children.length === 0) {
                delete parent.data.children;
            } else {
                const children = parent.data.children;
                for (let i = children.length - 2; i >= 0; i--) {
                    if (this.isPlaceholderNodeData(children[i])) {
                        children.splice(i, 1);
                    }
                }
                const lastChild = children[children.length - 1];
                if (!this.isPlaceholderNodeData(lastChild) && lastChild.name && lastChild.name.trim()) {
                    children.push(this.createPlaceholderNode());
                }
            }
        }
        
        if (!newParentD.data.children) {
            newParentD.data.children = [];
        }
        
        const newChildren = newParentD.data.children;
        if (newChildren.length > 0) {
            const lastChild = newChildren[newChildren.length - 1];
            if (this.isPlaceholderNodeData(lastChild)) {
                newChildren.pop();
            }
        }
        
        newParentD.data.children.push(movingData);
        newParentD.data.children.push(this.createPlaceholderNode());
        
        this.ensureRightmostPlaceholderNodes(this.rootData);
        this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
        
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        this.hideNodeEditPopup(false);
        const renderedNode = this.findRenderedNode(movingData);
        if (renderedNode) {
            this.centerNodeOnMobile(renderedNode, () => {});
        }
        this.autosave();
    }

    addChildNode(d) {
        this.pushUndo();
        if (!d.data.children) d.data.children = [];
        let baseName = "New Node";
        let idx = 1;
        let siblingNames = (d.data.children || []).map(child => child.name);
        let newName = baseName;
        while (siblingNames.includes(newName)) {
            newName = `${baseName} ${idx++}`;
        }
        const newChild = { name: newName, color: '#00a67e' };
        const children = d.data.children;
        const placeholderIndex = children.reduce((lastIndex, child, index) => {
            if (this.isPlaceholderNodeData(child) || !(child.name || '').trim()) {
                return index;
            }
            return lastIndex;
        }, -1);

        if (placeholderIndex !== -1) {
            children.splice(placeholderIndex, 0, newChild);
        } else {
            children.push(newChild);
        }

        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.autosave();

        const renderedNode = this.findRenderedNode(newChild);
        if (renderedNode) this.centerNodeOnMobile(renderedNode, () => {});

        return newChild;
    }

    addParentNode(d) {
        this.pushUndo();
        const oldData = d.data;
        const parent = d.parent;
        const newParent = { name: '', color: '#00a67e' };
        newParent.children = [oldData];

        if (parent) {
            const siblings = parent.data.children || [];
            const idx = siblings.indexOf(oldData);
            if (idx !== -1) {
                siblings[idx] = newParent;
            } else {
                siblings.push(newParent);
            }
            parent.data.children = siblings;
        } else {
            this.rootData = newParent;
        }

        this._pendingEditData = newParent;
        this.renderFlowchart(this.rootData);
        let found = null;
        d3.hierarchy(this.rootData).each(node => {
            if (node.data === newParent) found = node;
        });
        if (found) {
            const renderedNode = this.findRenderedNode(newParent) || found;
            this.centerNodeOnMobile(renderedNode, () => {
                this.showNodeEditPopup(found);
                this.nodeEditInput.value = '';
                this.resizeNodeEditInput();
                this.nodeEditInput.focus();
                this.nodeEditInput.select();
            });
        }
        this.updateUndoRedoButtons();
        this.autosave();
        return newParent;
    }

    duplicateNodeToParentSiblings(d) {
        if (!d || !d.parent) {
            alert('Cannot duplicate: node has no parent.');
            return;
        }
        const parent = d.parent;
        const grandparent = parent.parent;
        if (!grandparent) {
            alert('Cannot duplicate: parent has no siblings to duplicate to.');
            return;
        }

        this.pushUndo();

        const nodeCopy = {};
        for (const key in d.data) {
            if (key === 'children' || key === '_id') continue;
            nodeCopy[key] = JSON.parse(JSON.stringify(d.data[key]));
        }

        const siblings = (grandparent.data.children || []).filter(child => child !== parent.data);
        siblings.forEach(sibData => {
            if (!sibData.children) sibData.children = [];
            const newNode = JSON.parse(JSON.stringify(nodeCopy));
            const existingNames = sibData.children.map(c => c.name);
            let baseName = newNode.name || 'New Node';
            let newName = baseName;
            let idx = 1;
            while (existingNames.includes(newName)) {
                newName = `${baseName} ${idx++}`;
            }
            newNode.name = newName;
            sibData.children.push(newNode);
        });

        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.autosave();
    }

    addSiblingNode(d, direction) {
        if (!d.parent) {
            alert('Cannot add a sibling to the root node.');
            return null;
        }
        this.pushUndo();
        const parent = d.parent;
        if (!parent.data.children) parent.data.children = [];
        const siblings = parent.data.children;
        // Siblings start out empty (placeholder styling) - only newly spawned *child*
        // nodes default to green (see addChildNode). Deliberately NOT built via
        // createPlaceholderNode()/_isPlaceholder: that flag means "hideable decorative
        // stub", which is right for the automatic trailing "add new" placeholder
        // (ensureRightmostPlaceholderNodes) but wrong here - this node exists because
        // the person explicitly asked to add a sibling and is about to type into it, so
        // it must stay visible even with "Hide Placeholders" on. It still starts out
        // blank and placeholder-*colored* purely for the visual "click to fill in" look
        // (saveNodeEdit resets that color once a real name is typed in).
        const newSibling = { name: '', color: this.getPlaceholderColor() };
        const idxPos = siblings.indexOf(d.data);
        const insertAt = direction < 0 ? idxPos : idxPos + 1;
        siblings.splice(insertAt, 0, newSibling);
        this._pendingEditData = newSibling;
        this.renderFlowchart(this.rootData);
        // Centering and opening the edit popup is the caller's job (see
        // focusNewNode in refreshRadialButtons) - doing it here too used to
        // run the whole find-node/center/open sequence twice in a row for
        // one click, which could leave the popup wired up against a stale
        // node reference from the first pass instead of the one focusNewNode
        // actually ends up centered on.
        this.updateUndoRedoButtons();
        this.autosave();
        return newSibling;
    }

    deleteNodeAndPromoteChildren(d) {
        if (!d.parent) {
            alert('Cannot delete the root node.');
            return;
        }
        this.pushUndo();
        const parent = d.parent;
        const siblings = parent.data.children || [];
        const idx = siblings.indexOf(d.data);
        // Its own children: not what it's showing in their place (its criteria,
        // criteria.js, or its Kanban column history, kanban.js), and not its
        // empty + node (the parent has its own).
        const own = d.data._critOn && Array.isArray(d.data._critSaved) ? d.data._critSaved
            : d.data._kbColView && Array.isArray(d.data._kbColSaved) ? d.data._kbColSaved
            : (d.data.children || []);
        const children = own.filter(c => c && !this.isPlaceholderNodeData(c));
        if (idx !== -1) {
            siblings.splice(idx, 1);
            if (children.length > 0) {
                siblings.splice(idx, 0, ...children);
            }
        }
        if (parent.data.children && parent.data.children.length === 0) delete parent.data.children;
        this.customConnections = this.customConnections.filter(conn => conn.source !== d.data && conn.target !== d.data);
        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.autosave();
    }

    deleteNode(d) {
        if (!d.parent) {
            alert("Cannot delete the root node.");
            return;
        }
        this.pushUndo();
        const parent = d.parent;
        parent.data.children = (parent.data.children || []).filter(child => child !== d.data);
        if (parent.data.children.length === 0) delete parent.data.children;
        this.customConnections = this.customConnections.filter(conn =>
            conn.source !== d.data && conn.target !== d.data
        );
        this.renderFlowchart(this.rootData);
        this.updateUndoRedoButtons();
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.autosave();
    }

    getNodeNameFromInput(color = null) {
        let name = (this.nodeEditInput.value || '').trim();
        if (name.startsWith('Assumption: ')) {
            name = name.substring('Assumption: '.length);
        }
        if (name.endsWith(' (Simplify?)')) {
            name = name.substring(0, name.length - ' (Simplify?)'.length);
        }
        // Pink, and the assumption criterion's yellow (criteria.js), are assumptions.
        if (color === '#e75480' || color === '#ffcc01') {
            name = 'Assumption: ' + name;
        }
        return name;
    }

    // Grows the node-edit textarea to fit however many lines the wrapped text now
    // takes, so the box expands downward instead of scrolling internally.
    resizeNodeEditInput() {
        const el = this.nodeEditInput;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = (el.scrollHeight + 2) + 'px';
        if (this.nodeBeingEdited && this.nodeEditPopup.style.display === 'block' &&
            window.matchMedia('(max-width: 600px)').matches) {
            this.positionNodeEditPopupForMobile();
        }
    }

    // Mobile-only fold state for the node edit menu's extra rows (Pugh/Morph
    // "add" buttons, "Remove Image") - colors and move-left/right stay
    // visible regardless. this._nodeEditMenuFolded persists across opening
    // the popup for different nodes (it's only ever changed by the toggle
    // button itself), so the fold state carries over rather than resetting
    // every time a node is selected.
    applyNodeEditMenuFoldState() {
        // Folded unless unfolded before (remembered on this device).
        if (this._nodeEditMenuFolded === undefined) {
            try { this._nodeEditMenuFolded = localStorage.getItem('node-edit-menu-folded') !== '0'; } catch (e) { this._nodeEditMenuFolded = true; }
        }
        const folded = !!this._nodeEditMenuFolded;
        const pughAddRow = document.getElementById('node-pugh-add-row');
        const imageActionsRow = document.getElementById('node-image-actions-row');
        const foldToggleBtn = document.getElementById('node-edit-fold-toggle-btn');
        if (pughAddRow) pughAddRow.style.display = folded ? 'none' : '';
        if (imageActionsRow) imageActionsRow.style.display = folded ? 'none' : 'flex';
        if (foldToggleBtn) {
            foldToggleBtn.textContent = folded ? '+' : '−';
            foldToggleBtn.title = folded ? 'Show more options' : 'Hide extra options';
        }
    }

    showNodeEditPopup(d) {
        this._nodePopupAnchorBottom = null;
        if (!d || !d.data) return;

        // Clicking straight from one node to another (rather than clicking
        // empty canvas first, which is the only other path that calls
        // saveNodeEdit) used to silently discard whatever had just been
        // typed into the node being left - this is the only other point
        // every "start editing a node" path passes through, so it's the
        // one place that can catch that switch regardless of how it happened.
        if (this.nodeBeingEdited && this.nodeBeingEdited.data !== d.data) {
            this.saveNodeEdit();
        }

        this.nodeBeingEdited = d;
        // While a node is edited, no node shows its fold button (style.css).
        document.body.classList.add('node-editing');
        // nodeBeingEdited now covers keeping this node visible (see childrenAccessor);
        // the pending-data flag was only needed to bridge the gap between creating the
        // node and this popup actually opening for it.
        if (this._pendingEditData === d.data) this._pendingEditData = null;
        this._suppressPopupHide = false;
        
        // Get the display name without prefixes/suffixes
        let displayName = d.data.name || '';
        
        // Remove "Assumption: " prefix if present
        if (displayName.startsWith('Assumption: ')) {
            displayName = displayName.substring('Assumption: '.length);
        }
        
        // Remove " (Simplify?)" suffix if present
        if (displayName.endsWith(' (Simplify?)')) {
            displayName = displayName.substring(0, displayName.length - ' (Simplify?)'.length);
        }
        
        this.nodeEditInput.value = displayName;
        this.resizeNodeEditInput();
        setTimeout(() => {
            try { this.nodeEditInput.select(); } catch (e) { /* ignore */ }
        }, 0);
        
        let colorBtns = document.getElementById('node-color-btns');
        if (!colorBtns) {
            colorBtns = document.createElement('div');
            colorBtns.id = 'node-color-btns';
            colorBtns.style.display = 'flex';
            colorBtns.style.gap = '10px';
            colorBtns.style.marginBottom = '10px';
            colorBtns.style.justifyContent = 'center';
            colorBtns.style.flexWrap = 'wrap';
            
            const greenBtn = document.createElement('button');
            greenBtn.textContent = 'Green';
            greenBtn.style.background = '#00a67e';
            greenBtn.style.color = 'white';
            greenBtn.style.border = 'none';
            greenBtn.style.borderRadius = '5px';
            greenBtn.style.padding = '6px 16px';
            greenBtn.style.cursor = 'pointer';
            greenBtn.onmousedown = (e) => e.preventDefault();
            greenBtn.onclick = () => {
                if (this.nodeBeingEdited) {
                    this._suppressPopupHide = true;
                    this.pushUndo();
                    if (this.isPlaceholderNodeData(this.nodeBeingEdited.data)) {
                        this.markNodeAsReal(this.nodeBeingEdited.data);
                    }
                    const currentNode = this.nodeBeingEdited;
                    currentNode.data.name = this.getNodeNameFromInput('#00a67e');
                    currentNode.data.color = '#00a67e';
                    this.ensureRightmostPlaceholderNodes(this.rootData);
                    this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
                    if (this.resyncMorphRows()) this.renderMorphPanel();
                    this.renderFlowchart(this.rootData);
                    this._suppressPopupHide = false;
                    this.updateReflectionPanel(currentNode);
                    this.hideNodeEditPopup(false);
                    this.autosave();
                }
            };
            
            const pinkBtn = document.createElement('button');
            pinkBtn.textContent = 'Pink';
            pinkBtn.style.background = '#e75480';
            pinkBtn.style.color = 'white';
            pinkBtn.style.border = 'none';
            pinkBtn.style.borderRadius = '5px';
            pinkBtn.style.padding = '6px 16px';
            pinkBtn.style.cursor = 'pointer';
            pinkBtn.onmousedown = (e) => e.preventDefault();
            pinkBtn.onclick = () => {
                if (this.nodeBeingEdited) {
                    this._suppressPopupHide = true;
                    this.pushUndo();
                    if (this.isPlaceholderNodeData(this.nodeBeingEdited.data)) {
                        this.markNodeAsReal(this.nodeBeingEdited.data);
                    }
                    const currentNode = this.nodeBeingEdited;
                    currentNode.data.name = this.getNodeNameFromInput('#e75480');
                    currentNode.data.color = '#e75480';
                    this.ensureRightmostPlaceholderNodes(this.rootData);
                    this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
                    if (this.resyncMorphRows()) this.renderMorphPanel();
                    this.renderFlowchart(this.rootData);
                    this._suppressPopupHide = false;
                    this.updateReflectionPanel(currentNode);
                    this.hideNodeEditPopup(false);
                    this.autosave();
                }
            };
            
            const blueBtn = document.createElement('button');
            blueBtn.textContent = 'Blue';
            blueBtn.style.background = '#0074d9';
            blueBtn.style.color = 'white';
            blueBtn.style.border = 'none';
            blueBtn.style.borderRadius = '5px';
            blueBtn.style.padding = '6px 16px';
            blueBtn.style.cursor = 'pointer';
            blueBtn.onmousedown = (e) => e.preventDefault();
            blueBtn.onclick = () => {
                if (this.nodeBeingEdited) {
                    this._suppressPopupHide = true;
                    this.pushUndo();
                    if (this.isPlaceholderNodeData(this.nodeBeingEdited.data)) {
                        this.markNodeAsReal(this.nodeBeingEdited.data);
                    }
                    const currentNode = this.nodeBeingEdited;
                    currentNode.data.name = this.getNodeNameFromInput('#0074d9');
                    currentNode.data.color = '#0074d9';
                    this.ensureRightmostPlaceholderNodes(this.rootData);
                    this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
                    if (this.resyncMorphRows()) this.renderMorphPanel();
                    this.renderFlowchart(this.rootData);
                    this._suppressPopupHide = false;
                    this.updateReflectionPanel(currentNode);
                    this.hideNodeEditPopup(false);
                    this.autosave();
                }
            };
            
            const yellowBtn = document.createElement('button');
            yellowBtn.textContent = 'Yellow';
            yellowBtn.style.background = '#ffcc00';
            yellowBtn.style.color = 'black';
            yellowBtn.style.border = 'none';
            yellowBtn.style.borderRadius = '5px';
            yellowBtn.style.padding = '6px 16px';
            yellowBtn.style.cursor = 'pointer';
            yellowBtn.onmousedown = (e) => e.preventDefault();
            yellowBtn.onclick = () => {
                if (this.nodeBeingEdited) {
                    this._suppressPopupHide = true;
                    this.pushUndo();
                    if (this.isPlaceholderNodeData(this.nodeBeingEdited.data)) {
                        this.markNodeAsReal(this.nodeBeingEdited.data);
                    }
                    const currentNode = this.nodeBeingEdited;
                    currentNode.data.name = this.getNodeNameFromInput('#ffcc00');
                    currentNode.data.color = '#ffcc00';
                    this.ensureRightmostPlaceholderNodes(this.rootData);
                    this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
                    if (this.resyncMorphRows()) this.renderMorphPanel();
                    this.renderFlowchart(this.rootData);
                    this._suppressPopupHide = false;
                    this.updateReflectionPanel(currentNode);
                    this.hideNodeEditPopup(false);
                    this.autosave();
                }
            };
            
            const emptyBtn = document.createElement('button');
            emptyBtn.textContent = 'Empty';
            emptyBtn.style.background = '#323a4a';
            emptyBtn.style.color = 'white';
            emptyBtn.style.border = 'none';
            emptyBtn.style.borderRadius = '5px';
            emptyBtn.style.padding = '6px 16px';
            emptyBtn.style.cursor = 'pointer';
            emptyBtn.onmousedown = (e) => e.preventDefault();
            emptyBtn.onclick = () => {
                if (this.nodeBeingEdited) {
                    this._suppressPopupHide = true;
                    this.pushUndo();
                    const currentNode = this.nodeBeingEdited;
                    currentNode.data.color = this.getPlaceholderColor();
                    currentNode.data.name = '';
                    currentNode.data._isPlaceholder = true;
                    this.ensureRightmostPlaceholderNodes(this.rootData);
                    this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
                    if (this.resyncMorphRows()) this.renderMorphPanel();
                    this.renderFlowchart(this.rootData);
                    this._suppressPopupHide = false;
                    this.updateReflectionPanel(currentNode);
                    this.hideNodeEditPopup(false);
                    this.autosave();
                }
            };
            
            colorBtns.appendChild(greenBtn);
            colorBtns.appendChild(pinkBtn);
            colorBtns.appendChild(blueBtn);
            colorBtns.appendChild(yellowBtn);
            colorBtns.appendChild(emptyBtn);

            // The move-left/right sibling-swap buttons now live in the radial
            // F/C/M row (see refreshRadialButtons) so they hide along with the
            // other node-action buttons instead of crowding this popup.
            const colorAndMoveWrap = document.createElement('div');
            colorAndMoveWrap.id = 'node-color-and-move-wrap';
            colorAndMoveWrap.style.display = 'flex';
            colorAndMoveWrap.style.flexWrap = 'wrap';
            colorAndMoveWrap.style.gap = '10px';
            colorAndMoveWrap.style.justifyContent = 'center';
            colorAndMoveWrap.style.marginBottom = '10px';
            colorAndMoveWrap.appendChild(colorBtns);
            this.nodeEditPopup.insertBefore(colorAndMoveWrap, this.nodeEditPopup.firstChild);

            // Second row: quick-add this node's name into the Pugh Matrix as either a
            // solution (column) or a criteria (row), for people who'd rather build the
            // matrix from the tree than type everything into it separately.
            const pughAddRow = document.createElement('div');
            pughAddRow.id = 'node-pugh-add-row';
            pughAddRow.style.display = 'flex';
            pughAddRow.style.gap = '8px';
            pughAddRow.style.marginTop = '8px';

            const addSolutionBtn = document.createElement('button');
            addSolutionBtn.textContent = '📊 Add Solution';
            addSolutionBtn.type = 'button';
            addSolutionBtn.style.flex = '1';
            addSolutionBtn.style.background = 'var(--control-bg)';
            addSolutionBtn.style.color = 'var(--text)';
            addSolutionBtn.style.border = '1px solid var(--border)';
            addSolutionBtn.style.borderRadius = '5px';
            addSolutionBtn.style.padding = '6px 10px';
            addSolutionBtn.style.cursor = 'pointer';
            addSolutionBtn.onmousedown = (e) => e.preventDefault();
            addSolutionBtn.onclick = () => this.addNodeToPugh('solution');

            const addCriteriaBtn = document.createElement('button');
            addCriteriaBtn.textContent = '📊 Add Criteria';
            addCriteriaBtn.type = 'button';
            addCriteriaBtn.style.flex = '1';
            addCriteriaBtn.style.background = 'var(--control-bg)';
            addCriteriaBtn.style.color = 'var(--text)';
            addCriteriaBtn.style.border = '1px solid var(--border)';
            addCriteriaBtn.style.borderRadius = '5px';
            addCriteriaBtn.style.padding = '6px 10px';
            addCriteriaBtn.style.cursor = 'pointer';
            addCriteriaBtn.onmousedown = (e) => e.preventDefault();
            addCriteriaBtn.onclick = () => this.addNodeToPugh('criteria');

            const addMorphBtn = document.createElement('button');
            addMorphBtn.textContent = '🧩 Add to Morph';
            addMorphBtn.type = 'button';
            addMorphBtn.style.flex = '1';
            addMorphBtn.style.background = 'var(--control-bg)';
            addMorphBtn.style.color = 'var(--text)';
            addMorphBtn.style.border = '1px solid var(--border)';
            addMorphBtn.style.borderRadius = '5px';
            addMorphBtn.style.padding = '6px 10px';
            addMorphBtn.style.cursor = 'pointer';
            addMorphBtn.onmousedown = (e) => e.preventDefault();
            addMorphBtn.onclick = () => this.addNodeToMorph();

            pughAddRow.appendChild(addSolutionBtn);
            // No "Add Criteria": the Pugh matrix's criteria are the flowchart's
            // criteria list (criteria.js), the same one criteria mode uses.
            pughAddRow.appendChild(addMorphBtn);
            this.nodeEditPopup.insertBefore(pughAddRow, colorAndMoveWrap.nextSibling);

            // Third row: removes whichever image is attached to this node - a pasted
            // photo (see captureNodePhotoFromClipboard) or a hand-drawn one (see the
            // 🎨 radial button/openDrawingOverlay) both just end up as the same
            // _nodePhotoUrl data URL, so one button clears either.
            const imageActionsRow = document.createElement('div');
            imageActionsRow.id = 'node-image-actions-row';
            imageActionsRow.style.display = 'flex';
            imageActionsRow.style.gap = '8px';
            imageActionsRow.style.marginTop = '8px';

            const removeImageBtn = document.createElement('button');
            removeImageBtn.textContent = '🖼️ Paste image';
            removeImageBtn.title = 'Put the picture on the clipboard on this node';
            removeImageBtn.type = 'button';
            removeImageBtn.style.flex = '1';
            removeImageBtn.style.background = 'var(--control-bg)';
            removeImageBtn.style.color = 'var(--text)';
            removeImageBtn.style.border = '1px solid var(--border)';
            removeImageBtn.style.borderRadius = '5px';
            removeImageBtn.style.padding = '6px 10px';
            removeImageBtn.style.cursor = 'pointer';
            removeImageBtn.onmousedown = (e) => e.preventDefault();
            removeImageBtn.onclick = () => { if (this.nodeBeingEdited) this.captureNodePhotoFromClipboard(this.nodeBeingEdited); };

            imageActionsRow.appendChild(removeImageBtn);

            // Copy this node and everything under it, and paste a copied branch under
            // another node - including one copied from a different flowchart. One
            // line, buttons the same height as the row above.
            imageActionsRow.style.flexWrap = 'nowrap';
            removeImageBtn.style.whiteSpace = 'nowrap';
            const makeBranchBtn = (label, title, onClick) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = label;
                b.title = title;
                b.style.flex = '1';
                b.style.whiteSpace = 'nowrap';
                b.style.background = 'var(--control-bg)';
                b.style.color = 'var(--text)';
                b.style.border = '1px solid var(--border)';
                b.style.borderRadius = '5px';
                b.style.padding = '6px 10px';
                b.style.cursor = 'pointer';
                b.onmousedown = (e) => e.preventDefault();
                b.onclick = onClick;
                return b;
            };
            imageActionsRow.appendChild(makeBranchBtn('📋 Copy branch', 'Copy this node and everything under it', () => this.copyNodeBranch()));
            imageActionsRow.appendChild(makeBranchBtn('📥 Paste branch', 'Paste the copied branch under this node (or into it, if it is empty)', () => this.pasteNodeBranch()));
            this.nodeEditPopup.insertBefore(imageActionsRow, pughAddRow.nextSibling);

            // Mobile-only: folds/unfolds every row except colors/move (this
            // one) - see the CSS media query hiding this on desktop, where
            // there's already room to show everything at once.
            const foldToggleBtn = document.createElement('button');
            foldToggleBtn.id = 'node-edit-fold-toggle-btn';
            foldToggleBtn.type = 'button';
            foldToggleBtn.textContent = '+';
            foldToggleBtn.title = 'Show/hide more options';
            foldToggleBtn.style.background = 'var(--control-bg)';
            foldToggleBtn.style.color = 'var(--text)';
            foldToggleBtn.style.border = '1px solid var(--border)';
            foldToggleBtn.style.borderRadius = '5px';
            foldToggleBtn.style.padding = '6px 12px';
            foldToggleBtn.style.cursor = 'pointer';
            foldToggleBtn.onmousedown = (e) => e.preventDefault();
            foldToggleBtn.onclick = () => {
                this._nodeEditMenuFolded = !this._nodeEditMenuFolded;
                try { localStorage.setItem('node-edit-menu-folded', this._nodeEditMenuFolded ? '1' : '0'); } catch (e) { /* not remembered */ }
                this.applyNodeEditMenuFoldState();
            };
            colorBtns.appendChild(foldToggleBtn);
        }

        this.applyNodeEditMenuFoldState();

        Array.from(colorBtns.children).forEach(btn => {
            if (btn.textContent === 'Green' && d.data.color === '#00a67e') {
                btn.style.outline = '2px solid #00a67e';
            } else if (btn.textContent === 'Pink' && d.data.color === '#e75480') {
                btn.style.outline = '2px solid #e75480';
            } else if (btn.textContent === 'Blue' && d.data.color === '#0074d9') {
                btn.style.outline = '2px solid #0074d9';
            } else if (btn.textContent === 'Yellow' && d.data.color === '#ffcc00') {
                btn.style.outline = '2px solid #ffcc00';
            } else if (btn.textContent === 'Empty' && this.isPlaceholderNodeData(d.data)) {
                btn.style.outline = '2px solid #323a4a';
            } else {
                btn.style.outline = 'none';
            }
        });

        this.nodeEditPopup.style.display = 'block';
        // The textarea must be visible (display:block on the popup) before scrollHeight
        // reflects real content, so resize here rather than only right after setting .value.
        this.resizeNodeEditInput();

        const isMobile = window.matchMedia('(max-width: 600px)').matches;
        // Default view: desktop shows the reflection panel (if any) automatically
        // alongside this popup, as it always has. Mobile defaults to the node edit menu
        // (this popup + the radial popup buttons on the canvas); the toggle button
        // switches to the reflection/question-boxes view instead, when available.
        this._reflectionPanelActive = !isMobile;
        this.nodeEditInput.focus();
        this.nodeEditInput.select();

        this._nodePopupAnchorBottom = null;
        this.positionNodeEditPopupForMobile();
        this.updateReflectionPanel(d);
    }

    // On mobile, positions the node edit popup's top edge halfway between the center of
    // the top half of the screen (25% - where the node is centered, see
    // centerNodeOnMobile) and the vertical midline (50%), i.e. 37.5% down the screen,
    // then nudges it down by one popup button's height (40px, matching btnHeight in
    // refreshRadialButtons) for extra clearance from the node/buttons above. This keeps
    // it clear of the node above without depending on the keyboard's actual height.
    positionNodeEditPopupForMobile() {
        const isMobile = window.matchMedia('(max-width: 600px)').matches;
        if (!isMobile) {
            // Desktop: keep the popup centered on the window (not "snapped" to wherever
            // the clicked node happens to be), and clear of the bottom-right control
            // buttons (Undo, Reset View, Export, etc.) - those wrap onto more rows the
            // narrower the window gets, so their height is measured live instead of
            // assuming a fixed offset.
            this.nodeEditPopup.style.position = 'fixed';
            this.nodeEditPopup.style.left = '50%';
            this.nodeEditPopup.style.transform = 'translateX(-50%)';
            this.nodeEditPopup.style.top = '';
            this.nodeEditPopup.style.maxHeight = '';

            let clearance = 80;
            if (this.resetViewBtn) {
                const controlsEl = this.resetViewBtn.closest('.reset-view-controls');
                if (controlsEl) {
                    const rect = controlsEl.getBoundingClientRect();
                    if (rect.height > 0) {
                        clearance = (window.innerHeight - rect.top) + 20;
                    }
                }
            }
            this.nodeEditPopup.style.bottom = clearance + 'px';
            return;
        }

        this.nodeEditPopup.style.position = 'absolute';
        this.nodeEditPopup.style.left = '50%';
        this.nodeEditPopup.style.transform = 'translateX(-50%)';

        const POPUP_BTN_HEIGHT = 40;
        const viewportHeight = window.innerHeight;
        const topPosition = (viewportHeight * 0.375) + POPUP_BTN_HEIGHT;

        // The first time it's shown, it's placed by its top edge as before, and
        // the resulting bottom edge is remembered. From then on the *bottom*
        // edge is what stays put (clamped above the on-screen keyboard), so as
        // the text wraps onto more lines the box grows upward instead of its
        // last line sliding down behind the keyboard.
        if (this._nodePopupAnchorBottom == null) {
            this.nodeEditPopup.style.top = topPosition + 'px';
            this.nodeEditPopup.style.bottom = 'auto';
            this.nodeEditPopup.style.maxHeight = Math.max(120, viewportHeight - topPosition - 20) + 'px';
            this._nodePopupAnchorBottom = topPosition + this.nodeEditPopup.offsetHeight;
        }
        const keyboardTop = viewportHeight - this.getKeyboardInset();
        const bottomEdge = Math.min(this._nodePopupAnchorBottom, keyboardTop - 8);
        this.nodeEditPopup.style.top = 'auto';
        this.nodeEditPopup.style.bottom = Math.max(0, viewportHeight - bottomEdge) + 'px';
        this.nodeEditPopup.style.maxHeight = Math.max(120, bottomEdge - 70) + 'px';
    }

    // How much of the bottom of the screen the on-screen keyboard currently
    // covers. The app asks browsers to overlay the keyboard on top of the page
    // instead of resizing it (see the viewport meta tag), and in that mode
    // Chrome only reports it through navigator.virtualKeyboard, while iOS
    // shrinks the visual viewport instead - so both are checked.
    getKeyboardInset() {
        let inset = 0;
        try {
            const vk = navigator.virtualKeyboard;
            if (vk && vk.boundingRect) inset = vk.boundingRect.height || 0;
        } catch (err) { /* unsupported */ }
        const vv = window.visualViewport;
        if (vv) inset = Math.max(inset, window.innerHeight - vv.height - vv.offsetTop);
        return Math.max(0, inset);
    }

    // Runs whenever the keyboard opens/closes/changes height.
    handleKeyboardChange() {
        const inset = this.getKeyboardInset();
        document.documentElement.style.setProperty('--kb-inset', inset + 'px');
        if (this.nodeBeingEdited && window.matchMedia('(max-width: 600px)').matches) {
            this.positionNodeEditPopupForMobile();
        }
        // visualViewport also fires scroll/resize while the person is simply
        // scrolling (the address bar sliding away resizes it) - only an actual
        // keyboard open/close/resize should pull the view back to the caret,
        // never ordinary scrolling.
        if (inset !== this._lastKeyboardInset) {
            this._lastKeyboardInset = inset;
            this.ensureNotesCaretVisible();
        }
    }

    setupKeyboardTracking() {
        const handler = () => this.handleKeyboardChange();
        try {
            if (navigator.virtualKeyboard) navigator.virtualKeyboard.addEventListener('geometrychange', handler);
        } catch (err) { /* unsupported */ }
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', handler);
            window.visualViewport.addEventListener('scroll', handler);
        }
    }

    // Updates one node's on-screen text/box directly, without touching any other DOM
    // element or rebinding the zoom behavior. Used when a text edit is saved mid-pan,
    // where a full renderFlowchart (which tears down and rebuilds the whole SVG) would
    // disrupt the active gesture. This only fixes up the edited node itself - any
    // knock-on layout changes (siblings shifting, etc.) are corrected by the real
    // renderFlowchart once the gesture ends.
    quickPatchNodeText(d) {
        if (!d || !d.data) return;
        const selectedData = d.data;
        const nodeEls = d3.selectAll('#flowchart .node');
        if (nodeEls.empty()) return;
        let targetEl = null;
        nodeEls.each(function(nd) {
            if (nd && nd.data === selectedData) targetEl = this;
        });
        if (!targetEl) return;

        const NODE_WIDTH = this.NODE_WIDTH;
        const LINE_HEIGHT = 18;
        const PADDING_Y = 12;
        const FONT_SIZE = 13;
        const FONT_FAMILY = 'Arial, sans-serif';

        const measureTextWidth = (text) => this.measureNodeTextWidth(text);

        const rawName = selectedData.name || '';
        const wrapAtWidth = (width) => {
            const words = rawName.split(/(\s+)/);
            let lines = [];
            let current = '';
            words.forEach(word => {
                const testLine = (current + word).trim();
                if (testLine && measureTextWidth(testLine) > width - 24) {
                    if (current) lines.push(current.trim());
                    current = word.trim();
                } else {
                    current += word;
                }
            });
            if (current.trim()) lines.push(current.trim());
            return lines.length ? lines : [rawName || ''];
        };

        // Mirrors the same MAX_CENTERED_LINES box-growth-then-widen handling as
        // the main renderFlowchart rendering (see there for the full
        // explanation) - kept in sync so a text edit patched in place mid-gesture
        // doesn't jump to a differently-shaped box once the real renderFlowchart
        // runs at gesture end.
        const MAX_CENTERED_LINES = 5;
        const WIDTH_STEP = 20;
        let boxWidth = this.nodeFitWidth(rawName, NODE_WIDTH);
        let finalLines = wrapAtWidth(boxWidth);
        while (finalLines.length > MAX_CENTERED_LINES) {
            boxWidth += WIDTH_STEP;
            finalLines = wrapAtWidth(boxWidth);
        }
        d._boxWidth = boxWidth;
        d._lines = finalLines;

        const PHOTO_H = 80;
        const PHOTO_GAP = 14;
        const photoExtra = selectedData._nodePhotoUrl ? (PHOTO_H + PHOTO_GAP) : 0;

        const rectHeight = finalLines.length * LINE_HEIGHT + PADDING_Y + photoExtra;
        const cappedHalfHeight = (Math.min(finalLines.length, MAX_CENTERED_LINES) * LINE_HEIGHT + PADDING_Y + photoExtra) / 2;
        const boxTop = -cappedHalfHeight;
        const centerOffset = boxTop + rectHeight / 2;

        const g = d3.select(targetEl);
        g.select('rect')
            .attr('width', boxWidth)
            .attr('x', -boxWidth / 2)
            .attr('height', rectHeight)
            .attr('y', boxTop);

        const text = g.select('text');
        text.selectAll('tspan').remove();
        finalLines.forEach((line, i, arr) => {
            text.append('tspan')
                .attr('x', 0)
                .attr('y', (i - (arr.length - 1) / 2) * LINE_HEIGHT + 4 - photoExtra / 2 + centerOffset)
                .text(line);
        });
        g.select('image').attr('y', (rectHeight / 2) - PHOTO_H - 10 + centerOffset);
        if (selectedData._collapsed) {
            if (this.orientation === 'LR') {
                text.append('tspan')
                    .attr('x', NODE_WIDTH / 2 + 16)
                    .attr('y', 4)
                    .attr('fill', '#ffffff')
                    .attr('font-size', FONT_SIZE + 3)
                    .text('▶');
            } else {
                text.append('tspan')
                    .attr('x', 0)
                    .attr('y', finalLines.length * LINE_HEIGHT / 2 + 25 + photoExtra + centerOffset)
                    .attr('fill', '#ffffff')
                    .attr('font-size', FONT_SIZE + 3)
                    .text('▼');
            }
        }
    }

    saveNodeEdit(deferRender = false) {
        if (!this.nodeBeingEdited) return;
        const originalData = this.nodeBeingEdited.data;
        const wasPlaceholderLook = this.isPlaceholderNodeData(originalData) || originalData.color === this.getPlaceholderColor();
        const isRootPlaceholder = this.isRootPlaceholderNode(this.nodeBeingEdited);
        let newName = this.getNodeNameFromInput(originalData.color);

        // If the field reads back empty (e.g. a just-created node whose input we
        // deliberately cleared for typing, then the user panned away before typing
        // anything) don't blank out its name - keep whatever it already was.
        if (!newName.trim() && originalData.name && originalData.name.trim()) {
            newName = originalData.name;
        }

        // Add " (Simplify?)" suffix for green leaf nodes (only once there's an actual
        // name - otherwise a freshly created, not-yet-typed-into node would end up
        // saved as the broken " (Simplify?)" with no real name at all).
        if (newName.trim() && this.isLeafNode(this.nodeBeingEdited) && this.isGreenNode(this.nodeBeingEdited)) {
            newName = newName + ' (Simplify?)';
        }

        const nameChanged = newName !== originalData.name;
        const needsWrap = isRootPlaceholder && originalData.color !== this.getPlaceholderColor();

        if (nameChanged || needsWrap) {
            this.pushUndo();
            // markNodeAsReal is a no-op on a node that was never placeholder-flagged or
            // placeholder-colored, so it's safe to call any time the name actually
            // changed - this also catches a newly created sibling that starts out
            // *looking* like a placeholder (blank name, placeholder-gray color) without
            // necessarily carrying the _isPlaceholder flag itself, so its color still
            // resets to green once a real name is typed in.
            if (wasPlaceholderLook) {
                this.markNodeAsReal(originalData);
            }
            originalData.name = newName;
            if (this.resyncMorphRows()) {
                this.renderMorphPanel();
                this.autosave();
            }
            if (needsWrap) {
                this.rootData = this.wrapRootWithPlaceholder(this.rootData);
            }
            this.ensureRightmostPlaceholderNodes(this.rootData);
            this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
            if (deferRender) {
                // Recreating the SVG right now would break an in-progress pan/zoom
                // gesture's pointer tracking (causing the next gesture to jump), so hold
                // off until the gesture actually finishes (see the zoom behavior's 'end'
                // handler). The data above is already fully committed either way; patch
                // the node's on-screen text immediately so the edit is visible right
                // away instead of only after the pan ends.
                this._deferredRenderPending = true;
                try {
                    this.quickPatchNodeText(this.nodeBeingEdited);
                } catch (err) {
                    console.error('Error patching node text in place:', err);
                }
            } else if (this.canPatchInPlace(this.nodeBeingEdited, wasPlaceholderLook)) {
                // Same box as before (lines and width): only this node's text is
                // redrawn, not the whole chart (a big chart took a quarter of a
                // second or more to redraw after every edit).
            } else {
                const editedRef = this.nodeBeingEdited;
                this.renderFlowchart(this.rootData);
                if (!this.nodeBeingEdited) {
                    this.nodeBeingEdited = editedRef;
                }
            }
        }
        this.autosave();
        this.hideContextMenu();
    }

    // An ordinary node whose new name still fits the same box: its text is patched
    // where it is (true), else the chart needs redrawing (false). Not for nodes the
    // other parts follow (Kanban, criteria, Gantt) - their redraw keeps those in step.
    canPatchInPlace(d, wasPlaceholderLook) {
        if (!d || !d.data || wasPlaceholderLook || this._critView || !Array.isArray(d._lines) || d.data._collapsed) return false;
        for (let a = d; a; a = a.parent) {
            const x = a.data;
            if (x && (x._kanban || x._critG || x._critId || x._critOn || x._kbColView || x._colViewId || x._gantt || x._critHost !== undefined)) return false;
        }
        if (d.data._crit && typeof this.critHasContent === 'function' && this.critHasContent(d.data)) return false;
        const lines = d._lines.length;
        const width = d._boxWidth;
        try { this.quickPatchNodeText(d); } catch (e) { return false; }
        if (d._lines.length !== lines || d._boxWidth !== width) return false;
        // What the full redraw would have painted on top.
        try { if (typeof this.paintCritGlobal === 'function') this.paintCritGlobal(); } catch (e) { /* drawn next time */ }
        return true;
    }

    moveNodeInSiblings(d, direction) {
        if (!d.parent) return;
        const siblings = d.parent.data.children;
        const idx = siblings.indexOf(d.data);
        if (idx === -1) return;
        const newIdx = idx + direction;
        if (newIdx < 0 || newIdx >= siblings.length) return;
        this.pushUndo();
        [siblings[idx], siblings[newIdx]] = [siblings[newIdx], siblings[idx]];
        this.renderFlowchart(this.rootData);
        let found = null;
        d3.hierarchy(this.rootData).each(node => {
            if (node.data === d.data) found = node;
        });
        if (found) {
            const renderedNode = this.findRenderedNode(d.data) || found;
            this.centerNodeOnMobile(renderedNode, () => this.showNodeEditPopup(found));
        }
        this.autosave();
    }

    hideNodeEditPopup(save = true, deferRender = false) {
        this._pendingNodeSave = false;
        if (save) this.saveNodeEdit(deferRender);
        this._nodePopupAnchorBottom = null;
        this.nodeEditPopup.style.display = 'none';
        document.body.classList.remove('node-editing');
        this.nodeBeingEdited = null;
        this._suppressPopupHide = false;
        // Removes the *whole* color+move wrapper, not just the color buttons
        // inside it - showNodeEditPopup's "(!colorBtns)" guard only recreates
        // colorBtns/moveBtnsRow together as a matched pair, so leaving the
        // wrapper (and the move-buttons row still inside it) behind here left
        // an orphaned, colorBtns-less move-arrows row every time the popup
        // was closed and reopened - one more piling up on each cycle.
        const colorAndMoveWrap = document.getElementById('node-color-and-move-wrap');
        if (colorAndMoveWrap) colorAndMoveWrap.remove();
        const pughAddRow = document.getElementById('node-pugh-add-row');
        if (pughAddRow) pughAddRow.remove();
        const imageActionsRow = document.getElementById('node-image-actions-row');
        if (imageActionsRow) imageActionsRow.remove();
        this.applyMobileViewState();
    }

    // Resolves a node's raw data object back to its currently-rendered hierarchy node -
    // the one bound to the actual DOM element, which has real .x/.y coordinates from the
    // last layout pass. A fresh d3.hierarchy(this.rootData) call, by contrast, builds new
    // node wrappers with no coordinates at all (no layout algorithm has run on them),
    // which is only safe to use for their .data - never for positioning.
    findRenderedNode(nodeData) {
        if (!nodeData) return null;
        let found = null;
        d3.selectAll('#flowchart .node').each(function(nd) {
            if (nd && nd.data === nodeData) found = nd;
        });
        return found;
    }

    // Returns the guided question set for a node's current color, or null if the node
    // isn't an Assumption (pink) or Simplify (green) node.
    getReflectionQuestions(nodeData) {
        if (!nodeData) return null;
        if (nodeData.color === '#e75480') return this.ASSUMPTION_QUESTIONS;
        if (nodeData.color === '#00a67e') return this.SIMPLIFY_QUESTIONS;
        return null;
    }

    // Wires up the reflection panel's close button, drag-to-resize handle (desktop), and
    // mobile full-screen toggle button. Called once from the constructor.
    setupReflectionPanel() {
        if (this.reflectionPanelClose) {
            this.reflectionPanelClose.addEventListener('click', () => this.hideReflectionPanel());
        }

        if (this.notesUnfoldBtn) {
            this.notesUnfoldBtn.addEventListener('click', () => this.unfoldNotesSection());
        }

        if (this.reflectionPanelResizeHandle) {
            let dragging = false;
            let startX = 0;
            let startY = 0;
            let startWidth = 0;
            let startHeight = 0;
            const onMove = (clientX, clientY) => {
                if (!dragging) return;
                if (this._panelDock === 'bottom') {
                    // Dragging the top edge up makes the panel taller.
                    const maxHeight = window.innerHeight * 0.85;
                    const newHeight = Math.max(140, Math.min(startHeight - (clientY - startY), maxHeight));
                    this._panelBottomHeight = newHeight;
                    this.reflectionPanel.style.height = newHeight + 'px';
                } else {
                    const delta = (this._panelDock === 'right' ? -1 : 1) * (clientX - startX);
                    const maxWidth = window.innerWidth * 0.8;
                    const newWidth = Math.max(220, Math.min(startWidth + delta, maxWidth));
                    this._reflectionPanelWidth = newWidth;
                    this.reflectionPanel.style.width = newWidth + 'px';
                }
                this.updateStickyAncestors();
            };
            const begin = (clientX, clientY) => {
                dragging = true;
                startX = clientX;
                startY = clientY;
                const rect = this.reflectionPanel.getBoundingClientRect();
                startWidth = rect.width;
                startHeight = rect.height;
            };
            const onEnd = () => {
                if (!dragging) return;
                dragging = false;
                document.body.style.userSelect = '';
                if (this._panelDock === 'bottom') localStorage.setItem('reflection-panel-height', String(Math.round(this._panelBottomHeight)));
                else localStorage.setItem('reflection-panel-width', String(this._reflectionPanelWidth));
            };
            this.reflectionPanelResizeHandle.addEventListener('mousedown', (e) => {
                begin(e.clientX, e.clientY);
                document.body.style.userSelect = 'none';
                e.preventDefault();
            });
            window.addEventListener('mousemove', (e) => onMove(e.clientX, e.clientY));
            window.addEventListener('mouseup', onEnd);
            this.reflectionPanelResizeHandle.addEventListener('touchstart', (e) => {
                begin(e.touches[0].clientX, e.touches[0].clientY);
            }, { passive: true });
            window.addEventListener('touchmove', (e) => {
                if (!dragging) return;
                // Non-passive so preventDefault can stop the browser from claiming this
                // as a page scroll/swipe gesture based on the drag's initial direction
                // (see the equivalent fix on the notes resize handle for the same bug).
                e.preventDefault();
                onMove(e.touches[0].clientX, e.touches[0].clientY);
            }, { passive: false });
            window.addEventListener('touchend', onEnd);
        }
    }

    // ----- Panel docked left, right or along the bottom (desktop) -----
    applyPanelDock() {
        const bottom = this._panelDock === 'bottom';
        const right = this._panelDock === 'right';
        document.body.classList.toggle('panel-bottom', bottom);
        document.body.classList.toggle('panel-right', right);
        const panel = this.reflectionPanel;
        if (!panel) return;
        if (bottom) {
            const h = this._panelBottomHeight || Math.round(window.innerHeight * 0.4);
            panel.style.width = '';
            panel.style.height = Math.max(140, Math.min(h, Math.round(window.innerHeight * 0.85))) + 'px';
        } else {
            panel.style.height = '';
            panel.style.width = this._reflectionPanelWidth + 'px';
        }
        if (this.panelDockBtn) {
            this.panelDockBtn.title = bottom ? `Move this panel to the ${this._panelSide} of the screen` : 'Move this panel to the bottom of the screen';
            this.panelDockBtn.innerHTML = bottom ? '&#11026;' : '&#11027;';
        }
        if (this.panelSideBtn) {
            this.panelSideBtn.title = right ? 'Swap this panel to the left side of the screen' : 'Swap this panel to the right side of the screen';
        }
        if (this.hamburgerPanelDockBtn) {
            this.hamburgerPanelDockBtn.innerHTML = bottom ? `&#11026; Panel to ${this._panelSide}` : '&#11027; Panel to bottom';
        }
    }

    // Desktop: the panel's button for swapping which side of the screen it sits on.
    swapPanelSide() {
        this._panelSide = this._panelSide === 'right' ? 'left' : 'right';
        try { localStorage.setItem('panel-side', this._panelSide); } catch (err) { /* storage blocked */ }
        if (this._panelDock !== 'bottom') this._panelDock = this._panelSide;
        this.refreshPanelDock();
    }

    togglePanelDock() {
        this._panelDock = this._panelDock === 'bottom' ? this._panelSide : 'bottom';
        this.refreshPanelDock();
    }

    refreshPanelDock() {
        try { localStorage.setItem('panel-dock', this._panelDock); } catch (err) { /* storage blocked */ }
        // Clear the other side's fixed size before re-applying.
        this.reflectionPanel.style.width = '';
        this.reflectionPanel.style.height = '';
        this.applyMobileViewState();
        this.applyPanelDock();
        this.updateStickyAncestors();
        requestAnimationFrame(() => this.updateStickyAncestors());
    }

    // Shows/updates/hides the reflection panel for whichever node was just
    // opened/selected. Called from showNodeEditPopup so it tracks node selection.
    // Turns a plain textarea into an auto-bulleting, auto-growing list: every line gets
    // a leading bullet, Enter starts a new bulleted line instead of a bare newline, and
    // the box grows taller to fit its content instead of scrolling internally.
    resizeReflectionAnswer(textarea) {
        textarea.style.height = 'auto';
        textarea.style.height = (textarea.scrollHeight + 2) + 'px';
    }

    setupBulletAnswerTextarea(textarea, onChange) {
        const BULLET = '\u2022 ';

        const ensureLeadingBullet = () => {
            if (textarea.value && !textarea.value.startsWith('\u2022')) {
                const cursor = textarea.selectionStart;
                textarea.value = BULLET + textarea.value;
                textarea.selectionStart = textarea.selectionEnd = cursor + BULLET.length;
            }
        };

        // Collapses however many spaces follow the bullet on the current line down to
        // exactly one, so there's always a single space between the bullet and the text
        // no matter how many spaces were typed or pasted in.
        const normalizeCurrentLineSpacing = () => {
            const value = textarea.value;
            const cursor = textarea.selectionStart;
            const lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
            let lineEnd = value.indexOf('\n', cursor);
            if (lineEnd === -1) lineEnd = value.length;
            const line = value.slice(lineStart, lineEnd);
            const match = line.match(/^\u2022( *)/);
            if (match && match[1].length !== 1) {
                const rebuilt = BULLET + line.slice(match[0].length);
                const delta = rebuilt.length - line.length;
                textarea.value = value.slice(0, lineStart) + rebuilt + value.slice(lineEnd);
                textarea.selectionStart = textarea.selectionEnd = Math.max(lineStart, cursor + delta);
            }
        };

        textarea.addEventListener('focus', () => {
            if (!textarea.value) {
                textarea.value = BULLET;
                textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
            } else {
                ensureLeadingBullet();
            }
            this.resizeReflectionAnswer(textarea);
        });

        textarea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const start = textarea.selectionStart;
                const end = textarea.selectionEnd;
                const insertion = '\n' + BULLET;
                textarea.value = textarea.value.slice(0, start) + insertion + textarea.value.slice(end);
                const newPos = start + insertion.length;
                textarea.selectionStart = textarea.selectionEnd = newPos;
                this.resizeReflectionAnswer(textarea);
                onChange(textarea.value);
            }
        });

        textarea.addEventListener('input', () => {
            ensureLeadingBullet();
            normalizeCurrentLineSpacing();
            this.resizeReflectionAnswer(textarea);
            onChange(textarea.value);
        });
    }

    updateReflectionPanel(d) {
        if (!d || !d.data) {
            this._reflectionQuestions = null;
            this._reflectionNodeData = null;
            this.reflectionPanelBody.innerHTML = '';
            this.applyMobileViewState();
            return;
        }
        const questions = this.getReflectionQuestions(d.data);
        this._reflectionQuestions = questions;
        if (!questions) {
            this._reflectionNodeData = null;
            this.reflectionPanelBody.innerHTML = '';
            this.applyMobileViewState();
            return;
        }

        const nodeData = d.data;
        this._reflectionNodeData = nodeData;
        if (!Array.isArray(nodeData._reflectionAnswers)) {
            nodeData._reflectionAnswers = [];
        }

        this.reflectionPanelBody.innerHTML = '';

        const titleEl = document.createElement('div');
        titleEl.className = 'reflection-panel-subtitle';
        titleEl.style.fontWeight = 'bold';
        titleEl.style.marginBottom = '-6px';
        titleEl.textContent = nodeData.color === '#e75480'
            ? 'Assumption Questions'
            : 'Simplify Questions';
        this.reflectionPanelBody.appendChild(titleEl);

        questions.forEach((question, i) => {
            const wrap = document.createElement('div');

            const label = document.createElement('div');
            label.className = 'reflection-question';
            label.textContent = question;

            const textarea = document.createElement('textarea');
            textarea.className = 'reflection-answer';
            textarea.rows = 1;
            textarea.value = nodeData._reflectionAnswers[i] || '';
            this.setupBulletAnswerTextarea(textarea, (value) => {
                nodeData._reflectionAnswers[i] = value;
                this._pendingReflectionSave = true;
            });
            textarea.addEventListener('blur', () => {
                if (this._pendingReflectionSave) {
                    this._pendingReflectionSave = false;
                    this.autosave();
                }
            });

            wrap.appendChild(label);
            wrap.appendChild(textarea);
            this.reflectionPanelBody.appendChild(wrap);
        });

        this.applyMobileViewState();
        this.reflectionPanelBody.querySelectorAll('.reflection-answer').forEach(ta => {
            this.resizeReflectionAnswer(ta);
        });
    }

    // Explicit close (the X button): dismiss whichever left-panel view is currently
    // showing (questions or Pugh Matrix) without forgetting its underlying state -
    // otherwise the mobile toggle button would vanish since there'd be nothing left
    // to toggle to. Notes has no active flag of its own since it's always visible
    // alongside whichever view is open.
    hideReflectionPanel() {
        if (this._leftPanelMode === 'pugh') {
            this._pughPanelActive = false;
        } else if (this._leftPanelMode === 'morph') {
            this._morphPanelActive = false;
        } else if (this._leftPanelMode === 'notes') {
            this._notesTabActive = false;
        } else {
            this._reflectionPanelActive = false;
        }
        this.unfoldNotesSection();
        this.applyMobileViewState();
        if (this.nodeEditPopup.style.display === 'block' &&
            window.matchMedia('(max-width: 600px)').matches) {
            this.nodeEditInput.focus();
            this.nodeEditInput.select();
        }
    }

    // Full reset: used when switching/creating flowcharts, where any previous node's
    // reflection state (and its availability) no longer applies at all. Also resets
    // the Pugh Matrix and the global Notes back to their per-flowchart defaults;
    // loadFlowchartFromList fills them back in from saved data right after this
    // runs, if any was saved.
    resetReflectionState() {
        this._reflectionQuestions = null;
        this._reflectionNodeData = null;
        this._reflectionPanelActive = false;
        this.reflectionPanelBody.innerHTML = '';
        this._leftPanelMode = 'questions';
        this._pughPanelActive = false;
        this._morphPanelActive = false;
        this._notesFolded = false;
        this.pughMatrices = this.getDefaultPughMatrices();
        this.activePughMatrixId = this.pughMatrices[0].id;
        this.morphMatrices = this.getDefaultMorphMatrices();
        this.activeMorphMatrixId = this.morphMatrices[0].id;
        this.notesTabs = this.getDefaultNotesTabs();
        this.activeNotesTabId = this.notesTabs[0].id;
        this.notesPinned = null;
        this.notesDrawings = {};
        this.notesImages = {};
        this.updateLeftPanelTabs();
        this.renderNotesPanel();
        this.applyMobileViewState();
    }

    // Single source of truth for what's visible on screen: the node edit popup, the
    // left panel (questions or Pugh Matrix, whichever tab is active, with the global
    // Notes strip always visible underneath), and the mobile toggle button. On
    // desktop, the left panel (when available and not dismissed) sits beside the node
    // edit popup as always. On mobile, the node edit menu is the default view; the
    // toggle button - shown only when the current node actually has a
    // reflection/question set - switches to a full-screen view of that panel instead,
    // hiding the node edit menu while active. The Pugh Matrix tab is driven by its own
    // independent active flag, tied to nothing about node selection, so switching
    // nodes never yanks it away or forces it open.
    applyMobileViewState() {
        const isMobile = window.matchMedia('(max-width: 600px)').matches;
        // Visibility of the Questions tab should only depend on whether that tab is
        // active, same as Pugh - NOT on whether a node with guided questions happens
        // to be loaded right now. Tying it to _reflectionQuestions meant tapping the
        // Questions tab with no such node selected computed panelActive as false and
        // closed the whole panel instead of just showing its (empty) Questions view.
        const questionsActive = this._reflectionPanelActive;
        const panelActive = this._leftPanelMode === 'pugh' ? this._pughPanelActive
            : this._leftPanelMode === 'morph' ? this._morphPanelActive
            : this._leftPanelMode === 'notes' ? this._notesTabActive
            : questionsActive;

        this.updateNotesDocScrollMode(isMobile && panelActive && this._leftPanelMode === 'notes');

        if (!isMobile) {
            if (this._notesFolded) this.unfoldNotesSection();
            this.reflectionPanel.style.display = panelActive ? 'flex' : 'none';
            this.applyPanelDock();
            this.updateStickyAncestors();
            this.applyPendingFit();
            return;
        }

        this.reflectionPanel.style.display = panelActive ? 'flex' : 'none';
        this.nodeEditPopup.style.display = (!panelActive && this.nodeBeingEdited) ? 'block' : 'none';
        this.updateStickyAncestors();
        this.applyPendingFit();
    }

    // Toggles between the node edit menu and the reflection/question-boxes view on
    // mobile. Switching to the text-boxes view is also when the keyboard closes (the
    // node edit input is hidden); switching back re-focuses it.
    toggleMobileFieldsVisibility() {
        if (!this._reflectionQuestions) return;
        this._reflectionPanelActive = !this._reflectionPanelActive;
        this.applyMobileViewState();
        if (this._reflectionPanelActive) {
            if (document.activeElement === this.nodeEditInput) {
                this.nodeEditInput.blur();
            }
        } else if (this.nodeEditPopup.style.display === 'block') {
            this.nodeEditInput.focus();
            this.nodeEditInput.select();
        }
    }

    // On mobile, editing Notes hides the Questions/Pugh Matrix content sitting above
    // it so the on-screen keyboard has room, leaving just a "Show" button in the
    // header to bring it back. Desktop always shows everything, so this is a no-op
    // there.
    foldNotesSection() {
        if (!window.matchMedia('(max-width: 600px)').matches) return;
        if (this._notesFolded) return;
        // On the mobile Notes tab, editing hides the whole Questions/Pugh/
        // Morph/Notes header; the Show button (moved into the toolbar, see
        // placeNotesToolbarExtras) brings it back.
        if (this._leftPanelMode === 'notes') {
            this._notesFolded = true;
            document.body.classList.add('notes-header-folded');
            return;
        }
        this._notesFolded = true;
        if (this.leftPanelMain) this.leftPanelMain.style.display = 'none';
        if (this.leftPanelTabsContainer) this.leftPanelTabsContainer.style.display = 'none';
        if (this.leftPanelZoomControls) this.leftPanelZoomControls.style.display = 'none';
        if (this.notesUnfoldBtn) this.notesUnfoldBtn.style.display = 'inline-flex';
    }

    // Reverses foldNotesSection - restores the Questions/Pugh Matrix content and tabs,
    // and blurs the Notes textarea (closing the on-screen keyboard) since the whole
    // point of tapping "Show" is to get back to editing/viewing that content instead.
    unfoldNotesSection() {
        this._notesFolded = false;
        document.body.classList.remove('notes-header-folded');
        if (this.leftPanelMain) this.leftPanelMain.style.display = '';
        if (this.leftPanelTabsContainer) this.leftPanelTabsContainer.style.display = '';
        if (this.leftPanelZoomControls) this.leftPanelZoomControls.style.display = '';
        if (this.notesUnfoldBtn) this.notesUnfoldBtn.style.display = 'none';
        if (this.notesEditor && this.notesEditor.ui.focusTracker.isFocused) {
            const domRoot = this.notesEditor.editing.view.getDomRoot();
            if (domRoot) domRoot.blur();
        }
        // Bringing the tab header back pushes the text down and the keyboard
        // closing resizes the page - the browser answers with scroll
        // adjustments, which the scroll-driven hide would read as the person
        // scrolling down and slide the whole menu away. Keep the menu put.
        if (document.body.classList.contains('notes-doc-scroll')) {
            this.showNotesMenu();
            this.lockNotesMenu(1500);
        }
    }

    // ===== PUGH MATRIX =====
    // A decision matrix living in the same left-hand panel as the reflection
    // questions, switchable via the Questions/Pugh Matrix tabs at the top. Criteria
    // (rows) each carry a weight (default 1); solutions (columns) can be added,
    // deleted, and either typed directly or "armed" so that clicking a node in the
    // flowchart copies that node's name in as the column heading.

    nextPughId(prefix) {
        this._pughIdCounter = (this._pughIdCounter || 0) + 1;
        return `${prefix}-${Date.now().toString(36)}-${this._pughIdCounter}`;
    }

    // Pugh Matrix tabs: this.pughMatrices holds every tab, this.activePughMatrixId
    // points at whichever one is currently shown/edited. this.pughMatrix is a
    // read-only view of the active tab - the huge majority of existing code just
    // reads/mutates its properties (m.criteria.push(...), m.columns = ..., etc.)
    // and keeps working unchanged, since it's the same live object reference.
    // Whole-tab replacement (add/delete/switch tabs, loading a saved flowchart)
    // goes through pughMatrices/activePughMatrixId directly instead.
    get pughMatrix() {
        if (!Array.isArray(this.pughMatrices) || this.pughMatrices.length === 0) {
            this.pughMatrices = this.getDefaultPughMatrices();
            this.activePughMatrixId = this.pughMatrices[0].id;
        }
        let m = this.pughMatrices.find(t => t.id === this.activePughMatrixId);
        if (!m) {
            m = this.pughMatrices[0];
            this.activePughMatrixId = m.id;
        }
        return m;
    }

    getDefaultPughMatrix(name) {
        return {
            id: this.nextPughId('tab'),
            name: name || 'Matrix 1',
            criteria: [],
            columns: [
                { id: this.nextPughId('col'), title: 'Solution 1' }
            ],
            scores: {}
        };
    }

    getDefaultPughMatrices() {
        return [this.getDefaultPughMatrix('Matrix 1')];
    }

    // Validates/repairs a Pugh Matrix loaded from saved JSON, falling back to sane
    // defaults for anything missing or malformed rather than trusting the shape.
    sanitizePughMatrix(raw, fallbackName) {
        if (!raw || typeof raw !== 'object') return this.getDefaultPughMatrix(fallbackName);

        const columns = Array.isArray(raw.columns) ? raw.columns
            .filter(c => c && typeof c === 'object')
            .map(c => ({
                id: (typeof c.id === 'string' && c.id) ? c.id : this.nextPughId('col'),
                title: (typeof c.title === 'string') ? c.title : ''
            })) : [];

        const criteria = Array.isArray(raw.criteria) ? raw.criteria
            .filter(c => c && typeof c === 'object')
            .map(c => ({
                id: (typeof c.id === 'string' && c.id) ? c.id : this.nextPughId('crit'),
                name: (typeof c.name === 'string') ? c.name : '',
                weight: (typeof c.weight === 'number' && !isNaN(c.weight)) ? c.weight : 1
            })) : [];

        const columnIds = new Set(columns.map(c => c.id));
        const scores = {};
        if (raw.scores && typeof raw.scores === 'object') {
            criteria.forEach(crit => {
                const row = raw.scores[crit.id];
                if (row && typeof row === 'object') {
                    scores[crit.id] = {};
                    Object.keys(row).forEach(colId => {
                        if (columnIds.has(colId) && typeof row[colId] === 'number' && !isNaN(row[colId])) {
                            scores[crit.id][colId] = row[colId];
                        }
                    });
                }
            });
        }

        return {
            id: (typeof raw.id === 'string' && raw.id) ? raw.id : this.nextPughId('tab'),
            name: (typeof raw.name === 'string' && raw.name.trim()) ? raw.name : (fallbackName || 'Matrix 1'),
            criteria, columns, scores
        };
    }

    // Sanitizes the whole set of Pugh Matrix tabs. Accepts the current
    // multi-tab save shape (rawArray) or falls back to migrating an older
    // single-matrix save (legacySingle, the pre-tabs "pughMatrix" key) into a
    // one-tab array, so existing saved flowcharts still load correctly.
    sanitizePughMatrices(rawArray, legacySingle) {
        if (Array.isArray(rawArray) && rawArray.length > 0) {
            const seenIds = new Set();
            return rawArray.map((raw, i) => {
                const m = this.sanitizePughMatrix(raw, `Matrix ${i + 1}`);
                if (seenIds.has(m.id)) m.id = this.nextPughId('tab');
                seenIds.add(m.id);
                return m;
            });
        }
        if (legacySingle && typeof legacySingle === 'object') {
            return [this.sanitizePughMatrix(legacySingle, 'Matrix 1')];
        }
        return this.getDefaultPughMatrices();
    }

    addPughMatrixTab() {
        const tab = this.getDefaultPughMatrix(`Matrix ${this.pughMatrices.length + 1}`);
        this.pughMatrices.push(tab);
        this.activePughMatrixId = tab.id;
        this._pughRankMode = false;
        this._pughActiveCriteriaId = null;
        this.renderPughPanel();
        this.autosave();
    }

    deletePughMatrixTab(tabId) {
        if (this.pughMatrices.length <= 1) return;
        const idx = this.pughMatrices.findIndex(t => t.id === tabId);
        if (idx === -1) return;
        this.pughMatrices.splice(idx, 1);
        if (this.activePughMatrixId === tabId) {
            this.activePughMatrixId = this.pughMatrices[Math.max(0, idx - 1)].id;
            this._pughRankMode = false;
            this._pughActiveCriteriaId = null;
        }
        this.renderPughPanel();
        this.autosave();
    }

    switchPughMatrixTab(tabId) {
        if (tabId === this.activePughMatrixId || !this.pughMatrices.some(t => t.id === tabId)) return;
        if (this._pughActiveCriteriaId) {
            this.finalizeInProgressRankSessionIfAny(this._pughActiveCriteriaId);
        }
        this.activePughMatrixId = tabId;
        this._pughRankMode = false;
        this._pughActiveCriteriaId = null;
        this.renderPughPanel();
    }

    renamePughMatrixTab(tabId, name) {
        const tab = this.pughMatrices.find(t => t.id === tabId);
        if (!tab) return;
        tab.name = (name || '').trim() || 'Untitled';
        this.autosave();
    }

    // ===================== Morph Matrix (Morphological Analysis) =====================
    // Each row is a "parameter" (snapshotted from a parent node's name), and its
    // columns are that parent's immediate green-only children (candidate options) at
    // the moment "Add to Morph" was clicked - a static snapshot, same as how Pugh's
    // "Add Solution"/"Add Criteria" work, not a live link back into the tree. The
    // person picks one option per row by clicking its cell, building up a combined
    // idea (row1's pick + row2's pick + ...) shown live at the bottom, and "Accept"
    // saves that combination as a finished idea.
    nextMorphId(prefix) {
        this._morphIdCounter = (this._morphIdCounter || 0) + 1;
        return `${prefix}-${Date.now().toString(36)}-${this._morphIdCounter}`;
    }

    // Morph Matrix tabs - same pattern as the Pugh Matrix's get pughMatrix()
    // above: this.morphMatrices holds every tab, this.activeMorphMatrixId
    // points at the active one, and this.morphMatrix is a read-only view of
    // it so existing code mutating its rows/ideas keeps working unchanged.
    get morphMatrix() {
        if (!Array.isArray(this.morphMatrices) || this.morphMatrices.length === 0) {
            this.morphMatrices = this.getDefaultMorphMatrices();
            this.activeMorphMatrixId = this.morphMatrices[0].id;
        }
        let m = this.morphMatrices.find(t => t.id === this.activeMorphMatrixId);
        if (!m) {
            m = this.morphMatrices[0];
            this.activeMorphMatrixId = m.id;
        }
        return m;
    }

    getDefaultMorphMatrix(name) {
        return {
            id: this.nextMorphId('tab'),
            name: name || 'Matrix 1',
            rows: [],   // [{ id, name, options: [string, ...] }]
            ideas: []   // [{ id, text, selections: { [rowId]: optionText[] } }]
        };
    }

    getDefaultMorphMatrices() {
        return [this.getDefaultMorphMatrix('Matrix 1')];
    }

    sanitizeMorphMatrix(raw, fallbackName) {
        if (!raw || typeof raw !== 'object') return this.getDefaultMorphMatrix(fallbackName);

        const rows = Array.isArray(raw.rows) ? raw.rows
            .filter(r => r && typeof r === 'object')
            .map(r => ({
                id: (typeof r.id === 'string' && r.id) ? r.id : this.nextMorphId('row'),
                // Strips any "(Simplify?)" suffix that got saved before that stripping
                // was added, so previously-saved rows/options get cleaned up on load
                // too, not just newly-added ones.
                name: this.stripSimplifySuffix((typeof r.name === 'string') ? r.name : ''),
                options: Array.isArray(r.options)
                    ? r.options.filter(o => typeof o === 'string').map(o => this.stripSimplifySuffix(o))
                    : []
            })) : [];

        const rowIds = new Set(rows.map(r => r.id));
        const ideas = Array.isArray(raw.ideas) ? raw.ideas
            .filter(i => i && typeof i === 'object' && typeof i.text === 'string')
            .map(i => ({
                id: (typeof i.id === 'string' && i.id) ? i.id : this.nextMorphId('idea'),
                text: i.text,
                selections: (i.selections && typeof i.selections === 'object')
                    ? Object.fromEntries(Object.entries(i.selections).filter(([rid]) => rowIds.has(rid)))
                    : {}
            })) : [];

        return {
            id: (typeof raw.id === 'string' && raw.id) ? raw.id : this.nextMorphId('tab'),
            name: (typeof raw.name === 'string' && raw.name.trim()) ? raw.name : (fallbackName || 'Matrix 1'),
            rows, ideas
        };
    }

    // Mirrors sanitizePughMatrices: accepts the current multi-tab save shape
    // or migrates an older single-matrix save into a one-tab array.
    sanitizeMorphMatrices(rawArray, legacySingle) {
        if (Array.isArray(rawArray) && rawArray.length > 0) {
            const seenIds = new Set();
            return rawArray.map((raw, i) => {
                const m = this.sanitizeMorphMatrix(raw, `Matrix ${i + 1}`);
                if (seenIds.has(m.id)) m.id = this.nextMorphId('tab');
                seenIds.add(m.id);
                return m;
            });
        }
        if (legacySingle && typeof legacySingle === 'object') {
            return [this.sanitizeMorphMatrix(legacySingle, 'Matrix 1')];
        }
        return this.getDefaultMorphMatrices();
    }

    addMorphMatrixTab() {
        const tab = this.getDefaultMorphMatrix(`Matrix ${this.morphMatrices.length + 1}`);
        this.morphMatrices.push(tab);
        this.activeMorphMatrixId = tab.id;
        this.renderMorphPanel();
        this.autosave();
    }

    deleteMorphMatrixTab(tabId) {
        if (this.morphMatrices.length <= 1) return;
        const idx = this.morphMatrices.findIndex(t => t.id === tabId);
        if (idx === -1) return;
        const [removed] = this.morphMatrices.splice(idx, 1);
        // Row ids are globally unique (see nextMorphId), so this only ever
        // touches entries belonging to the tab just removed.
        if (removed && Array.isArray(removed.rows)) {
            removed.rows.forEach(row => {
                if (this._morphNodeRefs) delete this._morphNodeRefs[row.id];
                if (this._morphCurrentSelection) delete this._morphCurrentSelection[row.id];
            });
        }
        if (this.activeMorphMatrixId === tabId) {
            this.activeMorphMatrixId = this.morphMatrices[Math.max(0, idx - 1)].id;
        }
        this.renderMorphPanel();
        this.autosave();
    }

    switchMorphMatrixTab(tabId) {
        if (tabId === this.activeMorphMatrixId || !this.morphMatrices.some(t => t.id === tabId)) return;
        this.activeMorphMatrixId = tabId;
        this.renderMorphPanel();
    }

    renameMorphMatrixTab(tabId, name) {
        const tab = this.morphMatrices.find(t => t.id === tabId);
        if (!tab) return;
        tab.name = (name || '').trim() || 'Untitled';
        this.autosave();
    }

    // Green leaf nodes automatically get a " (Simplify?)" suffix appended to their
    // displayed name (an internal UI marker, not meant to appear anywhere else) - this
    // strips it off wherever a node's name is pulled into the Morph Matrix.
    stripSimplifySuffix(name) {
        return (name || '').replace(/ \(Simplify\?\)$/, '').trim();
    }

    // Adds a node as a new Morph Matrix row - the row name is the node's own name,
    // and its columns are the node's immediate green-colored children only (any
    // other color, or grandchildren, are ignored). Skips if a row with that exact
    // name already exists, same duplicate-guard pattern as addNodeToPugh.
    //
    // Also keeps a live (non-persisted) reference to the underlying node data objects
    // - see syncMorphMatrixNames, called whenever a node is renamed, so a row/option's
    // displayed name always tracks the actual node instead of freezing at whatever it
    // was called when "Add to Morph" was clicked.
    addNodeToMorph() {
        if (!this.nodeBeingEdited) return;
        const rawName = this.nodeBeingEdited.data.name || '';
        const name = this.stripSimplifySuffix(rawName);
        if (!name) {
            this.showNotification('Name the node first.');
            return;
        }

        const exists = this.morphMatrix.rows.some(r => r.name.trim().toLowerCase() === name.toLowerCase());
        if (exists) {
            this.showNotification(`"${name}" is already a row in the Morph Matrix.`);
            return;
        }

        const nodeRef = this.nodeBeingEdited.data;
        const childRefs = (nodeRef.children || [])
            .filter(c => !this.isPlaceholderNodeData(c) && (c.name || '').trim() && this.isGreenNodeData(c));
        const options = childRefs.map(c => this.stripSimplifySuffix(c.name));

        if (options.length === 0) {
            this.showNotification(`"${name}" has no green children to use as options.`);
            return;
        }

        const rowId = this.nextMorphId('row');
        this.morphMatrix.rows.push({ id: rowId, name, options });
        // Live refs are kept entirely separate from morphMatrix itself (never
        // attached to the row object directly) - exportAsJSON/autosave embed
        // this.morphMatrix as-is without passing it through the sanitizer first, so
        // anything stored directly on a row would get serialized too: since these
        // are raw references into the tree (including each node's own .children
        // array), that would either massively bloat the saved JSON or risk crashing
        // JSON.stringify outright if anything circular ever showed up. Keeping them
        // here instead means this.morphMatrix always stays a plain, safe structure.
        if (!this._morphNodeRefs) this._morphNodeRefs = {};
        this._morphNodeRefs[rowId] = { nodeRef, optionRefs: childRefs };
        this.renderMorphPanel();
        this.autosave();
        this.showNotification(`Added "${name}" as a Morph Matrix row.`);
    }

    // Keeps every Morph Matrix row in sync with the live tree: refreshes the row's
    // name and each option's name (same as before), and now also rebuilds the whole
    // option list from the parent's *current* green children - which is what catches
    // a child being added or deleted after the row was first created, not just
    // renamed. Run automatically at the start of every renderMorphPanel (so it's
    // always fresh whenever the tab is viewed), and also called directly after the
    // tree-editing actions most likely to affect it (adding/deleting a child, saving
    // a rename) for immediate feedback without needing to switch tabs. Silent no-op
    // for any row with no live ref (e.g. after a reload - see addNodeToMorph).
    // Returns whether anything actually changed, so callers can skip a redundant
    // render/autosave when nothing did.
    resyncMorphRows() {
        if (!this._morphNodeRefs || !this.morphMatrix) return false;
        let changed = false;
        this.morphMatrix.rows.forEach(row => {
            const refs = this._morphNodeRefs[row.id];
            if (!refs || !refs.nodeRef) return;

            if (typeof refs.nodeRef.name === 'string') {
                const newName = this.stripSimplifySuffix(refs.nodeRef.name);
                if (newName && row.name !== newName) {
                    row.name = newName;
                    changed = true;
                }
            }

            // Recompute the parent's current green children fresh, rather than only
            // checking the same fixed set of refs for renames - this is what catches
            // additions/removals. Reading .children straight off the live parent
            // object always reflects whatever's currently there, whether it was
            // mutated in place (push/splice) or reassigned (a .filter() elsewhere in
            // the app building a new array) - either way it's the same parent object,
            // so this always sees the current state.
            const currentChildren = (refs.nodeRef.children || [])
                .filter(c => !this.isPlaceholderNodeData(c) && (c.name || '').trim() && this.isGreenNodeData(c));
            const oldOptionRefs = refs.optionRefs || [];
            // Reference identity alone only tells us whether options were added or
            // removed - it stays "same" if an existing option node was just renamed,
            // since it's still the same object. Compare the actual option text too,
            // so a plain rename of an option (no add/remove) is caught here as well.
            const currentOptionNames = currentChildren.map(c => this.stripSimplifySuffix(c.name));
            const sameSet = currentChildren.length === oldOptionRefs.length
                && currentChildren.every((c, i) => oldOptionRefs[i] === c)
                && currentOptionNames.length === row.options.length
                && currentOptionNames.every((n, i) => n === row.options[i]);

            if (!sameSet) {
                const sel = this._morphCurrentSelection;
                const oldSelectedOptions = sel ? (sel[row.id] || []) : [];
                // Each selected option needs to be re-found by its old *ref* (not its
                // old text) - remapping by ref is what lets a renamed still-selected
                // option keep its selection under the new label, same as before, just
                // done once per selected option instead of just one.
                const oldSelectedRefs = oldSelectedOptions.map(opt => {
                    const idx = row.options.indexOf(opt);
                    return idx !== -1 ? oldOptionRefs[idx] : undefined;
                });

                refs.optionRefs = currentChildren;
                row.options = currentOptionNames;
                changed = true;

                if (sel && oldSelectedOptions.length > 0) {
                    const newSelected = oldSelectedRefs
                        .map(ref => ref ? currentChildren.indexOf(ref) : -1)
                        .filter(idx => idx !== -1)
                        .map(idx => row.options[idx]);
                    if (newSelected.length === 0) {
                        // Everything that was selected got deleted - clear it rather
                        // than leaving stale choices pointing at nothing.
                        delete sel[row.id];
                    } else {
                        sel[row.id] = newSelected;
                    }
                }
            }
        });
        return changed;
    }


    // undo()/redo() swap in a brand new cloned tree (cloneData round-trips through
    // JSON), so every node data object - including the ones _morphNodeRefs is
    // holding onto - is a stale object no longer part of this.rootData. resyncMorphRows
    // can't fix that on its own since it only ever follows refs it's already holding;
    // it has no way to discover the *new* objects. This re-finds each row's parent
    // node (and its current green children) inside the fresh tree by name, the same
    // way addNodeToMorph identifies rows in the first place, and re-points
    // _morphNodeRefs at them so resyncMorphRows has something live to follow again.
    // Rows whose node can no longer be found (e.g. undoing past its creation) simply
    // lose their live link and fall back to their last-known static snapshot, same as
    // a row loaded from a save file.
    relinkMorphNodeRefs() {
        if (!this.morphMatrix || this.morphMatrix.rows.length === 0) return;
        if (!this._morphNodeRefs) this._morphNodeRefs = {};

        const allNodes = [];
        const walk = (n) => {
            if (!n) return;
            allNodes.push(n);
            (n.children || []).forEach(walk);
        };
        walk(this.rootData);

        this.morphMatrix.rows.forEach(row => {
            const match = allNodes.find(n => this.stripSimplifySuffix(n.name || '') === row.name);
            if (match) {
                const optionRefs = (match.children || [])
                    .filter(c => !this.isPlaceholderNodeData(c) && (c.name || '').trim() && this.isGreenNodeData(c));
                this._morphNodeRefs[row.id] = { nodeRef: match, optionRefs };
            } else {
                delete this._morphNodeRefs[row.id];
            }
        });
    }

    deleteMorphRow(rowId) {
        this.morphMatrix.rows = this.morphMatrix.rows.filter(r => r.id !== rowId);
        if (this._morphCurrentSelection) delete this._morphCurrentSelection[rowId];
        if (this._morphNodeRefs) delete this._morphNodeRefs[rowId];
        this.renderMorphPanel();
        this.autosave();
    }

    deleteMorphIdea(ideaId) {
        this.morphMatrix.ideas = this.morphMatrix.ideas.filter(i => i.id !== ideaId);
        this.renderMorphPanel();
        this.autosave();
    }

    // Toggles whether a given cell is part of the current selection for that row.
    // Multiple cells in the same column (row) can be selected at once - each row's
    // entry in _morphCurrentSelection is an array of selected option strings, not a
    // single value, so clicking a second cell in the same column adds to it instead
    // of replacing it. Clicking an already-selected cell again removes just that one.
    toggleMorphSelection(rowId, option) {
        if (!this._morphCurrentSelection) this._morphCurrentSelection = {};
        const current = this._morphCurrentSelection[rowId] || [];
        const idx = current.indexOf(option);
        let next;
        if (idx !== -1) {
            next = current.slice(0, idx).concat(current.slice(idx + 1));
        } else {
            next = current.concat([option]);
        }
        if (next.length === 0) {
            delete this._morphCurrentSelection[rowId];
        } else {
            this._morphCurrentSelection[rowId] = next;
        }
        this.renderMorphPanel();
    }

    // Builds "(optionA/optionB) + optionC + ..." out of whatever's currently selected,
    // in row order, skipping rows with no selection yet. Multiple selections within
    // the same row are joined with "/" and wrapped in parentheses whenever there's
    // more than one, so the row-level grouping stays visually distinct from the
    // "+" that separates different rows/parameters.
    getMorphCurrentIdeaText() {
        const sel = this._morphCurrentSelection || {};
        const parts = this.morphMatrix.rows
            .map(r => sel[r.id])
            .filter(options => Array.isArray(options) && options.length > 0)
            .map(options => options.length > 1 ? `(${options.join('/')})` : options[0]);
        return parts.join(' + ');
    }

    acceptMorphIdea() {
        const sel = this._morphCurrentSelection || {};
        const text = this.getMorphCurrentIdeaText();
        if (!text) return;
        const selectionsCopy = {};
        Object.keys(sel).forEach(rowId => {
            selectionsCopy[rowId] = (sel[rowId] || []).slice();
        });
        this.morphMatrix.ideas.push({
            id: this.nextMorphId('idea'),
            text,
            selections: selectionsCopy
        });
        this._morphCurrentSelection = {};
        this.renderMorphPanel();
        this.autosave();
    }

    // Wires up the +/- zoom buttons in the left panel header. These scale the
    // Questions/Pugh Matrix/Notes sections (including their tables and font size)
    // up or down via CSS `zoom`, independent of the flowchart's own zoom. The level
    // persists across sessions since it's a display preference, not chart data.
    setupLeftPanelZoom() {
        const MIN_ZOOM = 0.6;
        const MAX_ZOOM = 2.0;
        const STEP = 0.1;
        const stored = parseFloat(localStorage.getItem('flowchart-panel-zoom'));
        this.panelZoom = (!isNaN(stored) && stored >= MIN_ZOOM && stored <= MAX_ZOOM) ? stored : 1;

        // Full Screen Notes has its own copy of this same zoom control, top-left in
        // its header (see index.html) - its button/readout references are looked
        // up here too so one applyPanelZoom keeps both displays in sync off the
        // same shared --panel-zoom value, rather than each view tracking its own.
        const fullscreenZoomOutBtn = document.getElementById('notes-fullscreen-zoom-out');
        const fullscreenZoomInBtn = document.getElementById('notes-fullscreen-zoom-in');
        const fullscreenZoomLevel = document.getElementById('notes-fullscreen-zoom-level');

        const applyPanelZoom = () => {
            document.documentElement.style.setProperty('--panel-zoom', this.panelZoom);
            const pct = Math.round(this.panelZoom * 100) + '%';
            if (this.leftPanelZoomLevel) this.leftPanelZoomLevel.textContent = pct;
            if (fullscreenZoomLevel) fullscreenZoomLevel.textContent = pct;
            localStorage.setItem('flowchart-panel-zoom', String(this.panelZoom));
        };
        applyPanelZoom();

        const zoomIn = () => {
            this.panelZoom = Math.min(MAX_ZOOM, Math.round((this.panelZoom + STEP) * 100) / 100);
            applyPanelZoom();
        };
        const zoomOut = () => {
            this.panelZoom = Math.max(MIN_ZOOM, Math.round((this.panelZoom - STEP) * 100) / 100);
            applyPanelZoom();
        };

        if (this.leftPanelZoomInBtn) this.leftPanelZoomInBtn.addEventListener('click', zoomIn);
        if (this.leftPanelZoomOutBtn) this.leftPanelZoomOutBtn.addEventListener('click', zoomOut);
        if (fullscreenZoomInBtn) fullscreenZoomInBtn.addEventListener('click', zoomIn);
        if (fullscreenZoomOutBtn) fullscreenZoomOutBtn.addEventListener('click', zoomOut);
    }

    // Wires up the left-panel tab switcher. Called once from the constructor.
    setupPughPanel() {
        if (this.leftPanelTabQuestions) {
            this.leftPanelTabQuestions.addEventListener('click', () => this.switchLeftPanelMode('questions'));
        }
        if (this.leftPanelTabPugh) {
            this.leftPanelTabPugh.addEventListener('click', () => this.switchLeftPanelMode('pugh'));
        }
        if (this.leftPanelTabMorph) {
            this.leftPanelTabMorph.addEventListener('click', () => this.switchLeftPanelMode('morph'));
        }
        if (this.leftPanelTabNotes) {
            this.leftPanelTabNotes.addEventListener('click', () => this.switchLeftPanelMode('notes'));
        }
    }

    // Opens the left panel directly to the Pugh Matrix tab - used by the toolbar/
    // hamburger "Pugh Matrix" buttons, which aren't tied to any node selection.
    openPughPanel() {
        this._pughPanelActive = true;
        this.switchLeftPanelMode('pugh');
    }

    // Opens the left panel so the (always-visible) Notes strip is on screen - used by
    // the toolbar/hamburger "Notes" buttons. If a node's guided questions are already
    // showing, just brings that view forward; otherwise falls back to the Pugh Matrix
    // tab, since Notes isn't a view of its own anymore and needs something above it.
    openNotesPanel() {
        this._notesTabActive = true;
        this.switchLeftPanelMode('notes');
    }

    switchLeftPanelMode(mode) {
        this._leftPanelMode = mode;
        if (mode === 'pugh') {
            this._pughPanelActive = true;
            this.renderPughPanel();
        } else if (mode === 'morph') {
            this._morphPanelActive = true;
            this.renderMorphPanel();
        } else if (mode === 'notes') {
            this._notesTabActive = true;
        } else if (mode === 'questions') {
            // Save any in-progress ranking before leaving the Pugh tab, same as
            // leaving Rank mode itself - otherwise switching tabs mid-ranking
            // silently discarded whatever progress had been made.
            if (this._pughRankMode && this._pughActiveCriteriaId) {
                this.finalizeInProgressRankSessionIfAny(this._pughActiveCriteriaId);
                this._pughActiveCriteriaId = null;
            }
            // Mirrors the 'pugh' branch above (which flips _pughPanelActive on) so
            // switching tabs always shows that tab's content - otherwise, if
            // _reflectionPanelActive happened to be false (e.g. never turned on, or
            // switched off earlier), applyMobileViewState would see panelActive as
            // false and close the whole left panel instead of showing Questions.
            this._reflectionPanelActive = true;
        }
        this.updateLeftPanelTabs();
        this.applyMobileViewState();
    }

    updateLeftPanelTabs() {
        if (this.leftPanelTabQuestions) {
            this.leftPanelTabQuestions.classList.toggle('active', this._leftPanelMode === 'questions');
        }
        if (this.leftPanelTabPugh) {
            this.leftPanelTabPugh.classList.toggle('active', this._leftPanelMode === 'pugh');
        }
        if (this.leftPanelTabMorph) {
            this.leftPanelTabMorph.classList.toggle('active', this._leftPanelMode === 'morph');
        }
        if (this.leftPanelTabNotes) {
            this.leftPanelTabNotes.classList.toggle('active', this._leftPanelMode === 'notes');
        }
        // On a phone the pills scroll sideways - bring the open one into view.
        const pillStrip = document.getElementById('left-panel-tabs');
        const activePill = pillStrip && pillStrip.querySelector('.left-panel-tab.active');
        if (activePill && pillStrip.scrollWidth > pillStrip.clientWidth) {
            const sr = pillStrip.getBoundingClientRect();
            const pr = activePill.getBoundingClientRect();
            pillStrip.scrollLeft += (pr.left - sr.left) - (pillStrip.clientWidth - pr.width) / 2;
        }
        if (this.reflectionPanelBody) {
            this.reflectionPanelBody.style.display = this._leftPanelMode === 'questions' ? 'flex' : 'none';
        }
        if (this.pughPanelBody) {
            this.pughPanelBody.style.display = this._leftPanelMode === 'pugh' ? 'flex' : 'none';
        }
        if (this.morphPanelBody) {
            this.morphPanelBody.style.display = this._leftPanelMode === 'morph' ? 'flex' : 'none';
        }
        // The "Notes" tab swaps the whole content area over to Notes (full
        // height), taking over from the always-visible-below strip the other
        // three tabs share it with - same behavior on mobile and desktop.
        const isNotesTab = this._leftPanelMode === 'notes';
        if (this.leftPanelMain) {
            this.leftPanelMain.style.display = isNotesTab ? 'none' : '';
        }
        if (this.notesPanelBody) {
            this.notesPanelBody.style.display = isNotesTab
                ? 'flex'
                : (window.matchMedia('(max-width: 600px)').matches ? 'none' : '');
            // Once Notes has taken over the whole panel, let it fill the
            // available height instead of staying pinned to whatever fixed
            // height the resize handle left it at (that height only makes
            // sense for the strip-below-another-tab layout) - restored once
            // back to sharing the panel with another tab.
            this.notesPanelBody.style.flex = isNotesTab ? '1 1 auto' : '0 0 auto';
            this.notesPanelBody.style.height = isNotesTab ? 'auto' : (this._notesPanelHeight + 'px');
        }
        // No divider needed once Notes has taken over the whole panel -
        // there's nothing above it left to resize against.
        if (this.notesResizeHandle) {
            this.notesResizeHandle.style.display = isNotesTab ? 'none' : '';
        }
    }

    // ===== NOTES =====
    // A single free-form notes field, global to the whole flowchart rather than tied
    // to any node. Lives in a persistent strip at the bottom of the left panel, below
    // whichever of Questions/Pugh Matrix is currently showing above it - always
    // visible whenever the panel itself is open, regardless of tab.
    nextNotesId(prefix) {
        this._notesIdCounter = (this._notesIdCounter || 0) + 1;
        return `${prefix}-${Date.now().toString(36)}-${this._notesIdCounter}`;
    }

    // this.globalNotes reads/writes whichever Notes tab is currently active -
    // every existing read/assignment of it (autosave, drawing markers, the
    // media strip, etc.) keeps working unchanged, since a plain string
    // getter/setter pair covers both cases with no special in-place-mutation
    // handling needed (unlike the Pugh/Morph Matrix tabs' object-shaped data).
    // Routed through getActiveNotesTab, which resolves _activeNotesScope to
    // either notesTabs (this flowchart) or globalNotesTabs (shared) first.
    get globalNotes() {
        return this.getActiveNotesTab().content;
    }

    set globalNotes(value) {
        this.getActiveNotesTab().content = value;
    }

    getNotesTabsList(scope) {
        return scope === 'global' ? this.globalNotesTabs : this.notesTabs;
    }

    getActiveNotesTabId(scope) {
        return scope === 'global' ? this.activeGlobalNotesTabId : this.activeNotesTabId;
    }

    setActiveNotesTabId(scope, id) {
        if (scope === 'global') this.activeGlobalNotesTabId = id;
        else this.activeNotesTabId = id;
    }

    getNotesTab(scope, tabId) {
        return this.getNotesTabsList(scope).find(t => t.id === tabId);
    }

    // What the Notes toolbar (Checklist/Title/Highlight/Indent/Outdent/Insert
    // Drawing) should act on - the currently focused full-screen pane (its editor,
    // and which tab it's bound to) while Full Screen is open and a pane has been
    // focused, or the single embedded editor/tab otherwise. Centralizes the
    // embedded-vs-pane distinction so neither the toggle functions nor the
    // drawing-insertion flow need to duplicate it.
    getActiveNotesTarget() {
        if (this.notesFullscreenOverlay && this.notesFullscreenOverlay.style.display !== 'none' && this._activeFullscreenPaneId) {
            const found = this._notesPaneTree && this.findNotesPaneNode(this._notesPaneTree, this._activeFullscreenPaneId);
            if (found) {
                // scope/tabId come from the pane tree, not the editor map - CKEditor's
                // DecoupledEditor.create() is async, so right after a pane's tab
                // switches (which tears down and recreates its editor) there's a brief
                // window where _notesPaneEditors has no entry for it yet. Reporting
                // the pane's real scope/tabId regardless keeps things like the Insert
                // Drawing enabled/disabled state correct through that window; editor
                // itself may legitimately be null for a moment; callers that need one
                // (the toggle functions) already no-op when it's missing.
                const editor = this._notesPaneEditors ? this._notesPaneEditors.get(this._activeFullscreenPaneId) : null;
                return { editor: editor || null, scope: found.node.scope, tabId: found.node.tabId };
            }
        }
        return { editor: this.notesEditor, scope: this._activeNotesScope, tabId: this.getActiveNotesTabId(this._activeNotesScope) };
    }

    // The tab currently feeding the single embedded editor - self-heals (same
    // pattern as get pughMatrix()) if the active id or the whole list is ever
    // missing/empty, e.g. the tab it pointed at was just deleted.
    // Global notes are your own: they're hidden while a flowchart someone else
    // shared with you is open (sharing.js), so only its own notes show.
    globalNotesHidden() {
        return typeof this.hideGlobalNotes === 'function' && this.hideGlobalNotes();
    }

    visibleGlobalNotesTabs() {
        return this.globalNotesHidden() ? [] : this.globalNotesTabs;
    }

    getActiveNotesTab() {
        if (this._activeNotesScope === 'global' && this.globalNotesHidden()) this._activeNotesScope = 'chart';
        const scope = this._activeNotesScope;
        let list = this.getNotesTabsList(scope);
        if (!Array.isArray(list) || list.length === 0) {
            list = this.getDefaultNotesTabs();
            if (scope === 'global') this.globalNotesTabs = list;
            else this.notesTabs = list;
        }
        let tab = list.find(t => t.id === this.getActiveNotesTabId(scope));
        if (!tab) {
            tab = list[0];
            this.setActiveNotesTabId(scope, tab.id);
        }
        return tab;
    }

    getDefaultNotesTab(name) {
        return { id: this.nextNotesId('tab'), name: name || 'Notes 1', content: '' };
    }

    getDefaultNotesTabs() {
        return [this.getDefaultNotesTab('Notes 1')];
    }

    // A note's edit history, cleaned up: only well-formed entries, no repeated ids.
    sanitizeNoteLog(raw) {
        if (!Array.isArray(raw)) return undefined;
        const seen = new Set();
        const out = [];
        raw.forEach((x) => {
            if (!x || typeof x.id !== 'string' || seen.has(x.id) || !Number.isFinite(x.t)) return;
            seen.add(x.id);
            const entry = { id: x.id, t: x.t, e: Number.isFinite(x.e) ? x.e : x.t };
            if (typeof x.s === 'string' && x.s) entry.s = x.s;
            if (typeof x.c === 'string' && x.c) entry.c = x.c;
            if (Number.isFinite(x.m)) entry.m = x.m;
            if (x.k === 'm' || x.k === 'h') entry.k = x.k;
            if (typeof x.col === 'string' && x.col) entry.col = x.col;
            // Who wrote it (auto comments on a shared flowchart, see notesAuthorEntryId).
            if (typeof x.a === 'string' && x.a) entry.a = x.a;
            out.push(entry);
        });
        // An empty list is kept (the history was cleared here), so a sync doesn't mistake
        // it for a device that has no history field.
        return out;
    }

    // Accepts the current multi-tab save shape (rawArray) or migrates an
    // older single-string "globalNotes" save (legacySingle, already run
    // through migrateLegacyNotesToHtml/HTML-checked by the caller) into a
    // one-tab array, so existing saved flowcharts still load correctly.
    sanitizeNotesTabs(rawArray, legacySingle) {
        if (Array.isArray(rawArray) && rawArray.length > 0) {
            const seenIds = new Set();
            return rawArray.map((raw, i) => {
                let id = (raw && typeof raw.id === 'string' && raw.id) ? raw.id : this.nextNotesId('tab');
                if (seenIds.has(id)) id = this.nextNotesId('tab');
                seenIds.add(id);
                const name = (raw && typeof raw.name === 'string' && raw.name.trim()) ? raw.name : `Notes ${i + 1}`;
                const content = (raw && typeof raw.content === 'string') ? raw.content : '';
                const tab = { id, name, content };
                const log = this.sanitizeNoteLog(raw && raw.log);
                if (log) tab.log = log;
                return tab;
            });
        }
        if (typeof legacySingle === 'string') {
            return [{ id: this.nextNotesId('tab'), name: 'Notes 1', content: legacySingle }];
        }
        return this.getDefaultNotesTabs();
    }

    loadJSONFromStorage(key, fallback) {
        try {
            const v = JSON.parse(localStorage.getItem(key) || 'null');
            return (v && typeof v === 'object') ? v : fallback;
        } catch (err) {
            return fallback;
        }
    }

    loadGlobalNotesTabs() {
        const saved = this.loadJSONFromStorage('flowchart-global-notes-tabs', null);
        if (Array.isArray(saved) && saved.length > 0) {
            return this.sanitizeNotesTabs(saved);
        }
        return [this.getDefaultNotesTab('Global Notes')];
    }

    // Persists everything about global notes - called from autosave() so any
    // edit (content, tab add/rename/delete, switching which tab/scope is
    // active) sticks around across reloads, the same way per-flowchart data
    // does via saveCurrentFlowchart. Never goes through Cloud Sync's
    // flowchartList payload, so it currently stays local to this browser
    // rather than following you to another computer.
    saveGlobalNotesTabs() {
        const json = JSON.stringify(this.globalNotesTabs);
        // What counts as "changed since the cloud's version" is decided by
        // comparing against the saved base in pushGlobalNotes, not by a timestamp.
        this._globalNotesJson = json;
        localStorage.setItem('flowchart-global-notes-tabs', json);
        localStorage.setItem('flowchart-active-global-notes-tab', this.activeGlobalNotesTabId || '');
        localStorage.setItem('flowchart-active-notes-scope', this._activeNotesScope || 'chart');
    }

    loadGlobalNotesMedia() {
        const saved = this.loadJSONFromStorage('flowchart-global-notes-media', null) || {};
        const clean = (m) => (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
        return { drawings: clean(saved.drawings), images: clean(saved.images) };
    }

    saveGlobalNotesMedia() {
        try {
            localStorage.setItem('flowchart-global-notes-media', JSON.stringify(this.globalNotesMedia));
        } catch (err) {
            console.error('Could not store global note images (storage full?):', err);
        }
    }

    // The store a drawing/image lives in: global notes keep theirs separately
    // from the per-flowchart ones.
    getNotesMediaMap(type, scope) {
        if (scope === 'global') return type === 'drawing' ? this.globalNotesMedia.drawings : this.globalNotesMedia.images;
        return type === 'drawing' ? this.notesDrawings : this.notesImages;
    }

    // Ids are random, so an id belongs to at most one store - which one tells
    // where a marker's picture is kept.
    findNotesMedia(type, id) {
        const own = this.getNotesMediaMap(type, 'chart')[id];
        if (own) return own;
        return this.getNotesMediaMap(type, 'global')[id] || null;
    }

    notesMediaScopeOf(type, id) {
        if (this.getNotesMediaMap(type, 'chart')[id]) return 'chart';
        return this.getNotesMediaMap(type, 'global')[id] ? 'global' : null;
    }

    // A box asking for a note's name: the keyboard capitalizes each word as it's
    // typed, and the name is capitalized the same way when it's accepted (so it
    // comes out right however it was entered). Resolves to the name, or null if
    // cancelled.
    capitalizeNoteName(name) {
        return (name || '').trim().replace(/(^|\s)(\S)/g, (m, space, ch) => space + ch.toUpperCase());
    }

    showNameDialog(title, initial = '', opts = {}) {
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            Object.assign(overlay.style, {
                position: 'fixed', inset: '0', zIndex: 10000, background: 'rgba(0,0,0,0.5)',
                display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: '14vh',
            });
            const box = document.createElement('form');
            Object.assign(box.style, {
                background: 'var(--panel-bg, #222833)', color: 'var(--text, #fff)', borderRadius: '8px',
                padding: '18px', width: 'min(360px, 90vw)', boxShadow: '0 10px 30px rgba(0,0,0,0.4)',
                display: 'flex', flexDirection: 'column', gap: '12px',
            });
            const label = document.createElement('div');
            label.textContent = title;
            label.style.fontWeight = 'bold';
            const input = document.createElement('input');
            input.type = 'text';
            input.value = initial;
            input.setAttribute('autocapitalize', opts.plain ? 'sentences' : 'words');
            if (opts.placeholder) input.placeholder = opts.placeholder;
            input.setAttribute('autocomplete', 'off');
            input.setAttribute('enterkeyhint', 'done');
            input.spellcheck = false;
            Object.assign(input.style, {
                font: 'inherit', fontSize: '16px', padding: '8px 10px', borderRadius: '6px',
                border: '1px solid var(--border, #555)', background: 'var(--control-bg, #333)',
                color: 'var(--text, #fff)', boxSizing: 'border-box', width: '100%',
            });
            // Capitalize as it's typed, wherever the keyboard doesn't already.
            input.addEventListener('input', () => {
                if (opts.plain) return;
                const at = input.selectionStart;
                const fixed = input.value.replace(/(^|\s)(\S)/g, (m, space, ch) => space + ch.toUpperCase());
                if (fixed !== input.value) {
                    input.value = fixed;
                    try { input.setSelectionRange(at, at); } catch (err) { /* not supported */ }
                }
            });
            const row = document.createElement('div');
            Object.assign(row.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' });
            const mk = (text, primary) => {
                const b = document.createElement('button');
                b.type = primary ? 'submit' : 'button';
                b.textContent = text;
                Object.assign(b.style, {
                    borderRadius: '5px', padding: '7px 16px', cursor: 'pointer', fontSize: '14px',
                    border: primary ? 'none' : '1px solid var(--border, #555)',
                    background: primary ? 'var(--accent, #00a67e)' : 'var(--control-bg, #333)',
                    color: primary ? '#fff' : 'var(--text, #fff)',
                });
                return b;
            };
            const cancel = mk('Cancel', false);
            const ok = mk('OK', true);
            const finish = (value) => { overlay.remove(); resolve(value); };
            cancel.addEventListener('click', () => finish(null));
            box.addEventListener('submit', (e) => { e.preventDefault(); finish(opts.plain ? input.value.trim() : this.capitalizeNoteName(input.value)); });
            overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
            input.addEventListener('keydown', (e) => { if (e.key === 'Escape') finish(null); });
            row.append(cancel, ok);
            box.append(label, input, row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            input.focus();
            input.select();
        });
    }

    addNotesTab(scope, name) {
        const list = this.getNotesTabsList(scope);
        const tab = this.getDefaultNotesTab((name && name.trim()) || `${scope === 'global' ? 'Global' : 'Notes'} ${list.length + 1}`);
        list.push(tab);
        this._activeNotesScope = scope;
        this.setActiveNotesTabId(scope, tab.id);
        this.showEmbeddedEditor(scope, tab.id);
        this.renderNotesTabBar();
        this.autosave();
    }

    deleteNotesTab(scope, tabId) {
        const list = this.getNotesTabsList(scope);
        if (list.length <= 1) return;
        const idx = list.findIndex(t => t.id === tabId);
        if (idx === -1) return;
        list.splice(idx, 1);
        this.destroyEmbeddedEditor(scope, tabId);
        if (this.getActiveNotesTabId(scope) === tabId) {
            const newTab = list[Math.max(0, idx - 1)];
            this.setActiveNotesTabId(scope, newTab.id);
            if (scope === this._activeNotesScope) this.showEmbeddedEditor(scope, newTab.id);
        }
        this.renderNotesTabBar();
        this.autosave();
    }

    // A tap on a tab: show it as selected immediately, then swap the editor's
    // content on the next frame. Re-rendering a long note takes a while (most of
    // it inside the editor itself, and several times longer on a phone), and
    // doing it inside the tap meant nothing visibly happened until it finished.
    // Only the highlight changes right away - no state does - so a second tap
    // before the swap simply replaces the first.
    switchNotesTabSoon(scope, tabId, tabEl) {
        if (tabEl && tabEl.parentNode) {
            tabEl.parentNode.querySelectorAll('.matrix-tab.active').forEach(el => el.classList.remove('active'));
            tabEl.classList.add('active');
        }
        cancelAnimationFrame(this._tabSwitchRaf);
        clearTimeout(this._tabSwitchTimer);
        this._tabSwitchRaf = requestAnimationFrame(() => {
            this._tabSwitchTimer = setTimeout(() => this.switchNotesTab(scope, tabId), 0);
        });
    }

    switchNotesTab(scope, tabId) {
        if (scope === this._activeNotesScope && tabId === this.getActiveNotesTabId(scope)) return;
        // Nothing to capture from the note being left: each note has its own
        // editor whose change handler keeps that note's stored content current.
        this._activeNotesScope = scope;
        this.setActiveNotesTabId(scope, tabId);
        this.showEmbeddedEditor(scope, tabId);
        this.renderNotesTabBar();
        // Remembering which tab is open doesn't need to hold up the tap (saving
        // re-serializes the whole flowchart); do it a moment later, once.
        clearTimeout(this._tabSwitchSaveTimer);
        this._tabSwitchSaveTimer = setTimeout(() => this.autosave(), 600);
    }

    renameNotesTab(scope, tabId, name) {
        const tab = this.getNotesTabsList(scope).find(t => t.id === tabId);
        if (!tab) return;
        tab.name = (name || '').trim() || 'Untitled';
        this.autosave();
    }

    // The notes picked (from the notes list) to show as tab buttons for this
    // flowchart, in order - global and flowchart notes alike. Keys that no
    // longer match a note (it was deleted) are dropped.
    getPinnedNotes() {
        const all = [
            ...this.visibleGlobalNotesTabs().map(tab => ({ scope: 'global', tab })),
            ...this.notesTabs.map(tab => ({ scope: 'chart', tab })),
        ];
        if (this.notesPinned === null) return all;
        const out = [];
        this.notesPinned.forEach((key) => {
            const hit = all.find(e => `${e.scope}:${e.tab.id}` === key);
            if (hit) out.push(hit);
        });
        return out;
    }

    isNotePinned(scope, tabId) {
        return this.notesPinned === null || this.notesPinned.includes(`${scope}:${tabId}`);
    }

    toggleNotePinned(scope, tabId) {
        const key = `${scope}:${tabId}`;
        // First customization: start from "everything is a tab" and edit that.
        if (this.notesPinned === null) {
            this.notesPinned = this.getPinnedNotes().map(e => `${e.scope}:${e.tab.id}`);
        }
        const i = this.notesPinned.indexOf(key);
        if (i === -1) this.notesPinned.push(key);
        else this.notesPinned.splice(i, 1);
        this.renderNotesTabBar();
        this.autosave();
    }

    // Drag a tab pill straight away (no hold needed): it follows the finger or
    // mouse, and the other tabs slide aside in real time to make room until
    // you let go, which saves the new order. A plain tap (or a wobble under a
    // few pixels) is still just a tap.
    attachNotesTabDrag(tabEl, bar) {
        let armed = false;
        let start = null;
        let grab = null;
        let lastEvent = null;
        let lastSwapAt = 0;

        const pinnedTabs = () => Array.from(bar.querySelectorAll('.matrix-tab[data-key]:not(.notes-tab-temp)'));

        // Where a tab sits in the layout, ignoring any slide animation still
        // running on it - hit-testing against the animated position makes tabs
        // swap back and forth while they're still moving.
        const layoutRect = (t) => {
            const p = t.offsetParent || document.body;
            const pr = p.getBoundingClientRect();
            const left = pr.left + p.clientLeft + t.offsetLeft - p.scrollLeft;
            const top = pr.top + p.clientTop + t.offsetTop - p.scrollTop;
            return { left, top, right: left + t.offsetWidth, bottom: top + t.offsetHeight, width: t.offsetWidth, height: t.offsetHeight };
        };

        const onWindowMove = (e) => handleMove(e);
        const onWindowUp = (e) => finish(e, true);
        const onWindowCancel = (e) => finish(e, false);
        const detachWindow = () => {
            window.removeEventListener('pointermove', onWindowMove);
            window.removeEventListener('pointerup', onWindowUp);
            window.removeEventListener('pointercancel', onWindowCancel);
        };

        const finish = (e, commit) => {
            detachWindow();
            if (!armed) { start = null; return; }
            armed = false;
            start = null;
            tabEl.classList.remove('dragging');
            tabEl.style.transform = '';
            pinnedTabs().forEach((t) => { t.style.transition = ''; t.style.transform = ''; });
            try { tabEl.releasePointerCapture(e.pointerId); } catch (err) { /* not captured */ }
            this._notesTabDragEndedAt = Date.now();
            if (commit) {
                const order = pinnedTabs().map(t => t.dataset.key);
                if (this.notesPinned === null || order.join('|') !== this.notesPinned.join('|')) {
                    this.notesPinned = order;
                    this.autosave();
                }
            }
            this.renderNotesTabBar();
        };

        const arm = () => {
            armed = true;
            const r = tabEl.getBoundingClientRect();
            grab = { x: start.x - r.left, y: start.y - r.top };
            tabEl.classList.add('dragging');
            try { tabEl.setPointerCapture(start.id); } catch (err) { /* synthetic pointer */ }
        };

        tabEl.addEventListener('pointerdown', (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            if (e.target.closest('.matrix-tab-delete-btn')) return;
            start = { x: e.clientX, y: e.clientY, id: e.pointerId };
            // Follow the pointer across the whole window from here on - a mouse
            // that moves off the pill (or a quick jump) is still this drag.
            window.addEventListener('pointermove', onWindowMove);
            window.addEventListener('pointerup', onWindowUp);
            window.addEventListener('pointercancel', onWindowCancel);
        });

        const handleMove = (e) => {
            if (!start) return;
            if (!armed) {
                // Becomes a drag once the pointer has really moved.
                if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
                arm();
            }
            e.preventDefault();

            // The tab under the pointer trades places with the dragged one, by the
            // others moving around it (the dragged tab itself is never taken out of
            // the page - that makes the browser drop the finger). Judged on the
            // layout, with a dead zone near each tab's edges and a short pause
            // between swaps so the row doesn't flicker.
            const others = pinnedTabs().filter(t => t !== tabEl);
            tabEl.style.transform = '';
            const now = Date.now();
            const hit = now - lastSwapAt < 90 ? null : others.find((t) => {
                const r = layoutRect(t);
                const padX = r.width * 0.2;
                return e.clientX >= r.left + padX && e.clientX <= r.right - padX &&
                    e.clientY >= r.top && e.clientY <= r.bottom;
            });
            if (hit) {
                lastSwapAt = now;
                const before = new Map(others.map(t => [t, t.getBoundingClientRect()]));
                const kids = Array.from(bar.children);
                const mine = kids.indexOf(tabEl);
                const theirs = kids.indexOf(hit);
                if (mine > theirs) {
                    let ref = tabEl;
                    kids.slice(theirs, mine).forEach((el) => { ref.after(el); ref = el; });
                } else {
                    kids.slice(mine + 1, theirs + 1).forEach(el => tabEl.before(el));
                }
                // Slide every tab that moved from where it was drawn to its new spot.
                others.forEach((t) => { t.style.transition = 'none'; t.style.transform = ''; });
                others.forEach((t) => {
                    const from = before.get(t);
                    const to = t.getBoundingClientRect();
                    const dx = from.left - to.left;
                    const dy = from.top - to.top;
                    if (!dx && !dy) return;
                    t.style.transform = `translate(${dx}px, ${dy}px)`;
                    requestAnimationFrame(() => requestAnimationFrame(() => {
                        t.style.transition = 'transform 160ms ease';
                        t.style.transform = '';
                    }));
                });
            }

            // The dragged tab follows the finger/cursor directly.
            const r = tabEl.getBoundingClientRect();
            tabEl.style.transform = `translate(${e.clientX - grab.x - r.left}px, ${e.clientY - grab.y - r.top}px)`;
        };

        // Long-press would otherwise open the browser's context menu.
        tabEl.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    // Closing a tab (the x) just takes the note out of the tabs - and offers an
    // Undo for 5 seconds before the prompt disappears.
    closeNoteTab(scope, tabId) {
        const previous = this.notesPinned === null ? null : this.notesPinned.slice();
        const name = (this.getNotesTab(scope, tabId) || {}).name || 'Untitled';
        this.toggleNotePinned(scope, tabId);
        this.showUndoToast(`Closed \u201C${name}\u201D tab`, () => {
            this.notesPinned = previous;
            this.renderNotesTabBar();
            this.autosave();
        });
    }

    // A small bottom-of-screen message with an Undo button that hides itself
    // after 5 seconds. Only one at a time - a new one replaces the old.
    showUndoToast(message, onUndo, ms = 5000) {
        const old = document.getElementById('undo-toast');
        if (old) { clearTimeout(old._timer); old.remove(); }
        const toast = document.createElement('div');
        toast.id = 'undo-toast';
        const text = document.createElement('span');
        text.textContent = message;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Undo';
        btn.addEventListener('click', () => {
            clearTimeout(toast._timer);
            toast.remove();
            onUndo();
        });
        toast.append(text, btn);
        document.body.appendChild(toast);
        toast._timer = setTimeout(() => toast.remove(), ms);
    }

    // Puts a note in a tab: replaces the note shown by the tab keyed replaceKey
    // ("scope:id"), or - when replaceKey is null/not found - adds a new tab for
    // it. A note only ever has one tab, so it's removed from wherever else it was.
    assignNoteToTab(replaceKey, scope, tabId) {
        const key = `${scope}:${tabId}`;
        if (this.notesPinned === null) {
            this.notesPinned = this.getPinnedNotes().map(e => `${e.scope}:${e.tab.id}`);
        }
        const list = this.notesPinned;
        let at = replaceKey ? list.indexOf(replaceKey) : -1;
        if (key !== replaceKey) {
            const dup = list.indexOf(key);
            if (dup !== -1) {
                list.splice(dup, 1);
                if (at > dup) at -= 1;
            }
        }
        if (at === -1) list.push(key);
        else list[at] = key;
        this.switchNotesTab(scope, tabId);
        this.renderNotesTabBar();
        this.autosave();
    }

    // The tab buttons at the bottom of the Notes menu: only the notes chosen
    // with the star in the notes list (the one currently open is always shown,
    // even if it isn't one of them). Tapping a tab opens that note; x just
    // removes it from the tabs - the note itself is kept.
    buildNotesTabBar() {
        const bar = document.createElement('div');
        bar.id = 'notes-tab-bar';
        bar.className = 'matrix-tab-bar';

        const entries = this.getPinnedNotes().map(e => ({ ...e, pinned: true }));
        const activeKey = `${this._activeNotesScope}:${this.getActiveNotesTabId(this._activeNotesScope)}`;
        if (!entries.some(e => `${e.scope}:${e.tab.id}` === activeKey)) {
            const active = this.getActiveNotesTab();
            entries.push({ scope: this._activeNotesScope, tab: active, pinned: false });
        }

        // Tool tabs (🎯 criteria, 🧩 morph, a Gantt's notes, ... - a name that
        // starts with a symbol) first; a divider; then the plain notes, global
        // (🌐) and this flowchart's.
        const isTool = ({ scope, tab }) => (this.gantt && this.gantt.notesTabId === tab.id)
            || (scope !== 'global' && /^[^\p{L}\p{N}\s]/u.test(String(tab.name || '').trim()));
        const tools = entries.filter(isTool);
        const plain = entries.filter(e => !isTool(e));
        entries.length = 0;
        entries.push(...tools);
        if (tools.length && plain.length) entries.push({ divider: true });
        entries.push(...plain);

        entries.forEach(({ scope, tab, pinned, divider }) => {
            if (divider) {
                const d = document.createElement('div');
                d.className = 'notes-tab-divider';
                d.setAttribute('role', 'separator');
                bar.appendChild(d);
                return;
            }
            // A card's own notes (kanban.js) are a hidden tab: never in the bar.
            if (typeof this.isHiddenNotesTab === 'function' && this.isHiddenNotesTab(tab)) return;
            const isActive = `${scope}:${tab.id}` === activeKey;
            const tabEl = document.createElement('div');
            tabEl.className = 'matrix-tab' + (isActive ? ' active' : '') + (pinned ? '' : ' notes-tab-temp')
                + (scope === 'global' ? ' nt-type-global' : (this.gantt && this.gantt.notesTabId === tab.id ? ' nt-type-gantt' : ' nt-type-local')); // coloured by type (themes.css)
            tabEl.title = scope === 'global' ? 'Global note' : 'Note in this flowchart';
            // Tap opens the note; a quick second tap on the same tab opens the
            // notes list to choose which note this tab shows instead. (Counted by
            // hand rather than with dblclick, which phones don't reliably fire -
            // and the bar is rebuilt between the two taps.)
            const tabKey = `${scope}:${tab.id}`;
            tabEl.dataset.key = tabKey;
            tabEl.addEventListener('click', (e) => {
                if (e.target.closest('.matrix-tab-delete-btn') || e.target.tagName === 'INPUT') return;
                // The click that ends a hold-and-drag reorder isn't a tap.
                if (Date.now() - (this._notesTabDragEndedAt || 0) < 400) return;
                const now = Date.now();
                const last = this._lastNotesTabTap;
                if (last && last.key === tabKey && now - last.at < 400) {
                    this._lastNotesTabTap = null;
                    this.openNotesPicker(pinned ? { tabKey } : { add: true });
                    return;
                }
                this._lastNotesTabTap = { key: tabKey, at: now };
                this.switchNotesTabSoon(scope, tab.id, tabEl);
            });

            const label = document.createElement('span');
            label.className = 'matrix-tab-label';
            label.textContent = (scope === 'global' ? '\uD83C\uDF10 ' : '') + (tab.name || 'Untitled');
            label.title = 'Double-tap to choose which note this tab shows';
            tabEl.appendChild(label);

            if (pinned) {
                const x = document.createElement('button');
                x.className = 'matrix-tab-delete-btn';
                x.title = 'Remove from tabs (the note is kept)';
                x.textContent = '\u00D7';
                x.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.closeNoteTab(scope, tab.id);
                });
                tabEl.appendChild(x);
            }
            if (pinned) this.attachNotesTabDrag(tabEl, bar);
            bar.appendChild(tabEl);
        });

        const addBtn = document.createElement('button');
        addBtn.className = 'matrix-tab-add-btn';
        addBtn.type = 'button';
        addBtn.title = 'Add a tab';
        addBtn.textContent = '+';
        addBtn.addEventListener('click', () => this.openNotesPicker({ add: true }));
        bar.appendChild(addBtn);

        return bar;
    }

    // Lightweight refresh of just the tab bar - switching/adding/deleting/
    // renaming a Notes tab never needs to tear down and recreate the whole
    // CKEditor instance the way a full renderNotesPanel() would.
    renderNotesTabBar() {
        const old = document.getElementById('notes-tab-bar');
        if (!old || !old.parentNode) return;
        old.replaceWith(this.buildNotesTabBar());
        this.updateNotesPickerLabel();
    }

    // The Insert Drawing/Checklist/Title/Highlight/Outdent/Indent toolbar row -
    // built fresh each time it's needed (the embedded header, and once for the
    // full-screen header - see setupNotesFullscreen) rather than a single shared
    // instance, so each copy can live in its own place in the DOM; every copy's
    // buttons act on getActiveNotesTarget() (see the toggle functions), so it
    // doesn't matter which copy the person actually clicked.
    // Tables in notes: the editor's table plugins (rows and columns are added or
    // removed from the little toolbar that shows over a table, columns are dragged to
    // resize, a cell can be coloured). A table is saved in the note's HTML like
    // everything else, so it travels with exports, sharing and sync.
    getNoteTablePlugins() {
        const C = window.CKEDITOR || {};
        return [C.Table, C.TableToolbar, C.TableColumnResize, C.TableCellProperties].filter(Boolean);
    }

    insertNotesTable() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        if (!editor.commands.get('insertTable')) { this.showNotification('Tables are not available in this version of the notes editor.'); return; }
        editor.execute('insertTable', { rows: 3, columns: 3 });
        editor.editing.view.focus();
    }

    // A round + at the right edge of a table in the notes (adds a column at the end) and
    // at its bottom edge (adds a row at the end). They show while the mouse is over the
    // table, or the cursor is in it (so on a phone too).
    setupNotesTablePlus() {
        if (this._tablePlusReady) return;
        this._tablePlusReady = true;
        let current = null;
        let timer = null;
        const make = (title, onClick) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'notes-table-plus';
            b.textContent = '+';
            b.title = title;
            b.setAttribute('aria-label', title);
            b.style.cssText = 'position:fixed;display:none;z-index:2500;width:22px;height:22px;padding:0;border-radius:50%;border:1px solid rgba(255,255,255,.55);background:#0c66e4;color:#fff;font:700 16px/1 Arial,sans-serif;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.35);';
            b.addEventListener('mousedown', e => e.preventDefault());
            b.addEventListener('click', (e) => { e.preventDefault(); onClick(); });
            b.addEventListener('mouseenter', () => clearTimeout(timer));
            b.addEventListener('mouseleave', () => hideSoon());
            document.body.appendChild(b);
            return b;
        };
        const editorFor = el => (this.getAllNotesEditors() || []).find((ed) => {
            try { const r = ed.editing.view.getDomRoot(); return !!(r && r.contains(el)); } catch (err) { return false; }
        });
        const modelTable = (ed, figure) => {
            const v = ed.editing.view.domConverter.domToView(figure);
            return v ? ed.editing.mapper.toModelElement(v) : null;
        };
        const add = (command, column) => {
            if (!current || !document.contains(current.figure)) return;
            const ed = current.editor;
            const table = modelTable(ed, current.figure);
            if (!table) return;
            const rows = Array.from(table.getChildren()).filter(c => c.is('element', 'tableRow'));
            if (!rows.length) return;
            // A column is added after the last one, a row after the last one: the cursor
            // goes into the cell the command works from.
            const cells = r => Array.from(r.getChildren()).filter(c => c.is('element', 'tableCell'));
            const cell = column ? cells(rows[0]).pop() : cells(rows[rows.length - 1])[0];
            if (!cell) return;
            ed.model.change(w => w.setSelection(w.createPositionAt(cell.getChild(0) || cell, 'end')));
            ed.execute(command);
            ed.editing.view.focus();
            setTimeout(place, 60);
        };
        const colBtn = make('Add a column at the end', () => add('insertTableColumnRight', true));
        const rowBtn = make('Add a row at the end', () => add('insertTableRowBelow', false));
        const hide = () => { current = null; colBtn.style.display = rowBtn.style.display = 'none'; };
        const hideSoon = () => { clearTimeout(timer); timer = setTimeout(hide, 350); };
        const place = () => {
            if (!current || !document.contains(current.figure)) { hide(); return; }
            const t = (current.figure.querySelector('table') || current.figure).getBoundingClientRect();
            if (t.bottom < 0 || t.top > window.innerHeight || !t.width) { hide(); return; }
            colBtn.style.display = rowBtn.style.display = 'block';
            colBtn.style.left = Math.min(t.right + 4, window.innerWidth - 26) + 'px';
            colBtn.style.top = Math.max(0, t.top + t.height / 2 - 11) + 'px';
            rowBtn.style.left = Math.max(0, t.left + t.width / 2 - 11) + 'px';
            rowBtn.style.top = Math.min(t.bottom + 4, window.innerHeight - 26) + 'px';
        };
        const show = (figure) => {
            const ed = figure && editorFor(figure);
            if (!ed) return false;
            clearTimeout(timer);
            current = { figure, editor: ed };
            place();
            return true;
        };
        document.addEventListener('mousemove', (e) => {
            const t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('.notes-table-plus')) return;
            const fig = t.closest('.ck-content figure.table');
            if (fig) show(fig); else if (current) hideSoon();
        });
        document.addEventListener('selectionchange', () => {
            const n = document.getSelection && document.getSelection().anchorNode;
            const el = n && (n.nodeType === 1 ? n : n.parentElement);
            const fig = el && el.closest && el.closest('.ck-content figure.table');
            if (fig) show(fig);
        });
        document.addEventListener('scroll', () => { if (current) place(); }, true);
        window.addEventListener('resize', () => { if (current) place(); });
    }

    // The Table button: a new table when the cursor is outside one, otherwise what can
    // be done to the table the cursor is in.
    openNotesTableMenu() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const sel = editor.model.document.selection;
        const pos = sel.getFirstPosition();
        const picked = sel.getSelectedElement();
        const table = (picked && picked.is('element', 'table') && picked) || (pos && pos.findAncestor('table'));
        if (!table) { this.insertNotesTable(); return; }
        this.dismissNotesKeyboard();
        const ops = [
            ['Add a row above', 'insertTableRowAbove'],
            ['Add a row below', 'insertTableRowBelow'],
            ['Add a column to the left', 'insertTableColumnLeft'],
            ['Add a column to the right', 'insertTableColumnRight'],
            ['Delete this row', 'removeTableRow'],
            ['Delete this column', 'removeTableColumn'],
            ['Merge the selected cells', 'mergeTableCells'],
            ['Split this cell in two (down)', 'splitTableCellVertically'],
            ['Split this cell in two (across)', 'splitTableCellHorizontally'],
            ['Top row is a heading (on / off)', 'setTableRowHeader'],
            ['Left column is a heading (on / off)', 'setTableColumnHeader'],
        ].filter(([, name]) => { const c = editor.commands.get(name); return c && c.isEnabled; });
        this.showNotesListPopup(({ close }) => ({
            title: 'Table',
            emptyText: '',
            items: ops.map(([label, name]) => ({
                label,
                sub: '',
                onClick: () => { close(); editor.execute(name); editor.editing.view.focus(); }
            })).concat([{
                label: 'Delete the whole table',
                sub: '',
                onClick: () => { close(); editor.model.change(w => w.remove(table)); editor.editing.view.focus(); }
            }]),
            footer: []
        }));
    }

    buildNotesToolbar() {
        const row = document.createElement('div');
        row.className = 'notes-toolbar-row';
        // Tapping a toolbar button must not pull focus out of the text (which
        // would drop the caret and close the on-screen keyboard mid-edit).
        row.addEventListener('mousedown', (e) => {
            if (e.target.closest('button')) e.preventDefault();
        });

        // Icon-only buttons: the title attribute (hover tooltip) and aria-label
        // carry the name that used to be written out.
        const makeBtn = (icon, title, className, onClick) => {
            const b = document.createElement('button');
            b.className = 'notes-toolbar-btn notes-icon-btn' + (className ? ' ' + className : '');
            b.type = 'button';
            // The four arrow buttons use the original plain arrow characters; the rest
            // draw an icon.
            if (NOTES_ICONS[icon]) {
                b.innerHTML = NOTES_ICONS[icon];
            } else {
                b.textContent = icon;
                b.classList.add('notes-glyph-btn');
            }
            b.title = title;
            b.setAttribute('aria-label', title);
            b.addEventListener('click', onClick);
            return b;
        };

        row.appendChild(makeBtn('titles', 'Jump to a title', '', () => this.openNotesTitleList()));
        row.appendChild(makeBtn('history', 'Show or hide the comments (highlighted text) and their dates and times', 'notes-history-toggle', () => this.toggleNotesHistoryView()));
        this.applyNotesHistoryView(row);
        // Pushed to the bottom right of the toolbar (see the CSS): undo and redo
        // (mobile only - desktop has Ctrl+Z / Ctrl+Y), and on a phone the
        // zoom -/100%/+ control joins them (see placeNotesToolbarExtras).
        const tail = document.createElement('div');
        tail.className = 'notes-toolbar-tail';
        // Phone only: jump to the Kanban board or the flowchart (closing Notes).
        const toView = (board) => {
            // To the flowchart: what the cursor is in, if it is in the flowchart - a card
            // (its notes, or its part of the Kanban notes), else the node named like the
            // Title / Subtitle the cursor is under.
            let card = null;
            let heading = '';
            if (!board) {
                try { card = typeof this.kbActiveCardId === 'function' ? this.kbActiveCardId() : null; } catch (e) { card = null; }
                try {
                    const ed = this.getActiveNotesTarget().editor;
                    let b = ed && ed.model.document.selection.getFirstPosition().parent;
                    while (b && b.parent && !b.parent.is('rootElement')) b = b.parent;
                    for (; b && !heading; b = b.previousSibling) {
                        if (b.is('element', 'heading4') || b.is('element', 'heading5')) {
                            for (const ch of b.getChildren()) if (ch.is('$text')) heading += ch.data;
                            heading = heading.replace(/[⁠-⁤​]/g, '').trim();
                        }
                    }
                } catch (e) { heading = ''; }
            }
            // (On a phone Notes closes; beside the flowchart it stays open.)
            if (board || window.matchMedia('(max-width: 600px)').matches) this.hideReflectionPanel();
            if (board) { if (typeof this.toggleKanbanMode === 'function') this.toggleKanbanMode(true); }
            else {
                if (this._kanbanMode && typeof this.toggleKanbanMode === 'function') this.toggleKanbanMode(false);
                if (this._ganttMode && typeof this.toggleGanttMode === 'function') this.toggleGanttMode(false);
                if (this._ibMode && typeof this.toggleIdeaView === 'function') this.toggleIdeaView(this._ibMode, false);
                setTimeout(() => {
                    if (card && typeof this.showKanbanCardInFlowchart === 'function') { this.showKanbanCardInFlowchart(card); return; }
                    if (!heading) return;
                    const plain = s => String(s || '').replace(/\s*\(Simplify\?\)\s*$/, '').replace(/^Assumption:\s*/, '').trim().toLowerCase();
                    const want = plain(heading);
                    const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data && plain(x.data.name) === want);
                    if (!d) return;
                    if (typeof this.critFocusNode === 'function') this.critFocusNode(d.data);
                    else { this.selectNode(d); this.refreshRadialButtons(); }
                }, 80);
            }
        };
        // (Its own icon: the card icon is the "line to a card" button's.)
        tail.appendChild(makeBtn('kanbanView', 'Kanban board', 'notes-mobile-only', () => toView(true)));
        tail.appendChild(makeBtn('flowchart', 'Flowchart - show this card (or the title the cursor is under) in the flowchart', '', () => toView(false)));
        tail.appendChild(makeBtn('\u21A9', 'Undo', 'notes-undo-btn', () => this.undoNotesEdit()));
        tail.appendChild(makeBtn('\u21AA', 'Redo', 'notes-redo-btn', () => this.redoNotesEdit()));

        row.appendChild(makeBtn('drawing', 'Insert drawing', 'notes-insert-drawing-btn', () => this.startNewNotesDrawing()));

        // (On desktop too.)
        row.appendChild(makeBtn('photo', 'Insert a picture from the device at the cursor', '', () => this.insertNotesPhoto()));
        row.appendChild(makeBtn('search', 'Search this note', 'notes-search-btn', () => this.openNotesSearch()));
        row.appendChild(makeBtn('checklist', 'Checklist - turn the selected (or current) lines into a checklist', 'nt-checklist', () => this.toggleNotesChecklist()));
        row.appendChild(makeBtn('clearDone', 'Remove all checked (crossed-out) checklist lines in this note', '', () => this.removeCheckedChecklistLines()));
        row.appendChild(makeBtn('table', 'Table - insert a 3 x 3 table here; with the cursor in a table: add or delete rows and columns, merge cells (drag a column edge to resize)', 'nt-table', () => this.openNotesTableMenu()));
        row.appendChild(makeBtn('title', 'Title - click once for a title, twice for a subheading, three times for normal text', 'nt-title', () => this.toggleNotesTitle()));
        row.appendChild(makeBtn('subtitle', 'Subtitle - turn the selected (or current) lines into a subheading, or back to normal text', 'nt-subtitle', () => this.toggleNotesSubtitle()));
        row.appendChild(makeBtn('highlight', 'Highlight the selected text in yellow', 'nt-highlight', () => this.toggleNotesHighlight()));
        // Turns the current line into a Kanban card (kanban.js), in the board's leftmost column.
        row.appendChild(makeBtn('card', 'Card - turn this line into a Kanban card (leftmost column)', 'notes-card-btn', () => { if (typeof this.notesLineToCard === 'function') this.notesLineToCard(); }));

        // Always shown. One button: folds every title, or - once they're all
        // folded - unfolds them; its icon shows which it will do (see
        // updateNotesTitleControls).
        row.appendChild(makeBtn('foldAll', 'Fold all titles', 'notes-fold-toggle-btn', () => this.toggleAllTitleFolds()));

        row.appendChild(makeBtn('\u21E4', 'Outdent - decrease indent', 'notes-outdent-btn', () => this.outdentNotesLine()));
        row.appendChild(makeBtn('\u21E5', 'Indent - increase indent', 'notes-indent-btn', () => this.indentNotesLine()));
        row.appendChild(tail);

        return row;
    }

    renderNotesPanel() {
        if (!this.notesPanelBody) return;
        this.rememberNotesScroll();
        this._notesScrollKey = null;
        this.notesPanelBody.innerHTML = '';
        this.notesPanelBody.style.height = this._notesPanelHeight + 'px';

        // Tab bar + toolbar live in one wrapper so they can stick to the top
        // and slide away together on mobile (see updateNotesDocScrollMode).
        const topMenu = document.createElement('div');
        topMenu.id = 'notes-top-menu';
        this.notesPanelBody.appendChild(topMenu);
        const header = document.createElement('div');
        header.id = 'notes-panel-header-row';
        header.appendChild(this.buildNotesToolbar());

        // Full-screen + split-pane editing is desktop-only - there's no room on a
        // phone-sized screen to usefully split the view at all. Always created (not
        // gated on matchMedia here) and hidden by CSS instead, so it responds live
        // to the window actually being resized rather than only to whatever width
        // happened to be current the last time this panel was rebuilt.
        const fullscreenBtn = document.createElement('button');
        fullscreenBtn.id = 'notes-fullscreen-btn';
        fullscreenBtn.className = 'notes-toolbar-btn notes-icon-btn';
        fullscreenBtn.type = 'button';
        fullscreenBtn.innerHTML = NOTES_ICONS.fullscreen;
        fullscreenBtn.title = 'Open Notes full screen (and split into multiple panes)';
        fullscreenBtn.setAttribute('aria-label', 'Full screen');
        fullscreenBtn.addEventListener('click', () => this.openNotesFullscreen());
        header.appendChild(fullscreenBtn);

        topMenu.appendChild(header);
        // The tab buttons sit at the bottom of this (hide-on-scroll) menu.
        topMenu.appendChild(this.buildNotesTabBar());
        this.updateNotesPickerLabel();
        this.placeNotesToolbarExtras();

        const editorWrap = document.createElement('div');
        editorWrap.id = 'notes-editor-wrap';
        this.notesPanelBody.appendChild(editorWrap);

        this.destroyEmbeddedEditors();

        if (!window.CKEDITOR) {
            // vendor/ckeditor5/ckeditor5.umd.js (see index.html) failed to load -
            // surface this rather than silently showing an empty, uneditable box.
            editorWrap.textContent = 'Notes editor failed to load - check your connection and reload.';
            return;
        }

        // Only the open note's editor is built here, so opening Notes costs what
        // it always did; the others are built later (see schedulePrewarm).
        this.showEmbeddedEditor(this._activeNotesScope, this.getActiveNotesTab().id);
    }

    // ===== One live editor per note (embedded panel) =====
    // Swapping the one editor's content between notes meant re-rendering the whole
    // note on every tab tap (slow for long notes, slower on a phone). Instead each
    // note gets its own CKEditor, kept alive inside #notes-editor-wrap with only
    // the open one visible - so switching back to a note already opened is just
    // showing it again. this.notesEditor is always the open note's editor (null
    // for the moment while that note's editor is still being built), so everything
    // that acts on "the notes editor" keeps working unchanged. Each editor's
    // change handler writes into its OWN note (never "whichever is active").
    // The pool is capped; the least recently used are dropped.
    destroyEmbeddedEditors() {
        clearTimeout(this._notesPrewarmTimer);
        this.rememberNotesScroll();
        this._notesScrollKey = null;
        if (this._embeddedEditors) {
            this._embeddedEditors.forEach((entry) => {
                entry.dead = true;
                if (entry.editor) { try { entry.editor.destroy(); } catch (err) { /* ignore */ } }
            });
        }
        this._embeddedEditors = new Map();
        this._embeddedWanted = null;
        this.notesEditor = null;
    }

    destroyEmbeddedEditor(scope, tabId) {
        if (!this._embeddedEditors) return;
        const key = `${scope}:${tabId}`;
        const entry = this._embeddedEditors.get(key);
        if (!entry) return;
        entry.dead = true;
        this._embeddedEditors.delete(key);
        if (this.notesEditor === entry.editor) this.notesEditor = null;
        if (entry.editor) { try { entry.editor.destroy(); } catch (err) { /* ignore */ } }
        if (entry.holder && entry.holder.parentNode) entry.holder.remove();
    }

    // Makes (scope, tabId) the open note: shows its editor if it exists,
    // otherwise starts building it and shows it as soon as it's ready.
    showEmbeddedEditor(scope, tabId) {
        if (!this._embeddedEditors) this._embeddedEditors = new Map();
        const key = `${scope}:${tabId}`;
        this._embeddedWanted = key;
        let entry = this._embeddedEditors.get(key);
        if (!entry) entry = this.createEmbeddedEditor(scope, tabId);
        if (!entry) return;
        entry.lastUsed = Date.now();
        if (entry.editor) this.activateEmbeddedEntry(entry);
        else { this.notesEditor = null; this.showEmbeddedPreview(entry); }
    }

    // A long note's HTML in parts of about `size` characters, each whole top-level
    // blocks, a part never ending on a heading (its line under it would be added).
    splitNoteForLoading(html, size = 12000) {
        if (!html || html.length < size * 2) return [html];
        const t = document.createElement('template');
        t.innerHTML = html;
        const parts = [];
        let cur = [], len = 0;
        const isHeading = el => /^H[1-6]$/.test(el.tagName);
        Array.from(t.content.childNodes).forEach((node) => {
            const out = node.nodeType === 1 ? node.outerHTML : (node.nodeType === 3 ? node.textContent : '');
            if (!out) return;
            // (A new part starts at a heading once this one is big enough.)
            if (len >= size && node.nodeType === 1 && isHeading(node) && cur.length && !isHeading(cur[cur.length - 1].el)) {
                parts.push(cur.map(c => c.out).join(''));
                cur = []; len = 0;
            }
            cur.push({ el: node.nodeType === 1 ? node : { tagName: '' }, out });
            len += out.length;
            // (Or anywhere past twice the size, if no heading comes.)
            if (len >= size * 2 && !(node.nodeType === 1 && isHeading(node))) {
                parts.push(cur.map(c => c.out).join(''));
                cur = []; len = 0;
            }
        });
        if (cur.length) parts.push(cur.map(c => c.out).join(''));
        return parts.length ? parts : [html];
    }

    // The editor's whole note: what it holds plus the parts not yet put into it.
    noteFullData(ed) {
        return ed.getData() + (ed._restParts && ed._restParts.length ? ed._restParts.join('') : '');
    }

    // ----- A note's plain copy, shown while its editor is built -----
    // (Only what's safe to show: no scripts, frames or event handlers - a note can
    // come from someone else, through sharing or sync.)
    buildNotesPreview(html) {
        const preview = document.createElement('div');
        preview.className = 'notes-editor-preview ck ck-content ck-editor__editable ck-rounded-corners ck-editor__editable_inline ck-blurred';
        const t = document.createElement('template');
        // (Pictures as the editor shows them: the [[image:id]] markers as thumbnails.)
        t.innerHTML = String(html || '<p></p>')
            .replace(/<span data-note-media="(?:image|drawing)" data-id="[^"]*">(\[\[(?:image|drawing):[a-zA-Z0-9_-]+\]\])<\/span>/g, '$1')
            .replace(/\[\[(image|drawing):([a-zA-Z0-9_-]+)\]\]/g, '<span class="note-media-widget"><img class="note-media-widget-img" data-nm-type="$1" data-nm-id="$2"></span>');
        t.content.querySelectorAll('script, iframe, object, embed, link, meta, style, form, base').forEach(n => n.remove());
        t.content.querySelectorAll('*').forEach((el) => {
            Array.from(el.attributes).forEach((at) => {
                const n = at.name.toLowerCase();
                if (n.startsWith('on') || (/^(href|src|xlink:href|action|formaction)$/.test(n) && /^\s*(javascript|vbscript):/i.test(at.value))) el.removeAttribute(at.name);
            });
        });
        t.content.querySelectorAll('img[data-nm-id]').forEach((img) => {
            const src = this.getNotesMediaSrc(img.getAttribute('data-nm-type'), img.getAttribute('data-nm-id'));
            if (src && !/^\s*(javascript|vbscript):/i.test(src)) img.setAttribute('src', src);
        });
        // Folded Titles as in the editor: what's under them hidden.
        let hide = false;
        Array.from(t.content.children).forEach((el) => {
            if (el.tagName === 'H4') { hide = el.hasAttribute('data-folded'); return; }
            if (hide) el.classList.add('note-folded-hidden');
        });
        preview.appendChild(t.content);
        return preview;
    }

    showEmbeddedPreview(entry) {
        if (!entry || !entry.preview) return;
        const switching = this._notesScrollKey !== entry.key;
        if (switching) this.rememberNotesScroll();
        this._embeddedEditors.forEach(e => { e.holder.style.display = e === entry ? '' : 'none'; });
        this._notesScrollKey = entry.key;
        // Where to: the place this page was left at last time (phone start-up), else
        // where this note was scrolled to before, else the line the cursor was last on.
        const boot = window.__notesBootSnap;
        const remembered = this._notesScroll && this._notesScroll.get(entry.key);
        // (Start-up opens a note or two before the saved flowchart's own - only the one
        // the page was left on goes back to that place.)
        if (boot && !boot.used && boot.key === this.noteCaretKey(entry)) {
            const put = () => { if (!boot.used) window.scrollTo(0, boot.y); };
            put(); requestAnimationFrame(put);
        } else if (remembered) {
            this.restoreNotesScroll(entry);
        } else {
            let saved = null;
            try { saved = (JSON.parse(localStorage.getItem('notes-caret') || '{}') || {})[this.noteCaretKey(entry)]; } catch (e) { saved = null; }
            const line = saved && typeof saved.line === 'string' ? saved.line.trim() : '';
            const el = line && Array.from(entry.preview.querySelectorAll('p, h4, h5, h6, li')).find(x => x.textContent.trim() === line);
            if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
        }
    }

    // ----- Phone start-up: the Notes screen as it was left -----
    // When the page is put away (another app, the screen off, closed) with Notes
    // open on a phone, the open note, the Notes menu and the scroll are kept on
    // this device; next time index.html shows them straight away, before the app
    // has loaded, and the app takes over at the same place. (Not kept for a note
    // too big for the browser's storage.)
    wireNotesBootSnap() {
        if (this._bootSnapWired) return;
        this._bootSnapWired = true;
        const save = () => { try { this.saveNotesBootSnap(); } catch (e) { /* not kept */ } };
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });
        window.addEventListener('pagehide', save);
    }

    saveNotesBootSnap() {
        const KEY = 'notes-boot-snap';
        const phoneNotes = window.matchMedia('(max-width: 600px)').matches && document.body.classList.contains('notes-doc-scroll');
        const entry = phoneNotes && this._embeddedEditors && this._embeddedEditors.get(this._notesScrollKey);
        const tab = entry && this.getNotesTab(entry.scope, entry.tabId);
        if (!entry || !tab) { localStorage.removeItem(KEY); return; }
        const menu = document.getElementById('notes-top-menu');
        const snap = {
            key: this.noteCaretKey(entry),
            // (The note as saved - asking the editor for it can take a while on a long note.)
            html: tab.content || '',
            menu: menu ? menu.outerHTML : '',
            y: Math.round(window.scrollY),
            w: window.innerWidth,
            at: Date.now(),
        };
        const text = JSON.stringify(snap);
        if (text.length > 1500000) { localStorage.removeItem(KEY); return; }
        try { localStorage.setItem(KEY, text); } catch (e) { localStorage.removeItem(KEY); }
    }

    // The note's scroll as it is now, and put back.
    notesScrollNow(entry) {
        const { wrap, content } = this.notesScrollBoxes(entry);
        return { wrap: wrap ? wrap.scrollTop : 0, content: content ? content.scrollTop : 0, page: document.body.classList.contains('notes-doc-scroll') ? window.scrollY : null };
    }

    putNotesScroll(entry, at) {
        if (this._notesScrollKey !== entry.key) return;
        const { wrap, content } = this.notesScrollBoxes(entry);
        if (wrap) wrap.scrollTop = at.wrap;
        if (content) content.scrollTop = at.content;
        if (at.page !== null && document.body.classList.contains('notes-doc-scroll')) window.scrollTo(0, at.page);
    }

    activateEmbeddedEntry(entry) {
        // Hidden by the wrapper around each editor, never the editor's own element:
        // CKEditor rewrites that element's class/style back to what it had when the
        // editor was built every time it gains or loses focus, which would hide
        // (or show) the note again at the wrong moment.
        const switching = this._notesScrollKey !== entry.key;
        if (switching) this.rememberNotesScroll();
        this._embeddedEditors.forEach(e => { e.holder.style.display = e === entry ? '' : 'none'; });
        this.notesEditor = entry.editor;
        // Anything that changed this note elsewhere while its editor sat hidden
        // (sync, a Full Screen pane) is picked up now.
        this.syncEmbeddedEntry(entry);
        this._notesScrollKey = entry.key;
        // Back where the cursor last was; and, the first time this note is shown
        // since the page loaded, scrolled to it.
        // (Not again while the note stays open - that would move the cursor under you.)
        const firstTime = !entry.caretRestored;
        if (entry.editor) entry.caretRestored = true;
        // (A note never clicked into has no such place: scrolled as it was left.)
        if (switching || firstTime) {
            const found = this.restoreNoteCaret(entry, true);
            if (!found && switching && !firstTime) this.restoreNotesScroll(entry);
        }
        this.updateNotesTitleControls();
        this.trimEmbeddedEditors();
        this.schedulePrewarm();
    }

    // ----- The last cursor place in each note (kept on this device) -----
    noteCaretKey(entry) {
        const item = this.flowchartList && this.flowchartList[this.currentSlotIndex];
        return `${entry.scope === 'global' ? '' : (item ? item.title : '')}|${entry.key}`;
    }

    saveNoteCaret(entry, editor) {
        try {
            const pos = editor.model.document.selection.getFirstPosition();
            const all = JSON.parse(localStorage.getItem('notes-caret') || '{}') || {};
            // (The line's own words too: lines may be added above it meanwhile.)
            all[this.noteCaretKey(entry)] = { path: pos.path.slice(), line: this.noteLineText(pos.parent), at: Date.now() };
            const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
            localStorage.setItem('notes-caret', JSON.stringify(Object.fromEntries(keep)));
        } catch (e) { /* not kept */ }
    }

    noteLineText(block) {
        let t = '';
        if (block && block.is('element')) for (const ch of block.getChildren()) if (ch.is('$text')) t += ch.data;
        return t.slice(0, 120);
    }

    // The saved place, or (the note having changed) the nearest line with the same words.
    noteCaretPosition(ed, saved) {
        const root = ed.model.document.getRoot();
        let pos = null;
        try { pos = ed.model.createPositionFromPath(root, saved.path); } catch (e) { pos = null; }
        if (!saved.line || (pos && this.noteLineText(pos.parent) === saved.line)) return pos;
        let best = null;
        Array.from(root.getChildren()).forEach((b, i) => {
            if (this.noteLineText(b) !== saved.line) return;
            const d = Math.abs(i - saved.path[0]);
            if (!best || d < best.d) best = { b, d };
        });
        if (!best) return pos;
        const last = saved.path[saved.path.length - 1];
        return ed.model.createPositionAt(best.b, Math.min(last, best.b.maxOffset));
    }

    restoreNoteCaret(entry, scroll) {
        const ed = entry && entry.editor;
        if (!ed) return false;
        let saved = null;
        try { saved = (JSON.parse(localStorage.getItem('notes-caret') || '{}') || {})[this.noteCaretKey(entry)]; } catch (e) { saved = null; }
        if (!saved || !Array.isArray(saved.path)) return false;
        try {
            // (A place further down than what's loaded: the rest goes in first.)
            if (ed._restParts && ed._restParts.length && ed._loadMoreParts && saved.path[0] >= ed.model.document.getRoot().childCount - 1) ed._loadMoreParts(true);
            entry.applying = true;
            const at = this.noteCaretPosition(ed, saved);
            if (!at) return false;
            ed.model.change(w => w.setSelection(at));
        } catch (e) { return false; /* the note changed - not there any more */ } finally { entry.applying = false; }
        if (!scroll || entry.keepPlace) return true;
        // Scrolled to that place once the note is on screen.
        setTimeout(() => {
            try {
                const pos = ed.model.document.selection.getFirstPosition();
                const viewPos = ed.editing.mapper.toViewPosition(pos);
                const dom = ed.editing.view.domConverter.viewPositionToDom(viewPos);
                const node = dom && dom.parent;
                const el = node && (node.nodeType === 1 ? node : node.parentElement);
                if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
            } catch (e) { /* stays where it is */ }
        }, 0);
        return true;
    }

    // Where each note was scrolled to, so coming back to it shows the same place.
    // On a phone the page itself scrolls; otherwise the notes area (or the note
    // inside it) does.
    notesScrollBoxes(entry) {
        const wrap = document.getElementById('notes-editor-wrap');
        const content = entry && entry.holder && entry.holder.querySelector('.ck-content');
        return { wrap, content };
    }

    // Where the open note is scrolled to, to put back after a sync reloads the notes.
    captureNotesPlace() {
        try {
            const key = this._notesScrollKey;
            const entry = key && this._embeddedEditors && this._embeddedEditors.get(key);
            if (!entry || entry.holder.style.display === 'none') return null;
            return { key, at: this.notesScrollNow(entry) };
        } catch (e) { return null; }
    }

    reapplyNotesPlace(place) {
        if (!place) return;
        if (!this._notesScroll) this._notesScroll = new Map();
        this._notesScroll.set(place.key, place.at);
        let touched = false;
        const stop = () => { touched = true; };
        window.addEventListener('touchstart', stop, { once: true, capture: true, passive: true });
        window.addEventListener('wheel', stop, { once: true, capture: true, passive: true });
        // (The notes are built again a moment later; once they are up, back to the place.)
        [100, 500, 1200, 2500, 5000].forEach((ms) => setTimeout(() => {
            if (touched) return;
            const entry = this._embeddedEditors && this._embeddedEditors.get(place.key);
            if (entry && !entry.dead && this._notesScrollKey === place.key) this.putNotesScroll(entry, place.at);
        }, ms));
    }

    rememberNotesScroll() {
        const key = this._notesScrollKey;
        const entry = key && this._embeddedEditors && this._embeddedEditors.get(key);
        if (!entry || entry.holder.style.display === 'none') return;
        if (!this._notesScroll) this._notesScroll = new Map();
        const { wrap, content } = this.notesScrollBoxes(entry);
        this._notesScroll.set(key, {
            wrap: wrap ? wrap.scrollTop : 0,
            content: content ? content.scrollTop : 0,
            page: document.body.classList.contains('notes-doc-scroll') ? window.scrollY : null
        });
    }

    restoreNotesScroll(entry) {
        const at = (this._notesScroll && this._notesScroll.get(entry.key)) || { wrap: 0, content: 0, page: 0 };
        const put = () => {
            if (this._notesScrollKey !== entry.key) return;
            const { wrap, content } = this.notesScrollBoxes(entry);
            if (wrap) wrap.scrollTop = at.wrap;
            if (content) content.scrollTop = at.content;
            if (document.body.classList.contains('notes-doc-scroll') && at.page !== null) window.scrollTo(0, at.page);
        };
        put();
        requestAnimationFrame(put);
    }

    // Brings a (possibly hidden) editor in line with its note's stored content.
    syncEmbeddedEntry(entry) {
        const tab = this.getNotesTab(entry.scope, entry.tabId);
        if (!tab) {
            this.destroyEmbeddedEditor(entry.scope, entry.tabId);
            return;
        }
        if (!entry.editor || tab.content === entry.lastContent) return;
        const ed = entry.editor;
        // Never while typing: a sync arriving mid-word waits until typing pauses
        // (else what was typed meanwhile was lost or came back twice).
        if (ed.ui.focusTracker.isFocused && Date.now() - (this._lastNotesTypingAt || 0) < 1500) {
            clearTimeout(entry.syncLater);
            entry.syncLater = setTimeout(() => this.syncEmbeddedEntry(entry), 1600);
            return;
        }
        // Typing not yet taken into the note: kept, merged with the other version
        // (what this editor last had being what both started from), not replaced.
        let next = tab.content || '';
        if (entry.dirty) {
            try {
                const local = this.noteFullData(ed);
                if (local !== entry.lastContent && typeof NotesMerge !== 'undefined') {
                    next = NotesMerge.mergeHtml(entry.lastContent, local, next);
                    tab.content = next;
                    this._pendingNotesSave = true;
                    if (typeof this.scheduleNotesAutosave === 'function') this.scheduleNotesAutosave();
                }
            } catch (err) { console.error('Merging the note with typing kept:', err); }
            entry.dirty = false;
        }
        if (next === entry.lastContent) return;
        const path = ed.ui.focusTracker.isFocused ? ed.model.document.selection.getFirstPosition().path.slice() : null;
        entry.applying = true;
        try {
            const nextParts = this.splitNoteForLoading(next || '');
            // (A long note: its first part now, the rest kept aside as when it was built.)
            if (ed._restParts && nextParts.length > 1) { ed.setData(nextParts[0] || '<p></p>'); ed._restParts = nextParts.slice(1); }
            else { ed._restParts = []; ed.setData(next || '<p></p>'); }
        } finally {
            entry.applying = false;
        }
        entry.lastContent = next;
        if (path) {
            try {
                ed.model.change(w => w.setSelection(ed.model.createPositionFromPath(ed.model.document.getRoot(), path)));
            } catch (err) { /* the text got shorter - leave the caret where it landed */ }
        } else this.restoreNoteCaret(entry, false);
    }

    refreshEmbeddedEditors() {
        if (!this._embeddedEditors) return;
        Array.from(this._embeddedEditors.values()).forEach(entry => this.syncEmbeddedEntry(entry));
    }

    trimEmbeddedEditors(max = 8) {
        if (!this._embeddedEditors || this._embeddedEditors.size <= max) return;
        const candidates = Array.from(this._embeddedEditors.values())
            .filter(e => e.key !== this._embeddedWanted && e.editor && !e.editor.ui.focusTracker.isFocused)
            .sort((a, b) => a.lastUsed - b.lastUsed);
        while (this._embeddedEditors.size > max && candidates.length) {
            const old = candidates.shift();
            this.destroyEmbeddedEditor(old.scope, old.tabId);
        }
    }

    // Builds the other open notes' editors in the background, one at a time and
    // only while idle - well after Notes itself is on screen - so that the first
    // visit to each is as quick as every later one.
    schedulePrewarm(delay = 2500) {
        clearTimeout(this._notesPrewarmTimer);
        // Switched off everywhere: building a note's editor in the background held up
        // the whole page - 6.5 seconds for one note of a big flowchart, a few seconds
        // after loading or switching flowcharts. Each note's editor is built when
        // it's opened instead.
        return;
        this._notesPrewarmTimer = setTimeout(() => this.prewarmNextEmbeddedEditor(), delay);
    }

    prewarmNextEmbeddedEditor() {
        if (!window.CKEDITOR || !this._embeddedEditors || this._embeddedEditors.size >= 6) return;
        const busy = document.hidden
            || Date.now() - (this._lastNotesTypingAt || 0) < 3000
            || (this.notesFullscreenOverlay && this.notesFullscreenOverlay.style.display !== 'none');
        if (busy) { this.schedulePrewarm(4000); return; }
        const next = this.getPinnedNotes().find(e => !this._embeddedEditors.has(`${e.scope}:${e.tab.id}`));
        if (!next) return;
        const run = () => {
            if (!this._embeddedEditors || this._embeddedEditors.has(`${next.scope}:${next.tab.id}`)) return;
            this.createEmbeddedEditor(next.scope, next.tab.id);
            this.schedulePrewarm(1500);
        };
        if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 8000 });
        else run();
    }

    createEmbeddedEditor(scope, tabId) {
        const wrap = document.getElementById('notes-editor-wrap');
        const tab = this.getNotesTab(scope, tabId);
        if (!wrap || !tab || !window.CKEDITOR) return null;
        const key = `${scope}:${tabId}`;
        const holder = document.createElement('div');
        holder.className = 'notes-editor-holder';
        holder.style.display = 'none';
        const host = document.createElement('div');
        host.className = 'notes-editor-host';
        holder.appendChild(host);
        host.dataset.key = key;
        wrap.appendChild(holder);
        // Until the editor is built (seconds for a long note on a phone) the note is
        // shown as it is, read-only - a plain copy, quick to draw - in its place.
        // (A long note is only drawn and loaded a part at a time: the first now, the
        // next as you scroll towards them - see the sentinel below.)
        const parts = this.splitNoteForLoading(tab.content || '');
        const preview = this.buildNotesPreview(parts[0]);
        holder.insertBefore(preview, host);
        const entry = { key, scope, tabId, holder, host, preview, editor: null, lastContent: tab.content, lastUsed: Date.now(), applying: false, dead: false };
        this._embeddedEditors.set(key, entry);

        const { DecoupledEditor, Essentials, Paragraph, Heading, List, TodoList, Highlight } = window.CKEDITOR;
        // Started a moment later (a microtask) rather than right now: startup
        // renders the Notes panel more than once in a single synchronous pass
        // (once with defaults, again after the saved flowchart loads), and an
        // editor for a render that's immediately replaced shouldn't be built.
        // A long note goes into its editor a part at a time, with the page free in
        // between (scrolling the plain copy, which stays up until it's all in) - in
        // one go it held the whole page up for seconds on a phone.
        entry.loadingParts = parts.length > 1;
        // (Hidden from its holder, never on the editor's own element: CKEditor puts
        // back the style that had when it was built.)
        // (A long one also starts a moment later, after start-up's own work, not with it.)
        (entry.loadingParts ? new Promise(r => setTimeout(r, 0)) : Promise.resolve()).then(() => {
            if (entry.dead) return null;
            return DecoupledEditor.create(host, {
            licenseKey: 'GPL',
            plugins: [Essentials, Paragraph, Heading, List, TodoList, Highlight, window.CKEDITOR.FindAndReplaceEditing, ...(window.CKEDITOR.HorizontalLine ? [window.CKEDITOR.HorizontalLine] : []), this.getNoteMediaMarkerPlugin(), this.getNoteTitleFoldPlugin(), this.getNoteStampPlugin(), ...this.getNoteTablePlugins()].filter(Boolean),
            // The little toolbar over a table (rows, columns, merge cells, cell colours).
            table: { contentToolbar: ['tableRow', 'tableColumn', 'mergeTableCells', 'tableCellProperties'] },
            noteMediaMarkerApp: this,
            // Only paragraph/heading4 ("Title") are offered - matches the old
            // Tiptap config (StarterKit's heading restricted to level 4 only).
            heading: {
                options: [
                    { model: 'paragraph', title: 'Paragraph', class: 'ck-heading_paragraph' },
                    { model: 'heading4', view: 'h4', title: 'Title', class: 'ck-heading_heading4' },
                    { model: 'heading5', view: 'h5', title: 'Subheading', class: 'ck-heading_heading5' },
                    { model: 'heading6', view: 'h6', title: 'Minor heading', class: 'ck-heading_heading6' },
                ],
            },
            // The Highlight button's colours (see NOTES_HIGHLIGHT_COLORS).
            highlight: {
                options: [
                    ...NOTES_HIGHLIGHT_COLORS.map(c => ({ model: c.model, class: c.cls, title: c.title, color: c.color, type: 'marker' })),
                ],
            },
            // Which note this editor shows (the highlight time stamps are looked up in it).
            noteTab: { scope: entry.scope, tabId: entry.tabId },
            initialData: parts[0] || '<p></p>',
            });
        }).then(async (editor) => {
            if (!editor) return;
            const gone = () => entry.dead || this._embeddedEditors.get(key) !== entry;
            if (gone()) {
                try { editor.destroy(); } catch (err) { /* ignore */ }
                return;
            }
            if (entry.loadingParts) {
                entry.loadingParts = false;
                // The rest of a long note waits here, outside the editor, and goes in a
                // part at a time as the end comes near (or all at once if something needs
                // it: the saved cursor place, a sync). Saving puts it back after the
                // editor's text, so nothing is lost meanwhile (see noteFullData).
                editor._restParts = parts.slice(1);
                const more = document.createElement('div');
                more.className = 'notes-more-sentinel';
                more.textContent = 'Loading more of this note\u2026';
                holder.appendChild(more);
                const loadNext = (all) => {
                    if (!editor._restParts || !editor._restParts.length || editor.state === 'destroyed') return;
                    const batch = all ? editor._restParts.splice(0) : editor._restParts.splice(0, 1);
                    entry.applying = true;
                    try {
                        editor.model.enqueueChange({ isUndoable: false }, (w) => {
                            batch.forEach((html) => {
                                const frag = editor.data.parse(html);
                                w.insert(frag, w.createPositionAt(editor.model.document.getRoot(), 'end'));
                            });
                        });
                    } finally { entry.applying = false; }
                    if (!editor._restParts.length) { more.remove(); if (io) io.disconnect(); }
                };
                editor._loadMoreParts = loadNext;
                let io = null;
                if (typeof IntersectionObserver !== 'undefined') {
                    io = new IntersectionObserver((list) => {
                        if (list.some(e => e.isIntersecting)) setTimeout(() => loadNext(false), 0);
                    }, { rootMargin: '2500px 0px' });
                    io.observe(more);
                } else loadNext(true);
            }
            // DecoupledEditor doesn't attach its own toolbar/UI anywhere by
            // default - this app drives it entirely through its own
            // Checklist/Title/Outdent/Indent buttons above instead (see
            // toggleNotesChecklist/toggleNotesTitle/indentNotesLine/
            // outdentNotesLine), so editor.ui.view.toolbar.element is
            // deliberately never inserted into the page.
            entry.editor = editor;
            // A live reference the NoteMediaMarker plugin reads directly (see
            // getNoteMediaMarkerPlugin) - config.noteMediaMarkerApp above is only
            // for the plugin's very first (pre-interactive) conversion pass, since
            // editor.config.get() deep-clones its value on every read.
            editor.notesApp = this;
            this.installNotesBackspaceDedent(editor);

            // Tab/Shift+Tab indent/outdent the current line - same commands as
            // the Indent/Outdent buttons. CKEditor's List plugin doesn't bind
            // Tab for this on its own the way Tiptap's did, so left alone,
            // Tab just does the browser's native "move focus to the next
            // focusable element" - jumping focus (and the caret) out of the
            // editor entirely and onto whatever toolbar button happens to be
            // next, which is what "the caret disappears" actually was.
            editor.editing.view.document.on('keydown', (evt, data) => {
                if (data.domEvent.key === 'Tab') {
                    // In a table Tab / Shift+Tab move between cells (the editor's own).
                    const at = editor.model.document.selection.getFirstPosition();
                    if (at && at.findAncestor('tableCell')) return;
                    data.preventDefault();
                    evt.stop();
                    if (data.domEvent.shiftKey) {
                        this.outdentNotesLine();
                    } else {
                        this.indentNotesLine();
                    }
                }
            }, { priority: 'high' });

            // Only image *data* (a screenshot, or an image copied from an image
            // editor) is intercepted here - everything else (plain text, a
            // pasted URL) leaves the event alone so CKEditor's own default
            // paste handling still runs normally.
            editor.editing.view.document.on('clipboardInput', (evt, data) => {
                this._notesDrawingInsertTarget = { editor, scope: entry.scope, tabId: entry.tabId };
                if (this.handleNotesPaste(data.dataTransfer, entry.scope)) {
                    evt.stop();
                } else {
                    this._notesDrawingInsertTarget = null;
                }
            });

            editor.ui.focusTracker.on('change:isFocused', (evt, name, isFocused) => {
                if (isFocused) {
                    const root = editor.editing.view.getDomRoot();
                    if (root) this.keepNotesHardLeft(root);
                    this.foldNotesSection();
                } else if (this._pendingNotesSave) {
                    this._pendingNotesSave = false;
                    this.autosave();
                }
            });

            // The note's HTML is taken a moment after typing pauses, not on every
            // key: turning a long note into HTML each keystroke is what made
            // typing lag on phones. Saving takes it straight away (flushNotesEditors).
            let dirtyTimer = null;
            const flush = () => {
                clearTimeout(dirtyTimer);
                dirtyTimer = null;
                if (!entry.dirty || editor.state === 'destroyed') return false;
                entry.dirty = false;
                const t = this.getNotesTab(entry.scope, entry.tabId);
                if (!t) return false;
                const html = this.noteFullData(editor);
                t.content = html;
                entry.lastContent = html;
                return true;
            };
            editor._flushNotes = flush;
            editor.model.document.on('change:data', () => {
                // A refresh pushing the stored content into this editor (see
                // syncEmbeddedEntry) isn't an edit.
                if (entry.applying) return;
                if (!this.getNotesTab(entry.scope, entry.tabId)) return;
                entry.dirty = true;
                const remote = !!this._applyingRemoteGlobalNotes;
                clearTimeout(dirtyTimer);
                // (Reading a long note back as HTML takes a while on a phone - the bigger
                // the note, the longer the pause in typing waited for. Saving, leaving
                // the page or another view take it at once anyway: flushNotesEditors.)
                const wait = 250 + Math.min(2750, Math.round(((entry.lastContent || '').length + (editor._restParts && editor._restParts.length ? 1e5 : 0)) / 40));
                dirtyTimer = setTimeout(() => {
                    if (!flush()) return;
                    if (!remote && !this._applyingRemoteGlobalNotes) {
                        this._pendingNotesSave = true;
                        this.scheduleNotesAutosave();
                    }
                }, wait);
            });
            editor._noteTabRef = { scope: entry.scope, tabId: entry.tabId };
            // Where the cursor was last put in this note is remembered (on this
            // device), to go back to next time - after leaving Notes, a reload or
            // another view.
            let caretTimer = null;
            editor.model.document.selection.on('change:range', () => {
                if (entry.applying || !editor.ui.focusTracker.isFocused) return;
                clearTimeout(caretTimer);
                entry.caretMoved = true;
                caretTimer = setTimeout(() => {
                    if (!entry.caretMoved || editor.state === 'destroyed') return;
                    entry.caretMoved = false;
                    this.saveNoteCaret(entry, editor);
                }, 400);
            });
            this.wireNotesEditorFeedback(editor, true);

            // The plain copy gives way to the editor, at the same place on screen (where
            // it was opened, or where it's been scrolled to meanwhile).
            if (window.__notesBootSnap && window.__notesBootSnap.key === this.noteCaretKey(entry)) window.__notesBootSnap.used = true;
            const shown = entry.preview && entry.holder.style.display !== 'none' && this._notesScrollKey === key;
            const keep = shown ? this.notesScrollNow(entry) : null;
            if (entry.preview) { entry.preview.remove(); entry.preview = null; }
            if (this._embeddedWanted === key) {
                if (keep) entry.keepPlace = keep;
                this.activateEmbeddedEntry(entry);
                if (keep) { this.putNotesScroll(entry, keep); requestAnimationFrame(() => this.putNotesScroll(entry, keep)); }
                entry.keepPlace = null;
            }
        }).catch((err) => {
            console.error('Failed to create Notes editor:', err);
            if (this._embeddedEditors && this._embeddedEditors.get(key) === entry) this._embeddedEditors.delete(key);
            host.textContent = 'Notes editor failed to load - check your connection and reload.';
        });
        return entry;
    }

    // Toggles the selected (or current) lines' checklist state. Uses
    // CKEditor's own default TodoList command as-is for now (no custom
    // per-item conversion yet) - like Tiptap's own default toggleTaskList,
    // this converts the WHOLE enclosing list, not just the current line;
    // preserving only the current line's nesting (the way the old Tiptap
    // version's custom convertNotesListItemType worked) is a follow-up.
    // Each of these acts on getActiveNotesTarget()'s editor rather than always
    // this.notesEditor - the embedded one normally, or whichever full-screen pane
    // is currently focused, so the one relocated toolbar (see buildNotesToolbar)
    // can serve either view.
    // Saves (and so syncs) a couple of seconds after typing pauses, rather than
    // only when the text loses focus - a note left open on one device would
    // otherwise never reach the others. Also flushed when the page is hidden.
    // ----- Highlight history -----
    // Highlighting text in a colour time stamps it: the text is tagged (noteStamp) with a
    // history entry (tab.log, see NotesMerge.mergeLogs) holding the date and time it was
    // highlighted, the colour and the words. An entry can also carry a comment - e.g.
    // who asked for the change.
    trimNoteLog(tab) {
        if (!Array.isArray(tab.log)) return;
        while (tab.log.length > NOTES_LOG_MAX) {
            let i = tab.log.findIndex(x => !x.c);
            if (i < 0) i = 0;
            tab.log.splice(i, 1);
        }
    }

    // The CKEditor plugin for it: one invisible text attribute, noteStamp = the id of the
    // history entry the text was highlighted under (kept in the note's HTML).
    getNoteStampPlugin() {
        if (this._NoteStampPlugin) return this._NoteStampPlugin;
        const { Plugin } = window.CKEDITOR;
        const app = this;

        class NoteStampPlugin extends Plugin {
            static get pluginName() { return 'NoteStamp'; }

            afterInit() {
                const editor = this.editor;
                editor.model.schema.extend('$text', { allowAttributes: ['noteStamp'] });
                editor.conversion.for('upcast').elementToAttribute({
                    view: { name: 'span', attributes: { 'data-note-stamp': /.+/ } },
                    model: { key: 'noteStamp', value: (el) => el.getAttribute('data-note-stamp') },
                });
                editor.conversion.for('downcast').attributeToElement({
                    model: 'noteStamp',
                    view: (value, { writer }) => writer.createAttributeElement('span', { 'data-note-stamp': value }, { priority: 3 }),
                });

                // In the editor, the date and time of the highlights in a paragraph are shown
                // in small print on a line under it (drawn by CSS from data-note-times on the
                // paragraph's on-screen element, so it is never part of the note's text and
                // never sits inside a line of words).
                const refreshTimes = () => {
                    const root = editor.model.document.getRoot();
                    const ref = editor.config.get('noteTab');
                    const tab = ref && app.getNotesTab(ref.scope, ref.tabId);
                    if (!root || !tab) return;
                    const byId = new Map((Array.isArray(tab.log) ? tab.log : []).map(x => [x.id, x]));
                    // A highlight over several paragraphs gets its time once, under the last one.
                    const blocks = Array.from(root.getChildren());
                    const idsPerBlock = blocks.map((block) => {
                        const ids = [];
                        for (const child of block.getChildren()) {
                            const id = child.is('$text') ? child.getAttribute('noteStamp') : null;
                            if (id && !ids.includes(id)) ids.push(id);
                        }
                        return ids;
                    });
                    const lastBlockOf = new Map();
                    idsPerBlock.forEach((ids, i) => ids.forEach(id => lastBlockOf.set(id, i)));
                    editor.editing.view.change((writer) => {
                        blocks.forEach((block, i) => {
                            const ids = idsPerBlock[i].filter(id => lastBlockOf.get(id) === i);
                            const times = ids.map(id => byId.get(id)).filter(Boolean).map(en => app.formatNoteStampShort(en) + (en.c ? ' - ' + en.c : ''));
                            let label = times.slice(0, 3).join(' · ');
                            if (times.length > 3) label += ` · +${times.length - 3} more`;
                            const viewEl = editor.editing.mapper.toViewElement(block);
                            if (!viewEl) return;
                            const current = viewEl.getAttribute('data-note-times');
                            if (label && current !== label) writer.setAttribute('data-note-times', label, viewEl);
                            else if (!label && current !== undefined) writer.removeAttribute('data-note-times', viewEl);
                        });
                    });
                };
                // A moment after typing pauses (it goes through every line).
                let timesTimer = null;
                editor.model.document.on('change:data', () => { clearTimeout(timesTimer); timesTimer = setTimeout(refreshTimes, 200); }, { priority: 'low' });
                editor.once('ready', refreshTimes);
                editor._noteRefreshTimes = refreshTimes;

                // With the History button on, all the default text (text with no comment
                // stamp on it) is shown in yellow. Done with on-screen-only
                // markers, so nothing about it is saved in the note.
                editor.conversion.for('editingDowncast').markerToHighlight({
                    model: 'noteDefault',
                    view: { classes: 'note-default-text', priority: 0 },
                });
                const refreshDefault = () => {
                    if (editor.state === 'destroyed') return;
                    const model = editor.model;
                    const root = model.document.getRoot();
                    if (!root) return;
                    const on = app.notesHistoryShown();
                    const stale = Array.from(model.markers).filter(m => m.name.startsWith('noteDefault:'));
                    if (!on && !stale.length) return;
                    model.change((writer) => {
                        stale.forEach(m => writer.removeMarker(m));
                        if (!on) return;
                        let n = 0;
                        let run = null;
                        const flush = () => {
                            if (run) writer.addMarker('noteDefault:' + (n++), { range: run, usingOperation: false, affectsData: false });
                            run = null;
                        };
                        for (const item of writer.createRangeIn(root).getItems()) {
                            if (!item.is('$textProxy') || item.hasAttribute('noteStamp') || !/\S/.test(item.data)) { flush(); continue; }
                            // titles and subheadings are left alone
                            if (item.parent.is('element', 'heading4') || item.parent.is('element', 'heading5') || item.parent.is('element', 'heading6')) { flush(); continue; }
                            const r = model.createRangeOn(item);
                            if (run && run.end.isEqual(r.start)) run = writer.createRange(run.start, r.end);
                            else { flush(); run = r; }
                        }
                        flush();
                    });
                };
                let defaultTimer = null;
                editor.model.document.on('change:data', () => {
                    clearTimeout(defaultTimer);
                    defaultTimer = setTimeout(refreshDefault, 150);
                }, { priority: 'low' });
                editor.once('ready', refreshDefault);
                editor._noteRefreshDefault = refreshDefault;

                // "Assumption:" at the start of a line (what the flowchart's assumption nodes
                // become in the notes) is shown in red. On-screen-only markers again, so
                // nothing about it is saved in the note.
                editor.conversion.for('editingDowncast').markerToHighlight({
                    model: 'noteAssumption',
                    view: { classes: 'note-assumption-word', priority: 1 },
                });
                const refreshAssumption = () => {
                    if (editor.state === 'destroyed') return;
                    const model = editor.model;
                    const root = model.document.getRoot();
                    if (!root) return;
                    const stale = Array.from(model.markers).filter(m => m.name.startsWith('noteAssumption:'));
                    const found = [];
                    for (const item of model.createRangeIn(root).getItems()) {
                        if (!item.is('element') || !/^(paragraph|heading\d)$/.test(item.name)) continue;
                        let text = '';
                        let plain = true;
                        for (const ch of item.getChildren()) {
                            if (ch.is('$text')) text += ch.data; else { plain = false; break; }
                        }
                        const m = plain && /^[^\p{L}\p{N}]*(Assumption:)/u.exec(text);
                        if (m) found.push([item, m.index + m[0].length - m[1].length, m.index + m[0].length]);
                    }
                    if (!found.length && !stale.length) return;
                    model.change((writer) => {
                        stale.forEach(m => writer.removeMarker(m));
                        found.forEach(([block, from, to], i) => {
                            writer.addMarker('noteAssumption:' + i, {
                                range: writer.createRange(writer.createPositionAt(block, from), writer.createPositionAt(block, to)),
                                usingOperation: false, affectsData: false
                            });
                        });
                    });
                };
                let assumptionTimer = null;
                editor.model.document.on('change:data', () => {
                    clearTimeout(assumptionTimer);
                    assumptionTimer = setTimeout(refreshAssumption, 120);
                }, { priority: 'low' });
                editor.once('ready', refreshAssumption);
                editor._noteRefreshAssumption = refreshAssumption;

                // Comments made by the previous version were also given a green highlight;
                // take that off (comments are not coloured). Colours picked from the old
                // colour bar have a colour on their entry and are left alone.
                const dropCommentGreen = () => {
                    const ref = editor.config.get('noteTab');
                    const tab = ref && app.getNotesTab(ref.scope, ref.tabId);
                    const root = editor.model.document.getRoot();
                    if (!tab || !Array.isArray(tab.log) || !root) return;
                    const plain = new Set(tab.log.filter(x => x.k === 'h' && x.c && !x.col).map(x => x.id));
                    if (!plain.size) return;
                    const ranges = [];
                    for (const item of editor.model.createRangeIn(root).getItems()) {
                        if (item.is('$textProxy') && item.getAttribute('highlight') === 'greenMarker' && plain.has(item.getAttribute('noteStamp'))) {
                            ranges.push(editor.model.createRangeOn(item));
                        }
                    }
                    if (!ranges.length) return;
                    editor.model.enqueueChange({ isUndoable: false }, (writer) => {
                        ranges.forEach(r => writer.removeAttribute('highlight', r));
                    });
                };
                editor.once('ready', dropCommentGreen);
                editor._noteDropCommentGreen = dropCommentGreen;

                // On a shared flowchart with History on, what you type is commented
                // with your name and dated (one entry per spell of writing). Text
                // typed next to someone else's takes your name, not theirs.
                editor.model.document.on('change', (evt, batch) => {
                    if (!batch.isLocal || !batch.isUndoable || editor.state !== 'ready' || !app.notesHistoryShown()) return;
                    const ref = editor.config.get('noteTab');
                    if (!ref || ref.scope !== 'chart' || !app.notesCollaborating()) return;
                    const tab = app.getNotesTab(ref.scope, ref.tabId);
                    const me = app.notesAuthorName();
                    if (!tab || !me) return;
                    const mine = new Set((Array.isArray(tab.log) ? tab.log : []).filter(x => x.a === me).map(x => x.id));
                    const model = editor.model;
                    const ranges = [];
                    for (const ch of model.document.differ.getChanges()) {
                        if (ch.type !== 'insert' || ch.name !== '$text') continue;
                        const parent = ch.position.parent;
                        if (parent && parent.is('element') && /^heading[456]$/.test(parent.name)) continue;
                        const range = model.createRange(ch.position, ch.position.getShiftedBy(ch.length));
                        let needs = false;
                        for (const it of range.getItems()) {
                            if (it.is('$textProxy') && !mine.has(it.getAttribute('noteStamp'))) { needs = true; break; }
                        }
                        if (needs) ranges.push(range);
                    }
                    if (!ranges.length) return;
                    const id = app.notesAuthorEntryId(tab, me);
                    model.enqueueChange(batch, (writer) => {
                        for (const r of model.schema.getValidRanges(ranges, 'noteStamp')) writer.setAttribute('noteStamp', id, r);
                    });
                });

                // History mode: the comment bar opens when text gets selected, hides when not.
                let selTimer = null;
                editor.model.document.selection.on('change:range', () => {
                    clearTimeout(selTimer);
                    selTimer = setTimeout(() => app.syncNotesCommentBar(editor), 80);
                });
            }
        }
        this._NoteStampPlugin = NoteStampPlugin;
        return NoteStampPlugin;
    }

    // ----- Collaboration: who wrote what in the notes -----
    // The open flowchart is shared (sharing.js) - its notes then name who wrote them.
    notesCollaborating() {
        const item = this.flowchartList && this.flowchartList[this.currentSlotIndex];
        return !!(item && item.share && item.share.id);
    }

    // The name you go by (the one you joined a shared flowchart with, or your
    // sign-in email's first part - see kanban.js kbMyName).
    notesAuthorName() {
        if (typeof this.kbMyName === 'function') return this.kbMyName();
        return (localStorage.getItem('flowchart-guest-name') || '').trim();
    }

    // The history entry your typing goes under: your latest one if you wrote
    // within the last half hour (its time moves on), otherwise a new one.
    notesAuthorEntryId(tab, me) {
        if (!Array.isArray(tab.log)) tab.log = [];
        const now = Date.now();
        for (let i = tab.log.length - 1; i >= 0; i--) {
            const x = tab.log[i];
            if (x.a === me && x.k === 'h' && now - (x.e || x.t) < 30 * 60000) { x.e = now; x.m = now; return x.id; }
        }
        const entry = { id: this.nextNotesId('hl'), t: now, e: now, k: 'h', c: me, a: me, m: now };
        tab.log.push(entry);
        this.trimNoteLog(tab);
        return entry.id;
    }

    // The History button shows or hides every highlight colour and the dates and times
    // under them (the text itself is untouched either way). Remembered on this device.
    notesHistoryShown() {
        try { return localStorage.getItem('notes-history-shown') === '1'; } catch (err) { return false; }
    }

    applyNotesHistoryView(root = document) {
        const shown = this.notesHistoryShown();
        document.body.classList.toggle('notes-history-off', !shown);
        root.querySelectorAll('.notes-history-toggle').forEach(b => b.classList.toggle('active', shown));
        if (!shown) {
            const bar = document.getElementById('notes-highlight-bar');
            if (bar) bar.remove();
        } else {
            // text may already be selected when history mode is switched on
            this.syncNotesCommentBar(this.getActiveNotesTarget().editor);
        }
        this.getAllNotesEditors().forEach(ed => { if (ed._noteRefreshDefault) ed._noteRefreshDefault(); });
    }

    // Every Notes editor that exists right now: the pooled embedded ones and any
    // full-screen panes.
    getAllNotesEditors() {
        const out = [];
        if (this._embeddedEditors) this._embeddedEditors.forEach((e) => { if (e.editor && !e.dead) out.push(e.editor); });
        if (this._notesPaneEditors) this._notesPaneEditors.forEach((ed) => { if (ed && !out.includes(ed)) out.push(ed); });
        if (this.notesEditor && !out.includes(this.notesEditor)) out.push(this.notesEditor);
        return out;
    }

    setNotesHistoryShown(shown, announce) {
        try { localStorage.setItem('notes-history-shown', shown ? '1' : '0'); } catch (err) { /* not remembered */ }
        this.applyNotesHistoryView();
        if (!announce) return;
        if (!shown) { this.showNotification('Comments and dates hidden'); return; }
        const { scope, tabId } = this.getActiveNotesTarget();
        const tab = this.getNotesTab(scope, tabId);
        const last = tab && Array.isArray(tab.log) ? tab.log.filter(x => x.k === 'h').pop() : null;
        this.showNotification(last ? 'Comments shown - last one ' + this.formatNoteStamp(last) + (last.c ? ' - ' + last.c : '') : 'Comments shown - no comments in this note yet');
    }

    toggleNotesHistoryView() {
        this.setNotesHistoryShown(!this.notesHistoryShown(), true);
    }

    // ----- Comments -----
    // The comments the user has defined (kept on this device) - quick choices on the
    // comment bar. A comment put on text carries its own words, so other devices show it
    // whether or not they have the same list.
    getNoteCommentPresets() {
        try {
            const raw = JSON.parse(localStorage.getItem('notes-comment-presets') || '[]');
            return Array.isArray(raw) ? raw.filter(x => x && typeof x.id === 'string' && typeof x.text === 'string' && x.text) : [];
        } catch (err) {
            return [];
        }
    }

    saveNoteCommentPresets(list) {
        try { localStorage.setItem('notes-comment-presets', JSON.stringify(list)); } catch (err) { /* not remembered */ }
        this.renderNotesCommentBar();
    }

    // Asks for a new comment and adds it to the list. Resolves to its text, or null.
    async defineNoteComment() {
        const value = await this.showNameDialog('New comment (e.g. who asked for it)', '', { plain: true, placeholder: 'e.g. Asked by Dave' });
        if (!value) return null;
        const list = this.getNoteCommentPresets();
        if (!list.some(x => x.text === value)) {
            list.push({ id: this.nextNotesId('cm'), text: value });
            this.saveNoteCommentPresets(list);
        }
        return value;
    }

    manageNoteComments() {
        this.showNotesListPopup(({ refresh }) => ({
            title: 'My comments',
            emptyText: 'No comments yet - add one below, then pick it after selecting text.',
            items: this.getNoteCommentPresets().map(p => ({
                label: p.text,
                sub: 'Tap to rename',
                onClick: async () => {
                    const value = await this.showNameDialog('Rename comment', p.text, { plain: true });
                    if (!value) return;
                    this.saveNoteCommentPresets(this.getNoteCommentPresets().map(x => (x.id === p.id ? { id: x.id, text: value } : x)));
                    refresh();
                },
                actions: [{
                    label: '\u2715',
                    title: 'Remove this comment from the list',
                    onClick: () => {
                        this.saveNoteCommentPresets(this.getNoteCommentPresets().filter(x => x.id !== p.id));
                        refresh();
                    }
                }]
            })),
            footer: [{ label: 'Add a comment', onClick: async () => { await this.defineNoteComment(); refresh(); } }]
        }));
    }

    // The toolbar's highlight button always just toggles a yellow highlight on the selected
    // text. (In history mode the comment bar opens by itself when text is selected.)
    toggleNotesHighlight() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const isHighlighted = editor.commands.get('highlight').value === 'yellowMarker';
        const hadSelection = !editor.model.document.selection.isCollapsed;
        editor.execute('highlight', { value: isHighlighted ? null : 'yellowMarker' });
        // The text is deselected once it has been highlighted, so the colour shows.
        if (hadSelection) {
            const end = editor.model.document.selection.getLastPosition();
            editor.model.change(writer => writer.setSelection(end));
        }
        // Highlights always show (History only adds the comments and dates), so
        // this never switches History on - doing so turned all un-commented text
        // yellow, which looked like the button opened History instead.
        editor.editing.view.focus();
    }

    openNotesCommentBar() {
        if (document.getElementById('notes-highlight-bar')) return;
        const bar = document.createElement('div');
        bar.id = 'notes-highlight-bar';
        // Tapping the bar must not drop the text selection it acts on.
        bar.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
        document.body.appendChild(bar);
        this.renderNotesCommentBar();
    }

    // In history mode the comment bar follows the selection: it opens whenever text is
    // selected and goes away when nothing is.
    syncNotesCommentBar(editor) {
        if (!this.notesHistoryShown()) return;
        const { editor: active } = this.getActiveNotesTarget();
        if (!editor || editor !== active || editor.state === 'destroyed') return;
        const selected = !editor.model.document.selection.isCollapsed;
        const bar = document.getElementById('notes-highlight-bar');
        if (selected && !bar) this.openNotesCommentBar();
        else if (!selected && bar) bar.remove();
    }

    renderNotesCommentBar() {
        const bar = document.getElementById('notes-highlight-bar');
        if (!bar) return;
        bar.innerHTML = '';
        const msg = document.createElement('span');
        msg.textContent = 'Tap a comment for the selected text:';
        bar.appendChild(msg);
        const mk = (label, title, onClick, cls) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            if (title) b.title = title;
            if (cls) b.className = cls;
            b.addEventListener('click', onClick);
            bar.appendChild(b);
        };
        this.getNoteCommentPresets().forEach((p) => {
            mk(p.text, 'Mark the selected text with the date, time and this comment', () => this.applyNotesComment(p.text), 'comment-choice');
        });
        mk('+ New comment', 'Define a new comment (and use it on the selected text, if any)', async () => {
            const picked = this.getNotesSelectionRanges(true);
            const text = await this.defineNoteComment();
            if (!text) return;
            if (picked) this.applyNotesComment(text, picked.ranges);
            else this.showNotification('Comment added - select text and tap it to use it');
        }, 'primary');
        mk('My comments', 'Rename or remove your comments', () => this.manageNoteComments());
        mk('History', 'List every comment in this note with its date and time', () => this.openNotesHistory());
        mk('Clear', 'Take the comment off the selected text', () => this.applyNotesComment(null));
        mk('\u00D7', 'Close', () => bar.remove());
    }

    // The selected ranges in the note on screen, or null (with a hint unless quiet).
    getNotesSelectionRanges(quiet) {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return null;
        const sel = editor.model.document.selection;
        if (sel.isCollapsed) {
            if (!quiet) this.showNotification('Select the text you want to comment on first.');
            return null;
        }
        return { editor, ranges: Array.from(sel.getRanges()) };
    }

    // Marks the selected text (or the given ranges) with a comment - it is highlighted and
    // gets a history entry holding the date, time and the comment. null clears it again.
    applyNotesComment(comment, givenRanges) {
        const { editor, scope, tabId } = this.getActiveNotesTarget();
        const tab = this.getNotesTab(scope, tabId);
        if (!editor || !tab) return;
        let ranges = givenRanges;
        if (!ranges) {
            const picked = this.getNotesSelectionRanges(false);
            if (!picked) return;
            ranges = picked.ranges;
        }
        let entry = null;
        if (comment) {
            let text = '';
            ranges.forEach((r) => {
                for (const it of r.getItems()) if (it.is('$textProxy')) text += it.data + ' ';
            });
            const now = Date.now();
            entry = { id: this.nextNotesId('hl'), t: now, e: now, k: 'h', c: comment, m: now };
            const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 80);
            if (snippet) entry.s = snippet;
            if (!Array.isArray(tab.log)) tab.log = [];
            tab.log.push(entry);
            this.trimNoteLog(tab);
        }
        editor.model.change((writer) => {
            // Commented text is not coloured (only unstamped text is yellow, see the
            // plugin); clearing also takes off any colour an older version gave it.
            if (!entry) {
                for (const r of editor.model.schema.getValidRanges(ranges, 'highlight')) writer.removeAttribute('highlight', r);
            }
            for (const r of editor.model.schema.getValidRanges(ranges, 'noteStamp')) {
                if (entry) writer.setAttribute('noteStamp', entry.id, r);
                else writer.removeAttribute('noteStamp', r);
            }
            writer.setSelection(ranges[ranges.length - 1].end);
        });
        this._pendingNotesSave = false;
        this.autosave();
        editor.editing.view.focus();
        // A new comment would be invisible while the highlights are hidden.
        if (entry && !this.notesHistoryShown()) this.setNotesHistoryShown(true, false);
        if (entry) this.showNotification(this.formatNoteStamp(entry) + ' - ' + entry.c);
    }

    // Selects the text a history entry was made on, so it can be found in the note.
    // False if that text is gone.
    jumpToNotesStamp(editor, id) {
        const found = [];
        const root = editor.model.document.getRoot();
        for (const item of editor.model.createRangeIn(root).getItems()) {
            if (item.is('$textProxy') && item.getAttribute('noteStamp') === id) found.push(editor.model.createRangeOn(item));
        }
        if (!found.length) return false;
        editor.model.change(w => w.setSelection(found[0]));
        editor.editing.view.scrollToTheSelection();
        return true;
    }

    // Takes a deleted entry's highlight (and time stamp) off the text it covered.
    removeNoteStampFromText(id) {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const root = editor.model.document.getRoot();
        const ranges = [];
        for (const item of editor.model.createRangeIn(root).getItems()) {
            if (item.is('$textProxy') && item.getAttribute('noteStamp') === id) ranges.push(editor.model.createRangeOn(item));
        }
        if (!ranges.length) return;
        editor.model.change((writer) => {
            ranges.forEach(r => writer.removeAttribute('noteStamp', r));
            writer.setSelection(ranges);
            editor.execute('highlight', { value: null });
            writer.setSelection(ranges[ranges.length - 1].end);
        });
    }

    // Short form for the label shown beside highlighted text: "10 Nov, 1:17 PM".
    formatNoteStampShort(entry) {
        const d = new Date(entry.t);
        const opts = { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' };
        if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
        return d.toLocaleString(undefined, opts);
    }

    formatNoteStamp(entry) {
        const dayOpts = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' };
        const timeOpts = { hour: '2-digit', minute: '2-digit' };
        const start = new Date(entry.t);
        let text = `${start.toLocaleDateString(undefined, dayOpts)}, ${start.toLocaleTimeString(undefined, timeOpts)}`;
        const end = new Date(entry.e || entry.t);
        if (end - start >= 60000) {
            text += ' \u2013 ' + (end.toDateString() === start.toDateString()
                ? end.toLocaleTimeString(undefined, timeOpts)
                : `${end.toLocaleDateString(undefined, dayOpts)}, ${end.toLocaleTimeString(undefined, timeOpts)}`);
        }
        return text;
    }

    // The open note's highlight history: newest first, each with the date and time it was
    // highlighted. Tap one to jump to that text; 💬 adds a comment (who asked for it).
    openNotesHistory() {
        const { scope, tabId } = this.getActiveNotesTarget();
        const tab = this.getNotesTab(scope, tabId);
        if (!tab) return;
        this.dismissNotesKeyboard();
        const save = () => {
            this._pendingNotesSave = false;
            this.autosave();
            this.getAllNotesEditors().forEach(ed => { if (ed._noteRefreshTimes) ed._noteRefreshTimes(); });
        };
        const askComment = async (entry) => {
            const value = await this.showNameDialog('Comment on this time stamp (e.g. who asked for it)', entry.c || '', { plain: true, placeholder: 'e.g. Asked for by ...' });
            if (value === null) return false;
            if (value) entry.c = value; else delete entry.c;
            entry.m = Date.now();
            save();
            return true;
        };
        this.showNotesListPopup(({ close, refresh }) => {
            // Highlights (and anything with a comment) - the plain edit entries an earlier
            // version recorded automatically are left out.
            const log = (Array.isArray(tab.log) ? tab.log : []).filter(x => x.k === 'h' || x.c);
            return {
                title: `Comment history - ${tab.name}`,
                searchable: true,
                searchPlaceholder: 'Search comments and text...',
                emptyText: 'No comments yet - select text and tap a comment on the comment bar; each one is listed here with its date and time.',
                items: log.slice().reverse().map((entry) => {
                    const colour = NOTES_HIGHLIGHT_COLORS.find(c => c.model === entry.col);
                    const bits = [];
                    if (entry.s) bits.push('\u201C' + entry.s + '\u201D');
                    return {
                        label: (colour ? colour.dot + ' ' : '') + this.formatNoteStamp(entry) + (entry.c ? ' - ' + entry.c : ''),
                        sub: bits.join(' \u00B7 '),
                        contentText: (entry.c || '') + ' ' + (entry.s || ''),
                        onClick: async () => {
                            const { editor } = this.getActiveNotesTarget();
                            if (editor && this.jumpToNotesStamp(editor, entry.id)) { close(); return; }
                            if (await askComment(entry)) refresh();
                        },
                        actions: [{
                            label: '\uD83D\uDCAC',
                            title: 'Change the comment',
                            onClick: async () => { if (await askComment(entry)) refresh(); }
                        }, {
                            label: '\u2715',
                            title: 'Delete this entry (and its marking on the text)',
                            onClick: () => {
                                if (entry.c && !window.confirm('Delete this entry and its comment?')) return;
                                this.removeNoteStampFromText(entry.id);
                                tab.log = (tab.log || []).filter(x => x.id !== entry.id);
                                save();
                                refresh();
                            }
                        }]
                    };
                })
            };
        });
    }

    scheduleNotesAutosave() {
        clearTimeout(this._notesTypingSaveTimer);
        this._notesTypingSaveTimer = setTimeout(() => {
            if (this._pendingNotesSave) {
                this._pendingNotesSave = false;
                this.autosave();
            }
        }, 2000);
    }

    // Deletes every ticked (crossed-out) checklist line in the open note - only
    // those lines; unticked items, plain text and any items nested under a
    // removed one are kept. An Undo prompt appears for a few seconds.
    removeCheckedChecklistLines() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const root = editor.model.document.getRoot();
        const checked = Array.from(root.getChildren())
            .filter(b => b.getAttribute('listType') === 'todo' && b.getAttribute('todoListChecked'));
        if (!checked.length) {
            this.showNotification('No checked lines to remove in this note.');
            return;
        }
        editor.model.change((writer) => {
            checked.forEach(b => writer.remove(b));
            if (root.isEmpty) writer.insertElement('paragraph', root, 0);
        });
        const n = checked.length;
        this.showUndoToast(`Removed ${n} checked line${n === 1 ? '' : 's'}`, () => {
            editor.execute('undo');
        });
    }

    undoNotesEdit() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        editor.execute('undo');
        editor.editing.view.focus();
    }

    redoNotesEdit() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        editor.execute('redo');
        editor.editing.view.focus();
    }

    toggleNotesChecklist() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        editor.execute('todoList');
        editor.editing.view.focus();
    }

    // Toggles the current line between a plain paragraph and a bold,
    // slightly-larger "Title" line (heading4 - see the heading.options
    // config in renderNotesPanel, and its size/weight in style.css).
    // The Title button steps a line through: normal text -> Title -> Subheading ->
    // normal text again, one click each.
    toggleNotesTitle() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        // Toggles off only when *every* selected line is already a title - a
        // selection that merely starts in (or includes) an existing title plus
        // other lines makes all of them titles, instead of the first line's
        // state flipping every other line the wrong way.
        const blocks = Array.from(editor.model.document.selection.getSelectedBlocks());
        const isTitle = blocks.length > 0 && blocks.every(b => b.is('element', 'heading4'));
        const isSubheading = blocks.length > 0 && blocks.every(b => b.is('element', 'heading5'));
        if (isTitle || isSubheading) {
            // Second click: a Title becomes a Subheading; third click: a Subheading
            // goes back to normal text.
            if (isTitle) editor.execute('heading', { value: 'heading5' });
            else editor.execute('paragraph');
            editor.editing.view.focus();
            return;
        }
        // A title is always a top-level block (folding, the Titles list and
        // fold-all all only look at the editor's direct children) - turning a
        // bullet/checklist line into one left a heading nested inside the list
        // item, which none of that could see or fold. Take such lines out of
        // their list first so they become real top-level titles.
        const listBlocks = blocks.filter(b => b.hasAttribute('listItemId'));
        if (listBlocks.length) {
            editor.model.change(writer => {
                listBlocks.forEach(b => {
                    ['listItemId', 'listType', 'listIndent', 'todoListChecked', 'noteExtraIndent']
                        .forEach(attr => { if (b.hasAttribute(attr)) writer.removeAttribute(attr, b); });
                });
            });
        }
        editor.execute('heading', { value: 'heading4' });
        editor.editing.view.focus();
    }

    // The Subtitle button: the selected (or current) lines become subheadings
    // (heading5), or - when they all already are - normal text again. Like a
    // Title, a subheading is a top-level block, so list lines leave their list.
    // The toolbar buttons for what the cursor is in (a checklist line, a Title,
    // a Subheading, highlighted text) are lit up.
    updateNotesToolbarState(editor) {
        const active = this.getActiveNotesTarget().editor;
        if (!editor || editor !== active || editor.state === 'destroyed') return;
        const blocks = Array.from(editor.model.document.selection.getSelectedBlocks());
        const all = test => blocks.length > 0 && blocks.every(test);
        const hl = editor.commands.get('highlight');
        const states = {
            'nt-checklist': all(b => b.getAttribute('listType') === 'todo'),
            'nt-title': all(b => b.is('element', 'heading4')),
            'nt-subtitle': all(b => b.is('element', 'heading5')),
            'nt-highlight': !!(hl && hl.value)
        };
        Object.entries(states).forEach(([cls, on]) => {
            document.querySelectorAll('.notes-toolbar-btn.' + cls).forEach(b => b.classList.toggle('active', on));
        });
    }

    // (Search in the notes: notetools.js.)

    toggleNotesSubtitle() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const blocks = Array.from(editor.model.document.selection.getSelectedBlocks());
        if (blocks.length && blocks.every(b => b.is('element', 'heading5'))) {
            editor.execute('paragraph');
            editor.editing.view.focus();
            return;
        }
        const listBlocks = blocks.filter(b => b.hasAttribute('listItemId'));
        if (listBlocks.length) {
            editor.model.change(writer => {
                listBlocks.forEach(b => {
                    ['listItemId', 'listType', 'listIndent', 'todoListChecked', 'noteExtraIndent']
                        .forEach(attr => { if (b.hasAttribute(attr)) writer.removeAttribute(attr, b); });
                });
            });
        }
        editor.execute('heading', { value: 'heading5' });
        editor.editing.view.focus();
    }

    // Indent/Outdent buttons - CKEditor's List plugin provides these
    // directly (also bound to Tab/Shift+Tab by default while inside a
    // list), including preserving a checklist item's checked state.
    indentNotesLine() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const inAnyList = editor.commands.get('bulletedList').value
            || editor.commands.get('numberedList').value
            || editor.commands.get('todoList').value;
        if (!inAnyList) {
            // A plain paragraph (not yet in any list) starts a new bullet
            // list on Indent, the same way Tab used to promote a plain line
            // to a bullet in the old Tiptap-based editor.
            editor.execute('bulletedList');
        } else if (editor.commands.get('indentList').isEnabled) {
            editor.execute('indentList');
        } else {
            // Already as deep as the list model allows under the item above (or
            // the very first item) - keep going with a visual-only extra indent
            // (see the NoteMediaMarker plugin's afterInit).
            this.shiftNotesExtraIndent(editor, 1);
        }
        editor.editing.view.focus();
    }

    // Backspace on an empty bullet / number / checklist item moves it out one level
    // (the same as Shift+Tab) instead of deleting it; on a top-level one it leaves the
    // list and becomes a normal line.
    installNotesBackspaceDedent(editor) {
        const onEmptyItem = () => {
            const sel = editor.model.document.selection;
            if (!sel.isCollapsed) return false;
            const block = sel.getFirstPosition().parent;
            return !!(block && block.is('element') && block.hasAttribute('listItemId') && block.isEmpty);
        };
        const dedent = (evt, data) => {
            data.preventDefault();
            evt.stop();
            if (!this.shiftNotesExtraIndent(editor, -1)) editor.execute('outdentList');
        };
        const doc = editor.editing.view.document;
        // A keyboard's Backspace key...
        doc.on('keydown', (evt, data) => {
            const d = data.domEvent;
            if (d.key !== 'Backspace' || d.ctrlKey || d.metaKey || d.altKey || d.shiftKey || !onEmptyItem()) return;
            dedent(evt, data);
        }, { priority: 'highest' });
        // ...and a phone keyboard's, which reports only the edit it is about to make.
        doc.on('beforeinput', (evt, data) => {
            if (!data.domEvent || data.domEvent.inputType !== 'deleteContentBackward' || !onEmptyItem()) return;
            dedent(evt, data);
        }, { priority: 'highest' });
    }

    outdentNotesLine() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        // Undo any visual extra indent first, before touching real nesting.
        if (!this.shiftNotesExtraIndent(editor, -1)) {
            editor.execute('outdentList');
        }
        editor.editing.view.focus();
    }

    // Adds delta to the extra indent of every selected list item (never below 0).
    // Returns whether anything actually changed.
    shiftNotesExtraIndent(editor, delta) {
        const blocks = Array.from(editor.model.document.selection.getSelectedBlocks())
            .filter(b => b.hasAttribute('listItemId'));
        const targets = delta < 0
            ? blocks.filter(b => (b.getAttribute('noteExtraIndent') || 0) > 0)
            : blocks;
        if (!targets.length) return false;
        editor.model.change(writer => {
            targets.forEach(b => {
                const next = Math.max(0, (b.getAttribute('noteExtraIndent') || 0) + delta);
                if (next) writer.setAttribute('noteExtraIndent', next, b);
                else writer.removeAttribute('noteExtraIndent', b);
            });
        });
        return true;
    }


    // Converts a legacy plain-text Notes value (the old bullet/checklist/title
    // format the original plain-textarea version used - 8-space indents,
    // \u2022/\u25E6/\u25AA bullets, \u2610/\u2611 checkboxes, Mathematical-Bold "title"
    // characters, combining-strikethrough for a checked item's done text) into
    // plain <ul>/<li>/<h4> HTML - CKEditor's data processor recognizes a
    // <label><input type="checkbox"></label> pattern as a checklist item
    // regardless of the exact class/data-attribute naming, so this output
    // (originally written for the Tiptap-based editor this replaced) still
    // loads correctly. Only runs once, the first time an old save (from
    // before the original plain-textarea rewrite) is loaded - see
    // loadFlowchartFromList. Any line that doesn't parse cleanly just becomes
    // a plain paragraph rather than throwing, so a save can never fail to
    // load because of this.
    migrateLegacyNotesToHtml(text) {
        if (!text) return '<p></p>';
        const INDENT = '        '; // 8 spaces - must match the old setupIndentableTextarea
        const BULLETS = ['\u2022', '\u25E6', '\u25AA'];
        const CHECK_GLYPHS = ['\u2610', '\u2611'];

        const escapeHtml = (s) => s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        const unstrike = (s) => s.replace(/\u0336/g, '');
        const isBoldChar = (ch) => {
            const c = ch.codePointAt(0);
            return (c >= 0x1D5D4 && c <= 0x1D607) || (c >= 0x1D7EC && c <= 0x1D7F5);
        };
        const unboldify = (s) => Array.from(s).map(ch => {
            const c = ch.codePointAt(0);
            if (c >= 0x1D5D4 && c <= 0x1D5ED) return String.fromCharCode(65 + (c - 0x1D5D4));
            if (c >= 0x1D5EE && c <= 0x1D607) return String.fromCharCode(97 + (c - 0x1D5EE));
            if (c >= 0x1D7EC && c <= 0x1D7F5) return String.fromCharCode(48 + (c - 0x1D7EC));
            return ch;
        }).join('');

        const body = text.startsWith('\n') ? text.slice(1) : text;
        const rawLines = body.split('\n');

        const parseLegacyLine = (line) => {
            let level = 0;
            let rest = line;
            while (rest.startsWith(INDENT)) {
                rest = rest.slice(INDENT.length);
                level++;
            }
            let kind = 'plain';
            let checked = false;
            let content = line;

            for (const c of CHECK_GLYPHS) {
                if (rest.startsWith(c)) {
                    let consumed = c.length;
                    while (rest[consumed] === ' ') consumed++;
                    if (consumed > c.length) {
                        kind = 'check';
                        checked = c === '\u2611';
                        content = unstrike(rest.slice(consumed));
                    }
                    break;
                }
            }
            if (kind === 'plain') {
                for (const b of BULLETS) {
                    if (rest.startsWith(b)) {
                        let consumed = b.length;
                        while (rest[consumed] === ' ') consumed++;
                        if (consumed > b.length) {
                            kind = 'bullet';
                            content = rest.slice(consumed);
                        }
                        break;
                    }
                }
            }
            if (kind === 'plain') {
                level = 0; // matches the old parseLine: bulletless lines are always level 0
                content = line;
            }
            const bold = Array.from(content).some(isBoldChar);
            if (bold) content = unboldify(content);
            return { level, kind, checked, content, bold };
        };

        const items = rawLines.map(parseLegacyLine);

        // Build a tree from the flat (level, kind, content, ...) list, then render
        // it - a stack-based outline-to-tree walk, same idea as parseTreeDiagram
        // uses for the AI-import outline format.
        const root = { level: -1, children: [] };
        const stack = [root];
        for (const item of items) {
            const node = { ...item, children: [] };
            while (stack.length > 1 && stack[stack.length - 1].level >= node.level) stack.pop();
            stack[stack.length - 1].children.push(node);
            stack.push(node);
        }

        const renderLeaf = (node) => {
            const escaped = escapeHtml(node.content);
            return node.bold ? `<strong>${escaped}</strong>` : escaped;
        };

        const renderChildren = (children) => {
            let html = '';
            let i = 0;
            while (i < children.length) {
                const node = children[i];
                if (node.kind === 'plain') {
                    html += node.bold ? `<h4>${escapeHtml(node.content)}</h4>` : `<p>${escapeHtml(node.content)}</p>`;
                    i++;
                    continue;
                }
                const kind = node.kind;
                let group = '';
                while (i < children.length && children[i].kind === kind) {
                    const n = children[i];
                    if (kind === 'check') {
                        group += `<li data-type="taskItem" data-checked="${n.checked ? 'true' : 'false'}">`
                            + `<label><input type="checkbox"${n.checked ? ' checked="checked"' : ''}><span></span></label>`
                            + `<div><p>${renderLeaf(n)}</p>${renderChildren(n.children)}</div></li>`;
                    } else {
                        group += `<li><p>${renderLeaf(n)}</p>${renderChildren(n.children)}</li>`;
                    }
                    i++;
                }
                html += kind === 'check' ? `<ul data-type="taskList">${group}</ul>` : `<ul>${group}</ul>`;
            }
            return html;
        };

        const html = renderChildren(root.children);
        return html || '<p></p>';
    }

    // Downscales and re-encodes an image data URL before it's ever stored - a
    // pasted phone photo or screenshot can run several MB at full resolution,
    // and every embedded image here ends up in localStorage and in the Cloud
    // Sync payload too (see stripImagesFromDataString/cloudPush),
    // so keeping these small matters for both. Used at every point raw image data
    // is captured: handleNotesPaste, captureNodePhotoFromClipboard, and
    // closeDrawingOverlay.
    //
    // Flattens onto white first since the JPEG output has no alpha channel (a
    // transparent PNG would otherwise turn black), then only actually uses the
    // re-encoded result if it's smaller - a small or already-compressed source
    // image can come out larger after a fresh JPEG encode, especially simple
    // line art (a drawing) on mostly-flat color, which PNG already handles well.
    compressImageDataUrl(dataUrl, { maxDim = 1600, quality = 0.82 } = {}) {
        // A big phone photo can fail to draw without any error (the result was a
        // blank white picture): the photo is fully decoded before drawing, and a
        // result that came out blank is thrown away (the original is kept).
        const blank = (ctx, w, h) => {
            try {
                const d = ctx.getImageData(0, 0, w, h).data;
                const step = Math.max(4, Math.floor(d.length / 4 / 400) * 4);
                for (let i = 0; i < d.length; i += step) if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) return false;
                return true;
            } catch (e) { return false; }
        };
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = async () => {
                try { if (img.decode) await img.decode(); } catch (e) { /* drawn as it is */ }
                const sw = img.naturalWidth || img.width;
                const sh = img.naturalHeight || img.height;
                if (!sw || !sh) { resolve(dataUrl); return; }
                const scale = Math.min(1, maxDim / Math.max(sw, sh));
                const w = Math.max(1, Math.round(sw * scale));
                const h = Math.max(1, Math.round(sh * scale));
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, w, h);
                let src = img;
                // Downscaling in the decoder first is lighter on a phone.
                if (scale < 1 && typeof createImageBitmap === 'function') {
                    try { src = await createImageBitmap(img, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' }); } catch (e) { src = img; }
                }
                ctx.drawImage(src, 0, 0, w, h);
                if (blank(ctx, w, h)) {
                    // Once more straight from the picture, then give up (keep the original).
                    ctx.fillRect(0, 0, w, h);
                    try { ctx.drawImage(img, 0, 0, w, h); } catch (e) { /* kept below */ }
                    if (blank(ctx, w, h)) { resolve(dataUrl); return; }
                }
                let compressed;
                try {
                    compressed = canvas.toDataURL('image/jpeg', quality);
                } catch (err) {
                    resolve(dataUrl);
                    return;
                }
                resolve(compressed.length < dataUrl.length ? compressed : dataUrl);
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        });
    }

    // Handles pasting either actual image *data* (e.g. a screenshot, or copied from
    // an image editor) or a plain text URL that looks like it points at an image.
    // Raw image data has no natural embeddable form here, so it still gets a
    // [[image:ID]] marker; a pasted URL is left as plain, ordinary URL text -
    // readable and copyable. Called from the editor's clipboardInput event (see
    // renderNotesPanel) with CKEditor's DataTransfer for the paste - returning
    // true tells that handler to stop() the event (don't also run CKEditor's
    // own default paste behavior); returning false/undefined lets a plain
    // text/URL paste go through normally.
    handleNotesPaste(dataTransfer, scope = 'chart') {
        // `dataTransfer` here is CKEditor's own DataTransfer wrapper (see
        // renderNotesPanel's clipboardInput listener), not the native browser one -
        // it exposes `.files` (an array of File objects), not `.items` (a native
        // DataTransferItemList with no CKEditor equivalent) - reading `.items` on
        // it was always undefined, which is why pasting an image silently did
        // nothing at all.
        const files = dataTransfer && dataTransfer.files;
        if (files && files.length) {
            const blob = Array.from(files).find(f => f.type && f.type.startsWith('image/'));
            if (blob) {
                const reader = new FileReader();
                reader.onload = async () => {
                    const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
                    const dataUrl = await this.compressImageDataUrl(reader.result);
                    this.getNotesMediaMap('image', scope)[id] = { dataUrl };
                    if (scope === 'global') this.saveGlobalNotesMedia();
                    this.insertNotesMediaMarker('image', id);
                };
                reader.readAsDataURL(blob);
                return true;
            }
        }
        // Otherwise, a pasted image URL (or any other text) just pastes normally.
        return false;
    }

    // The actual pixels for a [[type:id]] marker - shared by the media strip and
    // by the inline widget plugin below.
    getNotesMediaSrc(type, id) {
        const m = this.findNotesMedia(type === 'drawing' ? 'drawing' : 'image', id);
        return m ? (m.dataUrl || m.url || '') : '';
    }

    // A custom CKEditor plugin, built once per page load and reused by every
    // editor instance (embedded and every full-screen pane - see renderNotesPanel
    // and createNotesPaneEditor), that makes a [[image:id]]/[[drawing:id]] marker
    // show as an actual inline thumbnail while editing instead of literal bracket
    // text - without changing what's actually stored. The three conversion
    // directions do different jobs:
    //  - upcast: loading saved HTML - recognizes a <p> whose entire text is one
    //    marker and turns it into a real model element instead of a plain
    //    paragraph of text (a non-matching <p> returns null, falling through to
    //    the default paragraph converter).
    //  - dataDowncast: model -> the HTML string that gets saved/synced - turns
    //    that model element right back into the exact same "<p>[[type:id]]</p>"
    //    text, so the saved format (and Cloud Sync's payload size) is
    //    completely unchanged.
    //  - editingDowncast: model -> what's actually shown on screen - a small
    //    non-editable widget with an <img> thumbnail, clickable to open the
    //    lightbox (or the drawing editor), which is the part that's actually new.
    // Notes wrap at ~52 real characters per line. CSS `ch` units measure the
    // width of a "0", which is wider than the average character of normal
    // text, so they let in noticeably more than 52 - instead the actual
    // average character width of the note font (regular and bold, for
    // titles) is measured on a sample of ordinary English and handed to the
    // stylesheet (--note-char-em / --note-title-char-em, in em).
    calibrateNotesLineWidth() {
        const sample = 'The quick brown fox jumps over the lazy dog while a few more words keep the sentence flowing along nicely, as notes tend to do.';
        const family = getComputedStyle(document.body).fontFamily;
        const ctx = document.createElement('canvas').getContext('2d');
        const perCharEm = (weight) => {
            ctx.font = `${weight} 100px ${family}`;
            return ctx.measureText(sample).width / 100 / sample.length;
        };
        const root = document.documentElement.style;
        root.setProperty('--note-char-em', perCharEm('normal').toFixed(4));
        root.setProperty('--note-title-char-em', perCharEm('bold').toFixed(4));
    }

    getNoteMediaMarkerPlugin() {
        if (this._NoteMediaMarkerPlugin) return this._NoteMediaMarkerPlugin;
        const { Plugin, Widget, toWidget } = window.CKEDITOR;

        class NoteMediaMarkerPlugin extends Plugin {
            static get pluginName() { return 'NoteMediaMarker'; }
            static get requires() { return [Widget]; }

            init() {
                const editor = this.editor;
                // CKEditor's Config deep-clones every value passed through it on
                // every single get() (see Config._getFromSource) to keep its
                // internal state immutable from outside mutation - fine for plain
                // config values, but it means even a *fresh* get() call here would
                // hand back a disposable snapshot of the *entire app instance*,
                // notesImages included: reading from it is harmless, but calling an
                // action method (editNotesDrawing) on it would run with `this`
                // bound to that throwaway clone, silently losing any state it
                // mutates. editor.notesApp (set once the editor's .create() promise
                // resolves - see renderNotesPanel/createNotesPaneEditor) is the
                // real, live app and always wins once it exists; the config value
                // only covers the brief pre-interactive window before that.
                const getApp = () => editor.notesApp || editor.config.get('noteMediaMarkerApp');

                // An *inline* object: it sits inside a paragraph, bullet, checklist
                // line or title like a big character, so the caret can be put in
                // front of or behind it, text can share its line, Enter moves it
                // down, Backspace joins it back up, and it can be cut and pasted
                // into any bullet. (It used to be a block of its own, which the
                // caret could never get beside.)
                editor.model.schema.register('noteMediaMarker', {
                    inheritAllFrom: '$inlineObject',
                    allowAttributes: ['mediaType', 'mediaId'],
                });

                // Saved notes keep the plain-text [[image:id]] / [[drawing:id]]
                // markers, wherever they sit in a line. They're swapped for a tiny
                // placeholder element on the way into the editor and back to the
                // exact same text on the way out, so the saved format (and what
                // already-saved notes and Cloud Sync hold) doesn't change.
                const MARKER_RE = /\[\[(image|drawing):([a-zA-Z0-9_-]+)\]\]/g;
                const WRAPPED_RE = /<span data-note-media="(?:image|drawing)" data-id="[^"]*">(\[\[(?:image|drawing):[a-zA-Z0-9_-]+\]\])<\/span>/g;
                const processor = editor.data.processor;
                const origToView = processor.toView.bind(processor);
                const origToData = processor.toData.bind(processor);
                processor.toView = (data) => origToView(
                    String(data).replace(WRAPPED_RE, '$1').replace(MARKER_RE, '<span data-note-media="$1" data-id="$2"></span>'));
                processor.toData = (viewFragment) => origToData(viewFragment).replace(WRAPPED_RE, '$1');

                editor.conversion.for('upcast').elementToElement({
                    view: { name: 'span', attributes: { 'data-note-media': /^(image|drawing)$/ } },
                    model: (viewElement, { writer }) => writer.createElement('noteMediaMarker', {
                        mediaType: viewElement.getAttribute('data-note-media'),
                        mediaId: viewElement.getAttribute('data-id'),
                    }),
                });

                editor.conversion.for('dataDowncast').elementToElement({
                    model: 'noteMediaMarker',
                    view: (modelElement, { writer }) => {
                        const type = modelElement.getAttribute('mediaType');
                        const id = modelElement.getAttribute('mediaId');
                        const span = writer.createContainerElement('span', { 'data-note-media': type, 'data-id': id });
                        writer.insert(writer.createPositionAt(span, 0), writer.createText(`[[${type}:${id}]]`));
                        return span;
                    },
                });

                editor.conversion.for('editingDowncast').elementToElement({
                    model: 'noteMediaMarker',
                    view: (modelElement, { writer }) => {
                        const type = modelElement.getAttribute('mediaType');
                        const id = modelElement.getAttribute('mediaId');
                        const src = getApp().getNotesMediaSrc(type, id);
                        const container = writer.createContainerElement('span', {
                            class: 'note-media-widget',
                            title: type === 'drawing' ? 'Click to edit drawing' : 'Click to view image',
                        });
                        // createRawElement's own `attributes` param is only read for
                        // view-level diffing, not actually applied to the real DOM node -
                        // a raw element is "raw" precisely because nothing but this
                        // render callback ever touches its DOM, so src has to be set
                        // here explicitly or the <img> stays attribute-less.
                        const img = writer.createRawElement('img', {
                            class: 'note-media-widget-img',
                        }, (domElement) => {
                            domElement.setAttribute('src', src || '');
                            // Pressing on the picture must not focus the note (CKEditor's
                            // own handler does that on mousedown, which is what pops the
                            // on-screen keyboard open on a phone before the preview opens);
                            // a plain click still goes through to the handler below.
                            domElement.addEventListener('mousedown', (e) => {
                                e.preventDefault();
                                e.stopPropagation();
                            });
                            // Dragged to another place in the note (notetools.js).
                            const dragApp = getApp();
                            if (dragApp && typeof dragApp.wireNoteMediaDrag === 'function') dragApp.wireNoteMediaDrag(editor, domElement);
                            domElement.addEventListener('pointerdown', (e) => e.stopPropagation());
                            domElement.addEventListener('click', (e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                // Re-fetches the app (see getApp above) instead of reusing
                                // `src` from this closure - that capture can still be
                                // empty for a just-pasted image (the same clone-snapshot
                                // issue getApp works around), and unlike the <img> tag
                                // (patched after insertion - see insertNotesMediaMarker)
                                // this handler has no other chance to pick up the real src.
                                const app = getApp();
                                if (type === 'drawing') app.editNotesDrawing(id);
                                else app.openNotesImageLightbox(app.getNotesMediaSrc(type, id) || src);
                            });
                        });
                        writer.insert(writer.createPositionAt(container, 0), img);
                        return toWidget(container, writer, { label: type === 'drawing' ? 'drawing' : 'image' });
                    },
                });
            }

            // CKEditor's list model never lets an item sit more than one level
            // deeper than the item above it. "Extra indent" is a purely visual
            // margin-left stored on the list item (saved as an inline style, so it
            // round-trips through the saved HTML) used once that structural limit
            // is hit - see indentNotesLine/outdentNotesLine.
            afterInit() {
                const editor = this.editor;
                const listEditing = editor.plugins.get('ListEditing');
                const STEP_PX = 40;
                editor.model.schema.extend('$listItem', { allowAttributes: 'noteExtraIndent' });
                listEditing.registerDowncastStrategy({
                    scope: 'item',
                    attributeName: 'noteExtraIndent',
                    setAttributeOnDowncast(writer, value, viewElement) {
                        if (value) writer.setStyle('margin-left', (value * STEP_PX) + 'px', viewElement);
                        else writer.removeStyle('margin-left', viewElement);
                    },
                });
                editor.conversion.for('upcast').attributeToAttribute({
                    view: { name: 'li', styles: { 'margin-left': /.+/ } },
                    model: {
                        key: 'noteExtraIndent',
                        value: (viewElement) => Math.round(parseFloat(viewElement.getStyle('margin-left')) / STEP_PX) || null,
                    },
                });
            }
        }

        this._NoteMediaMarkerPlugin = NoteMediaMarkerPlugin;
        return this._NoteMediaMarkerPlugin;
    }

    // A second custom CKEditor plugin: lets a Title (heading4) line be folded,
    // hiding every block between it and the next Title. The folded flag is a
    // model attribute on the Title, saved as data-folded="true" on its <h4> so
    // it survives reloads/sync; the hiding itself is a class added to the
    // following blocks' editing-view elements (re-applied after every change,
    // since reconverting an element drops it) and never touches the saved data.
    getNoteTitleFoldPlugin() {
        if (this._NoteTitleFoldPlugin) return this._NoteTitleFoldPlugin;
        const { Plugin } = window.CKEDITOR;

        class NoteTitleFoldPlugin extends Plugin {
            static get pluginName() { return 'NoteTitleFold'; }

            afterInit() {
                const editor = this.editor;
                editor.model.schema.extend('heading4', { allowAttributes: ['folded'] });
                // Every Title and Subheading always has a plain line right under it to
                // type on - added whenever one is missing (a list, a table, another
                // heading or nothing at all comes next). Not in a Kanban card's own
                // notes, whose headings are followed straight by their checklist items.
                const underHeadingSkipped = () => {
                    const app = editor.notesApp;
                    const nt = editor.config.get('noteTab');
                    if (!app || !nt) return true;
                    const tab = typeof app.getNotesTab === 'function' ? app.getNotesTab(nt.scope, nt.tabId) : null;
                    if (!tab) return true;
                    if (typeof app.isHiddenNotesTab === 'function' && app.isHiddenNotesTab(tab)) return true;
                    return !!(app.kanban && nt.scope === 'chart' && (nt.tabId === app.kanban.cardTabId || nt.tabId === app.kanban.notesTabId));
                };
                editor.model.document.registerPostFixer((writer) => {
                    if (underHeadingSkipped()) return false;
                    let changed = false;
                    for (const child of Array.from(editor.model.document.getRoot().getChildren())) {
                        if (!child.is('element', 'heading4') && !child.is('element', 'heading5')) continue;
                        const next = child.nextSibling;
                        if (next && next.is('element', 'paragraph') && !next.hasAttribute('listItemId')) continue;
                        writer.insertElement('paragraph', child, 'after');
                        changed = true;
                    }
                    return changed;
                });
                // A finished Gantt task / ticked checklist item (gantt.js) is
                // crossed out: a "done" mark on its heading, kept as data-done.
                ['heading4', 'heading5', 'heading6'].forEach((name) => {
                    editor.model.schema.extend(name, { allowAttributes: ['ganttDone'] });
                    editor.conversion.for('upcast').attributeToAttribute({
                        view: { name: 'h' + name.slice(-1), key: 'data-done' },
                        model: { key: 'ganttDone', value: () => true },
                    });
                    editor.conversion.for('downcast').attributeToAttribute({
                        model: { name, key: 'ganttDone' },
                        view: () => ({ key: 'data-done', value: 'true' }),
                    });
                });
                editor.conversion.for('upcast').attributeToAttribute({
                    view: { name: 'h4', key: 'data-folded' },
                    model: { key: 'folded', value: () => true },
                });
                editor.conversion.for('downcast').attributeToAttribute({
                    model: { name: 'heading4', key: 'folded' },
                    view: () => ({ key: 'data-folded', value: 'true' }),
                });

                let anyHidden = false;
                const applyFolds = () => {
                    const root = editor.model.document.getRoot();
                    if (!root) return;
                    const tasks = [];
                    let hiding = false;
                    let anyFolded = false;
                    for (const child of root.getChildren()) {
                        if (child.is('element', 'heading4')) {
                            hiding = !!child.getAttribute('folded');
                            if (hiding) anyFolded = true;
                            tasks.push([child, false]);
                        } else if (child.is('element', 'heading5') && child.childCount && child.getChild(0).is('$text') && child.getChild(0).data.startsWith('\u2063')) {
                            // A row's name in a card's notes (kanban.js): never folded away.
                            tasks.push([child, false]);
                        } else {
                            tasks.push([child, hiding]);
                        }
                    }
                    if (!anyFolded && !anyHidden) return;
                    anyHidden = anyFolded;
                    editor.editing.view.change((writer) => {
                        for (const [child, hide] of tasks) {
                            let viewEl = editor.editing.mapper.toViewElement(child);
                            if (!viewEl) continue;
                            while (viewEl.parent && !viewEl.parent.is('editableElement')) viewEl = viewEl.parent;
                            if (!viewEl.parent) continue;
                            if (hide) writer.addClass('note-folded-hidden', viewEl);
                            else writer.removeClass('note-folded-hidden', viewEl);
                        }
                    });
                };
                // Folds re-applied a moment after a change (it goes through every line).
                let foldTimer = null;
                editor.model.document.on('change:data', () => { clearTimeout(foldTimer); foldTimer = setTimeout(applyFolds, 80); }, { priority: 'low' });

                // The Title the cursor is in (on it, or in the text under it) gets
                // an orange arrow - a class on its on-screen element only, set
                // again after every change since redrawing an element drops it.
                let activeTitleView = null;
                const markActiveTitle = () => {
                    if (editor.state === 'destroyed') return;
                    const pos = editor.model.document.selection.getFirstPosition();
                    let block = pos && pos.parent;
                    while (block && block.parent && !block.parent.is('rootElement')) block = block.parent;
                    let title = null;
                    for (let b = block; b; b = b.previousSibling) {
                        if (b.is('element', 'heading4')) { title = b; break; }
                    }
                    const viewEl = title ? editor.editing.mapper.toViewElement(title) : null;
                    if (viewEl === activeTitleView && (!viewEl || viewEl.hasClass('note-title-active'))) return;
                    editor.editing.view.change((writer) => {
                        if (activeTitleView && activeTitleView.root && activeTitleView.root.is('rootElement')) writer.removeClass('note-title-active', activeTitleView);
                        if (viewEl) writer.addClass('note-title-active', viewEl);
                    });
                    activeTitleView = viewEl;
                };
                editor.model.document.selection.on('change:range', markActiveTitle);
                const app0 = editor.notesApp || window.__flowchartApp;
                const lightUp = () => { const a = editor.notesApp || app0 || window.__flowchartApp; if (a && typeof a.updateNotesToolbarState === 'function') a.updateNotesToolbarState(editor); };
                editor.model.document.selection.on('change:range', lightUp);
                editor.model.document.on('change:data', lightUp, { priority: 'lowest' });
                editor.ui.focusTracker.on('change:isFocused', lightUp);
                editor.model.document.on('change:data', markActiveTitle, { priority: 'lowest' });

                // Other parts of the app can mark up a note's blocks on screen
                // (e.g. kanban.js boxes each card in the Kanban notes).
                const decorate = () => {
                    const app = editor.notesApp || window.__flowchartApp;
                    if (app && typeof app.decorateNotesEditor === 'function' && editor.state !== 'destroyed') {
                        try { app.decorateNotesEditor(editor); } catch (e) { /* drawn next change */ }
                    }
                };
                // A line added, removed or of another kind (Enter, Backspace): straight
                // away, so it is never shown outside its box. Plain typing: in a moment.
                let decorateTimer = null;
                editor.model.document.on('change:data', () => {
                    clearTimeout(decorateTimer);
                    const lines = editor.model.document.differ.getChanges().some(c => c.type === 'attribute'
                        ? !(c.range.start.nodeAfter && c.range.start.nodeAfter.is('$text')) : c.name !== '$text');
                    if (lines) decorate();
                    decorateTimer = setTimeout(decorate, 150);
                }, { priority: 'lowest' });
                editor.once('ready', () => decorate());
                editor._noteDecorate = decorate;

                // Enter at the end of a folded title: open it, so the new line
                // that Enter adds underneath is visible (and not swallowed by
                // the fold).
                editor.editing.view.document.on('enter', () => {
                    const sel = editor.model.document.selection;
                    if (!sel.isCollapsed) return;
                    const pos = sel.getFirstPosition();
                    const block = pos && pos.parent;
                    if (block && block.is('element', 'heading4') && block.getAttribute('folded') && pos.isAtEnd) {
                        editor.model.enqueueChange({ isUndoable: false }, (writer) => {
                            writer.removeAttribute('folded', block);
                        });
                    }
                }, { priority: 'highest' });
                editor.once('ready', () => {
                    applyFolds();
                    // Tapping the arrow drawn before a Title (see the h4::before
                    // rule in style.css) folds/unfolds it.
                    const dom = editor.editing.view.getDomRoot();
                    if (!dom) return;
                    // The fold/unfold zone is much bigger than the little arrow itself,
                    // and bigger still on a phone, where a fingertip can't hit a
                    // 15px glyph: it reaches well to the right of the arrow (over the
                    // first letters of the title), a good way out to the left (into
                    // the margin), and a little above and below the title's line.
                    const arrowTitle = (e) => {
                        if (!e.target || !dom.contains(e.target)) return null;
                        if (e.target.closest && e.target.closest('.note-media-widget')) return null;
                        const phone = window.matchMedia('(max-width: 600px)').matches;
                        let best = null;
                        dom.querySelectorAll('h4').forEach((h) => {
                            const rect = h.getBoundingClientRect();
                            const zoom = h.offsetWidth ? rect.width / h.offsetWidth : 1;
                            const fontSize = parseFloat(getComputedStyle(h).fontSize) || 30;
                            const reachRight = fontSize * (phone ? 2.2 : 1.3) * zoom;
                            const reachLeft = (phone ? 36 : 14) * zoom;
                            // More room above than below: the line under a title is the
                            // note's own text, which a tap there should still reach.
                            const padUp = (phone ? 10 : 2) * zoom;
                            const padDown = (phone ? 3 : 1) * zoom;
                            if (e.clientX < rect.left - reachLeft || e.clientX > rect.left + reachRight) return;
                            const exact = e.clientY >= rect.top && e.clientY <= rect.bottom;
                            const near = e.clientY >= rect.top - padUp && e.clientY <= rect.bottom + padDown;
                            if (exact) best = h;
                            else if (near && !best) best = h;
                        });
                        return best;
                    };
                    // Pressing the arrow must not focus the text (that is what pops
                    // the on-screen keyboard open) - cancelled before CKEditor sees
                    // the press, same as the checklist-box handling in
                    // wireNotesEditorFeedback. Only matters while the text isn't
                    // already focused; the click below still folds/unfolds.
                    dom.addEventListener('mousedown', (e) => {
                        if (editor.ui.focusTracker.isFocused) return;
                        if (arrowTitle(e)) {
                            e.preventDefault();
                            e.stopPropagation();
                        }
                    }, true);
                    dom.addEventListener('click', (e) => {
                        const h = arrowTitle(e);
                        if (!h) return;
                        const viewEl = editor.editing.view.domConverter.mapDomToView(h);
                        const modelEl = viewEl && editor.editing.mapper.toModelElement(viewEl);
                        if (modelEl && modelEl.is('element', 'heading4')) {
                            e.preventDefault();
                            const app = editor.notesApp;
                            if (app) app.toggleTitleFold(editor, modelEl);
                        }
                    });
                });
            }
        }

        this._NoteTitleFoldPlugin = NoteTitleFoldPlugin;
        return this._NoteTitleFoldPlugin;
    }

    toggleTitleFold(editor, titleEl, force) {
        if (!editor || !titleEl) return;
        const next = force === undefined ? !titleEl.getAttribute('folded') : force;
        editor.model.enqueueChange({ isUndoable: false }, (writer) => {
            if (next) writer.setAttribute('folded', true, titleEl);
            else writer.removeAttribute('folded', titleEl);
        });
        this.updateNotesTitleControls();
        this._pendingNotesSave = true;
    }

    getTitleOfSelection(editor) {
        if (!editor) return null;
        const pos = editor.model.document.selection.getFirstPosition();
        const parent = pos && pos.parent;
        return (parent && parent.is('element', 'heading4')) ? parent : null;
    }

    foldAllTitles(fold) {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        const titles = Array.from(editor.model.document.getRoot().getChildren()).filter(c => c.is('element', 'heading4'));
        editor.model.enqueueChange({ isUndoable: false }, (writer) => {
            titles.forEach((t) => {
                if (fold) writer.setAttribute('folded', true, t);
                else writer.removeAttribute('folded', t);
            });
        });
        this.updateNotesTitleControls();
        this._pendingNotesSave = true;
    }

    // The fold-all/unfold-all buttons only show while the caret is
    // on a Title line (see buildNotesToolbar).
    updateNotesTitleControls() {
        const { editor } = this.getActiveNotesTarget();
        const title = this.getTitleOfSelection(editor);
        document.querySelectorAll('.notes-title-ctrl').forEach(b => b.classList.toggle('show', !!title));
        const allFolded = this.areAllTitlesFolded(editor);
        const label = allFolded ? 'Unfold all titles' : 'Fold all titles';
        document.querySelectorAll('.notes-fold-toggle-btn').forEach((b) => {
            b.innerHTML = NOTES_ICONS[allFolded ? 'unfoldAll' : 'foldAll'];
            b.title = label;
            b.setAttribute('aria-label', label);
        });
    }

    areAllTitlesFolded(editor) {
        if (!editor) return false;
        const titles = Array.from(editor.model.document.getRoot().getChildren()).filter(c => c.is('element', 'heading4'));
        return titles.length > 0 && titles.every(t => t.getAttribute('folded'));
    }

    toggleAllTitleFolds() {
        const { editor } = this.getActiveNotesTarget();
        this.foldAllTitles(!this.areAllTitlesFolded(editor));
    }

    // ---- Generic list popup, used by the mobile note picker and the Titles
    // list. buildConfig is re-run on refresh so rows reflect changes made from
    // inside the popup itself (rename/delete/new note).
    showNotesListPopup(buildConfig) {
        const existing = document.getElementById('notes-list-overlay');
        if (existing) existing.remove();
        const overlay = document.createElement('div');
        overlay.id = 'notes-list-overlay';
        const close = () => overlay.remove();
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

        const card = document.createElement('div');
        card.className = 'notes-list-popup';
        overlay.appendChild(card);

        let query = '';
        const render = () => {
            const cfg = buildConfig({ close, refresh: render });
            card.innerHTML = '';
            const head = document.createElement('div');
            head.className = 'notes-list-head';
            const title = document.createElement('div');
            title.className = 'notes-list-title';
            title.textContent = cfg.title;
            head.appendChild(title);
            const x = document.createElement('button');
            x.type = 'button';
            x.className = 'notes-list-close';
            x.textContent = '×';
            x.addEventListener('click', close);
            head.appendChild(x);
            card.appendChild(head);

            const list = document.createElement('div');
            list.className = 'notes-list-items';
            // Hold the handle (a quarter second), then drag the row up or down to
            // a new place among the others; letting go saves the new order.
            const attachGrab = (handle, row) => {
                let timer = null;
                let armed = false;
                let start = null;
                const rowsOf = () => Array.from(list.querySelectorAll('.notes-list-item[data-drag-key]'));
                const finish = (e, commit) => {
                    clearTimeout(timer);
                    if (!armed) { start = null; return; }
                    armed = false;
                    start = null;
                    row.classList.remove('dragging');
                    try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* not captured */ }
                    if (commit && cfg.onReorder) cfg.onReorder(rowsOf().map(r => r.dataset.dragKey));
                };
                handle.addEventListener('pointerdown', (e) => {
                    if (e.button !== undefined && e.button !== 0) return;
                    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
                    clearTimeout(timer);
                    timer = setTimeout(() => {
                        armed = true;
                        row.classList.add('dragging');
                        try { handle.setPointerCapture(start.id); } catch (err) { /* synthetic pointer */ }
                        if (navigator.vibrate) navigator.vibrate(15);
                    }, 250);
                });
                handle.addEventListener('pointermove', (e) => {
                    if (!start) return;
                    if (!armed) {
                        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) {
                            clearTimeout(timer);
                            start = null;
                        }
                        return;
                    }
                    e.preventDefault();
                    const rows = rowsOf();
                    const hit = rows.find((r) => {
                        if (r === row) return false;
                        const b = r.getBoundingClientRect();
                        return e.clientY >= b.top && e.clientY <= b.bottom;
                    });
                    if (hit) {
                        if (rows.indexOf(row) > rows.indexOf(hit)) hit.before(row);
                        else hit.after(row);
                    }
                });
                handle.addEventListener('pointerup', (e) => finish(e, true));
                handle.addEventListener('pointercancel', (e) => finish(e, false));
                handle.addEventListener('contextmenu', (e) => e.preventDefault());
            };

            // Rebuilt on every keystroke in the search box (see below); the box
            // itself is never rebuilt so it keeps focus while typing.
            const fillList = () => {
            list.innerHTML = '';
            const q = query.trim().toLowerCase();
            const shown = q
                ? cfg.items.filter(it => (it.label || '').toLowerCase().includes(q) || (it.contentText || '').toLowerCase().includes(q))
                : cfg.items;
            if (!shown.length) {
                const empty = document.createElement('div');
                empty.className = 'notes-list-empty';
                empty.textContent = q ? 'Nothing matches your search.' : (cfg.emptyText || 'Nothing here yet.');
                list.appendChild(empty);
            }
            let lastGroup = null;
            shown.forEach((item) => {
                if (item.group && item.group !== lastGroup) {
                    lastGroup = item.group;
                    const gh = document.createElement('div');
                    gh.className = 'notes-list-group';
                    gh.textContent = item.group;
                    list.appendChild(gh);
                }
                const row = document.createElement('div');
                row.className = 'notes-list-item' + (item.active ? ' active' : '') + (item.indent ? ' notes-list-indent' : '');
                if (item.dragKey && !q) {
                    row.dataset.dragKey = item.dragKey;
                    const grab = document.createElement('button');
                    grab.type = 'button';
                    grab.className = 'notes-list-grab';
                    grab.textContent = '\u2261';
                    grab.title = 'Hold, then drag to reorder the tabs';
                    grab.setAttribute('aria-label', 'Hold and drag to reorder');
                    attachGrab(grab, row);
                    row.appendChild(grab);
                }
                const main = document.createElement('button');
                main.type = 'button';
                main.className = 'notes-list-main';
                const label = document.createElement('span');
                label.textContent = item.label;
                main.appendChild(label);
                let subText = item.sub || '';
                if (q && item.contentText && !(item.label || '').toLowerCase().includes(q)) {
                    const at = item.contentText.toLowerCase().indexOf(q);
                    const snippet = item.contentText.slice(Math.max(0, at - 20), at + q.length + 30).replace(/\s+/g, ' ').trim();
                    subText = (subText ? subText + ' · ' : '') + '…' + snippet + '…';
                }
                if (subText) {
                    const sub = document.createElement('small');
                    sub.textContent = subText;
                    main.appendChild(sub);
                }
                main.addEventListener('click', () => item.onClick({ close, refresh: render }));
                row.appendChild(main);
                (item.actions || []).forEach((a) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'notes-list-action';
                    b.textContent = a.label;
                    b.title = a.title || '';
                    b.addEventListener('click', (e) => { e.stopPropagation(); a.onClick({ close, refresh: render }); });
                    row.appendChild(b);
                });
                list.appendChild(row);
            });
            };

            if (cfg.searchable) {
                const search = document.createElement('input');
                search.type = 'search';
                search.className = 'notes-list-search';
                search.placeholder = cfg.searchPlaceholder || 'Search...';
                search.value = query;
                search.addEventListener('input', () => { query = search.value; fillList(); });
                card.appendChild(search);
            }
            fillList();
            card.appendChild(list);

            if (cfg.footer && cfg.footer.length) {
                const foot = document.createElement('div');
                foot.className = 'notes-list-foot';
                cfg.footer.forEach((f) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.textContent = f.label;
                    b.addEventListener('click', () => f.onClick({ close, refresh: render }));
                    foot.appendChild(b);
                });
                card.appendChild(foot);
            }
        };
        render();
        document.body.appendChild(overlay);
    }

    // Every note - global and this flowchart's - in one alphabetical list,
    // replacing the row of tabs on mobile.
    // Opening a menu from the toolbar must not leave the text focused - the
    // toolbar deliberately keeps focus on tap (so formatting buttons don't
    // close the keyboard), which would otherwise leave the keyboard up (or
    // bring it back) behind a menu that has nothing to type into.
    dismissNotesKeyboard() {
        const ae = document.activeElement;
        if (ae && ae !== document.body && (ae.isContentEditable || /^(INPUT|TEXTAREA)$/.test(ae.tagName))) ae.blur();
    }

    // mode (optional): { tabKey } - choosing a note puts it in the tab whose
    // "scope:id" key is tabKey (replacing what was there); { add: true } -
    // choosing a note adds it as a new tab. Without a mode it just opens the
    // note.
    openNotesPicker(mode = {}) {
        this.dismissNotesKeyboard();
        const assigning = Boolean(mode.add || mode.tabKey);
        const pick = (scope, tabId) => {
            if (assigning) this.assignNoteToTab(mode.tabKey || null, scope, tabId);
            else this.switchNotesTab(scope, tabId);
        };
        this.showNotesListPopup(({ close, refresh }) => {
            // Global notes first, then this flowchart's - each group A-Z.
            // The notes shown as tabs come first, in tab order, with a handle to
            // reorder them; the rest follow A-Z.
            const byName = (a, b) => (a.tab.name || '').toLowerCase().localeCompare((b.tab.name || '').toLowerCase());
            const tabbed = this.getPinnedNotes();
            const isTabbed = (scope, id) => tabbed.some(e => e.scope === scope && e.tab.id === id);
            const all = [
                ...tabbed.map(e => ({ ...e, tabbed: true })),
                ...this.visibleGlobalNotesTabs().filter(tab => !isTabbed('global', tab.id)).map(tab => ({ scope: 'global', tab })).sort(byName),
                ...this.notesTabs.filter(tab => !isTabbed('chart', tab.id)).map(tab => ({ scope: 'chart', tab })).sort(byName),
            ];
            return {
                title: mode.add ? 'Add a tab - choose a note' : (mode.tabKey ? 'Show which note in this tab?' : 'Notes'),
                searchable: true,
                searchPlaceholder: 'Search note names and text...',
                onReorder: (keys) => {
                    this.notesPinned = keys;
                    this.renderNotesTabBar();
                    this.autosave();
                },
                items: all.map(({ scope, tab, tabbed: inTabs }) => ({
                    label: tab.name || 'Untitled',
                    sub: inTabs ? (scope === 'global' ? 'Global note' : 'This flowchart') : '',
                    dragKey: inTabs ? `${scope}:${tab.id}` : null,
                    group: inTabs ? 'Tabs (hold \u2261 and drag to reorder)' : (scope === 'global' ? 'Global notes' : 'This flowchart'),
                    contentText: (tab.content || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
                    active: scope === this._activeNotesScope && tab.id === this.getActiveNotesTabId(scope),
                    onClick: () => { pick(scope, tab.id); close(); },
                    actions: [
                        {
                            label: this.isNotePinned(scope, tab.id) ? '★' : '☆',
                            title: this.isNotePinned(scope, tab.id) ? 'Shown as a tab - tap to remove from tabs' : 'Tap to show as a tab',
                            onClick: () => { this.toggleNotePinned(scope, tab.id); refresh(); }
                        },
                        {
                            label: '✎', title: 'Rename',
                            onClick: async () => {
                                const name = await this.showNameDialog('Rename note', tab.name || '');
                                if (name === null) return;
                                this.renameNotesTab(scope, tab.id, name);
                                this.renderNotesTabBar();
                                refresh();
                            }
                        },
                        ...(this.getNotesTabsList(scope).length > 1 ? [{
                            label: '×', title: 'Delete',
                            onClick: async () => {
                                const ok = await this.showConfirmDialog(`Delete "${tab.name || 'Untitled'}"? This can't be undone.`);
                                if (!ok) return;
                                this.deleteNotesTab(scope, tab.id);
                                refresh();
                            }
                        }] : [])
                    ]
                })),
                footer: [
                    ...(this.globalNotesHidden() ? [] : [{
                        label: '+ New global note',
                        onClick: async () => {
                            const name = await this.showNameDialog('Name the new global note');
                            if (name === null) return;
                            this.addNotesTab('global', name);
                            if (assigning) pick('global', this.getActiveNotesTabId('global'));
                            close();
                        }
                    }]),
                    {
                        label: '+ New note (this flowchart)',
                        onClick: async () => {
                            const name = await this.showNameDialog('Name the new note');
                            if (name === null) return;
                            this.addNotesTab('chart', name);
                            if (assigning) pick('chart', this.getActiveNotesTabId('chart'));
                            close();
                        }
                    },
                ]
            };
        });
    }

    updateNotesPickerLabel() {
        const tab = this.getActiveNotesTab();
        document.querySelectorAll('.notes-picker-btn').forEach((b) => {
            b.textContent = `📄 ${tab.name || 'Untitled'}`;
        });
    }

    // Jump list of every Title and Subheading in the open note.
    openNotesTitleList() {
        const { editor } = this.getActiveNotesTarget();
        if (!editor) return;
        this.dismissNotesKeyboard();
        // Titles and subheadings, in the order they appear in the note.
        const titles = Array.from(editor.model.document.getRoot().getChildren())
            .filter(c => c.is('element', 'heading4') || c.is('element', 'heading5') || c.is('element', 'heading6'));
        this.showNotesListPopup(({ close }) => ({
            title: 'Titles',
            searchable: true,
            searchPlaceholder: 'Search titles...',
            emptyText: 'No titles in this note yet - use the Title button to make one.',
            items: titles.map((t) => {
                let text = '';
                for (const item of t.getChildren()) if (item.is('$text')) text += item.data;
                const isSub = t.is('element', 'heading5') || t.is('element', 'heading6');
                const isMinor = t.is('element', 'heading6');
                return {
                    label: text.trim() || (isSub ? '(untitled subheading)' : '(untitled)'),
                    sub: isMinor ? 'Minor heading' : isSub ? 'Subheading' : (t.getAttribute('folded') ? 'Folded' : ''),
                    indent: isSub,
                    onClick: () => { close(); this.jumpToNotesTitle(editor, t); }
                };
            }),
            footer: []
        }));
    }

    jumpToNotesTitle(editor, titleEl) {
        // Jumping to a folded title opens it so its text is there to read.
        if (titleEl.getAttribute('folded')) this.toggleTitleFold(editor, titleEl, false);
        editor.model.change(writer => writer.setSelection(writer.createPositionAt(titleEl, 'end')));
        const viewEl = editor.editing.mapper.toViewElement(titleEl);
        const dom = viewEl && editor.editing.view.domConverter.mapViewToDom(viewEl);
        this.lockNotesMenu(1000);
        if (dom) {
            dom.scrollIntoView({ block: 'start', inline: 'start', behavior: 'smooth' });
            this.keepNotesHardLeft(dom);
        }
    }

    // Jumping to (or focusing) text in the notes scrolls up and down only: the
    // notes stay panned hard left. Checked again while a smooth scroll and the
    // editor's own scroll-to-caret settle.
    keepNotesHardLeft(fromEl) {
        const reset = () => {
            for (let n = fromEl; n && n !== document.documentElement; n = n.parentElement) {
                if (n.scrollLeft) n.scrollLeft = 0;
            }
            if (window.scrollX) window.scrollTo(0, window.scrollY);
        };
        reset();
        [60, 250, 600, 1000].forEach(ms => setTimeout(reset, ms));
    }

    // ---- Mobile Notes: document-level scrolling + auto-hiding top menu ----
    // On mobile, while the Notes tab is open the page itself scrolls (instead
    // of a fixed full-screen panel scrolling internally), which is what lets
    // the browser's own address bar slide away like it does on other sites.
    // The tab header and Notes toolbar are sticky at the top and slide out of
    // view while scrolling down, back in while scrolling up, and come back
    // whenever the person taps into the text or types.
    updateNotesDocScrollMode(on) {
        // (The start-up copy (index.html) put the page in this mode before the app
        // was running: from here the app does it for real.)
        if (document.documentElement.classList.contains('boot-snap')) {
            document.documentElement.classList.remove('boot-snap');
            document.body.classList.remove('notes-doc-scroll');
        }
        this.wireNotesBootSnap();
        const had = document.body.classList.contains('notes-doc-scroll');
        if (on) document.documentElement.classList.remove('boot-notes');
        document.documentElement.classList.toggle('notes-doc-scroll', on);
        document.body.classList.toggle('notes-doc-scroll', on);
        if (on && !had) {
            // (At start-up, still where the page was left last time.)
            const boot = window.__notesBootSnap;
            window.scrollTo(0, boot && !boot.used ? boot.y : 0);
            this.setupNotesAutoHideMenu();
            this.showNotesMenu();
            this.updateNotesPickerLabel();
        } else if (!on && had) {
            document.body.classList.remove('notes-menu-hidden');
            // The chart, put off while Notes was open at start-up, drawn now it's wanted.
            if (this._pendingPhoneRender) this._pendingPhoneRender();
            if (this._notesFolded) this.unfoldNotesSection();
            window.scrollTo(0, 0);
            this.applyPendingFit();
        }
        this.placeNotesToolbarExtras();
        if (on) {
            const header = document.getElementById('reflection-panel-header');
            if (header) document.documentElement.style.setProperty('--lp-header-h', header.offsetHeight + 'px');
        }
    }

    // On mobile (while the Notes tab is open) the zoom -/+ controls and the
    // Show button live in the Notes toolbar alongside the editing buttons
    // instead of up in the tab header, which stays hidden while editing.
    // The same DOM nodes are moved (not copied) so their listeners keep
    // working, and moved back to the header whenever that mode ends.
    placeNotesToolbarExtras() {
        const zoom = this.leftPanelZoomControls;
        const show = this.notesUnfoldBtn;
        const header = document.getElementById('reflection-panel-header');
        if (!zoom || !show || !header) return;
        // The zoom control used to be moved into the Notes toolbar on a phone; it
        // isn't there any more (the Notes tab has no zoom on a phone - see the
        // CSS), so it just stays in the tab header.
        const tabs = this.leftPanelTabsContainer;
        if (tabs && tabs.parentNode === header) {
            tabs.after(show);
            show.after(zoom);
        } else {
            header.prepend(show, zoom);
        }
    }

    lockNotesMenu(ms = 700) {
        this._notesMenuLockUntil = Date.now() + ms;
    }

    showNotesMenu() {
        document.body.classList.remove('notes-menu-hidden');
    }

    hideNotesMenu() {
        document.body.classList.add('notes-menu-hidden');
    }

    setupNotesAutoHideMenu() {
        if (this._notesAutoHideSetup) return;
        this._notesAutoHideSetup = true;

        // A finger drag that starts scrolling the note closes the on-screen
        // keyboard (the text loses focus). Watching the touch itself rather than
        // the scroll position means the app's own scroll-to-caret adjustments
        // while typing never count.
        let touchStart = null;
        document.addEventListener('touchstart', (e) => {
            touchStart = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
        }, { passive: true });
        document.addEventListener('touchmove', (e) => {
            if (!touchStart || !document.body.classList.contains('notes-doc-scroll')) return;
            const t = e.touches[0];
            if (!t || Math.abs(t.clientY - touchStart.y) < 12) return;
            touchStart = null;
            const ae = document.activeElement;
            if (ae && ae !== document.body && ae.isContentEditable) ae.blur();
        }, { passive: true });
        document.addEventListener('touchend', () => { touchStart = null; }, { passive: true });

        let lastY = window.scrollY;
        let runY = 0; // how far the page has gone in the current direction
        window.addEventListener('scroll', () => {
            const y = window.scrollY;
            const dy = y - lastY;
            lastY = y;
            if (!document.body.classList.contains('notes-doc-scroll')) return;
            if (Date.now() < (this._notesMenuLockUntil || 0)) { runY = 0; return; }
            if (y < 60) { runY = 0; this.showNotesMenu(); return; }
            if (dy === 0) return;
            // Added up per direction, so a slow scroll (a pixel or two per event)
            // counts the same as a quick flick.
            if (Math.sign(dy) !== Math.sign(runY)) runY = 0;
            runY += dy;
            if (runY > 14) {
                this.hideNotesMenu();
            } else if (runY < -14) {
                this.showNotesMenu();
                // Scrolling back up also brings back the Questions / Pugh Matrix /
                // Morph Matrix / Notes pills that were hidden while editing.
                if (this._notesFolded) this.unfoldNotesSection();
            }
        }, { passive: true });
    }

    // Called as the person types: if the caret has moved to (or past) the
    // bottom edge of what the on-screen keyboard leaves visible - e.g. text
    // wrapped onto a new line or Enter made one - scrolls the page just enough
    // to keep the caret line (plus one more line of breathing room) in view.
    ensureNotesCaretVisible() {
        if (!document.body.classList.contains('notes-doc-scroll')) return;
        const editor = this.notesEditor;
        if (!editor || !editor.ui.focusTracker.isFocused) return;
        requestAnimationFrame(() => {
            const sel = window.getSelection();
            if (!sel || !sel.rangeCount) return;
            const range = sel.getRangeAt(0);
            let rect = range.getClientRects()[0] || range.getBoundingClientRect();
            if (!rect || (!rect.height && !rect.top)) {
                const el = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
                if (!el) return;
                rect = el.getBoundingClientRect();
            }
            const lineH = rect.height || 20;
            const viewBottom = window.innerHeight - this.getKeyboardInset();
            const menuVisible = !document.body.classList.contains('notes-menu-hidden');
            const header = document.getElementById('reflection-panel-header');
            const menu = document.getElementById('notes-top-menu');
            const topLimit = menuVisible ? ((header ? header.offsetHeight : 0) + (menu ? menu.offsetHeight : 0)) : 0;
            this.lockNotesMenu(500);
            if (rect.bottom + lineH * 1.5 > viewBottom) {
                window.scrollBy(0, rect.bottom + lineH * 1.5 - viewBottom);
            } else if (rect.top < topLimit) {
                window.scrollBy(0, rect.top - topLimit - lineH);
            }
        });
    }

    // Shared by the embedded editor and every full-screen pane: wires up
    // everything that reacts to what the caret/typing is doing.
    // On a phone, pasting often arrives as plain text only - the keyboard's
    // clipboard suggestion (or the system) hands over just the words - so a copied
    // checklist, bullets, indents and titles come back flat. The editor therefore
    // remembers the last thing copied or cut inside Notes, formatting included;
    // when what's pasted is that same text (and arrives without its formatting),
    // the remembered formatted version goes in instead.
    wireNotesClipboardMemory(editor) {
        // Whitespace is ignored altogether: the editor and a phone keyboard put different
        // line breaks and spaces between lines (and none at all between nested bullets).
        // (Only letters and digits count: bullets, tick boxes and picture marks come and go too.)
        const norm = (t) => String(t || '').replace(/\[\[(?:image|drawing):[^\]]*\]\]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
        const same = (clip, plain) => {
            if (!clip) return false;
            if (plain === clip.plain || (clip.text && plain === clip.text)) return true;
            // A long one that lost or gained a little at an end on the way.
            return [clip.plain, clip.text].some(c => c && c.length > 40 && plain.length > 40
                && Math.min(c.length, plain.length) / Math.max(c.length, plain.length) > 0.9 && (c.includes(plain) || plain.includes(c)));
        };
        // Kept over a reload as well (a phone often reloads the page in between).
        const CLIP_KEY = 'notes-last-copy';
        if (!this._notesClip) { try { this._notesClip = JSON.parse(localStorage.getItem(CLIP_KEY) || 'null'); } catch (e) { this._notesClip = null; } }
        const root = editor.editing.view.getDomRoot();
        if (root) {
            const remember = (e) => {
                // Runs after CKEditor's own copy/cut handler, which has by now put
                // the formatted version on the clipboard. Kept: the note's own form
                // of what was copied (pictures and drawings as they are stored) and
                // each line's indent, so a paste comes out exactly as it was copied.
                const dt = e.clipboardData;
                if (!dt) return;
                const plain = norm(dt.getData('text/plain'));
                let html = dt.getData('text/html');
                let blocks = null;
                let text = '';
                try {
                    const sel = editor.model.document.selection;
                    const content = editor.model.getSelectedContent(sel);
                    html = editor.data.stringify(content) || html;
                    for (const it of editor.model.createRangeIn(content).getItems()) if (it.is('$textProxy')) text += it.data;
                    text = norm(text);
                    blocks = Array.from(sel.getSelectedBlocks()).map(b => ({
                        list: b.hasAttribute('listItemId'),
                        indent: b.getAttribute('listIndent') || 0,
                        extra: b.getAttribute('noteExtraIndent') || 0
                    }));
                } catch (err) { /* the clipboard's version */ }
                if (html && (plain.length || /\[\[(image|drawing):/.test(html))) {
                    this._notesClip = { html, plain, text, blocks, at: Date.now() };
                    try {
                        const j = JSON.stringify(this._notesClip);
                        if (j.length < 300000) localStorage.setItem(CLIP_KEY, j); else localStorage.removeItem(CLIP_KEY);
                    } catch (err) { /* this page only */ }
                }
            };
            root.addEventListener('copy', remember);
            root.addEventListener('cut', remember);
        }
        // Several lines: put in as lines of their own, the first at the indent of the
        // line they're pasted on and the others as far in from it as they were. (False:
        // not lines - pasted into the line as usual.)
        const pasteLines = (kids, want) => {
            const m = editor.model;
            const sel = m.document.selection;
            if (kids.length < 2 || !kids.every(k => k.is('element') && (m.schema.isBlock(k) || m.schema.isObject(k)))) return false;
            const deep = k => (k.hasAttribute('listItemId') ? (k.getAttribute('listIndent') || 0) + (k.getAttribute('noteExtraIndent') || 0) : 0);
            const given = want && want.length === kids.length ? want : null;
            const level = i => (given && given[i].list ? given[i].indent + given[i].extra : deep(kids[i]));
            let done = false;
            m.change((w) => {
                if (!sel.isCollapsed) m.deleteContent(sel);
                const pos = sel.getFirstPosition();
                const block = pos.parent;
                if (!block.is('element') || !m.schema.isBlock(block) || !kids.every(k => m.schema.checkChild(block.parent, k.name))) return;
                const first = kids.findIndex(k => k.hasAttribute('listItemId'));
                const shift = first >= 0 ? deep(block) - level(first) : 0;
                const empty = block.isEmpty;
                let ref = block;
                let side = 'after';
                if (!empty && pos.isAtStart) side = 'before';
                else if (!empty && !pos.isAtEnd) w.split(pos);
                const above = side === 'before' || empty ? block.previousSibling : block;
                let prev = above && above.is('element') && above.hasAttribute('listItemId') ? above.getAttribute('listIndent') || 0 : -1;
                const ids = new Map();
                kids.forEach((k, i) => {
                    const c = w.cloneElement(k);
                    if (c.hasAttribute('listItemId')) {
                        const old = c.getAttribute('listItemId');
                        if (!ids.has(old)) ids.set(old, 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9));
                        w.setAttribute('listItemId', ids.get(old), c);
                        const total = Math.max(0, level(i) + shift);
                        const inList = Math.min(total, prev + 1);
                        w.setAttribute('listIndent', inList, c);
                        // Deeper than the list allows under the line above: shown as extra indent.
                        if (total > inList) w.setAttribute('noteExtraIndent', total - inList, c);
                        else w.removeAttribute('noteExtraIndent', c);
                        prev = inList;
                    } else prev = -1;
                    w.insert(c, ref, side);
                    ref = c;
                    side = 'after';
                });
                if (empty) w.remove(block);
                if (m.schema.checkChild(ref, '$text')) w.setSelection(ref, 'end'); else w.setSelection(ref, 'on');
                done = true;
            });
            return done;
        };
        const insertRemembered = (plainText, minLen = 6) => {
            const clip = this._notesClip;
            if (!same(clip, norm(plainText))) return false;
            // (Only pictures / drawings copied: no text to match, so it must be recent.)
            const picsOnly = clip.plain === '' && /\[\[(image|drawing):/.test(clip.html) && Date.now() - clip.at < 10 * 60000;
            if (norm(plainText).length < minLen && !picsOnly) return false;
            const view = editor.data.processor.toView(clip.html);
            const model = editor.data.toModel(view);
            if (!pasteLines(Array.from(model.getChildren()), clip.blocks)) editor.model.insertContent(model);
            return true;
        };
        // A paste of what was copied here (with or without formatting): exactly as copied.
        editor.editing.view.document.on('clipboardInput', (evt, data) => {
            const dt = data.dataTransfer;
            if (!dt) return;
            // (Pictures pasted from outside go through handleNotesPaste.)
            const plain = dt.getData('text/plain');
            if (dt.files && dt.files.length && !norm(plain)) return;
            if (insertRemembered(plain, 1)) {
                evt.stop();
                if (data.preventDefault) data.preventDefault();
            }
        }, { priority: 'highest' });
        // Text typed in whole by the keyboard (its clipboard chip) rather than pasted.
        editor.editing.view.document.on('insertText', (evt, data) => {
            if (typeof data.text !== 'string' || data.text.length < 6) return;
            if (insertRemembered(data.text)) {
                evt.stop();
                if (data.preventDefault) data.preventDefault();
            }
        }, { priority: 'highest' });
    }

    // A line of just "-" (or "—", "---") and Enter: a divider line. Backspace at the
    // start of the line after a divider takes the divider away (one press).
    wireNotesDivider(editor) {
        if (!editor.commands.get('horizontalLine')) return;
        const textOf = (b) => { let t = ''; for (const ch of b.getChildren()) if (ch.is('$text')) t += ch.data; return t; };
        editor.editing.view.document.on('enter', (evt, data) => {
            if (data.isSoft) return;
            const sel = editor.model.document.selection;
            if (!sel.isCollapsed) return;
            const block = sel.getFirstPosition().parent;
            if (!block || !block.is('element', 'paragraph') || block.hasAttribute('listItemId')) return;
            if (!/^(-|—|–|-{3,})$/.test(textOf(block).replace(/ /g, ' ').trim())) return;
            data.preventDefault();
            evt.stop();
            editor.model.change((w) => {
                w.remove(w.createRangeIn(block));
                w.setSelection(block, 0);
            });
            editor.execute('horizontalLine');
            editor.editing.view.scrollToTheSelection();
        }, { priority: 'high' });
        editor.editing.view.document.on('delete', (evt, data) => {
            if (data.direction !== 'backward') return;
            const sel = editor.model.document.selection;
            const picked = sel.getSelectedElement();
            if (picked && picked.is('element', 'horizontalLine')) {
                // The divider itself is selected (clicked, or arrowed onto).
                data.preventDefault();
                evt.stop();
                editor.model.change((w) => {
                    const p = w.createElement('paragraph');
                    w.insert(p, picked, 'after');
                    w.setSelection(p, 0);
                    w.remove(picked);
                });
                return;
            }
            if (!sel.isCollapsed) return;
            const pos = sel.getFirstPosition();
            if (!pos.isAtStart) return;
            let block = pos.parent;
            while (block && block.parent && !block.parent.is('rootElement')) block = block.parent;
            const prev = block && block.previousSibling;
            if (!prev || !prev.is('element', 'horizontalLine')) return;
            data.preventDefault();
            evt.stop();
            editor.model.change(w => w.remove(prev));
        }, { priority: 'highest', context: '$capture' }); // (before the editor's own, which only selects the divider)
    }

    wireNotesEditorFeedback(editor, isEmbedded) {
        this.wireNotesClipboardMemory(editor);
        try { this.wireNotesDivider(editor); } catch (e) { console.error('Divider lines:', e); }
        editor.editing.view.document.on('click', (evt, data) => {
            const ref = editor._noteTabRef;
            const tab = ref && this.getNotesTab(ref.scope, ref.tabId);
            if (!tab || !Array.isArray(tab.log)) return;
            let id = null;
            for (let el = data.target; el && el.is && !el.is('rootElement'); el = el.parent) {
                if (el.getAttribute && el.getAttribute('data-note-stamp')) { id = el.getAttribute('data-note-stamp'); break; }
            }
            const entry = id && tab.log.find(x => x.id === id);
            if (!entry) return;
            this.showNotification(this.formatNoteStamp(entry) + (entry.c ? ' - ' + entry.c : ''), 4000);
        });
        // Typing a lowercase letter at the very start of a line (paragraph, list
        // item, checklist item or title) types it as a capital instead.
        editor.editing.view.document.on('insertText', (evt, data) => {
            const text = data.text;
            if (typeof text !== 'string' || !text.length) return;
            // A whole word can arrive at once (phone keyboards): only its first
            // letter is the start of the line.
            const first = text.charAt(0);
            const upper = first.toUpperCase();
            if (upper === first || upper.length !== 1) return;
            const pos = editor.model.document.selection.getFirstPosition();
            if (!pos || !pos.isAtStart) return;
            data.text = upper + text.slice(1);
        }, { priority: 'high' });
        // Phone keyboards that type letter by letter (so the above never sees them)
        // capitalise by themselves when asked to.
        editor.editing.view.change((writer) => {
            writer.setAttribute('autocapitalize', 'sentences', editor.editing.view.document.getRoot());
        });
        // Ticking a checklist box while not already editing shouldn't start
        // editing: a press on the checkbox would normally focus the text (which
        // pops the on-screen keyboard open). Cancelling that press, before
        // CKEditor sees it, leaves focus alone - the click itself still
        // toggles the box. If the text is already focused, nothing changes.
        const domRoot = editor.editing.view.getDomRoot();
        // No red spell-check underlines in notes.
        editor.editing.view.change((writer) => {
            writer.setAttribute('spellcheck', 'false', editor.editing.view.document.getRoot());
        });
        if (domRoot) {
            domRoot.addEventListener('mousedown', (e) => {
                if (editor.ui.focusTracker.isFocused) return;
                const hit = e.target && e.target.closest
                    ? e.target.closest('.todo-list__label > span[contenteditable="false"], .todo-list__label input[type="checkbox"]')
                    : null;
                if (hit) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }, true);
        }
        editor.model.document.selection.on('change:range', () => this.updateNotesTitleControls());
        editor.model.document.on('change:data', () => {
            this.updateNotesTitleControls();
            if (isEmbedded) {
                this.showNotesMenu();
                this.lockNotesMenu(700);
                // Only follow the caret for edits the person is actively
                // typing - not programmatic changes (sync, setData) or scrolling.
                if (Date.now() - (this._lastNotesTypingAt || 0) < 1000) this.ensureNotesCaretVisible();
            }
        });
        if (isEmbedded) {
            const dom = editor.editing.view.getDomRoot();
            if (dom) {
                const markTyping = () => { this._lastNotesTypingAt = Date.now(); };
                dom.addEventListener('beforeinput', markTyping);
                dom.addEventListener('keydown', markTyping);
                dom.addEventListener('compositionupdate', markTyping);
                dom.addEventListener('click', () => {
                    this.showNotesMenu();
                    this.lockNotesMenu(700);
                });
            }
        }
    }

    // Shared by the drawing tool - drops a [[type:id]] marker on its own line at
    // wherever the cursor last was, then re-renders so the preview strip picks it
    // up. Targets whichever editor/tab was captured by startNewNotesDrawing (the
    // embedded one, or a full-screen pane's) rather than always the embedded one,
    // so Insert Drawing lands in the tab it was actually triggered from.
    // Picks a photo (camera or gallery) and puts it where the cursor was - the
    // note and the spot are kept from before the picker took over the screen.
    insertNotesPhoto() {
        const target = this.getActiveNotesTarget();
        if (!target.editor) return;
        const ed = target.editor;
        const path = ed.model.document.selection.getFirstPosition().path.slice();
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.style.display = 'none';
        document.body.appendChild(input);
        input.addEventListener('change', () => {
            const file = input.files && input.files[0];
            input.remove();
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async () => {
                const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
                const dataUrl = await this.compressImageDataUrl(reader.result);
                this.getNotesMediaMap('image', target.scope)[id] = { dataUrl };
                if (target.scope === 'global') this.saveGlobalNotesMedia();
                if (ed.state !== 'destroyed') {
                    try { ed.model.change(w => w.setSelection(ed.model.createPositionFromPath(ed.model.document.getRoot(), path))); } catch (err) { /* the note changed - where the cursor is now */ }
                    this._notesDrawingInsertTarget = target;
                }
                this.insertNotesMediaMarker('image', id);
            };
            reader.readAsDataURL(file);
        });
        input.click();
    }

    insertNotesMediaMarker(type, id) {
        const marker = `[[${type}:${id}]]`;
        const target = this._notesDrawingInsertTarget || this.getActiveNotesTarget();
        const editor = target.editor;
        if (editor) {
            editor.editing.view.focus();
            // A picture that's still selected (just pasted/inserted) would be
            // replaced by the new one - put the caret after it instead.
            const selected = editor.model.document.selection.getSelectedElement();
            if (selected && selected.is('element', 'noteMediaMarker')) {
                editor.model.change(writer => writer.setSelection(selected, 'after'));
            }
            // Inline at the caret (inside whatever line/bullet it's in), with the
            // caret left right after the picture.
            editor.model.change((writer) => {
                const el = writer.createElement('noteMediaMarker', { mediaType: type, mediaId: id });
                editor.model.insertObject(el, null, null, { setSelection: 'after' });
            });
            // The editingDowncast conversion that runs as *part of* insertContent
            // (see getNoteMediaMarkerPlugin) is unreliable about actually seeing
            // this.notesImages[id] (set a line above, in every caller, before this
            // runs) and can leave the widget's <img> with an empty src - and
            // editor.editing.reconvertItem() on the freshly-inserted element,
            // tried first, didn't reliably force a real re-render either. This
            // reaches past the conversion pipeline entirely and sets the actual
            // DOM attribute directly, using the same src this function already
            // has in scope - a blunter fix, but a deterministic one.
            const caretAt = editor.model.document.selection.getFirstPosition();
            const insertedElement = caretAt && caretAt.nodeBefore;
            if (insertedElement && insertedElement.is('element', 'noteMediaMarker')) {
                const viewElement = editor.editing.mapper.toViewElement(insertedElement);
                const domElement = viewElement && editor.editing.view.domConverter.mapViewToDom(viewElement);
                const imgEl = domElement && domElement.querySelector('img');
                if (imgEl) imgEl.setAttribute('src', this.getNotesMediaSrc(type, id) || '');
            }
            const newContent = this.noteFullData(editor);
            const tab = this.getNotesTab(target.scope, target.tabId);
            if (tab) tab.content = newContent;
            if (this._notesPaneEditors && this._notesPaneEditors.size) {
                this.syncNotesPanesShowingTab(target.scope, target.tabId, newContent);
            }
        }
        this._notesDrawingInsertTarget = null;
        this.autosave();
    }

    // A simple full-screen lightbox for viewing a pasted photo at full size - same
    // idea as opening an embedded image in a Word doc.
    // Wheel (or pinch) zooms at the pointer, dragging moves the picture, a double
    // click puts it back; the X, Esc or a click beside it closes.
    openNotesImageLightbox(src) {
        const old = document.getElementById('notes-image-lightbox');
        if (old) { if (old._close) old._close(); else old.remove(); }
        const overlay = document.createElement('div');
        overlay.id = 'notes-image-lightbox';
        const img = document.createElement('img');
        img.src = src;
        img.draggable = false;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'nil-close';
        x.title = 'Close (Esc)';
        x.setAttribute('aria-label', 'Close');
        x.textContent = '\u2715';
        overlay.append(img, x);

        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
        const close = () => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
        };
        overlay._close = close;
        document.addEventListener('keydown', onKey, true);
        x.addEventListener('click', (e) => { e.stopPropagation(); close(); });

        let k = 1, tx = 0, ty = 0;
        const draw = () => {
            img.style.transform = `translate(${tx}px, ${ty}px) scale(${k})`;
            overlay.classList.toggle('zoomed', k > 1.001);
        };
        // Zooms keeping the point under (cx, cy) where it is.
        const zoomAt = (cx, cy, next) => {
            next = Math.min(20, Math.max(0.2, next));
            const px = cx - overlay.clientWidth / 2;
            const py = cy - overlay.clientHeight / 2;
            tx = px - (px - tx) * (next / k);
            ty = py - (py - ty) * (next / k);
            k = next;
            draw();
        };
        const reset = () => { k = 1; tx = 0; ty = 0; draw(); };
        overlay.addEventListener('wheel', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
            zoomAt(e.clientX, e.clientY, k * Math.exp(-Math.max(-300, Math.min(300, step)) * 0.0016));
        }, { passive: false });

        // One pointer drags, two pinch. A press that didn't move and wasn't on the
        // picture closes.
        const pts = new Map();
        let moved = false;
        let onImg = false;
        let many = false;
        overlay.addEventListener('pointerdown', (e) => {
            if (e.target === x || e.button > 1) return;
            e.preventDefault();
            if (!pts.size) { moved = false; many = false; onImg = e.target === img; }
            pts.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
            if (pts.size > 1) many = true;
            try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* gone already */ }
        });
        overlay.addEventListener('pointermove', (e) => {
            const p = pts.get(e.pointerId);
            if (!p) return;
            const before = [...pts.values()].map(q => ({ x: q.x, y: q.y }));
            const dx = e.clientX - p.x, dy = e.clientY - p.y;
            p.x = e.clientX;
            p.y = e.clientY;
            if (Math.hypot(p.x - p.sx, p.y - p.sy) > 4) { moved = true; overlay.classList.add('dragging'); }
            if (pts.size === 1) { if (moved) { tx += dx; ty += dy; draw(); } return; }
            const after = [...pts.values()];
            const mid = a => ({ x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2, d: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) });
            const m0 = mid(before), m1 = mid(after);
            tx += m1.x - m0.x;
            ty += m1.y - m0.y;
            if (m0.d > 0) zoomAt(m1.x, m1.y, k * (m1.d / m0.d)); else draw();
        });
        const up = (e) => {
            if (!pts.delete(e.pointerId) || pts.size) return;
            overlay.classList.remove('dragging');
            if (e.type === 'pointerup' && !moved && !many && !onImg && e.button === 0) setTimeout(close, 30); // after the click, so it lands on nothing behind
        };
        overlay.addEventListener('pointerup', up);
        overlay.addEventListener('pointercancel', up);
        // The clicks stay here (nothing behind is clicked).
        ['click', 'mousedown'].forEach(t => overlay.addEventListener(t, e => e.stopPropagation()));
        overlay.addEventListener('dblclick', (e) => { e.stopPropagation(); if (k !== 1 || tx || ty) reset(); else zoomAt(e.clientX, e.clientY, 2.5); });
        document.body.appendChild(overlay);
    }

    // Grabs an image straight off the system clipboard (via the radial "📷" button
    // next to a node's delete/promote buttons) and attaches it to that node as a
    // small preview shown under its text - clicking the preview opens it full-screen
    // via the same lightbox Notes photos use. Requires a real user gesture to call
    // navigator.clipboard.read() (which this button click satisfies) and a secure
    // context (https, or localhost) - browsers block clipboard image reads
    // otherwise.
    // Makes a node a picture-only node: its text is cleared (it ends up looking like
    // the "Empty" colour, with the picture filling the box) and the picture set.
    // Its children are left alone. Used by the camera button and by Ctrl+V.
    setNodePhotoOnly(d, dataUrl, isDrawing = false) {
        const data = d.data;
        this.pushUndo();
        data.name = '';
        data.color = this.getPlaceholderColor();
        delete data._isPlaceholder;
        data._nodePhotoUrl = dataUrl;
        // A hand-drawn picture can be opened again for editing; a photo can't.
        if (isDrawing) data._nodePhotoIsDrawing = true;
        else delete data._nodePhotoIsDrawing;
        // If this node's edit popup is open, its text box must not still show (and
        // later save back) the old text.
        if (this.nodeBeingEdited && this.nodeBeingEdited.data === data && this.nodeEditInput) {
            this.nodeEditInput.value = '';
            this.resizeNodeEditInput();
        }
        this.ensureRightmostPlaceholderNodes(this.rootData);
        this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    // A pasted picture: on the node itself, its text (if any) kept.
    setNodePhotoKeepText(nodeOrData, dataUrl) {
        const d = (nodeOrData && nodeOrData.data) ? nodeOrData : { data: nodeOrData };
        const data = d.data;
        const hasText = (data.name || '').trim() !== '' && !this.isPlaceholderNodeData(data);
        if (!hasText) { this.setNodePhotoOnly(d, dataUrl); return; }
        this.pushUndo();
        data._nodePhotoUrl = dataUrl;
        delete data._nodePhotoIsDrawing;
        this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    // ----- A picture dragged onto a node -----
    // From any notes (a picture in the editor), a file from the computer, or a
    // picture on a web page: dropped on a node it goes into that node (its text
    // kept), like a pasted one. Listened for on the whole page, so it works on
    // whatever flowchart is drawn, the split screen's included.
    initNodePictureDrop() {
        const nodeAt = (e) => {
            const t = e.target && e.target.closest ? e.target.closest('g.node') : null;
            const d = t && t.__data__;
            return d && d.data && t.closest('svg') ? { el: t, d } : null;
        };
        const hasPicture = (dt) => {
            if (!dt) return false;
            const types = Array.from(dt.types || []);
            if (types.includes('Files')) return Array.from(dt.items || []).some(i => i.kind !== 'file' || /^image\//.test(i.type)) || !dt.items;
            return types.includes('text/html') || types.includes('text/uri-list');
        };
        let lit = null;
        const unlight = () => { if (lit) { lit.classList.remove('node-picture-drop'); lit = null; } };
        document.addEventListener('dragover', (e) => {
            const hit = hasPicture(e.dataTransfer) && nodeAt(e);
            if (!hit) { unlight(); return; }
            e.preventDefault();
            // Copy, never move: a "move" makes the notes editor take the picture out of the note.
            e.dataTransfer.dropEffect = 'copy';
            if (lit !== hit.el) { unlight(); lit = hit.el; lit.classList.add('node-picture-drop'); }
        }, true);
        document.addEventListener('dragleave', (e) => { if (lit && !lit.contains(e.relatedTarget)) unlight(); }, true);
        document.addEventListener('dragend', unlight, true);
        document.addEventListener('drop', (e) => {
            unlight();
            const hit = hasPicture(e.dataTransfer) && nodeAt(e);
            if (!hit) return;
            e.preventDefault();
            e.stopPropagation();
            const data = hit.d.data;
            // Read now: the drop's data is gone once this handler returns.
            const dt = e.dataTransfer;
            const dropped = {
                file: Array.from(dt.files || []).find(f => /^image\//.test(f.type)) || null,
                html: dt.getData('text/html') || '',
                uris: dt.getData('text/uri-list') || ''
            };
            this.pictureFromDrop(dropped).then((dataUrl) => {
                if (!dataUrl) { this.showNotification('No picture in what was dropped.'); return; }
                // (The node as it is now - the chart may have been redrawn meanwhile.)
                this.setNodePhotoKeepText(data, dataUrl);
                this.showNotification('Picture added to the node.');
            }).catch((err) => {
                console.error('Picture drop failed:', err);
                this.showNotification('Couldn\'t read that picture (the site may not allow it) - save it and drop the file instead.');
            });
        }, true);
    }

    // The picture in a drop (a file, or an <img> / link from notes or a web
    // page), as a compressed data URL - null if there's none.
    async pictureFromDrop({ file, html, uris }) {
        const toDataUrl = blob => new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = reject;
            r.readAsDataURL(blob);
        });
        if (file) return this.compressImageDataUrl(await toDataUrl(file));
        let src = '';
        if (html) {
            const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img[src]');
            if (img) src = img.getAttribute('src');
        }
        if (!src) {
            const url = (uris || '').split(/\r?\n/).find(l => l && !l.startsWith('#'));
            if (url && /^(data:image\/|blob:)|\.(png|jpe?g|gif|webp|bmp|svg)(\?|#|$)/i.test(url)) src = url;
        }
        if (!src) return null;
        if (/^data:image\//.test(src)) return this.compressImageDataUrl(src);
        const res = await fetch(src);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (!/^image\//.test(blob.type)) return null;
        return this.compressImageDataUrl(await toDataUrl(blob));
    }

    // Where a picture goes when it's pasted, taken from the camera button, or
    // drawn from a node's drawing button: an EMPTY node (no text) takes it
    // whole - the picture fills the node - while a node that has text gets it
    // as a new picture-only child underneath, so the text isn't lost.
    // Accepts a node as drawn (d3 node) or its raw data. Returns 'node' or 'child'.
    addPictureToNode(nodeOrData, dataUrl, isDrawing = false) {
        const d = (nodeOrData && nodeOrData.data) ? nodeOrData : { data: nodeOrData };
        const data = d.data;
        const hasText = (data.name || '').trim() !== '' && !this.isPlaceholderNodeData(data);
        if (!hasText) {
            this.setNodePhotoOnly(d, dataUrl, isDrawing);
            return 'node';
        }
        this.pushUndo();
        if (!Array.isArray(data.children)) data.children = [];
        data._collapsed = false;
        const child = { name: '', color: this.getPlaceholderColor(), _nodePhotoUrl: dataUrl };
        if (isDrawing) child._nodePhotoIsDrawing = true;
        // Before the trailing empty placeholder (kept at the far end), like a normal new child.
        const lastPlaceholder = data.children.reduce((last, c, i) => (this.isPlaceholderNodeData(c) ? i : last), -1);
        if (lastPlaceholder !== -1) data.children.splice(lastPlaceholder, 0, child);
        else data.children.push(child);
        this.ensureRightmostPlaceholderNodes(this.rootData);
        this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        this.autosave();
        return 'child';
    }

    // Ctrl+V with an image on the clipboard while a node is selected (or its edit
    // popup is open): the node becomes a picture-only node. Text on the clipboard,
    // or a paste into the Notes editor or any other field, is left alone.
    setupNodeImagePaste() {
        document.addEventListener('paste', (e) => {
            const target = e.target;
            const editable = target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
            if (editable && target !== this.nodeEditInput) return;
            const node = this.nodeBeingEdited || this.selectedNode;
            if (!node || !node.data) return;
            const files = e.clipboardData ? Array.from(e.clipboardData.files || []) : [];
            const blob = files.find(f => f.type && f.type.startsWith('image/'));
            if (!blob) return;
            e.preventDefault();
            const reader = new FileReader();
            reader.onload = async () => {
                const dataUrl = await this.compressImageDataUrl(reader.result);
                // Into the node itself (its text kept, the picture with it).
                this.setNodePhotoKeepText(node, dataUrl);
                this.showNotification('Photo added to node.');
            };
            reader.readAsDataURL(blob);
        });
    }

    // 🔍 Every node with text, in the open flowchart (folded ones too) and then in
    // the others; picking one opens its flowchart, unfolds the way to it, and
    // selects it.
    openNodeSearch() {
        const clean = t => String(t || '').replace(/(\s*\(Simplify\?\))+\s*$/, '').trim();
        const kidsOf = n => ['children', '_children', '_critSaved', '_kbColSaved'].flatMap(f => (Array.isArray(n[f]) ? n[f] : []));
        const collect = (root, visit) => {
            const walk = (n, path) => {
                if (!n || typeof n !== 'object') return;
                const name = clean(n.name);
                if (name && !this.isPlaceholderNodeData(n)) visit(n, name, path);
                const next = name ? path.concat(name) : path;
                kidsOf(n).forEach(c => walk(c, next));
            };
            walk(root, []);
        };
        const items = [];
        const here = this.flowchartList[this.currentSlotIndex];
        const hereTitle = here ? here.title : 'This flowchart';
        if (this.rootData) {
            collect(this.rootData, (n, name, path) => items.push({
                group: `This flowchart - ${hereTitle}`, label: name, sub: path.slice(-3).join(' › '),
                onClick: ({ close }) => { close(); this.goToNode(n); }
            }));
        }
        this.flowchartList.forEach((item, idx) => {
            if (!item || idx === this.currentSlotIndex) return;
            const parsed = this.parseFlowchartData(item);
            if (!parsed || !parsed.tree) return;
            collect(parsed.tree, (n, name, path) => items.push({
                group: item.title || 'Flowchart', label: name, sub: path.slice(-3).join(' › '),
                onClick: ({ close }) => {
                    close();
                    const id = n._id;
                    this.loadFlowchartFromList(idx);
                    setTimeout(() => {
                        let found = null;
                        const look = (x) => { if (found || !x) return; if ((id && x._id === id) || (!id && clean(x.name) === name)) { found = x; return; } kidsOf(x).forEach(look); };
                        look(this.rootData);
                        if (found) this.goToNode(found);
                    }, 150);
                }
            }));
        });
        this.showNotesListPopup(() => ({
            title: 'Search nodes',
            searchable: true,
            searchPlaceholder: 'Search every node...',
            emptyText: 'No nodes with text yet.',
            items
        }));
        const box = document.querySelector('#notes-list-overlay .notes-list-search');
        if (box) box.focus();
    }

    // Shows a node of the open flowchart: out of the Kanban board / Gantt chart /
    // idea boards, the folded nodes above it unfolded, then selected in the middle.
    goToNode(data) {
        if (this._kanbanMode && typeof this.toggleKanbanMode === 'function') this.toggleKanbanMode(false);
        if (this._ganttMode && typeof this.toggleGanttMode === 'function') this.toggleGanttMode(false);
        if (this._ibMode && typeof this.toggleIdeaView === 'function') this.toggleIdeaView(this._ibMode, false);
        const chain = [];
        const find = (n, up) => {
            if (!n || typeof n !== 'object') return false;
            if (n === data) { chain.push(...up); return true; }
            return (Array.isArray(n.children) ? n.children : []).some(c => find(c, up.concat(n)));
        };
        if (!find(this.rootData, [])) {
            this.showNotification('That node is in a view that is put away (criteria or Kanban columns) - open that view to see it.');
            return;
        }
        let opened = false;
        chain.forEach((n) => { if (n._collapsed) { n._collapsed = false; opened = true; } });
        if (opened) { this.renderFlowchart(this.rootData, { keepTransform: true }); this.autosave(); }
        setTimeout(() => {
            const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === data);
            if (!d) return;
            if (typeof this.critFocusNode === 'function') { this.critFocusNode(data); return; }
            this.selectNode(d);
            this.refreshRadialButtons();
            this.ensureNodeInView(d);
        }, 60);
    }

    // A picture dragged out of the notes and let go at (x, y) (notetools.js): onto
    // a flowchart node, a Kanban card (a picture link), or an idea board / the
    // morph matrix (a picture there). The note keeps its copy. False: nothing
    // there takes pictures.
    dropNotePicture(src, x, y, isDrawing = false) {
        if (!src) return false;
        const over = document.elementFromPoint(x, y);
        if (!over) return false;
        const ib = over.closest('.ib-host');
        if (ib && (this._ibMode === 'board' || this._ibMode === 'morph') && typeof this.ibAddFiles === 'function') {
            const cv = this._ibMode === 'board' ? this._ibBoardCv : this._ibMorphCv;
            fetch(src).then(r => r.blob()).then((blob) => {
                const file = new File([blob], `picture.${(blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: blob.type || 'image/png' });
                this.ibAddFiles([file], cv && cv.toWorld ? cv.toWorld(x, y) : undefined);
            }).catch(() => this.showNotification('Couldn\'t add that picture.'));
            return true;
        }
        const cardEl = over.closest('.kb-card[data-id]');
        if (cardEl && typeof this.kbCard === 'function') {
            const card = this.kbCard(cardEl.dataset.id);
            if (!card) return false;
            if (!Array.isArray(card.links)) card.links = [];
            card.links.push({ label: isDrawing ? 'Drawing' : '', url: src, added: Date.now() });
            this._kbSelected = card.id;
            this.kanbanChanged();
            this.showNotification(`Picture added to "${card.title}".`);
            return true;
        }
        const nodeEl = over.closest('g.node');
        const d = nodeEl && d3.select(nodeEl).datum();
        if (d && d.data) {
            const where = this.addPictureToNode(d, src, isDrawing);
            this.showNotification(where === 'child' ? 'Picture added as a child of the node.' : 'Picture added to the node.');
            return true;
        }
        return false;
    }

    // The node menu's camera: a picture pasted from the clipboard, or one picked
    // from the device.
    chooseNodePhoto(d) {
        const old = document.getElementById('node-photo-choice');
        if (old) old.remove();
        const box = document.createElement('div');
        box.id = 'node-photo-choice';
        box.style.cssText = 'position:fixed; left:50%; top:30%; transform:translateX(-50%); z-index:6000; display:flex; flex-direction:column; gap:8px; padding:14px; border-radius:12px; background:var(--panel-bg, #222833); color:var(--text, #e6eef8); border:1px solid rgba(255,255,255,0.14); box-shadow:0 10px 30px rgba(0,0,0,0.4); font:14px Arial,sans-serif; min-width:220px;';
        const close = () => { box.remove(); document.removeEventListener('pointerdown', away, true); };
        const away = (e) => { if (!box.contains(e.target)) close(); };
        const btn = (text, fn) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = text;
            b.style.cssText = 'padding:10px 14px; border-radius:8px; border:1px solid rgba(127,127,127,0.4); background:transparent; color:inherit; font:inherit; cursor:pointer; text-align:left;';
            b.addEventListener('click', () => { close(); fn(); });
            return b;
        };
        box.append(
            btn('📋 Paste from the clipboard', () => this.captureNodePhotoFromClipboard(d)),
            btn('🖼 Insert from the device', () => this.pickNodePhotoFromDevice(d)),
            btn('Cancel', () => {}));
        document.body.append(box);
        setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
    }

    pickNodePhotoFromDevice(d) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.style.display = 'none';
        document.body.appendChild(input);
        input.addEventListener('change', () => {
            const file = input.files && input.files[0];
            input.remove();
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async () => {
                const dataUrl = await this.compressImageDataUrl(reader.result);
                // Into the node itself (its text kept), never a new child.
                this.setNodePhotoKeepText(d, dataUrl);
                this.showNotification('Picture added to the node.');
            };
            reader.readAsDataURL(file);
        });
        input.click();
    }

    async captureNodePhotoFromClipboard(d) {
        if (!navigator.clipboard || !navigator.clipboard.read) {
            this.showNotification('Clipboard image access isn\'t available in this browser/context.');
            return;
        }
        try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
                const imageType = item.types.find(t => t.startsWith('image/'));
                if (!imageType) continue;
                const blob = await item.getType(imageType);
                const rawDataUrl = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = reject;
                    reader.readAsDataURL(blob);
                });
                const dataUrl = await this.compressImageDataUrl(rawDataUrl);
                // Into the node itself (its text kept), never a new child.
                this.setNodePhotoKeepText(d, dataUrl);
                this.showNotification('Photo added to node.');
                return;
            }
            this.showNotification('No image found on the clipboard - copy an image first.');
        } catch (err) {
            console.error('Clipboard photo capture failed:', err);
            this.showNotification('Couldn\'t read an image from the clipboard (browser may need permission).');
        }
    }

    // Opens the full-screen drawing overlay for a brand new drawing, to be inserted
    // at wherever the cursor last was in the notes textarea. Captured now (not
    // re-derived at save time, once the drawing overlay - and, on desktop, its own
    // focus - has taken over the screen) so it still lands in the editor/tab this
    // was actually triggered from.
    startNewNotesDrawing() {
        this._notesDrawingInsertTarget = this.getActiveNotesTarget();
        this.openDrawingOverlay(null);
    }

    // Opens the full-screen drawing overlay pre-loaded with an existing drawing.
    editNotesDrawing(id) {
        this.openDrawingOverlay(id);
    }

    // Lets the person drag the handle above the Notes strip to resize it vertically,
    // same drag-and-persist pattern as the panel's own width handle.
    setupNotesResizeHandle() {
        if (!this.notesResizeHandle || !this.notesPanelBody) return;

        let dragging = false;
        let startY = 0;
        let startHeight = 0;

        // #notes-panel-body is rendered at `zoom: var(--panel-zoom)` (see the Notes
        // panel's +/- zoom controls), which getBoundingClientRect() reports AFTER
        // scaling AND includes this element's own padding (content-box style.height
        // does not) - so re-deriving the drag's starting height from the rect (even
        // after dividing out the zoom) came out padding-taller than the real logical
        // height, and the very first onMove - even with ~0 mouse movement yet -
        // jumped the panel to that inflated size. this._notesPanelHeight is already
        // the correct logical height (it's exactly what gets written to style.height
        // elsewhere), so use it directly instead of reading the rect at all. Only
        // the mouse-movement delta itself (real, un-zoomed screen pixels, since the
        // handle isn't inside a zoomed element) needs converting to logical pixels.
        const currentPanelZoom = () => (typeof this.panelZoom === 'number' && this.panelZoom > 0) ? this.panelZoom : 1;

        const onMove = (clientY) => {
            if (!dragging) return;
            // Dragging up (clientY decreasing) should grow the notes strip, since it's
            // pinned to the bottom of the panel.
            const delta = (startY - clientY) / currentPanelZoom();
            const panelHeight = this.reflectionPanel.getBoundingClientRect().height || window.innerHeight;
            const maxHeight = Math.max(120, panelHeight - 120);
            const newHeight = Math.max(80, Math.min(startHeight + delta, maxHeight));
            this._notesPanelHeight = newHeight;
            this.notesPanelBody.style.height = newHeight + 'px';
        };
        const onEnd = () => {
            if (!dragging) return;
            dragging = false;
            document.body.style.userSelect = '';
            localStorage.setItem('notes-panel-height', String(this._notesPanelHeight));
        };

        this.notesResizeHandle.addEventListener('mousedown', (e) => {
            dragging = true;
            startY = e.clientY;
            startHeight = this._notesPanelHeight;
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => onMove(e.clientY));
        window.addEventListener('mouseup', onEnd);
        this.notesResizeHandle.addEventListener('touchstart', (e) => {
            dragging = true;
            startY = e.touches[0].clientY;
            startHeight = this._notesPanelHeight;
        }, { passive: true });
        window.addEventListener('touchmove', (e) => {
            if (!dragging) return;
            // Must be a non-passive listener so preventDefault can actually stop the
            // browser from treating this as a page/panel scroll instead of a resize -
            // without it, the browser decides the gesture type from the very first
            // touchmove's direction, and a downward drag (unlike an upward one) was
            // getting claimed as a native scroll before this handler ever got to act,
            // which is why only "drag up first" reliably worked.
            e.preventDefault();
            onMove(e.touches[0].clientY);
        }, { passive: false });
        window.addEventListener('touchend', onEnd);
    }

    // ===================== Notes full screen + split panes =====================
    // Desktop-only distraction-free view of Notes: the same tab bar's worth of
    // documents (global + this flowchart's own), but each pane is independently
    // splittable (row or column) into more panes, each with its own tab selector and
    // its own CKEditor instance - a small binary tree (this._notesPaneTree) of
    // {type:'split', direction, children:[...]} / {type:'leaf', paneId, scope, tabId}
    // nodes, rebuilt into nested flex containers on every change. The tree starts
    // fresh (a single pane showing whatever the embedded editor was showing) each
    // time full screen opens; it isn't persisted across sessions.
    setupNotesFullscreen() {
        this.notesFullscreenOverlay = document.getElementById('notes-fullscreen-overlay');
        this.notesFullscreenBody = document.getElementById('notes-fullscreen-body');
        const closeBtn = document.getElementById('notes-fullscreen-close-btn');
        if (closeBtn) closeBtn.addEventListener('click', () => this.closeNotesFullscreen());
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.notesFullscreenOverlay && this.notesFullscreenOverlay.style.display !== 'none') {
                this.closeNotesFullscreen();
            }
        });
        // One toolbar, built once and left in place for the lifetime of the page -
        // unlike the pane tree itself, it doesn't need rebuilding on every
        // split/merge, since every button already resolves what to act on fresh via
        // getActiveNotesTarget() at click time.
        const header = document.getElementById('notes-fullscreen-header');
        if (header && closeBtn) {
            header.insertBefore(this.buildNotesToolbar(), closeBtn);
        }
        this._notesPaneEditors = new Map(); // paneId -> CKEditor instance
        // Guards against the setData() call in syncNotesPanesShowingTab re-triggering
        // its own change:data listener, which would otherwise try to re-propagate the
        // same content back out to every pane again (and, since setData fires
        // change:data asynchronously-ish per CKEditor's batching, potentially loop).
        this._notesPaneSyncGuard = false;
    }

    nextNotesPaneId() {
        this._notesPaneIdCounter = (this._notesPaneIdCounter || 0) + 1;
        return `pane-${this._notesPaneIdCounter}`;
    }

    saveNotesPaneLayout() {
        try {
            localStorage.setItem('flowchart-notes-pane-layout', JSON.stringify(this._notesPaneTree));
        } catch (err) { /* ignore (e.g. storage quota) */ }
    }

    // Checks a saved pane tree still makes sense to restore - every leaf's
    // (scope, tabId) has to resolve to a tab that still actually exists (a
    // per-flowchart tab from whichever flowchart was open last time stops
    // existing the moment you've switched to a different one), and every split
    // needs exactly two children. Returns null (don't restore anything) rather
    // than a best-effort partial tree if anything about the saved shape is off.
    validateNotesPaneTree(node) {
        if (!node || typeof node !== 'object') return null;
        if (node.type === 'leaf') {
            if (typeof node.paneId !== 'string' || !node.paneId) return null;
            const scope = node.scope === 'global' ? 'global' : 'chart';
            if (scope === 'global' && this.globalNotesHidden()) return null;
            if (!this.getNotesTab(scope, node.tabId)) return null;
            return { type: 'leaf', paneId: node.paneId, scope, tabId: node.tabId };
        }
        if (node.type === 'split') {
            if (!Array.isArray(node.children) || node.children.length !== 2) return null;
            const a = this.validateNotesPaneTree(node.children[0]);
            const b = this.validateNotesPaneTree(node.children[1]);
            if (!a || !b) return null;
            const direction = node.direction === 'column' ? 'column' : 'row';
            const ratio = (typeof node.ratio === 'number' && node.ratio > 0 && node.ratio < 1) ? node.ratio : 0.5;
            return { type: 'split', direction, ratio, children: [a, b] };
        }
        return null;
    }

    // Restores the split layout from last time Full Screen was open, if there's
    // one saved and it still validates - otherwise returns null and
    // openNotesFullscreen falls back to a single fresh pane, same as before this
    // existed.
    loadNotesPaneLayout() {
        const raw = this.loadJSONFromStorage('flowchart-notes-pane-layout', null);
        const validated = raw ? this.validateNotesPaneTree(raw) : null;
        if (!validated) return null;
        // Bump the id counter past anything already used in the restored tree,
        // so a pane split off after restoring never collides with one of these.
        let maxNum = 0;
        const scan = (node) => {
            if (node.type === 'leaf') {
                const m = /^pane-(\d+)$/.exec(node.paneId);
                if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
            } else {
                node.children.forEach(scan);
            }
        };
        scan(validated);
        this._notesPaneIdCounter = Math.max(this._notesPaneIdCounter || 0, maxNum);
        return validated;
    }

    openNotesFullscreen() {
        if (!this.notesFullscreenOverlay) return;
        this._notesPaneTree = this.loadNotesPaneLayout() || {
            type: 'leaf',
            paneId: this.nextNotesPaneId(),
            scope: this._activeNotesScope,
            tabId: this.getActiveNotesTabId(this._activeNotesScope)
        };
        // Whichever pane is first in the restored (or fresh) tree starts out
        // "focused" as far as the toolbar's concerned, so it works immediately
        // without requiring an explicit click into a pane first.
        this._activeFullscreenPaneId = this.findFirstNotesLeafPaneId(this._notesPaneTree);
        this.notesFullscreenOverlay.style.display = 'flex';
        this.renderNotesFullscreen();
    }

    closeNotesFullscreen() {
        if (!this.notesFullscreenOverlay) return;
        // Every pane's change:data listener already keeps its tab's .content
        // current on every keystroke (not debounced), but actually *persisting*
        // that to localStorage only happens via autosave(), gated behind
        // CKEditor's FocusTracker noticing a blur - which it debounces, so
        // clicking Exit Full Screen can call editor.destroy() on a pane before
        // that debounced blur callback (and so autosave()) ever runs, silently
        // dropping whatever was typed right before closing. Flushing explicitly
        // here, before any editor is destroyed, closes that gap regardless of
        // the exact blur timing.
        this.autosave();
        this.destroyAllNotesPaneEditors();
        this.notesFullscreenOverlay.style.display = 'none';
        // Whatever was edited in any pane already wrote straight back into the
        // underlying tabs (see createNotesPaneEditor's change:data listener) -
        // re-render the embedded strip so it picks up any change to whichever tab
        // it's showing (via a fresh CKEditor instance, so it reflects the latest
        // content rather than whatever the old instance had cached).
        this.renderNotesPanel();
    }

    destroyAllNotesPaneEditors() {
        clearTimeout(this._notesPaneSyncTimer);
        this._notesPaneEditors.forEach(editor => {
            try { editor.destroy(); } catch (err) { /* ignore */ }
        });
        this._notesPaneEditors.clear();
    }

    // Finds a node in the pane tree by id, along with its parent split node and
    // which child index it occupies there (null parent/index for the root).
    findNotesPaneNode(tree, paneId, parent = null, indexInParent = null) {
        if (tree.type === 'leaf') {
            return tree.paneId === paneId ? { node: tree, parent, indexInParent } : null;
        }
        for (let i = 0; i < tree.children.length; i++) {
            const found = this.findNotesPaneNode(tree.children[i], paneId, tree, i);
            if (found) return found;
        }
        return null;
    }

    splitNotesPane(paneId, direction) {
        const found = this.findNotesPaneNode(this._notesPaneTree, paneId);
        if (!found) return;
        const { node, parent, indexInParent } = found;
        const newLeaf = { type: 'leaf', paneId: this.nextNotesPaneId(), scope: node.scope, tabId: node.tabId };
        const splitNode = { type: 'split', direction, children: [node, newLeaf] };
        if (parent) {
            parent.children[indexInParent] = splitNode;
        } else {
            this._notesPaneTree = splitNode;
        }
        this.renderNotesFullscreen();
        this.saveNotesPaneLayout();
    }

    // Closing a pane merges its space back into its sibling: the parent split node
    // (which only ever has two children) collapses up into whichever sibling is left,
    // recursively, same as removing a node from a binary tree. Disabled (see
    // renderNotesFullscreen) when this pane is the whole tree, since there'd be
    // nothing left to show.
    closeNotesPane(paneId) {
        const found = this.findNotesPaneNode(this._notesPaneTree, paneId);
        if (!found || !found.parent) return;
        const { parent, indexInParent } = found;
        const sibling = parent.children[1 - indexInParent];
        // The parent split node has no paneId of its own to search by, so find
        // whichever slot actually holds it - by reference - and replace just that
        // slot with `sibling`. Checking `parent === this._notesPaneTree` up front
        // handles the root case directly (nothing holds the root itself in a
        // children array to search for); walking `node === this._notesPaneTree` on
        // every recursive call instead (an earlier bug) tested the wrong thing -
        // it happened to give the right answer for a single, unnested split, but
        // collapsed the whole tree to `sibling` for any split found further down
        // (e.g. closing a pane from a second split nested inside the first one
        // discarded the *first* split's other pane too, not just that segment).
        if (parent === this._notesPaneTree) {
            this._notesPaneTree = sibling;
        } else {
            const replaceInTree = (node) => {
                if (node.type !== 'split') return false;
                for (let i = 0; i < node.children.length; i++) {
                    if (node.children[i] === parent) {
                        node.children[i] = sibling;
                        return true;
                    }
                    if (replaceInTree(node.children[i])) return true;
                }
                return false;
            };
            replaceInTree(this._notesPaneTree);
        }
        if (this._activeFullscreenPaneId === paneId) {
            this._activeFullscreenPaneId = this.findFirstNotesLeafPaneId(this._notesPaneTree);
        }
        this.renderNotesFullscreen();
        this.saveNotesPaneLayout();
    }

    findFirstNotesLeafPaneId(tree) {
        return tree.type === 'leaf' ? tree.paneId : this.findFirstNotesLeafPaneId(tree.children[0]);
    }

    switchNotesPaneTab(paneId, scope, tabId) {
        const found = this.findNotesPaneNode(this._notesPaneTree, paneId);
        if (!found) return;
        found.node.scope = scope;
        found.node.tabId = tabId;
        this.renderNotesFullscreen();
        this.saveNotesPaneLayout();
    }

    // Dragging one pane's handle onto another (see buildNotesPaneNode) trades
    // which tab/scope each shows - the two regions themselves (their position and
    // size in the split tree) are untouched, only what's currently displayed in
    // each one swaps, same idea as swapping two open documents between two
    // side-by-side windows.
    swapNotesPanes(paneIdA, paneIdB) {
        const a = this.findNotesPaneNode(this._notesPaneTree, paneIdA);
        const b = this.findNotesPaneNode(this._notesPaneTree, paneIdB);
        if (!a || !b) return;
        const { scope, tabId } = a.node;
        a.node.scope = b.node.scope;
        a.node.tabId = b.node.tabId;
        b.node.scope = scope;
        b.node.tabId = tabId;
        this.renderNotesFullscreen();
        this.saveNotesPaneLayout();
    }

    renderNotesFullscreen() {
        if (!this.notesFullscreenBody) return;
        this.destroyAllNotesPaneEditors();
        this.notesFullscreenBody.innerHTML = '';
        const isRootLeaf = this._notesPaneTree.type === 'leaf';
        this.notesFullscreenBody.appendChild(this.buildNotesPaneNode(this._notesPaneTree, isRootLeaf));
    }

    // Recursively builds either a single pane (leaf) or a nested flex container
    // holding two panes/sub-splits (split). `isOnlyPane` disables the close/merge
    // button on the one remaining pane once everything else has been merged away.
    buildNotesPaneNode(node, isOnlyPane) {
        if (node.type === 'split') {
            const container = document.createElement('div');
            container.className = 'notes-split-container ' + (node.direction === 'row' ? 'notes-split-row' : 'notes-split-column');
            if (typeof node.ratio !== 'number') node.ratio = 0.5;

            const childA = this.buildNotesPaneNode(node.children[0], false);
            const divider = document.createElement('div');
            divider.className = 'notes-split-divider ' + (node.direction === 'row' ? 'notes-split-divider-row' : 'notes-split-divider-column');
            const childB = this.buildNotesPaneNode(node.children[1], false);

            const applyRatio = () => {
                childA.style.flex = `${node.ratio} 1 0%`;
                childB.style.flex = `${1 - node.ratio} 1 0%`;
            };
            applyRatio();
            this.setupNotesSplitDividerDrag(divider, container, node, applyRatio);

            container.appendChild(childA);
            container.appendChild(divider);
            container.appendChild(childB);
            return container;
        }

        const pane = document.createElement('div');
        pane.className = 'notes-pane';
        pane.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            pane.classList.add('notes-pane-drop-target');
        });
        pane.addEventListener('dragleave', () => {
            pane.classList.remove('notes-pane-drop-target');
        });
        pane.addEventListener('drop', (e) => {
            e.preventDefault();
            pane.classList.remove('notes-pane-drop-target');
            const sourcePaneId = e.dataTransfer.getData('text/plain');
            if (sourcePaneId && sourcePaneId !== node.paneId) {
                this.swapNotesPanes(sourcePaneId, node.paneId);
            }
        });

        const header = document.createElement('div');
        header.className = 'notes-pane-header';

        // Dragging this handle onto another pane swaps the two panes' content
        // (which tab/editor each shows) - the two regions themselves (position,
        // size) stay put; only what's currently inside each one trades places.
        // See swapNotesPanes and the pane's own dragover/drop handlers below.
        const dragHandle = document.createElement('button');
        dragHandle.className = 'notes-pane-btn notes-icon-btn notes-pane-drag-handle';
        dragHandle.title = 'Drag onto another pane to swap them';
        dragHandle.setAttribute('aria-label', 'Drag to swap panes');
        dragHandle.innerHTML = NOTES_ICONS.move;
        dragHandle.draggable = true;
        dragHandle.addEventListener('dragstart', (e) => {
            e.dataTransfer.setData('text/plain', node.paneId);
            e.dataTransfer.effectAllowed = 'move';
        });
        header.appendChild(dragHandle);

        const select = document.createElement('select');
        select.className = 'notes-pane-tab-select';
        const buildOptGroup = (label, scope, tabs) => {
            const group = document.createElement('optgroup');
            group.label = label;
            tabs.forEach(tab => {
                const opt = document.createElement('option');
                opt.value = `${scope}:${tab.id}`;
                opt.textContent = tab.name || 'Untitled';
                opt.selected = scope === node.scope && tab.id === node.tabId;
                group.appendChild(opt);
            });
            return group;
        };
        if (!this.globalNotesHidden()) select.appendChild(buildOptGroup('Global', 'global', this.globalNotesTabs));
        select.appendChild(buildOptGroup('This Flowchart', 'chart', this.notesTabs));
        select.addEventListener('change', () => {
            const [scope, tabId] = select.value.split(/:(.+)/);
            this.switchNotesPaneTab(node.paneId, scope, tabId);
        });
        header.appendChild(select);

        const splitRightBtn = document.createElement('button');
        splitRightBtn.className = 'notes-pane-btn notes-icon-btn';
        splitRightBtn.title = 'Split this pane vertically (side by side)';
        splitRightBtn.setAttribute('aria-label', 'Split side by side');
        splitRightBtn.innerHTML = NOTES_ICONS.splitRow;
        splitRightBtn.addEventListener('click', () => this.splitNotesPane(node.paneId, 'row'));
        header.appendChild(splitRightBtn);

        const splitDownBtn = document.createElement('button');
        splitDownBtn.className = 'notes-pane-btn notes-icon-btn';
        splitDownBtn.title = 'Split this pane horizontally (stacked)';
        splitDownBtn.setAttribute('aria-label', 'Split stacked');
        splitDownBtn.innerHTML = NOTES_ICONS.splitColumn;
        splitDownBtn.addEventListener('click', () => this.splitNotesPane(node.paneId, 'column'));
        header.appendChild(splitDownBtn);

        if (!isOnlyPane) {
            const closeBtn = document.createElement('button');
            closeBtn.className = 'notes-pane-btn notes-icon-btn';
            closeBtn.title = 'Close this pane (merge back into the other one)';
            closeBtn.setAttribute('aria-label', 'Close pane');
            closeBtn.innerHTML = NOTES_ICONS.close;
            closeBtn.addEventListener('click', () => this.closeNotesPane(node.paneId));
            header.appendChild(closeBtn);
        }

        pane.appendChild(header);

        const editorWrap = document.createElement('div');
        editorWrap.className = 'notes-pane-editor-wrap notes-editor-wrap-el';
        const editorEl = document.createElement('div');
        editorWrap.appendChild(editorEl);
        pane.appendChild(editorWrap);

        this.createNotesPaneEditor(node, editorEl);

        return pane;
    }

    // Lets the person drag the divider between two split panes to resize them -
    // updates node.ratio (persisted on the pane tree, same as its scope/tabId) and
    // applies it straight to the two panes' flex-basis live, without going through
    // a full renderNotesFullscreen - that would tear down and recreate both panes'
    // CKEditor instances on every mousemove, which is both wasteful and would keep
    // stealing focus away from whichever pane you're mid-drag over.
    setupNotesSplitDividerDrag(divider, container, node, applyRatio) {
        let dragging = false;
        const onMouseMove = (e) => {
            if (!dragging) return;
            const rect = container.getBoundingClientRect();
            const raw = node.direction === 'row'
                ? (e.clientX - rect.left) / rect.width
                : (e.clientY - rect.top) / rect.height;
            node.ratio = Math.min(0.85, Math.max(0.15, raw));
            applyRatio();
        };
        const onMouseUp = () => {
            if (!dragging) return;
            dragging = false;
            divider.classList.remove('notes-split-divider-active');
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            this.saveNotesPaneLayout();
        };
        divider.addEventListener('mousedown', (e) => {
            e.preventDefault();
            dragging = true;
            divider.classList.add('notes-split-divider-active');
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);
        });
    }

    // One CKEditor instance per pane, bound to whichever tab that pane's selector
    // picked - independent of the single embedded editor and of every other pane,
    // including another pane left open on the very same tab (each keeps its own
    // in-editor state; the underlying tab content only actually reconciles the next
    // time each is rendered fresh, e.g. after switching a pane's tab or reopening
    // full screen).
    //
    // Deliberately plainer than the embedded editor: no image/drawing paste
    // handling of its own, since handleNotesPaste writes through whichever tab is
    // active *globally*, not necessarily this pane's - wiring it in here would
    // silently paste an image into the wrong tab (or the wrong flowchart
    // entirely, for a global tab) whenever a pane's tab differs from the active
    // one. Insert Drawing itself still works from a pane via the relocated
    // toolbar (see buildNotesToolbar/getActiveNotesTarget), since that already
    // resolves the correct focused-pane target rather than assuming the embedded
    // editor. A tab's existing [[image:id]]/[[drawing:id]] markers still display
    // as plain text in a pane, just not as the clickable media strip the embedded
    // view renders below itself.
    createNotesPaneEditor(node, editorEl) {
        if (!window.CKEDITOR) {
            editorEl.textContent = 'Notes editor failed to load - check your connection and reload.';
            return;
        }
        const tab = this.getNotesTabsList(node.scope).find(t => t.id === node.tabId);
        if (!tab) return;
        const { DecoupledEditor, Essentials, Paragraph, Heading, List, TodoList, Highlight } = window.CKEDITOR;
        DecoupledEditor.create(editorEl, {
            licenseKey: 'GPL',
            plugins: [Essentials, Paragraph, Heading, List, TodoList, Highlight, window.CKEDITOR.FindAndReplaceEditing, ...(window.CKEDITOR.HorizontalLine ? [window.CKEDITOR.HorizontalLine] : []), this.getNoteMediaMarkerPlugin(), this.getNoteTitleFoldPlugin(), this.getNoteStampPlugin(), ...this.getNoteTablePlugins()].filter(Boolean),
            // The little toolbar over a table (rows, columns, merge cells, cell colours).
            table: { contentToolbar: ['tableRow', 'tableColumn', 'mergeTableCells', 'tableCellProperties'] },
            noteMediaMarkerApp: this,
            heading: {
                options: [
                    { model: 'paragraph', title: 'Paragraph', class: 'ck-heading_paragraph' },
                    { model: 'heading4', view: 'h4', title: 'Title', class: 'ck-heading_heading4' },
                    { model: 'heading5', view: 'h5', title: 'Subheading', class: 'ck-heading_heading5' },
                    { model: 'heading6', view: 'h6', title: 'Minor heading', class: 'ck-heading_heading6' },
                ],
            },
            highlight: {
                options: [
                    ...NOTES_HIGHLIGHT_COLORS.map(c => ({ model: c.model, class: c.cls, title: c.title, color: c.color, type: 'marker' })),
                ],
            },
            noteTab: { scope: node.scope, tabId: node.tabId },
            initialData: tab.content || '<p></p>',
        }).then((editor) => {
            // The pane could have been closed/rebuilt (e.g. the whole tree re-rendered
            // from another pane's action) before this promise resolved - don't hang
            // onto or mutate anything if so.
            if (!this._notesPaneEditors || !this.findNotesPaneNode(this._notesPaneTree, node.paneId)) {
                try { editor.destroy(); } catch (err) { /* ignore */ }
                return;
            }
            this._notesPaneEditors.set(node.paneId, editor);
            // See renderNotesPanel's own editor.notesApp assignment - same reason.
            editor.notesApp = this;
            this.installNotesBackspaceDedent(editor);
            // Mirrors renderNotesPanel's own clipboardInput listener (see there for
            // why only image data is intercepted) - a full-screen pane never had
            // one of its own, so pasting an image into one fell straight through to
            // CKEditor's default handling, which quietly drops it (no Image plugin
            // is loaded). insertNotesMediaMarker (called from inside
            // handleNotesPaste, after the image finishes loading) targets
            // _notesDrawingInsertTarget when set, so pin it to this exact pane
            // first - otherwise it would fall back to getActiveNotesTarget() and
            // could land in whichever pane was merely focused last.
            editor.editing.view.document.on('clipboardInput', (evt, data) => {
                this._notesDrawingInsertTarget = { editor, scope: node.scope, tabId: node.tabId };
                if (this.handleNotesPaste(data.dataTransfer, node.scope)) {
                    evt.stop();
                } else {
                    this._notesDrawingInsertTarget = null;
                }
            });
            editor.model.document.on('change:data', () => {
                // A setData() call from syncNotesPanesShowingTab below (propagating
                // some OTHER pane's edit into this one) fires this same event -
                // bail out rather than writing our own already-current content back
                // and re-propagating it to every pane all over again.
                if (this._notesPaneSyncGuard) return;
                const newContent = editor.getData();
                const liveTab = this.getNotesTabsList(node.scope).find(t => t.id === node.tabId);
                if (liveTab) liveTab.content = newContent;
                this._pendingNotesSave = true;
                this.scheduleNotesAutosave();
                this.syncNotesPanesShowingTab(node.scope, node.tabId, newContent, node.paneId);
            });
            editor._noteTabRef = { scope: node.scope, tabId: node.tabId };
            this.wireNotesEditorFeedback(editor, false);
            editor.ui.focusTracker.on('change:isFocused', (evt, name, isFocused) => {
                if (isFocused) {
                    // The relocated toolbar (see buildNotesToolbar) acts on whichever
                    // pane was last focused - this is the only place that changes.
                    this._activeFullscreenPaneId = node.paneId;
                } else if (this._pendingNotesSave) {
                    this._pendingNotesSave = false;
                    this.autosave();
                }
            });
        }).catch((err) => {
            console.error('Failed to create a Notes pane editor:', err);
            editorEl.textContent = 'Notes editor failed to load - check your connection and reload.';
        });
    }

    // Pushes one pane's just-typed content live into every OTHER open pane showing
    // the same (scope, tabId) - two panes split side by side on the very same tab
    // would otherwise only reconcile the next time each got torn down and rebuilt
    // (switching a pane's own tab, or reopening full screen), which reads as the
    // other pane silently ignoring what you just typed.
    // Debounced rather than run straight off every keystroke - editor.setData() on
    // a sibling pane fully re-parses and re-renders its whole document, and doing
    // that after every single character while actively typing (with several panes
    // open on the same tab, several times over) is what was making typing feel
    // laggy the more panes were open. Waiting for a short pause in typing keeps
    // the sync still near-instant in practice while keeping it off the hot path
    // of every individual keystroke.
    syncNotesPanesShowingTab(scope, tabId, content, exceptPaneId) {
        clearTimeout(this._notesPaneSyncTimer);
        this._notesPaneSyncTimer = setTimeout(() => {
            if (!this._notesPaneEditors || !this._notesPaneTree) return;
            this._notesPaneEditors.forEach((editor, paneId) => {
                if (paneId === exceptPaneId) return;
                const found = this.findNotesPaneNode(this._notesPaneTree, paneId);
                if (!found || found.node.scope !== scope || found.node.tabId !== tabId) return;
                if (editor.getData() === content) return;
                this._notesPaneSyncGuard = true;
                try {
                    editor.setData(content);
                } finally {
                    this._notesPaneSyncGuard = false;
                }
            });
        }, 300);
    }

    // ===================== Drawing overlay (Notes drawings) =====================
    // A full-screen canvas editor opened from the Notes panel. Its interaction model
    // mirrors a "precision drawing" pattern from apps like Android's Notes: a
    // draggable handle (with a crosshair, shown only while just repositioning it)
    // lets you see exactly where you're about to act despite your finger covering
    // the screen, and a separate toggle button arms the *next* drag of that handle
    // to actually draw with the current tool - releasing the drag both finishes that
    // one stroke/shape and disarms back to plain repositioning, so drawing is always
    // a single deliberate motion rather than an ambiguous free-touch gesture.
    setupDrawingOverlay() {
        this.drawingOverlay = document.getElementById('drawing-overlay');
        this.drawingCanvas = document.getElementById('drawing-canvas');
        this.drawingCanvasWrap = document.getElementById('drawing-canvas-wrap');
        this.drawingHandle = document.getElementById('drawing-handle');
        this.drawingToggleBtn = document.getElementById('drawing-toggle-btn');
        this.drawingBrushPreview = document.getElementById('drawing-brush-preview');
        if (!this.drawingOverlay || !this.drawingCanvas) return;

        const ctx = this.drawingCanvas.getContext('2d');
        this._drawingCtx = ctx;

        const state = {
            tool: 'brush',
            color: '#000000',
            width: 4,
            eraserWidth: 24,
            editingId: null,
            // Set when the drawing overlay was opened for a specific node (the 🎨
            // radial button) rather than a Notes drawing - see openDrawingOverlay/
            // closeDrawingOverlay.
            nodeTarget: null,
            // True only while the enable-drawing button is physically held down -
            // drawing is gated on this the whole time, not a one-shot "armed" flag
            // consumed by a single stroke.
            holding: false,
            drawing: false,
            path: null,           // brush/eraser: array of {x,y} points
            startPoint: null,     // line/rect/ellipse/text: canvas-space start point
            beforeSnapshot: null, // ImageData captured right before the in-progress action
            undoStack: [],
            redoStack: [],
            scale: 1,
            panX: 0,
            panY: 0,
            handleX: 0,
            handleY: 0
        };
        this._drawingState = state;

        const clampScale = s => Math.max(0.3, Math.min(6, s));

        // How far up-and-left of the handle's center the pen/eraser size-indicator
        // (and the actual point drawing happens at) sits. Shared by
        // updateSizeIndicator and toCrosshairCanvasPoint below so they always agree
        // on exactly the same point.
        const PEN_CIRCLE_OFFSET = 55;

        // Which width applies right now - brush/shape tools use one slider, the
        // eraser has its own separate one (erasing usually wants a bigger area than
        // a fine brush stroke, so sharing one slider was awkward).
        const activeWidth = () => (state.tool === 'eraser' ? state.eraserWidth : state.width);

        // Resizes/repositions the size-indicator circle to match the active tool's
        // width (scaled to match the current canvas zoom, so it always reflects how
        // big the stroke will actually look) and keeps it centered on the exact point
        // toCrosshairCanvasPoint draws at, regardless of diameter.
        const updateSizeIndicator = () => {
            const diameter = Math.max(4, activeWidth() * state.scale * (state.fitScale || 1));
            const indicator = document.getElementById('drawing-size-indicator');
            if (!indicator) return;
            indicator.style.width = diameter + 'px';
            indicator.style.height = diameter + 'px';
            // Center the circle on the same point PEN_CIRCLE_OFFSET up-and-left of
            // the handle's own center that toCrosshairCanvasPoint uses (see there for
            // the math) - the handle's own top-left corner is local (0,0), its center
            // is (23,23), so the target point is local (23-PEN_CIRCLE_OFFSET,
            // 23-PEN_CIRCLE_OFFSET); offsetting by half the circle's own diameter
            // keeps it centered there rather than anchored by its corner.
            const offset = (23 - PEN_CIRCLE_OFFSET) - diameter / 2;
            indicator.style.left = offset + 'px';
            indicator.style.top = offset + 'px';
        };

        // Desktop draws directly under the mouse with no handle/toggle
        // indirection (see the pointerdown handler on drawingCanvasWrap below) -
        // this preview circle takes the size-indicator's place, following the
        // cursor and sized to match the active tool's width exactly the same way
        // updateSizeIndicator does for the handle.
        const isDesktopWidth = () => !window.matchMedia('(max-width: 600px)').matches;
        let lastDesktopMouseClient = null;
        const updateBrushPreview = (clientX, clientY) => {
            if (!this.drawingBrushPreview) return;
            if (clientX === undefined) {
                if (!lastDesktopMouseClient) return;
                ({ x: clientX, y: clientY } = lastDesktopMouseClient);
            } else {
                lastDesktopMouseClient = { x: clientX, y: clientY };
            }
            if (!isDesktopWidth()) {
                this.drawingBrushPreview.style.display = 'none';
                return;
            }
            const diameter = Math.max(4, activeWidth() * state.scale * (state.fitScale || 1));
            this.drawingBrushPreview.style.width = diameter + 'px';
            this.drawingBrushPreview.style.height = diameter + 'px';
            this.drawingBrushPreview.style.left = clientX + 'px';
            this.drawingBrushPreview.style.top = clientY + 'px';
            this.drawingBrushPreview.style.display = 'block';
        };
        const hideBrushPreview = () => {
            lastDesktopMouseClient = null;
            if (this.drawingBrushPreview) this.drawingBrushPreview.style.display = 'none';
        };

        const applyPanZoom = () => {
            this.drawingCanvasWrap.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.scale})`;
            updateSizeIndicator();
        };

        const positionHandleGroup = (x, y) => {
            state.handleX = x;
            state.handleY = y;
            this.drawingHandle.style.left = x + 'px';
            this.drawingHandle.style.top = y + 'px';
            // The enable-drawing button is static (bottom-left, fixed via CSS) and no
            // longer follows the handle around - it stays put so it's always at a
            // known, reachable spot regardless of where the drawing point currently is.
        };

        // Where the handle's own circle center currently is, in *client* (viewport)
        // coordinates - used to start a draw action from the handle's actual tracked
        // position rather than the raw pointerdown coordinates, which can land
        // anywhere within the handle's hit area, not necessarily its exact center.
        // Without this, the stroke could start at a slightly different point than
        // where the indicator circle is actually shown, reading as a small "jump".
        const getHandleClientPoint = () => {
            const overlayRect = this.drawingOverlay.getBoundingClientRect();
            return { x: overlayRect.left + state.handleX, y: overlayRect.top + state.handleY };
        };

        // Converts a client (viewport) point into the canvas's own pixel space,
        // accounting for the pan/zoom transform and any canvas-vs-display size
        // mismatch, by reading back the actually-rendered bounding box - this way it
        // stays correct regardless of how the transform is implemented.
        const toCanvasPoint = (clientX, clientY) => {
            const rect = this.drawingCanvas.getBoundingClientRect();
            const scaleX = this.drawingCanvas.width / rect.width;
            const scaleY = this.drawingCanvas.height / rect.height;
            return { x: (clientX - rect.left) * scaleX, y: (clientY - rect.top) * scaleY };
        };

        // The handle's pointer-tracked position (e.clientX/Y while dragging it) is
        // its own *center* - but the pen/eraser size-indicator circle sits
        // PEN_CIRCLE_OFFSET up-and-left of that (see updateSizeIndicator), and
        // that's where drawing should actually happen, so the person can see the
        // exact point and size being drawn with instead of it being hidden under
        // their finger/the handle itself. Used for every actual draw action;
        // positionHandleGroup (which just moves the handle/toggle group around)
        // intentionally still uses the raw pointer position, not this.
        const toCrosshairCanvasPoint = (clientX, clientY) =>
            toCanvasPoint(clientX - PEN_CIRCLE_OFFSET, clientY - PEN_CIRCLE_OFFSET);

        const pushUndoSnapshot = () => {
            state.undoStack.push(ctx.getImageData(0, 0, this.drawingCanvas.width, this.drawingCanvas.height));
            if (state.undoStack.length > 40) state.undoStack.shift();
            state.redoStack = [];
        };

        const setTool = (tool) => {
            state.tool = tool;
            document.querySelectorAll('.drawing-tool-btn[data-tool]').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.tool === tool);
            });
            updateSizeIndicator();
            updateBrushPreview();
        };

        // Assigned as early as possible (before any of the listener wiring below,
        // which touches more elements and is more likely to hit something
        // unexpected) - openDrawingOverlay only needs positionHandleGroup to work,
        // and if some later, non-essential wiring throws, this still lets the handle
        // itself show up rather than silently leaving it undefined and invisible.
        this._drawingHelpers = { toCanvasPoint, toCrosshairCanvasPoint, positionHandleGroup, applyPanZoom, pushUndoSnapshot, setTool, updateSizeIndicator };

        try {

        document.querySelectorAll('.drawing-tool-btn[data-tool]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (btn.dataset.tool === 'text') {
                    setTool('text');
                    // Ask for the text first, then stamp it immediately at wherever
                    // the pen (the handle's crosshair point) currently sits - no
                    // press/drag/release needed, since there's nothing to preview
                    // while dragging for a text stamp anyway.
                    const text = window.prompt('Text:', '');
                    if (!text) return;
                    const handlePt = getHandleClientPoint();
                    const pt = toCrosshairCanvasPoint(handlePt.x, handlePt.y);
                    pushUndoSnapshot();
                    ctx.save();
                    ctx.fillStyle = state.color;
                    ctx.font = `${Math.max(14, state.width * 6)}px sans-serif`;
                    ctx.textBaseline = 'top';
                    ctx.fillText(text, pt.x, pt.y);
                    ctx.restore();
                    return;
                }
                setTool(btn.dataset.tool);
            });
        });
        setTool('brush');

        const colorInput = document.getElementById('drawing-color');
        const widthInput = document.getElementById('drawing-width');
        const eraserWidthInput = document.getElementById('drawing-eraser-width');
        if (colorInput) colorInput.addEventListener('input', () => { state.color = colorInput.value; });

        // One-tap preset colors directly in the toolbar - the native <input type="color">
        // picker is still there for anything custom, but common colors shouldn't need
        // opening a whole separate picker dialog every time.
        const swatchWrap = document.getElementById('drawing-color-swatches');
        if (swatchWrap) {
            const presetColors = ['#000000', '#ffffff', '#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#0074d9', '#af52de'];
            presetColors.forEach(hex => {
                const swatch = document.createElement('button');
                swatch.type = 'button';
                swatch.title = hex;
                swatch.style.cssText = `width:22px; height:22px; border-radius:5px; padding:0; cursor:pointer; background:${hex}; border:1.5px solid rgba(255,255,255,0.6);`;
                swatch.addEventListener('click', () => {
                    state.color = hex;
                    if (colorInput) colorInput.value = hex;
                });
                swatchWrap.appendChild(swatch);
            });
        }

        if (widthInput) widthInput.addEventListener('input', () => {
            state.width = parseInt(widthInput.value, 10) || 1;
            updateSizeIndicator();
            updateBrushPreview();
        });
        if (eraserWidthInput) eraserWidthInput.addEventListener('input', () => {
            state.eraserWidth = parseInt(eraserWidthInput.value, 10) || 1;
            updateSizeIndicator();
            updateBrushPreview();
        });

        const restoreSnapshot = (imgData) => {
            ctx.putImageData(imgData, 0, 0);
        };

        document.getElementById('drawing-undo-btn').addEventListener('click', () => {
            if (state.undoStack.length === 0) return;
            state.redoStack.push(ctx.getImageData(0, 0, this.drawingCanvas.width, this.drawingCanvas.height));
            restoreSnapshot(state.undoStack.pop());
        });
        document.getElementById('drawing-redo-btn').addEventListener('click', () => {
            if (state.redoStack.length === 0) return;
            state.undoStack.push(ctx.getImageData(0, 0, this.drawingCanvas.width, this.drawingCanvas.height));
            restoreSnapshot(state.redoStack.pop());
        });

        document.getElementById('drawing-cancel-btn').addEventListener('click', () => this.closeDrawingOverlay(false));
        document.getElementById('drawing-done-btn').addEventListener('click', () => this.closeDrawingOverlay(true));
        document.getElementById('drawing-delete-btn').addEventListener('click', () => this.deleteCurrentDrawing());

        // ---- Toggle button: drawing only happens while this is physically held
        // down. Pressing it also starts a stroke right away at wherever the handle's
        // crosshair currently sits (so a press-and-release with no handle movement
        // still draws a dot/mark there), and releasing it always finalizes whatever
        // stroke was in progress, even if the handle itself isn't the one that
        // triggered the release. ----
        let toggleBtnPointerId = null;
        this.drawingToggleBtn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleBtnPointerId = e.pointerId;
            this.drawingToggleBtn.setPointerCapture(toggleBtnPointerId);
            state.holding = true;
            this.drawingHandle.classList.add('armed');
            this.drawingToggleBtn.classList.add('armed');
            const handlePt = getHandleClientPoint();
            beginDrawAction(toCrosshairCanvasPoint(handlePt.x, handlePt.y));
        });
        const finishToggleBtnPointer = (e) => {
            if (e.pointerId !== toggleBtnPointerId) return;
            toggleBtnPointerId = null;
            state.holding = false;
            this.drawingHandle.classList.remove('armed');
            this.drawingToggleBtn.classList.remove('armed');
            if (state.drawing) {
                const handlePt = getHandleClientPoint();
                endDrawAction(toCrosshairCanvasPoint(handlePt.x, handlePt.y));
            }
        };
        this.drawingToggleBtn.addEventListener('pointerup', finishToggleBtnPointer);
        this.drawingToggleBtn.addEventListener('pointercancel', finishToggleBtnPointer);

        // ---- Handle: always draggable to reposition the pen; while the toggle
        // button above is held down, moving it also draws. ----
        let handlePointerId = null;
        // The offset between where the pointer actually grabbed the handle and the
        // handle's own center at that moment - without tracking this, moving the
        // pointer even slightly after an off-center grab snaps the handle's center
        // straight to the pointer position, causing a visible jump equal to however
        // far off-center the initial press was. Preserving this offset throughout the
        // drag keeps the handle (and the crosshair/draw point derived from it)
        // moving smoothly by the same delta the pointer moves, instead of snapping.
        let grabOffsetX = 0;
        let grabOffsetY = 0;

        const beginDrawAction = (canvasPt) => {
            if (state.tool === 'text') return; // handled instantly via the T button now
            state.drawing = true;
            state.beforeSnapshot = ctx.getImageData(0, 0, this.drawingCanvas.width, this.drawingCanvas.height);
            if (state.tool === 'brush' || state.tool === 'eraser') {
                state.path = [canvasPt];
                ctx.save();
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.lineWidth = activeWidth();
                if (state.tool === 'eraser') {
                    ctx.globalCompositeOperation = 'destination-out';
                    ctx.strokeStyle = 'rgba(0,0,0,1)';
                } else {
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.strokeStyle = state.color;
                }
                ctx.beginPath();
                ctx.moveTo(canvasPt.x, canvasPt.y);
            } else {
                state.startPoint = canvasPt;
            }
        };

        const continueDrawAction = (canvasPt) => {
            if (state.tool === 'brush' || state.tool === 'eraser') {
                state.path.push(canvasPt);
                ctx.lineTo(canvasPt.x, canvasPt.y);
                ctx.stroke();
            } else if (state.tool === 'line' || state.tool === 'rect' || state.tool === 'ellipse') {
                restoreSnapshot(state.beforeSnapshot);
                ctx.save();
                ctx.strokeStyle = state.color;
                ctx.lineWidth = state.width;
                ctx.lineCap = 'round';
                const { x: x0, y: y0 } = state.startPoint;
                const { x: x1, y: y1 } = canvasPt;
                ctx.beginPath();
                if (state.tool === 'line') {
                    ctx.moveTo(x0, y0);
                    ctx.lineTo(x1, y1);
                } else if (state.tool === 'rect') {
                    ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
                } else {
                    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
                    const rx = Math.abs(x1 - x0) / 2, ry = Math.abs(y1 - y0) / 2;
                    ctx.ellipse(cx, cy, Math.max(rx, 0.01), Math.max(ry, 0.01), 0, 0, Math.PI * 2);
                }
                ctx.stroke();
                ctx.restore();
            }
            // Text tool has no live preview - it's stamped once on release.
        };

        const endDrawAction = (canvasPt) => {
            if (state.tool === 'brush' || state.tool === 'eraser') {
                ctx.restore();
            }
            // Text is stamped instantly via the T button now (see the tool-button
            // click handler above), not through a handle press/drag/release, so
            // there's nothing left to finalize here for it.
            // beforeSnapshot already captures the pre-action state - commit it to the
            // undo stack now that the action is finished.
            state.undoStack.push(state.beforeSnapshot);
            if (state.undoStack.length > 40) state.undoStack.shift();
            state.redoStack = [];
            state.beforeSnapshot = null;
            state.drawing = false;
        };

        this.drawingHandle.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handlePointerId = e.pointerId;
            this.drawingHandle.setPointerCapture(handlePointerId);
            const handlePt = getHandleClientPoint();
            grabOffsetX = e.clientX - handlePt.x;
            grabOffsetY = e.clientY - handlePt.y;
            if (state.holding && !state.drawing) {
                // Start from the handle's tracked center (see getHandleClientPoint),
                // not the raw click point - keeps the stroke's start exactly where
                // the indicator circle is actually displayed, no matter where within
                // the handle's hit area the person happened to press down.
                beginDrawAction(toCrosshairCanvasPoint(handlePt.x, handlePt.y));
            }
        });
        this.drawingHandle.addEventListener('pointermove', (e) => {
            if (e.pointerId !== handlePointerId) return;
            // Subtract the grab offset captured on pointerdown so the handle's
            // center moves by the same delta as the pointer, rather than snapping
            // to sit directly under it.
            const centerClientX = e.clientX - grabOffsetX;
            const centerClientY = e.clientY - grabOffsetY;
            const canvasPt = toCrosshairCanvasPoint(centerClientX, centerClientY);
            if (state.holding) {
                // Covers both the common case (already drawing, just continue) and
                // the toggle button having been pressed *after* this drag already
                // started (nothing was drawing yet, so start now instead).
                if (state.drawing) {
                    continueDrawAction(canvasPt);
                } else {
                    beginDrawAction(canvasPt);
                }
            } else if (state.drawing) {
                // The button was released mid-drag - stop right where we are rather
                // than continuing to draw with nothing held down.
                endDrawAction(canvasPt);
            }
            // The handle still visually follows the finger/cursor regardless of
            // whether it's currently drawing.
            positionHandleGroup(
                centerClientX - this.drawingOverlay.getBoundingClientRect().left,
                centerClientY - this.drawingOverlay.getBoundingClientRect().top
            );
        });
        const finishHandlePointer = (e) => {
            if (e.pointerId !== handlePointerId) return;
            handlePointerId = null;
            if (state.drawing) {
                const centerClientX = e.clientX - grabOffsetX;
                const centerClientY = e.clientY - grabOffsetY;
                endDrawAction(toCrosshairCanvasPoint(centerClientX, centerClientY));
            }
        };
        this.drawingHandle.addEventListener('pointerup', finishHandlePointer);
        this.drawingHandle.addEventListener('pointercancel', finishHandlePointer);

        // ---- Desktop: draw directly under the mouse with a plain click-drag,
        // no handle/toggle indirection needed - the whole point of that dance
        // (see the file comment above) is compensating for a covering finger,
        // which a mouse cursor never does. Below 601px width, tapping the
        // canvas instead teleports the handle there, same as always. ----
        let mouseDrawPointerId = null;
        this.drawingCanvasWrap.addEventListener('pointerdown', (e) => {
            if (e.target !== this.drawingCanvas && e.target !== this.drawingCanvasWrap) return;
            e.preventDefault();

            if (isDesktopWidth()) {
                mouseDrawPointerId = e.pointerId;
                this.drawingCanvasWrap.setPointerCapture(mouseDrawPointerId);
                beginDrawAction(toCanvasPoint(e.clientX, e.clientY));
                updateBrushPreview(e.clientX, e.clientY);
                return;
            }

            const overlayRect = this.drawingOverlay.getBoundingClientRect();
            positionHandleGroup(e.clientX - overlayRect.left, e.clientY - overlayRect.top);
            // Hand this pointer off to the same tracking the handle's own drag uses -
            // pointer capture redirects this pointer's future move/up events to fire
            // on the handle element itself, so its existing pointermove/pointerup
            // listeners keep the handle (and any armed drawing) following this same
            // finger for the rest of the gesture, exactly as if it had been grabbed
            // there directly. No initial grab offset, since the handle was just
            // teleported to sit exactly under this pointer.
            handlePointerId = e.pointerId;
            grabOffsetX = 0;
            grabOffsetY = 0;
            this.drawingHandle.setPointerCapture(handlePointerId);
            if (state.holding && !state.drawing) {
                const handlePt = getHandleClientPoint();
                beginDrawAction(toCrosshairCanvasPoint(handlePt.x, handlePt.y));
            }
        });
        this.drawingCanvasWrap.addEventListener('pointermove', (e) => {
            if (!isDesktopWidth()) return;
            if (e.pointerId === mouseDrawPointerId) {
                continueDrawAction(toCanvasPoint(e.clientX, e.clientY));
            }
            // Keep the size-preview circle following the cursor regardless of
            // whether a stroke is actively in progress, same as any paint app's
            // brush cursor.
            updateBrushPreview(e.clientX, e.clientY);
        });
        const finishMouseDraw = (e) => {
            if (e.pointerId !== mouseDrawPointerId) return;
            mouseDrawPointerId = null;
            endDrawAction(toCanvasPoint(e.clientX, e.clientY));
        };
        this.drawingCanvasWrap.addEventListener('pointerup', finishMouseDraw);
        this.drawingCanvasWrap.addEventListener('pointercancel', finishMouseDraw);
        this.drawingCanvasWrap.addEventListener('pointerleave', hideBrushPreview);

        // Safari fires its own proprietary gesture events (gesturestart/change/end)
        // to drive native pinch-to-zoom, and doesn't reliably respect touch-action:
        // none for that specific gesture on older iOS versions - so even with the
        // touchstart-based pinch guard above, a genuine two-finger touch (holding
        // the enable-drawing button + dragging the pen handle) could still get
        // hijacked into zooming the whole page rather than drawing. Unconditionally
        // blocking these while the overlay is open closes that gap.
        ['gesturestart', 'gesturechange', 'gestureend'].forEach(evt => {
            this.drawingOverlay.addEventListener(evt, (e) => e.preventDefault());
        });

        // ---- Two-finger pan + pinch zoom on the canvas area ----
        let pinch = null;
        // Hold-to-draw is itself a two-touch gesture on touchscreens (one finger
        // holding the enable-drawing button, a second dragging the pen handle) -
        // without this check, that gets misread as an attempt to pinch-zoom the
        // canvas instead of actually drawing.
        const isDrawingControlTouch = (touch) => {
            const t = touch && touch.target;
            return Boolean(t && (this.drawingToggleBtn.contains(t) || this.drawingHandle.contains(t)));
        };
        this.drawingOverlay.addEventListener('touchstart', (e) => {
            if (e.touches.length === 2) {
                const [a, b] = e.touches;
                if (isDrawingControlTouch(a) || isDrawingControlTouch(b)) {
                    pinch = null;
                    return;
                }
                const midX = (a.clientX + b.clientX) / 2;
                const midY = (a.clientY + b.clientY) / 2;
                pinch = {
                    dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
                    startScale: state.scale,
                    // The canvas-wrap-space point currently sitting under the
                    // fingers' midpoint. transform-origin is 0,0 (top-left), so a
                    // scale change alone always expands/contracts everything away
                    // from that corner, not from wherever the fingers actually are -
                    // keeping this exact point anchored under the fingers as they
                    // move is what makes the zoom (and any panning motion) track the
                    // gesture correctly instead of just drifting toward the corner.
                    anchorX: (midX - state.panX) / state.scale,
                    anchorY: (midY - state.panY) / state.scale
                };
            }
        }, { passive: true });
        this.drawingOverlay.addEventListener('touchmove', (e) => {
            if (e.touches.length === 2 && pinch) {
                e.preventDefault();
                const [a, b] = e.touches;
                const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
                const midX = (a.clientX + b.clientX) / 2;
                const midY = (a.clientY + b.clientY) / 2;
                state.scale = clampScale(pinch.startScale * (dist / pinch.dist));
                // Solve for the pan that keeps the anchored point exactly under the
                // fingers' current midpoint - this single formula correctly handles
                // pure pinch (fingers spread, midpoint roughly stationary), pure pan
                // (midpoint moves, spacing roughly stationary), and any combination
                // of the two at once.
                state.panX = midX - pinch.anchorX * state.scale;
                state.panY = midY - pinch.anchorY * state.scale;
                applyPanZoom();
            }
        }, { passive: false });
        this.drawingOverlay.addEventListener('touchend', (e) => {
            if (e.touches.length < 2) pinch = null;
        });
        // Desktop equivalent: mouse wheel zooms, anchored under the cursor rather
        // than the top-left corner, for the same reason as the pinch fix above.
        this.drawingOverlay.addEventListener('wheel', (e) => {
            e.preventDefault();
            const anchorX = (e.clientX - state.panX) / state.scale;
            const anchorY = (e.clientY - state.panY) / state.scale;
            state.scale = clampScale(state.scale * (e.deltaY < 0 ? 1.1 : 0.9));
            state.panX = e.clientX - anchorX * state.scale;
            state.panY = e.clientY - anchorY * state.scale;
            applyPanZoom();
        }, { passive: false });

        } catch (err) {
            // Surfaces the real cause in the console instead of leaving the handle/
            // toggle/crosshair silently un-wired with no clue why.
            console.error('Drawing overlay setup error:', err);
        }
    }

    // Opens the full-screen drawing overlay. Pass an existing drawing id to edit it,
    // or null/undefined to start a brand new blank drawing.
    // existingId: an id into this.notesDrawings, for editing/creating a Notes drawing
    // (unused/null when drawing for a node instead).
    // nodeTarget: a node's raw data object (see the 🎨 radial button) - when set, the
    // finished drawing is saved straight into that node's _nodePhotoUrl on Done
    // instead of into this.notesDrawings.
    openDrawingOverlay(existingId, nodeTarget = null) {
        if (!this.drawingOverlay) return;
        const state = this._drawingState;
        const ctx = this._drawingCtx;
        const canvas = this.drawingCanvas;

        this.drawingOverlay.style.display = 'block';
        // Fixed, device-independent internal resolution - NOT tied to
        // window.innerWidth/innerHeight. Two problems this solves at once:
        // 1. Reopening a drawing on a different-sized screen used to stretch it to
        //    fill whatever the new window's dimensions happened to be, distorting
        //    the whole image. A fixed internal size means the stored pixel grid
        //    never changes shape no matter what device opens it.
        // 2. It keeps the exported PNG's resolution - and so its file size - bounded
        //    and consistent, rather than scaling up (and bloating the base64 that
        //    gets pushed to cloud sync) on a large/high-DPI screen.
        // The on-screen *display* size is fit to the current viewport separately,
        // below, preserving this aspect ratio (letterboxed/centered by the wrap's
        // flex centering) rather than stretching - toCanvasPoint already derives
        // drawing coordinates from canvas.width/height vs. the actual rendered
        // bounding box, so it doesn't need to know the two differ.
        const DRAWING_CANVAS_W = 1600;
        const DRAWING_CANVAS_H = 1000;
        canvas.width = DRAWING_CANVAS_W;
        canvas.height = DRAWING_CANVAS_H;

        // Fit within the viewport, leaving room for the toolbar (top) and the
        // hold-to-draw bar (bottom), preserving aspect ratio.
        const availW = window.innerWidth - 24;
        const availH = window.innerHeight - 140;
        const fitScale = Math.max(0.1, Math.min(availW / DRAWING_CANVAS_W, availH / DRAWING_CANVAS_H));
        canvas.style.width = Math.round(DRAWING_CANVAS_W * fitScale) + 'px';
        canvas.style.height = Math.round(DRAWING_CANVAS_H * fitScale) + 'px';
        // Brush/eraser widths are defined in the canvas's own fixed pixel space
        // (ctx.lineWidth), but the canvas is displayed at fitScale * state.scale
        // relative to that (see updateSizeIndicator) - without dividing back out
        // fitScale here, the on-screen size indicator ignored how much the fixed
        // 1600x1000 canvas was shrunk to fit the viewport, so it never matched the
        // actual rendered stroke size except when fitScale happened to be 1.
        state.fitScale = fitScale;

        // Smooths both scaled image loads (see the letterboxed drawImage below) and
        // the visible on-screen rendering when the display size differs from the
        // canvas's own resolution - actual pen strokes are still drawn at native
        // resolution; this doesn't soften linework, only scaling artifacts.
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        state.scale = 1;
        state.panX = 0;
        state.panY = 0;
        state.undoStack = [];
        state.redoStack = [];
        state.editingId = existingId || null;
        state.nodeTarget = nodeTarget || null;
        this.drawingCanvasWrap.style.transform = 'translate(0px, 0px) scale(1)';
        try {
            this._drawingHelpers.positionHandleGroup(window.innerWidth / 2, window.innerHeight / 2);
        } catch (err) {
            // The handle/toggle already have CSS fallback positions (center of
            // screen) for exactly this case, so a failure here is non-fatal - just
            // surface it rather than leaving the rest of this function to guess.
            console.error('Could not position drawing handle:', err);
        }
        if (this._drawingHelpers.updateSizeIndicator) this._drawingHelpers.updateSizeIndicator();

        // Which store the drawing being edited lives in (chart or global notes).
        state.editingScope = existingId ? this.notesMediaScopeOf('drawing', existingId) : null;
        const existingDrawing = existingId ? this.findNotesMedia('drawing', existingId) : null;
        // A drawing on a node opens for editing too.
        state.editingNodeDrawing = Boolean(nodeTarget && nodeTarget._nodePhotoIsDrawing && nodeTarget._nodePhotoUrl);
        const existingSrc = existingDrawing ? existingDrawing.dataUrl : (state.editingNodeDrawing ? nodeTarget._nodePhotoUrl : null);
        if (existingSrc) {
            const img = new Image();
            img.onload = () => {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                // Fit the loaded image within the fixed canvas preserving its own
                // aspect ratio (letterboxed/centered) rather than stretching it to
                // exactly fill the canvas - matters for drawings saved before this
                // fixed-resolution canvas existed, which may have any aspect ratio.
                // A drawing made bigger (the + on the edges) opens at its own size.
                if (img.width > DRAWING_CANVAS_W || img.height > DRAWING_CANVAS_H) {
                    this.resizeDrawingCanvas(Math.min(4000, Math.max(DRAWING_CANVAS_W, img.width)), Math.min(4000, Math.max(DRAWING_CANVAS_H, img.height)), 0, 0, true);
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                }
                const loadFitScale = Math.min(canvas.width / img.width, canvas.height / img.height);
                const drawW = img.width * loadFitScale;
                const drawH = img.height * loadFitScale;
                const offsetX = (canvas.width - drawW) / 2;
                const offsetY = (canvas.height - drawH) / 2;
                ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
            };
            img.src = existingSrc;
        }
        this.ensureDrawingExtendButtons();
    }

    // The canvas a new size (w x h), what's drawn moved by (dx, dy) - kept unless
    // `blank` - and shown fitted to the screen again.
    resizeDrawingCanvas(w, h, dx, dy, blank) {
        const canvas = this.drawingCanvas;
        const ctx = this._drawingCtx;
        const state = this._drawingState;
        const old = blank ? null : ctx.getImageData(0, 0, canvas.width, canvas.height);
        canvas.width = w;
        canvas.height = h;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        if (old) ctx.putImageData(old, dx, dy);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const fitScale = Math.max(0.05, Math.min((window.innerWidth - 24) / w, (window.innerHeight - 140) / h));
        canvas.style.width = Math.round(w * fitScale) + 'px';
        canvas.style.height = Math.round(h * fitScale) + 'px';
        state.fitScale = fitScale;
        // Earlier steps were the old size: undo starts again from here.
        state.undoStack = [];
        state.redoStack = [];
        if (this._drawingHelpers && this._drawingHelpers.updateSizeIndicator) this._drawingHelpers.updateSizeIndicator();
    }

    // A + on each edge of the drawing screen: the canvas grows that way.
    extendDrawingCanvas(side) {
        const canvas = this.drawingCanvas;
        const STEP = 400;
        const MAX = 4000;
        const w = canvas.width;
        const h = canvas.height;
        const grow = side === 'left' || side === 'right' ? [Math.min(MAX, w + STEP), h] : [w, Math.min(MAX, h + STEP)];
        if (grow[0] === w && grow[1] === h) { this.showNotification('The drawing is as big as it can be.'); return; }
        this.resizeDrawingCanvas(grow[0], grow[1], side === 'left' ? grow[0] - w : 0, side === 'top' ? grow[1] - h : 0);
    }

    ensureDrawingExtendButtons() {
        if (!this.drawingOverlay || this.drawingOverlay.querySelector('.drawing-extend-btn')) return;
        const spots = {
            left: 'left:6px; top:50%; transform:translateY(-50%);',
            right: 'right:6px; top:50%; transform:translateY(-50%);',
            top: 'top:70px; left:50%; transform:translateX(-50%);',
            bottom: 'bottom:78px; left:50%; transform:translateX(-50%);'
        };
        Object.entries(spots).forEach(([side, pos]) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'drawing-extend-btn';
            b.textContent = '+';
            b.title = `Make the drawing bigger to the ${side}`;
            b.style.cssText = `position:absolute; ${pos} z-index:20; width:34px; height:34px; border-radius:50%; border:1px solid rgba(0,0,0,0.25); background:rgba(255,255,255,0.92); color:#1d2430; font:bold 20px Arial,sans-serif; cursor:pointer; box-shadow:0 2px 8px rgba(0,0,0,0.25); padding:0;`;
            ['pointerdown', 'mousedown', 'touchstart'].forEach(t => b.addEventListener(t, e => e.stopPropagation()));
            b.addEventListener('click', (e) => { e.stopPropagation(); this.extendDrawingCanvas(side); });
            this.drawingOverlay.appendChild(b);
        });
    }

    async closeDrawingOverlay(save) {
        if (!this.drawingOverlay) return;
        const state = this._drawingState;

        if (save) {
            // (Up to the biggest a drawing can be made, so an enlarged one keeps its size.)
            const dataUrl = await this.compressImageDataUrl(this.drawingCanvas.toDataURL('image/png'), { maxDim: 4000 });

            if (state.nodeTarget) {
                const target = state.nodeTarget;
                const editingExisting = Boolean(state.editingNodeDrawing);
                state.nodeTarget = null;
                state.editingNodeDrawing = false;
                this.drawingOverlay.style.display = 'none';
                if (editingExisting) {
                    // Re-opened drawing: the node's own picture is replaced.
                    this.pushUndo();
                    target._nodePhotoUrl = dataUrl;
                    target._nodePhotoIsDrawing = true;
                    this.renderFlowchart(this.rootData);
                    this.autosave();
                    this.showNotification('Drawing updated.');
                    return;
                }
                // Empty node: the drawing fills it. A node with text: the drawing
                // becomes a new child of it (see addPictureToNode).
                const where = this.addPictureToNode({ data: target }, dataUrl, true);
                this.showNotification(where === 'child' ? 'Drawing added as a child of the node.' : 'Drawing added to node.');
                return;
            }

            let id = state.editingId;
            if (!id) {
                id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
            }
            const drawingScope = state.editingId
                ? (state.editingScope || 'chart')
                : ((this._notesDrawingInsertTarget && this._notesDrawingInsertTarget.scope === 'global') ? 'global' : 'chart');
            this.getNotesMediaMap('drawing', drawingScope)[id] = { dataUrl };
            if (drawingScope === 'global') this.saveGlobalNotesMedia();

            if (!state.editingId && this._notesDrawingInsertTarget && this._notesDrawingInsertTarget.editor) {
                // Brand new drawing - insert its marker at wherever the cursor last
                // was, in whichever editor was active when Insert Drawing was
                // clicked (see startNewNotesDrawing) - the embedded one, or a
                // full-screen pane's.
                this.insertNotesMediaMarker('drawing', id);
                this.drawingOverlay.style.display = 'none';
                state.nodeTarget = null;
                return;
            }

            this.renderNotesPanel();
            this.autosave();
        }

        state.nodeTarget = null;
        this.drawingOverlay.style.display = 'none';
    }

    // Swaps the currently-edited node with its previous/next real (non-placeholder)
    // sibling in their shared parent's children array - reordering left-to-right
    // position without changing depth or parent, unlike drag-and-drop (which can
    // also reparent). Does nothing at the leftmost/rightmost real sibling, or for
    // the root (no parent to reorder within).
    moveNodeLeft() {
        this.swapNodeWithSibling(-1);
    }

    moveNodeRight() {
        this.swapNodeWithSibling(1);
    }

    swapNodeWithSibling(direction, node = this.nodeBeingEdited) {
        const d = node;
        if (!d || !d.parent) return;
        const siblings = d.parent.data.children;
        if (!Array.isArray(siblings)) return;
        const realIndices = siblings
            .map((c, i) => ({ c, i }))
            .filter(({ c }) => !this.isPlaceholderNodeData(c))
            .map(({ i }) => i);
        const myPos = realIndices.indexOf(siblings.indexOf(d.data));
        const swapWithPos = myPos + direction;
        if (myPos === -1 || swapWithPos < 0 || swapWithPos >= realIndices.length) return;

        this.pushUndo();
        const i1 = realIndices[myPos];
        const i2 = realIndices[swapWithPos];
        [siblings[i1], siblings[i2]] = [siblings[i2], siblings[i1]];

        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.renderFlowchart(this.rootData);
        // Re-find the (same underlying data, new D3 node object) and reopen
        // the popup on it, instead of closing - the node stays active/
        // selected and its edit menu stays open after moving, matching
        // moveNodeInSiblings' behavior elsewhere.
        let found = null;
        d3.hierarchy(this.rootData).each(node => {
            if (node.data === d.data) found = node;
        });
        if (found) {
            const renderedNode = this.findRenderedNode(d.data) || found;
            this.centerNodeOnMobile(renderedNode, () => this.showNodeEditPopup(found));
        }
        this.autosave();
    }

    // ----- Copy / paste a branch of the tree -----
    // The copied branch is kept in the browser's storage (so it survives switching to
    // another flowchart, which is the point) and also put on the system clipboard as
    // text, so it can be pasted on another device that has the same app open.
    static BRANCH_CLIPBOARD_KEY = 'flowchart-branch-clipboard';
    static BRANCH_TEXT_MARKER = 'flowchart-branch/v1\n';

    // A copy of node data and its descendants without ids (pasted nodes are new
    // nodes), without the automatic empty slots at the end of each row.
    cloneBranch(nodeData) {
        const copy = (n) => {
            const out = {};
            Object.keys(n).forEach((k) => {
                if (k === 'children' || k === '_id') return;
                out[k] = JSON.parse(JSON.stringify(n[k]));
            });
            const kids = (n.children || []).filter(c => c && typeof c === 'object'
                && !(this.isPlaceholderNodeData(c) && !c._nodePhotoUrl && !(c.children && c.children.length)));
            if (kids.length) out.children = kids.map(copy);
            return out;
        };
        return copy(nodeData);
    }

    countBranch(branch) {
        return 1 + (branch.children || []).reduce((n, c) => n + this.countBranch(c), 0);
    }

    async copyNodeBranch() {
        const d = this.nodeBeingEdited || this.selectedNode;
        if (!d || !d.data) return;
        const branch = this.cloneBranch(d.data);
        const json = JSON.stringify(branch);
        try {
            localStorage.setItem(FlowchartViewer.BRANCH_CLIPBOARD_KEY, json);
        } catch (err) {
            this.showNotification('Couldn\'t copy: the branch is too big for the browser\'s storage.');
            return;
        }
        // Best effort - the in-browser copy above is what normally gets pasted.
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(FlowchartViewer.BRANCH_TEXT_MARKER + json);
            }
        } catch (err) { /* not allowed here */ }
        const n = this.countBranch(branch);
        this.showNotification(`Copied ${n} node${n === 1 ? '' : 's'}. Select a node and press Paste branch.`);
    }

    // Reads a copied branch: this browser's own copy first, otherwise a branch found
    // on the system clipboard (copied on another device).
    async readCopiedBranch() {
        try {
            const stored = JSON.parse(localStorage.getItem(FlowchartViewer.BRANCH_CLIPBOARD_KEY) || 'null');
            if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored;
        } catch (err) { /* fall through */ }
        try {
            if (navigator.clipboard && navigator.clipboard.readText) {
                const text = await navigator.clipboard.readText();
                if (text && text.startsWith(FlowchartViewer.BRANCH_TEXT_MARKER)) {
                    const parsed = JSON.parse(text.slice(FlowchartViewer.BRANCH_TEXT_MARKER.length));
                    if (parsed && typeof parsed === 'object') return parsed;
                }
            }
        } catch (err) { /* not allowed, or not a branch */ }
        return null;
    }

    // Pastes the copied branch under the selected node - or, if that node is empty
    // (no text, picture or children), in its place.
    async pasteNodeBranch() {
        const d = this.nodeBeingEdited || this.selectedNode;
        if (!d || !d.data) return;
        const branch = await this.readCopiedBranch();
        if (!branch) {
            this.showNotification('Nothing copied yet - select a node and press Copy branch first.');
            return;
        }
        const target = d.data;
        const fresh = JSON.parse(JSON.stringify(branch));
        const isEmptyTarget = !(target.name || '').trim() && !target._nodePhotoUrl
            && !(target.children && target.children.filter(c => !this.isPlaceholderNodeData(c)).length);
        this.pushUndo();
        if (this.nodeBeingEdited) this.hideNodeEditPopup(false);
        if (isEmptyTarget && d.parent) {
            // Fill the empty node with the branch's top node.
            Object.keys(target).forEach((k) => { if (k !== '_id' && k !== 'children') delete target[k]; });
            Object.keys(fresh).forEach((k) => { if (k !== 'children') target[k] = fresh[k]; });
            if (fresh.children) target.children = fresh.children;
            else delete target.children;
        } else {
            if (!Array.isArray(target.children)) target.children = [];
            target._collapsed = false;
            // Before the trailing empty slot, like any new child.
            let slot = -1;
            target.children.forEach((c, i) => { if (this.isPlaceholderNodeData(c)) slot = i; });
            if (slot !== -1) target.children.splice(slot, 0, fresh);
            else target.children.push(fresh);
        }
        this.ensureRightmostPlaceholderNodes(this.rootData);
        this.updateSimplifyPrefixes(d3.hierarchy(this.rootData));
        if (this.resyncMorphRows()) this.renderMorphPanel();
        this.selectedNode = null;
        this.renderFlowchart(this.rootData);
        this.autosave();
        const n = this.countBranch(branch);
        this.showNotification(`Pasted ${n} node${n === 1 ? '' : 's'}.`);
    }

    // Clears whichever image is attached to the currently-edited node - a pasted
    // photo or a hand-drawn one (see the "Remove Image" button in the node edit
    // popup) - both are just _nodePhotoUrl under the hood, so one action clears either.
    removeNodeImage() {
        if (!this.nodeBeingEdited) return;
        if (!this.nodeBeingEdited.data._nodePhotoUrl) {
            this.showNotification('This node has no image or drawing to remove.');
            return;
        }
        this.pushUndo();
        delete this.nodeBeingEdited.data._nodePhotoUrl;
        delete this.nodeBeingEdited.data._nodePhotoIsDrawing;
        this.renderFlowchart(this.rootData);
        this.autosave();
        this.showNotification('Image removed.');
    }

    // Deletes whatever the drawing overlay is currently attached to (see the
    // overlay's 🗑 Delete button) - a node's photo/drawing, or an existing Notes
    // drawing (its marker included, not just the pixel data, so Notes doesn't end
    // up with a dead "[[drawing:...]]" link pointing at nothing) - then closes the
    // overlay without saving whatever unsaved edits were in progress.
    deleteCurrentDrawing() {
        const state = this._drawingState;
        if (state.nodeTarget) {
            delete state.nodeTarget._nodePhotoUrl;
            delete state.nodeTarget._nodePhotoIsDrawing;
            state.nodeTarget = null;
            state.editingNodeDrawing = false;
            this.renderFlowchart(this.rootData);
            this.autosave();
        } else if (state.editingId && this.findNotesMedia('drawing', state.editingId)) {
            const scope = this.notesMediaScopeOf('drawing', state.editingId);
            delete this.getNotesMediaMap('drawing', scope)[state.editingId];
            if (scope === 'global') this.saveGlobalNotesMedia();
            // Take the marker out of every note of that scope too, so Notes
            // doesn't end up with a dead "[[drawing:...]]" line pointing at nothing.
            const marker = `[[drawing:${state.editingId}]]`;
            const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const markerRe = new RegExp(`(?:<p>\\s*${escapedMarker}\\s*</p>)|${escapedMarker}`, 'g');
            this.getNotesTabsList(scope).forEach((tab) => {
                if (typeof tab.content === 'string' && tab.content.includes(marker)) {
                    tab.content = tab.content.replace(markerRe, '');
                    this.syncNotesPanesShowingTab(scope, tab.id, tab.content);
                }
            });
            this.refreshEmbeddedEditors();
            this.autosave();
        }
        this.drawingOverlay.style.display = 'none';
    }

    // Adds a node's name into the Pugh Matrix as a solution (column) or a criteria
    // (row), from the "Add Solution"/"Add Criteria" buttons in the node edit popup -
    // does nothing if that exact name is already present, rather than creating a
    // (row), from the "Add Solution"/"Add Criteria" buttons in the node edit popup -
    // does nothing if that exact name is already present, rather than creating a
    // duplicate every time the button's pressed again.
    addNodeToPugh(kind) {
        if (!this.nodeBeingEdited) return;
        const name = (this.nodeBeingEdited.data.name || '').trim();
        if (!name) {
            this.showNotification('Name the node first.');
            return;
        }

        if (kind === 'solution') {
            const exists = this.pughMatrix.columns.some(c => c.title.trim().toLowerCase() === name.toLowerCase());
            if (exists) {
                this.showNotification(`"${name}" is already a solution in the Pugh Matrix.`);
                return;
            }
            this.pughMatrix.columns.push({ id: this.nextPughId('col'), title: name });
        } else {
            const exists = this.pughMatrix.criteria.some(c => c.name.trim().toLowerCase() === name.toLowerCase());
            if (exists) {
                this.showNotification(`"${name}" is already a criteria in the Pugh Matrix.`);
                return;
            }
            this.pughMatrix.criteria.push({ id: this.nextPughId('crit'), name });
        }

        this.renderPughPanel();
        this.autosave();
        this.showNotification(`Added "${name}" as a ${kind === 'solution' ? 'solution' : 'criteria'}.`);
    }

    // Adds an accepted Morph Matrix idea into the Pugh Matrix as a new solution
    // column - same duplicate-name guard as addNodeToPugh.
    addMorphIdeaToPugh(ideaId) {
        const idea = this.morphMatrix.ideas.find(i => i.id === ideaId);
        if (!idea) return;
        const exists = this.pughMatrix.columns.some(c => c.title.trim().toLowerCase() === idea.text.trim().toLowerCase());
        if (exists) {
            this.showNotification(`"${idea.text}" is already a solution in the Pugh Matrix.`);
            return;
        }
        this.pughMatrix.columns.push({ id: this.nextPughId('col'), title: idea.text });
        this.autosave();
        this.showNotification(`Added "${idea.text}" as a Pugh Matrix solution.`);
    }

    addPughCriteria() {
        this.pughMatrix.criteria.push({
            id: this.nextPughId('crit'),
            name: '',
            weight: 1 // all new criteria default to a weight of 1
        });
        this.renderPughPanel();
        this.autosave();
    }

    deletePughCriteria(criteriaId) {
        this.pughMatrix.criteria = this.pughMatrix.criteria.filter(c => c.id !== criteriaId);
        delete this.pughMatrix.scores[criteriaId];
        this.renderPughPanel();
        this.autosave();
    }

    addPughColumn() {
        const n = this.pughMatrix.columns.length + 1;
        this.pughMatrix.columns.push({ id: this.nextPughId('col'), title: `Solution ${n}` });
        this.renderPughPanel();
        this.autosave();
    }

    deletePughColumn(columnId) {
        this.pughMatrix.columns = this.pughMatrix.columns.filter(c => c.id !== columnId);
        Object.values(this.pughMatrix.scores).forEach(row => { delete row[columnId]; });
        this.renderPughPanel();
        this.autosave();
    }

    getPughScore(criteriaId, columnId) {
        const row = this.pughMatrix.scores[criteriaId];
        const v = row ? row[columnId] : undefined;
        return (typeof v === 'number' && !isNaN(v)) ? v : 0;
    }

    setPughScore(criteriaId, columnId, value) {
        if (!this.pughMatrix.scores[criteriaId]) this.pughMatrix.scores[criteriaId] = {};
        this.pughMatrix.scores[criteriaId][columnId] = value;
    }

    // Weight has been removed as a user-facing concept - every criterion counts
    // equally now, so a column's total is just the sum of its scores.
    computePughColumnTotal(columnId) {
        return this.pughMatrix.criteria.reduce((sum, c) => sum + this.getPughScore(c.id, columnId), 0);
    }

    // ===================== Pugh Matrix ranking mode =====================
    // A partition-sort (quicksort-style) for ordering the solutions (columns)
    // against a single criteria at a time, rather than typing in numeric scores
    // directly. Session state (taskStack/settledGroups/baseline/pool/selections) is
    // deliberately ephemeral - held only on the in-memory criteria object, not
    // persisted through save/export - since it's mid-process working state; only the
    // *final* scores it produces get written into pughMatrix.scores.
    //
    // Algorithm: each round compares one baseline (the first item in whatever pool
    // is currently active) against every *other* member of that same pool, each
    // marked - (worse), S (tied), or + (better). That splits the pool into three
    // groups - better, tied-with-baseline, worse - and all three are immediately
    // final relative to *each other*: better is a strictly higher tier than
    // tied-with-baseline, which is strictly higher than worse. The tied-with-
    // baseline group settles immediately as one rank tier. The better and worse
    // groups, if they have more than one member, still need their own internal
    // order sorted out - each becomes its own pending task, and (per ordinary
    // partition-sort) the "better" subtree is always fully resolved down to
    // individual settled tiers before the tied tier is emitted, which is in turn
    // emitted before the "worse" subtree is touched - so tiers always come out in
    // correct best-to-worst order no matter how many rounds a given branch needs.
    // A pool of 0 or 1 members needs no comparison and settles immediately.
    getOrInitRankSession(crit) {
        if (!crit.rankSession) {
            const pool = this.pughMatrix.columns.map(c => c.id);
            crit.rankSession = {
                taskStack: pool.length > 0 ? [{ type: 'sort', pool }] : [],
                settledGroups: [],
                baselineId: null,
                pool: [],
                selections: {},
                lastRoundWinners: [],
                finished: false
            };
            this.advanceRankTaskStack(crit.rankSession);
        }
        return crit.rankSession;
    }

    // Pops anything already fully resolved off the task stack - explicit "emit"
    // tiers, and "sort" tasks with 0 or 1 members that need no actual comparison -
    // appending each to settledGroups in stack order (which is always correct
    // best-to-worst order; see the algorithm comment above). Stops as soon as it
    // hits a "sort" task with 2+ members, which becomes the round the person
    // actually sees and responds to, or leaves the session finished if the stack
    // empties out completely.
    advanceRankTaskStack(session) {
        while (session.taskStack.length > 0) {
            const top = session.taskStack[session.taskStack.length - 1];
            if (top.type === 'emit') {
                session.taskStack.pop();
                if (top.group.length > 0) session.settledGroups.push(top.group);
                continue;
            }
            if (top.pool.length === 0) {
                session.taskStack.pop();
                continue;
            }
            if (top.pool.length === 1) {
                session.taskStack.pop();
                session.settledGroups.push(top.pool.slice());
                continue;
            }
            // A genuine comparison is needed - present this as the active round.
            session.baselineId = top.pool[0];
            session.pool = top.pool;
            session.selections = {};
            top.pool.forEach(id => { if (id !== session.baselineId) session.selections[id] = 'S'; });
            return;
        }
        session.baselineId = null;
        session.pool = [];
        session.finished = true;
    }

    // Starts a brand new ranking session for a criteria, discarding any in-progress
    // one - used when the person explicitly wants to redo a criteria's ranking from
    // scratch (its previously *finalized* score isn't touched until this new session
    // itself finishes and overwrites it).
    restartRankSession(critId) {
        const crit = this.pughMatrix.criteria.find(c => c.id === critId);
        if (!crit) return;
        delete crit.rankSession;
        this.getOrInitRankSession(crit);
        this.renderPughPanel();
    }

    handlePughReRank(critId) {
        const crit = this.pughMatrix.criteria.find(c => c.id === critId);
        if (!crit) return;
        const session = this.getOrInitRankSession(crit);
        if (session.finished || !session.baselineId) return;

        const others = session.pool.filter(id => id !== session.baselineId);
        const better = others.filter(id => session.selections[id] === '+');
        const equal = others.filter(id => session.selections[id] === 'S');
        const worse = others.filter(id => session.selections[id] === '-');

        session.lastRoundWinners = better.length > 0 ? better.slice() : [session.baselineId, ...equal];

        // Replace the task we just resolved with its three outcomes, pushed so that
        // "better" ends up on top (resolved first), then the tied tier (an
        // immediate emit), then "worse" underneath (resolved last) - see the
        // algorithm comment above getOrInitRankSession for why this ordering keeps
        // tiers coming out best-to-worst.
        session.taskStack.pop();
        if (worse.length > 0) session.taskStack.push({ type: 'sort', pool: worse });
        session.taskStack.push({ type: 'emit', group: [session.baselineId, ...equal] });
        if (better.length > 0) session.taskStack.push({ type: 'sort', pool: better });

        this.advanceRankTaskStack(session);

        if (session.finished) {
            this.finalizePughRanking(critId);
        }

        this.renderPughPanel();
        this.autosave();
    }

    // Converts a finished session's tiered (best-to-worst, ties grouped together)
    // groups into scores, replacing whatever this criteria's scores were before - so
    // re-running the ranking as many times as you like always just *overwrites* its
    // scores with a fresh result rather than the numbers climbing every time you redo
    // it. Lowest score is best (1st place = 1), same as a race or golf score, and
    // every solution within a tied group gets the exact same number - it's the group
    // (rank tier) index that determines the score, not each item's position within a
    // flat list, so a 4-way tie for 2nd all score "2", not four different numbers.
    finalizePughRanking(critId) {
        const crit = this.pughMatrix.criteria.find(c => c.id === critId);
        if (!crit || !crit.rankSession) return;
        const groups = crit.rankSession.settledGroups;
        groups.forEach((group, groupIdx) => {
            const rank = groupIdx + 1; // 1st place (best) = 1, matching a race/golf score
            group.forEach(colId => this.setPughScore(critId, colId, rank));
        });
        // Column order must always show the best (lowest) total score on the left - a
        // completed ranking re-sorts the whole table immediately, rather than only
        // reordering when the "Overall Rank" button happens to be clicked separately.
        const totals = {};
        this.pughMatrix.columns.forEach(col => { totals[col.id] = this.computePughColumnTotal(col.id); });
        this.pughMatrix.columns.sort((a, b) => totals[a.id] - totals[b.id]);
    }

    // Called whenever the person leaves a criteria's ranking session before it's run
    // all the way to completion (toggling Rank mode off, or switching to rank a
    // different criteria) - without this, stopping partway through a tournament
    // saved nothing at all, since finalizePughRanking previously only ever ran once
    // a session reached its natural end. The currently-active pool goes back on the
    // stack as an unresolved task, then the whole stack drains in order: any "sort"
    // task with more than one member left becomes one tied group (no further
    // rounds to distinguish them), while the relative order between separate stack
    // frames - a "better" subtree vs. the tied tier vs. a "worse" subtree - is
    // preserved rather than being flattened into one big tie regardless of what was
    // already confirmed.
    finalizeInProgressRankSessionIfAny(critId) {
        const crit = this.pughMatrix.criteria.find(c => c.id === critId);
        if (!crit || !crit.rankSession || crit.rankSession.finished) return;
        const session = crit.rankSession;
        if (session.pool.length > 0) {
            session.taskStack.push({ type: 'sort', pool: session.pool });
        }
        while (session.taskStack.length > 0) {
            const task = session.taskStack.pop();
            if (task.type === 'emit') {
                if (task.group.length > 0) session.settledGroups.push(task.group);
            } else if (task.pool.length > 0) {
                session.settledGroups.push(task.pool.slice());
            }
        }
        session.pool = [];
        session.baselineId = null;
        session.finished = true;
        this.finalizePughRanking(critId);
        this.autosave();
    }

    // Reorders the solution columns left-to-right by total score across every
    // criteria (best/lowest first) - "overall rank" taking every ranked criteria into
    // account, not just the one currently active.
    reorderPughColumnsByOverallRank() {
        const m = this.pughMatrix;
        const totals = {};
        m.columns.forEach(col => { totals[col.id] = this.computePughColumnTotal(col.id); });
        m.columns.sort((a, b) => totals[a.id] - totals[b.id]);
        this.renderPughPanel();
        this.autosave();
    }

    // Reorders the solution columns left-to-right by just one criteria's score.
    reorderPughColumnsByCriteria(critId) {
        const m = this.pughMatrix;
        m.columns.sort((a, b) => this.getPughScore(critId, a.id) - this.getPughScore(critId, b.id));
        this.renderPughPanel();
        this.autosave();
    }

    // Builds the baseline/S+/re-rank UI for whichever criteria is currently active
    // in rank mode - see the ranking-mode block comment above getOrInitRankSession.
    buildPughRankPanel(crit) {
        const session = this.getOrInitRankSession(crit);
        const panel = document.createElement('div');
        panel.className = 'pugh-rank-panel';

        const getColTitle = (id) => {
            const col = this.pughMatrix.columns.find(c => c.id === id);
            return (col && col.title) ? col.title : '(unnamed solution)';
        };

        const title = document.createElement('div');
        title.className = 'pugh-rank-title';
        title.textContent = 'Ranking: ' + (crit.name || '(unnamed criteria)');
        panel.appendChild(title);

        if (session.finished) {
            const done = document.createElement('div');
            done.className = 'pugh-rank-done';
            // Ties within a group are joined with "=" and groups (rank tiers) with
            // ">", e.g. "A > B = C > D" for a 4-way field where B and C tied for 2nd.
            const summary = session.settledGroups
                .map(group => group.map(getColTitle).join('  =  '))
                .join('  >  ');
            done.textContent = 'Done - final order: ' + summary;
            panel.appendChild(done);
            const restartBtn = document.createElement('button');
            restartBtn.className = 'pugh-rerank-btn';
            restartBtn.textContent = 'Re-rank from scratch';
            restartBtn.addEventListener('click', () => this.restartRankSession(crit.id));
            panel.appendChild(restartBtn);
            return panel;
        }

        const baselineRow = document.createElement('div');
        baselineRow.className = 'pugh-rank-baseline-row';
        if (session.lastRoundWinners.includes(session.baselineId)) {
            baselineRow.classList.add('pugh-rank-round-winner');
        }
        baselineRow.textContent = 'Baseline: ' + getColTitle(session.baselineId);
        panel.appendChild(baselineRow);

        const table = document.createElement('table');
        table.className = 'pugh-rank-table';
        session.pool.filter(id => id !== session.baselineId).forEach(id => {
            const tr = document.createElement('tr');
            if (session.lastRoundWinners.includes(id)) tr.classList.add('pugh-rank-round-winner');

            const nameTd = document.createElement('td');
            nameTd.textContent = getColTitle(id);
            tr.appendChild(nameTd);

            ['-', 'S', '+'].forEach(choice => {
                const td = document.createElement('td');
                const btn = document.createElement('button');
                btn.textContent = choice;
                btn.className = 'pugh-rank-choice-btn' + (session.selections[id] === choice ? ' active' : '');
                btn.addEventListener('click', () => {
                    session.selections[id] = choice;
                    this.renderPughPanel();
                });
                td.appendChild(btn);
                tr.appendChild(td);
            });
            table.appendChild(tr);
        });
        panel.appendChild(table);

        const reRankBtn = document.createElement('button');
        reRankBtn.className = 'pugh-rerank-btn';
        reRankBtn.textContent = 'Re-rank';
        reRankBtn.addEventListener('click', () => this.handlePughReRank(crit.id));
        panel.appendChild(reRankBtn);

        return panel;
    }

    // The best 3 *distinct* score values within a single criteria's row - lowest
    // score is best now (1st place = 1, like a race/golf score), so e.g. row scores
    // [1, 1, 3, 4, 2, 8] have distinct values [1, 2, 3, 4, 8] sorted best-first, and
    // the best 3 are 1, 2, and 3 - every cell holding one of those values gets
    // highlighted (so a tie for 3rd place highlights all of the tied cells, not an
    // arbitrary subset, however many cells that ends up being). Returns null if
    // there are fewer than 2 columns to compare, or every score in the row is equal
    // (nothing meaningful to single out).
    getPughRowTopScores(critId) {
        const scores = this.pughMatrix.columns.map(col => this.getPughScore(critId, col.id));
        if (scores.length < 2) return null;
        const distinct = Array.from(new Set(scores)).sort((a, b) => a - b);
        if (distinct.length < 2) return null;
        return new Set(distinct.slice(0, 3));
    }

    // Builds the row of tabs shown above a Pugh/Morph Matrix's own toolbar -
    // one tab per saved matrix, a "+" to add another, and (once there's more
    // than one) a small delete button per tab. Shared between both panels
    // since they're visually and behaviorally identical; `kind` picks which
    // matrix collection/CRUD methods to wire up.
    buildMatrixTabBar(kind) {
        const isPugh = kind === 'pugh';
        const matrices = isPugh ? this.pughMatrices : this.morphMatrices;
        const activeId = isPugh ? this.activePughMatrixId : this.activeMorphMatrixId;

        const bar = document.createElement('div');
        bar.className = 'matrix-tab-bar';

        matrices.forEach(tab => {
            const tabEl = document.createElement('div');
            tabEl.className = 'matrix-tab' + (tab.id === activeId ? ' active' : '');
            tabEl.addEventListener('click', (e) => {
                if (e.target.closest('.matrix-tab-delete-btn') || e.target.tagName === 'INPUT') return;
                if (isPugh) this.switchPughMatrixTab(tab.id); else this.switchMorphMatrixTab(tab.id);
            });

            const label = document.createElement('span');
            label.className = 'matrix-tab-label';
            label.textContent = tab.name || 'Untitled';
            label.title = 'Double-click to rename';
            label.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'matrix-tab-name-input';
                input.value = tab.name || '';
                label.replaceWith(input);
                input.focus();
                input.select();
                const commit = () => {
                    if (isPugh) this.renamePughMatrixTab(tab.id, input.value);
                    else this.renameMorphMatrixTab(tab.id, input.value);
                    (isPugh ? this.renderPughPanel : this.renderMorphPanel).call(this);
                };
                input.addEventListener('click', (e2) => e2.stopPropagation());
                input.addEventListener('keydown', (e2) => {
                    if (e2.key === 'Enter') { e2.preventDefault(); input.blur(); }
                    else if (e2.key === 'Escape') { e2.preventDefault(); input.value = tab.name || ''; input.blur(); }
                });
                input.addEventListener('blur', commit);
            });
            tabEl.appendChild(label);

            if (matrices.length > 1) {
                const delBtn = document.createElement('button');
                delBtn.className = 'matrix-tab-delete-btn';
                delBtn.title = 'Delete this tab';
                delBtn.textContent = '×';
                delBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const ok = await this.showConfirmDialog(`Delete "${tab.name || 'Untitled'}"? This can't be undone.`);
                    if (!ok) return;
                    if (isPugh) this.deletePughMatrixTab(tab.id); else this.deleteMorphMatrixTab(tab.id);
                });
                tabEl.appendChild(delBtn);
            }

            bar.appendChild(tabEl);
        });

        const addBtn = document.createElement('button');
        addBtn.className = 'matrix-tab-add-btn';
        addBtn.title = 'Add a new tab';
        addBtn.textContent = '+';
        addBtn.addEventListener('click', () => {
            if (isPugh) this.addPughMatrixTab(); else this.addMorphMatrixTab();
        });
        bar.appendChild(addBtn);

        return bar;
    }

    // Builds the Pugh Matrix table fresh into #pugh-panel-body. Called on open and
    // after every add/delete/select-node change; individual keystrokes into the
    // number/text inputs update the underlying data directly without a full re-render
    // (see the input handlers below) so focus/cursor position isn't lost while typing.
    renderPughPanel() {
        if (!this.pughPanelBody) return;
        const m = this.pughMatrix;
        this.pughPanelBody.innerHTML = '';
        this.pughPanelBody.style.display = this._leftPanelMode === 'pugh' ? 'flex' : 'none';

        this.pughPanelBody.appendChild(this.buildMatrixTabBar('pugh'));

        // Toolbar
        const toolbar = document.createElement('div');
        toolbar.className = 'pugh-toolbar';
        const addCritBtn = document.createElement('button');
        addCritBtn.textContent = '+ Add Criteria';
        addCritBtn.addEventListener('click', () => this.addPughCriteria());
        const addColBtn = document.createElement('button');
        addColBtn.textContent = '+ Add Solution';
        addColBtn.addEventListener('click', () => this.addPughColumn());
        toolbar.appendChild(addCritBtn);
        toolbar.appendChild(addColBtn);

        const rankBtn = document.createElement('button');
        rankBtn.textContent = this._pughRankMode ? '🏆 Rank: ON' : '🏆 Rank';
        rankBtn.className = this._pughRankMode ? 'pugh-rank-toggle-btn active' : 'pugh-rank-toggle-btn';
        rankBtn.title = 'Click a criteria name to rank the solutions against it';
        rankBtn.addEventListener('click', () => {
            this._pughRankMode = !this._pughRankMode;
            if (!this._pughRankMode) {
                if (this._pughActiveCriteriaId) {
                    this.finalizeInProgressRankSessionIfAny(this._pughActiveCriteriaId);
                }
                this._pughActiveCriteriaId = null;
            }
            this.renderPughPanel();
        });
        toolbar.appendChild(rankBtn);

        if (m.columns.length > 1) {
            const overallBtn = document.createElement('button');
            overallBtn.textContent = 'Overall Rank';
            overallBtn.title = 'Reorder solutions by total score across all criteria';
            overallBtn.addEventListener('click', () => this.reorderPughColumnsByOverallRank());
            toolbar.appendChild(overallBtn);

            if (this._pughActiveCriteriaId && m.criteria.some(c => c.id === this._pughActiveCriteriaId)) {
                const activeBtn = document.createElement('button');
                activeBtn.textContent = 'This Criteria Rank';
                activeBtn.title = 'Reorder solutions by score for the active criteria only';
                activeBtn.addEventListener('click', () => this.reorderPughColumnsByCriteria(this._pughActiveCriteriaId));
                toolbar.appendChild(activeBtn);
            }
        }

        this.pughPanelBody.appendChild(toolbar);

        if (this._pughRankMode) {
            const activeCrit = m.criteria.find(c => c.id === this._pughActiveCriteriaId);
            if (activeCrit && m.columns.length >= 2) {
                this.pughPanelBody.appendChild(this.buildPughRankPanel(activeCrit));
            } else {
                const note = document.createElement('div');
                note.className = 'pugh-empty-state';
                note.textContent = activeCrit
                    ? 'Add at least 2 solutions to rank against each other.'
                    : 'Click into a criteria\'s name below to rank the solutions against it.';
                this.pughPanelBody.appendChild(note);
            }
        }

        if (m.columns.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'pugh-empty-state';
            empty.textContent = 'No solutions yet - click "+ Add Solution" to start comparing options.';
            this.pughPanelBody.appendChild(empty);
            return;
        }

        const wrap = document.createElement('div');
        wrap.className = 'pugh-table-wrap';
        const table = document.createElement('table');
        table.className = 'pugh-table';

        // Header row
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        const critTh = document.createElement('th');
        critTh.className = 'pugh-criteria-cell';
        critTh.textContent = 'Criteria';
        headRow.appendChild(critTh);

        m.columns.forEach(col => {
            const th = document.createElement('th');
            th.className = 'pugh-col-header';

            const row = document.createElement('div');
            row.className = 'pugh-col-header-row';

            // A textarea (not a single-line input) so long solution names wrap onto
            // multiple lines instead of being clipped or scrolling horizontally.
            const titleInput = document.createElement('textarea');
            titleInput.className = 'pugh-col-title-input';
            titleInput.rows = 1;
            titleInput.value = col.title || '';
            titleInput.placeholder = 'Solution name';
            titleInput.addEventListener('input', () => {
                col.title = titleInput.value;
                this._pendingPughSave = true;
                this.resizeReflectionAnswer(titleInput);
            });
            titleInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    titleInput.blur();
                }
            });
            titleInput.addEventListener('blur', () => {
                if (this._pendingPughSave) { this._pendingPughSave = false; this.autosave(); }
            });

            const delBtn = document.createElement('button');
            delBtn.className = 'pugh-delete-col-btn';
            delBtn.title = 'Delete this solution column';
            delBtn.textContent = '\u00d7';
            delBtn.addEventListener('click', () => this.deletePughColumn(col.id));

            row.appendChild(titleInput);
            row.appendChild(delBtn);
            th.appendChild(row);
            headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        // Body rows (one per criterion)
        const tbody = document.createElement('tbody');
        m.criteria.forEach(crit => {
            const tr = document.createElement('tr');
            // Top 3 scores *within this row* (across solutions) - highlighting is now
            // per criteria row, not per solution column.
            const rowTopScores = this.getPughRowTopScores(crit.id);

            const nameTd = document.createElement('td');
            nameTd.className = 'pugh-criteria-cell';
            const nameRow = document.createElement('div');
            nameRow.style.display = 'flex';
            nameRow.style.alignItems = 'center';
            nameRow.style.gap = '4px';
            const nameInput = document.createElement('input');
            nameInput.type = 'text';
            nameInput.className = 'pugh-criteria-input';
            nameInput.value = crit.name || '';
            nameInput.placeholder = 'Criteria name';
            nameInput.addEventListener('input', () => {
                crit.name = nameInput.value;
                this._pendingPughSave = true;
            });
            nameInput.addEventListener('focus', () => {
                // The criteria currently being typed into is what "Rank" mode ranks
                // the solutions against.
                if (this._pughRankMode && this._pughActiveCriteriaId !== crit.id) {
                    // Leaving whichever criteria was previously active - save
                    // whatever progress was made on it rather than abandoning it
                    // unsaved.
                    if (this._pughActiveCriteriaId) {
                        this.finalizeInProgressRankSessionIfAny(this._pughActiveCriteriaId);
                    }
                    this._pughActiveCriteriaId = crit.id;
                    this.renderPughPanel();
                }
            });
            nameInput.addEventListener('blur', () => {
                if (this._pendingPughSave) { this._pendingPughSave = false; this.autosave(); }
            });
            const delRowBtn = document.createElement('button');
            delRowBtn.className = 'pugh-delete-row-btn';
            delRowBtn.title = 'Delete this criteria';
            delRowBtn.textContent = '\u00d7';
            delRowBtn.addEventListener('click', () => this.deletePughCriteria(crit.id));
            nameRow.appendChild(nameInput);
            nameRow.appendChild(delRowBtn);
            nameTd.appendChild(nameRow);
            tr.appendChild(nameTd);

            m.columns.forEach(col => {
                const td = document.createElement('td');
                td.className = 'pugh-score-cell';
                td.dataset.critId = crit.id;
                td.dataset.colId = col.id;
                const score = this.getPughScore(crit.id, col.id);
                if (rowTopScores && rowTopScores.has(score)) {
                    td.classList.add('pugh-top-score-cell');
                }
                const scoreInput = document.createElement('input');
                scoreInput.type = 'number';
                scoreInput.className = 'pugh-score-input';
                scoreInput.value = score;
                scoreInput.dataset.critId = crit.id;
                scoreInput.dataset.colId = col.id;
                scoreInput.addEventListener('input', () => {
                    const v = parseFloat(scoreInput.value);
                    this.setPughScore(crit.id, col.id, isNaN(v) ? 0 : v);
                    this._pendingPughSave = true;
                    this.refreshPughComputedDisplays();
                });
                scoreInput.addEventListener('blur', () => {
                    if (this._pendingPughSave) { this._pendingPughSave = false; this.autosave(); }
                });
                td.appendChild(scoreInput);
                tr.appendChild(td);
            });

            tbody.appendChild(tr);
        });
        table.appendChild(tbody);

        // Totals row - label left-aligned, and one cell per solution column so the
        // totals line up directly under their column's score cells above.
        const tfoot = document.createElement('tfoot');
        const totalsRow = document.createElement('tr');
        totalsRow.className = 'pugh-total-row';
        totalsRow.id = 'pugh-totals-row';
        const totalLabelTd = document.createElement('td');
        totalLabelTd.colSpan = 1;
        totalLabelTd.textContent = 'Total Score';
        totalLabelTd.style.textAlign = 'right';
        totalsRow.appendChild(totalLabelTd);

        const totals = m.columns.map(col => this.computePughColumnTotal(col.id));
        // Lowest total is best now, so that's the one highlighted here, not the highest.
        const bestTotal = totals.length ? Math.min(...totals) : null;
        const hasSpread = totals.some(t => t !== totals[0]);
        m.columns.forEach((col, i) => {
            const td = document.createElement('td');
            td.className = 'pugh-score-cell';
            td.dataset.colId = col.id;
            td.textContent = totals[i];
            td.style.textAlign = 'center';
            if (m.criteria.length > 0 && bestTotal !== null && totals[i] === bestTotal && hasSpread) {
                td.classList.add('pugh-max-weighted-cell');
            }
            totalsRow.appendChild(td);
        });
        tfoot.appendChild(totalsRow);
        table.appendChild(tfoot);

        wrap.appendChild(table);
        this.pughPanelBody.appendChild(wrap);

        this.applyMobileViewState();
        this.pughPanelBody.querySelectorAll('.pugh-col-title-input').forEach(ta => {
            this.resizeReflectionAnswer(ta);
        });
    }

    // Builds the Morph Matrix table fresh into #morph-panel-body - one row per
    // parameter, one clickable cell per green-child option, a live-updating "current
    // idea" preview built from whatever's selected so far, an Accept button, and a
    // list of previously accepted ideas.
    renderMorphPanel() {
        if (!this.morphPanelBody) return;
        // Self-healing: refresh every row/option's name from its live node reference
        // (if any) right before rendering, so renaming a node elsewhere always shows
        // up here the next time this panel draws, regardless of exactly which code
        // path triggered the rename.
        this.resyncMorphRows();
        const m = this.morphMatrix;
        this.morphPanelBody.innerHTML = '';
        this.morphPanelBody.style.display = this._leftPanelMode === 'morph' ? 'flex' : 'none';

        this.morphPanelBody.appendChild(this.buildMatrixTabBar('morph'));

        const toolbar = document.createElement('div');
        toolbar.className = 'pugh-toolbar';
        const hint = document.createElement('div');
        hint.className = 'pugh-empty-state';
        hint.style.padding = '4px 2px';
        hint.textContent = 'Use "Add to Morph" in a node\'s edit menu to add it as a column here.';
        toolbar.appendChild(hint);
        this.morphPanelBody.appendChild(toolbar);

        if (m.rows.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'pugh-empty-state';
            empty.textContent = 'No columns yet - edit a green parent node with green children and click "Add to Morph".';
            this.morphPanelBody.appendChild(empty);
            return;
        }

        const wrap = document.createElement('div');
        wrap.className = 'pugh-table-wrap';
        const table = document.createElement('table');
        table.className = 'pugh-table morph-table';

        const sel = this._morphCurrentSelection || {};

        // Header row: one column per parameter (parent node), with its name + a
        // delete button - columns are the parents, rows below are the option slots.
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        m.rows.forEach(row => {
            const th = document.createElement('th');
            th.className = 'pugh-criteria-cell';
            const headDiv = document.createElement('div');
            headDiv.style.display = 'flex';
            headDiv.style.alignItems = 'center';
            headDiv.style.justifyContent = 'center';
            headDiv.style.gap = '4px';
            const nameLabel = document.createElement('div');
            nameLabel.className = 'morph-row-name';
            nameLabel.textContent = row.name;
            const delRowBtn = document.createElement('button');
            delRowBtn.className = 'pugh-delete-row-btn';
            delRowBtn.title = 'Delete this column';
            delRowBtn.textContent = '\u00d7';
            delRowBtn.addEventListener('click', () => this.deleteMorphRow(row.id));
            headDiv.appendChild(nameLabel);
            headDiv.appendChild(delRowBtn);
            th.appendChild(headDiv);
            headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        // Body: one row per option "slot" - since different parameters can have
        // different numbers of green children, pad shorter columns with blank cells
        // up to the tallest column's option count.
        const tbody = document.createElement('tbody');
        const maxOptions = m.rows.reduce((max, row) => Math.max(max, row.options.length), 0);
        if (maxOptions === 0) {
            const tr = document.createElement('tr');
            const emptyTd = document.createElement('td');
            emptyTd.className = 'pugh-empty-state';
            emptyTd.colSpan = m.rows.length;
            emptyTd.textContent = '(no green children found on any row)';
            tr.appendChild(emptyTd);
            tbody.appendChild(tr);
        } else {
            for (let i = 0; i < maxOptions; i++) {
                const tr = document.createElement('tr');
                m.rows.forEach(row => {
                    const option = row.options[i];
                    const td = document.createElement('td');
                    if (option === undefined) {
                        td.className = 'morph-option-cell-blank';
                    } else {
                        td.className = 'morph-option-cell';
                        if (Array.isArray(sel[row.id]) && sel[row.id].includes(option)) td.classList.add('morph-option-selected');
                        td.textContent = option;
                        td.addEventListener('click', () => this.toggleMorphSelection(row.id, option));
                    }
                    tr.appendChild(td);
                });
                tbody.appendChild(tr);
            }
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        this.morphPanelBody.appendChild(wrap);

        // Current idea preview + Accept
        const previewRow = document.createElement('div');
        previewRow.className = 'morph-preview-row';
        const ideaText = this.getMorphCurrentIdeaText();
        const previewLabel = document.createElement('div');
        previewLabel.className = 'morph-preview-label';
        previewLabel.textContent = ideaText ? ('Idea: ' + ideaText) : 'Click a cell in each column to build an idea.';
        const acceptBtn = document.createElement('button');
        acceptBtn.className = 'pugh-rerank-btn';
        acceptBtn.textContent = 'Accept';
        acceptBtn.disabled = !ideaText;
        acceptBtn.style.opacity = ideaText ? '1' : '0.5';
        acceptBtn.addEventListener('click', () => this.acceptMorphIdea());
        previewRow.appendChild(previewLabel);
        previewRow.appendChild(acceptBtn);
        this.morphPanelBody.appendChild(previewRow);

        // Accepted ideas list
        if (m.ideas.length > 0) {
            const ideasTitle = document.createElement('div');
            ideasTitle.className = 'pugh-rank-title';
            ideasTitle.style.marginTop = '8px';
            ideasTitle.textContent = 'Accepted ideas';
            this.morphPanelBody.appendChild(ideasTitle);

            const ideasList = document.createElement('div');
            ideasList.className = 'morph-ideas-list';
            m.ideas.forEach(idea => {
                const row = document.createElement('div');
                row.className = 'morph-idea-row';
                const text = document.createElement('div');
                text.className = 'morph-idea-text';
                text.textContent = idea.text;
                const addToPughBtn = document.createElement('button');
                addToPughBtn.className = 'pugh-toolbar-mini-btn';
                addToPughBtn.textContent = '📊 Add to Pugh\'s';
                addToPughBtn.title = 'Add this idea as a solution in the Pugh Matrix';
                addToPughBtn.addEventListener('click', () => this.addMorphIdeaToPugh(idea.id));
                const delBtn = document.createElement('button');
                delBtn.className = 'pugh-delete-row-btn';
                delBtn.title = 'Delete this idea';
                delBtn.textContent = '\u00d7';
                delBtn.addEventListener('click', () => this.deleteMorphIdea(idea.id));
                row.appendChild(text);
                row.appendChild(addToPughBtn);
                row.appendChild(delBtn);
                ideasList.appendChild(row);
            });
            this.morphPanelBody.appendChild(ideasList);
        }

        this.applyMobileViewState();
    }

    // Cheap update used while typing weights/scores: recomputes the totals row and
    // the per-row top-score highlight in place, instead of rebuilding (and losing
    // focus/cursor position in) the whole table.
    refreshPughComputedDisplays() {
        const m = this.pughMatrix;

        const rowTopScoresCache = {};
        this.pughPanelBody.querySelectorAll('.pugh-score-cell[data-crit-id]').forEach(td => {
            const critId = td.dataset.critId;
            const colId = td.dataset.colId;
            const score = this.getPughScore(critId, colId);
            if (!(critId in rowTopScoresCache)) {
                rowTopScoresCache[critId] = this.getPughRowTopScores(critId);
            }
            const rowTopScores = rowTopScoresCache[critId];
            const isTop = Boolean(rowTopScores && rowTopScores.has(score));
            td.classList.toggle('pugh-top-score-cell', isTop);
        });

        const row = document.getElementById('pugh-totals-row');
        if (!row) return;
        const totals = m.columns.map(col => this.computePughColumnTotal(col.id));
        // Lowest total is best now, so that's the one highlighted here, not the highest.
        const bestTotal = totals.length ? Math.min(...totals) : null;
        const hasSpread = totals.some(t => t !== totals[0]);
        const cells = row.querySelectorAll('td[data-col-id]');
        cells.forEach((td, i) => {
            td.textContent = totals[i];
            const isBest = m.criteria.length > 0 && bestTotal !== null && totals[i] === bestTotal && hasSpread;
            td.classList.toggle('pugh-max-weighted-cell', isBest);
        });
    }

    exportAsJSON() {
        // Every node gets a stable id the first time it's saved - that's what lets
        // two devices' edits to the same flowchart be merged (see FlowchartMerge).
        FlowchartMerge.ensureIds(this.rootData);
        const leanCriteria = typeof this.leanCriteriaTrees === 'function' ? this.leanCriteriaTrees.bind(this) : null;
        function stripParents(node) {
            const { name, children, color, _collapsed, _reflectionAnswers, _isPlaceholder, _nodePhotoUrl, _nodePhotoIsDrawing, _id, _gantt, _kanban, _crit, _hl, _by, _at, _colTrees, _kbCol, _kbGroup, _kbBl, _colParent } = node;
            const out = { name };
            // Highlighted with the node menu's highlighter (an orange outline).
            if (_hl) out._hl = true;
            // Who last edited it, on a shared flowchart (collab.js).
            if (_by) out._by = _by;
            // ... and when (collab.js).
            if (_at) out._at = _at;
            // A Kanban card node: the column it was drawn for, and what was built
            // under it in the other columns (kanban.js) - kept whole, ids and all.
            if (_kbCol) out._kbCol = _kbCol;
            // Links (kanban.js node links).
            if (Array.isArray(node._links) && node._links.length) out._links = node._links.map(l => ({ label: String(l.label || ''), url: String(l.url || '') })).filter(l => l.url);
            // A node holding Kanban cards (a group), and where a card sat in each
            // column's structure.
            if (_kbGroup) out._kbGroup = true;
            // Bullets from the card notes have been drawn under this node (kanban.js).
            if (_kbBl) out._kbBl = true;
            // One of a card's own criterion nodes (the 💡 button, kanban.js) -
            // without this it comes back as a plain node and becomes a checklist item.
            if (node._cardCrit) out._cardCrit = node._cardCrit;
            if (node._cardCritG) out._cardCritG = true;
            if (node._cardCritL) out._cardCritL = node._cardCritL;
            // A checklist item's copy under one of its card's criteria (kanban.js).
            if (node._ccItem) out._ccItem = node._ccItem;
            if (_colParent && typeof _colParent === 'object' && Object.keys(_colParent).length) out._colParent = _colParent;
            if (_colTrees && typeof _colTrees === 'object') {
                const trees = {};
                Object.entries(_colTrees).forEach(([k, arr]) => { if (Array.isArray(arr) && arr.length) trees[k] = arr.map(stripParents); });
                if (Object.keys(trees).length) out._colTrees = trees;
            }
            // What's been written under each criterion for this node (criteria.js) -
            // only criteria with something under them, stored compactly.
            const crit = _crit && leanCriteria ? leanCriteria(_crit) : null;
            if (crit) out._crit = crit;
            // Nodes mirroring the Gantt chart (gantt.js) remember their task.
            if (_gantt) out._gantt = _gantt;
            // ... and the Kanban board (kanban.js) their card.
            if (_kanban) out._kanban = _kanban;
            if (color) out.color = color;
            if (_collapsed) out._collapsed = true;
            if (_isPlaceholder) out._isPlaceholder = true;
            if (_nodePhotoUrl) out._nodePhotoUrl = _nodePhotoUrl;
            if (_nodePhotoUrl && _nodePhotoIsDrawing) out._nodePhotoIsDrawing = true;
            if (Array.isArray(_reflectionAnswers) && _reflectionAnswers.some(a => a && a.trim())) {
                out._reflectionAnswers = _reflectionAnswers;
            }
            if (_id) out._id = _id;
            if (children) out.children = children.map(stripParents);
            return out;
        }
        return JSON.stringify({
            tree: stripParents(this.rootData),
            customConnections: this.customConnections.map(conn => ({
                source: conn.source.name,
                target: conn.target.name,
                _offset: conn._offset || 0
            })),
            orientation: this.orientation,
            showPlaceholders: this.showPlaceholders,
            transform: { x: this.transform.x, y: this.transform.y, k: this.transform.k },
            pughMatrices: this.pughMatrices,
            activePughMatrixId: this.activePughMatrixId,
            morphMatrices: this.morphMatrices,
            activeMorphMatrixId: this.activeMorphMatrixId,
            notesTabs: this.notesTabs,
            activeNotesTabId: this.activeNotesTabId,
            notesPinned: this.notesPinned,
            notesDrawings: this.notesDrawings,
            notesImages: this.notesImages,
            gantt: this.gantt || undefined,
            kanban: this.kanban || undefined,
            // Idea boards and the visual morph matrix (ideaboard.js).
            boards: this.boards || undefined,
            vmorphs: this.vmorphs || undefined,
            // The criteria every node's criteria view shows (criteria.js).
            criteria: (this.criteria && this.criteria.length) ? this.criteria : undefined,
            // Options added in the global criteria group (criteria.js).
            criteriaOptions: typeof this.leanCriteriaOptions === 'function' ? this.leanCriteriaOptions() : undefined,
            // Fast-note favourites (fastnote.js): a tab and heading each.
            fastNoteFavs: (this.fastNoteFavs && this.fastNoteFavs.length) ? this.fastNoteFavs : undefined,
            fastNoteLast: (this.fastNoteLast && Object.keys(this.fastNoteLast).length) ? this.fastNoteLast : undefined,
            // Events and their reminders (events.js).
            events: (this.events && this.events.length) ? this.events : undefined
        }, null, 2);
    }

    // Everything that's stored: every flowchart (each already carries its own notes,
    // drawings, pictures, Pugh and Morph matrices) plus the global notes with their
    // drawings and pictures. Cloud sync settings are deliberately left out - they're
    // credentials.
    exportAllAsJSON() {
        this.saveCurrentFlowchart();
        return JSON.stringify({
            app: 'flowchart-editor',
            version: 2,
            exportedAt: new Date().toISOString(),
            flowcharts: this.flowchartList.map(item => ({ title: item.title, data: item.data })),
            globalNotes: {
                tabs: this.globalNotesTabs,
                activeTabId: this.activeGlobalNotesTabId,
                media: this.globalNotesMedia
            },
            settings: { arrangement: this.arrangement }
        }, null, 2);
    }

    // Just the flowchart that's open: its tree, notes, pictures, drawings, Pugh and
    // Morph matrices, Gantt, Kanban board, criteria and events - all of it is part of
    // the flowchart's own saved data. (The global notes and the other flowcharts
    // are Export All.) Imports like any export.
    exportChartAsJSON() {
        this.saveCurrentFlowchart();
        const item = this.flowchartList[this.currentSlotIndex];
        if (!item) return this.exportAllAsJSON();
        return JSON.stringify({
            app: 'flowchart-editor',
            version: 2,
            scope: 'chart',
            exportedAt: new Date().toISOString(),
            flowcharts: [{ title: item.title, data: item.data }]
        }, null, 2);
    }

    // A flowchart that hasn't been opened since the app started holds small
    // "@img:<hash>" references in place of its pictures and drawings; they are put
    // back from this device's picture store (or the cloud / the share) so an export
    // carries the real thing. `only`: just that flowchart.
    async fillPicturesForExport(only) {
        const missing = [];
        this.flowchartList.forEach((it, i) => {
            if ((only === undefined || it === only) && /"@img:/.test(it.data || '')) missing.push(i);
        });
        for (const i of missing) {
            try { await this.rehydrateFlowchartImages(i); } catch (e) { console.error('Pictures for the export:', e); }
        }
        return this.flowchartList.reduce((n, it) => n + (/"@img:/.test(it.data || '') ? 1 : 0), 0);
    }

    // Adds the global notes from an export to this device's: notes that aren't here yet
    // are added, a note with the same id but different text is kept alongside as a
    // copy ("(imported)"), and any drawings/pictures that are missing are added.
    // Nothing already here is overwritten. Returns how many notes were added.
    importGlobalNotes(payload) {
        if (!payload || !Array.isArray(payload.tabs)) return 0;
        const incoming = this.sanitizeNotesTabs(payload.tabs);
        // A device with only the untouched starter note takes the imported ones instead.
        if (incoming.length && this.globalNotesTabs.length === 1 && !(this.globalNotesTabs[0].content || '').trim()) {
            this.globalNotesTabs = [];
        }
        let added = 0;
        incoming.forEach((tab) => {
            const existing = this.globalNotesTabs.find(t => t.id === tab.id);
            if (!existing) {
                this.globalNotesTabs.push(tab);
                added++;
            } else if ((existing.content || '') !== (tab.content || '')) {
                this.globalNotesTabs.push(Object.assign({}, tab, {
                    id: this.nextNotesId('tab'),
                    name: `${tab.name || 'Untitled'} (imported)`
                }));
                added++;
            }
        });
        const media = payload.media && typeof payload.media === 'object' ? payload.media : {};
        ['drawings', 'images'].forEach((kind) => {
            const from = media[kind];
            if (!from || typeof from !== 'object') return;
            Object.keys(from).forEach((id) => {
                if (!this.globalNotesMedia[kind][id] && from[id] && typeof from[id] === 'object') {
                    this.globalNotesMedia[kind][id] = from[id];
                }
            });
        });
        if (!this.globalNotesTabs.length) this.globalNotesTabs = [this.getDefaultNotesTab('Global Notes')];
        if (!this.globalNotesTabs.some(t => t.id === this.activeGlobalNotesTabId)) this.activeGlobalNotesTabId = this.globalNotesTabs[0].id;
        this.saveGlobalNotesMedia();
        this.saveGlobalNotesTabs();
        return added;
    }

    exportAsText() {
        function walk(node, depth = 0) {
            let lines = [];
            lines.push(' '.repeat(depth * 2) + node.name);
            if (node.children) {
                for (const child of node.children) {
                    lines = lines.concat(walk(child, depth + 1));
                }
            }
            return lines;
        }
        return walk(this.rootData).join('\n');
    }

    // ===== AI EXPORT (Auto-copy to clipboard) =====
    // Marks the end of the human-readable explanation block and the start of the
    // actual tree data in AI exports/imports (see exportToAi/convertToTreeDiagram
    // and parseTreeDiagram).
    static AI_TREE_MARKER = '=== TREE START (parse everything below this line) ===';

    // The block of instructions prepended to every AI export, explaining the
    // indentation/bullet/prefix format well enough that an LLM reading it can
    // understand - and correctly modify - the tree structure below it.
    getAiTreeInstructions() {
        return [
            'The outline below represents a tree-structured flowchart. Format:',
            '- Each line is one node; indentation (4 spaces per level) shows parent/child nesting - a node\'s children are the lines directly below it indented one level deeper.',
            '- Every node line starts with "- ".',
            '- A line prefixed "(solution) " is a Solution node (green).',
            '- A line prefixed "(assumption) " is an Assumption node (pink).',
            '- A line with neither prefix is a plain/neutral node.',
            '- A line may end with a "[color=NAME]" tag (blue, yellow, or empty) to set a non-default color; omit it for plain/solution/assumption nodes.',
            'When editing or regenerating this tree, keep the same indentation, "- " bullets, and prefixes/tags so it can be re-imported.',
            '',
            FlowchartViewer.AI_TREE_MARKER,
            ''
        ].join('\n');
    }

    exportToAi() {
        const treeString = this.getAiTreeInstructions() + this.convertToTreeDiagram();
        
        // Copy to clipboard
        navigator.clipboard.writeText(treeString).then(() => {
            this.showNotification('AI tree copied to clipboard!');
        }).catch(() => {
            // Fallback for older browsers
            const textarea = document.createElement('textarea');
            textarea.value = treeString;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            try {
                document.execCommand('copy');
                this.showNotification('AI tree copied to clipboard!');
            } catch (err) {
                this.showNotification('Failed to copy. Please copy manually.');
            }
            document.body.removeChild(textarea);
        });
    }

    getColorMetadataSuffix(color) {
        if (!color) return '';
        const normalized = (color || '').toLowerCase();
        const colorNames = {
            '#00a67e': 'green',
            '#e75480': 'pink',
            '#0074d9': 'blue',
            '#ffcc00': 'yellow',
            '#323a4a': 'empty'
        };
        const token = colorNames[normalized] || color;
        if (token === 'green' || token === 'pink') return '';
        return ` [color=${token}]`;
    }

    parseColorMetadata(name) {
        let text = name || '';
        let color = undefined;
        const match = text.match(/\s*\[color\s*[:=]\s*([^\]]+)\]$/i);
        if (match) {
            const token = (match[1] || '').trim().toLowerCase();
            const colorMap = {
                'green': '#00a67e',
                'pink': '#e75480',
                'blue': '#0074d9',
                'yellow': '#ffcc00',
                'empty': '#323a4a',
                '#00a67e': '#00a67e',
                '#e75480': '#e75480',
                '#0074d9': '#0074d9',
                '#ffcc00': '#ffcc00',
                '#323a4a': '#323a4a'
            };
            color = colorMap[token];
            text = text.substring(0, match.index).trimEnd();
        }
        return { name: text, color };
    }

    convertToTreeDiagram() {
        // Don't try to guess/unwrap the "real" root here. A node with a blank name or no
        // color (including the invisible wrapper root, or a leftover placeholder that a
        // real child got added under) simply produces no bullet line for itself below -
        // its children are still visited and exported normally, so nothing gets dropped.
        const treeData = this.rootData;

        const lines = [];
        const prefixMap = {
            '#00a67e': '(solution) ',
            '#e75480': '(assumption) '
        };

        const getLabel = (node) => {
            let name = node.name || '';
            // Node names for Assumption (pink) nodes already carry a literal
            // "Assumption: " prefix baked into their data (see getNodeNameFromInput) -
            // strip it here so it isn't doubled up with the "(assumption)" marker below.
            if (name.startsWith('Assumption: ')) {
                name = name.substring('Assumption: '.length);
            }
            // Remove "(Simplify?)" suffix for display
            if (name.endsWith(' (Simplify?)')) {
                name = name.substring(0, name.length - ' (Simplify?)'.length);
            }
            const prefix = prefixMap[node.color] || '';
            const colorSuffix = this.getColorMetadataSuffix(node.color);
            return prefix + name + colorSuffix;
        };

        const buildTree = (node, depth = 0) => {
            const label = getLabel(node);
            const hasLabel = Boolean(label && label.trim());
            if (hasLabel) {
                const indent = '    '.repeat(depth);
                lines.push(`${indent}- ${label}`);
            }

            if (node.children && node.children.length > 0) {
                // Visit every child, even placeholder or blank-named ones - a node created
                // without a name or color (or a still-unconverted placeholder that had a
                // real child added under it) must not hide real content beneath it. Nodes
                // that themselves produce no label are simply skipped when printing, and
                // their children are kept at the same depth as their nearest labeled
                // ancestor so the indentation stays meaningful.
                node.children.forEach(child => {
                    buildTree(child, hasLabel ? depth + 1 : depth);
                });
            }
        };

        buildTree(treeData);
        return lines.join('\n');
    }

    // ===== AI IMPORT (Auto-read from clipboard) =====
    importFromAi() {
        // Try to read from clipboard
        navigator.clipboard.readText().then(text => {
            if (!text || !text.trim()) {
                this.showNotification('Clipboard is empty. Copy a tree diagram first.');
                return;
            }
            this.processAiTree(text);
        }).catch(() => {
            // Fallback: prompt user to paste
            const text = prompt('Paste the AI tree diagram:');
            if (text && text.trim()) {
                this.processAiTree(text);
            } else {
                this.showNotification('No text provided.');
            }
        });
    }

    processAiTree(text) {
        try {
            const tree = this.parseTreeDiagram(text);
            if (!tree) {
                this.showNotification('Failed to parse the tree diagram. Please check the format.');
                return;
            }

            // Apply colors based on explicit prefixes or encoded metadata; leave plain nodes uncolored
            const applyColors = (node) => {
                let name = node.name || '';
                let color = undefined;
                const parsed = this.parseColorMetadata(name);
                name = parsed.name;
                color = parsed.color;
                
                if (name.startsWith('(solution) ')) {
                    name = name.substring('(solution) '.length);
                    color = '#00a67e';
                } else if (name.startsWith('(assumption) ')) {
                    name = name.substring('(assumption) '.length);
                    color = '#e75480';
                }
                
                // Assumption (pink) nodes carry a literal "Assumption: " prefix baked
                // into their name everywhere else in the app (see getNodeNameFromInput) -
                // restore it here so an AI-imported assumption node behaves the same as
                // one created through the UI (node text, edit popup stripping, etc.)
                if (color === '#e75480' && !name.startsWith('Assumption: ')) {
                    name = 'Assumption: ' + name;
                }
                
                node.name = name;
                if (color) {
                    node.color = color;
                } else {
                    delete node.color;
                }

                // "[color=empty]" marks a placeholder "add new" stub (see
                // createPlaceholderNode), but isPlaceholderNodeData checks the explicit
                // _isPlaceholder flag, not color - without this, "Hide Placeholders"
                // (and everything else gated on that flag) silently does nothing for
                // every stub in an AI-imported tree.
                if (!name.trim() && color === this.getPlaceholderColor()) {
                    node._isPlaceholder = true;
                }

                if (node.children) {
                    node.children.forEach(child => applyColors(child));
                }
            };

            applyColors(tree);

            // Save current state
            if (this.rootData) {
                this.pushUndo();
            }

            // Ensure rightmost placeholder nodes
            this.rootData = this.wrapRootWithPlaceholder(tree);
            this.ensureRightmostPlaceholderNodes(this.rootData);
            
            // Clear custom connections
            this.customConnections = [];
            
            // Render the flowchart
            this.renderFlowchart(this.rootData);
            this.autosave();
            
            this.showNotification('Flowchart generated from AI tree!');
            
        } catch (error) {
            this.showNotification('Error parsing tree: ' + error.message);
        }
    }

    parseTreeDiagram(text) {
        // If this text still has the AI-export instructions block at the top (either
        // pasted back unchanged, or echoed back by the AI along with its response),
        // ignore everything up to and including the marker line - only what follows
        // it is actual tree data.
        const markerIndex = text.indexOf(FlowchartViewer.AI_TREE_MARKER);
        if (markerIndex !== -1) {
            text = text.slice(markerIndex + FlowchartViewer.AI_TREE_MARKER.length);
        }

        const lines = text.split('\n')
            .map(line => line.replace(/\r$/, ''))
            .filter(line => line.trim());

        if (lines.length === 0) return null;

        const parsedLines = [];
        for (const line of lines) {
            const leadingSpaces = line.length - line.trimStart().length;
            const trimmed = line.trim();
            const bulletMatch = trimmed.match(/^[-*]\s+(.*)$/);
            const content = bulletMatch ? bulletMatch[1].trim() : trimmed.trim();

            if (!content) continue;
            parsedLines.push({ leadingSpaces, content });
        }

        if (parsedLines.length === 0) return null;

        const positiveIndents = parsedLines
            .map(item => item.leadingSpaces)
            .filter(count => count > 0);

        let indentUnit = 4;
        if (positiveIndents.length > 0) {
            let gcd = positiveIndents[0];
            for (const indent of positiveIndents.slice(1)) {
                let a = gcd;
                let b = indent;
                while (b) {
                    const remainder = a % b;
                    a = b;
                    b = remainder;
                }
                gcd = a;
            }
            if (gcd > 0) indentUnit = gcd;
        }

        const root = { name: '', color: '#00a67e' };
        const stack = [];

        for (const item of parsedLines) {
            const depth = item.leadingSpaces === 0 ? 0 : Math.round(item.leadingSpaces / indentUnit);
            const node = { name: item.content, color: '#00a67e' };

            while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
                stack.pop();
            }

            if (stack.length === 0) {
                root.name = node.name;
                root.children = root.children || [];
                if (!root.children.some(child => child.name === node.name)) {
                    root.children.push(node);
                }
                stack.push({ node, depth });
            } else {
                const parent = stack[stack.length - 1].node;
                if (!parent.children) parent.children = [];
                parent.children.push(node);
                stack.push({ node, depth });
            }
        }

        if (root.children && root.children.length === 1) {
            return root.children[0];
        }

        return root;
    }

    // ===== END AI IMPORT/EXPORT =====

    // scope 'chart': only the open flowchart; otherwise everything (Export All).
    showExportPopup(scope) {
        const chartOnly = scope === 'chart' && this.currentSlotIndex !== null && !!this.flowchartList[this.currentSlotIndex];
        this._exportScope = chartOnly ? 'chart' : 'all';
        // Always snapshot current state before exporting
        this.saveCurrentFlowchart();
        const title = this.exportPopup.firstElementChild;
        if (title) title.textContent = chartOnly ? `Exported flowchart: ${this.flowchartList[this.currentSlotIndex].title}` : 'Exported Flowcharts';
        // "Leave out pictures" (kept on this device): the same export, text only.
        let noPics = false;
        try { noPics = localStorage.getItem('export-no-pictures') === '1'; } catch (e) { /* private mode */ }
        let box = document.getElementById('export-no-pics');
        if (!box) {
            const lab = document.createElement('label');
            lab.style.cssText = 'display:flex; align-items:center; gap:6px; margin-top:8px; font-size:14px; cursor:pointer;';
            box = document.createElement('input');
            box.type = 'checkbox';
            box.id = 'export-no-pics';
            const info = document.createElement('span');
            info.id = 'export-size';
            info.style.cssText = 'opacity:0.65; margin-left:auto;';
            lab.append(box, ' Leave out pictures (text only - importing it brings no pictures back)', info);
            this.exportTextarea.after(lab);
            box.addEventListener('change', () => {
                try { localStorage.setItem('export-no-pictures', box.checked ? '1' : '0'); } catch (e) { /* not kept */ }
                if (this._exportMake) { this.exportTextarea.value = this._exportMake(); this.exportTextarea.select(); this.showExportSize(); }
            });
        }
        box.checked = noPics;
        const make = this._exportMake = () => {
            const text = chartOnly ? this.exportChartAsJSON() : this.exportAllAsJSON();
            return document.getElementById('export-no-pics').checked ? this.exportWithoutPictures(text) : text;
        };
        this.exportTextarea.value = make();
        this.showExportSize();
        this.exportPopup.style.display = 'block';
        this.exportTextarea.select();
        // Pictures of flowcharts not opened yet are fetched and the text filled in again.
        const seq = this._exportSeq = (this._exportSeq || 0) + 1;
        const open = chartOnly ? this.flowchartList[this.currentSlotIndex] : undefined;
        if (this.flowchartList.some(it => (open === undefined || it === open) && /"@img:/.test(it.data || ''))) {
            this.exportTextarea.value = 'Collecting the pictures...\n\n' + this.exportTextarea.value;
            this.fillPicturesForExport(open).then((left) => {
                if (seq !== this._exportSeq || this.exportPopup.style.display === 'none') return;
                this.exportTextarea.value = make();
                this.showExportSize();
                if (left) this.showNotification(`${left} flowchart${left === 1 ? ' has' : 's have'} pictures that couldn't be fetched - they're in the export as references only.`, 6000);
            });
        }

        if (!document.getElementById('open-file-export-btn')) {
            const buttonContainer = this.exportPopup.querySelector('div:last-child');
            const openFileBtn = document.createElement('button');
            openFileBtn.id = 'open-file-export-btn';
            openFileBtn.textContent = 'Open Text File';
            openFileBtn.style.cssText = 'font-size:15px; padding:6px 18px; border:1px solid #aaa; border-radius:5px; background:#e0f0ff; cursor:pointer; margin-right:8px;';
            openFileBtn.addEventListener('click', () => this.openFileForExport());
            buttonContainer.insertBefore(openFileBtn, buttonContainer.firstChild);
            
            const saveBtn = document.createElement('button');
            saveBtn.id = 'save-file-export-btn';
            saveBtn.textContent = 'Save to File';
            saveBtn.style.cssText = 'font-size:15px; padding:6px 18px; border:1px solid #aaa; border-radius:5px; background:#e0ffe0; cursor:pointer; margin-right:8px;';
            saveBtn.addEventListener('click', () => this.saveExportToFile());
            buttonContainer.insertBefore(saveBtn, buttonContainer.firstChild);
        }
    }
    
    // The export's size, beside "Leave out pictures".
    showExportSize() {
        const out = document.getElementById('export-size');
        if (!out) return;
        const n = this.exportTextarea.value.length;
        out.textContent = n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
    }

    // An export (JSON text) with every picture taken out: node photos, the notes'
    // pictures and drawings' images, pictures in boards and matrices. Charts inside
    // are JSON text of their own, so those are opened and done the same way.
    exportWithoutPictures(text) {
        const isPic = v => typeof v === 'string' && /^\s*data:image\//.test(v);
        const strip = (x) => {
            if (Array.isArray(x)) return x.filter(v => !isPic(v)).map(strip);
            if (x && typeof x === 'object') {
                const o = {};
                Object.entries(x).forEach(([k, v]) => { if (!isPic(v)) o[k] = strip(v); });
                return o;
            }
            if (typeof x === 'string') {
                if (/^\s*[{[]/.test(x) && x.includes('data:image/')) {
                    try { return JSON.stringify(strip(JSON.parse(x)), null, 2); } catch (e) { /* not JSON */ }
                }
                if (x.includes('data:image/')) return x.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '');
            }
            return x;
        };
        try { return JSON.stringify(strip(JSON.parse(text)), null, 2); } catch (e) { return text; }
    }

    openFileForExport() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.txt,.json,text/plain,application/json';
        input.addEventListener('change', (event) => {
            const file = event.target.files[0];
            if (!file) return;
            
            const reader = new FileReader();
            reader.onload = (e) => {
                try {
                    const content = e.target.result;
                    JSON.parse(content);
                    this.exportTextarea.value = content;
                    this.exportTextarea.select();
                    this.showNotification('File loaded successfully');
                } catch (error) {
                    alert('The file does not contain valid JSON content');
                }
            };
            reader.readAsText(file);
        });
        input.click();
    }
    
    saveExportToFile() {
        const content = this.exportTextarea.value;
        const blob = new Blob([content], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const one = this._exportScope === 'chart' && this.flowchartList[this.currentSlotIndex];
        a.download = one ? `${String(one.title).replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'flowchart'}.txt` : 'flowcharts.txt';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        this.showNotification('File saved');
    }

    importFromText() {
        const text = this.importTextarea.value;
        if (!text.trim()) {
            alert("Paste exported JSON to import.");
            return;
        }
        try {
            const importedData = JSON.parse(text);
            
            let flowchartsToImport = [];
            let globalPayload = null;
            if (Array.isArray(importedData)) {
                flowchartsToImport = importedData;
            } else if (importedData && Array.isArray(importedData.flowcharts)) {
                // The current Export All: flowcharts plus global notes.
                flowchartsToImport = importedData.flowcharts;
                globalPayload = importedData.globalNotes || null;
            } else if (importedData && importedData.tree) {
                flowchartsToImport = [{
                    title: `Imported Flowchart ${this.flowchartList.length + 1}`,
                    data: text
                }];
            } else {
                throw new Error("Invalid format. Expected array of flowcharts or a single flowchart.");
            }
            
            flowchartsToImport = flowchartsToImport.filter(item => item && item.data);
            
            if (flowchartsToImport.length === 0 && !(globalPayload && Array.isArray(globalPayload.tabs) && globalPayload.tabs.length)) {
                alert("No valid flowcharts found in the import data.");
                return;
            }
            
            let saveCurrent = false;
            if (this.currentSlotIndex !== null && this.flowchartList[this.currentSlotIndex]) {
                saveCurrent = confirm("Save the current flowchart before importing?");
            }
            
            if (saveCurrent) {
                this.saveCurrentFlowchart();
            }
            
            // Do NOT reload from localStorage here - we work against the in-memory list
            // so dedup and index adjustments stay consistent
            
            let addedCount = 0;
            flowchartsToImport.forEach(item => {
                try {
                    JSON.parse(item.data);
                    const incomingTitle = item.title || `Imported Flowchart ${this.flowchartList.length + 1}`;

                    // Remove any existing flowchart with the same title
                    const dupeIdx = this.flowchartList.findIndex(f => f.title === incomingTitle);
                    if (dupeIdx !== -1) {
                        this.flowchartList.splice(dupeIdx, 1);
                        // Adjust currentSlotIndex after removal
                        if (this.currentSlotIndex === dupeIdx) {
                            this.currentSlotIndex = null;
                        } else if (this.currentSlotIndex !== null && this.currentSlotIndex > dupeIdx) {
                            this.currentSlotIndex--;
                        }
                    }

                    this.flowchartList.push({
                        title: incomingTitle,
                        data: item.data
                    });
                    addedCount++;
                } catch (e) {
                    console.warn('Skipping invalid flowchart entry:', e);
                }
            });
            
            this.saveFlowchartList();
            this.importPopup.style.display = 'none';
            
            const addedNotes = globalPayload ? this.importGlobalNotes(globalPayload) : 0;
            const notesNote = addedNotes > 0 ? ` and ${addedNotes} global note${addedNotes === 1 ? '' : 's'}` : '';

            if (addedCount > 0) {
                const newIndex = this.flowchartList.length - addedCount;
                this.loadFlowchartFromList(newIndex);
                this.autosave();
                this.showNotification(`Imported ${addedCount} flowchart(s)${notesNote}!`);
            } else if (addedNotes > 0) {
                this.refreshEmbeddedEditors();
                this.renderNotesTabBar();
                this.autosave();
                this.showNotification(`Imported ${addedNotes} global note${addedNotes === 1 ? '' : 's'}!`);
            } else {
                this.showNotification('No valid flowcharts were imported.');
            }
            
        } catch (e) {
            alert("Failed to import. Make sure the format is correct: " + e.message);
        }
    }

    showImportPopup() {
        this.importTextarea.value = '';
        this.importPopup.style.display = 'block';
        this.importTextarea.focus();
        
        if (!document.getElementById('open-file-import-btn')) {
            const buttonContainer = this.importPopup.querySelector('div:last-child');
            const openFileBtn = document.createElement('button');
            openFileBtn.id = 'open-file-import-btn';
            openFileBtn.textContent = 'Open Text File';
            openFileBtn.style.cssText = 'font-size:15px; padding:6px 18px; border:1px solid #aaa; border-radius:5px; background:#e0f0ff; cursor:pointer; margin-right:8px;';
            openFileBtn.addEventListener('click', () => this.openFileForImport());
            buttonContainer.insertBefore(openFileBtn, buttonContainer.firstChild);
        }
    }
    
    openFileForImport() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.txt,.json,text/plain,application/json';
        input.addEventListener('change', (event) => {
            const file = event.target.files[0];
            if (!file) return;
            
            const reader = new FileReader();
            reader.onload = (e) => {
                this.importTextarea.value = e.target.result;
                this.showNotification('File loaded for import');
            };
            reader.readAsText(file);
        });
        input.click();
    }

    parseIndentedText(text) {
        const lines = text.split('\n').filter(line => line.trim().length > 0);
        const rootStack = [];
        let root = null;
        let prevDepth = -1;
        for (let i = 0; i < lines.length; ++i) {
            const line = lines[i];
            const match = line.match(/^(\s*)(.*)$/);
            const depth = Math.floor(match[1].length / 2);
            const name = match[2].trim();
            const node = { name };
            if (depth === 0) {
                root = node;
                rootStack.length = 0;
                rootStack.push(node);
            } else {
                while (rootStack.length > depth) rootStack.pop();
                const parent = rootStack[rootStack.length - 1];
                if (!parent.children) parent.children = [];
                parent.children.push(node);
                rootStack.push(node);
            }
            prevDepth = depth;
        }
        if (!root) throw new Error("No root node found");
        return root;
    }

    getConnectionOffset(conn) {
        if (!conn._offset) conn._offset = 0;
        return conn._offset;
    }
    setConnectionOffset(conn, offset) {
        conn._offset = offset;
    }

    moveSelectedConnection(dx) {
        if (!this.selectedConnection) return;
        this.pushUndo();
        this.setConnectionOffset(this.selectedConnection, this.getConnectionOffset(this.selectedConnection) + dx);
        this.renderFlowchart(this.rootData);
        setTimeout(() => this.selectConnectionByData(this.selectedConnection), 0);
        this.autosave();
    }

    selectConnectionByData(conn) {
        this.selectedConnection = conn;
        this.connectionControlsRow.style.display = 'flex';
        this.connectionControls.style.display = 'flex';
        d3.selectAll('.custom-link').classed('selected', d => d === conn);
    }

    deselectConnection() {
        this.selectedConnection = null;
        this.connectionControlsRow.style.display = 'none';
        this.connectionControls.style.display = 'none';
        d3.selectAll('.custom-link').classed('selected', false);
    }

    selectNode(d) {
        this.selectedNode = d;
        this.nodeControlsRow.style.display = 'none';
        this.nodeControlsRow.innerHTML = '';
    }
    deselectNode() {
        this.selectedNode = null;
        this.nodeControlsRow.style.display = 'none';
        this.nodeControlsRow.innerHTML = '';
        this.refreshRadialButtons();
    }
    deleteSelectedNode() {
        // No-op since delete node button is removed
    }

    deleteSelectedConnection() {
        if (!this.selectedConnection) return;
        this.pushUndo();
        this.customConnections = this.customConnections.filter(conn => conn !== this.selectedConnection);
        this.deselectConnection();
        this.renderFlowchart(this.rootData);
        this.autosave();
    }

    syncTransform() {
        const oldSvg = this.flowchartContainer.querySelector('svg');
        if (oldSvg) {
            this.transform = d3.zoomTransform(oldSvg);
        }
    }

    renderFlowchart(data, options = {}) {
        // (A chart put off while Notes was open on a phone: this is it, being drawn now.)
        this._pendingPhoneRender = null;
        this.updateFoldAllLabels();
        const self = this;
        const { fitView = false, keepTransform = false } = options;
        if (fitView) {
            this.transform = d3.zoomIdentity;
        } else if (!keepTransform) {
            this.syncTransform();
        }
        this.rootData = this.wrapRootWithPlaceholder(data);
        this.ensureRightmostPlaceholderNodes(this.rootData);

        // Every tree-editing action ultimately calls renderFlowchart to reflect the
        // change, so hooking the Morph Matrix resync in here - rather than trying to
        // individually catch every add/delete/reparent/duplicate function that could
        // affect it - guarantees it never misses a change, regardless of which
        // specific action caused it (this runs on genuine tree edits only; simple
        // pan/zoom doesn't call renderFlowchart at all).
        if (this.resyncMorphRows && this.resyncMorphRows()) {
            this.renderMorphPanel();
        }
        
        const contentRoot = this.rootData.children && this.rootData.children.length > 0
            ? this.rootData.children[0]
            : this.rootData;
        this.ensureRightmostPlaceholderNodes(contentRoot);
        
        const rootHierarchy = d3.hierarchy(this.rootData);
        this.updateSimplifyPrefixes(rootHierarchy);
        
        this.flowchartContainer.innerHTML = '';

        // On a phone the chart panel is display:none while Notes is open, which
        // measures as 0x0 - size the drawing to the screen it will fill once shown.
        const width = this.flowchartPanel.clientWidth || window.innerWidth;
        const height = this.flowchartPanel.clientHeight || window.innerHeight;

        const svg = d3.select('#flowchart')
            .append('svg')
            .attr('width', width)
            .attr('height', height)
            .attr('viewBox', `0 0 ${width} ${height}`);

        // Shared clip path for a photo-fill node's image (see isPhotoFillNode
        // below) - SVG <image> has no rx/ry of its own for rounded corners the
        // way <rect> does, so this rounded rect is used to clip it instead.
        // One definition works for every such node since they're all the same
        // fixed size (NODE_WIDTH x PHOTO_FILL_HEIGHT).
        svg.append('defs')
            .append('clipPath')
            .attr('id', 'node-photo-fill-clip')
            .append('rect')
            .attr('x', -this.NODE_WIDTH / 2)
            .attr('y', -this.PHOTO_FILL_HEIGHT / 2)
            .attr('width', this.NODE_WIDTH)
            .attr('height', this.PHOTO_FILL_HEIGHT)
            .attr('rx', 5)
            .attr('ry', 5);

        const g = svg.append('g');
        this._flowchartG = g;

        this.setupZoom(svg, g);

        // While ranking (ideaboard.js) only the two nodes being compared are drawn,
        // with the way down to them. What's hidden stays in the data.
        const only = typeof this.isolatedNodes === 'function' ? this.isolatedNodes() : null;
        const childrenAccessor = d => {
            if (only && only.path.has(d)) {
                return (d.children || []).filter(c => only.path.has(c) || only.whole.has(c) || c === this._pendingEditData
                    || Boolean(this.nodeBeingEdited && c === this.nodeBeingEdited.data));
            }
            if (d._collapsed) return null;
            if (!d.children) return null;
            // The root placeholder (the tree's own top node) is never filtered here since this
            // accessor only ever hides *children* of a node, never the node passed in as root.
            if (this.showPlaceholders) return d.children;
            // The node currently open in the edit popup is always kept, even on the off
            // chance it's flagged placeholder (e.g. via the explicit "Empty" button) -
            // otherwise, with "hide placeholders" on, editing a node and picking that
            // color would yank it off the canvas out from under the person mid-edit.
            const editingData = this.nodeBeingEdited ? this.nodeBeingEdited.data : null;
            // A node carrying a photo or drawing is content, never a hideable stub -
            // otherwise "Empty" on it would make it vanish, picture and all, as soon as
            // its edit popup closed.
            return d.children.filter(child =>
                !this.isPlaceholderNodeData(child) || child === editingData || child === this._pendingEditData
                || Boolean(child._nodePhotoUrl)
            );
        };
        const root = d3.hierarchy(this.rootData, childrenAccessor);
        this._lastRenderedRoot = root;

        this.measureNodeBoxHeights(root);
        // LR: 200 between a parent's and its child's centres - an 80px gap between boxes.
        const primarySpacing = this.orientation === 'LR' ? 200 : this.tbVerticalSpacing;

        if (this.arrangement === 'indented') {
            const secondarySpacing = this.orientation === 'LR' ? this.lrNodeSpacing : this.tbHorizontalSpacing;
            this.applyIndentedLayout(root, secondarySpacing, primarySpacing);
        } else {
            const treeLayout = d3.tree()
                .nodeSize(this.orientation === 'LR' ? [this.lrNodeSpacing, 160] : [this.tbHorizontalSpacing, this.tbVerticalSpacing])
                // By default d3 doubles the separation between nodes that don't share a parent,
                // which is what makes the gap between two sibling trees (measured leaf-to-leaf)
                // balloon far past the gap between plain childless siblings. Using a uniform
                // separation keeps every pair of adjacent nodes at the same minimum distance,
                // whether they're true siblings or the closest edges of two neighboring subtrees -
                // except in TB mode, where a node widened past the 5-line cap (see
                // measureNodeBoxHeights) needs extra room on top of that uniform minimum so its
                // wider box doesn't overlap whatever sits beside it.
                .separation((a, b) => {
                    if (this.orientation === 'LR') return 1;
                    const gapPx = this.tbHorizontalSpacing - this.NODE_WIDTH;
                    const halfA = (a._boxWidth || this.NODE_WIDTH) / 2;
                    const halfB = (b._boxWidth || this.NODE_WIDTH) / 2;
                    return (halfA + halfB + gapPx) / this.tbHorizontalSpacing;
                });
            treeLayout(root);
        }

        this.applyPrimaryAxisSpacing(root, primarySpacing);
        if (typeof this.critHideGroup === 'function') this.critHideGroup(root);

        if (this.orientation === 'LR') {
            root.each(node => {
                const temp = node.x;
                node.x = node.y;
                node.y = temp;
            });
        }

        const cornerRadius = 10;
        const linkGroup = g.append('g')
            .selectAll('path')
            .data(root.links().filter(l => !l.source._hidden && !l.target._hidden))
            .enter()
            .append('path')
            .attr('class', 'link')
            .attr('d', d => {
                const snap10 = v => Math.round(v / 10) * 10;
                return this.computeLinkPathD(snap10(d.source.x), snap10(d.source.y), snap10(d.target.x), snap10(d.target.y), cornerRadius, this.linkEnds(d));
            });
        this._linksDirty = true;
        this.dedupeLinkTrunks();

        if (this.customConnections.length > 0) {
            const nodeMap = new Map();
            root.each(d => {
                nodeMap.set(d.data, d);
            });

            this.customConnections = this.customConnections.filter(conn => {
                return nodeMap.has(conn.source) && nodeMap.has(conn.target);
            });

            const customLinksGroup = g.append('g');

            const verticalEntry = 80;
            const fillet = 10;

            customLinksGroup
                .selectAll('.custom-link-hit')
                .data(this.customConnections)
                .enter()
                .append('path')
                .attr('class', 'custom-link-hit')
                .attr('d', d => {
                    const snap10 = v => Math.round(v / 10) * 10;
                    const source = nodeMap.get(d.source);
                    const target = nodeMap.get(d.target);
                    if (!source || !target) return '';
                    const offset = this.getConnectionOffset(d);
                    const sourceX = snap10(source.x);
                    const sourceY = snap10(source.y);
                    const targetX = snap10(target.x);
                    const targetY = snap10(target.y);
                    const elbowY = snap10(sourceY + 50);
                    const elbowX = snap10(sourceX + offset - 10);
                    const entryY = snap10(targetY - verticalEntry);

                    let path = `M ${sourceX},${sourceY}`;
                    path += ` L ${sourceX},${elbowY - fillet}`;
                    path += ` Q ${sourceX},${elbowY} ${sourceX + Math.sign(offset) * fillet},${elbowY}`;
                    path += ` L ${elbowX - Math.sign(offset) * fillet},${elbowY}`;
                    path += ` Q ${elbowX},${elbowY} ${elbowX},${elbowY + fillet}`;
                    path += ` L ${elbowX},${entryY - fillet}`;
                    path += ` Q ${elbowX},${entryY} ${elbowX + Math.sign(targetX - elbowX) * fillet},${entryY}`;
                    path += ` L ${targetX - Math.sign(targetX - elbowX) * fillet},${entryY}`;
                    path += ` Q ${targetX},${entryY} ${targetX},${entryY + fillet}`;
                    path += ` L ${targetX},${targetY}`;
                    return path;
                })
                .style('fill', 'none')
                .style('stroke', 'rgba(0,0,0,0)')
                .style('stroke-width', 18)
                .style('cursor', 'pointer')
                .on('click', (event, d) => {
                    event.stopPropagation();
                    if (this.selectedConnection === d) {
                        this.deselectConnection();
                    } else {
                        this.selectConnectionByData(d);
                    }
                });

            customLinksGroup
                .selectAll('.custom-link')
                .data(this.customConnections)
                .enter()
                .append('path')
                .attr('class', 'custom-link link')
                .classed('selected', d => d === this.selectedConnection)
                .attr('d', d => {
                    const snap10 = v => Math.round(v / 10) * 10;
                    const source = nodeMap.get(d.source);
                    const target = nodeMap.get(d.target);
                    if (!source || !target) return '';
                    const offset = this.getConnectionOffset(d);
                    const sourceX = snap10(source.x);
                    const sourceY = snap10(source.y);
                    const targetX = snap10(target.x);
                    const targetY = snap10(target.y);
                    const elbowY = snap10(sourceY + 50);
                    const elbowX = snap10(sourceX + offset);
                    const entryY = snap10(targetY - verticalEntry);

                    let path = `M ${sourceX},${sourceY}`;
                    path += ` L ${sourceX},${elbowY - fillet}`;
                    path += ` Q ${sourceX},${elbowY} ${sourceX + Math.sign(offset) * fillet},${elbowY}`;
                    path += ` L ${elbowX - Math.sign(offset) * fillet},${elbowY}`;
                    path += ` Q ${elbowX},${elbowY} ${elbowX},${elbowY + fillet}`;
                    path += ` L ${elbowX},${entryY - fillet}`;
                    path += ` Q ${elbowX},${entryY} ${elbowX + Math.sign(targetX - elbowX) * fillet},${entryY}`;
                    path += ` L ${targetX - Math.sign(targetX - elbowX) * fillet},${entryY}`;
                    path += ` Q ${targetX},${entryY} ${targetX},${entryY + fillet}`;
                    path += ` L ${targetX},${targetY}`;
                    return path;
                })
                .on('click', (event, d) => {
                    event.stopPropagation();
                    if (this.selectedConnection === d) {
                        this.deselectConnection();
                    } else {
                        this.selectConnectionByData(d);
                    }
                });

            d3.select('svg').on('click.deselectconn', (event) => {
                if (event.target.tagName === 'svg') {
                    this.deselectConnection();
                }
            });
        } else {
            d3.select('svg').on('click.deselectconn', null);
            this.deselectConnection();
        }

        // Empty/placeholder nodes are drawn first (painted underneath) and real nodes
        // after (painted on top) - otherwise, as a sticky node slides past an empty
        // stub sitting further along the same row/column, whichever one happened to
        // come later in root.descendants() would visually cover the other, and empty
        // stubs shouldn't be able to obscure a real node passing behind them.
        const orderedDescendants = root.descendants().filter(d => !d._hidden).sort((a, b) =>
            (this.isEmptyIndentedNode(a) ? 0 : 1) - (this.isEmptyIndentedNode(b) ? 0 : 1)
        );

        const node = g.append('g')
            .selectAll('.node')
            .data(orderedDescendants)
            .enter()
            .append('g')
            .attr('class', 'node')
            .attr('transform', d => {
                const snap10 = v => Math.round(v / 10) * 10;
                return `translate(${snap10(d.x)},${d.y})`;
            })
            .on('mousedown', (event, d) => {
                if (event.button === 0 && event.ctrlKey) {
                    this.startCtrlDragNode(event, d);
                }
            })
            .on('click', (event, d) => {
                if (event.button === 0) {
                    if (this.skipNextNodeClick) {
                        this.skipNextNodeClick = false;
                        return;
                    }
                    event.stopPropagation();
                    // Opens straight away - no waiting to see whether a second click is
                    // coming. (A double-click still folds/unfolds: see 'dblclick' below,
                    // which closes the popup this opened.)
                    this.centerNodeOnMobile(d, () => {
                        this.showNodeEditPopup(d);
                        this.selectNode(d);
                        this.refreshRadialButtons();
                    });
                }
            })
            .on('dblclick', (event, d) => {
                event.stopPropagation();
                if (d && d.data && d.data.children && d.data.children.length > 0) {
                    if (this.nodeBeingEdited) this.hideNodeEditPopup(true);
                    this.toggleNodeCollapse(d);
                }
            })
            .on('contextmenu', (event, d) => {
                event.preventDefault();
                // Long-press (which fires as 'contextmenu' on mobile) is imprecise
                // enough that a press near - but not really on - a node can still
                // register as landing on it, opening the edit popup for a node the
                // person didn't mean to touch. A plain tap already opens the same
                // popup reliably via the 'click' handler above, so on mobile there's
                // no need for long-press to do anything beyond blocking the browser's
                // own native context menu.
                if (window.matchMedia('(max-width: 600px)').matches) return;
                this.showNodeEditPopup(d);
                this.selectNode(d);
                this.refreshRadialButtons();
            });

        const NODE_WIDTH = this.NODE_WIDTH;
        const LINE_HEIGHT = 18;
        const PADDING_Y = 12;
        const FONT_SIZE = 13;
        const FONT_FAMILY = 'Arial, sans-serif';

        const measureTextWidth = (text) => this.measureNodeTextWidth(text);
        const fitWidth = (name, w, inset) => this.nodeFitWidth(name, w, inset);

        const MAX_CENTERED_LINES = 5;
        const WIDTH_STEP = 20;

        function wrapAtWidth(name, width) {
            const words = name.split(/(\s+)/);
            let lines = [];
            let current = '';
            words.forEach(word => {
                const testLine = (current + word).trim();
                if (testLine && measureTextWidth(testLine) > width - 24) {
                    if (current) lines.push(current.trim());
                    current = word.trim();
                } else {
                    current += word;
                }
            });
            if (current.trim()) lines.push(current.trim());
            return lines.length ? lines : [name || ''];
        }

        node.each(function(d) {
            const rawName = d.data.name || '';
            if (rawName) {
                d.data.name = rawName.replace(/^\s*\S/, ch => ch.toUpperCase());
            }
            // Past MAX_CENTERED_LINES, growing the box wider (instead of just
            // taller) keeps it from getting disproportionately tall.
            // A Kanban checklist item has a tick box on its left (kanban.js).
            const inset = typeof d.data._kanban === 'string' && d.data._kanban.startsWith('ck:') ? 14 : 0;
            let boxWidth = fitWidth(d.data.name, NODE_WIDTH, inset);
            let lines = wrapAtWidth(d.data.name, boxWidth - inset);
            while (lines.length > MAX_CENTERED_LINES) {
                boxWidth += WIDTH_STEP;
                lines = wrapAtWidth(d.data.name, boxWidth - inset);
            }
            d._boxWidth = boxWidth;
            d._lines = lines;
        });

        // A node with a photo attached (see captureNodePhotoFromClipboard) gets a
        // small thumbnail preview rendered below its text, inside the same box - the
        // box grows taller to fit it, and the text shifts up by half that extra space
        // so it stays visually centered over the top portion, with the photo filling
        // the newly added bottom portion.
        const PHOTO_H = 80;
        const PHOTO_GAP = 14;
        // A node with no name of its own and a photo attached has nothing else
        // to show, so the photo fills the whole box at a fixed height instead
        // of sitting as a small thumbnail below empty text space.
        const PHOTO_FILL_HEIGHT = this.PHOTO_FILL_HEIGHT;
        const hasPhoto = d => window.nodePhotoOk(d.data._nodePhotoUrl);
        const isPhotoFillNode = d => hasPhoto(d) && !(d.data.name || '').trim();
        const textBoxHeight = d => d._lines.length * LINE_HEIGHT + PADDING_Y;
        const photoExtra = d => (hasPhoto(d) && !isPhotoFillNode(d) ? (PHOTO_H + PHOTO_GAP) : 0);
        const totalBoxHeight = d => isPhotoFillNode(d) ? PHOTO_FILL_HEIGHT : (textBoxHeight(d) + photoExtra(d));
        // Beyond MAX_CENTERED_LINES, the box keeps growing taller downward only
        // instead of staying vertically centered on the tree layout's anchor
        // point - otherwise a long node's top edge crept upward far enough to
        // cover the connector line feeding into it from the row above. The top
        // edge is pinned at the height a MAX_CENTERED_LINES-line box would
        // have; centerOffset shifts the text/photo down to match the box's new
        // (lower) actual center, and is 0 - a no-op - at or under the cap (and
        // for a fixed-height photo-fill node, which never grows past it).
        const cappedHalfHeight = d => isPhotoFillNode(d)
            ? PHOTO_FILL_HEIGHT / 2
            : (Math.min(d._lines.length, MAX_CENTERED_LINES) * LINE_HEIGHT + PADDING_Y + photoExtra(d)) / 2;
        const boxTop = d => -cappedHalfHeight(d);
        const centerOffset = d => boxTop(d) + totalBoxHeight(d) / 2;

        node.append('rect')
        .attr('width', d => d._boxWidth)
        .attr('height', d => totalBoxHeight(d))
        .attr('x', d => -d._boxWidth / 2)
        .attr('y', d => boxTop(d))
        .attr('fill', d => {
            if (this.isPlaceholderNodeData(d.data)) {
                return this.getPlaceholderColor();
            }
            const sourceNodes = new Set(this.customConnections.map(conn => conn.source));
            const hasHierarchicalChildren = d.children && d.children.length > 0;
            const hasCustomConnections = sourceNodes.has(d.data);
            const isParentNode = hasHierarchicalChildren || hasCustomConnections;
            if (isParentNode) {
                return nodeDisplayColor(d.data.color, d.data);
            }
            return nodeDisplayColor(d.data.color, d.data);
        })
        // A rim a little lighter than the node itself (folding is shown by the
        // round chevron under the node, not the outline).
        .attr('stroke', d => {
            // An empty "+" placeholder is the background colour, so its outline
            // is what shows it.
            if (this.isPlaceholderNodeData(d.data)) return (typeof window.flowThemePlaceholderStroke === 'function' && window.flowThemePlaceholderStroke(d.parent)) || '#8a93a3';
            // Highlighted (node menu): a bright orange outline.
            // ... and a card's own (local) criterion (kanban.js) has the same rim.
            if (d.data._hl || d.data._cardCritL) return NODE_HIGHLIGHT;
            return mixWithWhite(nodeDisplayColor(d.data.color, d.data), 0.32);
        })
        .attr('stroke-width', d => ((d.data._hl || d.data._cardCritL) && !this.isPlaceholderNodeData(d.data) ? '3.5px' : '1.5px'))
        .classed('node-hl', d => !!(d.data._hl || d.data._cardCritL));

        node.append('text')
        .attr('text-anchor', 'middle')
        .attr('font-size', FONT_SIZE)
        .attr('font-weight', '400')
        .attr('fill', d => {
            if (this.isPlaceholderNodeData(d.data)) {
                return this.getPlaceholderColor();
            }
            const fill = nodeDisplayColor(d.data.color, d.data);
            const themedText = typeof window.flowThemeTextColor === 'function' ? window.flowThemeTextColor(fill) : null; // themes.js
            if (themedText) return themedText;
            function hexToRgb(hex) {
                if (!hex) return { r: 0, g: 0, b: 0 };
                if (hex[0] === '#') hex = hex.slice(1);
                if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
                const int = parseInt(hex, 16);
                return { r: (int >> 16) & 255, g: (int >> 8) & 255, b: int & 255 };
            }
            const { r, g, b } = hexToRgb(fill);
            const brightness = (r * 299 + g * 587 + b * 114) / 1000;
            return brightness > 150 ? '#1d2430' : '#f1f7f4';
        })
        .selectAll('tspan')
        .data(d => d._lines.map((line, i, arr) => ({
            line,
            y: (i - (arr.length-1)/2) * LINE_HEIGHT + 4 - photoExtra(d) / 2 + centerOffset(d),
            isLast: i === arr.length - 1,
            collapsed: d.data._collapsed
        })))
        .enter()
        .append('tspan')
        .attr('x', 0)
        .attr('y', d => d.y)
        .text(d => d.line);

        // Photo preview for nodes with one attached (see
        // captureNodePhotoFromClipboard) - a small thumbnail under the text
        // normally, or filling the whole box for a node with no name of its
        // own (see isPhotoFillNode above). Clicking it opens the full-size
        // lightbox either way.
        // A photo that fills the whole box (a node with no text) is all there is
        // to click on, so a click on it selects the node like any other (to edit
        // its settings); the full-size view is behind the small magnifier in its
        // corner. A small thumbnail under text keeps click-to-zoom, since the
        // text above it is there to select the node by.
        node.filter(d => hasPhoto(d))
            .append('image')
            .attr('class', 'node-photo')
            // A picture that won't load (missing or broken) is left out rather
            // than drawn as the browser's broken-image icon: remember it and
            // redraw, so the node closes up the space it took.
            .on('error', (event, d) => {
                event.currentTarget.style.display = 'none';
                window.nodePhotoBroken(d.data._nodePhotoUrl, () => this.renderFlowchart(this.rootData));
            })
            .attr('href', d => d.data._nodePhotoUrl)
            .attr('width', d => isPhotoFillNode(d) ? NODE_WIDTH : (d._boxWidth || NODE_WIDTH) - 24)
            .attr('height', d => isPhotoFillNode(d) ? PHOTO_FILL_HEIGHT : PHOTO_H)
            .attr('x', d => isPhotoFillNode(d) ? -NODE_WIDTH / 2 : -((d._boxWidth || NODE_WIDTH) - 24) / 2)
            .attr('y', d => isPhotoFillNode(d) ? boxTop(d) : (totalBoxHeight(d) / 2) - PHOTO_H - 10 + centerOffset(d))
            // Rounds the corners to match the node box's own rounded shape -
            // SVG <image> has no rx/ry of its own the way <rect> does (see the
            // shared clip path set up alongside the SVG itself).
            .attr('clip-path', d => isPhotoFillNode(d) ? 'url(#node-photo-fill-clip)' : null)
            .attr('preserveAspectRatio', d => isPhotoFillNode(d) ? 'xMidYMid slice' : 'xMidYMid meet')
            .style('cursor', d => isPhotoFillNode(d) ? null : (d.data._nodePhotoIsDrawing ? 'pointer' : 'zoom-in'))
            .on('click', (event, d) => {
                if (isPhotoFillNode(d)) return; // bubbles up to the node's own click
                event.stopPropagation();
                if (d.data._nodePhotoIsDrawing) this.openDrawingOverlay(null, d.data);
                else this.openNotesImageLightbox(d.data._nodePhotoUrl);
            })
            .on('mousedown', (event, d) => {
                if (!isPhotoFillNode(d)) event.stopPropagation();
            });

        const zoomBtn = node.filter(d => isPhotoFillNode(d))
            .append('g')
            .attr('class', 'node-photo-zoom')
            .attr('transform', d => `translate(${NODE_WIDTH / 2 - 17},${boxTop(d) + 17})`)
            .style('cursor', d => (d.data._nodePhotoIsDrawing ? 'pointer' : 'zoom-in'))
            .attr('data-drawing', d => (d.data._nodePhotoIsDrawing ? '1' : null))
            .on('click', (event, d) => {
                event.stopPropagation();
                // A drawing opens in the drawing editor, a photo in the viewer.
                if (d.data._nodePhotoIsDrawing) this.openDrawingOverlay(null, d.data);
                else this.openNotesImageLightbox(d.data._nodePhotoUrl);
            })
            .on('mousedown', (event) => event.stopPropagation());
        // Just the glyph, no backing disc; the transparent circle is only there
        // so the whole area around it is clickable.
        zoomBtn.append('circle')
            .attr('r', 15)
            .attr('fill', 'transparent');
        zoomBtn.append('text')
            .attr('text-anchor', 'middle')
            .attr('y', 8)
            .attr('font-size', 24)
            .attr('font-weight', 'normal')
            .style('pointer-events', 'none')
            .style('filter', 'drop-shadow(0 0 2px rgba(0,0,0,0.9))')
            .text(d => (d.data._nodePhotoIsDrawing ? '\u270F\uFE0F' : '\u{1F50D}'));

        const collapseArrowOrientation = this.orientation;

        // Clickable fold arrows. A folded node's ▼ (▶ in LR) unfolds it; an unfolded node
        // with children gets a ▲ just to its right that folds it again.
        const foldSelf = this;
        node.each(function(d) {
            const kids = d.data.children;
            if (!kids || kids.length === 0) return;
            const collapsed = Boolean(d.data._collapsed);
            // Any real child counts, even an empty-named one; only the blank "add here"
            // placeholder stubs don't.
            if (!collapsed && !kids.some(c => c && !foldSelf.isPlaceholderNodeData(c))) return;
            const sel = d3.select(this);
            const btn = sel.append('g')
                .attr('class', 'fold-arrow-btn')
                .style('cursor', 'pointer');
            btn.append('title').text(collapsed ? 'Unfold' : 'Fold');
            // A round button sitting on the node's bottom edge (its right edge
            // left to right), with a chevron: down / right to unfold, up / left
            // to fold.
            const lr = collapseArrowOrientation === 'LR';
            const cx = lr ? d._boxWidth / 2 + 4 : 0;
            const cy = lr ? centerOffset(d) : boxTop(d) + totalBoxHeight(d) + 5;
            btn.append('circle').attr('class', 'fold-badge')
                .attr('cx', cx).attr('cy', cy).attr('r', 14)
                .attr('fill', '#2b3343').attr('stroke', 'rgba(255,255,255,0.12)').attr('stroke-width', 1);
            const chevron = lr
                ? (collapsed ? `M${cx - 2},${cy - 5} l5,5 l-5,5` : `M${cx + 2},${cy - 5} l-5,5 l5,5`)
                : (collapsed ? `M${cx - 5},${cy - 2} l5,5 l5,-5` : `M${cx - 5},${cy + 3} l5,-5 l5,5`);
            btn.append('path').attr('d', chevron)
                .attr('fill', 'none').attr('stroke', '#e6eef8').attr('stroke-width', 2.2)
                .attr('stroke-linecap', 'round').attr('stroke-linejoin', 'round')
                .style('pointer-events', 'none');
            // An open node's button only shows while the pointer is near it (see style.css).
            if (!collapsed) btn.classed('fold-up', true);
            btn.on('mousedown', (event) => event.stopPropagation())
                .on('dblclick', (event) => event.stopPropagation())
                .on('click', (event) => {
                    event.stopPropagation();
                    if (foldSelf.nodeBeingEdited) foldSelf.hideNodeEditPopup(true);
                    foldSelf.toggleNodeCollapse(d);
                });
        });

        // The ▲ shows while the pointer is within a zone around its node - a node's width
        // out to each side, 1.5 node heights above and below (the
        // zone is worked out here rather than drawn as an invisible shape, which would
        // swallow clicks meant for neighbouring nodes).
        {
            const flowSvg = d3.select('#flowchart svg');
            const updateFoldUp = (event) => {
                flowSvg.selectAll('.node').each(function() {
                    const btn = this.querySelector('.fold-arrow-btn.fold-up');
                    if (!btn) return;
                    let show = false;
                    if (event) {
                        const r = this.querySelector('rect').getBoundingClientRect();
                        const padX = r.width;
                        const padY = r.height * 1.5;
                        show = event.clientX >= r.left - padX && event.clientX <= r.right + padX
                            && event.clientY >= r.top - padY && event.clientY <= r.bottom + padY;
                    }
                    btn.classList.toggle('show', show);
                });
            };
            flowSvg.on('mousemove.foldarrow', updateFoldUp)
                .on('mouseleave.foldarrow', () => updateFoldUp(null));
        }

        const isIdentity = (t) => t.k === 1 && t.x === 0 && t.y === 0;
        if (fitView || isIdentity(this.transform)) {
            this._fitPending = true;
            this.applyPendingFit();
        } else {
            g.attr('transform', this.transform);
        }

        this.updateStickyAncestors();

        this.updateUndoRedoButtons();
        this.refreshRadialButtons();
    }

    // Zooms/pans the drawn chart to fit the screen. A chart drawn while its panel
    // is hidden (a phone showing Notes) has no measurable size yet, so the fit
    // stays pending and is applied by applyMobileViewState once it's shown.
    applyPendingFit() {
        if (!this._fitPending) return;
        const g = this._flowchartG;
        const svg = d3.select('#flowchart svg');
        if (!g || svg.empty() || !this._zoomBehavior) return;
        const width = this.flowchartPanel.clientWidth;
        const height = this.flowchartPanel.clientHeight;
        if (!width || !height) return;
        const bounds = g.node().getBBox();
        if (!bounds.width || !bounds.height) return;
        this._fitPending = false;
        const scale = 0.9 / Math.max(bounds.width / width, bounds.height / height);
        const tx = (width - bounds.width * scale) / 2 - bounds.x * scale;
        const ty = (height - bounds.height * scale) / 2 - bounds.y * scale;
        this.transform = d3.zoomIdentity.translate(tx, ty).scale(scale);
        g.attr('transform', this.transform);
        svg.call(this._zoomBehavior.transform, this.transform);
    }

    // Floating quick-add buttons around the currently selected node: left/right add a
    // sibling on that side, below adds a child, above adds a new parent (same action as
    // the "Add Parent" button in the edit popup). Rebuilt on demand rather than kept in
    // sync incrementally, since selection changes and re-renders are both infrequent
    // relative to normal interaction.
    // The phone's strip of node tools (see refreshRadialButtons) goes with them.
    removeNodeToolsStrip() {
        const strip = document.getElementById('node-tools-strip');
        if (strip) strip.remove();
        document.body.classList.remove('node-tools-on');
    }

    refreshRadialButtons() {
        d3.selectAll('.radial-add-btn-layer').remove();
        this.removeNodeToolsStrip();
        if (!this.selectedNode) return;

        const selectedData = this.selectedNode.data;
        if (!selectedData) return;

        const nodeEls = d3.selectAll('#flowchart .node');
        if (nodeEls.empty()) return;
        const containerEl = nodeEls.node().parentNode;
        if (!containerEl) return;
        const container = d3.select(containerEl);

        let targetDatum = null;
        nodeEls.each(function(d) {
            if (d && d.data === selectedData) targetDatum = d;
        });
        if (!targetDatum) return;

        const NODE_WIDTH = this.NODE_WIDTH;
        const LINE_HEIGHT = 18;
        const PADDING_Y = 12;
        const btnWidth = 52;
        const btnHeight = 40;
        const btnClearance = 20;
        const btnSpacing = 10;
        const horizGap = btnClearance + btnWidth / 2;
        const vertGap = btnClearance + btnHeight / 2;
        const DANGER_TEXT = '#ff6b6b';
        const self = this;
        const snap10 = v => Math.round(v / 10) * 10;

        const baseX = snap10(targetDatum.x);
        const baseY = targetDatum.y;
        const lineCount = (targetDatum._lines && targetDatum._lines.length) || 1;
        // Matches the main node rendering above (see there for the full
        // explanation of both isPhotoFillNode and the MAX_CENTERED_LINES
        // downward-only growth), so the radial buttons stay clear of the
        // node's actual box shape instead of assuming a plain centered one.
        const isPhotoFillNode = Boolean(targetDatum.data._nodePhotoUrl) && !(targetDatum.data.name || '').trim();
        const PHOTO_FILL_HEIGHT = this.PHOTO_FILL_HEIGHT;
        const photoExtraHeight = (targetDatum.data._nodePhotoUrl && !isPhotoFillNode) ? (30 + 6) : 0;
        const MAX_CENTERED_LINES = 5;
        const totalHeight = isPhotoFillNode ? PHOTO_FILL_HEIGHT : (lineCount * LINE_HEIGHT + PADDING_Y + photoExtraHeight);
        const cappedHalfHeight = isPhotoFillNode
            ? PHOTO_FILL_HEIGHT / 2
            : (Math.min(lineCount, MAX_CENTERED_LINES) * LINE_HEIGHT + PADDING_Y + photoExtraHeight) / 2;
        const topHalf = cappedHalfHeight;
        const bottomHalf = totalHeight - cappedHalfHeight;

        // Appended last, to the same container that holds every node - not nested inside
        // the selected node's own <g> - so this layer always paints on top of neighboring
        // nodes (e.g. a sibling sitting right where the right-hand button goes) instead of
        // being hidden behind whichever node happens to come later in the draw order.
        const btnLayer = container.append('g').attr('class', 'radial-add-btn-layer');

        const makeRadialBtn = (dx, dy, label, onActivate, danger = false, fontSize = 26) => {
            const btnGroup = btnLayer.append('g')
                .attr('class', 'radial-add-btn')
                .attr('transform', `translate(${baseX + dx},${baseY + dy})`)
                .style('cursor', 'pointer')
                // preventDefault keeps focus in the node's edit field: otherwise
                // pressing the button blurs it, and if the name was just edited that
                // blur saves it and re-renders the whole SVG - destroying this very
                // button before the mouse is released, so the click never lands and
                // the first press on a button appears to do nothing.
                .on('mousedown', (event) => {
                    event.stopPropagation();
                    // Desktop only: on mobile the blur is what dismisses the keyboard
                    // when a button is tapped.
                    if (!window.matchMedia('(max-width: 600px)').matches) event.preventDefault();
                })
                .on('touchstart', (event) => event.stopPropagation())
                .on('click', (event) => {
                    event.stopPropagation();
                    if (self._pendingNodeSave && self.nodeBeingEdited) {
                        self._pendingNodeSave = false;
                        try { self.saveNodeEdit(true); } catch (err) { console.error('Error saving node edit before radial action:', err); }
                    }
                    onActivate();
                });
            btnGroup.append('rect')
                .attr('x', -btnWidth / 2)
                .attr('y', -btnHeight / 2)
                .attr('width', btnWidth)
                .attr('height', btnHeight)
                .attr('rx', 8)
                .attr('ry', 8)
                .style('fill', 'var(--bg)')
                .attr('stroke', 'none');
            btnGroup.append('text')
                .attr('text-anchor', 'middle')
                .attr('dominant-baseline', 'central')
                .attr('fill', danger ? DANGER_TEXT : '#e6eef8')
                .attr('font-size', fontSize)
                .attr('font-weight', 'bold')
                .attr('y', 1)
                .text(label);
        };

        // After a button spawns a new node, move the radial buttons onto that new node
        // instead of leaving them on the original one.
        const focusNewNode = (newData, afterCenter) => {
            if (!newData) return null;
            let found = null;
            d3.hierarchy(self.rootData).each(node => {
                if (node.data === newData) found = node;
            });
            if (found) {
                const renderedNode = self.findRenderedNode(newData) || found;
                self.centerNodeOnMobile(renderedNode, () => {
                    self.selectNode(found);
                    self.refreshRadialButtons();
                    if (afterCenter) afterCenter(found);
                });
            }
            return found;
        };

        const activateAddChild = () => {
            const newChild = self.addChildNode(targetDatum);
            focusNewNode(newChild, (found) => {
                self.showNodeEditPopup(found);
                self.nodeEditInput.value = '';
                self.resizeNodeEditInput();
                self.nodeEditInput.focus();
            });
        };
        const activateAddParent = () => {
            const newParentData = self.addParentNode(targetDatum);
            focusNewNode(newParentData);
        };
        const openNewSiblingPopup = (found) => {
            self.showNodeEditPopup(found);
            self.nodeEditInput.value = '';
            self.resizeNodeEditInput();
            self.nodeEditInput.focus();
        };
        const activateAddSiblingBefore = () => focusNewNode(self.addSiblingNode(targetDatum, -1), openNewSiblingPopup);
        const activateAddSiblingAfter = () => focusNewNode(self.addSiblingNode(targetDatum, 1), openNewSiblingPopup);
        const activateMoveLeft = () => self.moveNodeInSiblings(targetDatum, -1);
        const activateMoveRight = () => self.moveNodeInSiblings(targetDatum, 1);
        const activateMove = () => {
            self.hideNodeEditPopup();
            self.deselectNode();
            self.startMoveNode(targetDatum);
        };
        const activateDelete = () => {
            self.hideNodeEditPopup(false);
            self.selectedNode = null;
            self.deleteNode(targetDatum);
        };
        const activateDeleteAndPromote = () => {
            self.hideNodeEditPopup(false);
            self.selectedNode = null;
            self.deleteNodeAndPromoteChildren(targetDatum);
        };

        const activateMakeConnection = () => {
            self.hideNodeEditPopup();
            self.deselectNode();
            self.startMakeConnection(targetDatum);
        };

        // Fold/unfold, driven by a dedicated button rather than relying on double-click
        // (which is unreliable on mobile once a tap has re-centered the view - the
        // second tap can land on a different element and the browser never fires
        // dblclick at all). Keeps the node selected so the row stays open afterward.
        const canFold = Boolean(targetDatum.data.children && targetDatum.data.children.length > 0);
        const activateFold = () => self.toggleNodeCollapse(targetDatum, true);

        // The "top" +button sits at the same offset in both orientations (see below), so
        // the delete-row above it can be positioned once, independent of orientation.
        const topPlusDy = -(topHalf + vertGap);
        const deleteRowDy = topPlusDy - (btnHeight + btnSpacing);

        const activateAddPhoto = () => self.chooseNodePhoto(targetDatum);
        const activateAddDrawing = () => self.openDrawingOverlay(null, targetDatum.data);

        // Built as a list and evenly spaced around dx=0 so the row is always centered
        // as a whole, whatever combination of buttons ends up in it - rather than each
        // button having a hardcoded offset (which is what made the row look lopsided
        // before). F (fold) always sits immediately left of C (make connection).
        const deleteRowBtns = [];
        // (No F: the round chevron under the node folds it.)
        void activateFold;
        // Fold/unfold everything below this node (⊟ / ⊞) - (Taken off the node's buttons at the user's request - toggleChildrenFold
        // is still there for anything else that uses it.)
        // (No 'C': linking nodes across trees was taken out.)
        deleteRowBtns.push({ label: 'M', activate: activateMove });
        if (targetDatum.parent) {
            deleteRowBtns.push({ label: '✕', activate: activateDelete, danger: true, fontSize: 22 });
            deleteRowBtns.push({ label: 'P', activate: activateDeleteAndPromote, danger: true, fontSize: 20 });
        }
        deleteRowBtns.push({ label: 'H', activate: () => {
            self.pushUndo();
            if (targetDatum.data._hl) delete targetDatum.data._hl; else targetDatum.data._hl = true;
            self.renderFlowchart(self.rootData);
            self.autosave();
            self.refreshRadialButtons();
        } });
        deleteRowBtns.push({ label: '📷', activate: activateAddPhoto, fontSize: 18 });
        deleteRowBtns.push({ label: '🎨', activate: activateAddDrawing, fontSize: 18 });
        // Criteria view (criteria.js): its button, and only the buttons that make
        // sense on the view's own nodes (the criteria and the nodes they belong to).
        const critLock = typeof self.criteriaNodeLock === 'function' ? self.criteriaNodeLock(targetDatum) : null;
        // Links (web addresses / file paths) - kanban.js; a card's node shares the card's.
        if (typeof self.nodeLinkButton === 'function') {
            const lb = self.nodeLinkButton(targetDatum);
            if (lb) deleteRowBtns.push(lb);
        }
        // Phone: a card's notes, opened at this card (kanban.js).
        if (typeof self.nodeNotesButton === 'function' && window.matchMedia('(max-width: 600px)').matches) {
            const nb = self.nodeNotesButton(targetDatum);
            if (nb) deleteRowBtns.unshift(nb);
        }
        if (typeof self.criteriaRowButton === 'function') {
            const b = self.criteriaRowButton(targetDatum);
            if (b) deleteRowBtns.push(...(Array.isArray(b) ? b : [b]));
        }
        // 💡: the node as an idea under every criterion (kanban.js).
        if (typeof self.nodeIdeaButton === 'function') {
            const ib = self.nodeIdeaButton(targetDatum);
            if (ib) deleteRowBtns.push(ib);
        }
        if (critLock && critLock.keep) {
            for (let i = deleteRowBtns.length - 1; i >= 0; i--) {
                if (!critLock.keep.includes(deleteRowBtns[i].label)) deleteRowBtns.splice(i, 1);
            }
        }
        // Several nodes picked (Shift + click, criteria.js) with this one among them:
        // delete, delete keeping children, and highlight act on all of them.
        const picks = self._critPicks && self._critPicks.size > 1 && self._critPicks.has(targetDatum.data) ? Array.from(self._critPicks) : null;
        if (picks) {
            const done = () => {
                if (self._critPicks) self._critPicks.clear();
                if (typeof self.deselectNode === 'function') self.deselectNode();
                self.renderFlowchart(self.rootData);
                self.updateUndoRedoButtons();
                if (self.resyncMorphRows()) self.renderMorphPanel();
                self.autosave();
            };
            // Each node's parent list (children, or the ones put aside by criteria mode).
            const parentList = (data) => {
                let hit = null;
                const walk = (n) => {
                    if (!n || hit) return;
                    ['children', '_critSaved', '_kbColSaved'].forEach((f) => { if (!hit && Array.isArray(n[f]) && n[f].includes(data)) hit = n[f]; });
                    (n.children || []).concat(n._critSaved || [], n._kbColSaved || []).forEach(walk);
                };
                walk(self.rootData);
                return hit;
            };
            const multi = {
                '✕': async () => {
                    if (!(await self.showConfirmDialog(`Delete the ${picks.length} picked nodes and everything under them?`))) return;
                    self.pushUndo();
                    picks.forEach((p) => { const list = parentList(p); if (list) list.splice(list.indexOf(p), 1); });
                    self.customConnections = self.customConnections.filter(c => !picks.includes(c.source) && !picks.includes(c.target));
                    done();
                },
                P: () => {
                    self.pushUndo();
                    picks.forEach((p) => {
                        const list = parentList(p);
                        if (!list) return;
                        const kids = (p.children || []).filter(c => c && !self.isPlaceholderNodeData(c));
                        list.splice(list.indexOf(p), 1, ...kids);
                    });
                    self.customConnections = self.customConnections.filter(c => !picks.includes(c.source) && !picks.includes(c.target));
                    done();
                },
                H: () => {
                    self.pushUndo();
                    const on = !targetDatum.data._hl;
                    picks.forEach((p) => { if (on) p._hl = true; else delete p._hl; });
                    self.renderFlowchart(self.rootData);
                    self.autosave();
                    self.refreshRadialButtons();
                }
            };
            deleteRowBtns.forEach((b) => {
                if (!multi[b.label]) return;
                b.activate = multi[b.label];
                b.title = `${(NODE_BTN_ICONS[b.label] && NODE_BTN_ICONS[b.label].title) || b.label} - all ${picks.length} picked nodes`;
            });
        }
        // ----- Drawn as rounded "pill" groups of icon buttons -----
        // A row above the node - [+ before, ←] [tools] [→, + after] - with + above it
        // for a new parent and + under the node (below its fold button) for a child.
        const TILE = 40;
        const GAP = 6;
        const PAD = 6;
        const PILL_H = TILE + PAD * 2;
        const lr = this.orientation === 'LR';
        // Everything below is placed relative to the selected node.
        btnLayer.attr('transform', `translate(${baseX},${baseY})`);
        const drawBtn = (parent, x, y, item, w = TILE, h = TILE) => {
            const icon = NODE_BTN_ICONS[item.icon] || null;
            const tone = NODE_BTN_TONES[item.tone || (icon && icon.tone) || 'plain'];
            const btnGroup = parent.append('g')
                .attr('class', 'nb-btn')
                .attr('transform', `translate(${x},${y})`)
                .style('cursor', 'pointer')
                // preventDefault keeps focus in the node's edit field (see the
                // note this replaced: a blur would re-render and eat the click).
                .on('mousedown', (event) => {
                    event.stopPropagation();
                    if (!window.matchMedia('(max-width: 600px)').matches) event.preventDefault();
                })
                .on('touchstart', (event) => event.stopPropagation())
                .on('click', (event) => {
                    event.stopPropagation();
                    if (self._pendingNodeSave && self.nodeBeingEdited) {
                        self._pendingNodeSave = false;
                        try { self.saveNodeEdit(true); } catch (err) { console.error('Error saving node edit before radial action:', err); }
                    }
                    item.activate();
                });
            if (item.title || (icon && icon.title)) btnGroup.append('title').text(item.title || icon.title);
            btnGroup.append('rect')
                .attr('class', 'nb-tile')
                .attr('x', -w / 2).attr('y', -h / 2)
                .attr('width', w).attr('height', h)
                .attr('rx', 10).attr('ry', 10)
                .attr('fill', tone.bg)
                .attr('stroke', tone.rim || 'none');
            if (icon && icon.d) {
                btnGroup.append('path')
                    .attr('d', icon.d)
                    .attr('transform', 'translate(-11,-11) scale(0.9167)')
                    .attr('fill', 'none')
                    .attr('stroke', tone.fg)
                    .attr('stroke-width', 2)
                    .attr('stroke-linecap', 'round')
                    .attr('stroke-linejoin', 'round')
                    .style('pointer-events', 'none');
            } else {
                btnGroup.append('text')
                    .attr('text-anchor', 'middle')
                    .attr('dominant-baseline', 'central')
                    .attr('fill', tone.fg)
                    .style('font-size', '20px')
                    .attr('y', 1)
                    .style('pointer-events', 'none')
                    .text(icon ? icon.text : item.label);
            }
        };
        const drawPill = (items, cx, cy, bare) => {
            const w = items.length * TILE + (items.length - 1) * GAP + PAD * 2;
            const pill = btnLayer.append('g').attr('class', 'nb-group');
            // bare: just the buttons, no pill behind them.
            if (!bare) pill.append('rect')
                .attr('class', 'nb-pill')
                .attr('x', cx - w / 2).attr('y', cy - PILL_H / 2)
                .attr('width', w).attr('height', PILL_H)
                .attr('rx', PILL_H / 2).attr('ry', PILL_H / 2)
                .attr('fill', 'rgba(38, 46, 60, 0.94)')
                .attr('stroke', 'rgba(255, 255, 255, 0.10)');
            items.forEach((it, i) => drawBtn(pill, cx - w / 2 + PAD + TILE / 2 + i * (TILE + GAP), cy, it));
            return w;
        };
        const drawPlus = (x, y, activate, title) => drawBtn(btnLayer, x, y, { icon: '+', tone: 'soft', activate, title }, 44, 32);

        const tools = deleteRowBtns.map(btn => Object.assign({}, btn, {
            icon: btn.icon || (btn.label === 'F' ? (targetDatum.data._collapsed ? 'unfold' : 'fold') : btn.label)
        }));
        const phone = window.matchMedia('(max-width: 600px)').matches;
        // The + for a new parent sits right above the node, the row above that
        // (phones have no row by the node, so there it stays on top).
        const plusBetween = !lr && !phone && (!critLock || critLock.parent);
        const plusY = -(topHalf + 12 + 16);
        const rowY = plusBetween ? plusY - 16 - 10 - PILL_H / 2 : -(topHalf + 26 + PILL_H / 2);
        let toolsW = 0;
        if (phone) {
            // Phone: only + and the arrows stay by the node; its other tools take
            // the place of the top strip (wrapping) while it's selected.
            const strip = document.createElement('div');
            strip.id = 'node-tools-strip';
            tools.forEach((it) => {
                const icon = NODE_BTN_ICONS[it.icon] || null;
                const toneName = it.tone || (icon && icon.tone) || 'plain';
                const tone = NODE_BTN_TONES[toneName];
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'nts-btn';
                b.title = it.title || (icon && icon.title) || it.label;
                // Empty fills, like the picture and drawing buttons - only the
                // highlighter keeps its tint.
                b.style.background = it.label === 'H' ? tone.bg : 'transparent';
                b.style.color = tone.fg;
                if (icon && icon.d) b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${icon.d}"/></svg>`;
                else b.textContent = icon ? icon.text : it.label;
                b.addEventListener('mousedown', e => e.preventDefault());
                b.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (self._pendingNodeSave && self.nodeBeingEdited) {
                        self._pendingNodeSave = false;
                        try { self.saveNodeEdit(true); } catch (err) { console.error('Error saving node edit before radial action:', err); }
                    }
                    it.activate();
                });
                strip.appendChild(b);
            });
            document.body.appendChild(strip);
            document.body.classList.add('node-tools-on');
            // The node's round fold button isn't needed while its tools are up.
            d3.selectAll('#flowchart g.node').each(function (nd) {
                const fb = this.querySelector('.fold-arrow-btn');
                if (fb) fb.style.display = (nd && nd.data === targetDatum.data) ? 'none' : '';
            });
        } else {
            toolsW = drawPill(tools, 0, rowY);
        }
        const sides = (!critLock || critLock.sides) && targetDatum.parent;
        if (sides && !lr) {
            // Top-down: the new-sibling + right beside the node, as far from it as the
            // parent's + is above it; the move arrows stay on the row of tools.
            const sideW = TILE + PAD * 2;
            const off = toolsW / 2 + 12 + sideW / 2;
            drawPill([{ icon: '←', label: '←', tone: 'soft', title: 'Move left', activate: () => self.swapNodeWithSibling(-1, targetDatum) }], -off, rowY, true);
            drawPill([{ icon: '→', label: '→', tone: 'soft', title: 'Move right', activate: () => self.swapNodeWithSibling(1, targetDatum) }], off, rowY, true);
            const sx = targetDatum._boxWidth / 2 + 12 + 22; // (the + is 44 wide)
            drawPlus(-sx, 0, activateAddSiblingBefore, 'New sibling before');
            drawPlus(sx, 0, activateAddSiblingAfter, 'New sibling after');
        } else if (sides) {
            const sideW = 2 * TILE + GAP + PAD * 2;
            const off = toolsW / 2 + 12 + sideW / 2;
            drawPill([
                { icon: '+', label: '+', tone: 'soft', title: lr ? 'New sibling above' : 'New sibling before', activate: activateAddSiblingBefore },
                { icon: '←', label: '←', tone: 'soft', title: lr ? 'Move up' : 'Move left', activate: () => self.swapNodeWithSibling(-1, targetDatum) }
            ], -off, rowY, true);
            drawPill([
                { icon: '→', label: '→', tone: 'soft', title: lr ? 'Move down' : 'Move right', activate: () => self.swapNodeWithSibling(1, targetDatum) },
                { icon: '+', label: '+', tone: 'soft', title: lr ? 'New sibling below' : 'New sibling after', activate: activateAddSiblingAfter }
            ], off, rowY, true);
        }
        if (!critLock || critLock.parent) {
            if (lr) drawPlus(-(NODE_WIDTH / 2 + 44), 0, activateAddParent, 'New parent');
            else drawPlus(0, plusBetween ? plusY : rowY - PILL_H / 2 - 12 - 16, activateAddParent, 'New parent');
        }
        if (!critLock || critLock.addChild) {
            if (lr) drawPlus(targetDatum._boxWidth / 2 + 58, 0, activateAddChild, 'New child');
            else {
                // As far below the node as the parent's + is above it - further only
                // when the node has its fold arrow there.
                const kids = targetDatum.data.children || [];
                const hasFold = !!targetDatum.data._collapsed || kids.some(c => c && !this.isPlaceholderNodeData(c));
                drawPlus(0, bottomHalf + (hasFold ? 30 : 12) + 16, activateAddChild, 'New child');
            }
        }
    }

    // A blocking native confirm() turns out to be unreliable in real usage - many
    // browsers auto-suppress repeated dialogs from the same page (Chrome's own
    // "Prevent this page from creating additional dialogs" after a few in a row),
    // and some embedded/kiosk contexts disable them outright - either way it just
    // silently returns false, so a delete button wired straight to confirm() can
    // look like it's doing nothing at all with no error and no visible dialog.
    // This is a real in-page substitute: a small modal built the same
    // dynamically-created/inline-styled way as showNotification below, resolving
    // true/false by which button (or Escape/clicking the backdrop) closed it.
    showConfirmDialog(message, okLabel = 'Delete') {
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            Object.assign(overlay.style, {
                position: 'fixed', inset: '0', zIndex: 10000,
                background: 'rgba(0,0,0,0.5)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
            });

            const box = document.createElement('div');
            Object.assign(box.style, {
                background: 'var(--panel-bg, #222833)', color: 'var(--text, #fff)',
                borderRadius: '8px', padding: '20px', maxWidth: '360px',
                boxShadow: '0 10px 30px rgba(0,0,0,0.4)',
            });

            const text = document.createElement('div');
            text.textContent = message;
            text.style.marginBottom = '16px';
            box.appendChild(text);

            const btnRow = document.createElement('div');
            Object.assign(btnRow.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' });

            const finish = (result) => {
                document.removeEventListener('keydown', onKeydown);
                overlay.remove();
                resolve(result);
            };
            const onKeydown = (e) => {
                if (e.key === 'Escape') finish(false);
                if (e.key === 'Enter') finish(true);
            };

            const cancelBtn = document.createElement('button');
            cancelBtn.textContent = 'Cancel';
            Object.assign(cancelBtn.style, {
                background: 'var(--control-bg, #333)', color: 'var(--text, #fff)',
                border: '1px solid var(--border, #555)', borderRadius: '5px',
                padding: '6px 14px', cursor: 'pointer',
            });
            cancelBtn.addEventListener('click', () => finish(false));

            const okBtn = document.createElement('button');
            okBtn.textContent = okLabel;
            Object.assign(okBtn.style, {
                background: '#c0392b', color: '#fff', border: 'none',
                borderRadius: '5px', padding: '6px 14px', cursor: 'pointer',
            });
            okBtn.addEventListener('click', () => finish(true));

            overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });
            document.addEventListener('keydown', onKeydown);

            btnRow.appendChild(cancelBtn);
            btnRow.appendChild(okBtn);
            box.appendChild(btnRow);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            okBtn.focus();
        });
    }

    showNotification(message, duration = 3000) {
        const notif = document.createElement('div');
        notif.className = 'flowchart-notification';
        notif.textContent = message;
        Object.assign(notif.style, {
            position: 'fixed',
            right: '20px',
            bottom: '20px',
            background: 'rgba(0,0,0,0.85)',
            color: '#fff',
            padding: '10px 14px',
            borderRadius: '6px',
            zIndex: 9999,
            boxShadow: '0 6px 18px rgba(0,0,0,0.3)',
            opacity: '1',
            transition: 'opacity 300ms ease',
            maxWidth: '400px'
        });
        document.body.appendChild(notif);
        setTimeout(() => {
            notif.style.opacity = '0';
            setTimeout(() => {
                try { notif.remove(); } catch (e) {}
            }, 300);
        }, duration);
    }
}

// Initialize the viewer when the page loads. d3 and CKEditor's UMD build (see
// index.html) are deferred scripts listed before this one, and deferred
// scripts run in order, so d3 and window.CKEDITOR are both already available
// by the time this runs - no async wait needed, unlike the old Tiptap ESM
// loader this replaced.
document.addEventListener('DOMContentLoaded', () => {
    // The saved data is read from IndexedDB first (see BigStore), then the app starts.
    BigStore.init().then(() => { new FlowchartViewer(); });
});