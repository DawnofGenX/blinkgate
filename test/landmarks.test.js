'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeEAR, MIN_LANDMARKS } = require('../src/landmarks');

function makeLandmarks(eye) {
  // 478 zeroed points, then set the eight eye landmarks.
  const pts = Array.from({ length: 478 }, () => ({ x: 0, y: 0 }));
  const set = (i, x, y) => { pts[i] = { x, y }; };
  // Left eye: width 10, height 8 -> EAR 0.8
  set(33, 0, 0); set(133, 10, 0); set(159, 5, 4); set(145, 5, -4);
  // Right eye: width 20, height 8 -> EAR 0.4
  set(362, 20, 0); set(263, 40, 0); set(386, 30, 4); set(374, 30, -4);
  return pts;
}

test('computeEAR averages both eyes from Pixel 478 landmarks', () => {
  const ear = computeEAR(makeLandmarks());
  assert.ok(ear !== null);
  // (0.8 + 0.4) / 2 = 0.6
  assert.ok(Math.abs(ear - 0.6) < 1e-9, `expected 0.6, got ${ear}`);
});

test('computeEAR accepts [x, y] array landmarks too', () => {
  const pts = makeLandmarks().map((p) => [p.x, p.y]);
  const ear = computeEAR(pts);
  assert.ok(ear !== null && Math.abs(ear - 0.6) < 1e-9);
});

test('computeEAR returns null for short, missing or degenerate landmarks', () => {
  assert.equal(computeEAR(null), null);
  assert.equal(computeEAR([]), null);
  assert.equal(computeEAR(new Array(MIN_LANDMARKS - 1).fill({ x: 0, y: 0 })), null);
  const degenerate = makeLandmarks();
  degenerate[133] = { x: 0, y: 0 }; // left eye width 0
  assert.equal(computeEAR(degenerate), null);
});

test('closed eye has much lower EAR than open eye', () => {
  const open = makeLandmarks();
  const closed = open.map((p) => ({ ...p }));
  // Collapse upper/lower lids together.
  closed[159] = { x: 5, y: 0.5 }; closed[145] = { x: 5, y: -0.5 };
  closed[386] = { x: 30, y: 0.5 }; closed[374] = { x: 30, y: -0.5 };
  const earOpen = computeEAR(open);
  const earClosed = computeEAR(closed);
  assert.ok(earClosed !== null && earClosed < earOpen * 0.25);
});
