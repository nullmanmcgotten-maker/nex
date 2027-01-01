'use strict';
// Shared env/config parsing for the four-agent Telegram system.
const TOKEN_KEYS = {
  agent1: ['TG_SIGNALS_TOKEN'],
  agent2: ['TG_TRADE_TOKEN', 'TG_EXECUTOR_TOKEN'],
  agent3: ['TG_REPORTS_TOKEN', 'TG_REVIEWS_TOKEN', 'TG_OPS_TOKEN'],
  agent4: ['TG_ARB_TOKEN'],
};
const TOPIC_KEYS = {
  agent1: ['TG_SIGNALS_TOPIC_ID'],
  agent2: ['TG_TRADE_TOPIC_ID', 'TG_TRADES_TOPIC_ID'],
  agent3: ['TG_REPORTS_TOPIC_ID', 'TG_REVIEWS_TOPIC_ID'],
  agent4: ['TG_ARB_TOPIC_ID', 'TG_ARBITRAGE_TOPIC_ID'],
  control: ['TG_CONTROL_TOPIC_ID'],
};

function pick(env, keys) {
  for (const k of keys) {
    const v = env[k];
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return '';
}
function pickAll(env, keys) {
  const out = {};
  for (const [name, list] of Object.entries(keys)) out[name] = pick(env, list);
  return out;
}
function loadConfig(env = process.env) {
  const tokens = pickAll(env, TOKEN_KEYS);
  const topics = pickAll(env, TOPIC_KEYS);
  const ownerId = String(env.TG_OWNER_ID || '').trim();
  const chatId = String(env.TG_CHAT_ID || '').trim();
  const errors = [];
  const missing = Object.entries(tokens).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) errors.push(`missing bot tokens: ${missing.join(', ')}`);
  const provided = Object.entries(tokens).filter(([, v]) => v).map(([, v]) => v);
  if (new Set(provided).size !== provided.length) errors.push('each of the four bots needs its own BotFather token');
  if (!/^-?\d+$/.test(ownerId)) errors.push('TG_OWNER_ID must be the owner numeric user ID');
  if (!/^-?\d+$/.test(chatId)) errors.push('TG_CHAT_ID must be the private group numeric chat ID');
  if (ownerId && chatId && ownerId === chatId && env.AGENT_ALLOW_PRIVATE_CHAT !== '1') {
    errors.push('TG_CHAT_ID must be the group chat id, not the owner personal id (owner ID is a user id)');
  }
  if (chatId && !chatId.startsWith('-') && env.AGENT_ALLOW_PRIVATE_CHAT !== '1') {
    errors.push('TG_CHAT_ID must be a group chat id (negative); use AGENT_ALLOW_PRIVATE_CHAT=1 only for local testing');
  }
  return {
    tokens, topics, ownerId, chatId, errors,
    ok: errors.length === 0,
    arbCostPct: env.AGENT_ARB_COST_PCT != null && Number.isFinite(Number(env.AGENT_ARB_COST_PCT)) ? Number(env.AGENT_ARB_COST_PCT) : 0.4,
    arbMinNetPct: env.AGENT_ARB_MIN_NET_PCT != null && Number.isFinite(Number(env.AGENT_ARB_MIN_NET_PCT)) ? Number(env.AGENT_ARB_MIN_NET_PCT) : 0.15,
    arbIntervalMs: Math.max(15_000, Number(env.AGENT_ARB_INTERVAL_MS) || 300_000),
    scanIntervalMs: Math.max(2_000, Number(env.AGENT_SCAN_INTERVAL_MS) || 5_000),
    tradeIntervalMs: Math.max(2_000, Number(env.AGENT_TRADE_INTERVAL_MS) || 4_000),
    reviewIntervalMs: Math.max(5_000, Number(env.AGENT_REVIEW_INTERVAL_MS) || 60_000),
  };
}
module.exports = { loadConfig, TOKEN_KEYS, TOPIC_KEYS };
