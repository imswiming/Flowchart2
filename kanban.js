// ===== Kanban board =====
// Each flowchart can carry a Kanban board (`kanban` in its saved data, so it
// syncs and shares along with everything else). "📋 Kanban" swaps the
// flowchart view for the board and back.
//
//   kanban = {
//     columns: [{ id, name, wip (0 = no limit), policy }],
//     cards:   [{ id, num, title, desc, column, labels: [label ids], assignee,
//                 due ('YYYY-MM-DD' or ''), blocked, blockReason,
//                 checklist: [{ id, text, done }],
//                 created, started, finished, moved (ms timestamps or null) }],
//     labels:  [{ id, name, color }],
//     prefix, nextNum, groupBy: 'none' | 'assignee' | 'label'
//   }
//
// - Cards keep their order in `cards`; a column shows its cards in that order.
// - The first column is the backlog, the last one is "done". A card is
//   "started" the first time it leaves the first column and "finished" while
//   it sits in the last one - Insights works out lead time (created -> done)
//   and cycle time (started -> done) from these.
// - A column's WIP limit is how many cards it should hold at once. Going over
//   is allowed, but the column turns red: finish something before pulling more.
// - A column's policy says when a card is ready to move on (shown under its
//   name).
(function () {
    if (typeof FlowchartViewer === 'undefined') return;

    const DAY = 86400000;
    // Label colours: green, blue, purple, yellow, red, teal, magenta, olive.
    const LABEL_COLORS = ['#1f845a', '#0c66e4', '#6e5dc6', '#e2b203', '#c9372c', '#227d9b', '#ae4787', '#5b7f24'];
    const AVATAR_COLORS = ['#e2735a', '#4c9aff', '#36b37e', '#9f8fef', '#f5a623', '#00b8d9', '#e774bb', '#8f7ee7', '#57d9a3', '#ff8f73'];

    const kbNorm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    // Every card's node in the flowchart has this colour (green once done).
    const CARD_COLOR = '#6e5dc6';
    const CARD_EMOJI = '♠'; // (the playing cards' spade; was 🃏 - names with it are still recognised)
    const ckItem = i => Object.assign({ id: i.id, text: String(i.text || ''), done: !!i.done }, typeof i.note === 'string' && i.note ? { note: i.note } : {});
    const escHtml = v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const blocksHaveText = bs => bs.some(b => (b.textContent || '').trim() || (b.querySelector && b.querySelector('img')));
    const blocksHtml = bs => bs.map(b => b.outerHTML || `<p>${escHtml(b.textContent)}</p>`).join('');
    const ROW_DIVIDER = '━━━━━━'; // (older card notes)
    // Invisible marks at the start of the card notes' own headings: a row's name
    // (one) and the card's title (two).
    const ROW_MARK = '\u2063';
    const TITLE_MARK = '\u2063\u2063';
    // The card notes' "Meeting Notes" Title, above the columns' (its own mark, so
    // it's never taken for a column).
    const MEET_MARK = '\u2060\u2063';
    // The card's criteria (global and its own) in its notes tab.
    const CRIT_MARK = '\u2060\u2060\u2063';
    const CRIT_TITLE = 'Criteria';
    const CRIT_LOCAL = ' (this card only)';
    const MEET_TITLE = 'Meeting Notes';
    const kbModelText = (b) => { let t = ''; for (const ch of b.getChildren()) if (ch.is('$text')) t += ch.data; return t; };
    // A view element's own text, marks and all.
    const kbViewText = (v) => { let t = ''; for (const ch of v.getChildren()) { if (ch.is('$text')) t += ch.data; else if (ch.is('element')) for (const g of ch.getChildren()) if (g.is('$text')) t += g.data; } return t; };
    const kbViewHasText = v => Array.from(v.getChildren()).some(ch => (ch.is('$text') ? !!ch.data.replace(/[\s\u00a0\u2060\u2063\u200b]/g, '') : ch.is('element') && kbViewHasText(ch)));
    const kbIsMeetHead = b => !!(b && b.is && b.is('element', 'heading4') && (kbModelText(b).startsWith(MEET_MARK) || kbModelText(b).startsWith('\u2060\u2060\u2063')));
    // A link's address: web addresses as they are, file paths as file:// links.
    // (Explorer's "Copy as path" puts quotes round it.)
    const kbPlainUrl = u => String(u || '').trim().replace(/^["']+|["']+$/g, '').trim();
    // A picture pasted as a link: the picture itself is the address.
    const kbIsPic = u => /^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,/i.test(String(u || ''));
    const kbShowUrl = u => (kbIsPic(u) ? 'Picture' : String(u || ''));
    // What a link shows: its text, with a small picture in front of a pasted one.
    const kbLinkInner = (u, text) => (kbIsPic(u) ? [el('img', { class: 'kb-lk-thumb', src: u, alt: '', draggable: 'false' }), text] : [text]);
    // Ctrl + V of a picture in a link's box: done(picture, a name for it).
    const kbPastePic = (input, app, done) => input.addEventListener('paste', (e) => {
        const f = Array.from((e.clipboardData && e.clipboardData.files) || []).find(x => /^image\//.test(x.type));
        if (!f) return;
        e.preventDefault();
        e.stopPropagation();
        const fr = new FileReader();
        fr.onload = async () => {
            let src = String(fr.result || '');
            try { src = await app.compressImageDataUrl(src); } catch (err) { /* as it is */ }
            if (!kbIsPic(src)) { app.showNotification('That picture could not be added.'); return; }
            done(src, `Picture ${new Date().toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`);
        };
        fr.onerror = () => app.showNotification('That picture could not be read.');
        fr.readAsDataURL(f);
    });
    const kbHref = (u) => {
        const s = kbPlainUrl(u);
        // Only these kinds of address: anything else (javascript: and the like,
        // which someone sharing the board could have put there) isn't run.
        if (/^(https?|file|ftp):\/\//i.test(s) || /^mailto:/i.test(s) || kbIsPic(s)) return s;
        if (/^[a-z]:[\\/]/i.test(s) || s.startsWith('\\\\') || s.startsWith('/')) return 'file:///' + s.replace(/\\/g, '/').replace(/^\/+/, '');
        return 'https://' + s.replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, '');
    };
    // A folder's icon, or a link's. (In the notes the folder's is followed by an
    // invisible mark, so a line of your own starting with one isn't taken for a link.)
    const kbIsFolder = (u) => {
        const t = kbPlainUrl(u);
        if (!kbHref(t).startsWith('file:')) return false;
        // Ends in a slash, or in a name without a file ending ("v1.2" is no ending).
        return /[\\/]$/.test(t) || !/\.(?=[a-z0-9]*[a-z])[a-z0-9]{1,8}$/i.test(t);
    };
    const LINK_KINDS = ['url', 'folder', 'file'];
    const linkKey = u => kbPlainUrl(u).toLowerCase();
    const kbLinkIcon = u => (kbIsPic(u) ? '📄' : kbIsFolder(u) ? '📁' : kbHref(u).startsWith('file:') ? '📄' : '🔗');
    const FOLDER_MARK = '📁\u2060';
    const FILE_MARK = '📄\u2060';
    const kbNoteLinkText = l => `${{ '📁': FOLDER_MARK, '📄': FILE_MARK }[kbLinkIcon(l.url)] || '🔗'} ${kbLinkText(l)}`;
    // In the notes a card's links are in groups, each under its heading (also
    // told by the invisible mark).
    const WEB_HEAD = '🌐\u2060 Web links';
    const FOLDER_HEAD = '📂\u2060 Folders';
    const FILE_HEAD = '📑\u2060 Files';
    const LINKS_TOP = '\u2060\u2060Links'; // the header above them all
    const isLinkHead = t => t === LINKS_TOP || ['🌐', '📂', '📑', '🏷'].some(i => t.startsWith(`${i}\u2060`));
    const isLinkLine = t => t.startsWith('🔗') || t.startsWith(FOLDER_MARK) || t.startsWith(FILE_MARK) || isLinkHead(t);
    const kbNoteLinkLines = (links) => {
        const all = links || [];
        const groups = (list) => {
            const group = (head, icon) => {
                const of = list.filter(l => kbLinkIcon(l.url) === icon);
                return of.length ? [head].concat(of.map(kbNoteLinkText)) : [];
            };
            return [].concat(group(WEB_HEAD, '🔗'), group(FOLDER_HEAD, '📁'), group(FILE_HEAD, '📄'));
        };
        const lines = groups(all);
        return lines.length ? [LINKS_TOP].concat(lines) : [];
    };
    // A link's short text: its name, else the site (and what was searched for or
    // the page), or the file's name.
    // A file's type (".jpg") goes on the end of its name, if it isn't there.
    const withType = (text, url) => {
        if (kbIsPic(url)) return kbIsPic(text) ? 'Picture' : text;
        const m = kbLinkIcon(url) === '📄' && /\.[a-z0-9]{1,8}$/i.exec(kbPlainUrl(url));
        return m && !text.toLowerCase().endsWith(m[0].toLowerCase()) ? text + m[0] : text;
    };
    const kbLinkText = l => withType(kbLinkName(l), l.url);
    const kbLinkName = (l) => {
        if (String(l.label || '').trim() && l.label.trim() !== String(l.url).trim()) return kbNorm(l.label);
        if (kbIsPic(l.url)) return 'Picture';
        const href = kbHref(l.url);
        const cut = s => (s.length > 60 ? s.slice(0, 57) + '...' : s);
        const dec = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
        if (href.startsWith('file:')) return cut(kbPlainUrl(l.url).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(l.url));
        try {
            const u = new URL(href);
            const host = (u.hostname || u.pathname).replace(/^www\./, '');
            const q = u.searchParams.get('q');
            const last = dec(u.pathname).split('/').filter(Boolean).pop();
            return cut(kbNorm(q ? `${host} - ${q}` : last ? `${host} - ${last}` : host));
        } catch (e) { return cut(String(l.url)); }
    };
    // Browsers don't let a web page open files on the computer: for a file the
    // path is copied too, to paste into File Explorer / Finder.
    // When each link was last opened on this device (to sort the panel by it).
    const OPENED_KEY = 'flowchart-kb-link-opened';
    const linksOpened = () => { try { const m = JSON.parse(localStorage.getItem(OPENED_KEY) || '{}'); return m && typeof m === 'object' ? m : {}; } catch (e) { return {}; } };
    const noteOpened = (u, app) => {
        const m = linksOpened();
        m[kbPlainUrl(u).toLowerCase()] = Date.now();
        const keep = Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 1000);
        try { localStorage.setItem(OPENED_KEY, JSON.stringify(Object.fromEntries(keep))); } catch (e) { /* not kept */ }
        // The panel re-sorts once the click is done.
        if (app && app._kanbanMode && app.kbLinksSort && app.kbLinksSort() === 'opened') setTimeout(() => app.renderKanbanBoard(app.kbScrollState()), 400);
    };
    const kbOpenLink = (e, u, app) => {
        if (kbIsPic(u)) { e.preventDefault(); app.openNotesImageLightbox(u); return; }
        noteOpened(u, app);
        const href = kbHref(u);
        if (!href.startsWith('file:')) return;
        try { navigator.clipboard.writeText(kbPlainUrl(u)); } catch (err) { /* no clipboard */ }
        if (app && app.showNotification) app.showNotification('File path copied - browsers block opening files from a web page, so paste it into File Explorer (or Finder) to open it.', 6000);
    };
    const uid = p => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const now = () => Date.now();
    const el = (tag, props, ...kids) => {
        const e = document.createElement(tag);
        Object.entries(props || {}).forEach(([k, v]) => {
            if (v === undefined || v === null || v === false) return;
            if (k === 'class') e.className = v;
            else if (k === 'text') e.textContent = v;
            else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
            else if (k === 'style') e.style.cssText = v;
            else e.setAttribute(k, v === true ? '' : v);
        });
        kids.flat().forEach(k => { if (k !== null && k !== undefined && k !== false) e.append(k); });
        return e;
    };
    // A card, item or column made an assumption (Pink in the node menu) is pink
    // like any other; the rest have the board's colours.
    // An idea's name for telling duplicates apart: no "(Simplify?)" tag, case
    // and spacing ignored.
    const kbIdeaKey = n => kbNorm(String(n || '').replace(/(\s*\(Simplify\?\))+\s*$/, '')).toLowerCase();
    // A card's checklist items that are options (its Pugh columns, copied under
    // each of its criteria): those with text, not one called "Criteria".
    const kbCardItems = card => (card && Array.isArray(card.checklist) ? card.checklist : [])
        .filter(it => it && String(it.text || '').trim() && !/^criteria$/i.test(String(it.text).replace(/[^\p{L}\p{N} ]/gu, '').trim()));
    // A card's own (local) criterion: blue, with the highlight rim (script.js).
    const LOCAL_CRIT = '#0c66e4';
    const kbNodeColor = (name, color) => (/^(?:[^\p{L}\p{N}]+\s*)?Assumption: /u.test(String(name || '')) ? '#e75480' : color);
    // ----- Bullets under a checklist item -----
    // The bullet points written under an item in a card's notes are nodes under the
    // item's node in the flowchart (sub-bullets under their bullet's node). The notes
    // hold the text; a node is `bl:<item id>:<path>` (path = position, e.g. 0 or 0.1).
    const kbIsBulletNode = c => !!(c && typeof c._kanban === 'string' && c._kanban.startsWith('bl:'));
    // A bullet's pictures and drawings are [[image:id]] / [[drawing:id]] marks in its
    // text: the node shows the first as its picture, and its text without the marks.
    const KB_MEDIA_RE = /\[\[(image|drawing):([a-zA-Z0-9_-]+)\]\]/g;
    const kbMediaMarks = t => Array.from(String(t || '').matchAll(KB_MEDIA_RE), m => ({ mark: m[0], type: m[1], id: m[2] }));
    const kbWithoutMarks = t => kbNorm(String(t || '').replace(KB_MEDIA_RE, ' '));
    const kbIsList = x => x && (x.tagName === 'UL' || x.tagName === 'OL');
    const kbLiText = (li) => {
        const c = li.cloneNode(true);
        c.querySelectorAll('ul,ol').forEach(x => x.remove());
        return kbNorm(c.textContent.replace(/[⁣​]/g, '').replace(/ /g, ' '));
    };
    // The bullets of a list: { text, li, kids }. An empty bullet is skipped (what is
    // under it moves up a level).
    const kbListTree = (list) => {
        const out = [];
        Array.from(list.children).forEach((li) => {
            if (li.tagName !== 'LI') return;
            const sub = [];
            Array.from(li.children).forEach((ch) => { if (kbIsList(ch)) sub.push(...kbListTree(ch)); });
            const text = kbLiText(li);
            if (text) out.push({ text, li, kids: sub }); else out.push(...sub);
        });
        return out;
    };
    const kbNoteDoc = note => new DOMParser().parseFromString(`<body>${note || ''}</body>`, 'text/html');
    const kbBulletTree = (doc) => {
        const out = [];
        Array.from(doc.body.children).forEach((b) => { if (kbIsList(b)) out.push(...kbListTree(b)); });
        return out;
    };
    // The bullets' text and nesting as a string: two notes with the same one need the
    // same nodes.
    const kbBulletSig = (note) => {
        const sig = t => t.map(b => [b.text, sig(b.kids)]);
        return note ? JSON.stringify(sig(kbBulletTree(kbNoteDoc(note)))) : '[]';
    };
    const kbSetLiText = (li, text) => {
        Array.from(li.childNodes).forEach((n) => { if (!(n.nodeType === 1 && kbIsList(n))) n.remove(); });
        li.insertBefore(li.ownerDocument.createTextNode(text), li.firstChild);
    };
    const kbAddLi = (container, text) => {
        let list = Array.from(container.children).filter(kbIsList).pop();
        if (!list) { list = container.ownerDocument.createElement('ul'); container.appendChild(list); }
        const li = container.ownerDocument.createElement('li');
        li.textContent = text;
        list.appendChild(li);
        return li;
    };
    const kbDropLi = (li) => {
        const list = li.parentNode;
        li.remove();
        if (list && !Array.from(list.children).some(x => x.tagName === 'LI')) list.remove();
    };
    // A label's colour as the theme draws it (themes.js).
    const labelColor = (c) => (typeof window.flowThemeLabelColor === 'function' ? window.flowThemeLabelColor(c) : c);
    const darkText = (hex) => {
        const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
        if (!m) return false;
        const n = parseInt(m[1], 16);
        const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
        return (r * 299 + g * 587 + b * 114) / 1000 > 160;
    };
    const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); };
    const initials = (name) => {
        const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return '?';
        return (parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    };
    const avatar = (name, extra) => el('span', {
        class: 'kb-avatar' + (extra ? ' ' + extra : ''), title: name || 'Unassigned',
        style: name ? `background:${AVATAR_COLORS[hash(name) % AVATAR_COLORS.length]}` : '',
        text: name ? initials(name) : ''
    });
    const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const fmtDue = (s) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
        if (!m) return '';
        return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    };
    const days = ms => ms / DAY;
    const fmtDays = (d) => {
        if (!Number.isFinite(d)) return '–';
        if (d < 1) { const h = Math.round(d * 24); return h <= 1 ? '< 1 h' : `${h} h`; }
        return `${d < 10 ? d.toFixed(1) : Math.round(d)} d`;
    };

    // ----- Templates: [name, WIP limit, policy] -----
    const TEMPLATES = {
        basic: {
            name: 'To do / In progress / Done',
            desc: 'The simplest board: three columns.',
            columns: [['To do', 0, ''], ['In progress', 3, 'Someone is working on it now.'], ['Done', 0, 'Finished and checked.']]
        },
        software: {
            name: 'Software team',
            desc: 'Backlog, ready, in progress, in review, done - with WIP limits.',
            columns: [
                ['Backlog', 0, 'Ideas and requests, not yet agreed.'],
                ['Ready', 5, 'Agreed, small enough, acceptance criteria written.'],
                ['In progress', 3, 'Being built. Pull a new card only when one moves on.'],
                ['In review', 2, 'Code review and testing.'],
                ['Done', 0, 'Merged, tested and released.']]
        },
        product: {
            name: 'Product development',
            desc: 'Ideas through design, prototype and test to launch.',
            columns: [
                ['Ideas', 0, ''], ['Design', 3, 'Sketches and CAD under way.'], ['Prototype', 2, 'Being built.'],
                ['Testing', 2, 'Test plan written before it moves here.'], ['Launched', 0, '']]
        },
        content: {
            name: 'Content pipeline',
            desc: 'Ideas, writing, editing, published.',
            columns: [['Ideas', 0, ''], ['Writing', 2, 'Outline agreed.'], ['Editing', 2, 'Full draft in.'], ['Published', 0, 'Live and shared.']]
        },
        personal: {
            name: 'Personal',
            desc: 'To do, doing (two at a time), done.',
            columns: [['To do', 0, ''], ['Doing', 2, 'No more than two things at once.'], ['Done', 0, '']]
        }
    };

    // Runs `fn` once the mouse button / finger is up, so redrawing the board
    // doesn't swallow the click that's under way.
    let pressed = false;
    document.addEventListener('pointerdown', () => { pressed = true; }, true);
    ['pointerup', 'pointercancel'].forEach(t => window.addEventListener(t, () => { pressed = false; }, true));
    const afterClick = (fn) => {
        if (!pressed) { setTimeout(fn, 0); return; }
        let ran = false;
        const go = () => {
            if (ran) return;
            ran = true;
            ['pointerup', 'pointercancel'].forEach(t => window.removeEventListener(t, go, true));
            setTimeout(fn, 30);
        };
        ['pointerup', 'pointercancel'].forEach(t => window.addEventListener(t, go, true));
    };

    const methods = {
        sanitizeKanban(raw) {
            if (!raw || typeof raw !== 'object') return null;
            // Rows: each with its own columns (one unnamed row on older boards).
            const rowSeen = new Set();
            let rows = (Array.isArray(raw.rows) ? raw.rows : []).filter(r => r && typeof r.id === 'string' && !rowSeen.has(r.id) && rowSeen.add(r.id))
                .map(r => ({ id: r.id, name: typeof r.name === 'string' ? r.name : '' }));
            if (!rows.length) rows = [{ id: 'r0', name: '' }];
            const rowIds = new Set(rows.map(r => r.id));
            const columns = (Array.isArray(raw.columns) ? raw.columns : []).filter(c => c && typeof c.id === 'string').map(c => ({
                id: c.id,
                row: rowIds.has(c.row) ? c.row : rows[0].id,
                name: typeof c.name === 'string' ? c.name : 'Column',
                wip: Number.isFinite(+c.wip) && +c.wip > 0 ? Math.round(+c.wip) : 0,
                // 'oldest': the column lists its cards oldest first.
                sort: c.sort === 'oldest' ? 'oldest' : '',
                policy: typeof c.policy === 'string' ? c.policy : ''
            }));
            if (!columns.length) return null;
            // Columns kept grouped by row, in row order.
            const rowOrder = new Map(rows.map((r, i) => [r.id, i]));
            columns.sort((a, b) => rowOrder.get(a.row) - rowOrder.get(b.row));
            // A row without columns goes.
            rows = rows.filter(r => columns.some(c => c.row === r.id));
            const colIds = new Set(columns.map(c => c.id));
            const labels = (Array.isArray(raw.labels) ? raw.labels : []).filter(l => l && typeof l.id === 'string').map(l => ({
                id: l.id, name: typeof l.name === 'string' ? l.name : 'Label',
                color: typeof l.color === 'string' ? l.color : LABEL_COLORS[0],
                // Links of the label, and the card each came from: shared by every card that has it.
                links: Array.isArray(l.links) ? l.links.filter(x => x && typeof x.url === 'string' && x.url.trim()).map(x => ({ label: String(x.label || ''), url: kbPlainUrl(x.url), added: Number.isFinite(x.added) ? x.added : undefined, from: typeof x.from === 'string' && x.from ? x.from : undefined })) : []
            }));
            const labelIds = new Set(labels.map(l => l.id));
            const ts = v => (Number.isFinite(v) ? v : null);
            let maxNum = 0;
            const oneCard = (c) => {
                const num = Number.isFinite(c.num) ? c.num : 0;
                maxNum = Math.max(maxNum, num);
                return {
                    id: c.id, num,
                    title: typeof c.title === 'string' ? c.title : 'Card',
                    desc: typeof c.desc === 'string' ? c.desc : '',
                    column: colIds.has(c.column) ? c.column : columns[0].id,
                    labels: Array.isArray(c.labels) ? c.labels.filter(l => labelIds.has(l)) : [],
                    assignee: typeof c.assignee === 'string' ? c.assignee : '',
                    createdBy: typeof c.createdBy === 'string' ? c.createdBy : '',
                    // When it was last changed, and by whom.
                    editedAt: Number.isFinite(c.editedAt) ? c.editedAt : undefined,
                    editedBy: typeof c.editedBy === 'string' && c.editedBy ? c.editedBy : undefined,
                    // Optional: a category (grouping), who issued it, what it's for, links.
                    category: typeof c.category === 'string' ? c.category : '',
                    issuer: typeof c.issuer === 'string' ? c.issuer : '',
                    purpose: typeof c.purpose === 'string' ? c.purpose : '',
                    links: Array.isArray(c.links) ? c.links.filter(x => x && typeof x.url === 'string' && x.url.trim()).map(x => ({ label: String(x.label || ''), url: kbPlainUrl(x.url), added: Number.isFinite(x.added) ? x.added : undefined })) : [],
                    due: typeof c.due === 'string' ? c.due : '',
                    highlight: !!c.highlight,
                    blocked: !!c.blocked,
                    blockReason: typeof c.blockReason === 'string' ? c.blockReason : '',
                    checklist: Array.isArray(c.checklist) ? c.checklist.filter(i => i && typeof i.id === 'string').map(ckItem) : [],
                    // The checklists for the other columns it has been in.
                    colChecklists: (c.colChecklists && typeof c.colChecklists === 'object') ? Object.fromEntries(Object.entries(c.colChecklists).filter(([kk, v]) => colIds.has(kk) && Array.isArray(v) && v.length).map(([kk, v]) => [kk, v.filter(i => i && typeof i.id === 'string').map(ckItem)])) : undefined,
                    // The card's own notes, per column it has been in (only those with text).
                    notes: (c.notes && typeof c.notes === 'object') ? Object.fromEntries(Object.entries(c.notes).filter(([kk, v]) => colIds.has(kk) && typeof v === 'string' && v)) : undefined,
                    // What's written under "Meeting Notes" at the top of its notes.
                    meetingNotes: typeof c.meetingNotes === 'string' && c.meetingNotes ? c.meetingNotes : undefined,
                    created: ts(c.created) || now(), started: ts(c.started), finished: ts(c.finished), moved: ts(c.moved) || ts(c.created) || now()
                };
            };
            const cardList = v => (Array.isArray(v) ? v : []).filter(c => c && typeof c.id === 'string');
            const cards = cardList(raw.cards).map(oneCard);
            // Archived cards: off the board, kept whole - with their node (and
            // everything built under it) from the flowchart.
            const onBoard = new Set(cards.map(c => c.id));
            const archived = cardList(raw.archived).filter(c => !onBoard.has(c.id)).map(c => Object.assign(oneCard(c), {
                archivedAt: ts(c.archivedAt) || now(), archivedBy: typeof c.archivedBy === 'string' ? c.archivedBy : '',
                node: c.node && typeof c.node === 'object' ? c.node : null
            }));
            // Cards without a number get the next ones.
            let next = Math.max(maxNum + 1, Number.isFinite(raw.nextNum) ? raw.nextNum : 1);
            cards.forEach((c) => { if (!c.num) c.num = next++; });
            return {
                rows, columns, cards, archived, labels,
                // Links and folders added in the Links panel itself (on no card).
                panelLinks: Array.isArray(raw.panelLinks) ? raw.panelLinks.filter(x => x && typeof x.url === 'string' && x.url.trim()).map(x => ({ id: typeof x.id === 'string' ? x.id : uid('pl'), label: String(x.label || ''), url: kbPlainUrl(x.url), added: Number.isFinite(x.added) ? x.added : undefined })) : [],
                // The Links panel's groups (each inside one category), and which group
                // a link is in, by its address.
                linkGroups: (Array.isArray(raw.linkGroups) ? raw.linkGroups : []).filter(g => g && typeof g.id === 'string' && LINK_KINDS.includes(g.kind)).map(g => ({ id: g.id, name: String(g.name || 'Group'), kind: g.kind, scope: typeof g.scope === 'string' ? g.scope : '' })),
                linkGroupOf: Object.fromEntries(Object.entries(raw.linkGroupOf && typeof raw.linkGroupOf === 'object' ? raw.linkGroupOf : {}).filter(([, v]) => typeof v === 'string' && Array.isArray(raw.linkGroups) && raw.linkGroups.some(g => g && g.id === v))),
                // The old Kanban notes tab has been put away (kbRetireNotes).
                notesRetired: !!raw.notesRetired,
                prefix: typeof raw.prefix === 'string' && raw.prefix.trim() ? raw.prefix.trim().slice(0, 8) : 'KB',
                nextNum: next,
                groupBy: ['assignee', 'label', 'category'].includes(raw.groupBy) ? raw.groupBy : 'none',
                notesTabId: typeof raw.notesTabId === 'string' ? raw.notesTabId : null,
                noteTitles: (raw.noteTitles && typeof raw.noteTitles === 'object') ? Object.assign({}, raw.noteTitles) : {},
                // Which column each card's text in the Kanban notes belongs to (the
                // one it was in when the notes were last written).
                noteCols: (raw.noteCols && typeof raw.noteCols === 'object') ? Object.assign({}, raw.noteCols) : {},
                // The hidden notes tab showing one card's own notes.
                cardTabId: typeof raw.cardTabId === 'string' ? raw.cardTabId : null
            };
        },

        kbCards() { return (this.kanban && this.kanban.cards) || []; },
        kbCard(id) { return this.kbCards().find(c => c.id === id) || null; },
        kbColumn(id) { return this.kanban ? this.kanban.columns.find(c => c.id === id) || null : null; },
        kbColIndex(id) { return this.kanban ? this.kanban.columns.findIndex(c => c.id === id) : -1; },
        // Rows: each holds its own columns; the first column of a row is its
        // backlog and the last one its "done".
        kbRows() { return (this.kanban && this.kanban.rows) || []; },
        kbRowCols(rowId) { return this.kanban ? this.kanban.columns.filter(c => c.row === rowId) : []; },
        kbMultiRow() { const r = this.kbRows(); return r.length > 1 || !!(r[0] && r[0].name); },
        kbColPos(id) { const col = this.kbColumn(id); return col ? this.kbRowCols(col.row).indexOf(col) : -1; },
        kbColIsDone(col) { if (!col) return false; const cols = this.kbRowCols(col.row); return cols.length > 1 && cols[cols.length - 1] === col; },
        kbIsDone(card) { return this.kbColIsDone(this.kbColumn(card.column)); },
        kbLabel(id) { return this.kanban ? this.kanban.labels.find(l => l.id === id) || null : null; },
        kbKey(card) { return `${this.kanban.prefix}-${card.num}`; },
        // Whether the open flowchart is shared (sharing.js), and the name this
        // person goes by: the name they joined with, else their sign-in email's
        // first part.
        kbIsShared() {
            const item = this.flowchartList && this.flowchartList[this.currentSlotIndex];
            return !!(item && item.share && item.share.id);
        },
        kbMyName() {
            const saved = (localStorage.getItem('flowchart-guest-name') || '').trim();
            if (saved) return saved;
            const item = this.flowchartList && this.flowchartList[this.currentSlotIndex];
            let email = '';
            try {
                const conn = item && item.share && typeof this.shareConnOf === 'function' ? this.shareConnOf(item) : null;
                email = (conn && conn.email) || '';
            } catch (e) { /* not signed in */ }
            const local = email.split('@')[0] || '';
            if (local) return local.replace(/[._-]+/g, ' ').replace(/(^|\s)\w/g, ch => ch.toUpperCase());
            // Sharing without an email or a name: still somebody, so what they
            // add and change is marked as theirs.
            return item && item.share && item.share.role === 'owner' ? 'Owner' : '';
        },
        kbAssignees() {
            const set = new Set();
            this.kbCards().forEach((c) => { if (c.assignee) set.add(c.assignee); });
            return [...set].sort((a, b) => a.localeCompare(b));
        },

        // ----- Changes, undo / redo -----
        // `fromNotes`: the change came from editing the notes, which are not
        // rewritten while you type in them.
        // A link just added to a card (on it, in the panel, by dragging...) is added
        // to all the card's labels. "remember": only notes what each card has now.
        kbShareNewLinks(remember) {
            const was = this._kbLinkKeys;
            const is = new Map(this.kbCards().map(c => [c.id, new Set((c.links || []).map(l => linkKey(l.url)))]));
            this._kbLinkKeys = is;
            if (remember || !was) return;
            this.kbCards().forEach((card) => {
                const had = was.get(card.id);
                (card.links || []).filter(l => !had || !had.has(linkKey(l.url))).forEach((l) => {
                    this.kbCardLabels(card).forEach((lb) => {
                        if ((lb.links || []).some(x => linkKey(x.url) === linkKey(l.url))) return;
                        lb.links = (lb.links || []).concat({ label: l.label || '', url: kbPlainUrl(l.url), added: l.added || now(), from: card.id });
                    });
                });
            });
        },
        // A card's link renamed: the labels' links that came from it, too.
        kbRenameLabelCopies(card, url, name) {
            this.kbCardLabels(card).forEach(lb => (lb.links || []).forEach((x) => { if (x.from === card.id && linkKey(x.url) === linkKey(url)) x.label = name; }));
        },

        // Cards that changed since last time get the time and your name.
        kbStampCards(initOnly) {
            const sig = c => JSON.stringify([c.title, c.desc, c.column, c.labels, c.assignee, c.due, c.blocked, c.blockReason, c.checklist, c.category, c.issuer, c.purpose, c.links, !!c.highlight]);
            const me = this.kbMyName();
            const old = this._kbCardSigs;
            const next = new Map();
            this.kbCards().forEach((c) => {
                const now = sig(c);
                next.set(c.id, now);
                if (initOnly || !old) return;
                if (old.get(c.id) !== now) {
                    c.editedAt = Date.now();
                    if (me) c.editedBy = me; else delete c.editedBy;
                }
            });
            this._kbCardSigs = next;
        },

        kanbanChanged(fromNotes) {
            try { this.kbFindCardTabCard(); } catch (e) { /* no card notes */ }
            this._kbInChange = true;
            try { this.pullKbCardTabEdits(); } finally { this._kbInChange = false; }
            this.kbShareNewLinks();
            this.kbStampCards();
            this.recordKanbanHistory();
            this.renderKanban();
            if (!fromNotes) this.syncKanbanNotes();
            const shownCard = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
            if (shownCard && !fromNotes) this.writeKbCardTab(shownCard);
            this.syncKanbanFlow();
            this.kbShowCardTab();
            if (shownCard) this.kbRefreshCardTabLinks(shownCard);
            this.autosave();
        },

        // The card notes' tab is in the notes' tab row as soon as there is a card
        // (and goes with the last one).
        kbShowCardTab() {
            const bar = document.getElementById('notes-tab-bar');
            if (!bar) return;
            const want = !!(this.kanban && this.kbCards().length);
            if (want !== !!bar.querySelector('.kb-card-tab')) this.renderNotesTabBar();
        },

        kanbanSnapshot() {
            const k = this.kanban;
            return JSON.stringify(k ? { rows: k.rows, columns: k.columns, cards: k.cards, archived: k.archived || [], labels: k.labels, panelLinks: k.panelLinks || [], linkGroups: k.linkGroups || [], linkGroupOf: k.linkGroupOf || {}, prefix: k.prefix, nextNum: k.nextNum } : null);
        },
        resetKanbanHistory() {
            this._kbUndo = [];
            this._kbRedo = [];
            this._kbLastSnap = this.kanbanSnapshot();
            this.updateUndoRedoButtons();
        },
        recordKanbanHistory() {
            if (!this._kbUndo) this.resetKanbanHistory();
            const snap = this.kanbanSnapshot();
            if (snap === this._kbLastSnap) return;
            this._kbUndo.push(this._kbLastSnap);
            if (this._kbUndo.length > 100) this._kbUndo.shift();
            this._kbRedo = [];
            this._kbLastSnap = snap;
            this.updateUndoRedoButtons();
        },
        restoreKanbanSnapshot(snap) {
            const data = JSON.parse(snap);
            const old = this.kanban || {};
            this.kanban = data ? this.sanitizeKanban(Object.assign(data, { groupBy: old.groupBy, notesTabId: old.notesTabId, noteTitles: old.noteTitles, noteCols: old.noteCols, cardTabId: old.cardTabId, notesRetired: old.notesRetired })) : null;
            this.kbReturnArchivedNodes(old.archived);
            if (this._kbSelected && !this.kbCard(this._kbSelected)) this._kbSelected = null;
            this._kbLastSnap = snap;
            this.kbShareNewLinks(true);
            const pop = document.getElementById('kanban-popup');
            if (pop) pop.remove();
            this.renderKanban();
            this.syncKanbanNotes();
            this.syncKanbanFlow();
            const shown = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
            if (shown) this.writeKbCardTab(shown);
            this.autosave();
            this.updateUndoRedoButtons();
        },
        undoKanban() {
            if (!this._kbUndo || !this._kbUndo.length) return;
            this._kbRedo.push(this.kanbanSnapshot());
            this.restoreKanbanSnapshot(this._kbUndo.pop());
        },
        redoKanban() {
            if (!this._kbRedo || !this._kbRedo.length) return;
            this._kbUndo.push(this.kanbanSnapshot());
            this.restoreKanbanSnapshot(this._kbRedo.pop());
        },

        // ----- Building boards -----
        newKanbanBoard(columns) {
            const old = this.kanban || {};
            this.kanban = {
                rows: [{ id: 'r0', name: '' }],
                columns: columns.map(([name, wip, policy]) => ({ id: uid('kc'), row: 'r0', name, wip: wip || 0, policy: policy || '' })),
                cards: [], archived: old.archived || [], labels: [], panelLinks: old.panelLinks || [], linkGroups: old.linkGroups || [], linkGroupOf: old.linkGroupOf || {}, prefix: 'KB', nextNum: 1, groupBy: 'none', notesRetired: true,
                // The notes tab stays; what was written under old cards goes under "Removed".
                notesTabId: old.notesTabId || null, noteTitles: old.noteTitles || {},
                noteCols: {}, cardTabId: old.cardTabId || null
            };
            return this.kanban;
        },

        kbNewCard(fields) {
            const k = this.kanban;
            const t = now();
            const card = Object.assign({
                id: uid('kb'), num: k.nextNum++, title: 'New card', desc: '', column: k.columns[0].id, labels: [],
                assignee: '', createdBy: this.kbMyName(), due: '', blocked: false, blockReason: '', checklist: [],
                created: t, started: null, finished: null, moved: t
            }, fields || {});
            const i = this.kbColPos(card.column);
            if (i > 0) card.started = card.started || t;
            if (this.kbIsDone(card)) card.finished = card.finished || t;
            return card;
        },

        kbLabelByName(name, create) {
            const k = this.kanban;
            const n = String(name || '').trim();
            if (!n) return null;
            let l = k.labels.find(x => x.name.toLowerCase() === n.toLowerCase());
            if (!l && create) {
                l = { id: uid('kl'), name: n, color: LABEL_COLORS[k.labels.length % LABEL_COLORS.length], links: [] };
                k.labels.push(l);
            }
            return l;
        },

        async applyKanbanTemplate(key) {
            if (this.kbCards().length && !(await this.showConfirmDialog('Replace this board (and its cards) with a new one? Ctrl+Z brings it back.'))) return false;
            const tpl = TEMPLATES[key];
            if (!tpl) return false;
            this.newKanbanBoard(tpl.columns);
            this._kbSelected = null;
            this.kanbanChanged();
            return true;
        },

        // Cards from the Gantt chart's tasks (gantt.js): subtasks and milestones,
        // or main tasks that have none, labelled with their main task.
        importKanbanFromGantt() {
            const tasks = (this.gantt && this.gantt.tasks) || [];
            if (!tasks.length) { this.showNotification('This flowchart has no Gantt chart yet.'); return; }
            if (!this.kanban) this.newKanbanBoard(TEMPLATES.basic.columns);
            const k = this.kanban;
            const cols = k.columns;
            const mains = tasks.filter(t => !t.parent);
            let added = 0;
            mains.forEach((m) => {
                const kids = tasks.filter(t => t.parent === m.id);
                const label = this.kbLabelByName(m.name, true);
                (kids.length ? kids : [m]).forEach((t) => {
                    const done = typeof this.ganttComplete === 'function' ? this.ganttComplete(t) : !!t.done;
                    const some = t.checklist && t.checklist.some(c => c.done);
                    const col = done ? cols[cols.length - 1] : (some && cols.length > 2 ? cols[1] : cols[0]);
                    k.cards.push(this.kbNewCard({
                        title: (t.kind === 'milestone' ? '◆ ' : '') + t.name, column: col.id, labels: label && kids.length ? [label.id] : [],
                        assignee: t.assignee || '', due: t.end || '',
                        checklist: (t.checklist || []).map(c => ({ id: uid('ck'), text: c.text, done: c.done }))
                    }));
                    added++;
                });
            });
            this.kanbanChanged();
            this.showNotification(`Added ${added} card${added === 1 ? '' : 's'} from the Gantt chart.`);
        },

        // Cards from the flowchart: every end node (a node with no branches),
        // labelled with the top branch it sits under.
        importKanbanFromFlowchart() {
            const root = this.rootData;
            if (!root) return;
            if (!this.kanban) this.newKanbanBoard(TEMPLATES.basic.columns);
            const k = this.kanban;
            const leaves = [];
            const walk = (n, path) => {
                if (!n || n._isPlaceholder || n._gantt || n._kanban) return;
                const kids = (n.children || []).filter(c => c && !c._isPlaceholder && !c._gantt && !c._kanban);
                if (!kids.length && path.length) leaves.push({ node: n, top: path[1] || path[0] });
                kids.forEach(c => walk(c, path.concat(n)));
            };
            walk(root, []);
            if (!leaves.length) { this.showNotification('The flowchart has no end nodes to turn into cards.'); return; }
            const have = new Set(k.cards.map(c => c.title));
            let added = 0;
            leaves.slice(0, 200).forEach(({ node, top }) => {
                const title = String(node.name || '').trim();
                if (!title || have.has(title)) return;
                const label = top && top !== root ? this.kbLabelByName(top.name, true) : null;
                k.cards.push(this.kbNewCard({ title, labels: label ? [label.id] : [] }));
                have.add(title);
                added++;
            });
            this.kanbanChanged();
            this.showNotification(added ? `Added ${added} card${added === 1 ? '' : 's'} from the flowchart's end nodes.` : 'Every end node already has a card.');
        },

        // ----- Moving cards -----
        // Moves a card to a column (and lane), before `beforeId` (or to the end
        // of that column), stamping when it started / finished.
        kbMoveCard(id, colId, beforeId, lane) {
            const k = this.kanban;
            const card = this.kbCard(id);
            if (!card) return;
            const fromCol = card.column;
            k.cards.splice(k.cards.indexOf(card), 1);
            let at = -1;
            if (beforeId) at = k.cards.findIndex(c => c.id === beforeId);
            if (at < 0) {
                // After the last card of that column.
                for (let i = k.cards.length - 1; i >= 0; i--) if (k.cards[i].column === colId) { at = i + 1; break; }
            }
            if (at < 0) at = k.cards.length;
            k.cards.splice(at, 0, card);
            if (lane !== undefined && k.groupBy === 'assignee') card.assignee = lane;
            if (lane !== undefined && k.groupBy === 'category') card.category = lane.startsWith('cat:') ? lane.slice(4) : '';
            if (lane !== undefined && k.groupBy === 'label') {
                if (!lane) card.labels = [];
                else card.labels = [lane, ...card.labels.filter(l => l !== lane)];
            }
            if (fromCol !== colId) {
                const t = now();
                // Each column has its own checklist: the one for the column it
                // leaves is kept, the one for the column it enters comes out.
                if (!card.colChecklists) card.colChecklists = {};
                if (card.checklist.length) card.colChecklists[fromCol] = card.checklist; else delete card.colChecklists[fromCol];
                card.checklist = card.colChecklists[colId] || [];
                delete card.colChecklists[colId];
                if (!Object.keys(card.colChecklists).length) delete card.colChecklists;
                card.column = colId;
                card.moved = t;
                if (this.kbColPos(colId) > 0 && !card.started) card.started = t;
                if (this.kbColPos(colId) === 0) card.started = null;
                card.finished = this.kbIsDone(card) ? t : null;
                const col = this.kbColumn(colId);
                const count = k.cards.filter(c => c.column === colId).length;
                if (col.wip && count > col.wip) {
                    this.showNotification(`"${col.name}" is over its WIP limit (${count} / ${col.wip}). Finish something there before pulling in more.`, 4500);
                }
            }
            this.kanbanChanged();
        },

        deleteKanbanSelected() {
            const card = this._kbSelected && this.kbCard(this._kbSelected);
            if (!card) return false;
            this.kanban.cards = this.kanban.cards.filter(c => c !== card);
            this._kbSelected = null;
            this.kanbanChanged();
            this.showNotification(`Deleted "${card.title}" - Ctrl+Z to undo.`, 4000);
            return true;
        },

        // ----- Archive -----
        // Takes a card off the board without losing anything: its details, notes,
        // checklists and its node in the flowchart (with what's under it) are
        // kept and come back with it.
        kbFindNode(id) {
            const kids = n => [].concat(n._critOn ? (n._critSaved || []) : n._kbColView ? (n._kbColSaved || []) : (n.children || []));
            const walk = (n) => {
                for (const c of kids(n)) {
                    if (!c) continue;
                    if (c._kanban === id) return c;
                    const f = walk(c);
                    if (f) return f;
                }
                return null;
            };
            const branch = this.findKanbanFlowRoot();
            return branch ? walk(branch) : null;
        },

        archiveKanbanCard(id) {
            const k = this.kanban;
            const card = this.kbCard(id);
            if (!card) return;
            this.pullKbCardTabEdits();
            const node = this.kbFindNode(id);
            if (node && node._kbColView) this.kbColViewOff(node);
            if (node && node._critOn && typeof this.critInlineOff === 'function') this.critInlineOff(node, false);
            if (!k.archived) k.archived = [];
            k.archived.unshift(Object.assign({}, card, { archivedAt: now(), archivedBy: this.kbMyName(), node: node ? JSON.parse(JSON.stringify(node)) : null }));
            k.cards = k.cards.filter(c => c !== card);
            if (this._kbSelected === id) this._kbSelected = null;
            if (this._kbCardTabFor === id) this._kbCardTabFor = null;
            this.kanbanChanged();
            this.showNotification(`Archived "${card.title}" - 🗄 on the board brings it back.`, 4500);
        },

        // Puts the flowchart nodes of cards that came back from the archive into
        // the branch, for the next sync to place under their column.
        kbReturnArchivedNodes(list) {
            const branch = this.findKanbanFlowRoot();
            (list || []).forEach((c) => {
                if (!c.node || !this.kbCard(c.id) || this.kbFindNode(c.id)) return;
                const copy = JSON.parse(JSON.stringify(c.node));
                if (branch) branch.children = (branch.children || []).concat(copy);
                else this._kbPendingNodes = (this._kbPendingNodes || []).concat(copy);
            });
        },

        restoreKanbanCard(id) {
            const k = this.kanban;
            const a = (k.archived || []).find(c => c.id === id);
            if (!a) return;
            k.archived = k.archived.filter(c => c !== a);
            const card = Object.assign({}, a);
            ['archivedAt', 'archivedBy', 'node'].forEach((f) => { delete card[f]; });
            if (!this.kbColumn(card.column)) card.column = k.columns[0].id;
            card.labels = card.labels.filter(l => this.kbLabel(l));
            k.cards.push(card);
            this.kbReturnArchivedNodes([a]);
            this._kbSelected = card.id;
            this.kanbanChanged();
            this.showNotification(`"${card.title}" is back in "${this.kbColumn(card.column).name}".`);
        },

        openKanbanArchive() {
            const p = this.kbPopup('🗄 Archived cards');
            const draw = () => {
                p.body.innerHTML = '';
                const list = this.kanban.archived || [];
                if (!list.length) p.body.append(el('p', { class: 'cs-muted', text: 'Nothing archived. 🗄 on a card puts it here; everything about it is kept.' }));
                list.forEach((c) => {
                    const col = this.kbColumn(c.column);
                    p.body.append(el('div', { class: 'kb-arch' },
                        el('div', { class: 'kb-arch-main' }, el('b', { text: c.title }),
                            el('div', { class: 'cs-muted cs-small', text: `${col ? col.name : 'Column gone'} · archived ${new Date(c.archivedAt).toLocaleDateString()}${c.archivedBy ? ` by ${c.archivedBy}` : ''}` })),
                        el('button', { class: 'cs-btn cs-primary', type: 'button', text: '↩ Restore', onclick: () => { this.restoreKanbanCard(c.id); draw(); } }),
                        el('button', { class: 'cs-btn kb-danger', type: 'button', text: '🗑', title: 'Delete for good', onclick: async () => {
                            if (!(await this.showConfirmDialog(`Delete "${c.title}" for good, with its notes and flowchart? (Ctrl+Z on the board still brings it back until you close the site.)`))) return;
                            this.kanban.archived = this.kanban.archived.filter(x => x !== c);
                            this.kanbanChanged();
                            draw();
                        } })));
                });
            };
            draw();
            p.footer.append(el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Close', onclick: p.close }));
        },

        // ----- Labels -----
        async kbDeleteLabel(id) {
            const k = this.kanban;
            const l = this.kbLabel(id);
            if (!l) return false;
            const used = k.cards.filter(c => c.labels.includes(id)).length;
            if (used && !(await this.showConfirmDialog(`Delete the label "${l.name}"? It comes off ${used} card${used === 1 ? '' : 's'}.`))) return false;
            k.labels = k.labels.filter(x => x.id !== id);
            k.cards.concat(k.archived || []).forEach((c) => { c.labels = c.labels.filter(x => x !== id); });
            if (this._kbLabelFilter === id) this._kbLabelFilter = '';
            this.kanbanChanged();
            return true;
        },

        // Renames a label on every card that has it. False if it can't be.
        kbRenameLabel(id, name) {
            const l = this.kbLabel(id);
            const n = kbNorm(name);
            if (!l || !n || n === l.name) return false;
            const other = this.kbLabelByName(n, false);
            if (other && other !== l) { this.showNotification(`There is already a label called "${other.name}".`); return false; }
            l.name = n;
            this.kanbanChanged();
            return true;
        },

        // A small box beside the card: pick labels, add a new one, delete saved ones.
        openKbLabelPicker(cardId, anchor, done) {
            const old = document.getElementById('kb-label-box');
            if (old) old.remove();
            const card0 = this.kbCard(cardId);
            if (!card0) { if (done) done(); return; }
            const box = el('div', { id: 'kb-label-box', class: 'kb-label-box' });
            let closed = false;
            let busy = false; // a question about deleting a label is open
            const close = () => {
                if (closed) return;
                closed = true;
                box.remove();
                document.removeEventListener('pointerdown', outside, true);
                if (done) done();
            };
            const outside = (e) => {
                if (busy || box.contains(e.target)) return;
                close();
            };
            const input = el('input', { class: 'kb-label-new', type: 'text', placeholder: 'New label, or Enter for none', maxlength: '40' });
            const listEl = el('div', { class: 'kb-label-list' });
            const toggle = (id) => {
                const card = this.kbCard(cardId);
                if (!card) { close(); return; }
                card.labels = card.labels.includes(id) ? card.labels.filter(x => x !== id) : card.labels.concat(id);
                this.kanbanChanged();
                draw();
            };
            const draw = () => {
                const card = this.kbCard(cardId);
                listEl.innerHTML = '';
                const q = input.value.trim().toLowerCase();
                this.kanban.labels.filter(l => !q || l.name.toLowerCase().includes(q)).forEach((l) => {
                    const on = card && card.labels.includes(l.id);
                    listEl.append(el('div', { class: 'kb-label-row' },
                        el('button', { class: 'kb-chip kb-label-chip' + (on ? ' on' : ''), type: 'button', style: this.kbChipStyle(l), text: (on ? '✓ ' : '') + l.name, onclick: () => toggle(l.id) }),
                        el('button', { class: 'kb-label-del kb-label-ren', type: 'button', text: '✎', title: `Rename the label "${l.name}"`, onclick: (e) => {
                            const rowEl = e.currentTarget.parentNode;
                            const nm = el('input', { class: 'kb-label-new kb-label-name', type: 'text', value: l.name, maxlength: '40' });
                            let over = false;
                            const finish = (keep) => {
                                if (over) return;
                                over = true;
                                if (keep) this.kbRenameLabel(l.id, nm.value);
                                if (box.isConnected) draw();
                            };
                            nm.addEventListener('keydown', (ke) => {
                                ke.stopPropagation();
                                if (ke.key === 'Enter') { ke.preventDefault(); finish(true); input.focus(); }
                                if (ke.key === 'Escape') { ke.preventDefault(); finish(false); input.focus(); }
                            });
                            nm.addEventListener('blur', () => finish(true));
                            rowEl.innerHTML = '';
                            rowEl.append(nm);
                            nm.focus();
                            nm.select();
                        } }),
                        el('button', { class: 'kb-label-del', type: 'button', text: '✕', title: `Delete the label "${l.name}" from the board`, onclick: async () => { busy = true; try { await this.kbDeleteLabel(l.id); } finally { busy = false; } if (box.isConnected) draw(); } })));
                });
                if (!this.kanban.labels.length) listEl.append(el('div', { class: 'kb-create-hint', text: 'No labels yet - type one.' }));
            };
            input.addEventListener('input', draw);
            input.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Escape') { e.preventDefault(); close(); return; }
                if (e.key !== 'Enter') return;
                e.preventDefault();
                const l = this.kbLabelByName(input.value, true);
                const card = this.kbCard(cardId);
                if (l && card && !card.labels.includes(l.id)) { card.labels.push(l.id); this.kanbanChanged(); }
                close();
            });
            box.append(el('div', { class: 'kb-label-title', text: `Label for "${card0.title}"` }), listEl, input,
                el('div', { class: 'kb-label-foot' }, el('button', { class: 'kb-btn', type: 'button', text: 'Done', onclick: close })));
            draw();
            document.body.append(box);
            const r = anchor || { left: window.innerWidth / 2 - 120, bottom: 120, top: 120 };
            box.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - box.offsetWidth - 8, r.left))) + 'px';
            box.style.top = Math.round(Math.max(8, Math.min(window.innerHeight - box.offsetHeight - 8, r.bottom + 4))) + 'px';
            document.addEventListener('pointerdown', outside, true);
            setTimeout(() => { if (box.isConnected) input.focus(); }, 0);
        },

        // ----- Links and files on a card -----
        // The selected card, or one under the pointer, lists its links by name; "+ Add link" shows with the
        // checklist's add box (address, Enter, then a name, Enter).
        buildKanbanCardLinks(card) {
            const box = el('div', { class: 'kb-lk' });
            if (!Array.isArray(card.links)) card.links = [];
            // (Shown on the selected card, and on one under the pointer: kanban.css.)
            card.links.forEach((l) => {
                const row = el('div', { class: 'kb-link-row' });
                const show = () => {
                    row.innerHTML = '';
                    row.append(
                        el('a', { class: 'kb-lk-a', draggable: 'false', href: kbHref(l.url), target: '_blank', rel: 'noopener', title: kbShowUrl(l.url), onclick: (e) => { e.stopPropagation(); kbOpenLink(e, l.url, this); } }, kbLinkInner(l.url, `${kbIsPic(l.url) ? '' : `${kbLinkIcon(l.url)} `}${withType(l.label || kbPlainUrl(l.url), l.url)}`)),
                        el('button', { class: 'kb-lk-btn', type: 'button', text: '✎', title: 'Name this link', onclick: rename }),
                        el('button', { class: 'kb-lk-btn', type: 'button', text: '✕', title: 'Remove this link', onclick: () => { card.links = card.links.filter(x => x !== l); this.kanbanChanged(); } }));
                };
                const rename = () => {
                    const inp = el('input', { class: 'kb-cl-text', type: 'text', value: l.label, placeholder: 'Name for it' });
                    let over = false;
                    const finish = (keep) => { if (over) return; over = true; if (keep && inp.value.trim() !== l.label) { l.label = inp.value.trim(); this.kbRenameLabelCopies(card, l.url, l.label); this.kanbanChanged(); } else show(); };
                    inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(true); } if (e.key === 'Escape') finish(false); });
                    inp.addEventListener('blur', () => finish(true));
                    row.innerHTML = '';
                    row.append(inp);
                    inp.focus();
                    inp.select();
                };
                show();
                this.wireKanbanLinkDrag(row, { key: String(l.url).trim().toLowerCase(), url: l.url, get label() { return l.label; } }, card);
                box.append(row);
            });
            const add = el('input', { class: 'kb-cl-add kb-lk-add', type: 'text', placeholder: '+ Add link or file', title: 'A web address, a file path, or paste a picture (Ctrl + V)' });
            let url = '';
            let picName = '';
            kbPastePic(add, this, (src, name) => { url = src; picName = name; add.value = ''; add.placeholder = 'Picture added - name it (optional), Enter'; if (document.activeElement !== add) commit(''); });
            const commit = (label) => {
                const u = url;
                url = '';
                add.value = '';
                if (!u) return;
                card.links.push({ label: label || (kbIsPic(u) ? picName : ''), url: u, added: now() });
                this._kbSelected = card.id;
                this.kanbanChanged();
            };
            add.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Escape') { url = ''; add.value = ''; add.placeholder = '+ Add link or file'; add.blur(); return; }
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (!url) {
                    if (!add.value.trim()) return;
                    url = add.value.trim();
                    add.value = '';
                    add.placeholder = 'Name for it (optional), Enter';
                } else commit(add.value.trim());
            });
            // Clicking elsewhere accepts the link as typed so far.
            add.addEventListener('blur', () => {
                // The row stays until the click is done, so nothing moves under it.
                box.classList.add('adding');
                afterClick(() => box.classList.remove('adding'));
                const u = url || add.value.trim();
                const label = url ? add.value.trim() : '';
                url = '';
                add.value = '';
                const now0 = u && this.kbCard(card.id);
                if (!now0) return;
                now0.links = (now0.links || []).concat({ label: label || (kbIsPic(u) ? picName : ''), url: u, added: now() });
                afterClick(() => this.kanbanChanged());
            });
            box.prepend(add); // at the top, so it stays put
            return box;
        },

        // ----- Links on labels -----
        // A label's links show on every card that has the label; changing them on
        // one card (or in the Links panel) changes them for all.
        // With several labels, each one's links fold away under its name.
        kbLabelFold(lb, many, count, shut) {
            this.kbLoadLinkFolds();
            // ("shut": folded unless opened; the set then holds the opened ones.)
            const key = `${shut ? 'open' : 'label'}:${lb.id}`;
            const folded = many && this._kbLinkFolds.has(key) !== !!shut;
            const toggle = (e) => {
                e.stopPropagation();
                if (this._kbLinkFolds.has(key)) this._kbLinkFolds.delete(key); else this._kbLinkFolds.add(key);
                this.renderKanbanBoard(this.kbScrollState());
            };
            const chip = el('span', { class: 'kb-chip', style: this.kbChipStyle(lb), text: lb.name, title: 'Links of this label: the same on every card that has it' });
            const head = many
                ? el('button', { class: 'kb-lab-fold', type: 'button', title: folded ? 'Show its links' : 'Fold its links', onclick: toggle }, el('span', { text: folded ? '▸' : '▾' }), chip, el('span', { class: 'kb-lab-count', text: `(${count})` }))
                : chip;
            return { folded, head };
        },
        // What is folded (or, for labels folded to begin with, opened) in the Links
        // panel: remembered on this device.
        kbLoadLinkFolds() {
            if (this._kbLinkFolds) return;
            const KEY = 'flowchart-kb-link-folds';
            let was = [];
            try { was = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { /* none */ }
            const set = new Set(Array.isArray(was) ? was : []);
            const keep = (name) => {
                const own = Set.prototype[name];
                set[name] = (v) => {
                    const r = own.call(set, v);
                    try { localStorage.setItem(KEY, JSON.stringify([...set].slice(-400))); } catch (e) { /* not kept */ }
                    return r;
                };
            };
            keep('add');
            keep('delete');
            this._kbLinkFolds = set;
        },
        // A heading that folds the list under it.
        kbFoldHead(key, text, count) {
            this.kbLoadLinkFolds();
            const folded = this._kbLinkFolds.has(key);
            const head = el('button', { class: 'kb-lab-fold kb-list-fold', type: 'button', title: folded ? 'Show these links' : 'Fold these links', onclick: () => {
                if (folded) this._kbLinkFolds.delete(key); else this._kbLinkFolds.add(key);
                this.renderKanbanBoard(this.kbScrollState());
            } }, el('span', { text: folded ? '▸' : '▾' }), el('span', { class: 'kb-list-name', text }), el('span', { class: 'kb-lab-count', text: `(${count})` }));
            return { folded, head };
        },
        // Labels shown with their links grouped by the card each came from (kept on
        // this device).
        kbByCard(id, flip) {
            let set = [];
            try { set = JSON.parse(localStorage.getItem('flowchart-kb-label-bycard') || '[]'); } catch (e) { /* none */ }
            if (!Array.isArray(set)) set = [];
            if (flip) {
                set = set.includes(id) ? set.filter(x => x !== id) : set.concat(id);
                try { localStorage.setItem('flowchart-kb-label-bycard', JSON.stringify(set)); } catch (e) { /* not kept */ }
            }
            return set.includes(id);
        },
        kbCardLabels(card) { return ((card && card.labels) || []).map(id => this.kbLabel(id)).filter(Boolean); },
        kbAddLabelLink(label, link, from) {
            const url = kbPlainUrl(link.url);
            if (!url) return false;
            if ((label.links || []).some(l => linkKey(l.url) === linkKey(url))) { this.showNotification(`"${label.name}" already has that link.`); return false; }
            label.links = (label.links || []).concat({ label: link.label || '', url, added: now(), from: from || this._kbSelected || undefined });
            this.kanbanChanged();
            return true;
        },
        // ----- Mode -----
        setupKanban() {
            this._kanbanMode = false;
            this._kbSelected = null;
            this._kbSearch = '';
            this._kbPeople = new Set();
            const panel = document.getElementById('flowchart-panel');
            if (panel && !document.getElementById('kanban-view')) {
                panel.insertBefore(el('div', { id: 'kanban-view', style: 'display:none;' }), panel.firstChild.nextSibling);
            }
            ['kanban-btn', 'top-kanban-btn'].forEach((id) => {
                const b = document.getElementById(id);
                if (b) b.addEventListener('click', () => this.toggleKanbanMode());
            });
            if (localStorage.getItem('flowchart-kanban-mode') === '1') setTimeout(() => this.toggleKanbanMode(true), 0);
        },

        toggleKanbanMode(on, quiet) {
            const want = on === undefined ? !this._kanbanMode : !!on;
            if (want && this._ganttMode && typeof this.toggleGanttMode === 'function') this.toggleGanttMode(false);
            this._kanbanMode = want;
            localStorage.setItem('flowchart-kanban-mode', want ? '1' : '0');
            document.body.classList.toggle('kanban-mode', want);
            const view = document.getElementById('kanban-view');
            const chart = document.getElementById('flowchart');
            if (view) view.style.display = want ? 'flex' : 'none';
            if (chart) chart.style.display = want ? 'none' : '';
            document.querySelectorAll('#kanban-btn, #hamburger-kanban').forEach((b) => { if (want) window.flowIconLabel(b, 'Flowchart'); else window.viewIconLabel(b, 'kanban', 'Kanban'); });
            const top = document.getElementById('top-kanban-btn');
            if (top) { if (want) window.flowIconLabel(top, ''); else top.textContent = '📋'; top.title = want ? 'Back to the flowchart' : 'Kanban board'; }
            if (want) {
                // The card to show: the selected flowchart node's card, or the card
                // whose heading the cursor is under in the Kanban notes.
                const focusCard = this.kbActiveCardId();
                if (focusCard) this._kbSelected = focusCard;
                if (this.selectedNode && typeof this.deselectNode === 'function') this.deselectNode();
                this.selectedNode = null;
                if (!this._kbUndo) this.resetKanbanHistory();
                this.renderKanban();
                if (this._kbSelected) {
                    const elCard = document.querySelector(`#kanban-view .kb-card[data-id="${this._kbSelected}"]`);
                    if (elCard) elCard.scrollIntoView({ block: 'nearest', inline: 'center' });
                }
                // Boards made before the flowchart branch existed get one.
                if (this.kanban && this.kanban.cards.length && !this.findKanbanFlowRoot()) { this.syncKanbanFlow(); this.autosave(); }
            } else {
                const pop = document.getElementById('kanban-popup');
                if (pop) pop.remove();
                if (!quiet && this.rootData) this.renderFlowchart(this.rootData);
            }
            this.updateUndoRedoButtons();
        },

        kbActiveCardId() {
            const sel = this.selectedNode && this.selectedNode.data;
            if (sel && sel._kanban) {
                let id = sel._kanban;
                // A checklist item or one of its bullets: the card above it.
                for (let up = this.selectedNode; id && /^(ck|bl):/.test(id) && up.parent && up.parent.data; ) { up = up.parent; id = up.data._kanban; }
                if (id && this.kbCard(id)) return id;
            }
            if (this._kbCardTabFor && this.notesPanelShowing && this.notesPanelShowing()) {
                const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
                if (t && this.kanban && t.tabId === this.kanban.cardTabId) return this._kbCardTabFor;
            }
            const ed = this.notesEditor;
            if (ed && this.kanban && ed._noteTabRef && ed._noteTabRef.tabId === this.kanban.notesTabId) {
                const pos = ed.model.document.selection.getFirstPosition();
                let b = pos && pos.parent;
                while (b && b.parent && !b.parent.is('rootElement')) b = b.parent;
                for (; b; b = b.previousSibling) {
                    if (b.is('element', 'heading4')) break;
                    if (b.is('element', 'heading5')) {
                        let t = '';
                        for (const ch of b.getChildren()) if (ch.is('$text')) t += ch.data;
                        const c = this.kbCards().find(x => this.kbNoteLabel(x) === kbNorm(t));
                        return c ? c.id : null;
                    }
                }
            }
            return null;
        },

        // ----- Drawing -----
        renderKanban() {
            const view = document.getElementById('kanban-view');
            if (!view || !this._kanbanMode) return;
            const keep = this.kbScrollState();
            view.innerHTML = '';
            // Title, filters and buttons share one row (see .kb-top in kanban.css).
            const top = el('div', { class: 'kb-top' }, this.buildKanbanHeader());
            view.append(top);
            if (!this.kanban) { view.append(this.buildKanbanEmpty()); return; }
            top.append(this.buildKanbanBar());
            view.append(el('div', { class: 'kb-board-wrap' }));
            this.renderKanbanBoard(keep);
        },

        kbScrollState() {
            const view = document.getElementById('kanban-view');
            const board = view && (view.querySelector('.kb-rows') || view.querySelector('.kb-board'));
            if (!board) return null;
            const cells = {};
            view.querySelectorAll('.kb-cell').forEach((c) => { cells[c.dataset.col + '|' + c.dataset.lane] = c.scrollTop; });
            return { left: board.scrollLeft, top: board.scrollTop, cells };
        },

        buildKanbanHeader() {
            const item = this.flowchartList && this.flowchartList[this.currentSlotIndex];
            const btn = (text, title, onclick, cls) => el('button', { class: 'kb-btn' + (cls ? ' ' + cls : ''), type: 'button', text: typeof text === 'string' ? text : undefined, title, onclick }, typeof text === 'string' ? null : text);
            const canUndo = !!(this._kbUndo && this._kbUndo.length);
            const canRedo = !!(this._kbRedo && this._kbRedo.length);
            return el('div', { class: 'kb-head' },
                el('div', { class: 'kb-titles' },
                    el('div', { class: 'kb-crumb', text: item ? item.title : 'Flowchart' }),
                    el('h1', { class: 'kb-h1', text: 'Board' })),
                el('div', { class: 'kb-head-actions' },
                    btn('↩', 'Undo (Ctrl+Z)', () => this.undoKanban(), 'kb-undo' + (canUndo ? '' : ' disabled')),
                    btn('↪', 'Redo (Ctrl+Shift+Z)', () => this.redoKanban(), 'kb-redo' + (canRedo ? '' : ' disabled')),
                    this.kanban ? btn('📝', 'Card notes: the selected card\'s notes for each column', () => this.openKanbanNotes(null)) : null,
                    this.kanban ? btn(`🗄${(this.kanban.archived || []).length ? ' ' + this.kanban.archived.length : ''}`, 'Archived cards: bring them back', () => this.openKanbanArchive()) : null,
                    this.kanban ? btn('🔗', 'Links: every link on the cards', () => { const on = this.kbLinksOpen(); localStorage.setItem('flowchart-kb-links', on ? '0' : '1'); if (!on && window.innerWidth <= 900) localStorage.setItem('flowchart-kb-photos', '0'); this.renderKanbanBoard(this.kbScrollState()); }, 'kb-links-btn') : null,
                    this.kanban ? btn('🖼', 'Photos: the selected card\'s, or every photo by label', () => this.kbTogglePhotos(), 'kb-photos-btn') : null,
                    this.kanban ? btn(window.viewIconEl('flow'), 'Open the Kanban branch of the flowchart', () => this.showKanbanCardInFlowchart(null)) : null,
                    this.kanban ? btn('⋯', 'Board: templates, add cards from the Gantt chart or flowchart', () => this.openKanbanBoardMenu()) : null,
                    window.flowIconLabel(btn('', 'Back to the flowchart', () => this.toggleKanbanMode(false)), 'Flowchart')));
        },

        buildKanbanEmpty() {
            const box = el('div', { class: 'kb-empty' },
                el('div', { class: 'kb-empty-title', text: 'Track this flowchart\'s work on a Kanban board' }),
                el('div', { class: 'kb-sub', text: 'Pick a starting set of columns. Cards move left to right as work gets done; WIP limits keep each column from overloading. The board is saved with this flowchart.' }));
            const grid = el('div', { class: 'kb-templates' });
            Object.entries(TEMPLATES).forEach(([key, tpl]) => {
                grid.append(el('button', { class: 'kb-template', type: 'button', onclick: () => this.applyKanbanTemplate(key) },
                    el('b', { text: tpl.name }), el('span', { text: tpl.desc }),
                    el('div', { class: 'kb-template-cols' }, ...tpl.columns.map(c => el('i', { text: c[0] })))));
            });
            if (this.gantt && this.gantt.tasks && this.gantt.tasks.length) {
                grid.append(el('button', { class: 'kb-template', type: 'button', onclick: () => this.importKanbanFromGantt() },
                    el('b', { text: '📅 From the Gantt chart' }), el('span', { text: 'A card for each task, finished ones already in Done.' })));
            }
            grid.append(el('button', { class: 'kb-template', type: 'button', onclick: () => this.importKanbanFromFlowchart() },
                window.flowIconLabel(el('b'), 'From the flowchart'), el('span', { text: 'A card for each end node, labelled with its branch.' })));
            box.append(grid);
            return box;
        },

        buildKanbanBar() {
            const k = this.kanban;
            const search = el('input', { class: 'kb-search', type: 'search', placeholder: 'Search cards', value: this._kbSearch });
            search.addEventListener('input', () => { this._kbSearch = search.value; this.renderKanbanBoard(this.kbScrollState()); });
            const people = this.kbAssignees();
            // Filtering by someone who no longer has cards drops them.
            [...this._kbPeople].forEach((p) => { if (!people.includes(p)) this._kbPeople.delete(p); });
            const avs = el('div', { class: 'kb-people' });
            const shown = people.slice(0, 6);
            shown.forEach((p) => {
                const a = avatar(p, this._kbPeople.has(p) ? 'on' : '');
                a.setAttribute('role', 'button');
                a.title = `${p} - show only their cards`;
                a.addEventListener('click', () => {
                    if (this._kbPeople.has(p)) this._kbPeople.delete(p); else this._kbPeople.add(p);
                    this.renderKanban();
                });
                avs.append(a);
            });
            if (people.length > shown.length) {
                const more = el('span', { class: 'kb-avatar kb-more', text: `+${people.length - shown.length}`, title: people.slice(6).join(', '), role: 'button' });
                more.addEventListener('click', () => this.openKanbanPeople());
                avs.append(more);
            }
            const labelSel = el('select', { class: 'kb-select', title: 'Show only cards with this label' },
                el('option', { value: '', text: 'All labels' }), ...k.labels.map(l => el('option', { value: l.id, text: l.name })));
            labelSel.value = k.labels.some(l => l.id === this._kbLabelFilter) ? this._kbLabelFilter : '';
            labelSel.addEventListener('change', () => { this._kbLabelFilter = labelSel.value; this.renderKanbanBoard(this.kbScrollState()); });
            const group = el('select', { class: 'kb-select' },
                el('option', { value: 'none', text: 'None' }), el('option', { value: 'assignee', text: 'Assignee' }), el('option', { value: 'label', text: 'Label' }), el('option', { value: 'category', text: 'Category' }));
            group.value = k.groupBy;
            group.addEventListener('change', () => { k.groupBy = group.value; this.renderKanbanBoard(); this.autosave(); });
            const filtering = this._kbSearch || this._kbPeople.size || this._kbLabelFilter;
            return el('div', { class: 'kb-bar' },
                el('div', { class: 'kb-search-wrap' }, search),
                avs,
                k.labels.length ? labelSel : null,
                filtering ? el('button', { class: 'kb-link', type: 'button', text: 'Clear filters', onclick: () => {
                    this._kbSearch = ''; this._kbPeople.clear(); this._kbLabelFilter = ''; this.renderKanban();
                } }) : null,
                el('span', { class: 'kb-spacer' }),
                el('label', { class: 'kb-group' }, el('span', { text: 'GROUP BY' }), group),
                el('button', { class: 'kb-btn', type: 'button', text: '📈', title: 'Insights: lead time, cycle time, throughput, WIP', onclick: () => this.openKanbanInsights() }));
        },

        kbMatches(card) {
            if (this._kbPeople.size && !this._kbPeople.has(card.assignee)) return false;
            if (this._kbLabelFilter && !card.labels.includes(this._kbLabelFilter)) return false;
            const q = (this._kbSearch || '').trim().toLowerCase();
            if (!q) return true;
            const text = [card.title, card.desc, card.assignee, card.createdBy, card.category, card.issuer, card.purpose, ...card.labels.map(l => (this.kbLabel(l) || {}).name || '')].join(' ').toLowerCase();
            return text.includes(q);
        },

        // Swimlanes for the "group by" choice: [{ key, name, cards test }].
        kbCategories() {
            const set = new Set();
            this.kbCards().forEach((c) => { if (c.category) set.add(c.category); });
            return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        },

        kbLanes() {
            const k = this.kanban;
            // Categories: alphabetical, only those some card is in, then the uncategorised.
            if (k.groupBy === 'category') {
                const lanes = this.kbCategories().map(c => ({ key: 'cat:' + c, name: c, test: x => x.category === c, category: c }));
                lanes.push({ key: '', name: 'No category', test: x => !x.category, category: '' });
                return lanes;
            }
            if (k.groupBy === 'assignee') {
                const lanes = this.kbAssignees().map(p => ({ key: p, name: p, test: c => c.assignee === p, person: p }));
                lanes.push({ key: '', name: 'Unassigned', test: c => !c.assignee, person: '' });
                return lanes;
            }
            if (k.groupBy === 'label') {
                const lanes = k.labels.map(l => ({ key: l.id, name: l.name, test: c => c.labels[0] === l.id, label: l }));
                lanes.push({ key: '', name: 'No label', test: c => !c.labels.length });
                return lanes;
            }
            return [{ key: null, name: '', test: () => true }];
        },

        renderKanbanBoard(keep) {
            const view = document.getElementById('kanban-view');
            const wrap = view && view.querySelector('.kb-board-wrap');
            if (!wrap) return;
            const lanes = this.kbLanes();
            const grouped = this.kanban.groupBy !== 'none';
            const visible = this.kbCards().filter(c => this.kbMatches(c));
            const oldLinks = wrap.querySelector('.kb-links-list');
            const linksTop = oldLinks ? oldLinks.scrollTop : 0;
            wrap.innerHTML = '';
            // A click on an empty part of the board unselects the card.
            if (!wrap._kbUnselect) {
                wrap._kbUnselect = true;
                const empty = e => !e.target.closest('.kb-card, .kb-links, .kb-photos, .kb-create, button, input, select, textarea, a');
                let down = false;
                wrap.addEventListener('pointerdown', (e) => { down = e.button === 0 && empty(e); });
                wrap.addEventListener('click', (e) => {
                    if (!down || !empty(e) || !this._kbSelected) return;
                    this._kbSelected = null;
                    this.renderKanbanBoard(this.kbScrollState());
                });
            }
            const rows = this.kbRows();
            if (!this.kbMultiRow()) {
                // One row: the board fills the view, each column scrolling on its own.
                const board = this.buildKanbanGrid(this.kbRowCols(rows[0].id), lanes, grouped, visible, true);
                board.append(el('button', { class: 'kb-add-row', type: 'button', text: '+ Row', title: 'Add a row with columns of its own', onclick: () => this.addKanbanRow() }));
                wrap.append(board);
            } else {
                const scroller = el('div', { class: 'kb-rows' });
                rows.forEach((row) => {
                    scroller.append(el('div', { class: 'kb-row', 'data-row': row.id },
                        el('div', { class: 'kb-row-head' },
                            el('span', { class: 'kb-row-name', text: row.name || 'Row' }),
                            el('button', { class: 'kb-col-menu', type: 'button', text: '⋯', title: 'Row: name, order, delete', onclick: () => this.openKanbanRow(row.id) })),
                        this.buildKanbanGrid(this.kbRowCols(row.id), lanes, grouped, visible, false)));
                });
                scroller.append(el('button', { class: 'kb-add-row', type: 'button', text: '+ Add row', title: 'Add a row with columns of its own', onclick: () => this.addKanbanRow() }));
                wrap.append(scroller);
            }
            // Photos, then Links (the outer one, beside the notes panel).
            wrap.append(this.buildKanbanPhotos());
            if (this._kbPhotoTop) { const pl = wrap.querySelector('.kb-photos-list'); if (pl) pl.scrollTop = this._kbPhotoTop; }
            if (this.kbLinksOpen()) {
                wrap.append(this.buildKanbanLinks());
                wrap.querySelector('.kb-links-list').scrollTop = linksTop;
            }
            if (keep) {
                const sc = wrap.querySelector('.kb-rows') || wrap.querySelector('.kb-board');
                if (sc) { sc.scrollLeft = keep.left; sc.scrollTop = keep.top; }
                wrap.querySelectorAll('.kb-cell').forEach((c) => {
                    const v = keep.cells[c.dataset.col + '|' + c.dataset.lane];
                    if (v) c.scrollTop = v;
                });
            }
        },

        // One row's columns as a grid: headers, then (grouped) a heading per lane
        // with the grey column strips running on under it, and the cells.
        buildKanbanGrid(cols, lanes, grouped, visible, fill) {
            const board = el('div', { class: 'kb-board' + (grouped ? ' grouped' : '') + (fill ? '' : ' in-rows') });
            board.style.gridTemplateColumns = `repeat(${cols.length}, var(--kb-col-w)) 40px`;
            if (!grouped && fill) board.style.gridTemplateRows = 'auto minmax(0, 1fr)';
            // Lanes as tall as their cards (plain auto rows shrink in a scrolling grid).
            else board.style.gridAutoRows = 'max-content';
            cols.forEach((col, i) => {
                const all = this.kbCards().filter(c => c.column === col.id);
                const over = col.wip && all.length > col.wip;
                const last = this.kbColIsDone(col);
                const head = el('div', { class: 'kb-col-head' + (over ? ' over' : '') + (grouped ? '' : ' joined'), title: col.policy ? `Policy: ${col.policy}` : '' },
                    el('div', { class: 'kb-col-row' },
                        el('span', { class: 'kb-col-name', text: col.name }),
                        el('span', { class: 'kb-col-count', text: col.wip ? `${all.length} / ${col.wip}` : `${all.length}` }),
                        last ? el('span', { class: 'kb-col-done', text: '✓', title: 'Cards here count as done' }) : null,
                        el('span', { class: 'kb-spacer' }),
                        el('button', { class: 'kb-col-menu', type: 'button', text: '⋯', title: 'Column: name, WIP limit, policy', onclick: () => this.openKanbanColumn(col.id) })),
                    col.policy ? el('div', { class: 'kb-col-policy', text: col.policy }) : null,
                    col.sort === 'oldest' ? el('div', { class: 'kb-col-policy', text: '⇅ Oldest first' }) : null,
                    over ? el('div', { class: 'kb-col-warn', text: `Over the WIP limit by ${all.length - col.wip}` }) : null);
                head.classList.add(last ? 'kb-cdone' : `kb-c${i % 3}`);
                head.style.gridColumn = String(i + 1);
                head.style.gridRow = '1';
                board.append(head);
            });
            const rowId = cols.length ? cols[0].row : null;
            board.append(el('button', { class: 'kb-add-col', type: 'button', text: '+', title: 'Add a column', style: 'grid-column:' + (cols.length + 1) + '; grid-row:1;', onclick: () => this.addKanbanColumn(rowId) }));
            let row = 2;
            const cellsByCol = cols.map(() => []);
            lanes.forEach((lane) => {
                const laneCards = visible.filter(lane.test);
                if (grouped && lane.category !== undefined && !laneCards.some(c => cols.some(col => col.id === c.column))) return;
                if (grouped) {
                    const n = laneCards.filter(c => cols.some(col => col.id === c.column)).length;
                    const collapsed = this._kbCollapsed && this._kbCollapsed.has(lane.key);
                    board.append(el('div', { class: 'kb-lane-head', style: `grid-column:1 / ${cols.length + 1}; grid-row:${row};`, onclick: () => {
                        if (!this._kbCollapsed) this._kbCollapsed = new Set();
                        if (collapsed) this._kbCollapsed.delete(lane.key); else this._kbCollapsed.add(lane.key);
                        this.renderKanbanBoard(this.kbScrollState());
                    } },
                        el('span', { class: 'kb-lane-caret', text: collapsed ? '▸' : '▾' }),
                        lane.person !== undefined ? avatar(lane.person, 'sm') : null,
                        lane.label ? el('span', { class: 'kb-chip', style: this.kbChipStyle(lane.label), text: lane.name }) : el('b', { text: lane.name }),
                        el('span', { class: 'kb-lane-count', text: `${n} card${n === 1 ? '' : 's'}` })));
                    row++;
                    if (collapsed) return;
                }
                cols.forEach((col, i) => {
                    const cell = el('div', { class: 'kb-cell' + (grouped ? '' : ' joined'), 'data-col': col.id, 'data-lane': lane.key === null ? '' : lane.key });
                    cell.dataset.grouped = grouped ? '1' : '';
                    cell.classList.add(this.kbColIsDone(col) ? 'kb-cdone' : `kb-c${i % 3}`);
                    cell.style.gridColumn = String(i + 1);
                    cell.style.gridRow = String(row);
                    let inCell = laneCards.filter(c => c.column === col.id);
                    if (col.sort === 'oldest') inCell = inCell.slice().sort((a, b) => (a.created || 0) - (b.created || 0));
                    inCell.forEach(c => cell.append(this.buildKanbanCard(c)));
                    cell.append(this.buildKanbanAdd(col, lane));
                    board.append(cell);
                    cellsByCol[i].push(cell);
                });
                row++;
            });
            return board;
        },

        // ----- Links list -----
        // Every link on the cards, once each: web addresses, then folders and
        // files. ✎ renames it on every card that has it; dragging it onto a card
        // adds it there.
        kbLinksOpen() {
            const v = localStorage.getItem('flowchart-kb-links');
            return v === null ? window.innerWidth > 900 : v === '1';
        },

        kbAllLinks() {
            const map = new Map();
            // When each was first added (links from before that was kept: when
            // their card was made).
            const idTime = (id) => { const m = /^pl-([0-9a-z]+)-/.exec(id || ''); return m ? parseInt(m[1], 36) : 0; };
            const first = (e, t) => { if (t && (!e.added || t < e.added)) e.added = t; };
            ((this.kanban && this.kanban.panelLinks) || []).forEach((l) => {
                const key = String(l.url).trim().toLowerCase();
                if (!map.has(key)) map.set(key, { key, url: l.url, label: l.label || '', cards: [] });
                map.get(key).panel = true;
                first(map.get(key), l.added || idTime(l.id));
            });
            this.kbCards().forEach(c => (c.links || []).forEach((l) => {
                const key = String(l.url).trim().toLowerCase();
                if (!map.has(key)) map.set(key, { key, url: l.url, label: '', cards: [] });
                const e = map.get(key);
                if (!e.label && l.label) e.label = l.label;
                if (!e.cards.includes(c)) e.cards.push(c);
                first(e, l.added || c.created);
            }));
            ((this.kanban && this.kanban.labels) || []).forEach(lb => (lb.links || []).forEach((l) => {
                const key = String(l.url).trim().toLowerCase();
                if (!map.has(key)) map.set(key, { key, url: l.url, label: '', cards: [] });
                const e = map.get(key);
                if (!e.label && l.label) e.label = l.label;
                (e.labels || (e.labels = [])).push(lb);
                first(e, l.added);
            }));
            const all = this.kbSortLinks([...map.values()]);
            const of = icon => all.filter(e => kbLinkIcon(e.url) === icon);
            return { urls: of('🔗'), folders: of('📁'), files: of('📄') };
        },

        // How the Links panel is sorted (kept on this device).
        kbLinksSort() {
            let v = null;
            try { v = localStorage.getItem('flowchart-kb-links-sort'); } catch (e) { /* private mode */ }
            return ['az', 'za', 'new', 'old', 'opened'].includes(v) ? v : 'az';
        },

        // ----- Photos panel -----
        kbPhotosOpen() {
            const v = localStorage.getItem('flowchart-kb-photos');
            return v === null ? window.innerWidth > 900 : v === '1';
        },
        kbTogglePhotos() {
            const on = this.kbPhotosOpen();
            localStorage.setItem('flowchart-kb-photos', on ? '0' : '1');
            // (On a narrow screen the two panels would cover each other.)
            if (!on && window.innerWidth <= 900) localStorage.setItem('flowchart-kb-links', '0');
            this.renderKanbanBoard(this.kbScrollState());
        },

        // Every card's photos and drawings, once each per card: from its notes and
        // checklists, from its node in the flowchart and those under it, and the
        // pictures among its links. Map of card id -> [{ src, where }].
        kbAllPhotos() {
            const out = new Map();
            const add = (id, src, where) => {
                if (!src) return;
                const list = out.get(id);
                if (list && !list.some(p => p.src === src)) list.push({ src, where });
            };
            const fromHtml = (id, html, where) => {
                const re = /\[\[(image|drawing):([a-zA-Z0-9_-]+)\]\]/g;
                let m;
                while ((m = re.exec(html || ''))) add(id, this.getNotesMediaSrc(m[1], m[2]), where);
            };
            this.kbCards().forEach((c) => {
                out.set(c.id, []);
                const colName = id => (this.kbColumn(id) || { name: '' }).name;
                Object.entries(c.notes || {}).forEach(([col, html]) => fromHtml(c.id, html, `notes, ${colName(col)}`));
                (c.checklist || []).forEach(i => fromHtml(c.id, i.note, `checklist, ${i.text}`));
                Object.values(c.colChecklists || {}).forEach(l => l.forEach(i => fromHtml(c.id, i.note, `checklist, ${i.text}`)));
            });
            // The flowchart: a photo goes with the card whose node it is on or under.
            const walk = (n, id) => {
                if (!n) return;
                const k = n._kanban;
                if (k && !/^(ck|bl):/.test(k)) id = out.has(k) ? k : null;
                if (id) add(id, n._nodePhotoUrl, `flowchart${(n.name || '').trim() ? `, ${n.name.trim()}` : ''}`);
                // (A node showing something else keeps its real children aside.)
                const kids = new Set();
                ['children', '_children', '_critSaved', '_kbColSaved'].forEach((f) => { if (Array.isArray(n[f])) n[f].forEach(c => kids.add(c)); });
                kids.forEach(c => walk(c, id));
            };
            walk(this.rootData, null);
            const picture = u => kbIsPic(u) || /^https?:\/\/[^?#]+\.(png|jpe?g|gif|webp|bmp|svg|avif)([?#].*)?$/i.test(u);
            this.kbCards().forEach(c => (c.links || []).forEach((l) => { if (picture(String(l.url).trim())) add(c.id, String(l.url).trim(), l.label ? `link, ${l.label}` : 'link'); }));
            return out;
        },

        // With a card selected: its photos, then each of its labels'. Otherwise a
        // gallery of every label's, and last those without one.
        buildKanbanPhotos() {
            if (!this.kbPhotosOpen()) {
                return el('button', { class: 'kb-photos-strip', type: 'button', text: '«', title: 'Show photos', 'aria-label': 'Show photos', onclick: () => this.kbTogglePhotos() });
            }
            this.kbLoadLinkFolds();
            const all = this.kbAllPhotos();
            const active = this._kbSelected && this.kbCard(this._kbSelected);
            const list = el('div', { class: 'kb-photos-list' });
            list.addEventListener('scroll', () => { this._kbPhotoTop = list.scrollTop; });
            // Pictures already drawn are used again, so a redraw doesn't flicker.
            const had = this._kbPhotoTiles || new Map();
            const tiles = new Map();
            const of = (cards) => {
                const seen = new Map();
                cards.forEach(c => (all.get(c.id) || []).forEach((p) => {
                    if (!seen.has(p.src)) seen.set(p.src, { src: p.src, at: [] });
                    seen.get(p.src).at.push(`${c.title} (${p.where})`);
                }));
                return [...seen.values()];
            };
            const section = (key, name, photos, none) => {
                const fold = `photos:${key}`;
                const folded = this._kbLinkFolds.has(fold);
                const sec = el('div', { class: 'kb-photos-sec', 'data-photos': key },
                    el('button', { class: 'kb-lab-fold kb-list-fold', type: 'button', 'aria-expanded': String(!folded), title: folded ? 'Show these photos' : 'Fold these photos', onclick: () => {
                        if (folded) this._kbLinkFolds.delete(fold); else this._kbLinkFolds.add(fold);
                        this.renderKanbanBoard(this.kbScrollState());
                    } }, el('span', { text: folded ? '▸' : '▾' }), name, el('span', { class: 'kb-lab-count', text: `(${photos.length})` })));
                if (!folded) {
                    const grid = el('div', { class: 'kb-photos-grid' });
                    photos.forEach((p) => {
                        const id = `${key}|${p.src}`;
                        let img = had.get(id);
                        if (!img) {
                            img = el('img', { loading: 'lazy', decoding: 'async', draggable: 'false', referrerpolicy: 'no-referrer', alt: '' });
                            img.addEventListener('error', () => { const t = img.closest('.kb-photo'); if (t) t.classList.add('broken'); });
                            img.src = p.src;
                        }
                        tiles.set(id, img);
                        grid.append(el('button', { class: 'kb-photo' + (img.complete && !img.naturalWidth && img.src && img.dataset.tried ? ' broken' : ''), type: 'button', title: p.at.join('\n'), 'aria-label': `Photo: ${p.at[0]}`, onclick: () => this.openNotesImageLightbox(p.src) }, img));
                        img.dataset.tried = '1';
                    });
                    sec.append(photos.length ? grid : el('div', { class: 'kb-links-none', text: none }));
                }
                list.append(sec);
            };
            const chip = lb => el('span', { class: 'kb-chip', style: this.kbChipStyle(lb), text: lb.name });
            const withLabel = lb => this.kbCards().filter(c => (c.labels || []).includes(lb.id));
            if (active) {
                section('card', el('span', { class: 'kb-list-name', text: active.title }), of([active]), 'None yet: paste one in its notes or on its node.');
                this.kbCardLabels(active).forEach(lb => section(`label:${lb.id}`, chip(lb), of(withLabel(lb)), 'None yet.'));
            } else {
                const labels = this.kanban.labels.map(lb => [lb, of(withLabel(lb))]).filter(x => x[1].length);
                labels.forEach(([lb, photos]) => section(`label:${lb.id}`, chip(lb), photos, ''));
                const rest = of(this.kbCards().filter(c => !this.kbCardLabels(c).length));
                if (rest.length) section('none', el('span', { class: 'kb-list-name', text: 'No label' }), rest, '');
                if (!labels.length && !rest.length) list.append(el('div', { class: 'kb-links-none', text: 'No photos yet: paste one in a card\'s notes or on its node.' }));
            }
            this._kbPhotoTiles = tiles;
            return el('div', { class: 'kb-photos' },
                el('div', { class: 'kb-links-title' }, el('b', { text: '🖼 Photos' }), el('span', { class: 'kb-spacer' }),
                    el('button', { class: 'kb-lk-btn', type: 'button', text: '»', title: 'Fold the panel', 'aria-label': 'Fold the panel', onclick: () => this.kbTogglePhotos() })),
                list);
        },

        // ----- Groups in the Links panel -----
        // (scope: '' the board's, "card:id" or "label:id" that card's or label's own.)
        kbLinkGroups(kind, scope) { return ((this.kanban && this.kanban.linkGroups) || []).filter(g => g.kind === kind && (g.scope || '') === (scope || '')); },
        kbLinkGroupOf(url, kind, scope) {
            const id = ((this.kanban && this.kanban.linkGroupOf) || {})[(scope ? `${scope}|` : '') + linkKey(url)];
            return id && this.kbLinkGroups(kind, scope).some(g => g.id === id) ? id : '';
        },
        kbSetLinkGroup(url, gid, scope) {
            const map = this.kanban.linkGroupOf || (this.kanban.linkGroupOf = {});
            const key = (scope ? `${scope}|` : '') + linkKey(url);
            if (gid) map[key] = gid; else delete map[key];
        },
        // Takes links (by their keys) off the panel and off every card.
        kbDeleteLinks(urls) {
            const gone = new Set(urls.map(linkKey));
            const keep = l => !gone.has(linkKey(l.url));
            this.kanban.panelLinks = (this.kanban.panelLinks || []).filter(keep);
            this.kbCards().forEach((c) => { if ((c.links || []).some(l => !keep(l))) c.links = c.links.filter(keep); });
            (this.kanban.labels || []).forEach((lb) => { if ((lb.links || []).some(l => !keep(l))) lb.links = lb.links.filter(keep); });
            gone.forEach((k) => { if (this.kanban.linkGroupOf) delete this.kanban.linkGroupOf[k]; });
        },
        // Deleting a group: on its own (its links stay, ungrouped) or with its links.
        kbDeleteLinkGroup(group, items, ctx) {
            const n = items.length;
            const drop = () => {
                this.kanban.linkGroups = (this.kanban.linkGroups || []).filter(g => g.id !== group.id);
                const map = this.kanban.linkGroupOf || {};
                Object.keys(map).forEach((k) => { if (map[k] === group.id) delete map[k]; });
                this.kanbanChanged();
            };
            const p = this.kbPopup(`Delete the group "${group.name}"?`);
            const cards = new Set([].concat(...items.map(e => e.cards.map(c => c.title))));
            p.body.append(el('p', { class: 'cs-text', text: n ? `It has ${n} link${n === 1 ? '' : 's'}. Keep ${n === 1 ? 'it' : 'them'} (no longer in a group), or delete ${n === 1 ? 'it' : 'them'} too?` : 'It is empty.' }));
            if (n && ctx.labelId) p.body.append(el('p', { class: 'cs-muted cs-small', text: 'Deleting the links takes them off every card with this label.' }));
            if (n && cards.size) p.body.append(el('p', { class: 'cs-muted cs-small', text: `Deleting the links also takes them off: ${[...cards].slice(0, 6).map(t => `"${t}"`).join(', ')}${cards.size > 6 ? '...' : ''}.` }));
            p.footer.append(el('button', { class: 'cs-btn', type: 'button', text: 'Cancel', onclick: p.close }));
            if (n) p.footer.append(el('button', { class: 'cs-btn kb-danger', type: 'button', text: 'Group and links', onclick: () => { p.close(); ctx.remove(items); drop(); } }));
            p.footer.append(el('button', { class: 'cs-btn cs-primary', type: 'button', text: n ? 'Group only' : 'Delete', onclick: () => { p.close(); drop(); } }));
        },

        // Sorted as chosen in the panel.
        kbSortLinks(list) {
            const byName = (a, b) => (a.label || a.url).localeCompare(b.label || b.url, undefined, { sensitivity: 'base', numeric: true });
            const how = this.kbLinksSort();
            const opened = how === 'opened' ? linksOpened() : {};
            return list.sort((a, b) => {
                // (Never opened: at the end, by name.)
                if (how === 'opened') return (opened[linkKey(b.url)] || 0) - (opened[linkKey(a.url)] || 0) || byName(a, b);
                if (how === 'za') return byName(b, a);
                if (how === 'new') return (b.added || 0) - (a.added || 0) || byName(a, b);
                if (how === 'old') return (a.added || 0) - (b.added || 0) || byName(a, b);
                return byName(a, b);
            });
        },

        // The panel: every link of the board - or, while a card is selected, that
        // card's links and below them its labels'. Each is shown the same way: web
        // links, folders and files, with groups.
        buildKanbanLinks() {
            const list = el('div', { class: 'kb-links-list' });
            const active = this._kbSelected && this.kbCard(this._kbSelected);
            const entriesOf = links => this.kbSortLinks((links || []).map(l => ({ key: String(l.url).trim().toLowerCase(), url: l.url, label: l.label, added: l.added, link: l, cards: [] })));
            const view = (head, ctx) => list.append(head, this.buildKbLinkView(ctx));
            const labelPart = (lb, many) => {
                const fold = this.kbLabelFold(lb, many, (lb.links || []).length, !active);
                if (fold.folded) { list.append(el('div', { class: 'kb-links-of', 'data-label-links': lb.id }, fold.head)); return; }
                const n = this.kbCards().filter(c => (c.labels || []).includes(lb.id)).length;
                const byCard = this.kbByCard(lb.id);
                view(el('div', { class: 'kb-links-of' }, fold.head, el('span', { class: 'kb-spacer' }),
                    el('button', { class: 'kb-lk-btn kb-bycard' + (byCard ? ' on' : ''), type: 'button', text: '🃏 By card', title: byCard ? 'Back to its own groups' : 'Group its links by the card each came from', onclick: () => { this.kbByCard(lb.id, true); this.renderKanbanBoard(this.kbScrollState()); } })), {
                    byCard,
                    scope: `label:${lb.id}`, items: entriesOf(lb.links), labelId: lb.id,
                    add: (link) => {
                        const had = (lb.links || []).find(l => linkKey(l.url) === linkKey(link.url));
                        if (had) { if (link.label) had.label = link.label; } else lb.links = (lb.links || []).concat(Object.assign(active ? { from: active.id } : {}, link));
                    },
                    rename: (e, v) => { e.link.label = v; },
                    ask: e => `Take "${kbLinkText(e)}" off the label "${lb.name}"? It goes from ${n === 1 ? 'the 1 card' : `all ${n} cards`} with that label.`,
                    remove: (es) => { lb.links = (lb.links || []).filter(l => !es.some(e => e.link === l)); },
                    from: { id: '', labelId: lb.id, panel: true }
                });
            };
            if (!active) {
                const all = this.kbAllLinks();
                const items = [].concat(all.urls, all.folders, all.files);
                const main = this.kbFoldHead('all', 'All links', items.length);
                list.append(el('div', { class: 'kb-links-of' }, main.head));
                if (!main.folded) list.append(this.buildKbLinkView({
                    scope: '', items,
                    add: (link) => {
                        const key = linkKey(link.url);
                        const list0 = this.kanban.panelLinks || (this.kanban.panelLinks = []);
                        const had = list0.find(l => linkKey(l.url) === key);
                        if (had) { if (link.label) had.label = link.label; } else if (!this.kbCards().some(c => (c.links || []).some(l => linkKey(l.url) === key))) list0.push(Object.assign({ id: uid('pl') }, link));
                    },
                    rename: (e, v) => {
                        const same = l => linkKey(l.url) === linkKey(e.url);
                        [].concat(this.kanban.panelLinks || [], ...this.kbCards().map(c => c.links || []), ...(this.kanban.labels || []).map(lb => lb.links || [])).filter(same).forEach((l) => { l.label = v; });
                    },
                    ask: (e) => {
                        const on = e.cards.map(c => `"${c.title}"`);
                        const tags = (e.labels || []).map(lb => `"${lb.name}"`).join(', ');
                        return `Delete the link "${kbLinkText(e)}"?`
                            + (on.length ? ` It also goes from ${on.length === 1 ? 'the card' : `${on.length} cards:`} ${on.slice(0, 5).join(', ')}${on.length > 5 ? '...' : ''}.` : '')
                            + (tags ? ` And from the label ${tags}.` : '');
                    },
                    remove: es => this.kbDeleteLinks(es.map(e => e.url)),
                    from: null
                }));
                // Below it, every label and its links, folded.
                this.kanban.labels.forEach(lb => labelPart(lb, true));
            } else {
                const mine = this.kbFoldHead('card', active.title, (active.links || []).length);
                const top = el('div', { class: 'kb-links-of', 'data-card-links': active.id }, mine.head);
                if (mine.folded) list.append(top);
                else view(top, {
                    scope: `card:${active.id}`, items: entriesOf(active.links), cardId: active.id,
                    add: (link) => {
                        const had = (active.links || []).find(l => linkKey(l.url) === linkKey(link.url));
                        if (had) { if (link.label) had.label = link.label; } else active.links = (active.links || []).concat(link);
                    },
                    rename: (e, v) => { e.link.label = v; this.kbRenameLabelCopies(active, e.url, v); },
                    ask: e => `Remove the link "${kbLinkText(e)}" from this card?`,
                    remove: (es) => { active.links = (active.links || []).filter(l => !es.some(e => e.link === l)); },
                    from: { id: active.id, panel: true }
                });
                const labels = this.kbCardLabels(active);
                labels.forEach(lb => labelPart(lb, labels.length > 1));
            }
            const sort = el('select', { class: 'kb-select kb-links-sort', title: 'Sort the links' },
                ...[['az', 'A to Z'], ['za', 'Z to A'], ['new', 'Newest first'], ['old', 'Oldest first'], ['opened', 'Last opened']].map(([v, t]) => el('option', { value: v, text: t, selected: this.kbLinksSort() === v })));
            sort.addEventListener('change', () => {
                try { localStorage.setItem('flowchart-kb-links-sort', sort.value); } catch (e) { /* not kept */ }
                this.renderKanbanBoard(this.kbScrollState());
            });
            return el('div', { class: 'kb-links' },
                el('div', { class: 'kb-links-title' }, el('b', { text: '🔗 Links' }), el('span', { class: 'kb-spacer' }), sort,
                    el('button', { class: 'kb-lk-btn', type: 'button', text: '✕', title: 'Hide (🔗 at the top shows it again)', onclick: () => { localStorage.setItem('flowchart-kb-links', '0'); this.renderKanbanBoard(this.kbScrollState()); } })),
                list);
        },

        // One set of links (the board's, a card's or a label's): its three categories.
        buildKbLinkView(ctx) {
            const scope = ctx.scope;
            const kindOf = e => LINK_KINDS[['🔗', '📁', '📄'].indexOf(kbLinkIcon(e.url))];
            const view = el('div', { class: 'kb-links-view', 'data-scope': scope, 'data-label-links': ctx.labelId || null, 'data-card-links': ctx.cardId || null });
            // Which group a link is in (shown once its category has groups).
            const mover = (e, kind) => {
                const groups = ctx.byCard ? [] : this.kbLinkGroups(kind, scope);
                if (!groups.length) return null;
                const sel = el('select', { class: 'kb-links-move', title: 'Move to a group' },
                    el('option', { value: '', text: 'No group' }), ...groups.map(g => el('option', { value: g.id, text: g.name })));
                sel.value = this.kbLinkGroupOf(e.url, kind, scope);
                sel.addEventListener('change', () => { this.kbSetLinkGroup(e.url, sel.value, scope); this.kanbanChanged(); });
                return sel;
            };
            const rowOf = (e) => {
                const kind = kindOf(e);
                const row = el('div', { class: 'kb-links-row', title: `${kbShowUrl(e.url)}\n${(e.labels || []).length ? `Label: ${e.labels.map(lb => lb.name).join(', ')}\n` : ''}${e.cards.length ? `On: ${e.cards.map(c => c.title).join(', ')}\n` : ''}${e.added ? `Added ${new Date(e.added).toLocaleString()}\n` : ''}Drag onto a card to add it there, or into a group` });
                const show = () => {
                    row.innerHTML = '';
                    row.append(
                        el('span', { class: 'kb-links-grip', text: '⠿' }),
                        el('span', { class: 'kb-links-icon', text: kbLinkIcon(e.url) }),
                        el('a', { class: 'kb-links-a', href: kbHref(e.url), target: '_blank', rel: 'noopener', draggable: 'false', onclick: (ev) => kbOpenLink(ev, e.url, this) }, kbLinkInner(e.url, withType(e.label || kbPlainUrl(e.url), e.url))),
                        e.cards.length ? el('span', { class: 'kb-links-n', text: String(e.cards.length), title: `On ${e.cards.length} card${e.cards.length === 1 ? '' : 's'}` }) : '',
                        mover(e, kind) || '',
                        el('button', { class: 'kb-lk-btn', type: 'button', text: '✎', title: 'Rename it', onclick: rename }),
                        el('button', { class: 'kb-lk-btn', type: 'button', text: '✕', title: 'Delete this link', onclick: async () => {
                            if (!await this.showConfirmDialog(ctx.ask(e), scope ? 'Remove' : 'Delete')) return;
                            ctx.remove([e]);
                            this.kbSetLinkGroup(e.url, '', scope);
                            this.kanbanChanged();
                        } }));
                };
                const rename = () => {
                    const inp = el('input', { class: 'kb-links-in', type: 'text', value: e.label, placeholder: 'Name for it' });
                    let over = false;
                    const finish = (save) => {
                        if (over) return;
                        over = true;
                        const v = inp.value.trim();
                        if (!save || v === e.label) { show(); return; }
                        ctx.rename(e, v);
                        afterClick(() => this.kanbanChanged());
                    };
                    inp.addEventListener('keydown', (ke) => { ke.stopPropagation(); if (ke.key === 'Enter') { ke.preventDefault(); finish(true); } if (ke.key === 'Escape') finish(false); });
                    inp.addEventListener('blur', () => finish(true));
                    row.innerHTML = '';
                    row.append(inp);
                    inp.focus();
                    inp.select();
                };
                show();
                this.wireKanbanLinkDrag(row, e, ctx.from);
                return row;
            };
            // Adding one here: the address or path, Enter, then a name (or none), Enter.
            const adder = (kind, hint, gid) => {
                const inp = el('input', { class: 'kb-links-in kb-links-add', type: 'text', placeholder: hint, 'data-kind': kind, 'data-in': gid || 'none' });
                let url = '';
                let picName = '';
                const reset = () => { url = ''; inp.value = ''; inp.placeholder = hint; };
                kbPastePic(inp, this, (src, name) => { url = src; picName = name; inp.value = ''; inp.placeholder = 'Picture added - name it (Enter to skip)'; if (document.activeElement !== inp) save(''); });
                const save = (label) => {
                    const u = url;
                    reset();
                    if (!u) return;
                    ctx.add({ label: label || (kbIsPic(u) ? picName : ''), url: u, added: now() });
                    if (gid) this.kbSetLinkGroup(u, gid, scope);
                    this.kanbanChanged();
                };
                inp.addEventListener('keydown', (ke) => {
                    ke.stopPropagation();
                    if (ke.key === 'Escape') { reset(); inp.blur(); return; }
                    if (ke.key !== 'Enter') return;
                    ke.preventDefault();
                    const v = kbPlainUrl(inp.value);
                    if (url) {
                        save(inp.value.trim());
                        const again = document.querySelector(`#kanban-view .kb-links-view[data-scope="${scope}"] .kb-links-add[data-kind="${kind}"][data-in="${gid || 'none'}"]`);
                        if (again) again.focus();
                        return;
                    }
                    if (!v) return;
                    if (kind !== 'url' && !kbHref(v).startsWith('file:')) { this.showNotification('That is not a full path - for example C:\\Projects or \\\\server\\folder.'); return; }
                    url = v;
                    inp.value = '';
                    inp.placeholder = 'Name for it (Enter to skip)';
                });
                inp.addEventListener('blur', () => { if (url) afterClick(() => save(inp.value.trim())); });
                return inp;
            };
            // A name typed in place: Enter or leaving keeps it, Esc doesn't.
            const nameBox = (value, done) => {
                const inp = el('input', { class: 'kb-links-in', type: 'text', value, placeholder: 'Group name' });
                let over = false;
                const finish = (keep) => { if (over) return; over = true; done(keep ? inp.value.trim() : ''); };
                inp.addEventListener('keydown', (ke) => { ke.stopPropagation(); if (ke.key === 'Enter') { ke.preventDefault(); finish(true); } if (ke.key === 'Escape') finish(false); });
                inp.addEventListener('blur', () => finish(true));
                setTimeout(() => { inp.focus(); inp.select(); }, 0);
                return inp;
            };
            this.kbLoadLinkFolds();
            const groupBox = (g, kind, items, hint) => {
                const folded = this._kbLinkFolds.has(g.id);
                const head = el('div', { class: 'kb-links-ghead' });
                const show = () => {
                    head.innerHTML = '';
                    head.append(
                        el('button', { class: 'kb-links-gname', type: 'button', title: folded ? 'Open the group' : 'Fold the group', text: `${folded ? '▸' : '▾'} ${g.name} (${items.length})`, onclick: () => {
                            if (folded) this._kbLinkFolds.delete(g.id); else this._kbLinkFolds.add(g.id);
                            this.renderKanbanBoard(this.kbScrollState());
                        } }),
                        el('button', { class: 'kb-lk-btn', type: 'button', text: '✎', title: 'Rename the group', onclick: () => {
                            head.innerHTML = '';
                            head.append(nameBox(g.name, (v) => { if (v && v !== g.name) { g.name = v; afterClick(() => this.kanbanChanged()); } else show(); }));
                        } }),
                        el('button', { class: 'kb-lk-btn', type: 'button', text: '✕', title: 'Delete the group (its links can stay)', onclick: () => this.kbDeleteLinkGroup(g, items, ctx) }));
                };
                show();
                const box = el('div', { class: 'kb-links-group', 'data-kind': kind, 'data-group': g.id }, head);
                if (!folded) box.append(adder(kind, hint, g.id), ...items.map(rowOf), items.length ? '' : el('div', { class: 'kb-links-none', text: 'Drag links here, or add one.' }));
                return box;
            };
            const section = (name, kind, hint) => {
                const items = ctx.items.filter(e => kindOf(e) === kind);
                // By the card each came from: its groups make themselves.
                if (ctx.byCard) {
                    const cardOf = (e) => { const id = e.link && e.link.from; return id ? this.kbCard(id) || (this.kanban.archived || []).find(x => x.id === id) : null; };
                    const sec0 = el('div', { class: 'kb-links-sec' }, el('div', { class: 'kb-links-head' }, el('span', { text: `${name} (${items.length})` })));
                    sec0.append(adder(kind, hint, ''));
                    const groups0 = new Map();
                    items.forEach((e) => { const cd = cardOf(e); const k = cd ? cd.id : ''; if (!groups0.has(k)) groups0.set(k, { card: cd, items: [] }); groups0.get(k).items.push(e); });
                    [...groups0.values()].filter(g => g.card).sort((a, b) => a.card.title.localeCompare(b.card.title, undefined, { sensitivity: 'base', numeric: true })).forEach((g) => {
                        const key = `by:${scope}:${kind}:${g.card.id}`;
                        const folded = this._kbLinkFolds.has(key);
                        const box = el('div', { class: 'kb-links-group' }, el('div', { class: 'kb-links-ghead' },
                            el('button', { class: 'kb-links-gname', type: 'button', title: folded ? 'Open' : 'Fold', text: `${folded ? '▸' : '▾'} ${g.card.title} (${g.items.length})`, onclick: () => {
                                if (folded) this._kbLinkFolds.delete(key); else this._kbLinkFolds.add(key);
                                this.renderKanbanBoard(this.kbScrollState());
                            } })));
                        if (!folded) box.append(...g.items.map(rowOf));
                        sec0.append(box);
                    });
                    if (groups0.has('')) sec0.append(...groups0.get('').items.map(rowOf));
                    if (!items.length) sec0.append(el('div', { class: 'kb-links-none', text: 'None yet.' }));
                    view.append(sec0);
                    return;
                }
                const groups = this.kbLinkGroups(kind, scope);
                const by = new Map(groups.map(g => [g.id, []]));
                const loose = items.filter((e) => { const id = this.kbLinkGroupOf(e.url, kind, scope); if (id) by.get(id).push(e); return !id; });
                const sec = el('div', { class: 'kb-links-sec', 'data-kind': kind, 'data-group': '' });
                const head = el('div', { class: 'kb-links-head' }, el('span', { text: `${name} (${items.length})` }), el('span', { class: 'kb-spacer' }));
                head.append(el('button', { class: 'kb-lk-btn kb-links-newg', type: 'button', text: '+ Group', title: `New group in ${name}`, onclick: (ev) => {
                    const box = nameBox('', (v) => {
                        if (!v) { box.remove(); return; }
                        (this.kanban.linkGroups || (this.kanban.linkGroups = [])).push({ id: uid('lg'), name: v, kind, scope });
                        afterClick(() => this.kanbanChanged());
                    });
                    ev.target.closest('.kb-links-head').after(box);
                } }));
                sec.append(head, adder(kind, hint, ''));
                groups.forEach(g => sec.append(groupBox(g, kind, by.get(g.id), hint)));
                sec.append(...loose.map(rowOf));
                if (!items.length && !groups.length) sec.append(el('div', { class: 'kb-links-none', text: 'None yet.' }));
                view.append(sec);
            };
            section('🌐 Web links', 'url', '+ Add web link');
            section('📁 Folders', 'folder', '+ Add folder path');
            section('📄 Files', 'file', '+ Add file path');
            return view;
        },

        // Drag by the row (on a touch screen: by its ⠿).
        // fromCard: a link on a card - dropped on another card, it is copied there.
        wireKanbanLinkDrag(row, entry, fromCard) {
            row.addEventListener('pointerdown', (e) => {
                if (fromCard) e.stopPropagation(); // the link, not the card
                if (e.button !== 0 || e.target.closest('button, input, select')) return;
                const inPanel = !fromCard || fromCard.panel;
                if (e.pointerType === 'touch' && inPanel && !e.target.closest('.kb-links-grip')) return;
                const kind = LINK_KINDS[['🔗', '📁', '📄'].indexOf(kbLinkIcon(entry.url))];
                const sx = e.clientX, sy = e.clientY;
                let ghost = null;
                let over = null;
                const move = (ev) => {
                    if (ev.pointerId !== e.pointerId) return;
                    if (!ghost) {
                        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
                        ghost = el('div', { class: 'kb-links-ghost', text: `${kbLinkIcon(entry.url)} ${entry.label || entry.url}` });
                        document.body.append(ghost);
                        document.body.classList.add('kb-dragging-body');
                    }
                    ev.preventDefault();
                    ghost.style.transform = `translate(${ev.clientX + 10}px, ${ev.clientY + 10}px)`;
                    const under = document.elementFromPoint(ev.clientX, ev.clientY);
                    let card = under && under.closest('#kanban-view .kb-card');
                    // A label's links, or (from a label) the selected card's; else one of
                    // its own category's groups (or out of them).
                    const part = under && under.closest('[data-label-links]');
                    const own = under && under.closest('[data-card-links]');
                    if (part && !(fromCard && fromCard.labelId === part.dataset.labelLinks)) card = part;
                    else if (own && !(fromCard && fromCard.id === own.dataset.cardLinks)) card = own;
                    else if (card && fromCard && card.dataset.id === fromCard.id) card = null;
                    if (!card && under && inPanel && row.isConnected) {
                        const g = under.closest('.kb-links-group, .kb-links-sec');
                        const view = g && g.closest('.kb-links-view');
                        if (g && g.dataset.kind === kind && view && view.contains(row)) card = g;
                    }
                    if (over && over !== card) over.classList.remove('kb-link-drop');
                    over = card;
                    if (over) over.classList.add('kb-link-drop');
                };
                const up = (ev) => {
                    if (ev.pointerId !== e.pointerId) return;
                    ['pointermove', 'pointerup', 'pointercancel'].forEach((t, i) => window.removeEventListener(t, i ? up : move));
                    if (!ghost) return;
                    ghost.remove();
                    document.body.classList.remove('kb-dragging-body');
                    // The click ending a drag doesn't open the link.
                    const eat = (ce) => { ce.stopPropagation(); ce.preventDefault(); };
                    window.addEventListener('click', eat, { capture: true, once: true });
                    setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 0);
                    if (over) over.classList.remove('kb-link-drop');
                    if (over && ev.type === 'pointerup' && over.dataset.labelLinks) {
                        const lb = this.kbLabel(over.dataset.labelLinks);
                        if (lb) this.kbAddLabelLink(lb, { url: entry.url, label: entry.label }, fromCard && fromCard.id);
                        return;
                    }
                    if (over && ev.type === 'pointerup' && over.dataset.group !== undefined) {
                        const scope = (over.closest('.kb-links-view') || { dataset: {} }).dataset.scope || '';
                        if (this.kbLinkGroupOf(entry.url, kind, scope) !== over.dataset.group) { this.kbSetLinkGroup(entry.url, over.dataset.group, scope); this.kanbanChanged(); }
                        return;
                    }
                    const card = over && ev.type === 'pointerup' && this.kbCard(over.dataset.id || over.dataset.cardLinks);
                    if (!card) return;
                    if ((card.links || []).some(l => String(l.url).trim().toLowerCase() === entry.key)) { this.showNotification(`"${card.title}" already has that link.`); return; }
                    card.links = (card.links || []).concat({ label: entry.label, url: entry.url, added: now() });
                    this.kanbanChanged();
                    this.showNotification(`${fromCard ? 'Copied' : 'Added'} the link to "${card.title}".`);
                };
                window.addEventListener('pointermove', move, { passive: false });
                window.addEventListener('pointerup', up);
                window.addEventListener('pointercancel', up);
            });
        },

        kbChipStyle(l) { const c = labelColor(l.color); return `background:${c}; color:${darkText(c) ? '#172b4d' : '#fff'}`; },

        buildKanbanCard(card) {
            const done = this.kbIsDone(card);
            const ckDone = card.checklist.filter(c => c.done).length;
            const overdue = card.due && !done && card.due < todayStr();
            const ageDays = days(now() - (card.moved || card.created));
            const node = el('div', {
                class: 'kb-card' + (card.id === this._kbSelected ? ' selected' : '') + (card.blocked ? ' blocked' : '') + (done ? ' done' : '') + (card.highlight ? ' highlighted' : ''),
                'data-id': card.id, tabindex: '0'
            },
                // The title, with the card's buttons and bubbles at the top right.
                el('div', { class: 'kb-card-head' },
                    el('div', { class: 'kb-card-title', text: card.title }),
                    el('div', { class: 'kb-card-tools' },
                    // Highlights the card (shown on the selected card, and on highlighted ones).
                    // (A yellow square: the pen looked too like the ✎ Edit button beside it.)
                    el('button', { class: 'kb-card-flow kb-hl-btn', type: 'button', title: card.highlight ? 'Remove the highlight' : 'Highlight this card', 'aria-label': card.highlight ? 'Remove the highlight' : 'Highlight this card',
                        onclick: (e) => { e.stopPropagation(); card.highlight = !card.highlight; this.kanbanChanged(); } }),
                    // Phone only: the card's notes, opened and focused on this card.
                    el('button', { class: 'kb-card-flow kb-card-note-m', type: 'button', text: '📝', title: 'Edit the note of this card',
                        onclick: (e) => { e.stopPropagation(); this._kbSelected = card.id; this.openKbCardNotes(card.id, { focus: true, force: true }); } }),
                    // (Archive is in the card's details - ✎ - not on the card.)
                    // Opens the flowchart on this card's node.
                    el('button', { class: 'kb-card-flow', type: 'button', title: 'Show this card in the flowchart',
                        onclick: (e) => { e.stopPropagation(); this.showKanbanCardInFlowchart(card.id); } }, window.viewIconEl('flow')),
                    // The card's morph matrix (ideaboard.js): its checklist items the rows, their bullets the ideas.
                    typeof this.vmCardMatrix === 'function' ? el('button', { class: 'kb-card-flow', type: 'button', title: 'Morph matrix: the checklist items are the rows, the bullets in their notes the ideas',
                        onclick: (e) => { e.stopPropagation(); this.vmCardMatrix(card.id); } }, window.viewIconEl('morph')) : null,
                    // On a shared board: the bubble of whoever last changed it, too.
                    this.kbIsShared() && (card.editedBy || card.createdBy) && (card.editedBy || card.createdBy) !== card.assignee
                        ? (() => { const a = avatar(card.editedBy || card.createdBy, 'sm kb-editor'); a.title = `${card.editedBy ? 'Last changed' : 'Added'} by ${card.editedBy || card.createdBy}`; return a; })() : null,
                    card.assignee ? avatar(card.assignee) : null,
                    // Opens the card's details (at the very right).
                    el('button', { class: 'kb-card-flow', type: 'button', text: '✎', title: 'Edit card',
                        onclick: (e) => { e.stopPropagation(); this._kbSelected = card.id; this.openKanbanCard(card.id); } }))),
                card.category ? el('div', { class: 'kb-card-cat', text: card.category }) : null,
                // Who issued it and what it's for show on the selected card.
                card.id === this._kbSelected && (card.issuer || card.purpose)
                    ? el('div', { class: 'kb-card-about' }, card.issuer ? el('b', { text: `Issued by ${card.issuer}` }) : null, card.issuer && card.purpose ? ' - ' : null, card.purpose || null)
                    : null,
                card.blocked ? el('div', { class: 'kb-blocked', text: '⛔ Blocked' + (card.blockReason ? ` - ${card.blockReason}` : '') }) : null,
                this.buildKanbanCardChecklist(card),
                // Criteria comparisons put in the card's notes (criteria.js): a click
                // opens the comparison in the flowchart.
                typeof this.critComparisonsOfCard === 'function' ? this.critComparisonsOfCard(card) : null,
                this.buildKanbanCardLinks(card),
                // Labels: click one to change it, "+ label" to add one.
                el('div', { class: 'kb-chips' + (card.labels.length ? '' : ' none') }, ...card.labels.map((id) => {
                    const l = this.kbLabel(id);
                    return l ? el('button', { class: 'kb-chip', type: 'button', style: this.kbChipStyle(l), text: l.name, title: 'Change the labels', onclick: (e) => { e.stopPropagation(); this.openKbLabelPicker(card.id, e.currentTarget.getBoundingClientRect()); } }) : null;
                }), el('button', { class: 'kb-chip-add', type: 'button', text: '+ label', title: 'Add a label', onclick: (e) => { e.stopPropagation(); this.openKbLabelPicker(card.id, e.currentTarget.getBoundingClientRect()); } })),
                el('div', { class: 'kb-card-foot' },
                    card.checklist.length ? el('span', { class: 'kb-meta' + (ckDone === card.checklist.length ? ' full' : ''), text: `☑ ${ckDone}/${card.checklist.length}`, title: 'Checklist' }) : null,
                    card.due ? el('span', { class: 'kb-meta' + (overdue ? ' overdue' : ''), text: `🗓 ${fmtDue(card.due)}`, title: overdue ? 'Overdue' : 'Due' }) : null,
                    !done && ageDays >= 3 ? el('span', { class: 'kb-age', title: `${Math.floor(ageDays)} days in this column`, text: '●'.repeat(Math.min(4, Math.floor(Math.log2(ageDays)))) }) : null,
                    el('span', { class: 'kb-spacer' }),
                    card.links && card.links.length ? el('span', { class: 'kb-meta', text: `🔗 ${card.links.length}`, title: card.links.map(l => l.label || kbShowUrl(l.url)).join('\n') }) : null,
                el('span', { class: 'kb-card-stamp', text: card.editedAt
                    ? `Edited ${(window.__stampText || (() => ''))(card.editedAt, card.editedBy)}`
                    : `Added ${(window.__stampText || (() => ''))(card.created, card.createdBy)}` })));
            this.wireKanbanDrag(node, card);
            return node;
        },

        // The card's checklist, right on the card: tick items, edit their text in
        // place (emptying one removes it), and add new ones (the add box shows
        // while the pointer is over the card).
        buildKanbanCardChecklist(card) {
            const box = el('div', { class: 'kb-cl' });
            const commit = () => { this._kbCardEditing = null; this.kanbanChanged(); };
            card.checklist.forEach((item) => {
                const cb = el('input', { type: 'checkbox', checked: item.done, title: item.done ? 'Done - untick' : 'Tick off' });
                cb.addEventListener('change', () => { item.done = cb.checked; commit(); });
                // An assumption item (its node made Pink) reads red, as in the notes.
                // A box that wraps long text (growing to fit) rather than one line.
                const tx = el('textarea', { class: 'kb-cl-text kb-cl-wrap' + (item.done ? ' done' : ''), rows: '1', style: /^Assumption: /.test(item.text) ? 'color:#d42a2a;' : null });
                tx.value = item.text;
                const fit = () => { tx.style.height = 'auto'; tx.style.height = `${tx.scrollHeight}px`; };
                tx.addEventListener('input', fit);
                requestAnimationFrame(fit);
                tx.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); tx.blur(); }
                    if (e.key === 'Escape') { tx.value = item.text; tx.blur(); }
                    e.stopPropagation();
                });
                tx.addEventListener('blur', () => {
                    const v = tx.value.trim();
                    if (v === item.text) return;
                    if (!v) card.checklist = card.checklist.filter(x => x !== item);
                    else item.text = v;
                    commit();
                });
                box.append(el('label', { class: 'kb-cl-item' }, cb, tx));
            });
            const add = el('input', { class: 'kb-cl-add', type: 'text', placeholder: '+ Add checklist item' });
            let entered = false;
            add.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Escape') { add.value = ''; add.blur(); return; }
                if (e.key !== 'Enter' || !add.value.trim()) return;
                e.preventDefault();
                const typed = add.value.trim();
                add.value = '';
                entered = true; // the redraw takes this box away: not a click elsewhere
                card.checklist.push({ id: uid('ck'), text: typed, done: false });
                // Ready for the next item: the redrawn card's add box gets the
                // cursor straight away, so fast typing isn't lost in between.
                this._kbCardEditing = card.id;
                this.kanbanChanged();
                const next = document.querySelector(`#kanban-view .kb-card[data-id="${card.id}"] .kb-cl-add`);
                if (next) next.focus();
            });
            // Clicking elsewhere accepts what was typed.
            add.addEventListener('blur', () => {
                if (entered) return;
                // The row stays until the click is done, so nothing moves under it.
                box.classList.add('adding');
                afterClick(() => box.classList.remove('adding'));
                const typed = add.value.trim();
                add.value = '';
                if (this._kbCardEditing === card.id) this._kbCardEditing = null;
                const now0 = typed && this.kbCard(card.id);
                if (!now0) return;
                now0.checklist.push({ id: uid('ck'), text: typed, done: false });
                afterClick(() => this.kanbanChanged());
            });
            // An assumption: a checklist item starting "Assumption: " (a pink node
            // under the card in the flowchart, an item in the card's notes).
            const assume = el('button', { class: 'kb-cl-assume', type: 'button', text: '+ Assumption', title: 'Add an assumption to the checklist', style: 'margin:2px 0 4px; padding:2px 8px; border:none; border-radius:4px; background:#e75480; color:#fff; cursor:pointer; font-size:12px;' });
            assume.addEventListener('mousedown', (e) => { e.stopPropagation(); entered = true; });
            assume.addEventListener('click', async (e) => {
                e.stopPropagation();
                let typed = add.value.trim();
                add.value = '';
                entered = false;
                if (!typed) typed = String((await this.showNameDialog('Assumption', '')) || '').trim();
                typed = typed.replace(/^Assumption:\s*/i, '');
                const c = typed && this.kbCard(card.id);
                if (!c) return;
                c.checklist.push({ id: uid('ck'), text: `Assumption: ${typed}`, done: false });
                this.kanbanChanged();
            });
            box.prepend(assume);
            box.prepend(add); // at the top, so it stays put
            if (this._kbCardEditing === card.id) {
                box.classList.add('adding');
                setTimeout(() => { if (add.isConnected) add.focus(); }, 0);
            }
            return box;
        },

        buildKanbanAdd(col, lane) {
            const box = el('div', { class: 'kb-create' });
            const open = () => {
                box.innerHTML = '';
                const ta = el('textarea', { class: 'kb-create-input', rows: '2', placeholder: 'What needs to be done?' });
                const add = (pick) => {
                    const title = ta.value.trim();
                    if (!title) return false;
                    const fields = { title, column: col.id };
                    if (lane.person !== undefined) fields.assignee = lane.person;
                    // On a shared board a new card goes under the name of whoever adds it.
                    else if (this.kbIsShared() && this.kbMyName()) fields.assignee = this.kbMyName();
                    if (lane.label) fields.labels = [lane.label.id];
                    if (lane.category) fields.category = lane.category;
                    const card = this.kbNewCard(fields);
                    this.kanban.cards.push(card);
                    const reopen = col.id + '|' + (lane.key === null ? '' : lane.key);
                    const r0 = box.getBoundingClientRect();
                    const at = { left: r0.left, top: r0.top, bottom: r0.bottom };
                    // Typed and Entered: pick (or type) its label, then on to the next card.
                    if (pick && !lane.label) {
                        this.kanbanChanged();
                        this.openKbLabelPicker(card.id, at, () => { this._kbReopenCreate = reopen; this.renderKanbanBoard(this.kbScrollState()); });
                    } else {
                        this._kbReopenCreate = reopen;
                        this.kanbanChanged();
                    }
                    return true;
                };
                ta.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); add(true); }
                    if (e.key === 'Escape') { e.preventDefault(); this.renderKanbanBoard(this.kbScrollState()); }
                });
                ta.addEventListener('blur', () => setTimeout(() => {
                    if (!box.isConnected || box.contains(document.activeElement)) return;
                    if (!add()) this.renderKanbanBoard(this.kbScrollState());
                }, 120));
                box.append(ta, el('div', { class: 'kb-create-hint', text: 'Enter to add, Esc to cancel' }));
                setTimeout(() => ta.focus(), 0);
            };
            box.append(el('button', { class: 'kb-create-btn', type: 'button', text: '+ Create', onclick: open }));
            // Keep the box open after adding, for the next card.
            const key = col.id + '|' + (lane.key === null ? '' : lane.key);
            if (this._kbReopenCreate === key) { this._kbReopenCreate = null; setTimeout(open, 0); }
            return box;
        },

        // ----- Drag and drop (mouse, pen, and touch after a short hold) -----
        wireKanbanDrag(node, card) {
            node.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 || e.target.closest('button, input, textarea, select, a')) return;
                const sx = e.clientX, sy = e.clientY;
                const touch = e.pointerType === 'touch';
                let dragging = false;
                let ghost = null;
                let offX = 0, offY = 0;
                let holdTimer = null;
                let armed = !touch;
                const board = node.closest('.kb-rows') || node.closest('.kb-board');
                const stopTouchScroll = (te) => { if (dragging) te.preventDefault(); };
                if (touch) {
                    holdTimer = setTimeout(() => { armed = true; node.classList.add('kb-armed'); if (navigator.vibrate) navigator.vibrate(15); }, 320);
                    node.addEventListener('touchmove', stopTouchScroll, { passive: false });
                }
                const begin = (x, y) => {
                    dragging = true;
                    const r = node.getBoundingClientRect();
                    offX = x - r.left;
                    offY = y - r.top;
                    ghost = node.cloneNode(true);
                    ghost.classList.add('kb-ghost');
                    ghost.classList.remove('kb-armed');
                    ghost.style.width = r.width + 'px';
                    document.body.append(ghost);
                    node.classList.add('kb-placeholder');
                    document.body.classList.add('kb-dragging-body');
                };
                const place = (x, y) => {
                    ghost.style.transform = `translate(${x - offX}px, ${y - offY}px) rotate(2deg)`;
                    // Scroll the board near its edges.
                    if (board) {
                        const br = board.getBoundingClientRect();
                        if (x < br.left + 50) board.scrollLeft -= 14;
                        else if (x > br.right - 50) board.scrollLeft += 14;
                        if (y < br.top + 40) board.scrollTop -= 12;
                        else if (y > br.bottom - 40) board.scrollTop += 12;
                    }
                    const under = document.elementFromPoint(x, y);
                    const cell = under && under.closest('#kanban-view .kb-cell');
                    if (!cell) return;
                    const cr = cell.getBoundingClientRect();
                    if (y > cr.bottom - 40) cell.scrollTop += 10;
                    else if (y < cr.top + 30) cell.scrollTop -= 10;
                    const others = [...cell.querySelectorAll('.kb-card')].filter(c => c !== node);
                    const before = others.find((c) => { const b = c.getBoundingClientRect(); return y < b.top + b.height / 2; });
                    const add = cell.querySelector('.kb-create');
                    const ref = before || add;
                    if (node.nextSibling !== ref || node.parentNode !== cell) cell.insertBefore(node, ref);
                };
                const move = (ev) => {
                    if (ev.pointerId !== e.pointerId) return;
                    const dist = Math.hypot(ev.clientX - sx, ev.clientY - sy);
                    if (!dragging) {
                        if (!armed) { if (dist > 8) cleanup(); return; }
                        if (dist < 5) return;
                        begin(ev.clientX, ev.clientY);
                    }
                    ev.preventDefault();
                    place(ev.clientX, ev.clientY);
                };
                const up = (ev) => {
                    if (ev.pointerId !== e.pointerId) return;
                    const wasDragging = dragging;
                    cleanup();
                    if (wasDragging) {
                        const cell = node.parentNode;
                        if (!cell || !cell.classList || !cell.classList.contains('kb-cell')) { this.renderKanban(); return; }
                        const next = node.nextElementSibling && node.nextElementSibling.classList.contains('kb-card') ? node.nextElementSibling.dataset.id : null;
                        const lane = cell.dataset.grouped ? cell.dataset.lane : undefined;
                        const before = JSON.stringify(this.kbCards().map(c => [c.id, c.column, c.assignee, c.labels[0] || '']));
                        this.kbMoveCard(card.id, cell.dataset.col, next, lane);
                        if (JSON.stringify(this.kbCards().map(c => [c.id, c.column, c.assignee, c.labels[0] || ''])) === before) this.renderKanban();
                    } else if (ev.type === 'pointerup' && !(touch && armed)) {
                        // A click selects the card (and shows its notes, if Notes is
                        // open); its details open from the ✎ on the card.
                        if (this._kbSelected !== card.id) {
                            this._kbSelected = card.id;
                            this.renderKanbanBoard(this.kbScrollState());
                            if (this.notesPanelShowing()) this.openKbCardNotes(card.id);
                        }
                    }
                };
                const cleanup = () => {
                    clearTimeout(holdTimer);
                    window.removeEventListener('pointermove', move);
                    window.removeEventListener('pointerup', up);
                    window.removeEventListener('pointercancel', up);
                    node.removeEventListener('touchmove', stopTouchScroll);
                    node.classList.remove('kb-placeholder', 'kb-armed');
                    document.body.classList.remove('kb-dragging-body');
                    if (ghost) ghost.remove();
                    ghost = null;
                    dragging = false;
                };
                window.addEventListener('pointermove', move, { passive: false });
                window.addEventListener('pointerup', up);
                window.addEventListener('pointercancel', up);
            });
        },

        // ----- Kanban notes: a Title per column, a Subheading per card -----
        // A "Kanban notes" tab in the flowchart's notes, kept in board order as
        // cards come, go and move (what's written under a card's heading moves
        // with it). Checklist items are Minor headings, done cards crossed out.
        // Headings are compared with their whitespace tidied (kbNorm): the notes
        // editor turns runs of spaces into &nbsp;.
        kbNoteLabel(card) { return kbNorm(card.title) || 'Card'; },
        // Two cards can share a title: the nth one (in board order) goes with
        // the nth heading of it.
        // The order cards are written in the Kanban notes: by column, and within
        // a column grouped by first label (A-Z), cards without one last.
        kbNoteCards(colId) {
            const lname = c => (c.labels.length && this.kbLabel(c.labels[0]) ? this.kbLabel(c.labels[0]).name.toLowerCase() : '\uffff');
            return this.kbCards().filter(c => c.column === colId).map((c, i) => ({ c, i }))
                .sort((a, b) => (lname(a.c) < lname(b.c) ? -1 : lname(a.c) > lname(b.c) ? 1 : a.i - b.i)).map(x => x.c);
        },

        kbNoteOccurrence(card) {
            const label = this.kbNoteLabel(card);
            const order = this.kanban.columns.flatMap(col => this.kbNoteCards(col.id));
            return Math.max(0, order.filter(c => this.kbNoteLabel(c) === label).indexOf(card));
        },

        kanbanNotesTab(create) {
            const k = this.kanban;
            if (!k) return null;
            let tab = k.notesTabId ? (this.notesTabs || []).find(x => x.id === k.notesTabId) : null;
            if (!tab && create && !k.notesRetired && k.notesTabId && typeof this.getDefaultNotesTab === 'function') {
                tab = this.getDefaultNotesTab('Kanban notes');
                tab.content = '<p>Notes for the Kanban board: a title for each column and each card. They follow the board - write under them.</p>';
                this.notesTabs.push(tab);
                if (Array.isArray(this.notesPinned)) this.notesPinned.push(`chart:${tab.id}`);
                k.notesTabId = tab.id;
                k.noteTitles = {};
                if (typeof this.renderNotesTabBar === 'function') this.renderNotesTabBar();
            }
            return tab;
        },

        syncKanbanNotes() {
            const k = this.kanban;
            if (!k || k.notesRetired || !k.notesTabId) return false;
            const tab = this.kanbanNotesTab(false);
            if (!tab) return false;
            const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
            const blocks = Array.from(doc.body.childNodes).filter(n => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim()));
            // Headings written last time, by tag and text -> ids in order.
            const tagOf = id => (id.startsWith('col:') ? 'H4' : id.startsWith('ck:') ? 'H6' : 'H5');
            const byText = new Map();
            Object.entries(k.noteTitles || {}).forEach(([id, text]) => {
                const key = `${tagOf(id)}|${kbNorm(text)}`;
                if (!byText.has(key)) byText.set(key, []);
                byText.get(key).push(id);
            });
            const sections = new Map();
            const preamble = [];
            let cur = null;
            blocks.forEach((n) => {
                const isHead = n.nodeType === 1 && /^H[456]$/.test(n.tagName);
                const q = isHead ? byText.get(`${n.tagName}|${kbNorm(n.textContent)}`) : null;
                const id = q ? q.find(x => !sections.has(x)) : null;
                if (id) {
                    cur = { id, blocks: [], folded: n.getAttribute('data-folded') === 'true', title: kbNorm(n.textContent) };
                    sections.set(id, cur);
                    return;
                }
                if (cur) cur.blocks.push(n);
                else preamble.push(n);
            });
            const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            const hasContent = bs => bs.some(b => (b.textContent || '').trim() || (b.querySelector && b.querySelector('img')));
            const html = b => b.outerHTML || `<p>${escH(b.textContent)}</p>`;
            const out = [];
            preamble.forEach(b => out.push(html(b)));
            const titles = {};
            const live = new Set();
            const write = (id, tag, label, done, blankLine, body) => {
                live.add(id);
                titles[id] = label;
                const sec = sections.get(id);
                out.push(`<${tag}${sec && sec.folded ? ' data-folded="true"' : ''}${done ? ' data-done="true"' : ''}>${escH(label)}</${tag}>`);
                if (body !== undefined) out.push(body || '<p>&nbsp;</p>');
                else if (sec && sec.blocks.length) sec.blocks.forEach(b => out.push(html(b)));
                else if (blankLine) out.push('<p>&nbsp;</p>');
            };
            if (!k.noteCols) k.noteCols = {};
            const cardWins = this._kbCardWins || new Set();
            k.columns.forEach((col) => {
                write(`col:${col.id}`, 'h4', kbNorm(col.name), false, false);
                this.kbNoteCards(col.id).forEach((card) => {
                    const done = this.kbIsDone(card);
                    // What was written under the card goes to its notes for the
                    // column it was in then; what's shown is its notes for the
                    // column it's in now (a card moved back finds its old text).
                    const sec = sections.get(card.id);
                    if (sec && !cardWins.has(card.id)) {
                        const prev = k.noteCols[card.id] || card.column;
                        const text = hasContent(sec.blocks) ? sec.blocks.map(html).join('') : '';
                        if (text || (card.notes && card.notes[prev])) {
                            if (!card.notes) card.notes = {};
                            if (text) card.notes[prev] = text; else delete card.notes[prev];
                        }
                    }
                    if (card.notes && !Object.keys(card.notes).length) delete card.notes;
                    k.noteCols[card.id] = card.column;
                    write(card.id, 'h5', this.kbNoteLabel(card), done, true, (card.notes && card.notes[card.column]) || '');
                    card.checklist.forEach((item) => {
                        if (!item.text.trim()) return;
                        write(`ck:${item.id}`, 'h6', kbNorm(`${item.done ? '✓ ' : ''}${item.text}`), item.done, false);
                    });
                });
            });
            sections.forEach((sec, id) => {
                if (live.has(id) || !hasContent(sec.blocks)) return;
                out.push(`<h4>Removed: ${escH(sec.title)}</h4>`);
                sec.blocks.forEach(b => out.push(html(b)));
            });
            const result = out.join('');
            k.noteTitles = titles;
            Object.keys(k.noteCols).forEach((id) => { if (!this.kbCard(id)) delete k.noteCols[id]; });
            if (result === tab.content) return false;
            tab.content = result;
            this._kbNotesSeen = result;
            if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors();
            if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, result);
            return true;
        },

        // ----- A card's own notes (a hidden tab, one card at a time) -----
        // Every column as a Title, with the card's notes for that column under
        // it; the cursor goes to the column the card is in. Edits go back into
        // the card (and its current column's text into the Kanban notes).
        kbCardTab(create) {
            const k = this.kanban;
            if (!k) return null;
            let tab = k.cardTabId ? (this.notesTabs || []).find(x => x.id === k.cardTabId) : null;
            if (!tab && create && typeof this.getDefaultNotesTab === 'function') {
                tab = this.getDefaultNotesTab('Card notes');
                this.notesTabs.push(tab);
                k.cardTabId = tab.id;
            }
            return tab;
        },

        // Folds every Title in the note except `keep` (which is opened).
        kbFoldAllBut(editor, keep) {
            if (typeof this.toggleTitleFold !== 'function') return;
            Array.from(editor.model.document.getRoot().getChildren()).forEach((h) => {
                // (The Meeting Notes stay as they are.)
                if (!h.is('element', 'heading4') || kbIsMeetHead(h)) return;
                const folded = !!h.getAttribute('folded');
                if (h === keep && folded) this.toggleTitleFold(editor, h, false);
                else if (h !== keep && !folded) this.toggleTitleFold(editor, h, true);
            });
        },

        // Never listed with the ordinary tabs (the card notes have their own pill;
        // what's left of the old Kanban notes is in the notes list).
        isHiddenNotesTab(tab) {
            return !!(tab && this.kanban && (tab.id === this.kanban.cardTabId || (this.kanban.notesRetired && tab.id === this.kanban.notesTabId)));
        },

        kbColItems(card, colId) {
            return colId === card.column ? card.checklist : ((card.colChecklists && card.colChecklists[colId]) || []);
        },

        // Which card the card notes show is not saved: after loading, the card
        // is found again by the note's title (and, if several have that name,
        // its checklist). Without this its tick boxes and edits go nowhere.
        kbFindCardTabCard() {
            const tab = this.kbCardTab(false);
            if (!tab || (this._kbCardTabFor && this.kbCard(this._kbCardTabFor))) return;
            this._kbCardTabFor = null;
            const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
            const head = Array.from(doc.querySelectorAll('h5')).find(h => h.textContent.startsWith(TITLE_MARK));
            if (!head) return;
            const title = kbNorm(head.textContent.replace(/⁣/g, ''));
            const lines = new Set(Array.from(doc.querySelectorAll('h6')).map(h => kbNorm(h.textContent).replace(/^✓\s*/, '')));
            const itemsOf = c => this.kbCardTabCols(c).reduce((a, col) => a.concat(this.kbColItems(c, col.id).map(x => kbNorm(x.text)).filter(Boolean)), []);
            const same = this.kbCards().filter(c => kbNorm(c.title) === title);
            const allIn = same.filter(c => itemsOf(c).every(t => lines.has(t)));
            const full = allIn.filter(c => new Set(itemsOf(c)).size === lines.size);
            const card = same.length === 1 ? same[0] : (full.length === 1 ? full[0] : null);
            if (!card) return;
            if (allIn.includes(card)) {
                this._kbCardTabFor = card.id; this._kbCardTabSeen = tab.content;
                // Written when every board was shown: again, with just the card's.
                const heads = Array.from(doc.querySelectorAll('h4')).filter(h => !h.textContent.startsWith(MEET_MARK) && !h.textContent.startsWith(CRIT_MARK)).length;
                const hasCrit = Array.from(doc.querySelectorAll('h4')).some(h => h.textContent.startsWith(CRIT_MARK));
                if (heads !== this.kbCardTabCols(card).length || hasCrit !== !!this.kbCardCritHtml(card)) { this.writeKbCardTab(card); return; }
                { const ch = this.kbCardCritHtml(card); this._kbCardCritSig = ch ? ch.sig : ''; this._kbCardCritNodes = ch ? ch.nodes : []; }
                this._kbCardTabCols = this.kbCardTabCols(card).map(c => c.id);
            }
            else { this.writeKbCardTab(card); return; } // the card has newer items
            this.kbRefreshCardTabLinks(card);
        },

        // The links at the top of the card notes, by the names they have now
        // (they may have been renamed while the note wasn't looked at).
        kbRefreshCardTabLinks(card) {
            const tab = this.kbCardTab(false);
            if (!tab || !card || this._kbCardTabFor !== card.id) return;
            const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
            const kids = Array.from(doc.body.children);
            const end = kids.findIndex((n, i) => n.tagName === 'H4' || (i > 0 && n.tagName === 'H5'));
            const top = end < 0 ? kids : kids.slice(0, end);
            if (!top.length || top[0].tagName !== 'H5') return;
            const old = top.filter(n => n.tagName === 'P' && isLinkLine(n.textContent.trim()));
            const want = kbNoteLinkLines(card.links);
            if (old.length === want.length && old.every((n, i) => kbNorm(n.textContent) === kbNorm(want[i]))) return;
            let at = top[top.length - 1];
            while (old.includes(at)) at = at.previousElementSibling;
            old.forEach(n => n.remove());
            want.forEach((t) => { const p = doc.createElement('p'); p.textContent = t; at.after(p); at = p; });
            const same = tab.content === this._kbCardTabSeen;
            tab.content = doc.body.innerHTML;
            if (same) this._kbCardTabSeen = tab.content;
            if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors();
            if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, tab.content);
        },

        // The same idea twice in one list of a note (an AI reply imported twice):
        // the later copies go. Only plain lines - nothing under them, no picture.
        kbDedupeNoteHtml(html) {
            if (!html || html.indexOf('<li') < 0) return html;
            const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
            let gone = 0;
            const norm = t => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
            doc.querySelectorAll('ul, ol').forEach((list) => {
                const seen = new Set();
                Array.from(list.children).forEach((li) => {
                    if (li.tagName !== 'LI') return;
                    const t = norm(li.textContent);
                    if (!t) return;
                    const plain = !li.querySelector('ul, ol, img') && !/\[\[(image|drawing):/.test(li.innerHTML);
                    if (plain && seen.has(t)) { li.remove(); gone++; return; }
                    seen.add(t);
                });
            });
            return gone ? doc.body.innerHTML : html;
        },
        kbDedupeAllNotes() {
            if (!this.kanban) return false;
            let changed = false;
            const fix = (it) => { if (it && it.note) { const n = this.kbDedupeNoteHtml(it.note); if (n !== it.note) { it.note = n; changed = true; } } };
            const seen = new Set();
            const walk = (o) => {
                if (!o || typeof o !== 'object' || seen.has(o)) return;
                seen.add(o);
                if (Array.isArray(o)) { o.forEach(walk); return; }
                if (Array.isArray(o.checklist)) o.checklist.forEach(fix);
                if (o.colChecklists) Object.values(o.colChecklists).forEach(l => (l || []).forEach(fix));
                if (Array.isArray(o.cards)) o.cards.forEach(walk);
                if (Array.isArray(o.columns)) o.columns.forEach(walk);
                if (Array.isArray(o.boards)) o.boards.forEach(walk);
            };
            walk(this.kanban);
            return changed;
        },

        // ----- The card's criteria in its notes tab -----
        // A list under a "Criteria" Title: each criterion (the card's own ones
        // marked), the ideas under it below it - the same nodes as under the
        // card's Criteria node in the flowchart, both ways.
        kbCritPlainName(x) {
            return kbNorm(String((x && x.name) || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/(\s*\(Simplify\?\))+\s*$/, ''));
        },
        kbCritShown(arr) {
            return (Array.isArray(arr) ? arr : []).filter(x => x && !this.isPlaceholderNodeData(x) && !/^new node$/i.test(this.kbCritPlainName(x)) && (this.kbCritPlainName(x) || x._nodePhotoUrl));
        },
        kbCardCritNodeGroup(card) {
            const node = card && this.kbFindNode(card.id);
            if (!node) return null;
            const kids = [].concat(node._critSaved || [], node._kbColSaved || [], node.children || []);
            return kids.find(x => x && x._cardCritG) || null;
        },
        // Read back from the note: [{ name, kids: [...] }] for the list's lines.
        kbCritTreeOf(blocks) {
            const lineName = (li) => {
                const c = li.cloneNode(true);
                c.querySelectorAll('ul, ol').forEach(x => x.remove());
                return kbNorm(c.textContent.replace(/[⁠⁣​]/g, '').replace(/ /g, ' '));
            };
            const read = list => Array.from(list.children).filter(li => li.tagName === 'LI').map(li => ({
                name: lineName(li),
                kids: Array.from(li.children).filter(x => x.tagName === 'UL' || x.tagName === 'OL').reduce((a, l) => a.concat(read(l)), [])
            })).filter(t => t.name || t.kids.length);
            const out = [];
            // A Subtitle is a criterion, the lists after it what's under it.
            // (Older notes: one list, its top lines the criteria.)
            let cur = null;
            blocks.forEach((b) => {
                if (b.nodeType !== 1) return;
                if (b.tagName === 'H5') {
                    const name = kbNorm(b.textContent.replace(/[⁠⁣​]/g, '').replace(/\u00a0/g, ' '));
                    cur = name ? { name, kids: [] } : null;
                    if (cur) out.push(cur);
                    return;
                }
                const lists = b.tagName === 'UL' || b.tagName === 'OL' ? [b] : Array.from(b.querySelectorAll(':scope > ul, :scope > ol'));
                lists.forEach((l) => { if (cur) cur.kids.push(...read(l)); else out.push(...read(l)); });
            });
            return out;
        },
        kbCardCritHtml(card) {
            if (!Array.isArray(this.criteria) || !this.criteria.length) return null;
            const g = this.kbCardCritNodeGroup(card);
            const nodes = g ? (g.children || []).filter(x => x && (x._cardCrit || x._cardCritL) && this.kbCritPlainName(x)) : [];
            const rows = g ? nodes.map(n => ({ node: n, name: this.kbCritPlainName(n), local: !!n._cardCritL, kids: n.children }))
                : this.criteria.map(c => ({ node: null, name: kbNorm(c.name), local: false, kids: [] }));
            const list = arr => (this.kbCritShown(arr).length ? `<ul>${this.kbCritShown(arr).map(x => `<li>${escHtml(this.kbCritPlainName(x) || '(picture)')}${list(x.children)}</li>`).join('')}</ul>` : '');
            // Each criterion a Subtitle; what's under it (the card's checklist
            // items, each with its ideas for that criterion) a list, shown as
            // bubbles (decorateNotesEditor).
            const body = rows.length ? rows.map(r => `<h5>${escHtml(r.name)}${r.local ? CRIT_LOCAL : ''}</h5>${list(r.kids)}`).join('') : '<p>&nbsp;</p>';
            const html = `<h4>${CRIT_MARK}${CRIT_TITLE}</h4>${body}`;
            const doc = new DOMParser().parseFromString(`<body>${body}</body>`, 'text/html');
            return { html, nodes: rows.map(r => r.node), sig: JSON.stringify(this.kbCritTreeOf(Array.from(doc.body.childNodes))) };
        },
        // The list as edited in the note, onto the card's criteria nodes: lines
        // that still read the same are the same nodes; one renamed in place is
        // renamed (a shared criterion renamed everywhere, as in the flowchart);
        // a new line is a criterion of the card's own; one of its own taken out
        // goes. The ideas under each the same way.
        kbCardTabCritApply(card, tree) {
            const cardNode = this.kbFindNode(card.id);
            const g = cardNode && this.kbCardCritGroup(cardNode);
            if (!g) return false;
            const key = t => kbNorm(t).toLowerCase();
            const strip = t => kbNorm(String(t || '').replace(/\s*\(this card only\)\s*$/i, ''));
            const nodes = g.children.filter(x => x && (x._cardCrit || x._cardCritL));
            const written = (this._kbCardCritNodes || []).filter(Boolean);
            const used = new Set();
            const pair = new Map();
            let changed = false;
            tree = tree.map(t => ({ name: strip(t.name), kids: t.kids })).filter(t => t.name);
            tree.forEach((t) => {
                const n = nodes.find(x => !used.has(x) && key(this.kbCritPlainName(x)) === key(t.name));
                if (n) { pair.set(t, n); used.add(n); }
            });
            tree.forEach((t, i) => {
                if (pair.has(t)) return;
                const w = this._kbCardCritNodes && this._kbCardCritNodes[i];
                if (w && nodes.includes(w) && !used.has(w)) { pair.set(t, w); used.add(w); w.name = t.name; changed = true; }
            });
            tree.forEach((t) => {
                if (pair.has(t)) return;
                const n = { name: t.name, _cardCritL: uid('lc'), color: LOCAL_CRIT, children: [] };
                g.children.unshift(n);
                pair.set(t, n);
                changed = true;
            });
            // The card's own criteria that were in the note and aren't now.
            const gone = nodes.filter(x => x._cardCritL && !used.has(x) && written.includes(x));
            if (gone.length) { g.children = g.children.filter(x => !gone.includes(x)); changed = true; }
            const syncKids = (node, want) => {
                const all = Array.isArray(node.children) ? node.children : [];
                const shown = this.kbCritShown(all);
                const keep = all.filter(x => !shown.includes(x));
                const usedK = new Set();
                const pk = new Map();
                const nameOf = x => this.kbCritPlainName(x) || '(picture)';
                want.forEach((t) => { const x = shown.find(y => !usedK.has(y) && key(nameOf(y)) === key(t.name)); if (x) { pk.set(t, x); usedK.add(x); } });
                const rest = shown.filter(x => !usedK.has(x));
                want.forEach((t) => {
                    if (pk.has(t) || !rest.length) return;
                    const x = rest.shift();
                    usedK.add(x);
                    pk.set(t, x);
                    if (t.name && t.name !== '(picture)') { x.name = t.name; changed = true; }
                });
                const next = want.map((t) => {
                    let x = pk.get(t);
                    if (!x) { if (!t.name || t.name === '(picture)') return null; x = { name: t.name, children: [] }; changed = true; }
                    syncKids(x, t.kids);
                    return x;
                }).filter(Boolean);
                if (shown.some(x => !usedK.has(x))) changed = true;
                const ph = keep.filter(x => this.isPlaceholderNodeData(x));
                node.children = next.concat(keep.filter(x => !ph.includes(x)), ph);
            };
            tree.forEach(t => syncKids(pair.get(t), t.kids));
            return changed;
        },
        // Edited in the flowchart: the card's tab shows it (not while it's
        // being typed in).
        kbCardTabCritRefresh() {
            if (!this.kanban || !this.kanban.cardTabId) return;
            const card = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
            if (!card || !this.kbCardTab(false)) return;
            const ch = this.kbCardCritHtml(card);
            if ((ch ? ch.sig : '') === (this._kbCardCritSig || '')) return;
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            if (t && t.tabId === this.kanban.cardTabId && t.editor && t.editor.ui.focusTracker.isFocused) return;
            this.pullKbCardTabEdits();
            const again = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
            if (again) this.writeKbCardTab(again);
        },

        // The columns a card's notes tab shows: those of the board the card is on.
        kbCardTabCols(card) {
            const all = this.kanban.columns;
            const col = card && all.find(c => c.id === card.column);
            if (!col || (this.kanban.rows || []).length <= 1) return all;
            const mine = all.filter(c => c.row === col.row);
            return mine.length ? mine : all;
        },
        writeKbCardTab(card) {
            const tab = this.kbCardTab(true);
            if (!tab || !card) return null;
            // The card itself as the note's title (editing it renames the card), its
            // description and its links - above the columns, not part of any of them.
            const parts = [`<h5>${TITLE_MARK}${escHtml(kbNorm(card.title))}</h5>`];
            if ((card.desc || '').trim()) parts.push(...card.desc.trim().split(/\n+/).map(x => `<p>${escHtml(x)}</p>`));
            kbNoteLinkLines(card.links).forEach((t) => { parts.push(`<p>${escHtml(t)}</p>`); });
            // Meeting Notes: a Title of its own, before the columns'.
            parts.push(`<h4>${MEET_MARK}${MEET_TITLE}</h4>`, (card.meetingNotes && !/^\s*<p>(?:&nbsp;|\u00a0|\s|<br[^>]*>)*<\/p>/.test(card.meetingNotes) ? '<p>&nbsp;</p>' : '') + (card.meetingNotes || '<p>&nbsp;</p>'));
            // The card's criteria and the ideas under them (the flowchart's nodes).
            const crit = this.kbCardCritHtml(card);
            // Only the board (row) the card is on: the others' columns aren't shown.
            const shownCols = this.kbCardTabCols(card);
            const multi = new Set(shownCols.map(c => c.row)).size > 1;
            let lastRow = null;
            shownCols.forEach((col) => {
                // Several rows: divided by a line with the row's name.
                if (multi && col.row !== lastRow) {
                    const r = this.kanban.rows.find(x => x.id === col.row);
                    parts.push(`<h5>${ROW_MARK}${escHtml((r && r.name) || 'Row')}</h5>`);
                    lastRow = col.row;
                }
                // Only the column the card is in starts open (written folded, so a
                // later refresh of the note can't undo it).
                parts.push(`<h4${col.id === card.column ? '' : ' data-folded="true"'}>${escHtml(col.name)}</h4>`);
                parts.push((card.notes && card.notes[col.id]) || '<p>&nbsp;</p>');
                this.kbColItems(card, col.id).forEach((it) => {
                    if (!it.text.trim()) return;
                    parts.push(`<h6${it.done ? ' data-done="true"' : ''}>${escHtml(kbNorm(it.text))}</h6>`, it.note || '<p>&nbsp;</p>');
                });
            });
            // The card's criteria last, below the columns.
            if (crit) parts.push(crit.html);
            const content = parts.join('');
            this._kbCardTabFor = card.id;
            this._kbCardTabCols = shownCols.map(c => c.id);
            this._kbCardCritSig = crit ? crit.sig : '';
            this._kbCardCritNodes = crit ? crit.nodes : [];
            if (tab.content !== content) {
                tab.content = content;
                if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors();
                if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, content);
            }
            this._kbCardTabSeen = content;
            return tab;
        },

        // Text typed in a card's tab goes back into the card; a card checklist
        // line added, renamed or removed there is on the card and in the
        // flowchart too.
        pullKbCardTabEdits() {
            const tab = this.kbCardTab(false);
            const card = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
            if (!tab || !card) return;
            if (typeof this.flushNotesEditors === 'function') this.flushNotesEditors();
            if (tab.content === this._kbCardTabSeen) return;
            this._kbCardTabSeen = tab.content;
            const doc = new DOMParser().parseFromString(`<body>${tab.content}</body>`, 'text/html');
            const cols = (this._kbCardTabCols && this._kbCardTabCols.map(id => this.kanban.columns.find(c => c.id === id)).filter(Boolean)) || this.kbCardTabCols(card);
            let i = -1;
            let newTitle = '';
            let desc = null; // the lines under the title
            let inRows = false;
            let meet = null; // what's under Meeting Notes (null: its Title isn't there)
            let inMeet = false;
            let critBlocks = null; // what's under Criteria
            let inCrit = false;
            const parts = cols.map(() => ({ body: [], items: [] }));
            Array.from(doc.body.childNodes).forEach((n) => {
                if (n.nodeType === 1 && n.tagName === 'H4' && n.textContent.startsWith(CRIT_MARK)) { critBlocks = []; inCrit = true; inMeet = false; return; }
                if (n.nodeType === 1 && n.tagName === 'H4' && n.textContent.startsWith(MEET_MARK)) { meet = []; inMeet = true; inCrit = false; return; }
                if (inCrit && n.nodeType === 1 && n.tagName === 'H5' && !n.textContent.startsWith(ROW_MARK)) { critBlocks.push(n); return; }
                if (n.nodeType === 1 && (n.tagName === 'H4' || n.tagName === 'H5')) { inMeet = false; inCrit = false; }
                if (inCrit) { if (n.nodeType === 1) critBlocks.push(n); return; }
                if (inMeet) { if (n.nodeType === 1 || n.textContent.trim()) meet.push(n); return; }
                if (n.nodeType === 1 && n.tagName === 'H4') { i++; return; }
                if (n.nodeType === 1 && n.tagName === 'H5' && n.textContent.startsWith(ROW_MARK)) {
                    if (n.textContent.startsWith(TITLE_MARK)) { newTitle = kbNorm(n.textContent.replace(/\u2063/g, '')); desc = desc || []; } else inRows = true;
                    return;
                }
                if (i === -1 && desc && !inRows && n.nodeType === 1) {
                    n.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
                    n.textContent.replace(/[\u2063\u200b]/g, '').replace(/\u00a0/g, ' ').split('\n').map(x => x.trim()).forEach((line) => { if (line && !isLinkLine(line)) desc.push(line); });
                    return;
                }
                if ((n.textContent || '').trim().startsWith(ROW_DIVIDER.slice(0, 1))) return;
                if (i < 0 || i >= cols.length || !(n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim()))) return;
                const p = parts[i];
                if (n.nodeType === 1 && n.tagName === 'H6') p.items.push({ text: kbNorm(n.textContent).replace(/^✓\s*/, ''), blocks: [] });
                else if (p.items.length) p.items[p.items.length - 1].blocks.push(n);
                else p.body.push(n);
            });
            // The criteria edited here go to the flowchart's nodes.
            if (critBlocks) {
                const tree = this.kbCritTreeOf(critBlocks);
                const sig = JSON.stringify(tree);
                if (sig !== this._kbCardCritSig) {
                    this._kbCardCritSig = sig;
                    let did = false;
                    try { did = this.kbCardTabCritApply(card, tree); } catch (e) { console.error('Card criteria from notes:', e); }
                    if (did) {
                        // Redrawn once the rest of the note is read: a line added under a
                        // criterion becomes a checklist item then (kbCardCritPull), not
                        // before the note's own item list is read back over it.
                        if (!this._critView && this.rootData) setTimeout(() => { try { if (!this._critView) this.renderFlowchart(this.rootData); } catch (e) { /* drawn next time */ } }, 0);
                        const ch = this.kbCardCritHtml(card);
                        if (ch) this._kbCardCritNodes = ch.nodes;
                        this.autosave();
                    }
                }
            }
            // A column's Title is missing or doubled: not a layout to read back.
            if (i !== cols.length - 1) return;
            let changed = false;
            let listChanged = false;
            if (newTitle && newTitle !== kbNorm(card.title)) { card.title = newTitle; listChanged = true; }
            if (meet) {
                const text = blocksHaveText(meet) ? blocksHtml(meet) : '';
                if (text !== (card.meetingNotes || '')) { if (text) card.meetingNotes = text; else delete card.meetingNotes; changed = true; }
            }
            if (newTitle && desc) {
                const was = (card.desc || '').split(/\n+/).map(x => x.trim()).filter(Boolean).join('\n');
                if (desc.join('\n') !== was) { card.desc = desc.join('\n'); listChanged = true; }
            }
            cols.forEach((col, j) => {
                const text = blocksHaveText(parts[j].body) ? blocksHtml(parts[j].body) : '';
                if (text !== ((card.notes && card.notes[col.id]) || '')) {
                    if (!card.notes) card.notes = {};
                    if (text) card.notes[col.id] = text; else delete card.notes[col.id];
                    changed = true;
                }
                // Lines that still read the same are the same items; what's left
                // over is matched in order (renamed), then added or removed.
                const old = this.kbColItems(card, col.id).filter(x => x.text.trim());
                const lines = parts[j].items;
                const pair = new Map();
                const used = new Set();
                lines.forEach((ln) => {
                    const it = ln.text && old.find(x => !used.has(x) && kbNorm(x.text) === ln.text);
                    if (it) { pair.set(ln, it); used.add(it); }
                });
                const rest = old.filter(x => !used.has(x));
                lines.forEach((ln) => { if (!pair.has(ln) && rest.length) pair.set(ln, rest.shift()); });
                const next = [];
                lines.forEach((ln) => {
                    let it = pair.get(ln);
                    if (!it) {
                        if (!ln.text) return; // a line just started
                        it = { id: uid('ck'), text: ln.text, done: false };
                        listChanged = true;
                    } else if (ln.text && ln.text !== kbNorm(it.text)) {
                        it.text = ln.text;
                        listChanged = true;
                    }
                    const note = blocksHaveText(ln.blocks) ? blocksHtml(ln.blocks) : '';
                    // Bullets added, edited or removed there are nodes in the flowchart.
                    if (note !== (it.note || '') && kbBulletSig(note) !== kbBulletSig(it.note || '')) listChanged = true;
                    if (note !== (it.note || '')) { if (note) it.note = note; else delete it.note; changed = true; }
                    next.push(it);
                });
                if (next.length !== old.length || next.some((x, n) => x !== old[n])) {
                    listChanged = true;
                    if (col.id === card.column) card.checklist = next;
                    else {
                        if (!card.colChecklists) card.colChecklists = {};
                        if (next.length) card.colChecklists[col.id] = next; else delete card.colChecklists[col.id];
                        if (!Object.keys(card.colChecklists).length) delete card.colChecklists;
                    }
                }
            });
            if (card.notes && !Object.keys(card.notes).length) delete card.notes;
            if (listChanged) {
                // Called from kanbanChanged itself: that goes on to do the rest.
                if (!this._kbInChange) this.kanbanChanged(true);
            } else if (changed && !this._kbInChange) this.autosave();
        },

        notesPanelShowing() {
            const panel = document.getElementById('reflection-panel');
            return this._leftPanelMode === 'notes' && this._notesTabActive && !!panel && panel.offsetParent !== null && getComputedStyle(panel).display !== 'none';
        },

        openKbCardNotes(cardId, opts) {
            const card = this.kbCard(cardId);
            if (!card) return;
            this.pullKbCardTabEdits();
            this.syncKanbanNotes();
            const tab = this.writeKbCardTab(card);
            if (!tab) return;
            this.autosave();
            this._activeNotesScope = 'chart';
            this.setActiveNotesTabId('chart', tab.id);
            if (!this.notesPanelShowing()) this.openNotesPanel();
            if (typeof this.renderNotesPanel === 'function') this.renderNotesPanel();
            const at = this.kbCardTabCols(card).findIndex(c => c.id === card.column);
            setTimeout(() => {
                this.showEmbeddedEditor('chart', tab.id);
                this.renderNotesTabBar();
                const tryJump = (left) => {
                    const editor = this.notesEditor;
                    const ok = editor && editor._noteTabRef && editor._noteTabRef.tabId === tab.id;
                    if (!ok) { if (left > 0) setTimeout(() => tryJump(left - 1), 150); return; }
                    const heads = Array.from(editor.model.document.getRoot().getChildren()).filter(c => c.is('element', 'heading4') && !kbIsMeetHead(c));
                    const target = heads[at];
                    if (!target) return;
                    // Only the card's current column is open; the other titles fold.
                    this.kbFoldAllBut(editor, target);
                    if (typeof this.jumpToNotesTitle === 'function') this.jumpToNotesTitle(editor, target);
                    const next = target.nextSibling;
                    if (next && next.is('element') && !/^heading[456]$/.test(next.name)) {
                        try { editor.model.change(w => w.setSelection(w.createPositionAt(next, 0))); } catch (e) { /* not a text block */ }
                    }
                    if (opts && opts.focus && (opts.force || !window.matchMedia('(pointer: coarse)').matches)) {
                        try { editor.editing.view.focus(); } catch (e) { /* not on screen */ }
                    }
                };
                tryJump(15);
            }, 60);
        },

        // In the Kanban notes each card - its heading and everything under it,
        // up to the next card or column - is drawn as a box, its heading marked
        // as a card. On-screen classes only; nothing is saved.
        decorateNotesEditor(editor) {
            const ref = editor._noteTabRef || editor.config.get('noteTab');
            const isKb = !!(this.kanban && ref && ref.tabId === this.kanban.notesTabId);
            // The Gantt notes get the same boxes, one per subtask (gantt.js).
            const isGantt = !isKb && !!(this.gantt && ref && ref.tabId === this.gantt.notesTabId);
            const isMaster = isKb || isGantt;
            const isCard = !isMaster && !!(this.kanban && ref && ref.tabId === this.kanban.cardTabId);
            if (isCard) this.kbWireCardNotes(editor);
            if (!isMaster && !isCard && !editor._kbDecorated) return;
            const view = editor.editing.view;
            const root = view.document.getRoot();
            if (!root) return;
            const kids = Array.from(root.getChildren()).filter(c => c.is('element'));
            const CLS = ['kb-nc-head', 'kb-nc-body', 'kb-nc-end', 'kb-nc-item', 'kb-nc-card-item', 'kb-nc-title', 'kb-nc-row', 'kb-cl-box', 'kb-cl-first', 'kb-cl-last', 'kb-nc-link', 'kb-nc-linkhead', 'kb-nc-labhead', 'kb-nc-linktop', 'kb-cl-head', 'kb-cmp-head', 'kb-crit-sub', 'kb-crit-bubbles', 'kb-crit-head'];
            // Clicking an item's tick box ticks it on the card (once per editor).
            if (isMaster && !editor._kbTickWired) {
                editor._kbTickWired = true;
                const dom = editor.editing.view.getDomRoot();
                if (dom) dom.addEventListener('mousedown', (e) => {
                    const h = e.target && e.target.closest && e.target.closest('h6.kb-nc-item');
                    if (!h || e.clientX > h.getBoundingClientRect().left + 34) return;
                    // Which item: by its card heading above and its place under it.
                    let head = h.previousElementSibling;
                    let idx = 0;
                    while (head && head.tagName !== 'H5') { if (head.tagName === 'H6') idx++; head = head.previousElementSibling; }
                    if (!head) return;
                    const refNow = editor._noteTabRef || editor.config.get('noteTab');
                    if (this.gantt && refNow && refNow.tabId === this.gantt.notesTabId) {
                        // Gantt: the subtask by its heading (nth of that name), then the item.
                        const name = kbNorm(head.textContent);
                        const heads = Array.from(dom.querySelectorAll('h5')).filter(x => kbNorm(x.textContent) === name);
                        const nth = heads.indexOf(head);
                        const subs = this.ganttOrdered(true).filter(t => t.parent && kbNorm(this.ganttNoteLabel(t)) === name);
                        const task = subs[Math.max(0, nth)];
                        const gi = task ? task.checklist.filter(x => x.text.trim()) : [];
                        if (!gi[idx]) return;
                        e.preventDefault();
                        e.stopPropagation();
                        gi[idx].done = !gi[idx].done;
                        this.ganttChanged(true);
                        return;
                    }
                    const card = this.kbCards().find(c => this.kbNoteLabel(c) === kbNorm(head.textContent));
                    const items = card ? card.checklist.filter(x => x.text.trim()) : [];
                    if (!items[idx]) return;
                    e.preventDefault();
                    e.stopPropagation();
                    this.kbToggleItem(items[idx].id);
                }, true);
            }
            const plan = new Map();
            const tags = new Map();
            // Card headings in board order, by their text, to find each one's label.
            const byLabel = new Map();
            if (isKb) this.kanban.columns.forEach(col => this.kbNoteCards(col.id).forEach((c) => {
                const key = this.kbNoteLabel(c);
                if (!byLabel.has(key)) byLabel.set(key, []);
                byLabel.get(key).push(c);
            }));
            // Gantt: subtasks by their heading text, in chart order.
            const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const fmt = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? `${+m[3]} ${MON[+m[2] - 1]}` : ''; };
            if (isGantt && typeof this.ganttOrdered === 'function') this.ganttOrdered(true).filter(t => t.parent).forEach((t) => {
                const key = kbNorm(this.ganttNoteLabel(t));
                if (!byLabel.has(key)) byLabel.set(key, []);
                byLabel.get(key).push(t);
            });
            const textOf = (vel) => { let t = ''; for (const ch of vel.getChildren()) { if (ch.is('$text')) t += ch.data; else if (ch.is('element')) for (const g of ch.getChildren()) if (g.is('$text')) t += g.data; } return kbNorm(t); };
            if (isMaster) {
                let open = null;
                const close = () => { if (open && open.length) plan.get(open[open.length - 1]).push('kb-nc-end'); open = null; };
                kids.forEach((el) => {
                    if (el.name === 'h5') {
                        close(); plan.set(el, ['kb-nc-head']); open = [el];
                        // Its tag: the card's first label (in its colour), else "CARD".
                        const q = byLabel.get(textOf(el));
                        const item = q && q.shift();
                        if (isGantt) {
                            // A subtask's tag: its dates, in its bar's colour.
                            const color = item && typeof this.ganttColor === 'function' ? this.ganttColor(item) : '#3cb4dc';
                            const when = item ? (item.kind === 'milestone' ? `◆ ${fmt(item.start)}` : `${fmt(item.start)} - ${fmt(item.end)}`) : 'SUBTASK';
                            tags.set(el, { text: when, color, dark: darkText(color) });
                            return;
                        }
                        const card = item;
                        const l = card && card.labels.length ? this.kbLabel(card.labels[0]) : null;
                        tags.set(el, l ? { text: l.name.toUpperCase(), color: labelColor(l.color), dark: darkText(labelColor(l.color)) } : { text: 'CARD', color: labelColor('#4c9aff'), dark: true });
                        return;
                    }
                    if (el.name === 'h4') { close(); return; }
                    if (open) { plan.set(el, ['kb-nc-body'].concat(el.name === 'h6' ? ['kb-nc-item'] : [])); open.push(el); }
                });
                close();
            }
            if (isCard) {
                // The card's title, the rows' names, and a panel for each
                // checklist item with what's written under it.
                let list = [];
                let inItem = false; // under a checklist item's heading
                let top = true; // above the columns: the card's own links
                let inCritSec = false; // under the Criteria Title: Subtitles and bubbles
                const endList = () => { if (list.length) { plan.get(list[0]).push('kb-cl-first'); plan.get(list[list.length - 1]).push('kb-cl-last'); } list = []; inItem = false; };
                kids.forEach((el) => {
                    const mark = el.name === 'h5' ? textOf(el) : '';
                    if (mark.startsWith(ROW_MARK)) { endList(); plan.set(el, [mark.startsWith(TITLE_MARK) ? 'kb-nc-title' : 'kb-nc-row']); return; }
                    if (el.name === 'h4') { top = false; endList(); inCritSec = kbViewText(el).startsWith(CRIT_MARK); if (inCritSec) plan.set(el, ['kb-crit-head']); return; }
                    if (inCritSec) {
                        if (el.name === 'h5') plan.set(el, ['kb-crit-sub']);
                        // (No panel for a list with nothing written in it.)
                        else if ((el.name === 'ul' || el.name === 'ol') && kbViewHasText(el)) plan.set(el, ['kb-crit-bubbles']);
                        return;
                    }
                    // A criteria comparison (criteria.js): its line is the panel's title
                    // (no tick box), its bullets the panel.
                    if (el.name === 'p' && textOf(el).startsWith('🎯⁠')) { endList(); plan.set(el, ['kb-cmp-head']); inItem = true; return; }
                    if (top && el.name === 'p' && isLinkLine(textOf(el))) { plan.set(el, textOf(el) === LINKS_TOP ? ['kb-nc-linktop'] : isLinkHead(textOf(el)) ? ['kb-nc-linkhead'].concat(textOf(el).startsWith('🏷') ? ['kb-nc-labhead'] : []) : ['kb-nc-link']); return; }
                    // Each item's heading (with its tick box) stands just above its own panel,
                    // which holds what is written under it.
                    if (el.name === 'h6') { endList(); plan.set(el, ['kb-nc-item', 'kb-nc-card-item', 'kb-cl-head']); inItem = true; return; }
                    if (!inItem) return;
                    plan.set(el, ['kb-cl-box']);
                    list.push(el);
                });
                endList();
            }
            view.change((writer) => {
                kids.forEach((el) => {
                    const want = plan.get(el) || [];
                    CLS.forEach((c) => {
                        const has = el.hasClass(c);
                        if (want.includes(c) && !has) writer.addClass(c, el);
                        else if (!want.includes(c) && has) writer.removeClass(c, el);
                    });
                    const tag = tags.get(el);
                    if (tag) {
                        if (el.getAttribute('data-kb-tag') !== tag.text) writer.setAttribute('data-kb-tag', tag.text, el);
                        writer.setStyle({ '--kb-tag-bg': tag.color, '--kb-tag-fg': tag.dark ? '#172b4d' : '#ffffff' }, el);
                    } else if (el.hasAttribute('data-kb-tag')) {
                        writer.removeAttribute('data-kb-tag', el);
                        writer.removeStyle(['--kb-tag-bg', '--kb-tag-fg'], el);
                    }
                });
            });
            editor._kbDecorated = isMaster || isCard;
            // Idea buttons (card notes only) go on last, once the classes above
            // have actually reached the DOM - they're found by querying for them.
            this.kbSyncIdeaButtons(editor);
        },

        // A checklist item under a card has nothing holding a flowchart node to
        // it - unlike the master Kanban/Gantt checklists, nothing here is wired
        // for per-item buttons inside the editor. So the 💡 beside each item is
        // drawn as real buttons in a layer OUTSIDE the editor's own content (a
        // pseudo-element couldn't give it a real click target, and the item's
        // ::before/::after are already the tick box), positioned over the
        // editor's own scrolling box so they scroll with it for free; this
        // re-reads and rebuilds the layer every time the card notes are
        // decorated (each relevant change), which is cheap since a card rarely
        // has more than a handful of checklist items.
        kbSyncIdeaButtons(editor) {
            const ref = editor._noteTabRef || editor.config.get('noteTab');
            const isCard = !!(this.kanban && ref && ref.tabId === this.kanban.cardTabId);
            const dom = editor.editing.view.getDomRoot();
            let layer = editor._kbIdeaLayer;
            // No button at all once there are no criteria to add an idea under -
            // it would have nothing to do.
            if (!dom || !isCard || !this.criteria || !this.criteria.length) {
                if (layer) layer.remove();
                editor._kbIdeaLayer = null;
                // A card-notes editor is destroyed outright when its tab is left
                // (this one included, most of the time) - its own cleanup above
                // never gets the chance to run, so its layer is still sitting in
                // the (shared, long-lived) scrolling box, now showing over
                // whatever note replaced it. Sweep for any such leftovers here,
                // every time any editor (not just a card's) is decorated.
                if (dom) {
                    const stray = this.kbIdeaScrollParent(dom);
                    if (stray) Array.from(stray.querySelectorAll(':scope > .kb-idea-layer')).forEach(n => n.remove());
                }
                return;
            }
            const sp = this.kbIdeaScrollParent(dom);
            if (!sp) return;
            if (getComputedStyle(sp).position === 'static') sp.style.position = 'relative';
            if (!layer || !layer.isConnected || layer.parentElement !== sp) {
                if (layer) layer.remove();
                // A previous editor instance for this same box may have left its
                // own layer behind (switching card note tabs destroys the editor,
                // not this element) - only one belongs here at a time.
                Array.from(sp.querySelectorAll(':scope > .kb-idea-layer')).forEach(n => n.remove());
                layer = document.createElement('div');
                layer.className = 'kb-idea-layer';
                sp.appendChild(layer);
                editor._kbIdeaLayer = layer;
            }
            // Rotating a phone (or resizing the window) reflows the lines
            // without the card notes themselves changing, so nothing above
            // would otherwise re-run to catch it.
            if (!editor._kbIdeaResizeWired) {
                editor._kbIdeaResizeWired = true;
                let t = null;
                window.addEventListener('resize', () => {
                    clearTimeout(t);
                    t = setTimeout(() => { if (editor._kbIdeaLayer) this.kbPositionIdeaLayer(this.kbIdeaScrollParent(dom), editor._kbIdeaLayer); }, 120);
                });
            }
            layer.innerHTML = '';
            Array.from(dom.querySelectorAll('h6.kb-nc-card-item')).forEach((h) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'kb-idea-btn';
                btn.title = 'Add as an idea under every criterion of this card';
                btn.textContent = '💡';
                // Keeps the editor's own selection/focus from jumping when the
                // button is pressed (it lives outside the editable content, but
                // a mousedown so close to it can still move the caret).
                btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.kbFindCardTabCard();
                    const cardId = this._kbCardTabFor;
                    // Read straight from the line on screen, not the card's saved
                    // checklist - so it's always exactly what the button sits
                    // beside, even a word typed a moment ago and not yet pulled in.
                    const added = cardId && this.kbAddCardCriteriaIdea(cardId, h.textContent);
                    if (added) {
                        btn.classList.add('kb-idea-added');
                        setTimeout(() => { try { btn.classList.remove('kb-idea-added'); } catch (e2) { /* button gone */ } }, 700);
                    }
                });
                btn._kbItemEl = h;
                // Hidden until the item (or the button itself) is hovered, like
                // other per-item controls in this app - a short delay on leaving
                // so crossing the gap between the item's text and the button
                // sitting beside it doesn't hide it first. Devices with no
                // hover (kb-idea-btn's own CSS) show it always, since there's
                // nothing there to reveal it with.
                const show = () => { clearTimeout(btn._kbHoverT); btn.classList.add('kb-idea-hover'); };
                const hide = () => { clearTimeout(btn._kbHoverT); btn._kbHoverT = setTimeout(() => btn.classList.remove('kb-idea-hover'), 200); };
                h.addEventListener('mouseenter', show);
                h.addEventListener('mouseleave', hide);
                btn.addEventListener('mouseenter', show);
                btn.addEventListener('mouseleave', hide);
                layer.appendChild(btn);
            });
            this.kbPositionIdeaLayer(sp, layer);
        },

        // The nearest scrolling ancestor: the layer is positioned against it so
        // it scrolls along with the items it sits beside, with no scroll
        // listener needed.
        kbIdeaScrollParent(el) {
            let p = el.parentElement;
            while (p && p !== document.body) {
                if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
                p = p.parentElement;
            }
            return el.parentElement;
        },

        kbPositionIdeaLayer(sp, layer) {
            const spRect = sp.getBoundingClientRect();
            Array.from(layer.children).forEach((btn) => {
                const h = btn._kbItemEl;
                if (!h || !h.isConnected) { btn.remove(); return; }
                const r = h.getBoundingClientRect();
                const size = btn.offsetWidth || 32;
                btn.style.left = (r.left - spRect.left + sp.scrollLeft) + 'px';
                btn.style.top = (r.top - spRect.top + sp.scrollTop + r.height / 2 - size / 2) + 'px';
            });
        },

        // The 💡 idea button's target: this card's own criterion children (one
        // per criterion, made the first time this card gets an idea put under
        // it), not the flowchart-wide Global Criteria group (criteria.js) -
        // another card's own idea under "Cost" stays on that other card, not
        // mixed in here.
        kbAddCardCriteriaIdea(cardId, text) {
            const name = kbNorm(text);
            if (!name || !this.criteria || !this.criteria.length) return false;
            const card = this.kbFindNode(cardId);
            if (!card) return false;
            // A checklist item on the card now: it's copied under each of the
            // card's criteria (kbCritMirrors), one of its Pugh columns.
            const kc = this.kbCard(cardId);
            if (kc) {
                const key = kbIdeaKey(name);
                if (kbCardItems(kc).some(i => kbIdeaKey(i.text) === key)) { this.showNotification(`"${name}" is already on "${kc.title}"`); return false; }
                if (typeof this.pushUndo === 'function') this.pushUndo();
                kc.checklist.push({ id: uid('ck'), text: name, done: false });
                this.kanbanChanged();
                this.showNotification(`Added "${name}" to "${kc.title}" - under each of its criteria`);
                return true;
            }
            if (typeof this.pushUndo === 'function') this.pushUndo();
            const g = this.kbCardCritGroup(card);
            if (!g) return false;
            let added = false;
            const key = kbIdeaKey(name);
            g.children.forEach((cn) => {
                if (!cn || !(cn._cardCrit || cn._cardCritL)) return;
                if (!Array.isArray(cn.children)) cn.children = [];
                if (cn.children.some(x => x && kbIdeaKey(x.name) === key)) return;
                // With the other ideas - before the empty + node(s) at the end.
                let at = cn.children.length;
                while (at > 0 && cn.children[at - 1] && this.isPlaceholderNodeData(cn.children[at - 1])) at--;
                cn.children.splice(at, 0, { name });
                added = true;
            });
            if (added) { this.renderFlowchart(this.rootData); this.autosave(); }
            return added;
        },

        // The ideas under one of a card's criteria: one node per idea (a second
        // one with the same name is merged into the first, children and all),
        // and a single empty + node, hard right (none while there are no ideas).
        kbTidyIdeas(cn) {
            if (!cn || !Array.isArray(cn.children)) return;
            const out = [];
            const byKey = new Map();
            // A checklist item's copy (kbCritMirrors) isn't an idea: never merged.
            const mirrors = [];
            cn.children.forEach((x) => {
                if (!x || this.isPlaceholderNodeData(x)) return;
                if (x._ccItem) { mirrors.push(x); return; }
                const k = kbIdeaKey(x.name);
                const first = k ? byKey.get(k) : null;
                if (!first) { if (k) byKey.set(k, x); out.push(x); return; }
                if (!first._nodePhotoUrl && x._nodePhotoUrl) { first._nodePhotoUrl = x._nodePhotoUrl; if (x._nodePhotoIsDrawing) first._nodePhotoIsDrawing = true; }
                const kids = (x.children || []).filter(y => y && !this.isPlaceholderNodeData(y));
                if (kids.length) {
                    first.children = (first.children || []).filter(y => y && !this.isPlaceholderNodeData(y)).concat(kids);
                    this.kbTidyIdeas(first);
                }
            });
            // What it held, so a delete or rename made here can be told apart
            // and done under the card's other criteria too (kbCardCritPull).
            cn._ccIdeas = new Map(out.map(x => [x, kbIdeaKey(x.name)]));
            const ph = cn.children.find(x => x && this.isPlaceholderNodeData(x)) || (typeof this.createPlaceholderNode === 'function' ? this.createPlaceholderNode() : null);
            const all = mirrors.concat(out);
            // (No empty + node under a criterion with nothing under it yet.)
            if (ph && all.length) all.push(ph);
            cn.children = all;
        },

        // Under each of a card's criteria: a copy of every checklist item of the
        // card (the card's Pugh columns), in the checklist's order - like the
        // global criteria, where each criterion holds a copy of every option.
        // What's under a copy is that item's ideas for that one criterion (its
        // own, not shared with the item's other copies). A copy is the same
        // node from one redraw to the next (found by its item's id); an item
        // taken off the checklist takes its copies with it. Anything else under
        // the criterion (an idea not yet made an item - kbCardCritPull does
        // that) stays after the copies.
        // A checklist item called "Criteria" (made from the card's criteria by
        // an older version): not an option - the card's criteria are its
        // Criteria node. Off every card, with its node in the flowchart.
        kbDropCritItems() {
            if (!this.kanban) return false;
            const isCrit = it => it && kbIdeaKey(String(it.text || '').replace(/[^\p{L}\p{N} ]/gu, '')) === 'criteria';
            let did = false;
            [].concat(this.kanban.cards || [], this.kanban.archived || []).forEach((card) => {
                if (!card || !Array.isArray(card.checklist)) return;
                const gone = card.checklist.filter(isCrit);
                if (gone.length) {
                    card.checklist = card.checklist.filter(it => !isCrit(it));
                    const ids = new Set(gone.map(it => `ck:${it.id}`));
                    const node = this.kbFindNode(card.id);
                    if (node) ['children', '_critSaved', '_kbColSaved'].forEach((k) => { if (Array.isArray(node[k])) node[k] = node[k].filter(x => !(x && ids.has(x._kanban))); });
                    did = true;
                }
                if (card.colChecklists && typeof card.colChecklists === 'object') Object.keys(card.colChecklists).forEach((k) => {
                    const l = card.colChecklists[k];
                    if (Array.isArray(l) && l.some(isCrit)) { card.colChecklists[k] = l.filter(it => !isCrit(it)); did = true; }
                });
            });
            return did;
        },
        // A copy renamed: the item (and its own node under the card, which
        // would otherwise be read back over it - pullKanbanFlowEdits).
        kbRenameItemFromCopy(cardNode, it, name) {
            it.text = name;
            const kids = [].concat(cardNode._critSaved || [], cardNode._kbColSaved || [], cardNode.children || []);
            const inode = kids.find(x => x && x._kanban === `ck:${it.id}`);
            if (inode) inode.name = (/^✓\s*/.test(String(inode.name || '')) ? '✓ ' : '') + name;
            this._kbCritItemsChanged = true;
        },
        kbCritMirrors(cn, cardNode) {
            if (!cn || !cardNode || typeof cardNode._kanban !== 'string') return;
            const card = this.kbCard(cardNode._kanban);
            if (!card) return;
            if (!Array.isArray(cn.children)) cn.children = [];
            const items = kbCardItems(card);
            const ids = new Set(items.map(it => it.id));
            const byItem = new Map();
            const rest = [];
            cn.children.forEach((x) => {
                if (!x) return;
                if (!x._ccItem) { rest.push(x); return; }
                if (!ids.has(x._ccItem)) return;
                const first = byItem.get(x._ccItem);
                if (!first) { byItem.set(x._ccItem, x); return; }
                // Two copies of one item: one, with what was under both.
                first.children = (first.children || []).filter(y => y && !this.isPlaceholderNodeData(y)).concat((x.children || []).filter(y => y && !this.isPlaceholderNodeData(y)));
            });
            const realKids = [].concat(cardNode._critSaved || [], cardNode._kbColSaved || [], cardNode.children || []);
            const mirrors = items.map((it) => {
                let m = byItem.get(it.id);
                if (!m) m = { name: it.text.trim(), _ccItem: it.id, children: [] };
                // Renamed here (in the flowchart or the card's notes): the item
                // is renamed, so all its copies are.
                const now = kbNorm(String(m.name || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/(\s*\(Simplify\?\))+\s*$/, ''));
                if (m._ccName !== undefined && now && now !== kbNorm(m._ccName) && now !== kbNorm(it.text)) this.kbRenameItemFromCopy(cardNode, it, now);
                m.name = it.text.trim();
                // What it showed, so a rename made on the copy goes to the item.
                m._ccName = m.name;
                const inode = realKids.find(x => x && x._kanban === `ck:${it.id}`);
                m.color = (inode && inode.color) || '#00a67e';
                if (!Array.isArray(m.children)) m.children = [];
                delete m._isPlaceholder;
                this.kbTidyIdeas(m);
                delete m._ccIdeas;
                return m;
            });
            const ph = rest.filter(x => this.isPlaceholderNodeData(x));
            cn.children = mirrors.concat(rest.filter(x => !ph.includes(x)), ph);
        },

        // A card node's yellow "Criteria" node, with one yellow child per
        // criterion (in the criteria's order) - made if missing. Criterion nodes
        // left straight under the card (made before there was a Criteria node)
        // move into it. A criterion that's gone keeps its node only while
        // something is written under it.
        kbCardCritGroup(card) {
            const crits = Array.isArray(this.criteria) ? this.criteria : [];
            if (!card || !crits.length) return null;
            const field = card._critOn ? '_critSaved' : card._kbColView ? '_kbColSaved' : 'children';
            if (!Array.isArray(card[field])) card[field] = [];
            const kids = card[field];
            const YELLOW = '#ffcc00';
            let g = kids.find(x => x && x._cardCritG);
            if (!g) {
                // (Folded: the criteria open only when asked for.)
                g = { name: 'Criteria', color: YELLOW, _cardCritG: true, _collapsed: true, children: [] };
                const last = kids[kids.length - 1];
                const at = last && this.isPlaceholderNodeData(last) ? kids.length - 1 : kids.length;
                kids.splice(at, 0, g);
            }
            // Always the card's rightmost node (only its trailing empty + after it).
            {
                const at = kids.indexOf(g);
                let end = kids.length;
                while (end > 0 && kids[end - 1] && kids[end - 1] !== g && this.isPlaceholderNodeData(kids[end - 1])) end--;
                if (at >= 0 && at !== end - 1) { kids.splice(at, 1); kids.splice(end - 1, 0, g); }
            }
            g.color = YELLOW;
            if (!Array.isArray(g.children)) g.children = [];
            const loose = kids.filter(x => x && x._cardCrit);
            loose.forEach(x => kids.splice(kids.indexOf(x), 1));
            const have = g.children.filter(x => x && x._cardCrit).concat(loose);
            const out = [];
            crits.forEach((c) => {
                const mine = have.filter(x => x._cardCrit === c.id);
                let cn = mine[0];
                if (!cn) cn = { name: c.name, _cardCrit: c.id, children: [] };
                if (!Array.isArray(cn.children)) cn.children = [];
                mine.slice(1).forEach(x => (x.children || []).forEach(y => cn.children.push(y)));
                this.kbTidyIdeas(cn);
                this.kbCritMirrors(cn, card);
                cn.name = c.name;
                cn.color = this.critColorOf(c);
                // What it showed last, so an edit made on it can be told apart
                // from one made elsewhere (kbCardCritPull).
                cn._ccName = cn.name;
                cn._ccColor = cn.color;
                out.push(cn);
            });
            const ids = new Set(crits.map(c => c.id));
            // A criterion taken off the list stays only while there are ideas
            // under it (an item's copy with nothing under it isn't one).
            const real = y => y && !this.isPlaceholderNodeData(y) && (!y._ccItem || (y.children || []).some(z => z && !this.isPlaceholderNodeData(z)));
            have.forEach((x) => {
                if (ids.has(x._cardCrit) || !(x.children || []).some(real)) return;
                this.kbCritMirrors(x, card);
                out.push(x);
            });
            // Anything else under the Criteria node - this card's own (local)
            // criteria, blue - goes hard left, the shared ones hard right (then
            // the empty + nodes, as everywhere).
            const rest = g.children.filter(x => x && !x._cardCrit);
            rest.forEach((x) => {
                if (!x._cardCritL) return;
                // (An id of its own, for its Pugh scores - ideaboard.js.)
                if (typeof x._cardCritL !== 'string') x._cardCritL = uid('lc');
                x.color = LOCAL_CRIT;
                this.kbTidyIdeas(x);
                this.kbCritMirrors(x, card);
            });
            const blank = rest.filter(x => this.isPlaceholderNodeData(x));
            g.children = rest.filter(x => !blank.includes(x)).concat(out, blank);
            return g;
        },

        // 💡 on a selected node (script.js refreshRadialButtons): the node's
        // name goes as an idea under every criterion - its card's own Criteria
        // node when it's in a Kanban card's branch (like the 💡 beside a
        // checklist item in the card's notes), otherwise the global criteria.
        nodeIdeaButton(d) {
            if (!d || !d.parent || !d.data || this.isPlaceholderNodeData(d.data)) return null;
            if (!Array.isArray(this.criteria) || !this.criteria.length) return null;
            const name = kbNorm(String(d.data.name || '').replace(/(\s*\(Simplify\?\))+\s*$/, ''));
            if (!name) return null;
            let cardId = null;
            for (let a = d; a; a = a.parent) {
                const x = a.data;
                if (!x) continue;
                if (x._cardCritG || x._cardCrit || x._cardCritL || x._critId || x._critG || x._gantt || x._colViewId) return null;
                if (!cardId && x._kanban && x._kanban !== 'root' && !/^(col|ck|row|bl):/.test(x._kanban)) cardId = x._kanban;
            }
            return {
                label: '💡',
                title: cardId ? 'Add as an idea under every criterion of this card' : 'Add as an idea under every criterion',
                fontSize: 18,
                activate: () => {
                    if (cardId) { this.kbAddCardCriteriaIdea(cardId, name); return; }
                    if (!Array.isArray(this.criteriaOptions)) this.criteriaOptions = [];
                    const key = kbIdeaKey(name);
                    if (this.criteriaOptions.some(o => o && kbIdeaKey(o.name) === key)) return;
                    if (typeof this.pushUndo === 'function') this.pushUndo();
                    this.criteriaOptions.push({ id: uid('op'), name, color: '#00a67e', _crit: {} });
                    this.renderFlowchart(this.rootData);
                    this.autosave();
                }
            };
        },

        // Every card's Criteria node in the tree (any card, any column view).
        // ----- The "🃏 Kanban criteria" note tab -----
        // Every card's Criteria group: the card a heading, its criteria (card-only
        // ones marked) under it, and the ideas under each. Written from the
        // flowchart - edit them there.
        kbCritNotesSoon() {
            clearTimeout(this._kbCritNoteTimer);
            this._kbCritNoteTimer = setTimeout(() => {
                try { this.kbCritNotesTab(); } catch (e) { console.error('Kanban criteria note:', e); }
                try { this.kbCardTabCritRefresh(); } catch (e) { console.error('Card notes criteria:', e); }
            }, 700);
        },
        kbCritNotesTab() {
            if (this._critView || this._bakPreview || !Array.isArray(this.notesTabs)) return;
            const NAME = '🃏 Kanban criteria';
            const groups = this.kbCardCritGroups();
            let tab = this.notesTabs.find(t => t && /Written from the Kanban cards' criteria/.test(t.content || ''));
            if (!tab && !groups.length) return;
            if (!tab) {
                if (typeof this.getDefaultNotesTab !== 'function') return;
                tab = this.getDefaultNotesTab(NAME);
                this.notesTabs.push(tab);
                if (Array.isArray(this.notesPinned)) this.notesPinned.push(`chart:${tab.id}`);
                try { this.renderNotesTabBar(); } catch (e) { /* drawn with the notes */ }
            }
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            if (t && t.tabId === tab.id && t.editor && t.editor.ui.focusTracker.isFocused) return;
            const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            const nm = x => String((x && x.name) || '').replace(/<[^>]*>/g, '').replace(/(\s*\(Simplify\?\))+\s*$/, '').trim();
            const live = arr => (Array.isArray(arr) ? arr : []).filter(x => x && !/^new node$/i.test(nm(x)) && ((!this.isPlaceholderNodeData(x) && nm(x)) || x._nodePhotoUrl));
            const list = arr => (live(arr).length ? `<ul>${live(arr).map(x => `<li>${esc(nm(x) || '(picture)')}${list(x.children)}</li>`).join('')}</ul>` : '');
            const critsOf = g => (g.children || []).filter(x => x && (x._cardCrit || x._cardCritL) && nm(x));
            // A checklist item's copy counts (and shows) only with ideas under it.
            const live2 = arr => live(arr).filter(x => !x._ccItem || live(x.children).length);
            const list2 = arr => (live2(arr).length ? `<ul>${live2(arr).map(x => `<li>${esc(nm(x) || '(picture)')}${list(x.children)}</li>`).join('')}</ul>` : '');
            const filled = c => live2(c.children).length > 0;
            // One part per card: a card drawn twice (a column view, criteria
            // shown) is the one with the most under its criteria.
            const byCard = new Map();
            groups.forEach((e) => {
                const id = e.card._kanban || e.card;
                const score = critsOf(e.g).filter(c => filled(c) || c._cardCritL).length;
                const had = byCard.get(id);
                if (!had || score > had.score) byCard.set(id, Object.assign({ score }, e));
            });
            const parts = [...byCard.values()];
            const titleOf = (card) => { const kc = card._kanban && this.kbCard(card._kanban); return { kc, title: String((kc && kc.title) || nm(card)).replace(/[🃏♠]/gu, '').trim() || 'Card' }; };
            const names = parts.map(p => titleOf(p.card).title);
            const empty = [];
            let html = parts.map(({ card, g }, i) => {
                const crits = critsOf(g);
                const { kc, title } = titleOf(card);
                // Two cards of the same name: which column each is in.
                const col = names.filter(n => n === title).length > 1 && kc && this.kbColumn ? (this.kbColumn(kc.column) || {}).name : '';
                const label = `${title}${col ? ` (${col})` : ''}`;
                // Only what's been filled in: the card's own criteria and the
                // ones with ideas under them; the empty ones in one line.
                const shown = crits.filter(c => c._cardCritL || filled(c));
                if (!shown.length) { if (crits.length) empty.push(label); return ''; }
                const rest = crits.filter(c => !shown.includes(c));
                return `<h3>🃏 ${esc(label)}</h3>${shown.map(c => `<h5>${esc(nm(c))}${c._cardCritL ? ' (this card only)' : ''}</h5>${list2(c.children)}`).join('')}${rest.length ? `<p><i>Nothing under yet: ${rest.map(c => esc(nm(c))).join(' · ')}</i></p>` : ''}`;
            }).join('');
            if (empty.length) html += `<h3>No ideas under their criteria yet</h3><ul>${empty.map(n => `<li>🃏 ${esc(n)}</li>`).join('')}</ul>`;
            if (!html) html = '<p>(No card has criteria yet.)</p>';
            html += '<p><i>Written from the Kanban cards\' criteria - edit them in the flowchart.</i></p>';
            if (typeof this.keepNoteFolds === 'function') html = this.keepNoteFolds(tab.content, html);
            if (tab.content === html) return;
            tab.content = html;
            try { if (typeof this.refreshEmbeddedEditors === 'function') this.refreshEmbeddedEditors(); } catch (e) { /* drawn next time */ }
            try { if (typeof this.syncNotesPanesShowingTab === 'function') this.syncNotesPanesShowingTab('chart', tab.id, html); } catch (e) { /* drawn next time */ }
        },
        kbCardCritGroups() {
            const out = [];
            const kids = n => [].concat(n._critSaved || [], n._kbColSaved || [], n.children || []);
            const walk = (n) => {
                if (!n || typeof n !== 'object') return;
                kids(n).forEach((c) => {
                    if (!c || typeof c !== 'object') return;
                    if (c._cardCritG) out.push({ card: n, g: c });
                    else walk(c);
                });
            };
            walk(this.rootData);
            return out;
        },

        // Edits made on any card's criteria go to the criteria themselves, so
        // they show everywhere: a criterion renamed (or recoloured) under one
        // card is renamed in the list, the global criteria and every other card.
        // A node added beside them (under a card's Criteria node) is a local
        // criterion: this card's own, not shared.
        kbCardCritPull() {
            if (!Array.isArray(this.criteria)) return false;
            const plain = n => kbNorm(String(n || '').replace(/(\s*\(Simplify\?\))+\s*$/, ''));
            const spread = new Set();
            this.kbCardCritGroups().forEach(({ card: cardNode, g }) => {
                // The card's checklist items are copied under each criterion
                // (kbCritMirrors): a copy renamed renames its item; anything
                // else named under a criterion becomes an item of the card (so
                // it's copied under every criterion), what was under it that
                // item's ideas for this criterion.
                const kc = cardNode && typeof cardNode._kanban === 'string' && typeof this.kbCard === 'function' ? this.kbCard(cardNode._kanban) : null;
                if (kc) {
                    (g.children || []).forEach((cn) => {
                        if (!cn || !(cn._cardCrit || cn._cardCritL) || !Array.isArray(cn.children)) return;
                        const drop = new Set();
                        cn.children.forEach((x) => {
                            if (!x || this.isPlaceholderNodeData(x)) return;
                            const nm = plain(String(x.name || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' '));
                            if (x._ccItem) {
                                const it = kc.checklist.find(i => i.id === x._ccItem);
                                if (it && x._ccName !== undefined && nm && nm !== plain(x._ccName) && nm !== kbNorm(it.text)) this.kbRenameItemFromCopy(cardNode, it, nm);
                                return;
                            }
                            if (!nm || /^new node$/i.test(nm)) return;
                            let it = kbCardItems(kc).find(i => kbIdeaKey(i.text) === kbIdeaKey(nm));
                            if (!it) { it = { id: uid('ck'), text: nm, done: false }; kc.checklist.push(it); this._kbCritItemsChanged = true; }
                            const m = cn.children.find(y => y && y !== x && y._ccItem === it.id);
                            if (m) {
                                m.children = (m.children || []).filter(y => y && !this.isPlaceholderNodeData(y)).concat((x.children || []).filter(y => y && !this.isPlaceholderNodeData(y)));
                                drop.add(x);
                            } else { x._ccItem = it.id; x._ccName = it.text; }
                        });
                        if (drop.size) cn.children = cn.children.filter(x => !drop.has(x));
                    });
                }
                // An idea deleted (or renamed) under one of this card's criteria
                // goes (or is renamed) under all of them.
                const critNodes = (g.children || []).filter(x => x && (x._cardCrit || x._cardCritL));
                const gone = new Set();
                const renamed = new Map();
                critNodes.forEach((cn) => {
                    // (A Map - not after an undo or a reload, which copy it as a plain object.)
                    if (!(cn._ccIdeas instanceof Map)) { delete cn._ccIdeas; return; }
                    const now = new Set(cn.children || []);
                    cn._ccIdeas.forEach((k, x) => {
                        if (!k) return;
                        if (!now.has(x)) { gone.add(k); return; }
                        const nk = kbIdeaKey(x.name);
                        if (nk && nk !== k) renamed.set(k, x.name);
                    });
                });
                if (gone.size || renamed.size) {
                    critNodes.forEach((cn) => {
                        cn.children = (cn.children || []).filter(x => !(x && !x._ccItem && !this.isPlaceholderNodeData(x) && gone.has(kbIdeaKey(x.name))));
                        cn.children.forEach((x) => { const k = x && !x._ccItem && kbIdeaKey(x.name); if (k && renamed.has(k)) x.name = renamed.get(k); });
                        delete cn._ccIdeas;
                    });
                }
                (g.children || []).forEach((cn) => {
                    if (!cn) return;
                    if (cn._cardCrit) {
                        const c = this.criteria.find(x => x.id === cn._cardCrit);
                        if (c) {
                            const nm = plain(cn.name);
                            if (cn._ccName !== undefined && nm && nm !== plain(cn._ccName) && nm !== c.name) { c.name = nm; spread.add(c.id); }
                            if (cn._ccColor !== undefined && cn.color !== cn._ccColor && this.critTakeColor(c, cn)) spread.add(c.id);
                        }
                        return;
                    }
                    // A node added here, once named, is this card's own criterion
                    // (blue, outlined) - only on this card.
                    if (cn._cardCritL || this.isPlaceholderNodeData(cn) || !plain(cn.name)) return;
                    cn._cardCritL = uid('lc');
                    cn.color = LOCAL_CRIT;
                });
            });
            spread.forEach((id) => { try { this.critSpread(id); } catch (e) { /* next time */ } });
            if (spread.size) { try { this.syncPughCriteria(); } catch (e) { /* synced next time */ } }
            return spread.size > 0;
        },

        // ... and every card's Criteria node shows the list as it is now.
        kbCardCritPush() {
            this.kbCardCritGroups().forEach(({ card }) => this.kbCardCritGroup(card));
        },

        kbWireCardNotes(editor) {
            if (editor._kbCardWired) return;
            editor._kbCardWired = true;
            const isCardNote = () => { const r = editor._noteTabRef || editor.config.get('noteTab'); return !!(r && this.kanban && r.tabId === this.kanban.cardTabId); };
            const dom = editor.editing.view.getDomRoot();
            // The card's links: a click opens the address, or copies a file's path.
            const linkAt = (e) => {
                const p = e.target && e.target.closest && e.target.closest('p.kb-nc-link');
                return p && isCardNote() && e.button === 0 ? p : null;
            };
            if (dom) dom.addEventListener('mousedown', (e) => { if (linkAt(e)) { e.preventDefault(); e.stopPropagation(); } }, true);
            if (dom) dom.addEventListener('click', (e) => {
                const p = linkAt(e);
                if (!p) return;
                e.preventDefault();
                e.stopPropagation();
                this.kbFindCardTabCard();
                const card = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
                const links = (card && card.links) || [];
                const text = kbNorm(p.textContent).replace(/^(?:🔗|📁\u2060|📄\u2060)\s*/u, '');
                const l = links.find(x => [kbLinkText(x), kbNorm(x.label), kbNorm(x.url)].includes(text))
                    || links[Array.from(dom.querySelectorAll('p.kb-nc-link')).indexOf(p)];
                if (!l) return;
                const href = kbHref(l.url);
                if (href.startsWith('file:') || kbIsPic(href)) kbOpenLink(e, l.url, this);
                else { noteOpened(l.url, this); window.open(href, '_blank', 'noopener'); }
            }, true);
            // A click on an item's box ticks it: which column, and which item in it.
            if (dom) dom.addEventListener('mousedown', (e) => {
                const h = e.target && e.target.closest && e.target.closest('h6.kb-nc-card-item');
                // The tick box sits further right than it used to (room for the
                // 💡 idea button ahead of it, kbSyncIdeaButtons above) - the click
                // zone widens to match. The idea button itself lives outside this
                // element entirely, so clicking it never reaches this listener.
                if (!h || !isCardNote() || e.clientX > h.getBoundingClientRect().left + 64) return;
                const all = Array.from(dom.children);
                let colAt = -1;
                let itemAt = -1;
                for (const x of all) {
                    if (x.tagName === 'H4') { if (x.textContent.startsWith(MEET_MARK) || x.textContent.startsWith(CRIT_MARK)) { colAt = -1; itemAt = -1; } else { colAt++; itemAt = -1; } }
                    if (x.tagName === 'H6') itemAt++;
                    if (x === h) break;
                }
                e.preventDefault();
                e.stopPropagation();
                this.kbFindCardTabCard();
                this.pullKbCardTabEdits();
                const card = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
                const col = card && this.kbCardTabCols(card)[colAt];
                const it = card && col && this.kbColItems(card, col.id).filter(x => x.text.trim())[itemAt];
                if (!it) return;
                it.done = !it.done;
                this.kanbanChanged();
            }, true);
            // A picture put in under a checklist item (inserted, pasted, dropped,
            // drawn) goes in as a bullet, if its line isn't one already - only an
            // item's bullets are nodes in the flowchart. (Pictures already there
            // are left as they are: only what was just put in.)
            editor.model.document.on('change:data', (evt, batch) => {
                if (!batch.isUndoable || !batch.isLocal || !isCardNote()) return;
                const lines = new Set();
                editor.model.document.differ.getChanges().forEach((c) => {
                    if (c.type !== 'insert') return;
                    const at = c.position;
                    if (c.name === 'noteMediaMarker') lines.add(at.parent);
                    else if (c.name === 'paragraph' && at.nodeAfter && Array.from(at.nodeAfter.getChildren()).some(x => x.is('element', 'noteMediaMarker'))) lines.add(at.nodeAfter);
                });
                const todo = [...lines].filter((p) => {
                    if (!p || !p.is('element', 'paragraph') || !p.root || p.root.rootName === '$graveyard' || p.hasAttribute('listItemId')) return false;
                    if (!p.parent || !p.parent.is('rootElement')) return false;
                    let h = p.previousSibling;
                    while (h && !/^heading[456]$/.test(h.name || '')) h = h.previousSibling;
                    return !!(h && h.name === 'heading6');
                });
                if (!todo.length) return;
                editor.model.enqueueChange(batch, (writer) => todo.forEach((p) => {
                    writer.setAttribute('listItemId', 'kbp' + Math.random().toString(36).slice(2, 10), p);
                    writer.setAttribute('listType', 'bulleted', p);
                    writer.setAttribute('listIndent', 0, p);
                }));
            });
            // A new line on an item is a line under it, in the same panel.
            editor.editing.view.document.on('enter', (evt, data) => {
                if (!isCardNote()) return;
                const sel = editor.model.document.selection;
                const pos = sel.getFirstPosition();
                const block = pos.parent;
                if (!sel.isCollapsed || !block.is('element', 'heading6')) return;
                data.preventDefault();
                evt.stop();
                if (block.isEmpty) {
                    // Enter on an empty item: the list ends, back to normal text.
                    editor.execute('paragraph');
                    return;
                }
                editor.model.change((writer) => {
                    const next = block.nextSibling;
                    const blank = next && next.is('element', 'paragraph') && (next.isEmpty || !Array.from(next.getChildren()).some(x => !x.is('$text') || x.data.replace(/ /g, ' ').trim()));
                    if (pos.isAtEnd && blank) {
                        // Its blank line is free: typing starts there.
                        writer.setSelection(next, 0);
                        return;
                    }
                    const line = writer.createElement('paragraph');
                    writer.insert(line, block, 'after');
                    if (!pos.isAtEnd) writer.move(writer.createRange(pos, writer.createPositionAt(block, 'end')), line, 0);
                    writer.setSelection(line, 0);
                });
                editor.editing.view.scrollToTheSelection();
            }, { priority: 'highest' });
            // Ctrl + Enter anywhere in an item's panel: a new item after it.
            editor.editing.view.document.on('keydown', (evt, data) => {
                if (data.keyCode !== 13 || !(data.ctrlKey || data.metaKey) || !isCardNote()) return;
                let b = editor.model.document.selection.getFirstPosition().parent;
                while (b && b.parent && !b.parent.is('rootElement')) b = b.parent;
                let item = b;
                while (item && !/^heading[456]$/.test(item.name)) item = item.previousSibling;
                if (!item || item.name !== 'heading6') return;
                data.preventDefault();
                evt.stop();
                let last = b;
                while (last.nextSibling && !/^heading[456]$/.test(last.nextSibling.name)) last = last.nextSibling;
                editor.model.change((writer) => {
                    const it = writer.createElement('heading6');
                    writer.insert(it, last, 'after');
                    writer.insertElement('paragraph', it, 'after');
                    writer.setSelection(it, 0);
                });
                editor.editing.view.scrollToTheSelection();
            }, { priority: 'highest' });
        },

        // Is the note being edited a card's?
        kbInCardNotes() {
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            return !!(t && t.scope === 'chart' && this.kanban && this.kanban.cardTabId && t.tabId === this.kanban.cardTabId);
        },

        // The selected lines become items of the card's checklist, or - when
        // they all already are - normal text again.
        kbToggleCardCheck() {
            const { editor } = this.getActiveNotesTarget();
            if (!editor) return;
            const blocks = Array.from(editor.model.document.selection.getSelectedBlocks());
            const top = blocks[0];
            let title = null;
            for (let b = top; b; b = b.parent && !b.parent.is('rootElement') ? b.parent : b.previousSibling) if (b.is('element', 'heading4')) { title = b; break; }
            if (!title || kbIsMeetHead(title)) { this.showNotification('Put the cursor under a column\'s title first.'); return; }
            const all = blocks.every(b => b.is('element', 'heading6'));
            editor.model.change((writer) => {
                blocks.forEach((b) => {
                    if (b.is('element', 'heading4')) return;
                    ['listItemId', 'listType', 'listIndent', 'todoListChecked', 'noteExtraIndent'].forEach((a) => { if (b.hasAttribute(a)) writer.removeAttribute(a, b); });
                    if (all) { writer.removeAttribute('ganttDone', b); writer.rename(b, 'paragraph'); }
                    else if (!b.is('element', 'heading6')) writer.rename(b, 'heading6');
                });
                // Somewhere to type after the list.
                const last = blocks[blocks.length - 1];
                const after = last.nextSibling;
                if (!all && last.parent && last.parent.is('rootElement') && (!after || /^heading4$/.test(after.name))) writer.insertElement('paragraph', last, 'after');
            });
            editor.editing.view.focus();
        },

        // The notes' Assumption button (see buildNotesToolbar below).
        kbNotesAssumption() {
            const t = this.getActiveNotesTarget && this.getActiveNotesTarget();
            const editor = t && t.editor;
            if (!editor) return;
            let block = editor.model.document.selection.getFirstPosition().parent;
            while (block && block.parent && !block.parent.is('rootElement')) block = block.parent;
            if (!block || !block.is('element')) return;
            // In a card's notes: under a column's Title (not inside an item's panel)?
            let asItem = false;
            if (this.kbInCardNotes()) {
                for (let b = block; b; b = b.previousSibling) {
                    if (b.is('element', 'heading6') && b !== block) break;
                    if (b.is('element', 'heading4')) { asItem = !kbIsMeetHead(b); break; }
                    if (b.is('element', 'heading5')) break;
                }
            }
            if (/^heading[45]$/.test(block.name)) { this.showNotification('Put the cursor on a line of text first.'); return; }
            const text = kbModelText(block);
            const has = /^Assumption:\s*/.test(text);
            editor.model.change((writer) => {
                if (asItem) {
                    ['listItemId', 'listType', 'listIndent', 'todoListChecked', 'noteExtraIndent'].forEach((a) => { if (block.hasAttribute(a)) writer.removeAttribute(a, block); });
                    if (!block.is('element', 'heading6')) writer.rename(block, 'heading6');
                    const after = block.nextSibling;
                    if (!after || /^heading[46]$/.test(after.name)) writer.insertElement('paragraph', block, 'after');
                } else if (!block.hasAttribute('listItemId')) {
                    writer.setAttribute('listItemId', `a${Date.now().toString(36)}`, block);
                    writer.setAttribute('listType', 'bulleted', block);
                    writer.setAttribute('listIndent', 0, block);
                }
                if (!has) writer.insertText('Assumption: ', writer.createPositionAt(block, 0));
                writer.setSelection(block, 'end');
            });
            editor.editing.view.focus();
        },

        // A checklist item's line in a card's notes (or the Kanban notes): which card's item it
        // is (and in which column's list, and where), or null when the line isn't one.
        kbItemOfLine(block, scope, tabId) {
            const k = this.kanban;
            if (!k || scope !== 'chart' || !block || !block.is('element', 'heading6') || !block.parent || !block.parent.is('rootElement')) return null;
            const text = kbNorm(kbModelText(block)).replace(/^✓\s*/, '');
            // (Heading and tick lines before it, counted back to its own heading: the card's
            // column Title in a card's notes, the card's own heading in the Kanban notes.)
            let n = 0;
            let head = null;
            for (let b = block.previousSibling; b; b = b.previousSibling) {
                if (b.is('element', 'heading6')) { n++; continue; }
                if (b.is('element', 'heading4') || b.is('element', 'heading5')) { head = b; break; }
            }
            if (!head) return null;
            const headText = kbNorm(kbModelText(head));
            let card = null;
            let colId = null;
            if (tabId === k.cardTabId && head.name === 'heading4') {
                card = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
                const ids = this._kbCardTabCols || [];
                const col = ids.map(id => k.columns.find(c => c.id === id)).filter(Boolean).find(c => kbNorm(c.name) === headText);
                colId = col && col.id;
            } else if (tabId === k.notesTabId && head.name === 'heading5') {
                card = this.kbCards().find(c => this.kbNoteLabel(c) === headText);
                colId = card && card.column;
            }
            if (!card || !colId) return null;
            const list = this.kbColItems(card, colId);
            const shown = list.filter(x => x.text.trim());
            // The one at that place, if it reads the same; else the one of that name.
            let item = shown[n] && kbNorm(shown[n].text) === text ? shown[n] : null;
            if (!item) item = shown.find(x => kbNorm(x.text) === text) || null;
            return item ? { card, colId, list, item } : null;
        },

        // The notes' Card button: the line the cursor is on becomes a new card in
        // the board's leftmost column. In the Kanban notes the line goes (the
        // card's heading takes its place); elsewhere it stays, marked 📋.
        // A checklist item of a card moves: its text is the new card's name, what's written in its
        // bubble the new card's checklist items, and it is off the old card.
        notesLineToCard() {
            const { editor, scope, tabId } = this.getActiveNotesTarget();
            if (!editor) return;
            const pos = editor.model.document.selection.getFirstPosition();
            const block = pos && pos.parent;
            if (block && block.is('element', 'heading6')) {
                // (What was just typed there is on the card first.)
                try { this.pullKbCardTabEdits(); } catch (e) { /* the data is as it was */ }
                const at = this.kbItemOfLine(block, scope, tabId);
                if (at) { this.kbItemToCard(at); return; }
            }
            if (!this.kanban) this.newKanbanBoard(TEMPLATES.basic.columns);
            const first = this.kbRowCols(this.kbRows()[0].id)[0];
            const inMaster0 = scope === 'chart' && (tabId === this.kanban.notesTabId || tabId === this.kanban.cardTabId);
            // From another note: labelled with the Title the line is under.
            let labels = [];
            if (!inMaster0 && block) {
                let top = block;
                while (top.parent && !top.parent.is('rootElement')) top = top.parent;
                for (let b = top.previousSibling; b; b = b.previousSibling) {
                    if (b.is('element', 'heading4')) {
                        let t = '';
                        for (const ch of b.getChildren()) if (ch.is('$text')) t += ch.data;
                        const l = this.kbLabelByName(kbNorm(t), true);
                        if (l) labels = [l.id];
                        break;
                    }
                }
            }
            const card = this.kbNewCard({ title: text, column: first.id, labels });
            this.kanban.cards.push(card);
            const inMaster = scope === 'chart' && tabId === this.kanban.notesTabId;
            editor.model.change((writer) => {
                if (inMaster) writer.remove(block);
                else writer.insertText('📋 ', writer.createPositionAt(block, 0));
            });
            this.kanbanChanged();
            this.showNotification(`Added card "${text}" to "${first.name}".`);
        },

        // A bubble's text as checklist items: each bullet (or line) one item; the bullets under a
        // bullet stay under it, as that item's own bubble.
        kbNoteToItems(html) {
            const out = [];
            if (!html || !html.trim()) return out;
            const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
            const own = (li) => { const c = li.cloneNode(true); c.querySelectorAll('ul, ol').forEach(x => x.remove()); return kbNorm(c.textContent); };
            const add = (text, note) => { if (text) out.push(Object.assign({ id: uid('ck'), text, done: false }, note ? { note } : {})); };
            Array.from(doc.body.children).forEach((el) => {
                if (el.tagName === 'UL' || el.tagName === 'OL') {
                    Array.from(el.children).forEach((li) => {
                        if (li.tagName !== 'LI') return;
                        const sub = li.querySelector(':scope > ul, :scope > ol');
                        add(own(li), sub && kbNorm(sub.textContent) ? sub.outerHTML : '');
                    });
                } else add(kbNorm(el.textContent));
            });
            return out;
        },

        kbItemToCard({ card, colId, list, item }) {
            const title = kbNorm(item.text);
            if (!this.kanban) return;
            const first = this.kbRowCols(this.kbRows()[0].id)[0];
            const fresh = this.kbNewCard({ title, column: first.id, labels: [] });
            // What was written in the item's bubble becomes the new card's checklist items.
            fresh.checklist = this.kbNoteToItems(item.note);
            const at = list.indexOf(item);
            if (at >= 0) list.splice(at, 1);
            if (!list.length && colId !== card.column && card.colChecklists) {
                delete card.colChecklists[colId];
                if (!Object.keys(card.colChecklists).length) delete card.colChecklists;
            }
            this.kanban.cards.push(fresh);
            this.kanbanChanged();
            const n = fresh.checklist.length;
            this.showNotification(`Moved "${title}" from "${card.title}" to a new card in "${first.name}"${n ? `, its bubble as ${n} checklist item${n > 1 ? 's' : ''}` : ''}.`);
        },

        // A checklist item ticked / unticked from the notes or the flowchart.
        kbToggleItem(itemId) {
            for (const c of this.kbCards()) {
                const it = c.checklist.find(x => x.id === itemId);
                if (it) { it.done = !it.done; this.kanbanChanged(); return true; }
            }
            return false;
        },

        // Draws a tick box on the checklist items' nodes in the flowchart.
        paintKanbanItemBoxes() {
            if (typeof d3 === 'undefined' || !this.kanban) return;
            const app = this;
            d3.selectAll('#flowchart g.node').each(function (d) {
                const id = d && d.data && d.data._kanban;
                if (!id || !id.startsWith('ck:')) return;
                const item = app.kbCards().reduce((f, c) => f || c.checklist.find(x => `ck:${x.id}` === id), null);
                if (!item) return;
                const rect = this.querySelector('rect');
                if (!rect || this.querySelector('.kb-ck-box')) return;
                // The box sits right beside the text, the two centred together.
                const textEl = this.querySelector(':scope > text');
                let half = 0;
                try { half = textEl ? textEl.getBBox().width / 2 : 0; } catch (e) { /* not on screen */ }
                const left = +rect.getAttribute('x') + 6;
                const right = +rect.getAttribute('x') + (+rect.getAttribute('width')) - 6;
                // Box, gap and text centred together; the box stays inside the node's left
                // edge and the text inside its right edge (a long item fills the node).
                const x = half ? Math.max(left, -(20 + 2 * half) / 2) : left;
                const textX = half ? Math.min(x + 20 + half, right - half) : 10;
                const y = +rect.getAttribute('y') + (+rect.getAttribute('height')) / 2 - 7;
                const g = d3.select(this).append('g').attr('class', 'kb-ck-box').style('cursor', 'pointer');
                g.append('title').text(item.done ? 'Done - untick' : 'Tick off');
                g.append('rect').attr('x', x).attr('y', y).attr('width', 14).attr('height', 14).attr('rx', 3)
                    .attr('fill', item.done ? '#2e9e5b' : 'rgba(0,0,0,0.25)').attr('stroke', '#fff').attr('stroke-width', 1.4);
                if (item.done) g.append('path').attr('d', `M${x + 3},${y + 7.5} l3,3 l5,-6`).attr('fill', 'none').attr('stroke', '#fff').attr('stroke-width', 2).attr('stroke-linecap', 'round');
                g.on('mousedown', ev => ev.stopPropagation()).on('dblclick', ev => ev.stopPropagation())
                    .on('click', (ev) => { ev.stopPropagation(); app.kbToggleItem(id.slice(3)); });
                d3.select(this).select('text').attr('transform', `translate(${textX},0)`).style('text-decoration', item.done ? 'line-through' : null);
            });
        },

        kanbanNotesOpen() {
            const k = this.kanban;
            if (!k || !k.notesTabId || k.notesRetired) return false;
            const panel = document.getElementById('reflection-panel');
            const panelOpen = this._leftPanelMode === 'notes' && this._notesTabActive &&
                !!panel && panel.offsetParent !== null && getComputedStyle(panel).display !== 'none';
            return panelOpen && this._activeNotesScope === 'chart' && this.getActiveNotesTabId('chart') === k.notesTabId;
        },

        // A card's node (or a checklist item / bullet under it): the button to its notes.
        nodeNotesButton(d) {
            if (!this.kanban) return null;
            for (let n = d; n && n.data; n = n.parent) {
                const card = n.data._kanban && this.kbCard(n.data._kanban);
                if (card) return { label: '📝', activate: () => {
                    if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') this.hideNodeEditPopup(true);
                    if (typeof this.deselectNode === 'function') this.deselectNode(); // (its strip of tools would cover the notes)
                    if (typeof this.removeNodeToolsStrip === 'function') this.removeNodeToolsStrip();
                    this._kbSelected = card.id;
                    this.openKbCardNotes(card.id, { focus: true, force: true });
                } };
            }
            return null;
        },

        // The board's notes: a card's own (the one asked for, else the selected
        // one, else the last one shown, else the first).
        openKanbanNotes(cardId) {
            if (!this.kanban) return;
            const id = [cardId, this._kbSelected, this._kbCardTabFor].find(x => x && this.kbCard(x)) || (this.kbCards()[0] || {}).id;
            if (!id) { this.showNotification('Add a card first - each card has its own notes.'); return; }
            this.openKbCardNotes(id, { focus: true });
        },

        // The old "Kanban notes" tab (every card in one note) is put away: what
        // was under each card and checklist item moves to the card's own notes.
        // Anything else written there stays in a note called "Kanban notes (old)".
        kbRetireNotes() {
            const k = this.kanban;
            if (!k || k.notesRetired) return;
            const tab = k.notesTabId ? (this.notesTabs || []).find(x => x.id === k.notesTabId) : null;
            if (tab) {
                // Writes the text under each card into the card.
                this.syncKanbanNotes();
                const doc = new DOMParser().parseFromString(`<body>${tab.content || ''}</body>`, 'text/html');
                const byText = new Map();
                Object.entries(k.noteTitles || {}).forEach(([id, text]) => {
                    const key = `${id.startsWith('col:') ? 'H4' : id.startsWith('ck:') ? 'H6' : 'H5'}|${kbNorm(text)}`;
                    if (!byText.has(key)) byText.set(key, []);
                    byText.get(key).push(id);
                });
                let cur = null;
                const left = [];
                const itemText = new Map();
                Array.from(doc.body.childNodes).forEach((n) => {
                    const isHead = n.nodeType === 1 && /^H[456]$/.test(n.tagName);
                    const q = isHead ? byText.get(`${n.tagName}|${kbNorm(n.textContent)}`) : null;
                    if (q && q.length) { cur = q.shift(); return; }
                    if (cur && cur.startsWith('ck:')) { if (!itemText.has(cur)) itemText.set(cur, []); itemText.get(cur).push(n); return; }
                    if (cur && !cur.startsWith('col:') && !isHead) return; // a card's text: already in the card
                    if (/^Notes for the Kanban board:/.test((n.textContent || '').trim())) return;
                    left.push(n);
                });
                itemText.forEach((bs, id) => {
                    if (!blocksHaveText(bs)) return;
                    k.cards.forEach(c => c.checklist.forEach((it) => { if (`ck:${it.id}` === id && !it.note) it.note = blocksHtml(bs); }));
                });
                if (blocksHaveText(left)) { tab.name = 'Kanban notes (old)'; tab.content = blocksHtml(left); }
                else this.notesTabs = this.notesTabs.filter(x => x !== tab);
                if (Array.isArray(this.notesPinned)) this.notesPinned = this.notesPinned.filter(x => x !== `chart:${k.notesTabId}`);
                if (this.activeNotesTabId === k.notesTabId) {
                    const next = this.notesTabs.find(x => x.id !== k.notesTabId && x.id !== k.cardTabId) || this.notesTabs[0];
                    if (next) this.activeNotesTabId = next.id;
                }
            }
            k.notesRetired = true;
        },

        // Selecting a card while the Kanban notes are open goes to its heading.
        // `cardId` can also be 'col:<column id>': that column's Title.
        focusKanbanNoteTitle(cardId, force) {
            if (!force && !this.kanbanNotesOpen()) return;
            const isCol = typeof cardId === 'string' && cardId.startsWith('col:');
            const col = isCol ? this.kbColumn(cardId.slice(4)) : null;
            const card = isCol ? null : this.kbCard(cardId);
            if (!card && !col) return;
            const label = card ? this.kbNoteLabel(card) : kbNorm(col.name);
            const want = card ? 'heading5' : 'heading4';
            // Two columns / cards can share a name: the nth one goes with the nth heading.
            const occurrence = card ? this.kbNoteOccurrence(card)
                : Math.max(0, this.kanban.columns.filter(c => kbNorm(c.name) === label).indexOf(col));
            const tryJump = (left) => {
                const editor = this.notesEditor;
                const tab = this.kanbanNotesTab(false);
                const ok = editor && tab && editor._noteTabRef && editor._noteTabRef.tabId === tab.id;
                if (!ok) { if (left > 0) setTimeout(() => tryJump(left - 1), 150); return; }
                const root = editor.model.document.getRoot();
                const all = Array.from(root.getChildren());
                const textOf = (h) => { let s = ''; for (const it of h.getChildren()) if (it.is('$text')) s += it.data; return kbNorm(s); };
                const matches = all.filter(c => c.is('element', want) && textOf(c) === label);
                const target = matches[Math.min(occurrence, matches.length - 1)];
                if (!target) return;
                if (col && target.getAttribute('folded') && typeof this.toggleTitleFold === 'function') this.toggleTitleFold(editor, target, false);
                // A card: only its column's Title stays open.
                if (card) {
                    for (let i = all.indexOf(target) - 1; i >= 0; i--) {
                        if (all[i].is('element', 'heading4')) { this.kbFoldAllBut(editor, all[i]); break; }
                    }
                }
                // Unfold its column's Title.
                for (let i = all.indexOf(target) - 1; card && i >= 0; i--) {
                    if (all[i].is('element', 'heading4')) {
                        if (all[i].getAttribute('folded') && typeof this.toggleTitleFold === 'function') this.toggleTitleFold(editor, all[i], false);
                        break;
                    }
                }
                if (typeof this.jumpToNotesTitle === 'function') this.jumpToNotesTitle(editor, target);
                const next = target.nextSibling;
                if (next && next.is('element') && !/^heading[456]$/.test(next.name)) {
                    try { editor.model.change(w => w.setSelection(w.createPositionAt(next, 0))); } catch (e) { /* not a text block */ }
                }
                if (force && !window.matchMedia('(pointer: coarse)').matches) {
                    try { editor.editing.view.focus(); } catch (e) { /* not on screen */ }
                }
                const viewEl = editor.editing.mapper.toViewElement(target);
                const dom = viewEl && editor.editing.view.domConverter.mapViewToDom(viewEl);
                if (dom) { dom.classList.add('gantt-note-flash'); setTimeout(() => dom.classList.remove('gantt-note-flash'), 1200); }
            };
            tryJump(15);
        },

        // A card's heading edited in the notes renames the card (the key in
        // front is optional); a column's Title renames the column.
        pullKanbanNotesEdits() {
            const k = this.kanban;
            const tab = k && k.notesTabId && !k.notesRetired ? this.kanbanNotesTab(false) : null;
            if (!tab || !tab.content || tab.content === this._kbNotesSeen) return;
            this._kbNotesSeen = tab.content;
            const doc = new DOMParser().parseFromString(`<body>${tab.content}</body>`, 'text/html');
            const heads = Array.from(doc.body.children).filter(n => /^H[45]$/.test(n.tagName)).map(n => ({ tag: n.tagName, text: kbNorm(n.textContent) }));
            const known = new Set(heads.map(h => `${h.tag}|${h.text}`));
            // Headings no longer matching what was written, in order, by tag.
            const expected = { H4: [], H5: [] };
            Object.entries(k.noteTitles || {}).forEach(([id, text]) => {
                if (id.startsWith('ck:')) return;
                expected[id.startsWith('col:') ? 'H4' : 'H5'].push({ id, text: kbNorm(text) });
            });
            const stale = { H4: expected.H4.filter(e => !known.has(`H4|${e.text}`)), H5: expected.H5.filter(e => !known.has(`H5|${e.text}`)) };
            const fresh = { H4: [], H5: [] };
            const titled = new Set(Object.values(k.noteTitles || {}).map(kbNorm));
            heads.forEach((h) => { if (!titled.has(h.text) && !/^Removed:/.test(h.text)) fresh[h.tag].push(h.text); });
            let changed = false;
            // Only a clear one-for-one rename is taken.
            ['H4', 'H5'].forEach((tag) => {
                if (stale[tag].length !== 1 || fresh[tag].length !== 1) return;
                const { id } = stale[tag][0];
                const written = fresh[tag][0];
                if (tag === 'H4') {
                    const col = this.kbColumn(id.slice(4));
                    if (!col || !written) return;
                    col.name = written;
                } else {
                    const card = this.kbCard(id);
                    const name = written;
                    if (!card || !name) return;
                    card.title = name;
                }
                k.noteTitles[id] = written;
                changed = true;
            });
            if (changed) this.kanbanChanged(true);
        },

        // ----- The flowchart branch that mirrors the board -----
        // "📋 <flowchart> - Kanban" beside the existing tree (under the hidden top
        // node): a node per column, the column's cards under it (coloured by
        // their first label, green once done) and each card's checklist items
        // under the card. A card moved to another column takes its node (and
        // anything under it) along. Nodes added by hand are left alone.
        findKanbanFlowRoot() {
            const root = this.rootData;
            if (!root || !Array.isArray(root.children)) return null;
            return root.children.find(c => c && c._kanban === 'root') || null;
        },

        syncKanbanFlow() {
            // (Not while a backup is being previewed - backups.js.)
            if (this._bakPreview) return;
            const k = this.kanban;
            const top = this.rootData;
            if (!top || typeof this.isPlaceholderNodeData !== 'function') return;
            let branch = this.findKanbanFlowRoot();
            const isHand = c => c && !c._kanban && !this.isPlaceholderNodeData(c) && (c.name || '').trim();
            if (!k || !k.cards.length) {
                // An empty board: the branch goes, unless someone wrote in it.
                if (branch && !(branch.children || []).some(isHand)) {
                    top.children = top.children.filter(c => c !== branch);
                    this.kbFlowRender();
                }
                return;
            }
            if (!this.isPlaceholderNodeData(top)) return;
            const item = this.flowchartList && this.flowchartList[this.currentSlotIndex];
            const title = `📋 ${item ? item.title : 'Project'}`;
            if (!branch) {
                branch = { name: title, color: '#0c66e4', _kanban: 'root', children: [] };
                if (!Array.isArray(top.children)) top.children = [];
                const last = top.children[top.children.length - 1];
                const at = last && this.isPlaceholderNodeData(last) ? top.children.length - 1 : top.children.length;
                top.children.splice(at, 0, branch);
            }
            branch.name = title;
            if (this._kbPendingNodes) { branch.children = (branch.children || []).concat(this._kbPendingNodes); this._kbPendingNodes = null; }
            const DONE_GREEN = '#2e9e5b';
            // A card (and its items) are never green: done ones are slate.
            const DONE_CARD = '#7a869a';
            const cardNode = (card) => {
                const done = this.kbIsDone(card);
                return {
                    name: `${card.blocked && !done ? '⛔ ' : ''}${card.title}${done ? ' ✓' : ''} ${CARD_EMOJI}`,
                    color: done ? DONE_CARD : CARD_COLOR
                };
            };
            const itemNode = (it, card) => ({ name: `${it.done ? '✓ ' : ''}${it.text.trim()}`, color: it.done ? DONE_CARD : cardNode(card).color });
            // Puts the wanted nodes into a node's children, in order, leaving
            // nodes added by hand (and placeholders) where they are. `pool`:
            // nodes to reuse from anywhere in the branch (a card's node moving
            // to another column keeps what's under it).
            // The bullets of an item's note as nodes under its node (and sub-bullets under
            // theirs). Nodes are kept by text first, then by position, so what was built
            // under a bullet follows it; nodes added by hand are left where they are.
            const stripS = v => String(v || '').replace(/(\s*\(Simplify\?\))+\s*$/, '').trim();
            const syncBullets = (node, wanted, itemId, prefix, color) => {
                const field = node._critOn ? '_critSaved' : node._kbColView ? '_kbColSaved' : 'children';
                const kids = Array.isArray(node[field]) ? node[field] : [];
                // A node put above bullet nodes by hand (not named yet, so not a
                // bullet itself) holds them: they stay under it, where they are.
                const kidsOf = n => (Array.isArray(n[n._critOn ? '_critSaved' : n._kbColView ? '_kbColSaved' : 'children']) ? n[n._critOn ? '_critSaved' : n._kbColView ? '_kbColSaved' : 'children'] : []);
                const ofItem = x => kbIsBulletNode(x) && x._kanban.split(':')[1] === itemId;
                const holders = kids.filter(c => c && !c._kanban && kidsOf(c).some(ofItem));
                const held = new Set(holders.flatMap(h => kidsOf(h).filter(ofItem)));
                const direct = kids.filter(kbIsBulletNode);
                const existing = direct.concat([...held]);
                if (!wanted.length && !existing.length) { delete node._kbBl; return; }
                const used = new Set();
                const shown = wanted.map((w) => {
                    const pic = kbMediaMarks(w.text)
                        .map(m => ({ type: m.type, src: typeof this.getNotesMediaSrc === 'function' ? this.getNotesMediaSrc(m.type, m.id) : '' }))
                        .find(m => m.src) || null;
                    return { text: kbWithoutMarks(w.text), pic };
                });
                const same = wanted.map((w, i) => {
                    const s = shown[i];
                    const e = existing.find(x => !used.has(x) && kbNorm(stripS(x.name)) === s.text
                        && (s.text || (s.pic ? x._nodePhotoUrl === s.pic.src : !x._nodePhotoUrl)));
                    if (e) used.add(e);
                    return e || null;
                });
                const rest = direct.filter(x => !used.has(x));
                // A held one whose bullet is gone goes too.
                holders.forEach((h) => { const f = h._critOn ? '_critSaved' : h._kbColView ? '_kbColSaved' : 'children'; h[f] = kidsOf(h).filter(x => !held.has(x) || used.has(x)); });
                const nodes = wanted.map((w, i) => {
                    const n = same[i] || rest.shift() || {};
                    const { text, pic } = shown[i];
                    n.name = text;
                    if (pic) {
                        n._nodePhotoUrl = pic.src;
                        if (pic.type === 'drawing') n._nodePhotoIsDrawing = true; else delete n._nodePhotoIsDrawing;
                    } else if (!same[i]) {
                        delete n._nodePhotoUrl;
                        delete n._nodePhotoIsDrawing;
                    }
                    n.color = kbNodeColor(text, color);
                    n._kanban = `bl:${itemId}:${prefix}${i}`;
                    delete n._isPlaceholder;
                    return n;
                });
                const free = nodes.filter(n => !held.has(n));
                const out = [];
                let qi = 0;
                kids.forEach((c) => {
                    if (kbIsBulletNode(c)) { if (qi < free.length) out.push(free[qi++]); } else out.push(c);
                });
                while (qi < free.length) {
                    let at = out.length;
                    while (at > 0 && this.isPlaceholderNodeData(out[at - 1]) && !(out[at - 1].name || '').trim()) at--;
                    out.splice(at, 0, free[qi++]);
                }
                node[field] = out;
                if (wanted.length) node._kbBl = true; else delete node._kbBl;
                nodes.forEach((n, i) => syncBullets(n, wanted[i].kids, itemId, `${prefix}${i}.`, color));
            };
            const reconcile = (parentNode, wanted, pool) => {
                // A node showing its criteria (criteria.js) keeps its real
                // children aside in _critSaved: those are what follow the board.
                const field = parentNode._critOn ? '_critSaved' : parentNode._kbColView ? '_kbColSaved' : 'children';
                const kids = Array.isArray(parentNode[field]) ? parentNode[field] : [];
                const existing = pool || new Map(kids.filter(c => c && c._kanban && c._kanban !== 'root').map(c => [c._kanban, c]));
                const ids = new Set(wanted.map(w => w.id));
                const nodes = wanted.map((w) => {
                    const n = existing.get(w.id) || { _kanban: w.id };
                    n.name = w.name;
                    n.color = kbNodeColor(w.name, w.color);
                    delete n._isPlaceholder;
                    return n;
                });
                const out = [];
                let qi = 0;
                kids.forEach((c) => {
                    if (c && c._kanban && c._kanban !== 'root') {
                        if (ids.has(c._kanban) && qi < nodes.length) out.push(nodes[qi++]);
                        // A deleted card's node goes (with anything under it).
                    } else {
                        out.push(c);
                    }
                });
                while (qi < nodes.length) {
                    let at = out.length;
                    while (at > 0 && this.isPlaceholderNodeData(out[at - 1]) && !(out[at - 1].name || '').trim()) at--;
                    out.splice(at, 0, nodes[qi++]);
                }
                parentNode[field] = out;
                return nodes;
            };
            // Every card node already in the branch, wherever it is (older
            // boards had the cards straight under the branch).
            const pool = new Map();
            const colPool = new Map();
            const collect = (n) => [].concat(n._critOn ? (n._critSaved || []) : n._kbColView ? (n._kbColSaved || []) : (n.children || [])).forEach((c) => {
                if (!c) return;
                if (c._kanban && c._kanban.startsWith('col:')) colPool.set(c._kanban, c);
                else if (c._kanban && c._kanban !== 'root' && !c._kanban.startsWith('row:') && !c._kanban.startsWith('ck:') && !c._kanban.startsWith('bl:')) pool.set(c._kanban, c);
                collect(c);
            });
            collect(branch);
            const colNode = (col) => {
                const n = k.cards.filter(c => c.column === col.id).length;
                const over = col.wip && n > col.wip;
                const last = this.kbColIsDone(col);
                return { id: `col:${col.id}`, name: `${col.name}${last ? ' ✓' : ''}`, color: over ? '#c9372c' : (last ? DONE_GREEN : '#0c66e4') };
            };
            // Several rows (or a named one): row nodes, each the parent of its columns.
            let colNodes;
            if (this.kbMultiRow()) {
                const rowNodes = reconcile(branch, k.rows.map(r => ({ id: `row:${r.id}`, name: r.name || 'Row', color: '#5e6c84' })));
                colNodes = [];
                k.rows.forEach((r, ri) => {
                    const made = reconcile(rowNodes[ri], this.kbRowCols(r.id).map(colNode), colPool);
                    colNodes.push(...made);
                    if (typeof this.ensureRightmostPlaceholderNodes === 'function' && !rowNodes[ri]._critOn) this.ensureRightmostPlaceholderNodes(rowNodes[ri]);
                });
            } else {
                colNodes = reconcile(branch, k.columns.map(colNode), colPool);
            }
            const realKids = n => (n._critOn ? (n._critSaved || []) : n._kbColView ? (n._kbColSaved || []) : (n.children || []));
            const setKids = (n, list) => { if (n._critOn) n._critSaved = list; else if (n._kbColView) n._kbColSaved = list; else n.children = list; };
            // Card nodes sitting under hand-made nodes inside a column (a parent
            // added to a card) stay where they are while the card is in that column.
            // Every node in it gets a lasting id, so a card can find its way back
            // into the structure it sat in.
            if (typeof FlowchartMerge !== 'undefined') FlowchartMerge.ensureIds(this.rootData);
            const isCardNode = c => c && c._kanban && !c._kanban.startsWith('ck:') && !c._kanban.startsWith('bl:') && !c._kanban.startsWith('col:') && !c._kanban.startsWith('row:') && c._kanban !== 'root';
            const nestedIn = (colNode) => {
                const out = new Map();
                // Hand-made nodes on the way down to a card are its structure
                // ("groups"): marked, so they stay groups when the card moves away.
                const walk = (n, path) => realKids(n).forEach((c) => {
                    if (!c) return;
                    if (isCardNode(c)) { out.set(c._kanban, { node: c, parent: n }); path.forEach((g) => { g._kbGroup = true; }); return; }
                    if (!c._kanban) walk(c, path.concat(c));
                });
                realKids(colNode).forEach((c) => { if (c && !c._kanban) walk(c, [c]); });
                return out;
            };
            const findIn = (n, id) => {
                for (const c of realKids(n)) {
                    if (!c) continue;
                    if (c._id === id) return c;
                    if (!c._kanban || c._kanban.startsWith('ck:')) { const f = findIn(c, id); if (f) return f; }
                }
                return null;
            };
            const detach = (node) => {
                const w = (n) => {
                    const kids = realKids(n);
                    if (kids.includes(node)) { setKids(n, kids.filter(x => x !== node)); return true; }
                    return kids.some(c => c && w(c));
                };
                w(branch);
            };
            k.columns.forEach((col, i) => {
                const cards = k.cards.filter(c => c.column === col.id);
                const nested = nestedIn(colNodes[i]);
                // Nested cards that moved to another column leave their group -
                // remembering it, to go back into it if the card comes back.
                nested.forEach(({ node, parent }, id) => {
                    const c = this.kbCard(id);
                    if (c && c.column === col.id) return;
                    if (!node._colParent || typeof node._colParent !== 'object') node._colParent = {};
                    if (parent && parent._id) node._colParent[col.id] = parent._id;
                    setKids(parent, realKids(parent).filter(x => x !== node));
                    nested.delete(id);
                });
                // Cards coming back to a column they sat in a group in go back there.
                cards.forEach((c) => {
                    if (nested.has(c.id)) return;
                    const n = pool.get(c.id);
                    const pid = n && n._colParent && n._colParent[col.id];
                    if (!pid) return;
                    const grp = findIn(colNodes[i], pid);
                    delete n._colParent[col.id];
                    if (!grp) return;
                    detach(n);
                    setKids(grp, realKids(grp).concat(n));
                    nested.set(c.id, { node: n, parent: grp });
                });
                const direct = cards.filter(c => !(nested.has(c.id) && nested.get(c.id).node));
                realKids(colNodes[i]).forEach((x) => { if (isCardNode(x) && x._colParent) delete x._colParent[col.id]; });
                const directNodes = reconcile(colNodes[i], direct.map(c => Object.assign({ id: c.id }, cardNode(c))), pool);
                const nodeOf = new Map(direct.map((c, j) => [c.id, directNodes[j]]));
                cards.forEach((c) => {
                    if (nodeOf.has(c.id)) return;
                    const n = nested.get(c.id).node;
                    const v = cardNode(c);
                    n.name = v.name;
                    n.color = kbNodeColor(v.name, v.color);
                    nodeOf.set(c.id, n);
                });
                cards.forEach((card) => {
                    const n = nodeOf.get(card.id);
                    // What's built under a card belongs to the column it's in: moving
                    // it puts that away and brings out the chart for the new column
                    // (empty the first time; the old one again when it moves back).
                    if (!n._kbColView) {
                        if (n._kbCol && n._kbCol !== card.column) {
                            const kids = realKids(n);
                            if (!n._colTrees || typeof n._colTrees !== 'object') n._colTrees = {};
                            if (kids.some(c => c && !this.isPlaceholderNodeData(c))) n._colTrees[n._kbCol] = kids; else delete n._colTrees[n._kbCol];
                            const back = n._colTrees[card.column] || [];
                            delete n._colTrees[card.column];
                            setKids(n, back);
                        }
                        n._kbCol = card.column;
                    }
                    const liveItems = card.checklist.filter(it => it.text.trim());
                    const itemNodes = reconcile(n, liveItems.map(it => Object.assign({ id: `ck:${it.id}` }, itemNode(it, card))));
                    // A card's own children (its checklist items, and nodes made by hand
                    // right under it) take the card's colour; everything below them is
                    // green, or pink for an assumption.
                    const GREEN = '#00a67e';
                    itemNodes.forEach((inode, j) => syncBullets(inode, liveItems[j].note ? kbBulletTree(kbNoteDoc(liveItems[j].note)) : [], liveItems[j].id, '', GREEN));
                    this.kbCardCritGroup(n);
                    const paintUnder = (parent, depth) => realKids(parent).forEach((c) => {
                        if (!c || typeof c !== 'object' || c._critId || c._cardCrit || c._cardCritG) return;
                        if (!c._kanban && !this.isPlaceholderNodeData(c)) c.color = kbNodeColor(c.name, depth === 1 ? n.color : GREEN);
                        paintUnder(c, depth + 1);
                    });
                    paintUnder(n, 1);
                });
                if (typeof this.ensureRightmostPlaceholderNodes === 'function' && !colNodes[i]._critOn) this.ensureRightmostPlaceholderNodes(colNodes[i]);
            });
            if (typeof this.ensureRightmostPlaceholderNodes === 'function') this.ensureRightmostPlaceholderNodes(branch);
            this.kbFlowRender();
        },

        // ----- Edits made in the flowchart's Kanban branch go to the board -----
        // A node added under a card becomes a checklist item, one added under a
        // column a new card (its own children its checklist); renaming a card,
        // a checklist item or a column renames it on the board. The board then
        // redraws the branch, the notes and the cards as usual.
        pullKanbanFlowEdits() {
            const k = this.kanban;
            const branch = this.findKanbanFlowRoot();
            if (!k || !branch || this._kbPulling || this._bakPreview) return false;
            const strip = n => String(n || '').replace(/(\s*\(Simplify\?\))+\s*$/, '').trim();
            const real = n => (n._critOn ? (n._critSaved || []) : n._kbColView ? (n._kbColSaved || []) : (n.children || []));
            // A hand-made node holding cards (a parent added to cards) is a group, not a new card.
            const holdsCards = (n) => !!n._kbGroup || real(n).some(c => c && ((c._kanban && !/^(ck|bl):/.test(c._kanban)) || (!c._kanban && holdsCards(c))));
            const isNew = n => n && !n._kanban && !n._critId && !n._cardCrit && !n._cardCritG && !this.isPlaceholderNodeData(n) && strip(n.name);
            // A node's picture as a [[image:id]] mark for the card's notes (the same
            // picture already kept for the notes is used again, not stored twice).
            const kbNoteImageMark = (url) => {
                if (!url || typeof this.getNotesMediaMap !== 'function') return '';
                const map = this.getNotesMediaMap('image', 'chart');
                let id = Object.keys(map).find(key => map[key] && (map[key].dataUrl || map[key].url) === url);
                if (!id) {
                    id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
                    map[id] = /^data:/.test(url) ? { dataUrl: url } : { url };
                }
                return `[[image:${id}]]`;
            };
            let changed = false;
            // Bullet nodes under a checklist item go back into the item's note: a renamed one
            // renames its bullet, one added by hand becomes a new bullet (sub-bullet under a
            // bullet's node), a deleted one removes the bullet.
            const pullBullets = (item, node) => {
                const kids0 = real(node).filter(Boolean);
                if (!node._kbBl && !kids0.some(c => kbIsBulletNode(c) || isNew(c))) return;
                const doc = kbNoteDoc(item.note);
                let dirty = false;
                // A parent put above bullet nodes (+ above one): it takes the first
                // one's place in the note, and they go under it as its sub-bullets.
                const pathOf = x => x._kanban.split(':').slice(2).join(':');
                const mine = x => kbIsBulletNode(x) && x._kanban.split(':')[1] === item.id;
                const liAt = (path) => {
                    let cur = { kids: kbBulletTree(doc) };
                    for (const i of path.split('.')) { cur = cur && cur.kids[+i]; }
                    return cur || null;
                };
                const reparent = (n) => real(n).filter(Boolean).forEach((c) => {
                    if (isNew(c)) {
                        const under = real(c).filter(mine);
                        const bs = under.map(x => liAt(pathOf(x)));
                        if (under.length && bs.every(Boolean)) {
                            const at = pathOf(under[0]);
                            const li = doc.createElement('li');
                            li.textContent = strip(c.name);
                            bs[0].li.replaceWith(li);
                            const ul = doc.createElement('ul');
                            bs.forEach(b => ul.appendChild(b.li));
                            li.appendChild(ul);
                            under.forEach((x, j) => {
                                const from = pathOf(x), to = `${at}.${j}`;
                                const shift = (y) => {
                                    if (mine(y)) { const p = pathOf(y); if (p === from || p.startsWith(from + '.')) y._kanban = `bl:${item.id}:${to}${p.slice(from.length)}`; }
                                    real(y).filter(Boolean).forEach(shift);
                                };
                                shift(x);
                            });
                            c._kanban = `bl:${item.id}:${at}`;
                            dirty = true;
                        }
                    } else if (mine(c)) {
                        // An existing bullet, dragged under a different one (or
                        // back under the item itself) in the flowchart: its tag,
                        // and the note's own nesting, follow it here - otherwise
                        // the note's old nesting (untouched by the drag) would
                        // just rebuild it back where it was on the next sync.
                        const hostPath = n === node ? '' : (mine(n) ? pathOf(n) : null);
                        if (hostPath !== null) {
                            const myPath = pathOf(c);
                            const dot = myPath.lastIndexOf('.');
                            const curParentPath = dot === -1 ? '' : myPath.slice(0, dot);
                            if (curParentPath !== hostPath) {
                                const mover = liAt(myPath);
                                const hostLi = hostPath ? liAt(hostPath) : null;
                                const hostContainer = hostPath ? (hostLi && hostLi.li) : doc.body;
                                if (mover && hostContainer) {
                                    const oldUl = mover.li.parentNode;
                                    let ul = Array.from(hostContainer.children).filter(kbIsList).pop();
                                    if (!ul) { ul = doc.createElement('ul'); hostContainer.appendChild(ul); }
                                    ul.appendChild(mover.li);
                                    if (oldUl && oldUl !== ul && !Array.from(oldUl.children).some(x => x.tagName === 'LI')) oldUl.remove();
                                    const at = Array.from(ul.children).filter(x => x.tagName === 'LI').indexOf(mover.li);
                                    const from = myPath, to = `${hostPath}${hostPath ? '.' : ''}${at}`;
                                    const shift = (y) => {
                                        if (mine(y)) { const p = pathOf(y); if (p === from || p.startsWith(from + '.')) y._kanban = `bl:${item.id}:${to}${p.slice(from.length)}`; }
                                        real(y).filter(Boolean).forEach(shift);
                                    };
                                    shift(c);
                                    dirty = true;
                                }
                            }
                        }
                    }
                    reparent(c);
                });
                reparent(node);
                const tree = kbBulletTree(doc);
                // Bullet nodes anywhere under the item (one can be under a parent
                // that isn't named yet): only one with no node at all was deleted.
                const present = new Set();
                const seen = (n) => real(n).filter(Boolean).forEach((x) => { if (mine(x)) present.add(pathOf(x)); seen(x); });
                seen(node);
                const walk = (n, list, prefix, container) => {
                    const kids = real(n).filter(Boolean);
                    const byPath = new Map();
                    kids.filter(kbIsBulletNode).forEach((c) => {
                        const p = c._kanban.split(':');
                        if (p[1] === item.id) byPath.set(p.slice(2).join(':'), c);
                    });
                    list.forEach((b, i) => {
                        const child = byPath.get(`${prefix}${i}`);
                        if (child) {
                            const t = strip(child.name);
                            // (Its pictures stay with it.)
                            if (t && t !== kbWithoutMarks(b.text)) {
                                kbSetLiText(b.li, [t].concat(kbMediaMarks(b.text).map(m => m.mark)).join(' '));
                                dirty = true;
                            }
                            // A picture put on the node (dropped or pasted): into the
                            // bullet too, first, so the node and the note show the same.
                            const marks = kbMediaMarks(b.text);
                            const first = marks[0] && this.getNotesMediaSrc(marks[0].type, marks[0].id);
                            if (child._nodePhotoUrl && !child._nodePhotoIsDrawing && child._nodePhotoUrl !== first
                                && !marks.some(m => this.getNotesMediaSrc(m.type, m.id) === child._nodePhotoUrl)) {
                                const mark = kbNoteImageMark(child._nodePhotoUrl);
                                if (mark) {
                                    kbSetLiText(b.li, [kbWithoutMarks(b.text), mark].concat(marks.map(m => m.mark)).filter(Boolean).join(' '));
                                    dirty = true;
                                }
                            }
                            walk(child, b.kids, `${prefix}${i}.`, b.li);
                        } else if (n._kbBl && !present.has(`${prefix}${i}`)) {
                            kbDropLi(b.li);
                            dirty = true;
                        }
                    });
                    let at = list.length;
                    kids.filter(isNew).forEach((c) => {
                        const mark = c._nodePhotoUrl && !c._nodePhotoIsDrawing ? kbNoteImageMark(c._nodePhotoUrl) : '';
                        kbAddLi(container, [strip(c.name), mark].filter(Boolean).join(' '));
                        c._kanban = `bl:${item.id}:${prefix}${at++}`;
                        dirty = true;
                    });
                };
                walk(node, tree, '', doc.body);
                if (dirty) { item.note = doc.body.innerHTML; changed = true; }
            };
            const pullChecklist = (card, node) => {
                const kids = real(node);
                // A parent put in place of a checklist item's node (+ above it):
                // the node now in the item's place is the item (renamed to it), and
                // the old one its first bullet, with the old bullets under it as
                // sub-bullets - so everything stays where it was in the flowchart.
                kids.forEach((c) => {
                    if (!c || c._kanban || this.isPlaceholderNodeData(c) || !strip(c.name)) return;
                    const old = real(c).find(x => x && typeof x._kanban === 'string' && x._kanban.startsWith('ck:') && card.checklist.some(it => `ck:${it.id}` === x._kanban));
                    if (!old) return;
                    const item = card.checklist.find(it => `ck:${it.id}` === old._kanban);
                    c._kanban = old._kanban;
                    const doc = kbNoteDoc(item.note);
                    const lists = Array.from(doc.body.children).filter(kbIsList);
                    const top = doc.createElement('ul');
                    const li = doc.createElement('li');
                    li.textContent = strip(old.name).replace(/^✓\s*/, '') || item.text;
                    top.appendChild(li);
                    if (lists.length) {
                        const sub = doc.createElement('ul');
                        lists.forEach(l => Array.from(l.children).forEach(x => sub.appendChild(x)));
                        li.appendChild(sub);
                        lists[0].replaceWith(top);
                        lists.slice(1).forEach(l => l.remove());
                    } else doc.body.insertBefore(top, doc.body.firstChild);
                    item.note = doc.body.innerHTML;
                    // Its bullet nodes keep their places, one level further down.
                    const shift = (n) => real(n).forEach((x) => {
                        if (!kbIsBulletNode(x)) return;
                        const pp = x._kanban.split(':');
                        if (pp[1] === item.id) x._kanban = `bl:${item.id}:0.${pp.slice(2).join(':')}`;
                        shift(x);
                    });
                    shift(old);
                    old._kanban = `bl:${item.id}:0`;
                    delete old._kbBl;
                    c._kbBl = true;
                    changed = true;
                });
                kids.forEach((c) => {
                    if (!c) return;
                    if (c._kanban && c._kanban.startsWith('ck:')) {
                        const item = card.checklist.find(x => `ck:${x.id}` === c._kanban);
                        const text = strip(c.name).replace(/^✓\s*/, '');
                        if (item && text && text !== item.text) { item.text = text; changed = true; }
                        // A picture put on the item's node: at the top of its note
                        // (once - not again while the note has that picture).
                        if (item && c._nodePhotoUrl && !c._nodePhotoIsDrawing
                            && !kbMediaMarks(item.note).some(m => this.getNotesMediaSrc(m.type, m.id) === c._nodePhotoUrl)) {
                            const mark = kbNoteImageMark(c._nodePhotoUrl);
                            if (mark) { item.note = `<p>${mark}</p>${item.note || ''}`; changed = true; }
                        }
                        if (item) pullBullets(item, c);
                    } else if (isNew(c)) {
                        const item = { id: uid('ck'), text: strip(c.name).replace(/^✓\s*/, ''), done: false };
                        card.checklist.push(item);
                        c._kanban = `ck:${item.id}`;
                        changed = true;
                    }
                });
            };
            // Repairs a card flooded before the card's own criterion nodes (the 💡
            // button's, kbAddCardCriteriaIdea) were saved with their tag: after a
            // reload they looked like hand-added nodes and each became a checklist
            // item. Only when the card holds a whole set of criterion names as
            // items (so a lone item that happens to share a name is left alone):
            // those items go, and their nodes become criterion nodes again, one
            // per criterion, with the ideas that were under them.
            const unfloodCardCrit = (card, node) => {
                const crits = Array.isArray(this.criteria) ? this.criteria : [];
                if (crits.length < 2 || !Array.isArray(card.checklist)) return false;
                const key = t => kbNorm(t).toLowerCase();
                const byName = new Map(crits.map(c => [key(c.name), c]));
                const hits = card.checklist.filter(it => it && byName.has(key(it.text)));
                if (new Set(hits.map(it => key(it.text))).size < crits.length) return false;
                const kids = real(node);
                const untag = (x) => {
                    const o = { name: x.name };
                    if (x.color) o.color = x.color;
                    if (x._nodePhotoUrl) o._nodePhotoUrl = x._nodePhotoUrl;
                    const ch = real(x).filter(y => y && !this.isPlaceholderNodeData(y)).map(untag);
                    if (ch.length) o.children = ch;
                    return o;
                };
                hits.forEach((it) => {
                    const c = byName.get(key(it.text));
                    const i = kids.findIndex(x => x && x._kanban === `ck:${it.id}`);
                    const ideas = i === -1 ? [] : real(kids[i]).filter(y => y && !this.isPlaceholderNodeData(y) && strip(y.name)).map(untag);
                    if (i !== -1) kids.splice(i, 1);
                    card.checklist.splice(card.checklist.indexOf(it), 1);
                    const g = this.kbCardCritGroup(node);
                    let cn = g.children.find(x => x && x._cardCrit === c.id);
                    if (!Array.isArray(cn.children)) cn.children = [];
                    ideas.forEach((d) => { if (!cn.children.some(x => x && key(x.name) === key(d.name))) cn.children.push(d); });
                });
                return true;
            };
            const colNodesOf = (n) => real(n).filter(c => c && c._kanban && c._kanban.startsWith('col:'));
            const colNodeList = [];
            real(branch).forEach((n) => {
                if (!n || !n._kanban) return;
                if (n._kanban.startsWith('row:')) {
                    const row = (k.rows || []).find(r => `row:${r.id}` === n._kanban);
                    const rname = strip(n.name);
                    if (row && rname && rname !== (row.name || 'Row')) { row.name = rname; changed = true; }
                    colNodeList.push(...colNodesOf(n));
                } else if (n._kanban.startsWith('col:')) {
                    colNodeList.push(n);
                }
            });
            colNodeList.forEach((colNode) => {
                const col = this.kbColumn(colNode._kanban.slice(4));
                if (!col) return;
                const cname = strip(colNode.name).replace(/\s*✓$/, '');
                if (cname && cname !== col.name) { col.name = cname; changed = true; }
                const inCol = [];
                const gather = (n) => real(n).forEach((c) => {
                    if (!c) return;
                    if (!c._kanban && holdsCards(c)) { gather(c); return; }
                    inCol.push(c);
                });
                gather(colNode);
                inCol.forEach((cardNode) => {
                    if (!cardNode) return;
                    let card = cardNode._kanban ? this.kbCard(cardNode._kanban) : null;
                    if (!card && isNew(cardNode)) {
                        card = this.kbNewCard({ title: strip(cardNode.name), column: col.id });
                        k.cards.push(card);
                        cardNode._kanban = card.id;
                        changed = true;
                    } else if (card) {
                        let t = strip(cardNode.name).replace(/(\s*[🃏♠]\uFE0F?)+\s*$/u, '').replace(/^⛔\s*/, '').replace(/\s*✓$/, '');
                        // (older node names ended with the assignee)
                        if (card.assignee && t === `${card.title} (${card.assignee})`) t = t.slice(0, -(card.assignee.length + 3));
                        t = t.trim();
                        if (t && t !== card.title) { card.title = t; changed = true; }
                    }
                    if (card) { if (unfloodCardCrit(card, cardNode)) changed = true; pullChecklist(card, cardNode); }
                });
            });
            if (changed) {
                this._kbPulling = true;
                try { this.kanbanChanged(); } finally { this._kbPulling = false; }
            }
            return changed;
        },

        // ----- A card node's column history (like criteria mode) -----
        // 🕘 on a card node: its children are put aside and every column of its
        // row takes their place, each with what was built under the card while
        // it was in that column (the current column's being what's there now).
        // Edit any of them; 🕘 again puts them back and remembers the changes.
        toggleKbColView(host) {
            const card = host && this.kbCard(host._kanban);
            if (!card) return;
            if (this.nodeBeingEdited && typeof this.hideNodeEditPopup === 'function') this.hideNodeEditPopup(true);
            this.pushUndo();
            if (host._kbColView) this.kbColViewOff(host);
            else {
                const col = this.kbColumn(card.column);
                const cols = col ? this.kbRowCols(col.row) : [];
                if (!host._colTrees || typeof host._colTrees !== 'object') host._colTrees = {};
                host._kbColSaved = Array.isArray(host.children) ? host.children : [];
                host.children = cols.map((c) => {
                    const kids = c.id === card.column ? host._kbColSaved : (Array.isArray(host._colTrees[c.id]) ? host._colTrees[c.id] : (host._colTrees[c.id] = []));
                    return { name: c.name + (c.id === card.column ? ' (now)' : ''), color: c.id === card.column ? '#4c9aff' : '#5e6c84', _colViewId: c.id, children: kids };
                });
                host._kbColView = true;
                host._collapsed = false;
            }
            this.renderFlowchart(this.rootData);
            this.autosave();
            const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === host);
            if (d) { this.selectNode(d); this.refreshRadialButtons(); }
        },

        kbColViewWriteBack(host) {
            const card = this.kbCard(host._kanban);
            if (!host._kbColView || !card) return;
            if (!host._colTrees || typeof host._colTrees !== 'object') host._colTrees = {};
            (host.children || []).forEach((cn) => {
                if (!cn || !cn._colViewId) return;
                const kids = Array.isArray(cn.children) ? cn.children : [];
                if (cn._colViewId === card.column) host._kbColSaved = kids;
                else {
                    if (kids.some(c => c && !this.isPlaceholderNodeData(c))) host._colTrees[cn._colViewId] = kids; else delete host._colTrees[cn._colViewId];
                    // Checklist items renamed there are renamed on the card too.
                    const list = card.colChecklists && card.colChecklists[cn._colViewId];
                    if (list) kids.forEach((x) => {
                        const it = x && x._kanban && x._kanban.startsWith('ck:') && list.find(i => `ck:${i.id}` === x._kanban);
                        const t = it && String(x.name || '').replace(/(\s*\(Simplify\?\))+\s*$/, '').replace(/^✓\s*/, '').trim();
                        if (it && t) it.text = t;
                    });
                }
            });
        },

        kbColViewOff(host) {
            this.kbColViewWriteBack(host);
            host.children = Array.isArray(host._kbColSaved) ? host._kbColSaved : [];
            delete host._kbColSaved;
            delete host._kbColView;
        },

        kbColViewHosts() {
            const out = [];
            const walk = (n) => { if (!n) return; if (n._kbColView) out.push(n); (n.children || []).forEach(walk); };
            walk(this.findKanbanFlowRoot());
            return out;
        },

        // ----- Links on nodes -----
        // Any node can carry links (web addresses or file paths). A Kanban card's
        // node shows and edits the card's own links, so the two stay the same.
        nodeLinksOf(data) {
            const card = data && data._kanban && this.kbCard(data._kanban);
            if (card) return card.links || [];
            return Array.isArray(data && data._links) ? data._links : [];
        },

        setNodeLinks(data, links) {
            const card = data && data._kanban && this.kbCard(data._kanban);
            if (card) { card.links = links; this.kanbanChanged(); return; }
            this.pushUndo();
            if (links.length) data._links = links; else delete data._links;
            this.renderFlowchart(this.rootData);
            this.autosave();
        },

        nodeLinkButton(d) {
            if (!d || !d.data || this.isPlaceholderNodeData(d.data) || d.data._critId || d.data._colViewId) return null;
            const n = this.nodeLinksOf(d.data).length;
            return { label: '🔗', title: n ? `Links and files (${n})` : 'Links and files', activate: () => this.openNodeLinks(d.data) };
        },

        openNodeLinks(data) {
            const links = this.nodeLinksOf(data).map(l => Object.assign({}, l));
            const p = this.kbPopup(`🔗 ${String(data.name || '').replace(/(\s*\(Simplify\?\))+\s*$/, '') || 'Links'}`);
            const box = el('div', { class: 'kb-links' });
            const draw = () => {
                box.innerHTML = '';
                if (!links.length) box.append(el('p', { class: 'cs-muted cs-small', text: 'No links yet - add a web address or a file path, or paste a picture.' }));
                links.forEach((l, i) => {
                    box.append(el('div', { class: 'kb-ck-item' },
                        el('a', { class: 'kb-link-a', href: kbHref(l.url), target: '_blank', rel: 'noopener', title: kbShowUrl(l.url), onclick: (e) => kbOpenLink(e, l.url, this) }, kbLinkInner(l.url, l.label || kbShowUrl(l.url))),
                        el('button', { class: 'cs-btn kb-ck-del', type: 'button', text: '✕', title: 'Remove', onclick: () => { links.splice(i, 1); draw(); } })));
                });
                const url = el('input', { class: 'cs-input', type: 'text', placeholder: 'https://..., C:\\folder\\file.pdf or paste a picture' });
                const label = el('input', { class: 'cs-input', type: 'text', placeholder: 'Name (optional)' });
                const add = () => { if (!url.value.trim()) return; links.push({ label: label.value.trim(), url: url.value.trim(), added: now() }); draw(); };
                kbPastePic(url, this, (src, name) => { links.push({ label: label.value.trim() || name, url: src, added: now() }); draw(); });
                [url, label].forEach(x => x.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }));
                box.append(el('div', { class: 'cs-row' }, url, label, el('button', { class: 'cs-btn', type: 'button', text: '+ Link', onclick: add })));
                setTimeout(() => url.focus(), 0);
            };
            draw();
            const card = data._kanban && this.kbCard(data._kanban);
            p.body.append(box, card ? el('p', { class: 'cs-muted cs-small', text: `These are the card's links - the same on the board.` }) : null);
            p.footer.append(
                el('button', { class: 'cs-btn', type: 'button', text: 'Cancel', onclick: p.close }),
                el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Save', onclick: () => { p.close(); this.setNodeLinks(data, links); } }));
        },

        // A small 🔗 on nodes with links (click it to see them).
        paintNodeLinkBadges() {
            if (typeof d3 === 'undefined') return;
            const app = this;
            d3.selectAll('#flowchart g.node').each(function (d) {
                const old = this.querySelector('.node-link-badge');
                if (old) old.remove();
                if (!d || !d.data) return;
                const n = app.nodeLinksOf(d.data).length;
                if (!n) return;
                const rect = this.querySelector('rect');
                if (!rect) return;
                const x = +rect.getAttribute('x') + (+rect.getAttribute('width')) - 4;
                const y = +rect.getAttribute('y') + 4;
                const g = d3.select(this).append('g').attr('class', 'node-link-badge').style('cursor', 'pointer');
                g.append('title').text(app.nodeLinksOf(d.data).map(l => l.label || l.url).join('\n'));
                g.append('circle').attr('cx', x).attr('cy', y).attr('r', 8).attr('fill', '#2b3343').attr('stroke', 'rgba(255,255,255,0.3)');
                g.append('text').attr('x', x).attr('y', y + 3.5).attr('text-anchor', 'middle').style('font-size', '9px').text('🔗');
                g.on('mousedown', ev => ev.stopPropagation()).on('click', (ev) => { ev.stopPropagation(); app.openNodeLinks(d.data); });
            });
        },

        kbFlowRender() {
            // (Split screen: the flowchart is on screen beside the board, so it follows.)
            if (((this._kanbanMode || this._ganttMode) && !this._splitFlow) || this._kbFlowRenderPending) return;
            this._kbFlowRenderPending = true;
            requestAnimationFrame(() => { this._kbFlowRenderPending = false; this.renderFlowchart(this.rootData); });
        },

        // Opens the flowchart with this card's node (or the whole Kanban branch)
        // unfolded, its ancestors open and everything else folded.
        showKanbanCardInFlowchart(cardId) {
            this.syncKanbanFlow();
            const branch = this.findKanbanFlowRoot();
            if (!branch) { this.showNotification('Add a card first - the board shows up in the flowchart once it has cards.'); return; }
            let target = branch;
            if (cardId) {
                const find = (n) => {
                    if (n._kanban === cardId) return n;
                    for (const c of (n.children || [])) { const f = find(c); if (f) return f; }
                    return null;
                };
                target = find(branch) || branch;
            }
            const path = [];
            const walk = (n, trail) => {
                if (n === target) { path.push(...trail, n); return true; }
                return (n.children || []).some(c => walk(c, [...trail, n]));
            };
            walk(this.rootData, []);
            const keepOpen = new Set(path);
            const openAll = (n) => { n._collapsed = false; (n.children || []).forEach(openAll); };
            const fold = (n) => {
                if (n === target) { openAll(n); return; }
                if (keepOpen.has(n)) n._collapsed = false;
                else if ((n.children || []).some(c => !this.isPlaceholderNodeData(c))) n._collapsed = true;
                (n.children || []).forEach(fold);
            };
            fold(this.rootData);
            this.rootData._collapsed = false;
            const pop = document.getElementById('kanban-popup');
            if (pop) pop.remove();
            this.toggleKanbanMode(false, true);
            this.renderFlowchart(this.rootData);
            const d = d3.select('#flowchart').selectAll('g.node').data().find(x => x && x.data === target);
            if (d) {
                // Selected the usual way, so it gets the selection outline too.
                if (typeof this.selectNode === 'function') this.selectNode(d); else this.selectedNode = d;
                if (typeof this.refreshRadialButtons === 'function') this.refreshRadialButtons();
                const svg = d3.select('#flowchart svg');
                if (this._zoomBehavior && !svg.empty() && Number.isFinite(d.x)) {
                    const w = this.flowchartPanel.clientWidth, h = this.flowchartPanel.clientHeight;
                    const z = this.transform.k;
                    svg.transition().duration(350).call(this._zoomBehavior.transform, d3.zoomIdentity.translate(w / 2 - d.x * z, h / 3 - d.y * z).scale(z));
                }
            }
            this.autosave();
        },

        // ----- Popups -----
        kbPopup(title) {
            const old = document.getElementById('kanban-popup');
            if (old) old.remove();
            const pop = el('div', { id: 'kanban-popup', class: 'cs-popup kb-popup' });
            const body = el('div');
            const close = () => { pop.remove(); document.removeEventListener('keydown', esc, true); };
            const esc = (e) => { if (e.key === 'Escape' && pop.isConnected) { e.stopPropagation(); close(); } };
            document.addEventListener('keydown', esc, true);
            const footer = el('div', { class: 'cs-row', style: 'justify-content:flex-end; margin-top:12px;' });
            pop.append(el('div', { class: 'cs-title', text: title }), body, footer);
            document.body.append(pop);
            return { pop, body, footer, close };
        },

        openKanbanCard(id) {
            const card = this.kbCard(id);
            if (!card) return;
            this._kbSelected = id;
            const k = this.kanban;
            const p = this.kbPopup('Card');
            const row = (label, ...inputs) => el('div', null, el('label', { class: 'cs-label', text: label }), el('div', { class: 'cs-row' }, ...inputs));
            const title = el('input', { class: 'cs-input', type: 'text', value: card.title });
            const desc = el('textarea', { class: 'cs-input kb-desc', rows: '3', placeholder: 'Details, acceptance criteria, links...' });
            desc.value = card.desc;
            const rowName = (c) => { const r = k.rows.find(x => x.id === c.row); return r && this.kbMultiRow() ? `${r.name || 'Row'} › ` : ''; };
            const column = el('select', { class: 'cs-input' }, ...k.columns.map(c => el('option', { value: c.id, text: rowName(c) + c.name })));
            column.value = card.column;
            const people = el('datalist', { id: 'kb-people-list' }, ...this.kbAssignees().map(n => el('option', { value: n })));
            const who = el('input', { class: 'cs-input', type: 'text', value: card.assignee, placeholder: 'Who is doing it', list: 'kb-people-list' });
            const due = el('input', { class: 'cs-input', type: 'date', value: card.due });
            const blocked = el('input', { type: 'checkbox', checked: card.blocked });
            const reason = el('input', { class: 'cs-input', type: 'text', value: card.blockReason, placeholder: 'Waiting on...' });
            const issuer = el('input', { class: 'cs-input', type: 'text', value: card.issuer || '', placeholder: 'Optional - who asked for it', list: 'kb-people-list' });
            const purpose = el('textarea', { class: 'cs-input kb-desc', rows: '2', placeholder: 'Optional - what it is for' });
            purpose.value = card.purpose || '';
            const cats = el('datalist', { id: 'kb-cat-list' }, ...this.kbCategories().map(n => el('option', { value: n })));
            const category = el('input', { class: 'cs-input', type: 'text', value: card.category || '', placeholder: 'Pick one, or type a new one', list: 'kb-cat-list' });
            // Links: web addresses or file paths (shown as links in the card's notes).
            const links = (card.links || []).map(l => Object.assign({}, l));
            const linkBox = el('div', { class: 'kb-links' });
            const drawLinks = () => {
                linkBox.innerHTML = '';
                links.forEach((l, i) => {
                    linkBox.append(el('div', { class: 'kb-ck-item' },
                        (() => {
                            const nm = el('input', { class: 'cs-input', type: 'text', value: l.label, placeholder: 'Name (optional)' });
                            nm.addEventListener('input', () => { l.label = nm.value.trim(); });
                            return nm;
                        })(),
                        el('a', { class: 'kb-link-a', href: kbHref(l.url), target: '_blank', rel: 'noopener', title: kbShowUrl(l.url), onclick: (e) => kbOpenLink(e, l.url, this) }, kbLinkInner(l.url, kbShowUrl(l.url))),
                        el('button', { class: 'cs-btn kb-ck-del', type: 'button', text: '✕', title: 'Remove', onclick: () => { links.splice(i, 1); drawLinks(); } })));
                });
                const url = el('input', { class: 'cs-input', type: 'text', placeholder: 'https://..., C:\\folder\\file.pdf or paste a picture' });
                const label = el('input', { class: 'cs-input', type: 'text', placeholder: 'Name (optional)' });
                const add = () => { if (!url.value.trim()) return; links.push({ label: label.value.trim(), url: url.value.trim(), added: now() }); drawLinks(); };
                kbPastePic(url, this, (src, name) => { links.push({ label: label.value.trim() || name, url: src, added: now() }); drawLinks(); });
                [url, label].forEach(i => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }));
                linkBox.append(el('div', { class: 'cs-row' }, url, label, el('button', { class: 'cs-btn', type: 'button', text: '+ Link', onclick: add })));
            };
            drawLinks();

            // Labels: click to toggle; type a new one to add it.
            const chosen = new Set(card.labels);
            const chips = el('div', { class: 'kb-label-pick' });
            const drawChips = () => {
                chips.innerHTML = '';
                k.labels.forEach((l) => {
                    chips.append(el('button', { type: 'button', class: 'kb-chip kb-chip-btn' + (chosen.has(l.id) ? ' on' : ''), style: this.kbChipStyle(l), text: (chosen.has(l.id) ? '✓ ' : '') + l.name,
                        onclick: () => { if (chosen.has(l.id)) chosen.delete(l.id); else chosen.add(l.id); drawChips(); } }),
                        el('button', { type: 'button', class: 'kb-chip-x', text: '✎', title: `Rename the label "${l.name}"`,
                            onclick: async () => {
                                const v = await this.showNameDialog('Rename label', l.name, { plain: true });
                                if (v && this.kbRenameLabel(l.id, v)) drawChips();
                            } }),
                        el('button', { type: 'button', class: 'kb-chip-x', text: '✕', title: `Delete the label "${l.name}" from the board`,
                            onclick: async () => { if (await this.kbDeleteLabel(l.id)) { chosen.delete(l.id); drawChips(); } } }));
                });
            };
            drawChips();
            const newLabel = el('input', { class: 'cs-input', type: 'text', placeholder: 'New label, Enter to add' });
            newLabel.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                const l = this.kbLabelByName(newLabel.value, true);
                if (l) { chosen.add(l.id); newLabel.value = ''; drawChips(); }
            });

            // Checklist
            const list = card.checklist.map(c => Object.assign({}, c));
            const ckBox = el('div', { class: 'kb-ck' });
            const drawList = () => {
                ckBox.innerHTML = '';
                list.forEach((c, i) => {
                    const cb = el('input', { type: 'checkbox', checked: c.done });
                    cb.addEventListener('change', () => { c.done = cb.checked; drawList(); });
                    const tx = el('input', { class: 'cs-input kb-ck-text' + (c.done ? ' done' : ''), type: 'text', value: c.text });
                    tx.addEventListener('input', () => { c.text = tx.value; });
                    ckBox.append(el('div', { class: 'kb-ck-item' }, cb, tx,
                        el('button', { class: 'cs-btn kb-ck-del', type: 'button', text: '✕', title: 'Remove', onclick: () => { list.splice(i, 1); drawList(); } })));
                });
                const add = el('input', { class: 'cs-input', type: 'text', placeholder: '+ Add an item, Enter' });
                add.addEventListener('keydown', (e) => {
                    if (e.key !== 'Enter' || !add.value.trim()) return;
                    e.preventDefault();
                    const typed = add.value.trim();
                    add.value = '';
                    list.push({ id: uid('ck'), text: typed, done: false });
                    drawList();
                    const again = ckBox.querySelector('input[placeholder^="+ Add"]');
                    if (again) again.focus();
                });
                add.addEventListener('blur', () => {
                    const typed = add.value.trim();
                    add.value = '';
                    if (!typed) return;
                    list.push({ id: uid('ck'), text: typed, done: false });
                    afterClick(drawList);
                });
                ckBox.append(add);
            };
            drawList();

            const age = days(now() - (card.moved || card.created));
            const facts = [`Added${card.createdBy ? ` by ${card.createdBy}` : ''} ${new Date(card.created).toLocaleDateString()}`, `${fmtDays(age)} in this column`];
            if (card.finished && card.started) facts.push(`cycle time ${fmtDays(days(card.finished - card.started))}`);
            if (card.finished) facts.push(`lead time ${fmtDays(days(card.finished - card.created))}`);

            p.body.append(
                row('Title', title),
                row('Description', desc),
                el('div', { class: 'kb-two' }, row('Column', column), row('Assignee', who, people)),
                el('div', { class: 'kb-two' }, row('Due', due), el('div', null, el('label', { class: 'cs-label' }, blocked, ' Blocked'), reason)),
                el('div', { class: 'kb-two' }, row('Issued by', issuer), row('Category', category, cats)),
                row('Purpose', purpose),
                el('div', null, el('label', { class: 'cs-label', text: 'Links and files' }), linkBox),
                el('div', null, el('label', { class: 'cs-label', text: 'Labels' }), chips, el('div', { class: 'cs-row' }, newLabel)),
                el('div', null, el('label', { class: 'cs-label', text: 'Checklist' }), ckBox),
                el('p', { class: 'cs-muted cs-small kb-facts', text: facts.join(' · ') }));

            const save = () => {
                card.title = title.value.trim() || card.title;
                card.desc = desc.value;
                card.assignee = who.value.trim();
                card.due = due.value;
                card.blocked = blocked.checked;
                card.blockReason = reason.value.trim();
                card.issuer = issuer.value.trim();
                card.purpose = purpose.value.trim();
                card.category = category.value.trim();
                card.links = links;
                card.labels = k.labels.filter(l => chosen.has(l.id)).map(l => l.id);
                card.checklist = list.filter(c => c.text.trim());
                p.close();
                if (column.value !== card.column) this.kbMoveCard(card.id, column.value, null);
                else this.kanbanChanged();
            };
            title.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
            p.footer.append(
                el('button', { class: 'cs-btn kb-danger', type: 'button', text: '🗑 Delete', onclick: () => { p.close(); this._kbSelected = card.id; this.deleteKanbanSelected(); } }),
                el('button', { class: 'cs-btn', type: 'button', text: '🗄 Archive', title: 'Take it off the board; everything is kept', onclick: () => { save(); this.archiveKanbanCard(card.id); } }),
                el('span', { class: 'kb-spacer' }),
                el('button', { class: 'cs-btn', type: 'button', title: 'Show this card in the flowchart', onclick: () => { save(); this.showKanbanCardInFlowchart(card.id); } }, window.viewIconEl('flow')),
                typeof this.vmCardMatrix === 'function' ? el('button', { class: 'cs-btn', type: 'button', title: 'Save, then open this card\'s morph matrix (its checklist items are the rows)', onclick: () => { save(); this.vmCardMatrix(card.id); } }, window.viewIconEl('morph')) : null,
                el('button', { class: 'cs-btn', type: 'button', text: '📝 Notes', title: 'Save, then open the notes for this card', onclick: () => { save(); this.openKbCardNotes(card.id, { focus: true }); } }),
                el('button', { class: 'cs-btn', type: 'button', text: 'Cancel', onclick: p.close }),
                el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Save', onclick: save }));
            this.renderKanbanBoard(this.kbScrollState());
            setTimeout(() => title.focus(), 30);
        },

        addKanbanColumn(rowId) {
            const k = this.kanban;
            const row = rowId || (this.kbRows()[0] || {}).id;
            const col = { id: uid('kc'), row, name: 'New column', wip: 0, policy: '' };
            // Before the row's "done", so done stays last.
            const rowCols = this.kbRowCols(row);
            const anchor = rowCols.length > 1 ? rowCols[rowCols.length - 1] : null;
            if (anchor) k.columns.splice(k.columns.indexOf(anchor), 0, col);
            else k.columns.splice(rowCols.length ? k.columns.indexOf(rowCols[0]) + 1 : k.columns.length, 0, col);
            this.kanbanChanged();
            this.openKanbanColumn(col.id);
        },

        async addKanbanRow() {
            const k = this.kanban;
            const name = await this.showNameDialog('Name the new row', '', { plain: true, placeholder: 'e.g. Manufacturing' });
            if (!name) return;
            // Name the first row too, so both have a heading.
            if (k.rows.length === 1 && !k.rows[0].name) {
                const first = await this.showNameDialog('Name the existing row', 'Main', { plain: true });
                k.rows[0].name = first || 'Main';
            }
            const row = { id: uid('kr'), name };
            k.rows.push(row);
            TEMPLATES.basic.columns.forEach(([cn, wip, policy]) => k.columns.push({ id: uid('kc'), row: row.id, name: cn, wip: wip || 0, policy: policy || '' }));
            this.kanbanChanged();
            this.showNotification(`Added row "${name}" - ⋯ on its columns renames them, + adds more.`, 4000);
        },

        openKanbanRow(rowId) {
            const k = this.kanban;
            const row = k.rows.find(r => r.id === rowId);
            if (!row) return;
            const i = k.rows.indexOf(row);
            const p = this.kbPopup(`Row: ${row.name || 'Row'}`);
            const name = el('input', { class: 'cs-input', type: 'text', value: row.name });
            p.body.append(el('label', { class: 'cs-label', text: 'Name' }), el('div', { class: 'cs-row' }, name),
                el('p', { class: 'cs-muted cs-small', text: 'Each row has its own columns; in the flowchart the row is the parent of its column nodes.' }));
            const regroup = () => {
                const order = new Map(k.rows.map((r, j) => [r.id, j]));
                k.columns.sort((a, b) => order.get(a.row) - order.get(b.row));
            };
            const save = () => { row.name = name.value.trim() || row.name; p.close(); this.kanbanChanged(); };
            const shift = (d) => {
                const j = i + d;
                if (j < 0 || j >= k.rows.length) return;
                k.rows.splice(i, 1);
                k.rows.splice(j, 0, row);
                regroup();
                p.close();
                this.kanbanChanged();
            };
            const remove = async () => {
                if (k.rows.length <= 1) { this.showNotification('A board needs at least one row.'); return; }
                const other = k.rows[i > 0 ? 0 : 1];
                const to = this.kbRowCols(other.id)[0];
                const cards = this.kbCards().filter(c => this.kbColumn(c.column).row === row.id);
                if (!(await this.showConfirmDialog(`Delete the row "${row.name || 'Row'}" and its columns?${cards.length ? ` Its ${cards.length} card${cards.length === 1 ? '' : 's'} move to "${to.name}" in "${other.name || 'Row'}".` : ''}`))) return;
                cards.forEach((c) => { c.column = to.id; c.moved = now(); c.finished = null; });
                k.columns = k.columns.filter(c => c.row !== row.id);
                k.rows.splice(i, 1);
                p.close();
                this.kanbanChanged();
            };
            name.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
            p.footer.append(
                el('button', { class: 'cs-btn', type: 'button', text: '▲', title: 'Move up', disabled: i === 0, onclick: () => shift(-1) }),
                el('button', { class: 'cs-btn', type: 'button', text: '▼', title: 'Move down', disabled: i === k.rows.length - 1, onclick: () => shift(1) }),
                el('button', { class: 'cs-btn kb-danger', type: 'button', text: '🗑', title: 'Delete row', onclick: remove }),
                el('span', { class: 'kb-spacer' }),
                el('button', { class: 'cs-btn', type: 'button', text: 'Cancel', onclick: p.close }),
                el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Save', onclick: save }));
            setTimeout(() => { name.focus(); name.select(); }, 30);
        },

        openKanbanColumn(id) {
            const k = this.kanban;
            const col = this.kbColumn(id);
            if (!col) return;
            const i = this.kbColIndex(id);
            const rowCols = this.kbRowCols(col.row);
            const ri = rowCols.indexOf(col);
            const p = this.kbPopup(`Column: ${col.name}`);
            const name = el('input', { class: 'cs-input', type: 'text', value: col.name });
            const wip = el('input', { class: 'cs-input', type: 'number', min: '0', step: '1', value: String(col.wip || 0) });
            const policy = el('textarea', { class: 'cs-input', rows: '2', placeholder: 'e.g. Ready to move on when it has been reviewed' });
            policy.value = col.policy;
            const sortOld = el('input', { type: 'checkbox', checked: col.sort === 'oldest' });
            p.body.append(
                el('label', { class: 'cs-label', text: 'Name' }), el('div', { class: 'cs-row' }, name),
                el('label', { class: 'cs-label', text: 'WIP limit (0 = none)' }), el('div', { class: 'cs-row' }, wip),
                el('p', { class: 'cs-muted cs-small', text: 'How many cards this column should hold at once. Going over is allowed, but the column turns red - finish work before starting more.' }),
                el('label', { class: 'cs-label', text: 'Policy' }), el('div', { class: 'cs-row' }, policy),
                el('label', { class: 'cs-label' }, sortOld, ' Oldest cards first'),
                el('p', { class: 'cs-muted cs-small', text: 'When is a card ready to move here, or done here? Shown under the column name. The last column counts as done.' }));
            const save = () => {
                col.name = name.value.trim() || col.name;
                col.wip = Math.max(0, Math.round(+wip.value || 0));
                col.policy = policy.value.trim();
                col.sort = sortOld.checked ? 'oldest' : '';
                p.close();
                this.kanbanChanged();
            };
            // Moves within its row.
            const shift = (d) => {
                const other = rowCols[ri + d];
                if (!other) return;
                const j = k.columns.indexOf(other);
                k.columns[i] = other;
                k.columns[j] = col;
                p.close();
                this.kanbanChanged();
            };
            const remove = async () => {
                if (rowCols.length <= 1) { this.showNotification(k.rows.length > 1 ? 'A row needs at least one column - delete the row instead (⋯ next to its name).' : 'A board needs at least one column.'); return; }
                const cards = this.kbCards().filter(c => c.column === col.id);
                const to = rowCols[ri > 0 ? ri - 1 : 1];
                if (cards.length && !(await this.showConfirmDialog(`Delete "${col.name}"? Its ${cards.length} card${cards.length === 1 ? '' : 's'} move to "${to.name}".`))) return;
                cards.forEach((c) => { c.column = to.id; c.moved = now(); });
                k.columns.splice(i, 1);
                p.close();
                this.kanbanChanged();
                k.cards.forEach((c) => { c.finished = this.kbIsDone(c) ? (c.finished || now()) : null; });
            };
            name.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
            p.footer.append(
                el('button', { class: 'cs-btn', type: 'button', text: '◀', title: 'Move left', disabled: ri === 0, onclick: () => shift(-1) }),
                el('button', { class: 'cs-btn', type: 'button', text: '▶', title: 'Move right', disabled: ri === rowCols.length - 1, onclick: () => shift(1) }),
                el('button', { class: 'cs-btn kb-danger', type: 'button', text: '🗑', title: 'Delete column', onclick: remove }),
                el('span', { class: 'kb-spacer' }),
                el('button', { class: 'cs-btn', type: 'button', text: 'Cancel', onclick: p.close }),
                el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Save', onclick: save }));
            setTimeout(() => { name.focus(); name.select(); }, 30);
        },

        openKanbanPeople() {
            const p = this.kbPopup('Show cards for');
            this.kbAssignees().forEach((n) => {
                const cb = el('input', { type: 'checkbox', checked: this._kbPeople.has(n) });
                cb.addEventListener('change', () => { if (cb.checked) this._kbPeople.add(n); else this._kbPeople.delete(n); this.renderKanban(); });
                p.body.append(el('label', { class: 'kb-person-row' }, cb, avatar(n, 'sm'), el('span', { text: n })));
            });
            p.footer.append(el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Done', onclick: p.close }));
        },

        openKanbanBoardMenu() {
            const k = this.kanban;
            const p = this.kbPopup('Board');
            const me = el('input', { class: 'cs-input', type: 'text', maxlength: '80', value: this.kbMyName(), placeholder: 'Your name' });
            me.addEventListener('change', () => { if (me.value.trim()) localStorage.setItem('flowchart-guest-name', me.value.trim()); });
            p.body.append(el('label', { class: 'cs-label', text: 'Your name' }), el('div', { class: 'cs-row' }, me),
                el('p', { class: 'cs-muted cs-small', text: 'Cards you add are marked with it. On a shared flowchart they are also assigned to you, so they show under your name.' }));
            p.body.append(el('label', { class: 'cs-label', text: 'Add cards' }));
            if (this.gantt && this.gantt.tasks && this.gantt.tasks.length) {
                p.body.append(el('button', { class: 'kb-template wide', type: 'button', onclick: () => { p.close(); this.importKanbanFromGantt(); } },
                    el('b', { text: '📅 From the Gantt chart' }), el('span', { text: 'A card for each task.' })));
            }
            p.body.append(el('button', { class: 'kb-template wide', type: 'button', onclick: () => { p.close(); this.importKanbanFromFlowchart(); } },
                window.flowIconLabel(el('b'), 'From the flowchart'), el('span', { text: 'A card for each end node not already on the board.' })));
            p.body.append(el('label', { class: 'cs-label', text: 'Start over from a template (replaces the board)' }));
            Object.entries(TEMPLATES).forEach(([key, tpl]) => {
                p.body.append(el('button', { class: 'kb-template wide', type: 'button', onclick: async () => { if (await this.applyKanbanTemplate(key)) p.close(); } },
                    el('b', { text: tpl.name }), el('span', { text: tpl.desc })));
            });
            p.footer.append(el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Close', onclick: p.close }));
        },

        // Kanban metrics: WIP, throughput, lead and cycle time, how long cards
        // sit in each column.
        openKanbanInsights() {
            const k = this.kanban;
            const cards = this.kbCards();
            const cols = k.columns;
            const t = now();
            const done = cards.filter(c => this.kbIsDone(c) && c.finished);
            const recent = done.filter(c => t - c.finished < 90 * DAY);
            const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
            const lead = avg(recent.map(c => days(c.finished - c.created)));
            const cycle = avg(recent.filter(c => c.started).map(c => days(c.finished - c.started)));
            const wip = cards.filter(c => { const i = this.kbColPos(c.column); return i > 0 && !this.kbIsDone(c); }).length;
            const week = done.filter(c => t - c.finished < 7 * DAY).length;
            const month = done.filter(c => t - c.finished < 30 * DAY).length;
            const blocked = cards.filter(c => c.blocked && !this.kbIsDone(c)).length;
            const p = this.kbPopup('📈 Insights');
            p.pop.classList.add('wide');
            const stat = (n, label, hint) => el('div', { class: 'kb-stat', title: hint || '' }, el('b', { text: String(n) }), el('span', { text: label }));
            p.body.append(el('div', { class: 'kb-stats' },
                stat(wip, 'in progress', 'Cards past the first column and not done'),
                stat(week, 'done this week', 'Throughput, last 7 days'),
                stat(month, 'done in 30 days', 'Throughput, last 30 days'),
                stat(fmtDays(cycle), 'avg cycle time', 'Started -> done, cards finished in the last 90 days'),
                stat(fmtDays(lead), 'avg lead time', 'Created -> done, cards finished in the last 90 days'),
                stat(blocked, 'blocked', 'Blocked cards not yet done')));
            const max = Math.max(1, ...cols.map(c => cards.filter(x => x.column === c.id).length), ...cols.map(c => c.wip || 0));
            const table = el('div', { class: 'kb-flow' });
            cols.forEach((col, i) => {
                const here = cards.filter(c => c.column === col.id);
                const isDone = this.kbColIsDone(col);
                const ages = here.map(c => days(t - (c.moved || c.created)));
                const oldest = here.reduce((o, c) => (!o || (c.moved || c.created) < (o.moved || o.created) ? c : o), null);
                const over = col.wip && here.length > col.wip;
                table.append(el('div', { class: 'kb-flow-row' },
                    el('div', { class: 'kb-flow-name', text: col.name }),
                    el('div', { class: 'kb-flow-bar' },
                        el('div', { class: 'kb-flow-fill' + (over ? ' over' : '') + (isDone ? ' done' : ''), style: `width:${(here.length / max) * 100}%` }),
                        col.wip ? el('div', { class: 'kb-flow-wip', style: `left:${(col.wip / max) * 100}%`, title: `WIP limit ${col.wip}` }) : null),
                    el('div', { class: 'kb-flow-num', text: col.wip ? `${here.length} / ${col.wip}` : String(here.length) }),
                    el('div', { class: 'kb-flow-age', text: isDone || !here.length ? '' : `avg ${fmtDays(avg(ages))} here` + (oldest ? `, oldest "${oldest.title.length > 28 ? oldest.title.slice(0, 27) + '…' : oldest.title}"` : '') })));
            });
            p.body.append(el('label', { class: 'cs-label', text: 'Cards per column (the line is the WIP limit)' }), table);
            // Where work waits longest - the bottleneck to look at first.
            const waits = cols.filter(col => !this.kbColIsDone(col)).map((col) => {
                const here = cards.filter(c => c.column === col.id);
                return { col, age: avg(here.map(c => days(t - (c.moved || c.created)))), n: here.length };
            }).filter(w => w.n && this.kbColPos(w.col.id) > 0).sort((a, b) => b.age - a.age);
            if (waits.length) {
                p.body.append(el('p', { class: 'cs-muted cs-small', text: `Cards wait longest in "${waits[0].col.name}" (${fmtDays(waits[0].age)} on average) - a likely bottleneck.` }));
            }
            if (!recent.length) p.body.append(el('p', { class: 'cs-muted cs-small', text: 'Lead and cycle times appear once cards reach the last column.' }));
            p.footer.append(el('button', { class: 'cs-btn cs-primary', type: 'button', text: 'Close', onclick: p.close }));
        }
    };

    Object.assign(FlowchartViewer.prototype, methods);

    // Set up alongside the Gantt view (the app calls setupGantt from its constructor).
    const origSetupGantt = FlowchartViewer.prototype.setupGantt;
    FlowchartViewer.prototype.setupGantt = function (...args) {
        const r = origSetupGantt ? origSetupGantt.apply(this, args) : undefined;
        window.__flowchartApp = this;
        this.setupKanban();
        return r;
    };

    // A card's node moved under another column (or under something in one): the
    // card moves there as if dragged on the board, so its own chart and
    // checklist for that column come out (or start fresh). Ctrl+Z puts it back.
    const origMoveNode = FlowchartViewer.prototype.moveNodeTo;
    if (origMoveNode) {
        FlowchartViewer.prototype.moveNodeTo = function (movingD, newParentD, ...rest) {
            const id = movingD && movingD.data && movingD.data._kanban;
            const card = id && this.kanban && !this._critView ? this.kbCard(id) : null;
            if (card && newParentD && !movingD.descendants().includes(newParentD)) {
                let col = null;
                for (let a = newParentD; a; a = a.parent) {
                    const k = a.data && a.data._kanban;
                    if (k && k.startsWith('col:')) { col = this.kbColumn(k.slice(4)); break; }
                }
                if (col && col.id !== card.column) {
                    const node = movingD.data;
                    if (node._kbColView) this.kbColViewOff(node);
                    this.pushUndo();
                    const top = this.undoStack[this.undoStack.length - 1];
                    if (top) top.kbMove = { id: card.id, from: card.column, to: col.id };
                    // Dropped on a group in that column: it goes into the group.
                    const g = newParentD.data;
                    if (!g._kanban && g._id) {
                        if (!node._colParent || typeof node._colParent !== 'object') node._colParent = {};
                        node._colParent[col.id] = g._id;
                    }
                    this.kbMoveCard(card.id, col.id, null);
                    this.renderFlowchart(this.rootData);
                    this.hideNodeEditPopup(false);
                    this.showNotification(`Moved "${card.title}" to "${col.name}".`);
                    const d = this.findRenderedNode(this.kbFindNode(card.id));
                    if (d) this.centerNodeOnMobile(d, () => {});
                    return undefined;
                }
            }
            return origMoveNode.call(this, movingD, newParentD, ...rest);
        };
    }

    // The card notes' pill in the notes' tab row: always there once the board
    // has cards.
    const origTabBar = FlowchartViewer.prototype.buildNotesTabBar;
    if (origTabBar) {
        FlowchartViewer.prototype.buildNotesTabBar = function (...args) {
            const bar = origTabBar.apply(this, args);
            if (!this.kanban || !this.kbCards().length) return bar;
            const on = this._activeNotesScope === 'chart' && !!this.kanban.cardTabId && this.getActiveNotesTabId('chart') === this.kanban.cardTabId;
            const card = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
            const pill = el('div', { class: 'matrix-tab kb-card-tab' + (on ? ' active' : ''), title: 'Card notes: the selected card\'s notes for each column' },
                el('span', { class: 'matrix-tab-label', text: `${CARD_EMOJI} ${card ? card.title : 'Card notes'}` }));
            pill.addEventListener('click', () => this.openKanbanNotes(null));
            bar.prepend(pill);
            return bar;
        };
    }

    // In a card's notes the checklist button makes two kinds: the card's own
    // checklist (on the card and in the flowchart) or one for the notes only.
    const origToolbar = FlowchartViewer.prototype.buildNotesToolbar;
    if (origToolbar) {
        FlowchartViewer.prototype.buildNotesToolbar = function (...args) {
            const row = origToolbar.apply(this, args);
            const plain = row.querySelector('.nt-checklist');
            if (plain) {
                const b = el('button', { class: 'notes-toolbar-btn notes-icon-btn nt-card-check', type: 'button', title: 'Card checklist - these lines go on the card and in the flowchart', 'aria-label': 'Card checklist' });
                b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 12l3.5 3.5L17 9"/></svg>';
                b.addEventListener('click', () => this.kbToggleCardCheck());
                plain.before(b);
                plain.classList.add('kb-plain-check');
                plain.dataset.title = plain.title;
            }
            // Assumption: in a card's notes under a column, the line becomes an
            // assumption item of the card; anywhere else, an "Assumption:" bullet.
            const ab = el('button', { class: 'notes-toolbar-btn nt-assumption', type: 'button', text: 'A!', title: 'Assumption - in a card\'s notes: an assumption checklist item (and node in the flowchart); elsewhere an "Assumption:" bullet', style: 'color:#e75480; font-weight:bold;' });
            ab.addEventListener('mousedown', e => e.preventDefault());
            ab.addEventListener('click', () => this.kbNotesAssumption());
            // Before the undo / redo group, which stays last.
            row.insertBefore(ab, row.querySelector('.notes-toolbar-tail'));
            return row;
        };
    }
    const origShowEditor = FlowchartViewer.prototype.showEmbeddedEditor;
    if (origShowEditor) {
        FlowchartViewer.prototype.showEmbeddedEditor = function (scope, tabId, ...rest) {
            const on = scope === 'chart' && !!this.kanban && !!this.kanban.cardTabId && tabId === this.kanban.cardTabId;
            document.body.classList.toggle('kb-card-notes', on);
            document.querySelectorAll('.kb-plain-check').forEach((b) => { b.title = on ? 'Plain checklist - stays in the notes only' : (b.dataset.title || b.title); });
            return origShowEditor.call(this, scope, tabId, ...rest);
        };
    }

    // Opening the Gantt chart leaves the board.
    const origToggleGantt = FlowchartViewer.prototype.toggleGanttMode;
    if (origToggleGantt) {
        FlowchartViewer.prototype.toggleGanttMode = function (on, ...rest) {
            const want = on === undefined ? !this._ganttMode : !!on;
            if (want && this._kanbanMode) this.toggleKanbanMode(false, true);
            return origToggleGantt.call(this, on, ...rest);
        };
    }

    // Every redraw of the flowchart: edits in the Kanban branch go to the board,
    // and checklist items' nodes get their tick boxes.
    const origRenderFlow = FlowchartViewer.prototype.renderFlowchart;
    FlowchartViewer.prototype.renderFlowchart = function (...args) {
        // Criteria edited under a card go to the list; then every card's
        // Criteria node follows the list (edited there, in the global criteria
        // or under another card).
        if (args[0] && args[0] === this.rootData && !this._critView && !this._bakPreview) {
            try { if (this.kbDropCritItems()) this._kbCritItemsChanged = true; } catch (e) { console.error('Criteria checklist items:', e); }
            try { this.kbCardCritPull(); this.kbCardCritPush(); } catch (e) { console.error('Card criteria:', e); }
            this.kbCritNotesSoon();
        }
        const r = origRenderFlow.apply(this, args);
        // Items made (or renamed) from the card's criteria: onto the board.
        if (this._kbCritItemsChanged) {
            this._kbCritItemsChanged = false;
            setTimeout(() => {
                try {
                    // The card's notes first, so their old item names aren't read back over the new.
                    const shown = this._kbCardTabFor && this.kbCard(this._kbCardTabFor);
                    if (shown && this.kbCardTab(false)) this.writeKbCardTab(shown);
                    this.kanbanChanged();
                } catch (e) { console.error('Card criteria items:', e); }
            }, 0);
        }
        try { this.paintKanbanItemBoxes(); } catch (e) { /* drawn next time */ }
        // A card showing its column history: everything outside it is dimmed.
        try {
            const hosts = new Set(this.kanban && !this._critView ? this.kbColViewHosts() : []);
            if (hosts.size && typeof d3 !== 'undefined') {
                const inside = (d) => { for (let a = d; a; a = a.parent) if (a.data && hosts.has(a.data)) return true; return false; };
                d3.selectAll('#flowchart g.node').style('opacity', d => (d && d.data && !inside(d) ? 0.22 : null));
                d3.selectAll('#flowchart .link').style('opacity', d => (d && d.target && !inside(d.source) ? 0.22 : null));
            }
        } catch (e) { /* drawn next time */ }
        try { this.paintNodeLinkBadges(); } catch (e) { /* drawn next time */ }
        if ((!this._kanbanMode || this._splitFlow) && !this._critView && this.kanban) {
            try { this.pullKanbanFlowEdits(); } catch (e) { console.error('Kanban branch edits:', e); }
        }
        return r;
    };

    // A different flowchart opened (or this one updated from elsewhere).
    const origLoad = FlowchartViewer.prototype.loadFlowchartFromList;
    FlowchartViewer.prototype.loadFlowchartFromList = function (...args) {
        const before = this.currentSlotIndex;
        const r = origLoad.apply(this, args);
        if (before !== this.currentSlotIndex) {
            this._kbSelected = null;
            this.resetKanbanHistory();
        } else {
            this._kbLastSnap = this.kanbanSnapshot();
        }
        try { this.kbRetireNotes(); } catch (e) { console.error('Kanban notes:', e); }
        if (before !== this.currentSlotIndex) this._kbCardTabFor = null;
        try { if (this.kanban) this.kbFindCardTabCard(); } catch (e) { console.error('Card notes:', e); }
        try { if (this.kbDedupeAllNotes()) { const sc = this._kbCardTabFor && this.kbCard && this.kbCard(this._kbCardTabFor); if (sc) this.writeKbCardTab(sc); this.autosave(); } } catch (e) { console.error('Duplicate ideas:', e); }
        // The flowchart branch is brought up to date (names and layout as this
        // version draws them).
        if (this.kanban && this.kanban.cards.length) { try { this.syncKanbanFlow(); } catch (e) { console.error('Kanban branch:', e); } }
        // Every card's Criteria node starts folded when a flowchart is opened (once
        // per flowchart per visit - not again when it's updated from elsewhere).
        try {
            if (!this._kbCritFolded) this._kbCritFolded = new Set();
            if (this.kanban && !this._kbCritFolded.has(this.currentSlotIndex)) {
                this._kbCritFolded.add(this.currentSlotIndex);
                let folded = 0;
                this.kbCardCritGroups().forEach(({ g }) => { if (!g._collapsed) { g._collapsed = true; folded++; } });
                if (folded && this.rootData && !this._critView) this.renderFlowchart(this.rootData);
            }
        } catch (e) { console.error('Folding card criteria:', e); }
        this._kbCardSigs = null;
        if (this.kanban) { this.kbStampCards(true); this.kbShareNewLinks(true); }
        try { this.kbShowCardTab(); } catch (e) { /* drawn with the notes */ }
        if (this._kanbanMode) this.renderKanban();
        return r;
    };

    // Headings renamed in the Kanban notes rename their card / column.
    const origNotesSave = FlowchartViewer.prototype.scheduleNotesAutosave;
    if (origNotesSave) {
        FlowchartViewer.prototype.scheduleNotesAutosave = function (...args) {
            const r = origNotesSave.apply(this, args);
            if (this.kanban && this.kanban.notesTabId) {
                clearTimeout(this._kbNotesPullTimer);
                this._kbNotesPullTimer = setTimeout(() => this.pullKanbanNotesEdits(), 700);
            }
            if (this.kanban && this.kanban.cardTabId && this._kbCardTabFor) {
                clearTimeout(this._kbCardPullTimer);
                this._kbCardPullTimer = setTimeout(() => this.pullKbCardTabEdits(), 700);
            }
            return r;
        };
    }

    // A column or card node selected in the flowchart while the Kanban notes
    // are open goes to its heading there (a checklist item: its card). The
    // keyboard stays with the flowchart.
    const origSelectNode = FlowchartViewer.prototype.selectNode;
    if (origSelectNode) {
        FlowchartViewer.prototype.selectNode = function (d, ...rest) {
            const r = origSelectNode.call(this, d, ...rest);
            try {
                let n = d && d.data;
                let id = n && n._kanban;
                for (let up = d; id && /^(ck|bl):/.test(id) && up.parent && up.parent.data; ) { up = up.parent; id = up.data._kanban; }
                if (id && id !== 'root' && this.kanban && this.notesPanelShowing()) {
                    if (this.kbCard(id)) {
                        this.openKbCardNotes(id);
                    }
                }
            } catch (e) { /* the notes aren't ready - nothing to jump to */ }
            return r;
        };
    }

    const origNew = FlowchartViewer.prototype.createNewFlowchart;
    FlowchartViewer.prototype.createNewFlowchart = function (...args) {
        const r = origNew.apply(this, args);
        this._kbSelected = null;
        this.resetKanbanHistory();
        if (this._kanbanMode) this.renderKanban();
        return r;
    };

    // Undo / redo (buttons, Ctrl+Z, Ctrl+Shift+Z) act on the board while it shows.
    const origUndo = FlowchartViewer.prototype.undo;
    const origRedo = FlowchartViewer.prototype.redo;
    const origButtons = FlowchartViewer.prototype.updateUndoRedoButtons;
    // A card node's move to another column is one step: the tree and the card
    // go back (or forward) together.
    const withMove = (app, stack, other, run, pick) => {
        const move = app[stack].length ? app[stack][app[stack].length - 1].kbMove : null;
        const r = run();
        if (move) {
            const back = app[other][app[other].length - 1];
            if (back) back.kbMove = move;
            const card = app.kbCard(move.id);
            const [was, to] = pick === 'undo' ? [move.to, move.from] : [move.from, move.to];
            if (card && card.column === was && app.kbColumn(to)) app.kbMoveCard(card.id, to, null);
        }
        return r;
    };
    // Every flowchart undo step keeps the board too. An edit in the Kanban
    // branch (a checklist item deleted, its children promoted...) changes the
    // board as soon as the chart redraws; undoing only the tree brought the
    // nodes back for a moment, then the board - still without the item's
    // bullets - took them away again on the next redraw.
    const origPushUndo = FlowchartViewer.prototype.pushUndo;
    FlowchartViewer.prototype.pushUndo = function (...args) {
        const r = origPushUndo.apply(this, args);
        const top = this.undoStack[this.undoStack.length - 1];
        if (top && this.kanban) { try { top.kb = this.kanbanSnapshot(); } catch (e) { /* tree only */ } }
        return r;
    };
    // The board as saved in a step, put in place before the tree's redraw (so
    // that redraw finds the two in step), the board's views after it.
    const withBoard = (app, stack, other, run) => {
        const step = app[stack].length ? app[stack][app[stack].length - 1] : null;
        const want = step && step.kb;
        let now = null;
        try { now = app.kanban ? app.kanbanSnapshot() : null; } catch (e) { now = null; }
        const swap = !!want && want !== now;
        if (swap) {
            const data = JSON.parse(want);
            const old = app.kanban || {};
            app.kanban = data ? app.sanitizeKanban(Object.assign(data, { groupBy: old.groupBy, notesTabId: old.notesTabId, noteTitles: old.noteTitles, noteCols: old.noteCols, cardTabId: old.cardTabId, notesRetired: old.notesRetired })) : null;
            if (app._kbSelected && !app.kbCard(app._kbSelected)) app._kbSelected = null;
            app._kbLastSnap = want;
        }
        const r = run();
        // The step this one became on the other stack keeps the board as it was.
        const back = app[other][app[other].length - 1];
        if (back && now) back.kb = now;
        if (swap) {
            try { app.renderKanban(); } catch (e) { /* drawn next time */ }
            try { app.syncKanbanNotes(); } catch (e) { /* drawn next time */ }
            try { app.syncKanbanFlow(); } catch (e) { /* drawn next time */ }
            try {
                const shown = app._kbCardTabFor && app.kbCard(app._kbCardTabFor);
                if (shown) app.writeKbCardTab(shown);
            } catch (e) { /* drawn next time */ }
            app.autosave();
        }
        return r;
    };
    // Delete keeping its children, in the Kanban branch.
    // - A checklist item: it comes off the card, and each bullet under it
    //   becomes a checklist item of its own (what was under the bullet its note).
    // - The nodes built from the card's criteria (the Criteria node, a
    //   criterion, an item's copy under one) and a column-history node: not
    //   theirs to give away (they're made again from the list) - not done.
    const origDelPromote = FlowchartViewer.prototype.deleteNodeAndPromoteChildren;
    FlowchartViewer.prototype.deleteNodeAndPromoteChildren = function (d, ...rest) {
        const x = d && d.data;
        if (x && (x._cardCritG || x._cardCrit || x._cardCritL || x._ccItem || x._colViewId)) {
            this.showNotification(x._ccItem ? 'This is a copy of a checklist item: delete it on the card (or its own node) instead.' : 'This node is made from the card\'s criteria - it can\'t be deleted keeping its children.');
            return undefined;
        }
        const ck = x && typeof x._kanban === 'string' && x._kanban.startsWith('ck:') ? x._kanban.slice(3) : null;
        const card = ck && d.parent && d.parent.data && typeof d.parent.data._kanban === 'string' ? this.kbCard(d.parent.data._kanban) : null;
        if (!card) return origDelPromote.call(this, d, ...rest);
        const kids = (x._critOn && Array.isArray(x._critSaved) ? x._critSaved : x._kbColView && Array.isArray(x._kbColSaved) ? x._kbColSaved : (x.children || []))
            .filter(c => c && !this.isPlaceholderNodeData(c));
        // One undo step, taken before anything changes (with the board).
        this.pushUndo();
        const own = Object.prototype.hasOwnProperty.call(this, 'pushUndo');
        this.pushUndo = () => {};
        let r;
        let at = -1;
        let had = new Set();
        try {
            // Untagged, they're new nodes under the card: new checklist items,
            // and what's under each the new item's note (pullKanbanFlowEdits).
            const untag = (n) => { if (!n || typeof n !== 'object') return; delete n._kanban; delete n._kbBl; (n.children || []).forEach(untag); };
            kids.forEach(untag);
            at = card.checklist.findIndex(i => i.id === ck);
            had = new Set(card.checklist.map(i => i.id));
            card.checklist = card.checklist.filter(i => i.id !== ck);
            r = origDelPromote.call(this, d, ...rest);
        } finally {
            if (!own) delete this.pushUndo;
        }
        this.kanbanChanged();
        // The new items where the old one was (on the card and in the flowchart).
        const c2 = this.kbCard(card.id);
        if (c2 && at >= 0) {
            const added = c2.checklist.filter(i => !had.has(i.id));
            if (added.length) {
                c2.checklist = c2.checklist.filter(i => had.has(i.id));
                c2.checklist.splice(Math.min(at, c2.checklist.length), 0, ...added);
                this.kanbanChanged();
            }
        }
        // A second pass: the new items' notes from what's under them.
        try { this.renderFlowchart(this.rootData); } catch (e) { /* drawn next time */ }
        return r;
    };

    // A checklist item's node deleted in the flowchart (alone or with a branch
    // holding it): the item comes off its card too, so the board, the card's
    // notes and its morph / Pugh matrix all lose it. (Deleting the card's own
    // node is left to the board's own handling.) One undo step: the board is
    // snapshotted by the delete's own pushUndo, before the items go.
    const origDeleteNode = FlowchartViewer.prototype.deleteNode;
    FlowchartViewer.prototype.deleteNode = function (d, ...rest) {
        const x = d && d.data;
        const k = this.kanban;
        if (!x || !k || !d.parent) return origDeleteNode.call(this, d, ...rest);
        const real = n => [].concat(n.children || [], n._children || [], n._critSaved || [], n._kbColSaved || []);
        const ids = new Set();
        const cardsGone = new Set();
        const seen = new Set();
        const walk = (n) => {
            if (!n || typeof n !== 'object' || seen.has(n)) return;
            seen.add(n);
            const t = typeof n._kanban === 'string' ? n._kanban : '';
            if (t.startsWith('ck:') && !n._ccItem) ids.add(t.slice(3));
            else if (t && !/^(bl|col|row|root):/.test(t) && t !== 'root') cardsGone.add(t);
            real(n).forEach(walk);
        };
        walk(x);
        const r = origDeleteNode.call(this, d, ...rest);
        if (!ids.size) return r;
        let changed = false;
        [].concat(k.cards || [], k.archived || []).forEach((card) => {
            if (!card || cardsGone.has(card.id) || !Array.isArray(card.checklist)) return;
            const keep = card.checklist.filter(i => !(i && ids.has(i.id)));
            if (keep.length !== card.checklist.length) { card.checklist = keep; changed = true; }
        });
        if (changed) {
            try { this.kanbanChanged(); } catch (e) { console.error('Kanban checklist delete:', e); }
            try { if (this._ibMode && typeof this.renderIdeaView === 'function') this.renderIdeaView(); } catch (e) { /* drawn next time */ }
        }
        return r;
    };

    const kbKeys = app => app._kanbanMode && app.viewHasKeys('kanban');
    FlowchartViewer.prototype.undo = function (...args) { return kbKeys(this) ? this.undoKanban() : withBoard(this, 'undoStack', 'redoStack', () => withMove(this, 'undoStack', 'redoStack', () => origUndo.apply(this, args), 'undo')); };
    FlowchartViewer.prototype.redo = function (...args) { return kbKeys(this) ? this.redoKanban() : withBoard(this, 'redoStack', 'undoStack', () => withMove(this, 'redoStack', 'undoStack', () => origRedo.apply(this, args), 'redo')); };
    FlowchartViewer.prototype.updateUndoRedoButtons = function (...args) {
        if (!kbKeys(this)) return origButtons.apply(this, args);
        const canUndo = !!(this._kbUndo && this._kbUndo.length);
        const canRedo = !!(this._kbRedo && this._kbRedo.length);
        [[this.undoBtn, canUndo], [this.topUndoBtn, canUndo], [this.redoBtn, canRedo], [this.topRedoBtn, canRedo]].forEach(([b, on]) => {
            if (!b) return;
            b.style.opacity = on ? '1' : '0.5';
            b.style.pointerEvents = on ? 'auto' : 'none';
        });
        const u = document.querySelector('#kanban-view .kb-undo');
        const rd = document.querySelector('#kanban-view .kb-redo');
        if (u) u.classList.toggle('disabled', !canUndo);
        if (rd) rd.classList.toggle('disabled', !canRedo);
    };

    // Tab (outside text fields and popups - a node's name box counts as outside)
    // switches views keeping the selection: from the board or the Gantt chart
    // to the flowchart with the selected card's / task's node selected, and
    // from the flowchart back to the view it came from, with the selected
    // node's card / task selected.
    document.addEventListener('keydown', (e) => {
        const app = window.__flowchartApp;
        if (!app || e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
        const a = document.activeElement;
        const nameBox = a && a.id === 'node-edit-input';
        if (!nameBox && a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable)) return;
        if (document.getElementById('kanban-popup') || document.getElementById('gantt-popup') || document.getElementById('event-popup')) return;
        e.preventDefault();
        if (nameBox && app.nodeBeingEdited) app.hideNodeEditPopup(true);
        // Split screen: both views are already showing - Tab goes to the other one.
        if (app._splitOn) { if (typeof app.splitFocusOther === 'function') app.splitFocusOther(); return; }
        if (app._kanbanMode) {
            app._tabBack = 'kanban';
            const id = app._kbSelected;
            if (id && app.kbCard(id)) app.showKanbanCardInFlowchart(id); else app.toggleKanbanMode(false);
        } else if (app._ganttMode) {
            app._tabBack = 'gantt';
            const id = app._ganttSelected;
            if (id && typeof app.showGanttTaskInFlowchart === 'function' && app.ganttTask(id)) app.showGanttTaskInFlowchart(id);
            else app.toggleGanttMode(false);
        } else if (app._tabBack === 'gantt' && typeof app.toggleGanttMode === 'function') {
            const n = app.selectedNode && app.selectedNode.data;
            if (n && n._gantt && n._gantt !== 'root' && app.ganttTask(n._gantt)) { app._ganttSelected = n._gantt; app._ganttScrollToToday = false; }
            app.toggleGanttMode(true);
        } else {
            app.toggleKanbanMode(true);
        }
    }, true);

    // Keys on the board: Delete removes the selected card, Escape clears the
    // selection, Ctrl+Y / Cmd+Z also undo and redo. They never reach the
    // flowchart's own handlers, which would act on hidden nodes.
    document.addEventListener('keydown', (e) => {
        const app = window.__flowchartApp;
        if (!app || !kbKeys(app)) return;
        const a = document.activeElement;
        const typing = a && ((a.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(a.type)) ||
            a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable);
        const k = (e.key || '').toLowerCase();
        if (e.key === 'Delete' || e.key === 'Del' || e.key === 'Backspace') {
            if (typing) { if (e.key !== 'Backspace') e.stopImmediatePropagation(); return; }
            e.stopImmediatePropagation();
            if (document.getElementById('kanban-popup')) return;
            if (app.deleteKanbanSelected()) e.preventDefault();
            return;
        }
        if (typing) return;
        if (e.key === 'Escape' && app._kbSelected && !document.getElementById('kanban-popup')) {
            app._kbSelected = null;
            app.renderKanbanBoard(app.kbScrollState());
        } else if (e.metaKey && !e.ctrlKey && k === 'z') {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.shiftKey) app.redoKanban(); else app.undoKanban();
        } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && k === 'y') {
            e.preventDefault();
            e.stopImmediatePropagation();
            app.redoKanban();
        }
    }, true);
    // Highlighting text in a card's notes adds it, with the date and time, as a new
    // line at the top of the card's Meeting Notes.
    const origHl = FlowchartViewer.prototype.toggleNotesHighlight;
    if (origHl) {
        FlowchartViewer.prototype.toggleNotesHighlight = function (...args) {
            let editor = null;
            let text = '';
            let wasOn = false;
            try {
                if (this.kbInCardNotes()) {
                    editor = this.getActiveNotesTarget().editor;
                    const sel = editor && editor.model.document.selection;
                    if (sel && !sel.isCollapsed) {
                        // (Taking a highlight off adds nothing.)
                        wasOn = editor.commands.get('highlight').value === 'yellowMarker';
                        for (const r of sel.getRanges()) for (const it of r.getItems()) if (it.is('$textProxy') || it.is('$text')) text += it.data;
                    }
                }
            } catch (e) { editor = null; }
            const r = origHl.apply(this, args);
            text = kbNorm(text);
            if (editor && text && !wasOn) {
                try {
                    const head = Array.from(editor.model.document.getRoot().getChildren()).find(kbIsMeetHead);
                    if (head) {
                        const when = new Date().toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
                        editor.model.change((w) => {
                            const p = w.createElement('paragraph');
                            w.insertText(`🕘 ${when} - ${text}`, p, 0);
                            // Under the heading's blank line, with a blank line after it.
                            const empty = b => !!(b && b.is('element', 'paragraph') && b.isEmpty);
                            let after = head.nextSibling;
                            if (!empty(after)) { after = w.createElement('paragraph'); w.insert(after, w.createPositionAfter(head)); }
                            w.insert(p, w.createPositionAfter(after));
                            if (!empty(p.nextSibling)) w.insert(w.createElement('paragraph'), w.createPositionAfter(p));
                        });
                        this.showNotification('Added to the Meeting Notes.');
                    }
                } catch (e) { console.error('Meeting Notes entry:', e); }
            }
            return r;
        };
    }
    // Phone: pinch the board to zoom it in and out (the page itself doesn't zoom).
    (function () {
        let start = null;
        const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
        const board = () => document.getElementById('kanban-view');
        document.addEventListener('touchstart', (e) => {
            const b = board();
            if (!b || e.touches.length !== 2 || !b.contains(e.target)) { start = null; return; }
            start = { d: dist(e.touches), z: parseFloat(b.style.zoom) || 1 };
        }, { passive: true });
        document.addEventListener('touchmove', (e) => {
            const b = board();
            if (!start || !b || e.touches.length !== 2) return;
            e.preventDefault();
            const z = Math.min(2.5, Math.max(0.4, start.z * dist(e.touches) / start.d));
            b.style.zoom = String(Math.round(z * 100) / 100);
        }, { passive: false });
        document.addEventListener('touchend', (e) => { if (e.touches.length < 2) start = null; }, { passive: true });
    })();})();
