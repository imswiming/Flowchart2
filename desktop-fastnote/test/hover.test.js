'use strict';
const assert = require('assert');
const { hoverOpacity, distanceToCentre } = require('../lib/hover');
assert.strictEqual(hoverOpacity(0, 300), 1);
assert.strictEqual(hoverOpacity(210, 300), 1);          // inside 70%
assert.strictEqual(hoverOpacity(300, 300), 0);          // at the radius
assert.strictEqual(hoverOpacity(900, 300), 0);          // far away
const mid = hoverOpacity(255, 300);                     // halfway through the fade
assert.ok(mid > 0.45 && mid < 0.55, String(mid));
assert.strictEqual(hoverOpacity(1000, 0), 1);           // no radius: always shown
// the circle follows the button
const b1 = { x: 100, y: 100, width: 44, height: 44 };
const b2 = { x: 1100, y: 600, width: 44, height: 44 };
const p = { x: 130, y: 120 };
assert.ok(hoverOpacity(distanceToCentre(p, b1), 300) === 1);
assert.ok(hoverOpacity(distanceToCentre(p, b2), 300) === 0);
assert.ok(hoverOpacity(distanceToCentre({ x: 1150, y: 640 }, b2), 300) === 1);
console.log('hover.js: all checks passed');
