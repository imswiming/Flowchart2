// The app's interface settings and favourites per program, kept the same on every PC
// that uses the same Sync ID: whether the floating button is shown, the "only when the
// mouse is near" mode and its radius, the last tab/heading used (overall and per
// program) and each program's favourites. (Stays on each PC: the connection itself,
// the button's position on screen, the hotkey and the queue of unsent notes.)
//
// Favourites per program: a program is its exe name (e.g. "code.exe"); each favourite is a tab + heading.
// Two PCs can add and delete favourites at the same time, so the lists are merged
// rather than one replacing the other: every favourite carries when it last changed
// (`at`) and a deleted one is kept as a "tombstone" (`del`) so the deletion spreads too.
// For each favourite the newest change wins; tombstones are dropped after 90 days.
'use strict';

const TOMBSTONE_MS = 90 * 24 * 3600 * 1000;
const favKey = f => `${f.tab}|${f.heading || '__end__'}`;

const clean = (f) => {
    if (!f || typeof f.tab !== 'string' || !f.tab) return null;
    const out = { tab: f.tab, heading: typeof f.heading === 'string' && f.heading ? f.heading : '__end__', at: Number(f.at) || 0 };
    if (f.del) out.del = true;
    return out;
};

// Two lists of one program's favourites -> one.
function mergeFavs(a, b, now = Date.now()) {
    const by = new Map();
    [...(a || []), ...(b || [])].map(clean).filter(Boolean).forEach((f) => {
        const k = favKey(f);
        const cur = by.get(k);
        // newest change wins; at the same time a deletion wins (it can't be un-done by a stale copy)
        if (!cur || f.at > cur.at || (f.at === cur.at && f.del && !cur.del)) by.set(k, f);
    });
    return Array.from(by.values())
        .filter(f => !(f.del && now - f.at > TOMBSTONE_MS))
        .sort((x, y) => (x.at - y.at) || favKey(x).localeCompare(favKey(y)));
}

// { programKey: { name, favs } } x { programKey: { name, favs } } -> merged. The last pick is
// the newer of the two (`last.at`).
const newer = (a, b) => ((a && Number(a.at)) || 0) >= ((b && Number(b.at)) || 0) ? a : b;
function mergePrograms(local, remote, now = Date.now()) {
    const out = {};
    const keys = new Set([...Object.keys(local || {}), ...Object.keys(remote || {})]);
    keys.forEach((k) => {
        const l = (local && local[k]) || {};
        const r = (remote && remote[k]) || {};
        const p = Object.assign({}, l, { name: l.name || r.name || k, favs: mergeFavs(l.favs, r.favs, now) });
        const last = newer(l.last, r.last);
        if (last) p.last = last; else delete p.last;
        out[k] = p;
    });
    return out;
}

// Plain settings: { field: { v: value, at: when it was last changed } }, newest change wins.
function mergeUi(local, remote) {
    const out = {};
    new Set([...Object.keys(local || {}), ...Object.keys(remote || {})]).forEach((k) => {
        const l = local && local[k];
        const r = remote && remote[k];
        const w = newer(l && Number(l.at) > 0 ? l : null, r && Number(r.at) > 0 ? r : null);
        if (w) out[k] = { v: w.v, at: Number(w.at) };
    });
    return out;
}

const active = favs => (favs || []).filter(f => !f.del);

// What goes to the server for the programs: names, favourites and the last pick.
const forServer = (programs) => {
    const out = {};
    Object.keys(programs || {}).forEach((k) => {
        const p = programs[k];
        if (!p || !((p.favs && p.favs.length) || p.last)) return;
        out[k] = { name: p.name || k, favs: p.favs || [] };
        if (p.last && Number(p.last.at) > 0) out[k].last = { tab: p.last.tab, heading: p.last.heading, at: Number(p.last.at) };
    });
    return out;
};

const sameServerData = (a, b) => JSON.stringify(forServer(a)) === JSON.stringify(forServer(b));
const sameUi = (a, b) => JSON.stringify(mergeUi(a, null)) === JSON.stringify(mergeUi(b, null));

// One round of syncing: this PC's settings and programs with what the server holds.
function mix(localUi, localPrograms, remote, now = Date.now()) {
    const rUi = (remote && remote.ui) || {};
    const rPrograms = (remote && remote.programs) || {};
    const ui = mergeUi(localUi, rUi);
    const programs = mergePrograms(localPrograms, rPrograms, now);
    return {
        ui, programs,
        data: { v: 1, ui, programs: forServer(programs) },
        changed: !(sameUi(ui, rUi) && sameServerData(programs, rPrograms))
    };
}

module.exports = { mergeFavs, mergePrograms, mergeUi, active, forServer, sameServerData, sameUi, favKey, mix };
