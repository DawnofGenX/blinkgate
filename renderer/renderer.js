'use strict';

// BlinkGate renderer.
// Hosts the SmartSpectra renderer SDK (camera + on-device face analysis),
// feeds decoded FACE_LANDMARKS/BLINKING frames into the BlinkMachine, and
// drives the overlay UI. The renderer never decides on its own: every
// resolution is sent to the main process, which owns the pending request and
// the audit log.

const { SmartSpectraSDK, MetricType } = require('@smartspectra/node-sdk/renderer');
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
const { BlinkMachine } = require('../src/blink-machine');
const { computeEAR } = require('../src/landmarks');

const $ = (id) => document.getElementById(id);

const el = {
  app: $('app'),
  views: { idle: $('view-idle'), consent: $('view-consent'), request: $('view-request') },
  idleVersion: $('idle-version'),
  btnAllow: $('btn-consent-allow'),
  btnDeny: $('btn-consent-deny'),
  consentRequestLine: $('consent-request-line'),
  reqEyebrow: $('req-eyebrow'),
  actionText: $('action-text'),
  actionDetail: $('action-detail'),
  cameraWrap: $('camera-wrap'),
  preview: $('preview'),
  cameraBadge: $('camera-badge'),
  statusLine: $('status-line'),
  subLine: $('sub-line'),
  dot1: $('dot-1'),
  dot2: $('dot-2'),
  progressFill: $('progress-fill'),
  timerLine: $('timer-line'),
  timerRemaining: $('timer-remaining'),
  resultBadge: $('result-badge'),
  mockControls: $('mock-controls'),
  mockDouble: $('mock-double'),
  mockLong: $('mock-long'),
  mockLoss: $('mock-loss'),
};

let runtime = null;
let active = null;
let consentPayload = null;
let idleTimer = null;
let secondsLeft = null;

const REASON_COPY = {
  double_blink: 'Two quick blinks confirmed.',
  long_blink: 'Long blink — explicitly denied.',
  timeout: 'No response in time — denied.',
  window_expired: 'No double blink in time — denied.',
  second_blink_missing: 'Only one blink arrived — denied.',
  keyboard_approve: 'Approved with keyboard fallback.',
  keyboard_deny: 'Denied with keyboard fallback.',
  consent_declined: 'Camera consent declined.',
  busy: 'Another approval is already pending.',
  renderer_gone: 'Approval window stopped — denied.',
  window_closed: 'Approval window closed — denied.',
  app_quit: 'BlinkGate quit — denied.',
};

// ---------------------------------------------------------------------------
// View helpers
// ---------------------------------------------------------------------------
function showView(name) {
  for (const [key, node] of Object.entries(el.views)) node.hidden = key !== name;
  el.app.dataset.view = name;
}

function setState(state) {
  el.app.dataset.state = state;
}

function resetRequestVisuals(payload) {
  el.resultBadge.hidden = true;
  el.resultBadge.className = 'result-badge';
  el.resultBadge.textContent = '';
  el.dot1.classList.remove('on');
  el.dot2.classList.remove('on');
  el.progressFill.style.width = '0%';
  el.statusLine.textContent = 'Waiting for your face…';
  el.subLine.textContent = '';
  el.timerLine.textContent = 'Waiting for face';
  el.timerRemaining.textContent = '';
  el.cameraWrap.classList.remove('live');
  el.cameraBadge.textContent = payload.mock ? 'MOCK' : 'SEEKING';
  el.mockControls.hidden = !payload.mock;
  el.actionText.textContent = payload.action || '';
  el.actionDetail.hidden = !payload.detail;
  el.actionDetail.textContent = payload.detail || '';
}

// ---------------------------------------------------------------------------
// Request lifecycle
// ---------------------------------------------------------------------------
function cleanupActive() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (!active) return;
  if (active.housekeeping) { clearInterval(active.housekeeping); active.housekeeping = null; }
  stopCamera();
  active = null;
}

function beginRequest(payload) {
  if (!payload || !payload.id) return;
  cleanupActive();
  showView('request');
  setState('waiting');
  if (!payload.consent) {
    consentPayload = payload;
    el.consentRequestLine.textContent = `Requested: ${payload.action}`;
    showView('consent');
    return;
  }
  proceed(payload);
}

function proceed(payload) {
  const now = performance.now();
  const machine = new BlinkMachine({ timeoutMs: payload.timeoutMs });
  machine.start(payload.id, now, payload.timeoutMs);

  active = {
    payload,
    machine,
    mode: 'none',
    sdk: null,
    stream: null,
    mockTimer: null,
    housekeeping: null,
    lastFrameAt: now,
    settled: false,
    validationHint: '',
    notice: '',
    mock: { closedUntil: 0, faceUntil: 0, face: true },
  };

  resetRequestVisuals(payload);
  showView('request');
  renderSnapshot(machine.snapshot(now), now);

  if (payload.mock) {
    active.mode = 'mock';
    startMockLoop();
    if (payload.e2e) scheduleE2eAction();
  } else if (payload.apiKey) {
    active.mode = 'sdk';
    startSdk(payload);
  } else {
    active.mode = 'dead';
    showNotice('No SmartSpectra API key found. Add one to ~/.config/blinkgate/config.json or set SMARTSPECTRA_API_KEY. Keyboard fallback still works.');
  }

  active.housekeeping = setInterval(housekeep, 100);
}

function showNotice(text) {
  if (!active) return;
  active.notice = text;
  console.warn('[blinkgate]', text);
  if (active.payload && active.payload.mock) console.warn(text);
}

async function acceptConsent() {
  if (!consentPayload) return;
  const p = consentPayload;
  consentPayload = null;
  let rt = {};
  try { rt = await window.blinkgate.setConsent(true); } catch (err) { console.error('[blinkgate] consent save failed', err); }
  beginRequest({ ...p, ...rt, consent: true, mock: rt.mock ?? p.mock, apiKey: rt.apiKey ?? p.apiKey ?? '', e2e: rt.e2e ?? p.e2e });
}

function denyConsent() {
  if (!consentPayload) return;
  const p = consentPayload;
  consentPayload = null;
  window.blinkgate.decision({ id: p.id, decision: 'deny', reason: 'consent_declined', method: 'consent' });
  showView('idle');
  setState('idle');
}

function applyFrame(frame) {
  if (!active || active.settled) return;
  const now = performance.now();
  active.lastFrameAt = now;
  const snap = active.machine.tick({ ...frame, t: Number.isFinite(frame.t) ? frame.t : now });
  if (snap.decision) {
    settle(snap.decision);
    return;
  }
  renderSnapshot(snap, now);
}

function housekeep() {
  if (!active || active.settled) return;
  const now = performance.now();
  if (now - active.lastFrameAt > 400) {
    // No signal arriving (camera still starting, stalled, or unavailable):
    // keep the machine's timeout/face-loss logic deterministic.
    applyFrame({ t: now, facePresent: false, closed: false });
  } else {
    renderSnapshot(active.machine.snapshot(now), now);
  }
}

function settle(decision) {
  if (!active || active.settled) return;
  active.settled = true;
  if (active.housekeeping) { clearInterval(active.housekeeping); active.housekeeping = null; }
  stopCamera();
  renderResult(decision.decision, decision.reason, decision.method, decision);
  window.blinkgate.decision({
    id: active.payload.id,
    decision: decision.decision,
    reason: decision.reason,
    method: decision.method,
    blinks: decision.blinks || [],
    gapMs: decision.gapMs ?? null,
  });
}

function onResolved(record) {
  if (!record) return;
  if (!active || !active.payload || record.id !== active.payload.id) {
    // Result for an inactive request (e.g. consent denied before we started).
    return;
  }
  if (active.housekeeping) { clearInterval(active.housekeeping); active.housekeeping = null; }
  if (!active.settled) {
    active.settled = true;
    stopCamera();
  }
  renderResult(record.decision, record.reason, record.method, record);
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (active && active.payload && active.payload.id === record.id) {
      cleanupActive();
      showView('idle');
      setState('idle');
    }
  }, 1750);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderSnapshot(snap, now) {
  if (!active || active.settled) return;
  if (snap.phase === 'decided') return;
  const t = Number.isFinite(now) ? now : performance.now();

  el.dot1.classList.toggle('on', snap.blinks.length >= 1);
  el.dot2.classList.remove('on');

  if (snap.phase === 'awaiting_face') {
    setState('waiting');
    el.statusLine.textContent = snap.hint === 'face_lost' ? 'Come back into frame' : 'Waiting for your face…';
    let sub;
    if (active.notice) sub = active.notice;
    else if (snap.hint === 'face_lost') sub = 'Center your face and hold still.';
    else if (active.validationHint) sub = active.validationHint;
    else if (active.mode === 'mock') sub = 'Mock camera ready — simulating a face.';
    else sub = 'Center your face and hold still — even, soft light helps.';
    el.subLine.textContent = sub;
    el.progressFill.style.width = '0%';
    el.timerLine.textContent = 'Waiting for face';
    const timeoutLeft = Math.max(0, (snap.timeoutAt ?? t) - t);
    el.timerRemaining.textContent = `${Math.ceil(timeoutLeft / 1000)}s limit`;
  } else {
    setState(snap.blinks.length === 1 ? 'one-blink' : 'armed');
    let status;
    let sub;
    if (!snap.facePresent) {
      status = 'Come back into frame';
      sub = 'Waiting for your face before counting blinks…';
    } else if (snap.blinks.length === 1) {
      status = 'One more blink';
      sub = 'Quick — two short blinks in a row.';
    } else {
      status = 'Blink twice now';
      if (snap.hint === 'slow_blink_ignored') sub = 'That was a slow blink — try two quick ones.';
      else if (snap.hint === 'too_fast_ignored') sub = 'Too fast — two separate quick blinks.';
      else if (snap.pendingBlink && snap.closedForMs > 480) sub = 'Hold on — a long blink denies.';
      else sub = 'Two quick blinks, one right after the other.';
    }
    el.statusLine.textContent = status;
    el.subLine.textContent = sub;
    const remaining = Math.max(0, (snap.armDeadline ?? t) - t);
    el.progressFill.style.width = `${Math.max(0, Math.min(100, (remaining / 5000) * 100))}%`;
    el.timerLine.textContent = 'Blink window';
    el.timerRemaining.textContent = `${(remaining / 1000).toFixed(1)}s`;
  }

  if (active.mode === 'mock') {
    el.cameraBadge.textContent = active.mock && active.mock.face ? 'MOCK' : 'NO FACE';
  } else if (active.mode === 'dead') {
    el.cameraBadge.textContent = 'OFF';
  } else if (el.cameraWrap.classList.contains('live')) {
    el.cameraBadge.textContent = 'LIVE';
  }
}

function renderResult(decision, reason, method, record) {
  if (!active) return;
  const approved = decision === 'approve';
  setState(approved ? 'approved' : 'denied');
  el.statusLine.textContent = approved ? 'Approved' : 'Denied';
  el.subLine.textContent = REASON_COPY[reason] || reason || '';
  el.resultBadge.hidden = false;
  el.resultBadge.className = `result-badge ${approved ? 'approved' : 'denied'}`;

  const blinks = Array.isArray(record && record.blinks) ? record.blinks : [];
  const blinkInfo = blinks.length ? ` · blink ${blinks.join(' / ')} ms` : '';
  const gap = record && Number.isFinite(record.gapMs) ? ` · gap ${record.gapMs} ms` : '';
  el.resultBadge.textContent = `${approved ? '✓ APPROVED' : '✕ DENIED'} · ${method || 'unknown'}${reason ? ' · ' + reason : ''}${blinkInfo}${gap}`;

  el.progressFill.style.width = '100%';
  el.timerLine.textContent = approved ? 'Decision sent to the agent' : 'Action blocked — fail closed';
  el.timerRemaining.textContent = '';
  el.cameraWrap.classList.remove('live');
  el.cameraBadge.textContent = 'OFF';
  el.mockControls.hidden = true;

  if (method === 'blink') {
    el.dot1.classList.toggle('on', approved || blinks.length >= 1);
    el.dot2.classList.toggle('on', approved && blinks.length >= 2);
  } else {
    el.dot1.classList.remove('on');
    el.dot2.classList.remove('on');
  }
}

// ---------------------------------------------------------------------------
// SmartSpectra SDK (real camera path)
// ---------------------------------------------------------------------------
async function startSdk(payload) {
  let sdk;
  try {
    sdk = new SmartSpectraSDK({
      apiKey: payload.apiKey,
      // Minimal data principle: only face landmarks and blink detection.
      // We do not request expressions, talking, pulse, breathing, or EDA.
      requestedMetrics: [MetricType.FACE_LANDMARKS, MetricType.BLINKING],
      enableTelemetry: false,
      enableAccumulatedOutput: false,
    });
  } catch (err) {
    showNotice(`Could not create SmartSpectra SDK: ${(err && err.message) || err}`);
    return;
  }
  active.sdk = sdk;

  sdk.on('processingStatus', () => { /* lifecycle observed through validation + errors */ });

  sdk.on('validationStatus', (code, _timestampUs, hint) => {
    if (!active || active.sdk !== sdk) return;
    active.validationHint = hint || '';
  });

  sdk.on('streamAvailable', (stream) => {
    if (!active || active.sdk !== sdk) return;
    active.stream = stream;
    el.preview.srcObject = stream;
    el.preview.play().catch(() => {});
    el.cameraWrap.classList.add('live');
    el.cameraBadge.textContent = 'LIVE';
  });

  sdk.on('metrics', (buf) => {
    if (!active || active.sdk !== sdk || active.settled) return;
    let metrics;
    try {
      metrics = decodeMetrics(buf);
    } catch (err) {
      return;
    }
    if (!metrics || Buffer.isBuffer(metrics)) return;

    const lm = metrics.face && Array.isArray(metrics.face.landmarks) ? metrics.face.landmarks.at(-1) : null;
    const bl = metrics.face && Array.isArray(metrics.face.blinking) ? metrics.face.blinking.at(-1) : null;
    const points = lm && Array.isArray(lm.value) && lm.value.length ? lm.value : null;
    const ear = points ? computeEAR(points) : null;
    const sdkBlink = bl && typeof bl.detected === 'boolean' ? bl.detected : undefined;

    applyFrame({
      t: performance.now(),
      facePresent: !!points,
      faceStable: lm ? lm.stable !== false : true,
      ear,
      sdkBlink,
    });
  });

  sdk.on('error', (code, message) => {
    if (!active || active.sdk !== sdk) return;
    showNotice(`SmartSpectra error ${code}: ${message}`);
  });

  try {
    await sdk.start();
  } catch (err) {
    if (active && active.sdk === sdk) {
      showNotice(`Could not start camera/SDK: ${(err && err.message) || err}`);
    }
  }
}

async function stopCamera() {
  if (active) {
    if (active.mockTimer) { clearInterval(active.mockTimer); active.mockTimer = null; }
    const sdk = active.sdk;
    active.sdk = null;
    active.stream = null;
    if (sdk) {
      try { await sdk.stop(); } catch { /* already stopped or never started */ }
      try { await sdk.destroy(); } catch { /* already destroyed */ }
    }
  }
  try { el.preview.srcObject = null; } catch { /* ignore */ }
  el.cameraWrap.classList.remove('live');
  el.cameraBadge.textContent = 'OFF';
}

// ---------------------------------------------------------------------------
// Mock signal generator (no camera / no API key; tests + UI previews)
// ---------------------------------------------------------------------------
function startMockLoop() {
  if (!active) return;
  if (active.mockTimer) clearInterval(active.mockTimer);
  active.mockTimer = setInterval(() => {
    if (!active || active.settled || active.mode !== 'mock') return;
    const now = performance.now();
    const m = active.mock;
    if (m.faceUntil && now >= m.faceUntil) { m.face = true; m.faceUntil = 0; }
    if (m.closedUntil && now >= m.closedUntil) m.closedUntil = 0;
    const closed = now < m.closedUntil && m.face;
    applyFrame({
      t: now,
      facePresent: m.face,
      faceStable: true,
      ear: closed ? 0.11 : 0.31,
      closed,
    });
  }, 33);
}

function simulateDoubleBlink() {
  if (!active || active.settled || active.mode !== 'mock') return;
  const now = performance.now();
  active.mock.closedUntil = now + 140;
  setTimeout(() => {
    if (active && !active.settled && active.mock) active.mock.closedUntil = performance.now() + 140;
  }, 370);
}

function simulateLongBlink() {
  if (!active || active.settled || active.mode !== 'mock') return;
  active.mock.closedUntil = performance.now() + 1200;
}

function simulateFaceLoss() {
  if (!active || active.settled || active.mode !== 'mock') return;
  active.mock.face = false;
  active.mock.faceUntil = performance.now() + 900;
  active.mock.closedUntil = 0;
}

function scheduleE2eAction() {
  if (!active || !active.payload || !active.payload.e2e) return;
  const id = active.payload.id;
  const action = String(active.payload.action || '');
  if (action.includes('auto-approve')) {
    setTimeout(() => { if (active && active.payload.id === id) simulateDoubleBlink(); }, 1300);
  } else if (action.includes('auto-long')) {
    setTimeout(() => { if (active && active.payload.id === id) simulateLongBlink(); }, 1300);
  }
  // auto-timeout / auto-window: no simulated gesture; timers must deny.
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
window.addEventListener('keydown', (event) => {
  if (el.views.consent && !el.views.consent.hidden) {
    if (event.key === 'Enter') { event.preventDefault(); acceptConsent(); }
    else if (event.key === 'Escape') { event.preventDefault(); denyConsent(); }
    return;
  }
  if (!active || active.settled) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    const snap = active.machine.override('approve', performance.now());
    if (snap.decision) settle(snap.decision);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    const snap = active.machine.override('deny', performance.now());
    if (snap.decision) settle(snap.decision);
  }
});

el.btnAllow.addEventListener('click', acceptConsent);
el.btnDeny.addEventListener('click', denyConsent);
el.mockDouble.addEventListener('click', simulateDoubleBlink);
el.mockLong.addEventListener('click', simulateLongBlink);
el.mockLoss.addEventListener('click', simulateFaceLoss);

window.blinkgate.onRequest(beginRequest);
window.blinkgate.onResolved(onResolved);

if (typeof window.blinkgate.runtime === 'function') {
  window.blinkgate.runtime().then((rt) => {
    runtime = rt;
    const parts = [
      `v${rt.version}`,
      `SmartSpectra SDK ${rt.sdkVersion || '—'}`,
      rt.mock ? 'mock signal mode' : (rt.hasApiKey ? 'live camera mode' : 'no API key'),
      rt.port ? `127.0.0.1:${rt.port}` : null,
    ].filter(Boolean);
    el.idleVersion.textContent = parts.join(' · ');
  }).catch(() => {});
}

showView('idle');
setState('idle');
