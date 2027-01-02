'use strict';
/**
 * engineClient.js — Node-side HTTP client for the Rust trading engine.
 *
 * The engine binds 127.0.0.1 only and requires the shared secret header
 * `X-Nexus-Secret` on every endpoint except /health. Signals whose source is
 * `manual` need the separate `X-Nexus-Manual-Secret` instead, so the general
 * engine secret cannot claim to be a manual order and bypass approvals.
 * Secrets are read from NEXUS_ENGINE_SECRET / NEXUS_MANUAL_SECRET or
 * data/secrets.json -> keys.engineSecret / keys.manualSecret (the engine
 * creates that file with mode 0600 on first start). They are NEVER logged,
 * returned to the browser, or embedded in an error message.
 *
 * Base URL: NEXUS_ENGINE_URL (default http://127.0.0.1:8787), loopback only.
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']);

class EngineError extends Error {
  constructor(message, code, extra = {}) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    Object.assign(this, extra);
  }
}
class EngineUnavailableError extends EngineError {
  constructor(message, extra = {}) { super(message, 'engine_offline', extra); this.name = 'EngineUnavailableError'; }
}
class EngineNotConfiguredError extends EngineError {
  constructor(message, extra = {}) { super(message, 'engine_not_configured', extra); this.name = 'EngineNotConfiguredError'; }
}
class EngineHttpError extends EngineError {
  constructor(message, status, body) { super(message, 'engine_http', { status, body }); this.name = 'EngineHttpError'; }
}

function defaultDataDir(env = process.env) {
  const raw = env.NEXUS_DATA && String(env.NEXUS_DATA).trim() ? env.NEXUS_DATA : path.join(__dirname, '..', 'data');
  return path.resolve(raw);
}

function normalizeBaseUrl(raw) {
  let text = String(raw || '').trim() || DEFAULT_BASE_URL;
  let u;
  try { u = new URL(text); } catch (_) { throw new EngineError(`Invalid engine URL: ${text}`, 'engine_bad_config'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new EngineError('Engine URL must be http:// on a loopback address', 'engine_bad_config');
  if (u.username || u.password) throw new EngineError('Engine URL must not contain credentials', 'engine_bad_config');
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
    throw new EngineError(`Engine URL must be loopback (127.0.0.1 / localhost / ::1), got host "${u.hostname}"`, 'engine_bad_config');
  }
  if (u.search || u.hash) throw new EngineError('Engine URL must not contain a query string or fragment', 'engine_bad_config');
  const prefix = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${prefix}`;
}

function readVaultSecret(secretPath, key = 'engineSecret') {
  try {
    const root = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
    const s = root && root.keys && root.keys[key];
    return typeof s === 'string' && s.trim() ? s.trim() : '';
  } catch (_) {
    return '';
  }
}

function createEngineClient(opts = {}) {
  const env = opts.env || process.env;
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const baseUrl = normalizeBaseUrl(opts.baseUrl || env.NEXUS_ENGINE_URL || DEFAULT_BASE_URL);
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : defaultDataDir(env);
  const secretPath = opts.secretPath ? path.resolve(opts.secretPath) : path.join(dataDir, 'secrets.json');
  const defaultTimeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 4000;

  function getSecret() {
    if (typeof opts.secret === 'string' && opts.secret.trim()) return opts.secret.trim();
    const fromEnv = env.NEXUS_ENGINE_SECRET;
    if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
    return readVaultSecret(secretPath, 'engineSecret');
  }

  function getManualSecret() {
    if (typeof opts.manualSecret === 'string' && opts.manualSecret.trim()) return opts.manualSecret.trim();
    const fromEnv = env.NEXUS_MANUAL_SECRET;
    if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
    return readVaultSecret(secretPath, 'manualSecret');
  }

  async function request(method, urlPath, body, { auth = 'engine', timeoutMs = defaultTimeoutMs } = {}) {
    if (typeof fetchImpl !== 'function') throw new EngineUnavailableError('No fetch implementation available in this Node runtime');
    const headers = { Accept: 'application/json' };
    if (auth) {
      const manual = auth === 'manual';
      const secret = manual ? getManualSecret() : getSecret();
      if (!secret) {
        throw new EngineNotConfiguredError(
          manual
            ? 'Manual execution key not found. Start the Rust engine once (it writes data/secrets.json keys.manualSecret) or set NEXUS_MANUAL_SECRET.'
            : 'Engine shared secret not found. Start the Rust engine once (it writes data/secrets.json keys.engineSecret) or set NEXUS_ENGINE_SECRET.'
        );
      }
      headers[manual ? 'X-Nexus-Manual-Secret' : 'X-Nexus-Secret'] = secret;
    }
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res, text;
    try {
      res = await fetchImpl(baseUrl + urlPath, { ...init, signal: ctrl.signal });
      text = await res.text();
    } catch (e) {
      if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) {
        throw new EngineUnavailableError(`engine at ${baseUrl} did not answer within ${timeoutMs} ms`);
      }
      if (e instanceof EngineError) throw e;
      throw new EngineUnavailableError(`engine unreachable at ${baseUrl}: ${e && e.message ? e.message : e}`);
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    if (text) { try { json = JSON.parse(text); } catch (_) { json = null; } }
    if (!res.ok) {
      const msg = (json && (json.error || json.message)) || String(text || '').slice(0, 200) || `engine HTTP ${res.status}`;
      throw new EngineHttpError(String(msg), res.status, json);
    }
    return json;
  }

  return {
    baseUrl,
    dataDir,
    secretPath,
    getSecret,
    getManualSecret,
    isConfigured() { return !!getSecret(); },
    isManualConfigured() { return !!getManualSecret(); },
    health() { return request('GET', '/health', undefined, { auth: false }); },
    status() { return request('GET', '/status'); },
    submitSignal(signal) { return request('POST', '/signals', signal); },
    submitManualSignal(signal) { return request('POST', '/signals', signal, { auth: 'manual' }); },
    previewSignal(signal) {
      const source = signal && signal.source != null ? String(signal.source) : '';
      const isManual = source === 'manual' || source.startsWith('manual:');
      return request('POST', '/preview', signal, { auth: isManual ? 'manual' : 'engine' });
    },
    approve(id) { return request('POST', `/approve/${encodeURIComponent(String(id))}`); },
    kill(reason) { return request('POST', '/kill', reason ? { reason: String(reason) } : {}); },
    close(symbol, reason) {
      const body = {};
      if (symbol) body.symbol = String(symbol);
      if (reason) body.reason = String(reason);
      return request('POST', '/close', body);
    },
    resume(reason) { return request('POST', '/resume', reason ? { reason: String(reason) } : {}); },
    getModes() { return request('GET', '/modes'); },
    setMode(source, mode, reason) {
      const body = { source: String(source), mode: String(mode) };
      if (reason) body.reason = String(reason);
      return request('POST', '/modes', body);
    },
    closeTrade(id, percent = 100, reason) {
      const body = { percent: Number(percent) };
      if (reason) body.reason = String(reason);
      return request('POST', `/trades/${encodeURIComponent(String(id))}/close`, body);
    },
    moveStop(id, price, reason) {
      const body = { price: String(price) };
      if (reason) body.reason = String(reason);
      return request('POST', `/trades/${encodeURIComponent(String(id))}/stop`, body);
    },
    _request: request,
  };
}

module.exports = {
  createEngineClient,
  normalizeBaseUrl,
  defaultDataDir,
  DEFAULT_BASE_URL,
  EngineError,
  EngineUnavailableError,
  EngineNotConfiguredError,
  EngineHttpError,
};
