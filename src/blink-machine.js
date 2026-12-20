'use strict';

// BlinkGate blink state machine.
//
// Pure, deterministic, frame-fed. No timers, no SDK, no DOM: every method
// takes an explicit timestamp in milliseconds. The Electron renderer feeds it
// frames decoded from the Presage SmartSpectra SDK (FACE_LANDMARKS + BLINKING),
// and tests feed synthetic frames.
//
// Consent gesture: TWO short blinks inside an arming window.
//   - A single LONG blink = explicit deny.
//   - Timeout, lost face, or window expiry = deny (fail closed).
//   - Keyboard Enter / Escape are an accessibility fallback.
//
// Face must be present and stable for `faceStableMs` first, so blinks made
// before the prompt is armed never count.

const DEFAULTS = Object.freeze({
  // Timing (milliseconds)
  faceStableMs: 800,
  armWindowMs: 5000,
  timeoutMs: 20000,
  faceLossResetMs: 350,
  blinkMinMs: 60,
  blinkMaxMs: 480,
  longBlinkMs: 900,
  doubleGapMinMs: 80,
  doubleGapMaxMs: 1500,
  // Eye Aspect Ratio gating
  earClosedRatio: 0.62,
  earFloor: 0.15,
});

class BlinkMachine {
  constructor(options = {}) {
    this.cfg = { ...DEFAULTS, ...options };
    this._reset();
  }

  _reset() {
    this.started = false;
    this.requestId = null;
    this.startedAt = null;
    this.timeoutAt = null;
    this.phase = 'idle'; // idle | awaiting_face | armed | decided
    this.faceSince = null;
    this.faceLastSeenAt = null;
    this.armedAt = null;
    this.armDeadline = null;
    this.baselineEar = null;
    this.closedSince = null;
    this.blinks = []; // completed short blinks in this attempt: {start, end, duration}
    this.closedNow = false;
    this.ignoreClosure = false; // a closure that started before arming must finish first
    this.hint = null;
    this.decision = null;
  }

  /**
   * Begin a new approval request. Resets all per-request state.
   * @param {string|number} requestId
   * @param {number} now ms
   * @param {number} [timeoutMs] overrides default timeout
   */
  start(requestId, now, timeoutMs) {
    this._reset();
    this.started = true;
    this.requestId = requestId;
    this.startedAt = now;
    const t = Number(timeoutMs);
    this.timeoutMs = Number.isFinite(t) && t > 0 ? t : this.cfg.timeoutMs;
    this.timeoutAt = now + this.timeoutMs;
    this.phase = 'awaiting_face';
    return this.snapshot(now);
  }

  /**
   * Feed one frame.
   * @param {object} frame
   * @param {number} frame.t            ms timestamp (must be monotonic per run)
   * @param {boolean} frame.facePresent face visible in frame
   * @param {boolean} [frame.faceStable=true] SDK landmark stability flag
   * @param {number|null} [frame.ear]   eye aspect ratio from landmarks (null if unavailable)
   * @param {boolean} [frame.sdkBlink]  SDK Blinking.detected (true while closing/blinking)
   * @param {boolean} [frame.closed]    direct override (mock mode / tests)
   * @returns {object} snapshot
   */
  tick(frame) {
    if (!this.started || this.phase === 'decided' || this.phase === 'idle') {
      return this.snapshot(frame && Number.isFinite(frame.t) ? frame.t : this.startedAt);
    }
    const c = this.cfg;
    const t = Number(frame.t);
    if (!Number.isFinite(t)) throw new Error('BlinkMachine.tick requires numeric frame.t');
    const now = Math.max(t, this._lastT ?? t);
    this._lastT = now;

    // Hard timeout covers "no face ever appeared", camera failures, etc.
    if (now >= this.timeoutAt) {
      return this._decide('deny', 'timeout', 'timeout', now, {});
    }

    const facePresent = frame.facePresent === true;
    if (facePresent) {
      this.faceLastSeenAt = now;
      if (this.faceSince == null) this.faceSince = now;
    } else {
      const lastSeen = this.faceLastSeenAt;
      if (lastSeen == null || now - lastSeen > c.faceLossResetMs) {
        // Lost the face for real: restart arming and abandon partial gestures.
        this.faceSince = null;
        this._cancelClosure();
        if (this.phase === 'armed') {
          this.blinks = [];
          this.armedAt = null;
          this.armDeadline = null;
          this.ignoreClosure = false;
          this.phase = 'awaiting_face';
          this.hint = 'face_lost';
        }
      }
    }

    // Track the open-eye level so EAR thresholding adapts to camera / face size.
    if (facePresent && Number.isFinite(frame.ear)) {
      const ear = frame.ear;
      if (this.baselineEar == null) this.baselineEar = ear;
      else if (ear > this.baselineEar) this.baselineEar = ear;
      else this.baselineEar = Math.max(ear, this.baselineEar - 0.0005);
    }

    // Determine whether the eyes are closed right now.
    let closed = false;
    if (facePresent) {
      if (frame.closed === true) {
        closed = true;
      } else if (Number.isFinite(frame.ear)) {
        const threshold = Math.max(c.earFloor, (this.baselineEar ?? frame.ear) * c.earClosedRatio);
        closed = frame.ear < threshold;
        // The SDK blink flag corroborates a closure, but it must not create a
        // false "long blink" if it is ever sticky while the EAR is clearly open.
        if (!closed && frame.sdkBlink === true && frame.ear < (this.baselineEar ?? frame.ear) * 0.85) {
          closed = true;
        }
      } else if (frame.sdkBlink === true) {
        closed = true;
      }
    }

    if (this.phase === 'awaiting_face') {
      // Note any closure already in progress before the prompt is armed.
      if (facePresent && closed) this.ignoreClosure = true;
      if (
        facePresent &&
        frame.faceStable !== false &&
        this.faceSince != null &&
        now - this.faceSince >= c.faceStableMs
      ) {
        this.phase = 'armed';
        this.armedAt = now;
        this.armDeadline = now + c.armWindowMs;
        this.blinks = [];
        this.hint = null;
        this._cancelClosure();
        this.ignoreClosure = closed;
      }
    }

    if (this.phase !== 'armed') return this.snapshot(now);

    if (now > this.armDeadline) {
      const reason = this.blinks.length === 1 ? 'second_blink_missing' : 'window_expired';
      return this._decide('deny', reason, 'blink', now, {});
    }

    this.closedNow = closed;

    if (this.ignoreClosure) {
      // A closure that began before arming is ignored until the eyes reopen.
      if (!closed) this.ignoreClosure = false;
      return this.snapshot(now);
    }

    if (closed) {
      if (this.closedSince == null) {
        // Start of a new closure. If a first blink is already waiting but the
        // gap has grown too long, this fresh closure starts a new attempt.
        if (this.blinks.length === 1 && now - this.blinks[0].end > c.doubleGapMaxMs) {
          this.blinks = [];
        }
        this.hint = null;
        this.closedSince = now;
      }
      const held = now - this.closedSince;
      if (held >= c.longBlinkMs) {
        return this._decide('deny', 'long_blink', 'blink', now, { blinks: [held] });
      }
      return this.snapshot(now);
    }

    // Eyes are open: close out a completed closure.
    if (this.closedSince != null) {
      const start = this.closedSince;
      const duration = now - start;
      this.closedSince = null;
      this._handleClosure(start, now, duration);
      if (this.phase === 'decided') return this.snapshot(now);
    }

    return this.snapshot(now);
  }

  _handleClosure(start, end, duration) {
    const c = this.cfg;
    if (duration < c.blinkMinMs) return; // noise / single-frame glitch
    if (duration > c.blinkMaxMs) {
      if (duration < c.longBlinkMs) {
        this.blinks = [];
        this.hint = 'slow_blink_ignored';
      }
      return;
    }
    if (this.blinks.length === 0) {
      this.blinks = [{ start, end, duration }];
      this.hint = 'one_blink';
      return;
    }
    const first = this.blinks[0];
    const gap = start - first.end;
    if (gap < c.doubleGapMinMs) {
      // Unreasonably close to the first blink; treat as duplicate/jitter.
      this.hint = 'too_fast_ignored';
      return;
    }
    if (gap > c.doubleGapMaxMs) {
      // First blink was too long ago; this one starts a new attempt.
      this.blinks = [{ start, end, duration }];
      this.hint = 'one_blink';
      return;
    }
    this.blinks = [first, { start, end, duration }];
    this._decide('approve', 'double_blink', 'blink', end, {
      blinks: [first.duration, duration],
      gapMs: gap,
    });
  }

  _cancelClosure() {
    this.closedSince = null;
    this.closedNow = false;
  }

  /** Keyboard / accessibility override. Enter approves, Escape denies. */
  override(kind, now) {
    if (!this.started || this.phase === 'decided') return this.snapshot(now);
    if (kind === 'approve') {
      return this._decide('approve', 'keyboard_approve', 'keyboard', now, {});
    }
    return this._decide('deny', 'keyboard_deny', 'keyboard', now, {});
  }

  _decide(decision, reason, method, now, extra) {
    this.decision = {
      requestId: this.requestId,
      decision,
      reason,
      method,
      blinks: extra.blinks || this.blinks.map((b) => b.duration),
      gapMs: extra.gapMs ?? null,
      decidedAt: now,
      elapsedMs: now - this.startedAt,
    };
    this.phase = 'decided';
    this._cancelClosure();
    return this.snapshot(now);
  }

  snapshot(now) {
    const t = Number.isFinite(now) ? now : this.startedAt;
    return {
      requestId: this.requestId,
      phase: this.phase,
      started: this.started,
      startedAt: this.startedAt,
      timeoutAt: this.timeoutAt,
      timeoutMs: this.timeoutMs ?? this.cfg.timeoutMs,
      armedAt: this.armedAt,
      armDeadline: this.armDeadline,
      facePresent: this.faceLastSeenAt != null && t != null && t - this.faceLastSeenAt <= this.cfg.faceLossResetMs,
      faceStableSince: this.faceSince,
      blinks: this.blinks.map((b) => b.duration),
      pendingBlink: this.closedSince != null,
      closedForMs: this.closedSince != null ? Math.max(0, t - this.closedSince) : 0,
      baselineEar: this.baselineEar,
      hint: this.hint,
      decision: this.decision,
    };
  }
}

module.exports = { BlinkMachine, DEFAULTS };
