'use strict';
// One instance per bot token. Sends are queued and retried, so a rate limit delays a message instead of losing it.
const sleep = ms => new Promise(r => setTimeout(r, ms));

function createBot(token, { fetchImpl = fetch, gapMs = 1100, log = console } = {}) {
  let queue = Promise.resolve();
  async function call(method, body, tries = 5) {
    for (let i = 1; ; i++) {
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(40_000),
        });
        const json = await res.json();
        if (json.ok) return json.result;
        const err = new Error(json.description || 'telegram error');
        err.retryMs = json.parameters?.retry_after ? json.parameters.retry_after * 1000 : null;
        err.fatal = res.status < 500 && res.status !== 429;
        throw err;
      } catch (e) {
        if (e.fatal || i >= tries) throw e;
        await sleep(e.retryMs ?? 500 * i);
      }
    }
  }
  function send(chatId, text, extra = {}) {
    const job = queue.then(() => call('sendMessage', { chat_id: chatId, text, ...extra }));
    queue = job.catch(() => {}).then(() => sleep(gapMs));
    return job;
  }
  // Only ONE process may poll a given token.
  async function poll(onUpdate, { stop = () => false } = {}) {
    let offset = 0;
    while (!stop()) {
      try {
        const updates = await call('getUpdates', { offset, timeout: 30 }, 1);
        for (const u of updates) {
          offset = u.update_id + 1;
          try { await onUpdate(u); } catch (e) { log.error('update failed', e.message); }
        }
      } catch (e) { log.error('poll failed', e.message); await sleep(3000); }
    }
  }
  return { call, send, poll };
}
module.exports = { createBot };
