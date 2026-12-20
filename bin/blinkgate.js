#!/usr/bin/env node
'use strict';

// BlinkGate CLI — talk to a running BlinkGate overlay from any agent or shell.
//
//   blinkgate ask "<action>" [--detail "..."] [--timeout ms] [--json]
//   blinkgate status
//   blinkgate log [--limit N]
//   blinkgate set-key <SMARTSPECTRA_API_KEY>
//   blinkgate consent reset
//
// Exit codes for `ask`: 0 = approved, 1 = denied/timeout, 2 = BlinkGate not
// reachable (fail closed — treat as denied). For gating agents, `ask` only
// returns 0 on an explicit human approval.

const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = Number(process.env.BLINKGATE_PORT || 47831);
const HOST = '127.0.0.1';

function usage() {
  console.log(`BlinkGate CLI

Usage:
  blinkgate ask "<action>" [--detail "..."] [--timeout ms] [--json]
      Ask the human to approve an action with a double blink.
      Exit 0 = approved, 1 = denied, 2 = BlinkGate not reachable.

  blinkgate status
      Check whether the BlinkGate overlay is listening.

  blinkgate log [--limit N]
      Show recent local audit decisions (no video is ever stored).

  blinkgate set-key <SMARTSPECTRA_API_KEY>
      Store your SmartSpectra API key in the local config (mode 0600).
      You can also use the SMARTSPECTRA_API_KEY environment variable.

  blinkgate consent reset
      Clear stored camera consent so the consent screen shows again.

Environment:
  BLINKGATE_PORT      local approval port (default ${PORT})
  BLINKGATE_TOKEN     optional shared token, sent as X-BlinkGate-Token
  BLINKGATE_DATA_DIR  directory for the local audit log
`);
}

function requestJson(method, pathname, body, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    if (process.env.BLINKGATE_TOKEN) headers['X-BlinkGate-Token'] = process.env.BLINKGATE_TOKEN;
    const req = http.request({ host: HOST, port: PORT, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseFlags(argv) {
  const rest = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--detail' || a === '--timeout' || a === '--limit' || a === '--port') {
      flags[a.slice(2)] = argv[++i];
    } else if (a === '--help' || a === '-h') flags.help = true;
    else rest.push(a);
  }
  return { rest, flags };
}

function configPath() {
  const base = process.env.BLINKGATE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'blinkgate');
  return path.join(base, 'config.json');
}

function readConfigFile() {
  try {
    const d = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch { return {}; }
}

function writeConfigFile(cfg) {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* best effort */ }
}

function maskKey(key) {
  if (!key) return '(none)';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const { rest, flags } = parseFlags(argv);
  if (!cmd || cmd === 'help' || cmd === '--help' || flags.help) { usage(); process.exit(0); }

  if (cmd === 'status') {
    try {
      const res = await requestJson('GET', '/health', undefined, 2000);
      if (res.status === 200 && res.body.ok) {
        console.log(`BlinkGate v${res.body.version || '?'} is running on 127.0.0.1:${PORT}`);
        process.exit(0);
      }
      console.error(`Unexpected response from BlinkGate: HTTP ${res.status}`);
      process.exit(1);
    } catch (err) {
      console.error(`BlinkGate is not running on 127.0.0.1:${PORT} (${err.code || err.message})`);
      process.exit(1);
    }
  }

  if (cmd === 'ask') {
    const action = (rest[0] || '').trim();
    if (!action) { console.error('Usage: blinkgate ask "<action>"'); process.exit(2); }
    const timeoutMs = flags.timeout ? Math.round(Number(flags.timeout)) : undefined;
    try {
      const res = await requestJson('POST', '/ask', {
        action,
        detail: flags.detail || '',
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
      }, Number.isFinite(timeoutMs) ? timeoutMs + 60000 : 420000);
      if (res.status !== 200) {
        console.error(`BlinkGate error (HTTP ${res.status}): ${res.body.error || 'unknown error'}`);
        process.exit(2);
      }
      const r = res.body;
      if (flags.json) {
        console.log(JSON.stringify(r, null, 2));
      } else if (r.decision === 'approve') {
        console.log(`✓ APPROVED (${r.reason}, ${r.method})`);
      } else {
        console.log(`✕ DENIED (${r.reason}, ${r.method})`);
      }
      process.exit(r.decision === 'approve' ? 0 : 1);
    } catch (err) {
      console.error(`BlinkGate is not reachable on 127.0.0.1:${PORT} — failing closed (${err.code || err.message}).`);
      process.exit(2);
    }
  }

  if (cmd === 'log') {
    const { AuditLog } = require('../src/audit');
    const limit = Math.max(1, Math.min(200, Number(flags.limit || 20) || 20));
    const rows = new AuditLog().recent(limit);
    if (flags.json) { console.log(JSON.stringify(rows, null, 2)); process.exit(0); }
    if (!rows.length) { console.log('No decisions logged yet.'); process.exit(0); }
    for (const r of rows) {
      console.log(`${r.ts}  ${r.decision === 'approve' ? 'APPROVE' : 'DENY   '}  ${String(r.reason || '').padEnd(18)} ${String(r.method || '').padEnd(8)}  ${r.action}`);
    }
    process.exit(0);
  }

  if (cmd === 'set-key') {
    const key = (rest[0] || '').trim();
    if (!key) { console.error('Usage: blinkgate set-key <SMARTSPECTRA_API_KEY>'); process.exit(2); }
    const cfg = readConfigFile();
    cfg.smartspectraApiKey = key;
    writeConfigFile(cfg);
    console.log(`Saved SmartSpectra API key (${maskKey(key)}) to ${configPath()}`);
    console.log('Restart BlinkGate for it to take effect. Telemetry is disabled by BlinkGate.');
    process.exit(0);
  }

  if (cmd === 'consent') {
    if (rest[0] === 'reset') {
      const cfg = readConfigFile();
      delete cfg.consent;
      writeConfigFile(cfg);
      console.log('Camera consent cleared. BlinkGate will show the consent screen again on the next request.');
      process.exit(0);
    }
    console.error('Usage: blinkgate consent reset');
    process.exit(2);
  }

  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(2);
}

main();
