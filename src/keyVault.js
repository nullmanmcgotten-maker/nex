'use strict';
/**
 * keyVault.js — server-side secret store for data-provider API keys.
 *
 * Keys are stored ONLY on the server:
 *   1. Environment variables win over the file (useful for a hosted box / PM2 / systemd).
 *   2. Otherwise they live in data/secrets.json, chmod 0600, atomically replaced.
 *
 * The browser never receives a key. UI/server responses only ever expose:
 *   - whether a field is configured,
 *   - where it came from ('env' | 'file' | 'none'),
 *   - a masked hint (last 4 characters).
 *
 * File format:
 *   { "version": 1, "updatedAt": "...", "keys": { "fmp.apiKey": "...", ... } }
 */
const fs = require('fs');
const path = require('path');

const MAX_LEN = 1024;

function cleanValue(v) {
  if (typeof v !== 'string') throw new Error('Key must be a string');
  const s = v.trim();
  if (s.length > MAX_LEN) throw new Error(`Key is too long (max ${MAX_LEN} characters)`);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error('Key contains invalid control characters');
  return s;
}

function maskHint(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return '••••' + s.slice(-4);
}

function createKeyVault(opts = {}) {
  const file = path.resolve(opts.file || process.env.NEXUS_SECRETS_FILE || path.join(__dirname, '..', 'data', 'secrets.json'));
  const env = opts.env || process.env;

  function readStore() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { version: 1, keys: {} };
      if (!parsed.keys || typeof parsed.keys !== 'object') parsed.keys = {};
      return parsed;
    } catch (e) {
      return { version: 1, keys: {} };
    }
  }

  function writeStore(store) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) { /* best effort on non-POSIX */ }
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const body = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), keys: store.keys || {} }, null, 2) + '\n';
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (_) {}
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  }

  function envValue(envVar) {
    if (!envVar) return '';
    const raw = env[envVar];
    return typeof raw === 'string' ? raw.trim() : '';
  }

  /** Full secret for server-side use only. env var wins over file. */
  function get(key, envVar) {
    const e = envValue(envVar);
    if (e) return e;
    const store = readStore();
    const v = store.keys[key];
    return typeof v === 'string' ? v : '';
  }

  function source(key, envVar) {
    if (envValue(envVar)) return 'env';
    const store = readStore();
    return typeof store.keys[key] === 'string' && store.keys[key] ? 'file' : 'none';
  }

  function has(key, envVar) {
    return !!get(key, envVar);
  }

  /** Masked hint only — never call this with anything you intend to return raw. */
  function hint(key, envVar) {
    return maskHint(get(key, envVar));
  }

  /** Save a secret to the private file. Empty input is ignored by callers. */
  function set(key, value) {
    const s = cleanValue(value);
    if (!s) throw new Error('Key cannot be empty');
    const store = readStore();
    store.keys[key] = s;
    writeStore(store);
    return { key, configured: true, hint: maskHint(s) };
  }

  /** Remove a file-stored secret. Returns true if something was removed. */
  function remove(key) {
    const store = readStore();
    if (!(key in store.keys)) return false;
    delete store.keys[key];
    writeStore(store);
    return true;
  }

  /** Field status safe to send to the browser. Never includes the secret. */
  function fieldStatus(key, envVar) {
    const src = source(key, envVar);
    const value = get(key, envVar);
    return {
      configured: !!value,
      source: src,
      envVar: envVar || null,
      hint: value ? maskHint(value) : '',
      envManaged: src === 'env',
    };
  }

  return { file, get, set, remove, has, source, hint, fieldStatus, maskHint };
}

module.exports = { createKeyVault, maskHint };
