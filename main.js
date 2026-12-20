'use strict';

// BlinkGate — hands-free double-blink approval gate for AI agent actions.
// Electron main process: hidden overlay window, local approval HTTP server,
// fail-closed pending state, consent storage, and the local audit log.

const { app, BrowserWindow, session, ipcMain, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { randomUUID } = require('crypto');

const VERSION = '1.0.0';
const E2E = process.env.BLINKGATE_E2E === '1';

// Keep automated tests fully self-contained in a throwaway directory.
if (E2E) {
  if (!process.env.BLINKGATE_CONFIG_DIR) {
    process.env.BLINKGATE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkgate-e2e-config-'));
  }
  if (!process.env.BLINKGATE_DATA_DIR) {
    process.env.BLINKGATE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkgate-e2e-data-'));
  }
}

const MOCK = process.env.BLINKGATE_MOCK === '1' || E2E;
const REQUESTED_PORT = Number(process.env.BLINKGATE_PORT || 47831);
const DEFAULT_TIMEOUT_MS = Number(process.env.BLINKGATE_TIMEOUT_MS || 20000);

const { createApprovalServer } = require('./src/server');
const { AuditLog } = require('./src/audit');
const { readConfig, recordConsent, resolveApiKey } = require('./src/config');

app.setName('BlinkGate');
if (!E2E && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let win = null;
let cfg = null;
let audit = null;
let server = null;
let currentPort = null;
let pending = null;
let hideTimer = null;
let quitting = false;
let rendererLoaded = false;
let bindSmartSpectraIpc = null;

try {
  ({ bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main'));
} catch (err) {
  console.error('[blinkgate] SmartSpectra main bridge unavailable:', err && err.message);
}

let sdkVersion = '';
try { sdkVersion = require('@smartspectra/node-sdk/package.json').version || ''; } catch { /* optional */ }

// ---------------------------------------------------------------------------
// Runtime config handed to the renderer
// ---------------------------------------------------------------------------
function runtimeConfig() {
  const consent = !!(cfg && cfg.consent && cfg.consent.accepted);
  const apiKey = resolveApiKey(cfg);
  return {
    version: VERSION,
    sdkVersion,
    mock: MOCK,
    e2e: E2E,
    consent,
    consentAt: consent ? cfg.consent.at : null,
    hasApiKey: !!apiKey,
    // Only the local renderer receives this, only after consent, only when
    // actually driving the camera SDK.
    apiKey: (!MOCK && consent) ? apiKey : '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    port: currentPort,
  };
}

// ---------------------------------------------------------------------------
// Window management
// ---------------------------------------------------------------------------
function positionWindow() {
  if (!win || win.isDestroyed()) return;
  try {
    const display = screen.getPrimaryDisplay();
    const area = display.workArea;
    const [w, h] = win.getSize();
    win.setPosition(Math.round(area.x + area.width - w - 24), Math.round(area.y + area.height - h - 24));
  } catch { /* positioning is best effort */ }
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  positionWindow();
  win.show();
  win.focus();
  win.setAlwaysOnTop(true, 'floating');
}

function hideWindow() {
  if (win && !win.isDestroyed()) win.hide();
}

function sendRequestToRenderer() {
  if (!pending || !win || win.isDestroyed() || !rendererLoaded) return;
  win.webContents.send('blinkgate:request', {
    id: pending.id,
    action: pending.action,
    detail: pending.detail,
    timeoutMs: pending.effectiveTimeoutMs,
    ...runtimeConfig(),
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 520,
    height: 620,
    show: false,
    frame: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#0b0f14',
    title: 'BlinkGate',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      spellcheck: false,
      webSecurity: true,
    },
  });

  if (bindSmartSpectraIpc) {
    try { bindSmartSpectraIpc(win); } catch (err) {
      console.error('[blinkgate] bindSmartSpectraIpc failed:', err && err.message);
    }
  }

  win.setAlwaysOnTop(true, 'floating');
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* optional */ }
  win.setMenuBarVisibility(false);

  // Only ever render the bundled page; never navigate or open popups.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  // Keyboard is handled in the page; keep DevTools out of normal use.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') event.preventDefault();
  });

  win.webContents.on('did-finish-load', () => {
    rendererLoaded = true;
    sendRequestToRenderer();
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[blinkgate] renderer gone:', details && details.reason);
    if (pending) resolvePending({ decision: 'deny', reason: 'renderer_gone', method: 'system' });
  });

  win.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      hideWindow();
    }
  });
  win.on('closed', () => {
    win = null;
    rendererLoaded = false;
    if (pending) resolvePending({ decision: 'deny', reason: 'window_closed', method: 'system' });
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function setupPermissions() {
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
    const mediaTypes = (details && details.mediaTypes) || [];
    const cameraOnly = mediaTypes.length === 1 && mediaTypes[0] === 'video';
    const localPage = url.startsWith('file://') && url.endsWith('/renderer/index.html');
    callback(permission === 'media' && cameraOnly && localPage);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    const url = (wc && wc.getURL()) || requestingOrigin || '';
    return permission === 'media' && url.startsWith('file://') && url.endsWith('/renderer/index.html');
  });
}

// ---------------------------------------------------------------------------
// Pending approval lifecycle (fail closed)
// ---------------------------------------------------------------------------
function resolvePending(partial) {
  if (!pending) return;
  const p = pending;
  pending = null;
  clearTimeout(p.timer);

  const decision = partial.decision === 'approve' ? 'approve' : 'deny';
  const record = {
    id: p.id,
    ts: new Date().toISOString(),
    action: p.action,
    detail: p.detail || '',
    decision,
    reason: partial.reason || (decision === 'approve' ? 'approved' : 'denied'),
    method: partial.method || 'unknown',
    blinks: Array.isArray(partial.blinks) ? partial.blinks.slice(0, 4).map((n) => Math.round(Number(n) || 0)) : [],
    gapMs: Number.isFinite(partial.gapMs) ? Math.round(partial.gapMs) : null,
    elapsedMs: Date.now() - p.startedAt,
    mock: MOCK,
    version: VERSION,
  };

  const result = {
    id: record.id,
    decision: record.decision,
    reason: record.reason,
    method: record.method,
    blinks: record.blinks,
    gapMs: record.gapMs,
    action: record.action,
  };

  if (audit) {
    audit.append(record).catch((err) => console.error('[blinkgate] audit append failed:', err && err.message));
  }
  p.resolve(result);

  if (win && !win.isDestroyed()) {
    win.webContents.send('blinkgate:resolved', record);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!pending) hideWindow(); }, 1600);
  }
}

function ask(req) {
  if (pending) {
    // Exactly one pending approval at a time; anything concurrent is denied.
    const busy = {
      id: req.id,
      ts: new Date().toISOString(),
      action: req.action,
      detail: req.detail || '',
      decision: 'deny',
      reason: 'busy',
      method: 'system',
      blinks: [],
      gapMs: null,
      elapsedMs: 0,
      mock: MOCK,
      version: VERSION,
    };
    if (audit) audit.append(busy).catch(() => {});
    return Promise.resolve({
      id: req.id,
      decision: 'deny',
      reason: 'busy',
      method: 'system',
      blinks: [],
      gapMs: null,
      action: req.action,
    });
  }

  const consent = !!(cfg && cfg.consent && cfg.consent.accepted);
  // Give a first-time user time to read the consent screen.
  const effectiveTimeoutMs = consent ? req.timeoutMs : Math.max(req.timeoutMs, 60000);
  const p = {
    ...req,
    effectiveTimeoutMs,
    startedAt: Date.now(),
  };

  return new Promise((resolve) => {
    p.resolve = resolve;
    pending = p;
    p.timer = setTimeout(() => {
      // Safety net slightly after the window's own timeout (or right on it
      // when the renderer never loaded).
      if (pending === p) resolvePending({ decision: 'deny', reason: 'timeout', method: 'timeout' });
    }, effectiveTimeoutMs + (rendererLoaded ? 300 : 0));

    showWindow();
    sendRequestToRenderer();
  });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('blinkgate:set-consent', (_event, accepted) => {
  cfg = recordConsent(accepted === true);
  return runtimeConfig();
});

ipcMain.handle('blinkgate:runtime', () => runtimeConfig());

ipcMain.on('blinkgate:decision', (_event, decision) => {
  if (!pending || !decision || typeof decision !== 'object') return;
  if (decision.id !== pending.id) return;
  resolvePending(decision);
});

// ---------------------------------------------------------------------------
// E2E harness (mock signals, real HTTP server, real overlay renderer)
// ---------------------------------------------------------------------------
function postAsk(payload, hardTimeoutMs) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1',
      port: currentPort,
      path: '/ask',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch (err) { reject(err); }
      });
    });
    req.setTimeout(hardTimeoutMs + 4000, () => req.destroy(new Error('http client timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

function waitForRendererReady(timeoutMs = 10000) {
  if (rendererLoaded) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (rendererLoaded) { clearInterval(timer); resolve(); }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('renderer did not load')); }
    }, 50);
  });
}

async function runE2e() {
  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    console.log(`E2E_CHECK ${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`);
  };
  try {
    await waitForRendererReady();
    await new Promise((r) => setTimeout(r, 400));

    const r1 = await postAsk({ action: 'auto-approve: run rm -rf build/', timeoutMs: 9000 }, 9000);
    record('double_blink_approves', r1.status === 200 && r1.body.decision === 'approve' && r1.body.reason === 'double_blink' && r1.body.blinks.length === 2, r1.body);

    const r2 = await postAsk({ action: 'auto-long: sign out everywhere', timeoutMs: 9000 }, 9000);
    record('long_blink_denies', r2.status === 200 && r2.body.decision === 'deny' && r2.body.reason === 'long_blink', r2.body);

    const r3 = await postAsk({ action: 'auto-timeout: deploy production', timeoutMs: 1800 }, 1800);
    record('timeout_denies', r3.status === 200 && r3.body.decision === 'deny' && r3.body.reason === 'timeout', r3.body);

    const r4 = await postAsk({ action: 'auto-window: delete branch', timeoutMs: 7000 }, 7000);
    record('window_expiry_denies', r4.status === 200 && r4.body.decision === 'deny' && ['window_expired', 'second_blink_missing'].includes(r4.body.reason), r4.body);

    // Drive-by/origin protection + validation checks.
    const r5 = await postAsk({ action: '' }, 2000);
    record('empty_action_rejected', r5.status === 400, r5.body);

    let auditRows = [];
    const auditWaitStart = Date.now();
    while (Date.now() - auditWaitStart < 1500) {
      auditRows = audit.recent(10);
      if (auditRows.length >= 4) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    record('audit_logged_decisions', auditRows.length === 4 && auditRows.every((e) => !('frames' in e) && typeof e.decision === 'string'), auditRows.map((e) => `${e.decision}:${e.reason}`));

    const failed = checks.filter((c) => !c.ok);
    console.log(`E2E_SUMMARY ${JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, checks })}`);
    await server.close();
    quitting = true;
    app.exit(failed.length ? 1 : 0);
  } catch (err) {
    console.error('E2E_SUMMARY', JSON.stringify({ error: err && err.message, checks }));
    try { await server.close(); } catch { /* ignore */ }
    quitting = true;
    app.exit(1);
  }
}

// ---------------------------------------------------------------------------
// App startup
// ---------------------------------------------------------------------------
app.whenReady().then(async () => {
  try {
    cfg = readConfig();
  } catch (err) {
    console.error('[blinkgate] config read failed, using defaults:', err && err.message);
    cfg = {};
  }
  if (E2E) cfg = recordConsent(true);

  audit = new AuditLog();
  setupPermissions();
  createWindow();

  server = createApprovalServer({
    port: REQUESTED_PORT,
    ask,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    version: VERSION,
  });

  try {
    const addr = await server.listen(REQUESTED_PORT);
    currentPort = addr.port;
  } catch (err) {
    console.error(`[blinkgate] could not bind 127.0.0.1:${REQUESTED_PORT} — ${err && err.message}`);
    app.exit(1);
    return;
  }

  console.log(`[blinkgate] v${VERSION} listening on http://127.0.0.1:${currentPort} (${MOCK ? 'MOCK SIGNALS' : 'SmartSpectra SDK'})`);
  if (MOCK && !E2E) console.log('[blinkgate] mock mode: camera SDK disabled; use the on-screen simulate buttons');

  if (E2E) runE2e();
});

app.on('second-instance', () => {
  if (pending) showWindow();
});

app.on('before-quit', () => {
  quitting = true;
  if (pending) resolvePending({ decision: 'deny', reason: 'app_quit', method: 'system' });
  clearTimeout(hideTimer);
});

app.on('window-all-closed', () => {
  if (!E2E) app.quit();
});

process.on('SIGINT', () => { quitting = true; app.quit(); });
process.on('SIGTERM', () => { quitting = true; app.quit(); });
