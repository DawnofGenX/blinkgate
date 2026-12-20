'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApprovalServer } = require('../src/server');

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* raw */ }
        resolve({ status: res.statusCode, body: parsed, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }).on('error', reject);
  });
}

async function withServer(opts, fn) {
  const server = createApprovalServer({ port: 0, version: 'test', ...opts });
  const { port } = await server.listen(0);
  try { return await fn(port); } finally { await server.close(); }
}

test('health endpoint reports service', async () => {
  await withServer({ ask: async () => ({ decision: 'approve' }) }, async (port) => {
    const res = await get(port, '/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.service, 'blinkgate');
  });
});

test('ask forwards sanitized request and returns approval', async () => {
  let seen = null;
  await withServer({
    ask: async (req) => {
      seen = req;
      return { decision: 'approve', reason: 'double_blink', method: 'blink', blinks: [140, 150], gapMs: 260 };
    },
  }, async (port) => {
    const res = await post(port, '/ask', { action: '  rm -rf build  ', detail: 'cwd /x', timeoutMs: 5000 });
    assert.equal(res.status, 200);
    assert.equal(res.body.decision, 'approve');
    assert.equal(res.body.reason, 'double_blink');
    assert.deepEqual(res.body.blinks, [140, 150]);
    assert.equal(res.body.gapMs, 260);
    assert.equal(res.body.action, 'rm -rf build');
    assert.equal(seen.action, 'rm -rf build');
    assert.equal(seen.detail, 'cwd /x');
    assert.equal(seen.timeoutMs, 5000);
    assert.ok(seen.id);
  });
});

test('handler denial passes through; unknown decision strings become deny', async () => {
  await withServer({ ask: async () => ({ decision: 'deny', reason: 'long_blink', method: 'blink' }) }, async (port) => {
    const res = await post(port, '/ask', { action: 'deploy' });
    assert.equal(res.status, 200);
    assert.equal(res.body.decision, 'deny');
    assert.equal(res.body.reason, 'long_blink');
  });
  await withServer({ ask: async () => ({ decision: 'weird' }) }, async (port) => {
    const res = await post(port, '/ask', { action: 'deploy' });
    assert.equal(res.body.decision, 'deny');
  });
});

test('timeoutMs is clamped to [min, max]', async () => {
  let seen = null;
  await withServer({ ask: async (req) => { seen = req; return { decision: 'approve' }; } }, async (port) => {
    await post(port, '/ask', { action: 'x', timeoutMs: 5 });
    assert.equal(seen.timeoutMs, 1000);
    await post(port, '/ask', { action: 'x', timeoutMs: 999999 });
    assert.equal(seen.timeoutMs, 60000);
    await post(port, '/ask', { action: 'x' });
    assert.equal(seen.timeoutMs, 20000);
  });
});

test('hard safety timeout denies when handler hangs', async () => {
  const server = createApprovalServer({
    port: 0, version: 'test',
    ask: () => new Promise(() => {}), // never resolves
  });
  const { port } = await server.listen(0);
  try {
    const started = Date.now();
    const res = await post(port, '/ask', { action: 'hang', timeoutMs: 1000 });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.equal(res.body.decision, 'deny');
    assert.equal(res.body.reason, 'timeout');
    assert.ok(elapsed >= 1400 && elapsed < 4000, `elapsed=${elapsed}`);
  } finally { await server.close(); }
});

test('rejects invalid requests', async () => {
  await withServer({ ask: async () => ({ decision: 'approve' }) }, async (port) => {
    assert.equal((await post(port, '/ask', { action: '' })).status, 400);
    assert.equal((await post(port, '/ask', '{not json')).status, 400);
    assert.equal((await post(port, '/ask', { action: 'x' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(port, '/ask', { action: 'x' }, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post(port, '/nope', { action: 'x' })).status, 404);
  });
});

test('optional shared token is enforced when configured', async () => {
  await withServer({ ask: async () => ({ decision: 'approve' }), authToken: 's3cret' }, async (port) => {
    assert.equal((await post(port, '/ask', { action: 'x' })).status, 401);
    assert.equal((await post(port, '/ask', { action: 'x' }, { 'X-BlinkGate-Token': 'wrong' })).status, 401);
    const ok = await post(port, '/ask', { action: 'x' }, { 'X-BlinkGate-Token': 's3cret' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.decision, 'approve');
  });
});
