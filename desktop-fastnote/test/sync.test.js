// Two PCs sharing settings and favourites through the server (a small in-memory one stands in).
'use strict';
const assert = require('assert');
const { Cloud } = require('../lib/cloud');
const { mix, active } = require('../lib/favs');

const rows = new Map();
let conflictOnce = null; // run once, between a PC's read and its write
const mock = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    const json = (b, s = 200) => ({ ok: s < 300, status: s, json: async () => b });
    const idq = u.searchParams.get('id');
    if (method === 'GET') {
        const r = rows.get(idq.slice(3));
        const out = r ? [JSON.parse(JSON.stringify(r))] : [];
        if (conflictOnce) { const f = conflictOnce; conflictOnce = null; f(); }
        return json(out);
    }
    if (method === 'POST') { const b = JSON.parse(opts.body)[0]; if (rows.has(b.id)) return json({}, 409); rows.set(b.id, b); return json([], 201); }
    if (method === 'PATCH') {
        const id = idq.slice(3);
        const cur = rows.get(id);
        if (!cur || cur.updated_at !== Number(u.searchParams.get('updated_at').slice(3))) return json([]);
        Object.assign(cur, JSON.parse(opts.body));
        return json([cur]);
    }
    return json([], 400);
};

// a PC: its local state, and a sync like main.js does
const pc = (name) => {
    const cloud = new Cloud({ url: 'https://x.supabase.co', key: 'K', syncId: 'acct', fetchImpl: mock });
    const state = { name, ui: {}, programs: {} };
    state.sync = () => cloud.syncUi((remote) => {
        const m = mix(state.ui, state.programs, remote);
        state.ui = m.ui;
        state.programs = m.programs;
        return { data: m.data, changed: m.changed };
    });
    return state;
};
let clock = Date.now();
const now = () => ++clock;
const tabs = x => active(x.programs['code.exe'].favs).map(f => f.tab).sort();

(async () => {
    const a = pc('A');
    const b = pc('B');

    // PC A: hover mode on, a favourite for VS Code, a last pick
    a.ui.hoverMode = { v: true, at: now() };
    a.ui.hoverRadius = { v: 500, at: now() };
    a.programs['code.exe'] = { name: 'Visual Studio Code', favs: [{ tab: 'chart:1', heading: '4|Ideas', at: now() }], last: { tab: 'chart:1', heading: '4|Ideas', at: now() } };
    await a.sync();

    // PC B syncs: the same settings, the same favourite for the same program
    await b.sync();
    assert.strictEqual(b.ui.hoverMode.v, true);
    assert.strictEqual(b.ui.hoverRadius.v, 500);
    assert.deepStrictEqual(tabs(b), ['chart:1']);
    assert.strictEqual(b.programs['code.exe'].last.tab, 'chart:1');

    // B adds a favourite, turns hover mode off and uses another tab last; A deletes the first favourite
    b.programs['code.exe'].favs = [...b.programs['code.exe'].favs, { tab: 'global:2', heading: '__end__', at: now() }];
    b.ui.hoverMode = { v: false, at: now() };
    b.programs['code.exe'].last = { tab: 'global:2', heading: '__end__', at: now() };
    a.programs['code.exe'].favs = [{ tab: 'chart:1', heading: '4|Ideas', at: now(), del: true }];
    await b.sync();
    await a.sync();
    await b.sync();
    assert.deepStrictEqual(tabs(a), ['global:2']);
    assert.deepStrictEqual(tabs(b), ['global:2']);
    assert.strictEqual(a.ui.hoverMode.v, false); // B's newer change
    assert.strictEqual(a.programs['code.exe'].last.tab, 'global:2');

    // another program on one PC only reaches the other
    b.programs['chrome.exe'] = { name: 'Chrome', favs: [{ tab: 'chart:3', heading: '__end__', at: now() }] };
    await b.sync();
    await a.sync();
    assert.deepStrictEqual(active(a.programs['chrome.exe'].favs).map(f => f.tab), ['chart:3']);

    // both PCs write at the same moment: the second finds the row changed, merges and tries again - nothing lost
    a.programs['code.exe'].favs = [...a.programs['code.exe'].favs, { tab: 'chart:7', heading: '__end__', at: now() }];
    b.programs['code.exe'].favs = [...b.programs['code.exe'].favs, { tab: 'chart:8', heading: '__end__', at: now() }];
    conflictOnce = () => { // while A is between reading and writing, B gets its write in
        const r = rows.get('acct::fastnote-ui');
        const m = mix(b.ui, b.programs, r.data);
        b.programs = m.programs;
        Object.assign(r, { updated_at: r.updated_at + 1, data: m.data });
    };
    await a.sync();
    await b.sync();
    await a.sync();
    assert.deepStrictEqual(tabs(a), ['chart:7', 'chart:8', 'global:2']);
    assert.deepStrictEqual(tabs(b), tabs(a));

    // nothing changed: nothing is written
    const before = rows.get('acct::fastnote-ui').updated_at;
    await a.sync();
    assert.strictEqual(rows.get('acct::fastnote-ui').updated_at, before);
    console.log('sync: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
