'use strict';
// Plans must use prices and filters from the same environment the engine trades on.
const fs = require('fs');
const TESTNET_HOSTS = ['https://testnet.binancefuture.com', 'https://demo-fapi.binance.com'];
function executionBaseUrl(configPath, env = process.env) {
  let mode = 'testnet'; // the engine's own default
  try { mode = JSON.parse(fs.readFileSync(configPath, 'utf8')).mode || mode; } catch (_) { /* no config yet */ }
  if (mode === 'mainnet') return 'https://fapi.binance.com';
  return TESTNET_HOSTS.includes(env.NEXUS_BINANCE_BASE) ? env.NEXUS_BINANCE_BASE : TESTNET_HOSTS[0];
}
module.exports = { executionBaseUrl };
