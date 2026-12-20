// preload.js — BlinkGate preload.
// Loads the official SmartSpectra preload bridge (exposes
// window.__smartspectraBridge for the renderer SDK) and adds BlinkGate's own
// tightly-scoped IPC surface. No Node APIs are exposed to the page.

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Side-effect: exposes window.__smartspectraBridge (required by
// @smartspectra/node-sdk/renderer).
require('@smartspectra/node-sdk/preload');

contextBridge.exposeInMainWorld('blinkgate', {
  onRequest(callback) {
    ipcRenderer.on('blinkgate:request', (_event, payload) => callback(payload));
  },
  onResolved(callback) {
    ipcRenderer.on('blinkgate:resolved', (_event, record) => callback(record));
  },
  decision(decision) {
    ipcRenderer.send('blinkgate:decision', decision);
  },
  setConsent(accepted) {
    return ipcRenderer.invoke('blinkgate:set-consent', accepted === true);
  },
  runtime() {
    return ipcRenderer.invoke('blinkgate:runtime');
  },
});
