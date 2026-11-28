// "Bottom corner mode": resting the mouse in the bottom-right corner of the right-hand
// monitor, or the bottom-left corner of the left-hand one, opens the note box. These are
// the pure parts (which corners count, whether the pointer is in one, how far from it),
// so they can be tested without a screen.
'use strict';

// displays: [{ bounds: { x, y, width, height } }] (Electron's screen.getAllDisplays()).
// With one monitor the person chooses (`oneMonitor`): 'right' (the default), 'left' or 'both'.
function hotCorners(displays, oneMonitor) {
    const ds = (displays || []).filter(d => d && d.bounds);
    if (!ds.length) return [];
    const rightEdge = d => d.bounds.x + d.bounds.width;
    const right = ds.reduce((a, b) => (rightEdge(b) > rightEdge(a) ? b : a));
    if (ds.length === 1) {
        const side = oneMonitor === 'left' || oneMonitor === 'both' ? oneMonitor : 'right';
        return side === 'both' ? [{ side: 'right', display: right }, { side: 'left', display: right }] : [{ side, display: right }];
    }
    const out = [{ side: 'right', display: right }];
    if (ds.length > 1) {
        const left = ds.reduce((a, b) => (b.bounds.x < a.bounds.x ? b : a));
        if (left !== right) out.push({ side: 'left', display: left });
    }
    return out;
}

// The very corner of the screen (the pointer stops one pixel inside it).
function cornerPoint(c) {
    const b = c.display.bounds;
    return { x: c.side === 'right' ? b.x + b.width : b.x, y: b.y + b.height };
}

const distance = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);

// Is the pointer over a window's bounds ({x, y, width, height}), allowing a little margin?
function overRect(p, r, margin = 0) {
    if (!r) return false;
    return p.x >= r.x - margin && p.x <= r.x + r.width + margin && p.y >= r.y - margin && p.y <= r.y + r.height + margin;
}

// Is the pointer in the little square at that corner?
function inCorner(p, c, size) {
    const q = cornerPoint(c);
    const dx = c.side === 'right' ? q.x - p.x : p.x - q.x;
    const dy = q.y - p.y;
    return dx >= 0 && dx <= size && dy >= 0 && dy <= size;
}

module.exports = { hotCorners, cornerPoint, inCorner, distance, overRect };
