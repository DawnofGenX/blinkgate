'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BlinkMachine, DEFAULTS } = require('../src/blink-machine');

// Helper: feed frames from `from` to `to` (inclusive) at `step` ms using a
// state function. Stops early if the machine decides.
function run(machine, from, to, stateFn, step = 10) {
  let snap;
  for (let t = from; t <= to; t += step) {
    snap = machine.tick({ t, ...stateFn(t) });
    if (snap.phase === 'decided') return snap;
  }
  return snap;
}

const openFrame = () => ({ facePresent: true, faceStable: true, ear: 0.31 });

// Returns frames for two quick blinks starting at t0 (140ms closures, 220ms open gap).
function doubleBlinkState(t0) {
  return (t) => {
    if ((t >= t0 && t < t0 + 140) || (t >= t0 + 360 && t < t0 + 500)) {
      return { facePresent: true, faceStable: true, ear: 0.11, closed: true };
    }
    return openFrame();
  };
}

test('does not count blinks before the face-arming period ends', () => {
  const m = new BlinkMachine({ timeoutMs: 5000 });
  m.start('r1', 0);
  // Face appears at t=100; blinks at 400/900 happen before arming at 900.
  let snap = run(m, 100, 1300, (t) => {
    if (t >= 400 && t < 540) return { facePresent: true, faceStable: true, ear: 0.11, closed: true };
    if (t >= 900 && t < 1040) return { facePresent: true, faceStable: true, ear: 0.11, closed: true };
    return openFrame();
  });
  assert.equal(snap.phase, 'armed');
  assert.equal(snap.blinks.length, 0);
  assert.equal(snap.decision, null);
});

test('two quick blinks approve with durations and gap', () => {
  const m = new BlinkMachine({ timeoutMs: 10000 });
  m.start('r2', 0);
  // Arm: open face 0..1000
  let snap = run(m, 0, 1000, () => openFrame());
  assert.equal(snap.phase, 'armed');

  // Blink 1: 1000..1140 closed; open until 1500; blink 2: 1500..1640 closed.
  snap = run(m, 1010, 1700, (t) => {
    if ((t >= 1000 && t < 1140) || (t >= 1500 && t < 1640)) {
      return { facePresent: true, faceStable: true, ear: 0.11, closed: true };
    }
    return openFrame();
  });
  assert.equal(snap.phase, 'decided');
  assert.equal(snap.decision.decision, 'approve');
  assert.equal(snap.decision.reason, 'double_blink');
  assert.equal(snap.decision.method, 'blink');
  assert.equal(snap.decision.blinks.length, 2);
  // durations are quantized to 10ms frames
  assert.ok(snap.decision.blinks[0] >= 130 && snap.decision.blinks[0] <= 150, `d1=${snap.decision.blinks[0]}`);
  assert.ok(snap.decision.blinks[1] >= 130 && snap.decision.blinks[1] <= 150, `d2=${snap.decision.blinks[1]}`);
  assert.ok(snap.decision.gapMs >= 300 && snap.decision.gapMs <= 380, `gap=${snap.decision.gapMs}`);
});

test('EAR-only signal (no SDK blink boolean) drives detection', () => {
  const m = new BlinkMachine({ timeoutMs: 10000 });
  m.start('ear', 0);
  run(m, 0, 900, () => ({ facePresent: true, faceStable: true, ear: 0.31 }));
  // Baseline ear becomes 0.31; threshold = max(0.15, 0.31*0.62)=0.1922. Closed ear 0.12.
  const snap = run(m, 910, 1600, (t) => {
    if ((t >= 1000 && t < 1140) || (t >= 1400 && t < 1540)) {
      return { facePresent: true, faceStable: true, ear: 0.12 };
    }
    return { facePresent: true, faceStable: true, ear: 0.31 };
  });
  assert.equal(snap.decision?.decision, 'approve');
});

test('SDK blinking boolean alone (no EAR) drives detection', () => {
  const m = new BlinkMachine({ timeoutMs: 10000 });
  m.start('sdk', 0);
  run(m, 0, 900, () => ({ facePresent: true, faceStable: true, ear: null, sdkBlink: false }));
  const snap = run(m, 910, 1600, (t) => ({
    facePresent: true,
    faceStable: true,
    ear: null,
    sdkBlink: (t >= 1000 && t < 1140) || (t >= 1400 && t < 1540),
  }));
  assert.equal(snap.decision?.decision, 'approve');
});

test('a long blink explicitly denies', () => {
  const m = new BlinkMachine({ timeoutMs: 10000 });
  m.start('long', 0);
  run(m, 0, 900, () => openFrame());
  const snap = run(m, 1000, 2200, (t) => (
    t < 2000
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.equal(snap.phase, 'decided');
  assert.equal(snap.decision.decision, 'deny');
  assert.equal(snap.decision.reason, 'long_blink');
  assert.equal(snap.decision.method, 'blink');
});

test('a single blink does not approve and the arming window expires as deny', () => {
  const m = new BlinkMachine({ timeoutMs: 10000, armWindowMs: 2000 });
  m.start('single', 0);
  run(m, 0, 850, () => openFrame()); // armed at ~800
  // One blink at 1000..1140, then nothing until window expiry.
  const snap = run(m, 860, 3500, (t) => (
    t >= 1000 && t < 1140
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.equal(snap.phase, 'decided');
  assert.equal(snap.decision.decision, 'deny');
  assert.equal(snap.decision.reason, 'second_blink_missing');
});

test('window expiry with zero blinks denies as window_expired', () => {
  const m = new BlinkMachine({ timeoutMs: 10000, armWindowMs: 1500 });
  m.start('window', 0);
  const snap = run(m, 0, 4000, () => openFrame());
  assert.equal(snap.phase, 'decided');
  assert.equal(snap.decision.decision, 'deny');
  assert.equal(snap.decision.reason, 'window_expired');
});

test('request times out and denies when no face ever appears', () => {
  const m = new BlinkMachine({ timeoutMs: 2500 });
  m.start('noface', 0);
  const snap = run(m, 0, 3000, () => ({ facePresent: false, ear: null }));
  assert.equal(snap.phase, 'decided');
  assert.equal(snap.decision.decision, 'deny');
  assert.equal(snap.decision.reason, 'timeout');
  assert.equal(snap.decision.method, 'timeout');
});

test('losing the face resets arming and abandons partial gestures', () => {
  const m = new BlinkMachine({ timeoutMs: 12000 });
  m.start('loss', 0);
  let snap = run(m, 0, 900, () => openFrame());
  assert.equal(snap.phase, 'armed');
  // One blink, then face disappears for 500ms.
  snap = run(m, 910, 1500, (t) => (
    t >= 1000 && t < 1140
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  snap = run(m, 1510, 2000, () => ({ facePresent: false, ear: null }));
  assert.equal(snap.phase, 'awaiting_face');
  assert.equal(snap.blinks.length, 0);
  // Blink immediately after returning is still inside the new 800ms arming wait.
  snap = run(m, 2010, 2300, (t) => (
    t >= 2050 && t < 2190
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.notEqual(snap.phase, 'decided');
  assert.equal(snap.blinks.length, 0);
});

test('a too-fast second blink is ignored as jitter, later pair still approves', () => {
  const m = new BlinkMachine({ timeoutMs: 12000, doubleGapMinMs: 80 });
  m.start('jitter', 0);
  run(m, 0, 900, () => openFrame());
  // First blink 1000..1140, "second" at 1160..1300 (gap ~20ms -> too fast, ignored)
  let snap = run(m, 950, 1400, (t) => (
    (t >= 1000 && t < 1140) || (t >= 1160 && t < 1300)
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.notEqual(snap.phase, 'decided');
  assert.equal(snap.hint, 'too_fast_ignored');
  // Then a proper second blink at 1700..1840 approves.
  snap = run(m, 1410, 2000, (t) => (
    t >= 1700 && t < 1840
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.equal(snap.decision?.decision, 'approve');
  assert.equal(snap.decision.reason, 'double_blink');
});

test('a slow (but not long) closure is ignored and resets the attempt', () => {
  const m = new BlinkMachine({ timeoutMs: 12000 });
  m.start('slow', 0);
  run(m, 0, 900, () => openFrame());
  let snap = run(m, 950, 1800, (t) => (
    t >= 1000 && t < 1600 // 600ms closure: between blinkMaxMs 480 and longBlinkMs 900
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.notEqual(snap.phase, 'decided');
  assert.equal(snap.hint, 'slow_blink_ignored');
  assert.equal(snap.blinks.length, 0);
});

test('a second blink after the max gap starts a new attempt instead of approving', () => {
  const m = new BlinkMachine({ timeoutMs: 15000 });
  m.start('gapmax', 0);
  run(m, 0, 900, () => openFrame());
  // Blink 1 at 1000..1140. Second closure at 3000..3140 (gap ~1860 > 1500) resets.
  let snap = run(m, 950, 3200, (t) => (
    (t >= 1000 && t < 1140) || (t >= 3000 && t < 3140)
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.notEqual(snap.phase, 'decided');
  assert.equal(snap.blinks.length, 1);
  // A third blink at 3400..3540 (gap ~260ms) completes the new attempt.
  snap = run(m, 3210, 3800, (t) => (
    t >= 3400 && t < 3540
      ? { facePresent: true, faceStable: true, ear: 0.11, closed: true }
      : openFrame()
  ));
  assert.equal(snap.decision?.decision, 'approve');
  assert.equal(snap.decision.reason, 'double_blink');
});

test('keyboard fallback can approve or deny at any time and is final', () => {
  const m1 = new BlinkMachine({ timeoutMs: 5000 });
  m1.start('kbd-approve', 0);
  const a = m1.override('approve', 100);
  assert.equal(a.phase, 'decided');
  assert.equal(a.decision.decision, 'approve');
  assert.equal(a.decision.method, 'keyboard');
  assert.equal(a.decision.reason, 'keyboard_approve');
  // Further frames or overrides cannot flip a decision.
  const after = m1.tick({ t: 200, facePresent: true, closed: true });
  const overrideAgain = m1.override('deny', 300);
  assert.equal(after.decision.decision, 'approve');
  assert.equal(overrideAgain.decision.decision, 'approve');

  const m2 = new BlinkMachine({ timeoutMs: 5000 });
  m2.start('kbd-deny', 0);
  const d = m2.override('deny', 100);
  assert.equal(d.decision.decision, 'deny');
  assert.equal(d.decision.method, 'keyboard');
  assert.equal(d.decision.reason, 'keyboard_deny');
});

test('a sticky SDK blink flag does not fake a long blink while EAR is clearly open', () => {
  const m = new BlinkMachine({ timeoutMs: 8000 });
  m.start('sticky', 0);
  const snap = run(m, 0, 3000, () => ({ facePresent: true, faceStable: true, ear: 0.31, sdkBlink: true }));
  assert.equal(snap.phase, 'armed');
  assert.equal(snap.decision, null);
  assert.equal(snap.pendingBlink, false);
});

test('defaults are sane', () => {
  assert.equal(DEFAULTS.faceStableMs, 800);
  assert.equal(DEFAULTS.longBlinkMs, 900);
  assert.ok(DEFAULTS.blinkMaxMs < DEFAULTS.longBlinkMs);
  assert.ok(DEFAULTS.doubleGapMinMs < DEFAULTS.doubleGapMaxMs);
});
