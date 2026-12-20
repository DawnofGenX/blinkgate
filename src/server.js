'use strict';

// Local approval HTTP server for BlinkGate.
// Binds loopback only. Any local agent/tool can POST /ask and block until a
// human resolves the request with a deliberate double-blink (or keyboard
// fallback), or the request times out (always deny).

const http = require('http');
const crypto = require('crypto');

const MAX_BODY = 16 * 1024;

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function cleanText(value, max = 500) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, max);
}

/**
 * @param {object} opts
 * @param {number} [opts.port] 0 for ephemeral port
 * @param {string} [opts.host] defaults to 127.0.0.1
 * @param {(req: {id:string, action:string, detail:string, timeoutMs:number}) => Promise<object>} opts.ask
 * @param {number} [opts.defaultTimeoutMs]
 * @param {number} [opts.minTimeoutMs]
 * @param {number} [opts.maxTimeoutMs]
 * @param {string} [opts.version]
 * @param {string} [opts.authToken] optional shared token required in X-BlinkGate-Token
 */
function createApprovalServer(opts) {
  const host = opts.host || '127.0.0.1';
  const defaultTimeoutMs = opts.defaultTimeoutMs || 20000;
  const minTimeoutMs = opts.minTimeoutMs || 1000;
  const maxTimeoutMs = opts.maxTimeoutMs || 60000;
  const authToken = opts.authToken || process.env.BLINKGATE_TOKEN || null;
  const version = opts.version || '1.0.0';

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'blinkgate', version });
      }
      if (req.method !== 'POST' || url.pathname !== '/ask') {
        return sendJson(res, 404, { error: 'not_found' });
      }
      // Drive-by browser protection: a cross-origin fetch with JSON content
      // type is preflighted and our server never answers CORS. Also reject
      // anything that self-identifies as a browser origin.
      if (req.headers.origin) {
        return sendJson(res, 403, { error: 'browser_origin_forbidden' });
      }
      if (authToken && req.headers['x-blinkgate-token'] !== authToken) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const ctype = String(req.headers['content-type'] || '');
      if (!ctype.toLowerCase().startsWith('application/json')) {
        return sendJson(res, 415, { error: 'content_type_must_be_application_json' });
      }
      const raw = await readBody(req);
      let body;
      try { body = raw ? JSON.parse(raw) : {}; } catch {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      const action = cleanText(body.action, 500);
      if (!action) return sendJson(res, 400, { error: 'action_required' });
      const detail = cleanText(body.detail, 500);
      let timeoutMs = Number(body.timeoutMs);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = defaultTimeoutMs;
      timeoutMs = Math.max(minTimeoutMs, Math.min(maxTimeoutMs, Math.round(timeoutMs)));

      const id = crypto.randomUUID();
      const askReq = { id, action, detail, timeoutMs };

      // Hard safety net slightly after the window's own timeout, in case the
      // UI side never answers.
      let hardTimer;
      const timeoutDecision = () => ({
        id,
        decision: 'deny',
        reason: 'timeout',
        method: 'timeout',
        blinks: [],
        gapMs: null,
        action,
      });
      const raced = await Promise.race([
        Promise.resolve().then(() => opts.ask(askReq)),
        new Promise((resolve) => { hardTimer = setTimeout(() => resolve(timeoutDecision()), timeoutMs + 500); }),
      ]);
      clearTimeout(hardTimer);
      const result = raced && typeof raced === 'object' ? raced : timeoutDecision();
      const decision = result.decision === 'approve' ? 'approve' : 'deny';
      return sendJson(res, 200, {
        id,
        decision,
        reason: result.reason || (decision === 'approve' ? 'approved' : 'denied'),
        method: result.method || 'unknown',
        blinks: Array.isArray(result.blinks) ? result.blinks : [],
        gapMs: Number.isFinite(result.gapMs) ? result.gapMs : null,
        action,
        timeoutMs,
      });
    } catch (err) {
      if (err && err.status) return sendJson(res, err.status, { error: err.message });
      console.error('[blinkgate] server error:', err && err.message);
      if (!res.headersSent) return sendJson(res, 500, { error: 'internal_error' });
      try { res.end(); } catch { /* ignore */ }
    }
  });

  return {
    server,
    host,
    listen(port = opts.port ?? 47831) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({ port: addr.port, host: addr.address });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createApprovalServer, cleanText };
