// Talks to the same Supabase project as the website, with the same three things the
// website asks for: the Project URL, the public (anon) key and the Sync ID. It reads
// the tabs/headings the website publishes and appends notes to the Sync ID's inbox
// row (the website empties the inbox into the chosen note - see fastnote.js there).
'use strict';

const TABLE = 'flowchart_sync';

// The Project URL is the Supabase one (https://<project>.supabase.co) - not the website's address.
// Returns the cleaned URL, or throws a message that says what to use instead.
function checkProjectUrl(raw) {
    const v = String(raw || '').trim().replace(/\/+$/, '');
    if (!v) throw new Error('Enter the Project URL first.');
    const m = /^(https:\/\/[a-z0-9-]+\.supabase\.(?:co|in))(?:\/.*)?$/i.exec(v);
    if (!m) throw new Error('That is not the Project URL. It looks like https://xxxxxxxx.supabase.co - copy it from the website: Cloud Sync > Project URL (not the address of the website itself).');
    return m[1];
}

class Cloud {
    constructor({ url, key, syncId, fetchImpl }) {
        this.url = String(url || '').trim().replace(/\/+$/, '');
        this.key = String(key || '').trim();
        this.syncId = String(syncId || '').trim();
        this.fetch = fetchImpl || ((...a) => fetch(...a));
    }

    get ready() { return !!(this.url && this.key && this.syncId); }

    async rest(method, query, body, prefer) {
        const headers = { apikey: this.key, Authorization: `Bearer ${this.key}`, Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (prefer) headers.Prefer = prefer;
        return this.fetch(`${this.url}/rest/v1/${TABLE}${query}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    }

    rowId(suffix) { return `${this.syncId}::${suffix}`; }

    async getRow(id) {
        const res = await this.rest('GET', `?id=eq.${encodeURIComponent(id)}&select=updated_at,data`);
        if (res.status === 401 || res.status === 403) throw new Error('The server refused the key - check the key and that the setup SQL has been run (supabase-setup.sql).');
        if (!res.ok) throw new Error(`Server error ${res.status}`);
        return (await res.json())[0] || null;
    }

    // Checks the three values: the key works and the Sync ID is one the website has used.
    async check() {
        const row = await this.getRow(this.syncId);
        if (!row) throw new Error('No flowcharts were found under that Sync ID - copy it from the website: Cloud Sync > Sync ID.');
        return true;
    }

    // The tabs and headings the website last published (null if it never has).
    async getTargets() {
        const row = await this.getRow(this.rowId('fastnote-targets'));
        return row && row.data && Array.isArray(row.data.tabs) ? row.data : null;
    }

    // What each tab's note looks like (the website publishes it for the box's panel):
    // { chart, at, tabs: { key: { html, media: { 'image:id': dataUrl } } } }, or null.
    async getPreview() {
        const row = await this.getRow(this.rowId('fastnote-preview'));
        return row && row.data && row.data.tabs && typeof row.data.tabs === 'object' ? row.data : null;
    }

    // Keeps the interface settings and favourites the same on every PC. `mix(remoteData)` merges
    // them with this PC's copy (applying it here) and returns { data, changed }; if the merged
    // data differs from what is stored, it is written back - only if the row is still as read
    // (compare-and-swap), otherwise it goes round again, so two PCs never overwrite each other.
    async syncUi(mix) {
        const id = this.rowId('fastnote-ui');
        for (let attempt = 0; attempt < 6; attempt++) {
            const row = await this.getRow(id);
            const { data, changed } = mix(row ? row.data : null);
            if (!changed) return data;
            if (!row) {
                const res = await this.rest('POST', '', [{ id, updated_at: Date.now(), data }], 'return=minimal');
                if (res.ok) return data;
                if (res.status === 409) continue;
                throw new Error(`Server error ${res.status}`);
            }
            const ts = Number(row.updated_at) || 0;
            const res = await this.rest('PATCH', `?id=eq.${encodeURIComponent(id)}&updated_at=eq.${ts}`, { updated_at: Math.max(Date.now(), ts + 1), data }, 'return=representation');
            if (!res.ok) throw new Error(`Server error ${res.status}`);
            const written = await res.json();
            if (Array.isArray(written) && written.length) return data;
        }
        throw new Error('The server was busy - will try again.');
    }

    // Adds a note to the inbox without ever replacing what's there: read, then write
    // only if the row is still as read (compare-and-swap), else go round again.
    async addToInbox(item) {
        const id = this.rowId('inbox');
        for (let attempt = 0; attempt < 8; attempt++) {
            const row = await this.getRow(id);
            if (!row) {
                const res = await this.rest('POST', '', [{ id, updated_at: Date.now(), data: { items: [item] } }], 'return=minimal');
                if (res.ok) return true;
                if (res.status === 409) continue; // someone created it first
                throw new Error(`Server error ${res.status}`);
            }
            const items = Array.isArray(row.data && row.data.items) ? row.data.items.slice() : [];
            if (items.some(i => i && i.id === item.id)) return true;
            items.push(item);
            const ts = Number(row.updated_at) || 0;
            const res = await this.rest('PATCH', `?id=eq.${encodeURIComponent(id)}&updated_at=eq.${ts}`,
                { updated_at: Math.max(Date.now(), ts + 1), data: { items } }, 'return=representation');
            if (!res.ok) throw new Error(`Server error ${res.status}`);
            const written = await res.json();
            if (Array.isArray(written) && written.length) return true;
        }
        throw new Error('The server was busy - will try again.');
    }
}

module.exports = { Cloud, checkProjectUrl };
