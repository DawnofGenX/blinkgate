#!/usr/bin/env node
'use strict';

// Verifies the Pi extension end-to-end against the real BlinkGate HTTP server
// contract, without needing Pi installed: bundles the TS extension, mocks the
// `@earendil-works/pi-coding-agent` helpers, and exercises allow/deny/
// fail-closed/fail-open paths.

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const esbuild = require('esbuild');
const { createApprovalServer } = require('../src/server');

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkgate-pi-ext-'));
  const outfile = path.join(tmpDir, 'blinkgate-ext.cjs');
  let srv;
  try {
    let askCalls = 0;
    srv = createApprovalServer({
      port: 0,
      version: 'pi-ext-test',
      ask: async (req) => {
        askCalls++;
        if (req.action.includes('approve-me')) {
          return { decision: 'approve', reason: 'double_blink', method: 'blink', blinks: [140, 150], gapMs: 250 };
        }
        return { decision: 'deny', reason: 'long_blink', method: 'blink' };
      },
    });
    const { port } = await srv.listen(0);
    process.env.BLINKGATE_PORT = String(port);

    esbuild.buildSync({
      entryPoints: [path.join(__dirname, '..', 'integrations', 'pi', 'blinkgate.ts')],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      outfile,
      external: ['@earendil-works/pi-coding-agent'],
      logLevel: 'warning',
    });

    const origLoad = Module._load;
    Module._load = function patched(request) {
      if (request === '@earendil-works/pi-coding-agent') {
        return {
          isToolCallEventType: (name, event) => !!event && event.type === 'tool_call' && event.toolName === name,
        };
      }
      return origLoad.apply(this, arguments);
    };

    let extension;
    try {
      extension = require(outfile).default;
    } finally {
      Module._load = origLoad;
    }

    let handler = null;
    extension({ on: (ev, fn) => { if (ev === 'tool_call') handler = fn; } });
    assert.equal(typeof handler, 'function', 'extension registers a tool_call handler');

    const notices = [];
    const ctx = { cwd: '/tmp', ui: { notify: (...args) => notices.push(args) } };
    const bash = (command) => ({ type: 'tool_call', toolName: 'bash', input: { command } });

    // 1. Ordinary commands are not gated and never hit the server.
    assert.equal(await handler(bash('ls -la'), ctx), undefined);
    assert.equal(askCalls, 0, 'safe command must not ask');

    // 2. Non-bash tools are ignored.
    assert.equal(await handler({ type: 'tool_call', toolName: 'write', input: { path: 'x' } }, ctx), undefined);

    // 3. Risky command approved via the server -> allowed.
    assert.equal(await handler(bash('echo approve-me && rm -rf build'), ctx), undefined);
    assert.equal(askCalls, 1);
    assert.equal(notices.length, 1);

    // 4. Risky command denied -> blocked with a clear reason.
    const denied = await handler(bash('git push --force origin main'), ctx);
    assert.equal(denied.block, true);
    assert.match(denied.reason, /BlinkGate denied \(long_blink\)/);

    // 5. Server unreachable -> fail closed by default.
    await srv.close();
    srv = null;
    const unreachable = await handler(bash('rm -rf /tmp/some-dir'), ctx);
    assert.equal(unreachable.block, true);
    assert.match(unreachable.reason, /blocked \(fail closed\)/i);

    // 6. Explicit opt-in fail-open.
    process.env.BLINKGATE_FAIL_OPEN = '1';
    assert.equal(await handler(bash('rm -rf /tmp/some-dir'), ctx), undefined);
    delete process.env.BLINKGATE_FAIL_OPEN;

    console.log('PI_EXTENSION_TEST PASS', JSON.stringify({ askCalls, notices: notices.length, failClosed: true, failOpen: true }));
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('PI_EXTENSION_TEST FAIL', err);
  process.exit(1);
});
