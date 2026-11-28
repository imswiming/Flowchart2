// Run: node test/cloud.test.js   (no network - a small in-memory Supabase stands in)
'use strict';
const assert = require('assert');
const { Cloud, checkProjectUrl } = require('../lib/cloud');

const rows = new Map();
let casConflictOnce = false;
let lastHeaders = null;
const mock = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    lastHeaders = opts.headers;
    const json = (b, s = 200) => ({ ok: s < 300, status: s, json: async () => b });
    const idq = u.searchParams.get('id');
    if (method === 'GET') { const r = rows.get(idq.slice(3)); return json(r ? [r] : []); }
    if (method === 'POST') {
        const b = JSON.parse(opts.body)[0];
        if (rows.has(b.id)) return json({}, 409);
        rows.set(b.id, b); return json([], 201);
    }
    if (method === 'PATCH') {
        const id = idq.slice(3); const cur = rows.get(id);
        if (casConflictOnce) { casConflictOnce = false; cur.updated_at += 5; cur.data.items.push({ id: 'other', text: 'from elsewhere' }); }
        if (!cur || cur.updated_at !== Number(u.searchParams.get('updated_at').slice(3))) return json([]);
        Object.assign(cur, JSON.parse(opts.body)); return json([cur]);
    }
    return json([], 400);
};

(async () => {
    const c = new Cloud({ url: 'https://x.supabase.co/', key: 'ANON', syncId: ' acct ', fetchImpl: mock });
    assert.strictEqual(c.ready, true);
    assert.strictEqual(c.syncId, 'acct');

    // the Sync ID must be one the website has used
    await assert.rejects(() => c.check(), /No flowcharts were found/);
    rows.set('acct', { id: 'acct', updated_at: 1, data: { flowchartList: [] } });
    assert.strictEqual(await c.check(), true);
    assert.strictEqual(lastHeaders.apikey, 'ANON');
    assert.strictEqual(lastHeaders.Authorization, 'Bearer ANON');

    // first note creates the row
    await c.addToInbox({ id: 'n1', text: 'one', tab: 'global:t1', heading: '__end__', at: 1 });
    assert.deepStrictEqual(rows.get('acct::inbox').data.items.map(i => i.id), ['n1']);
    // second appends; the same id twice is added once
    await c.addToInbox({ id: 'n2', text: 'two', tab: 'global:t1', heading: '__end__', at: 2 });
    await c.addToInbox({ id: 'n2', text: 'two', tab: 'global:t1', heading: '__end__', at: 2 });
    assert.deepStrictEqual(rows.get('acct::inbox').data.items.map(i => i.id), ['n1', 'n2']);
    // another writer got in between the read and the write: nothing is lost, the note is added after theirs
    casConflictOnce = true;
    await c.addToInbox({ id: 'n3', text: 'three', tab: 'global:t1', heading: '__end__', at: 3 });
    assert.deepStrictEqual(rows.get('acct::inbox').data.items.map(i => i.id), ['n1', 'n2', 'other', 'n3']);

    // targets
    assert.strictEqual(await c.getTargets(), null);
    rows.set('acct::fastnote-targets', { id: 'acct::fastnote-targets', updated_at: 1, data: { tabs: [{ key: 'global:t1', label: 'G' }] } });
    assert.strictEqual((await c.getTargets()).tabs[0].key, 'global:t1');

    // a refused key is explained
    const denied = new Cloud({ url: 'https://x.supabase.co', key: 'BAD', syncId: 'acct', fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
    await assert.rejects(() => denied.check(), /refused the key/);

    // the Project URL must be the Supabase one, not the website's address
    assert.strictEqual(checkProjectUrl(' https://abcd1234.supabase.co/ '), 'https://abcd1234.supabase.co');
    assert.strictEqual(checkProjectUrl('https://abcd1234.supabase.co/rest/v1/'), 'https://abcd1234.supabase.co');
    assert.throws(() => checkProjectUrl('https://someone.github.io/Flowchart2/'), /not the Project URL/);
    assert.throws(() => checkProjectUrl(''), /Enter the Project URL/);
    console.log('cloud.js: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
