// "Show only when the mouse is near" for the floating button: fully visible inside
// 70% of the radius, fading out towards the radius, invisible beyond it. The circle is
// centred on the button, so dragging the button moves it too.
'use strict';

function hoverOpacity(distance, radius) {
    if (!(radius > 0)) return 1;
    const full = radius * 0.7;
    if (distance <= full) return 1;
    if (distance >= radius) return 0;
    return 1 - (distance - full) / (radius - full);
}

// Distance from a point to the centre of a window's bounds ({x, y, width, height}).
function distanceToCentre(point, bounds) {
    const cx = bounds.x + bounds.width / 2;
    const cy = bounds.y + bounds.height / 2;
    return Math.hypot(point.x - cx, point.y - cy);
}

module.exports = { hoverOpacity, distanceToCentre };
