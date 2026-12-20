'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AuditLog } = require('../src/audit');
const config = require('../src/config');

test('audit log appends JSONL, keeps order and restrictive permissions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkgate-audit-'));
  try {
    const file = path.join(dir, 'nested', 'audit.jsonl');
    const log = new AuditLog(file);
    await log.append({ id: '1', decision: 'deny', reason: 'timeout', action: 'a' });
    await log.append({ id: '2', decision: 'approve', reason: 'double_blink', action: 'b' });
    const rows = log.recent(10);
    assert.deepEqual(rows.map((r) => r.id), ['1', '2']);
    const raw = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(raw.length, 2);
    assert.equal((fs.statSync(file).mode & 0o777), 0o600);
    assert.equal(log.recent(1).length, 1);
    assert.equal(log.recent(1)[0].id, '2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit log recent() is empty when missing', () => {
  const log = new AuditLog(path.join(os.tmpdir(), `missing-${process.pid}-${Date.now()}`, 'audit.jsonl'));
  assert.deepEqual(log.recent(), []);
});

test('config stores consent and API key with 0600 permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkgate-config-'));
  const prevDir = process.env.BLINKGATE_CONFIG_DIR;
  const prevKey = process.env.SMARTSPECTRA_API_KEY;
  try {
    process.env.BLINKGATE_CONFIG_DIR = dir;
    delete process.env.SMARTSPECTRA_API_KEY;
    assert.deepEqual(config.readConfig(), {});

    const cfg = config.updateConfig({ smartspectraApiKey: 'sk-test-123456789' });
    assert.equal(cfg.smartspectraApiKey, 'sk-test-123456789');
    assert.equal(config.readConfig().smartspectraApiKey, 'sk-test-123456789');
    assert.equal((fs.statSync(config.configPath()).mode & 0o777), 0o600);
    assert.equal(config.resolveApiKey(), 'sk-test-123456789');

    // Environment variable takes precedence over the stored key.
    process.env.SMARTSPECTRA_API_KEY = 'env-key';
    assert.equal(config.resolveApiKey(), 'env-key');
    delete process.env.SMARTSPECTRA_API_KEY;

    const consented = config.recordConsent(true);
    assert.equal(consented.consent.accepted, true);
    assert.equal(config.readConfig().smartspectraApiKey, 'sk-test-123456789');
    // Consent must never smuggle extra unrelated fields away.
    assert.ok(consented.consent.at);
    assert.equal(config.resolveApiKey(), 'sk-test-123456789');
  } finally {
    if (prevDir === undefined) delete process.env.BLINKGATE_CONFIG_DIR; else process.env.BLINKGATE_CONFIG_DIR = prevDir;
    if (prevKey === undefined) delete process.env.SMARTSPECTRA_API_KEY; else process.env.SMARTSPECTRA_API_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
