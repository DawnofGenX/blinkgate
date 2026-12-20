#!/usr/bin/env node
'use strict';

// Live SmartSpectra SDK smoke test (video-fed, headless).
//
// Feeds a recorded video through the real Node SDK with the exact metrics
// BlinkGate requests (FACE_LANDMARKS + BLINKING), decodes the payloads, and
// runs our EAR helper on the real landmarks. This proves the live signal
// pipeline (API key auth → native SDK → protobuf decode → computeEAR) without
// needing a camera.
//
// Usage:
//   SMARTSPECTRA_API_KEY=... node scripts/verify-live.js path/to/face-video.mp4
//   node bin/blinkgate.js set-key ... && node scripts/verify-live.js path/to/face-video.mp4

const fs = require('fs');
const { SmartSpectraSDK, MetricType, decodeMetrics } = require('@smartspectra/node-sdk');
const { computeEAR } = require('../src/landmarks');
const { resolveApiKey } = require('../src/config');

async function main() {
  const videoPath = process.argv[2];
  if (!videoPath) {
    console.error('Usage: node scripts/verify-live.js <recorded-video>');
    process.exit(2);
  }
  if (!fs.existsSync(videoPath)) {
    console.error(`Video not found: ${videoPath}`);
    process.exit(2);
  }
  const apiKey = resolveApiKey();
  if (!apiKey) {
    console.error('No SmartSpectra API key. Set SMARTSPECTRA_API_KEY or run: node bin/blinkgate.js set-key <KEY>');
    process.exit(2);
  }

  let metricEvents = 0;
  let landmarkMessages = 0;
  let landmarkFrames = 0;
  let blinkDetections = 0;
  let blinkingMessages = 0;
  const ears = [];
  let errors = [];

  const sdk = new SmartSpectraSDK({
    apiKey,
    requestedMetrics: [MetricType.FACE_LANDMARKS, MetricType.BLINKING],
    enableTelemetry: false,
    enableAccumulatedOutput: false,
  });

  sdk.on('metrics', (buf) => {
    metricEvents++;
    let metrics;
    try {
      metrics = decodeMetrics(buf);
    } catch (err) {
      errors.push(`decode: ${err.message}`);
      return;
    }
    if (!metrics || Buffer.isBuffer(metrics)) return;
    const landmarks = (metrics.face && metrics.face.landmarks) || [];
    for (const lm of landmarks) {
      landmarkMessages++;
      if (lm && Array.isArray(lm.value) && lm.value.length) {
        landmarkFrames++;
        const ear = computeEAR(lm.value);
        if (ear != null) ears.push(ear);
      }
    }
    const blinking = (metrics.face && metrics.face.blinking) || [];
    for (const b of blinking) {
      blinkingMessages++;
      if (b && b.detected === true) blinkDetections++;
    }
  });
  sdk.on('error', (code, message, retryable) => {
    errors.push(`sdk error code=${code} retryable=${retryable}: ${message}`);
    console.error(`[sdk error] code=${code} retryable=${retryable} ${message}`);
  });

  console.log(`[verify-live] feeding ${videoPath} through SmartSpectra SDK (FACE_LANDMARKS + BLINKING, telemetry off)…`);
  try {
    sdk.useFile(videoPath);
    sdk.start();
    sdk.waitUntilComplete(180000);
  } catch (err) {
    errors.push(`lifecycle: ${err && err.message ? err.message : err}`);
  }
  try { await sdk.destroy(); } catch { /* ignore */ }

  const sorted = ears.slice().sort((a, b) => a - b);
  const summary = {
    metricEvents,
    landmarkMessages,
    landmarkFrames,
    blinkingMessages,
    blinkDetections,
    earSamples: ears.length,
    earMin: sorted.length ? Number(sorted[0].toFixed(4)) : null,
    earMedian: sorted.length ? Number(sorted[Math.floor(sorted.length / 2)].toFixed(4)) : null,
    earMax: sorted.length ? Number(sorted[sorted.length - 1].toFixed(4)) : null,
    errors,
  };
  console.log('VERIFY_LIVE_SUMMARY ' + JSON.stringify(summary));

  const ok = metricEvents > 0 && landmarkFrames > 0 && ears.length > 0 && errors.length === 0;
  console.log(ok ? 'VERIFY_LIVE PASS' : 'VERIFY_LIVE FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('VERIFY_LIVE FAIL', err);
  process.exit(1);
});
