'use strict';
const assert = require('assert');
const { mergeFavs, mergePrograms, active, forServer, sameServerData } = require('../lib/favs');

const f = (tab, heading, at, del) => Object.assign({ tab, heading, at }, del ? { del: true } : {});
const T0 = 1_000_000_000_000;

// both PCs add a different favourite: both are kept
let m = mergeFavs([f('chart:1', '4|A', T0 + 1)], [f('global:2', '4|B', T0 + 2)], T0 + 10);
assert.deepStrictEqual(m.map(x => x.tab), ['chart:1', 'global:2']);

// both add the same favourite: it appears once
m = mergeFavs([f('chart:1', '4|A', T0 + 1)], [f('chart:1', '4|A', T0 + 5)], T0 + 10);
assert.strictEqual(m.length, 1);

// a deletion on one PC reaches the other (and a stale copy can't bring it back)
const deleted = [f('chart:1', '4|A', T0 + 20, true)];
const stale = [f('chart:1', '4|A', T0 + 1)];
m = mergeFavs(stale, deleted, T0 + 30);
assert.strictEqual(active(m).length, 0);
m = mergeFavs(deleted, stale, T0 + 30);
assert.strictEqual(active(m).length, 0);

// added again after the deletion: it is back
m = mergeFavs(deleted, [f('chart:1', '4|A', T0 + 40)], T0 + 50);
assert.strictEqual(active(m).length, 1);

// old tombstones are dropped
m = mergeFavs([f('chart:1', '4|A', T0, true)], [], T0 + 91 * 24 * 3600 * 1000);
assert.strictEqual(m.length, 0);

// junk is ignored; a missing heading means the top of the note
m = mergeFavs([null, { tab: 5 }, { tab: 'chart:9' }], [], T0);
assert.deepStrictEqual(m.map(x => [x.tab, x.heading]), [['chart:9', '__end__']]);

// programs: each merged on its own, local-only fields stay local
const local = { 'code.exe': { name: 'Visual Studio Code', favs: [f('chart:1', '4|A', T0 + 1)], last: { tab: 'chart:1' } } };
const remote = { 'code.exe': { name: 'VS Code', favs: [f('global:2', '4|B', T0 + 2)] }, 'chrome.exe': { name: 'Chrome', favs: [f('chart:3', '4|C', T0 + 3)] } };
const merged = mergePrograms(local, remote, T0 + 10);
assert.strictEqual(active(merged['code.exe'].favs).length, 2);
assert.strictEqual(merged['code.exe'].name, 'Visual Studio Code');
assert.deepStrictEqual(merged['code.exe'].last, { tab: 'chart:1' });
assert.strictEqual(active(merged['chrome.exe'].favs).length, 1);

// what is sent has no local-only fields; equality ignores them
assert.strictEqual(forServer(merged)['code.exe'].last, undefined);
assert.ok(sameServerData(merged, mergePrograms(merged, remote, T0 + 11)));
assert.ok(!sameServerData(local, merged));
console.log('favs.js: all checks passed');
