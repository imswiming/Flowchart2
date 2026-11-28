// Talks to the same Supabase project as the website: email-code sign-in, reading the
// tabs/headings the website publishes, and appending notes to the account's inbox row.
// (The website empties the inbox into the chosen note - see fastnote.js there.)
'use strict';

const TABLE = 'flowchart_sync';

class AuthError extends Error {}

// The Project URL is the Supabase one (https://<project>.supabase.co) - not the website's address.
// Returns the cleaned URL, or throws a message that says what to use instead.
function checkProjectUrl(raw) {
    const v = String(raw || '').trim().replace(/\/+$/, '');
    if (!v) throw new Error('Enter the Project URL first.');
    const m = /^(https:\/\/[a-z0-9-]+\.supabase\.(?:co|in))(?:\/.*)?$/i.exec(v);
    if (!m) throw new Error('That is not the Project URL. It looks like https://xxxxxxxx.supabase.co - find it on the website under Cloud Sync > Advanced > Project URL (not the address of the website itself).');
    return m[1];
}

class Cloud {
    // session: { access_token, refresh_token, expires_at, user: { id, email } } or null.
    constructor({ url, key, session, onSession, fetchImpl }) {
        this.url = String(url || '').trim().replace(/\/+$/, '');
        this.key = String(key || '').trim();
        this.session = session || null;
        this.onSession = onSession || (() => {});
        this.fetch = fetchImpl || ((...a) => fetch(...a));
    }

    get signedIn() { return !!(this.session && this.session.access_token); }

    async auth(path, body, { token, query } = {}) {
        const headers = { apikey: this.key, 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await this.fetch(`${this.url}/auth/v1/${path}${query || ''}`, { method: 'POST', headers, body: JSON.stringify(body) });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (res.status === 404 || res.status === 405) throw new Error(`The server at that Project URL didn't answer like Supabase (error ${res.status}). Check the Project URL.`);
            throw new Error(json.msg || json.error_description || json.message || `Sign-in error ${res.status}`);
        }
        return json;
    }

    // Emails a link and a code. create_user false: a mistyped address doesn't make a new account.
    async sendCode(email) {
        await this.auth('otp', { email: String(email).trim().toLowerCase(), create_user: false });
    }

    // `code` is the code from the email - or, when the email only has a link, that link
    // pasted in (copied with "Copy link address", not clicked: a link works once).
    async verify(email, code) {
        const text = String(code || '').trim();
        if (/^https?:\/\//i.test(text)) { await this.verifyLink(text); return; }
        const s = await this.auth('verify', { type: 'email', email: String(email).trim().toLowerCase(), token: text.replace(/\s+/g, '') });
        this.setSession(s);
    }

    // The email's link goes to Supabase, which answers with a redirect to the website carrying
    // the sign-in in its #fragment. Follow it by hand and take the sign-in from there. (A link
    // already opened in the browser, or the website's address with #access_token, works too.)
    async verifyLink(link) {
        let target = link;
        if (!/[#&?]access_token=/.test(link)) {
            let u;
            try { u = new URL(link); } catch (e) { throw new Error('That does not look like the link from the email.'); }
            if (!/\.supabase\.(co|in)$/i.test(u.hostname) || !/\/auth\/v1\/verify/.test(u.pathname)) throw new Error('That is not the sign-in link from the email (it should start with your Project URL).');
            const res = await this.fetch(link, { method: 'GET', redirect: 'manual' });
            const loc = res.headers && res.headers.get && res.headers.get('location');
            if (!loc) throw new Error('The link did not work - it may already have been used or has expired. Send a new email.');
            target = loc;
        }
        const frag = (target.split('#')[1] || target.split('?')[1] || '');
        const p = new URLSearchParams(frag);
        const err = p.get('error_description') || p.get('error');
        if (err) throw new Error(err.replace(/\+/g, ' ') + ' - send a new email and use the newest link.');
        const access = p.get('access_token');
        const refresh = p.get('refresh_token');
        if (!access || !refresh) throw new Error('The link did not contain a sign-in - it may already have been used. Send a new email.');
        const res = await this.fetch(`${this.url}/auth/v1/user`, { headers: { apikey: this.key, Authorization: `Bearer ${access}` } });
        const user = await res.json().catch(() => ({}));
        if (!res.ok || !user.id) throw new Error('Signing in with that link failed. Send a new email.');
        this.setSession({
            access_token: access, refresh_token: refresh, user,
            expires_at: Number(p.get('expires_at')) || (Math.floor(Date.now() / 1000) + (Number(p.get('expires_in')) || 3600))
        });
    }

    setSession(s) {
        this.session = s ? {
            access_token: s.access_token,
            refresh_token: s.refresh_token,
            expires_at: s.expires_at || (Math.floor(Date.now() / 1000) + (s.expires_in || 3600)),
            user: { id: s.user && s.user.id, email: s.user && s.user.email }
        } : null;
        this.onSession(this.session);
    }

    async token() {
        const s = this.session;
        if (!s) throw new AuthError('Not signed in.');
        if (s.expires_at - 90 > Date.now() / 1000) return s.access_token;
        try {
            const r = await this.auth('token', { refresh_token: s.refresh_token }, { query: '?grant_type=refresh_token' });
            this.setSession(Object.assign({ user: s.user }, r, { user: r.user || s.user }));
            return this.session.access_token;
        } catch (err) {
            if (/network|fetch failed|ENOTFOUND|ECONN|ETIMEDOUT/i.test(String(err && (err.message + (err.cause && err.cause.code || ''))))) throw err;
            throw new AuthError('Signed out - sign in again.');
        }
    }

    async rest(method, query, body, prefer) {
        const token = await this.token();
        const headers = { apikey: this.key, Authorization: `Bearer ${token}`, Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (prefer) headers.Prefer = prefer;
        const res = await this.fetch(`${this.url}/rest/v1/${TABLE}${query}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        if (res.status === 401) throw new AuthError('Signed out - sign in again.');
        return res;
    }

    rowId(suffix) {
        if (!this.session || !this.session.user) throw new AuthError('Not signed in.');
        return `${this.session.user.id}::${suffix}`;
    }

    async getRow(suffix) {
        const res = await this.rest('GET', `?id=eq.${encodeURIComponent(this.rowId(suffix))}&select=updated_at,data`);
        if (!res.ok) throw new Error(`Server error ${res.status}`);
        return (await res.json())[0] || null;
    }

    // The tabs and headings the website last published (null if it never has).
    async getTargets() {
        const row = await this.getRow('fastnote-targets');
        return row && row.data && Array.isArray(row.data.tabs) ? row.data : null;
    }

    // Adds a note to the inbox without ever replacing what's there: read, then write
    // only if the row is still as read (compare-and-swap), else go round again.
    async addToInbox(item) {
        for (let attempt = 0; attempt < 8; attempt++) {
            const row = await this.getRow('inbox');
            if (!row) {
                const res = await this.rest('POST', '', [{ id: this.rowId('inbox'), updated_at: Date.now(), data: { items: [item] } }], 'return=minimal');
                if (res.ok) return true;
                if (res.status === 409) continue; // someone created it first
                throw new Error(`Server error ${res.status}`);
            }
            const items = Array.isArray(row.data && row.data.items) ? row.data.items.slice() : [];
            if (items.some(i => i && i.id === item.id)) return true;
            items.push(item);
            const ts = Number(row.updated_at) || 0;
            const res = await this.rest('PATCH', `?id=eq.${encodeURIComponent(this.rowId('inbox'))}&updated_at=eq.${ts}`,
                { updated_at: Math.max(Date.now(), ts + 1), data: { items } }, 'return=representation');
            if (!res.ok) throw new Error(`Server error ${res.status}`);
            const written = await res.json();
            if (Array.isArray(written) && written.length) return true;
        }
        throw new Error('The server was busy - will try again.');
    }
}

module.exports = { Cloud, AuthError, checkProjectUrl };
