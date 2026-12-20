'use strict';

// Eye Aspect Ratio (EAR) helpers for MediaPipe-style 478-point face landmarks,
// as emitted by the SmartSpectra SDK `FACE_LANDMARKS` metric.
//
// Landmark indices (MediaPipe FaceMesh):
//   Left eye : outer 33, inner 133, upper 159, lower 145
//   Right eye: inner 362, outer 263, upper 386, lower 374
// Coordinates are pixel positions in the camera frame; EAR is a ratio so it is
// invariant to image scale and position.

const LEFT_EYE = Object.freeze({ outer: 33, inner: 133, upper: 159, lower: 145 });
const RIGHT_EYE = Object.freeze({ inner: 362, outer: 263, upper: 386, lower: 374 });
const MIN_LANDMARKS = 387;

function toPoint(p) {
  if (!p) return null;
  if (Array.isArray(p)) {
    const x = Number(p[0]);
    const y = Number(p[1]);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  if (typeof p === 'object') {
    const x = Number(p.x);
    const y = Number(p.y);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  return null;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Compute the mean Eye Aspect Ratio of both eyes from 478 face landmarks.
 * Returns null when landmarks are missing/malformed or eye width degenerates.
 */
function computeEAR(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < MIN_LANDMARKS) return null;

  const lOuter = toPoint(landmarks[LEFT_EYE.outer]);
  const lInner = toPoint(landmarks[LEFT_EYE.inner]);
  const lUpper = toPoint(landmarks[LEFT_EYE.upper]);
  const lLower = toPoint(landmarks[LEFT_EYE.lower]);
  const rInner = toPoint(landmarks[RIGHT_EYE.inner]);
  const rOuter = toPoint(landmarks[RIGHT_EYE.outer]);
  const rUpper = toPoint(landmarks[RIGHT_EYE.upper]);
  const rLower = toPoint(landmarks[RIGHT_EYE.lower]);

  if (!lOuter || !lInner || !lUpper || !lLower || !rInner || !rOuter || !rUpper || !rLower) {
    return null;
  }

  const lWidth = distance(lOuter, lInner);
  const rWidth = distance(rInner, rOuter);
  if (lWidth < 1e-6 || rWidth < 1e-6) return null;

  const lEar = distance(lUpper, lLower) / lWidth;
  const rEar = distance(rUpper, rLower) / rWidth;
  const ear = (lEar + rEar) / 2;
  return Number.isFinite(ear) ? ear : null;
}

module.exports = { computeEAR, LEFT_EYE, RIGHT_EYE, MIN_LANDMARKS };
