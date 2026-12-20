'use strict';

// Append-only local audit log for BlinkGate decisions.
// Deliberately stores no video, no images, no landmarks and no physiology —
// only what was asked and how the human resolved it.

const fs = require('fs');
const path = require('path');
const os = require('os');

function defaultDataDir() {
  if (process.env.BLINKGATE_DATA_DIR) return process.env.BLINKGATE_DATA_DIR;
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'blinkgate');
}

class AuditLog {
  constructor(filePath) {
    this.filePath = filePath || path.join(defaultDataDir(), 'audit.jsonl');
    this._queue = Promise.resolve();
  }

  ensureDir() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
  }

  append(entry) {
    const line = JSON.stringify(entry) + '\n';
    this._queue = this._queue.then(async () => {
      this.ensureDir();
      await fs.promises.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
    });
    return this._queue;
  }

  recent(limit = 20) {
    try {
      const text = fs.readFileSync(this.filePath, 'utf8');
      const rows = text.split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
      return rows.slice(-limit);
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
  }
}

module.exports = { AuditLog, defaultDataDir };
