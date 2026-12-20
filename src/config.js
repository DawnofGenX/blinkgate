'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

function configDir() {
  if (process.env.BLINKGATE_CONFIG_DIR) return process.env.BLINKGATE_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'blinkgate');
}

function configPath() {
  return path.join(configDir(), 'config.json');
}

function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw new Error(`Could not read ${configPath()}: ${err.message}`);
  }
}

function writeConfig(next) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = `${configPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, configPath());
  try { fs.chmodSync(configPath(), 0o600); } catch { /* best effort on odd filesystems */ }
  return next;
}

function updateConfig(patch) {
  const next = { ...readConfig(), ...patch };
  return writeConfig(next);
}

function resolveApiKey(config) {
  const cfg = config || readConfig();
  return process.env.SMARTSPECTRA_API_KEY || cfg.smartspectraApiKey || '';
}

function recordConsent(accepted) {
  const cfg = readConfig();
  return updateConfig({
    ...cfg,
    consent: accepted
      ? { accepted: true, at: new Date().toISOString(), version: 1 }
      : { accepted: false, at: new Date().toISOString(), version: 1 },
  });
}

module.exports = { configDir, configPath, readConfig, writeConfig, updateConfig, resolveApiKey, recordConsent };
