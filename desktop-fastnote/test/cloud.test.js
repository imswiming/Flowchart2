// Run: node test/cloud.test.js   (no network - a small in-memory Supabase stands in)
'use strict';
const assert = require('assert');
const { Cloud, AuthError, checkProjectUrl } = require('../lib/cloud');

const rows = new Map();
let casConflictOnce = false;
const calls = [];
const mock = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    const json = (b, s = 200) => ({ ok: s < 300, status: s, json: async () => b });
    calls.push(`${method} ${u.pathname.replace('/rest/v1/', '').replace('/auth/v1/', 'auth:')}`);
    if (u.pathname.startsWith('/auth/v1/')) {
        const body = JSON.parse(opts.body);
        if (u.pathname.endsWith('/otp')) return json({}, body.email === 'bad' ? 400 : 200);
        if (u.pathname.endsWith('/verify')) return body.token === '123456' ? json({ access_token: 'A1', refresh_token: 'R1', expires_in: 3600, user: { id: 'acct', email: body.email } }) : json({ msg: 'Token has expired or is invalid' }, 403);
        if (u.pathname.endsWith('/token')) return json({ access_token: 'A2', refresh_token: 'R2', expires_in: 3600, user: { id: 'acct', email: 'a@b.c' } });
    }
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
    let saved = null;
    const c = new Cloud({ url: 'https://x.supabase.co/', key: 'K', fetchImpl: mock, onSession: s => { saved = s; } });
    assert.strictEqual(c.signedIn, false);
    await assert.rejects(() => c.verify('a@b.c', '000000'), /invalid/);
    await c.verify('A@B.c', '123 456');
    assert.strictEqual(c.signedIn, true);
    assert.strictEqual(saved.user.id, 'acct');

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

    // an expired token is refreshed before use
    c.session.expires_at = Math.floor(Date.now() / 1000) - 10;
    await c.getTargets();
    assert.ok(calls.includes('POST auth:token'));
    assert.strictEqual(c.session.access_token, 'A2');

    // no session
    const d = new Cloud({ url: 'https://x', key: 'K', fetchImpl: mock });
    await assert.rejects(() => d.getTargets(), AuthError);
    // sign in by pasting the email's link: Supabase answers with a redirect carrying the session
    const linkMock = async (url, opts = {}) => {
        const u = new URL(url);
        if (u.pathname === '/auth/v1/verify') {
            const good = u.searchParams.get('token') === 'GOOD';
            return { ok: false, status: 302, headers: { get: () => (good ? 'https://site.example/app/#access_token=LA&refresh_token=LR&expires_in=3600&token_type=bearer' : 'https://site.example/app/#error=access_denied&error_description=Email+link+is+invalid+or+has+expired') }, json: async () => ({}) };
        }
        if (u.pathname === '/auth/v1/user') return { ok: true, status: 200, json: async () => ({ id: 'acct', email: 'a@b.c' }) };
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const e = new Cloud({ url: 'https://x.supabase.co', key: 'K', fetchImpl: linkMock });
    await e.verify('a@b.c', 'https://x.supabase.co/auth/v1/verify?token=GOOD&type=magiclink&redirect_to=https://site.example/app/');
    assert.strictEqual(e.session.access_token, 'LA');
    assert.strictEqual(e.session.user.id, 'acct');
    const f = new Cloud({ url: 'https://x.supabase.co', key: 'K', fetchImpl: linkMock });
    await assert.rejects(() => f.verify('a@b.c', 'https://x.supabase.co/auth/v1/verify?token=OLD&type=magiclink'), /invalid or has expired/);
    await assert.rejects(() => f.verify('a@b.c', 'https://evil.example/auth/v1/verify?token=GOOD'), /not the sign-in link/);
    await f.verify('a@b.c', 'https://site.example/app/#access_token=PA&refresh_token=PR&expires_in=3600');
    assert.strictEqual(f.session.access_token, 'PA');

    // the Project URL must be the Supabase one, not the website's address
    assert.strictEqual(checkProjectUrl(' https://abcd1234.supabase.co/ '), 'https://abcd1234.supabase.co');
    assert.strictEqual(checkProjectUrl('https://abcd1234.supabase.co/rest/v1/'), 'https://abcd1234.supabase.co');
    assert.throws(() => checkProjectUrl('https://someone.github.io/Flowchart2/'), /not the Project URL/);
    assert.throws(() => checkProjectUrl(''), /Enter the Project URL/);
    console.log('cloud.js: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
