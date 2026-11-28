'use strict';
const assert = require('assert');
const { hotCorners, cornerPoint, inCorner, distance, overRect } = require('../lib/corners');

const d = (id, x, y, w, h) => ({ id, bounds: { x, y, width: w, height: h } });

// one monitor: bottom-right unless another is chosen
let c = hotCorners([d('A', 0, 0, 1920, 1080)]);
assert.deepStrictEqual(c.map(x => x.side), ['right']);
assert.deepStrictEqual(cornerPoint(c[0]), { x: 1920, y: 1080 });
assert.deepStrictEqual(hotCorners([d('A', 0, 0, 1920, 1080)], 'right').map(x => x.side), ['right']);
c = hotCorners([d('A', 0, 0, 1920, 1080)], 'left');
assert.deepStrictEqual(c.map(x => x.side), ['left']);
assert.deepStrictEqual(cornerPoint(c[0]), { x: 0, y: 1080 });
c = hotCorners([d('A', 0, 0, 1920, 1080)], 'both');
assert.deepStrictEqual(c.map(x => x.side), ['right', 'left']);
assert.deepStrictEqual(hotCorners([d('A', 0, 0, 1920, 1080)], 'nonsense').map(x => x.side), ['right']);
assert.ok(inCorner({ x: 2, y: 1078 }, hotCorners([d('A', 0, 0, 1920, 1080)], 'both')[1], 6));
// with two or more monitors the choice doesn't apply: always the outer corners
assert.deepStrictEqual(hotCorners([d('L', 0, 0, 1920, 1080), d('R', 1920, 0, 1920, 1080)], 'left').map(x => x.side), ['right', 'left']);

// two side by side: bottom-right of the right one, bottom-left of the left one
const left = d('L', 0, 0, 1920, 1080);
const right = d('R', 1920, 0, 2560, 1440);
c = hotCorners([right, left]); // order of the list doesn't matter
assert.deepStrictEqual(c.map(x => x.side + ':' + x.display.id), ['right:R', 'left:L']);
assert.deepStrictEqual(cornerPoint(c[0]), { x: 4480, y: 1440 });
assert.deepStrictEqual(cornerPoint(c[1]), { x: 0, y: 1080 });

// a monitor to the left of the main one (negative coordinates)
c = hotCorners([d('M', 0, 0, 1920, 1080), d('N', -1600, 100, 1600, 900)]);
assert.deepStrictEqual(c.map(x => x.side + ':' + x.display.id), ['right:M', 'left:N']);
assert.deepStrictEqual(cornerPoint(c[1]), { x: -1600, y: 1000 });

// three monitors: only the two ends
c = hotCorners([d('1', 0, 0, 1000, 800), d('2', 1000, 0, 1000, 800), d('3', 2000, 0, 1000, 800)]);
assert.deepStrictEqual(c.map(x => x.side + ':' + x.display.id), ['right:3', 'left:1']);

// nothing to work with
assert.deepStrictEqual(hotCorners([]), []);
assert.deepStrictEqual(hotCorners(null), []);

// the pointer in the corner square (the pointer stops one pixel inside the screen)
const br = hotCorners([right, left])[0];
const bl = hotCorners([right, left])[1];
assert.ok(inCorner({ x: 4479, y: 1439 }, br, 6));
assert.ok(inCorner({ x: 4475, y: 1435 }, br, 6));
assert.ok(!inCorner({ x: 4470, y: 1439 }, br, 6));   // too far along the bottom edge
assert.ok(!inCorner({ x: 4479, y: 1400 }, br, 6));   // too far up the side
assert.ok(!inCorner({ x: 0, y: 1079 }, br, 6));      // the other corner is not this one
assert.ok(inCorner({ x: 0, y: 1079 }, bl, 6));
assert.ok(inCorner({ x: 5, y: 1075 }, bl, 6));
assert.ok(!inCorner({ x: 1919, y: 1079 }, bl, 6));   // the left monitor's bottom-right is not hot

assert.strictEqual(distance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);

// over the note box (bottom-right corner of a 1920x1080 screen: a 420x300 box 8px in)
const box = { x: 1492, y: 772, width: 420, height: 300 };
assert.ok(overRect({ x: 1700, y: 900 }, box));          // over it
assert.ok(overRect({ x: 1492, y: 772 }, box));          // its edge counts
assert.ok(!overRect({ x: 1400, y: 900 }, box));         // beside it
assert.ok(!overRect({ x: 1700, y: 700 }, box));         // above it
assert.ok(overRect({ x: 1489, y: 900 }, box, 4));       // just outside, inside the margin
assert.ok(!overRect({ x: 1480, y: 900 }, box, 4));
assert.ok(!overRect({ x: 5, y: 5 }, null));
console.log('corners.js: all checks passed');
