'use strict';
// Thin Telegram Bot API client: one instance per bot token. Sends are queued and
// retried so a rate limit delays a message instead of losing it.
const sleep = ms => new Promise(r => setTimeout(r, ms));

function createBot(token, { fetchImpl = fetch, gapMs = 1100, log = console, apiBase } = {}) {
  if (!token) throw new Error('createBot needs a token');
  const base = apiBase || 'https://api.telegram.org';
  let queue = Promise.resolve();
  let chatQueue = Promise.resolve();

  async function call(method, body, tries = 5) {
    for (let i = 1; ; i++) {
      try {
        const res = await fetchImpl(`${base}/bot${token}/${method}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(40_000),
        });
        const json = await res.json();
        if (json && json.ok) return json.result;
        const err = new Error((json && json.description) || 'telegram error');
        err.retryMs = json && json.parameters && json.parameters.retry_after ? json.parameters.retry_after * 1000 : null;
        err.fatal = res.status < 500 && res.status !== 429;
        throw err;
      } catch (e) {
        if (e.fatal || i >= tries) throw e;
        await sleep(e.retryMs ?? 500 * i);
      }
    }
  }

  function send(chatId, text, extra = {}) {
    const payload = { chat_id: chatId, text: String(text == null ? '' : text), parse_mode: 'HTML' };
    if (extra.reply_markup) payload.reply_markup = extra.reply_markup;
    if (extra.message_thread_id != null && extra.message_thread_id !== '') payload.message_thread_id = Number(extra.message_thread_id);
    if (extra.disable_notification) payload.disable_notification = true;
    if (extra.disable_web_page_preview !== false) payload.disable_web_page_preview = true;
    const job = queue.then(() => call('sendMessage', payload));
    queue = job.catch(() => {}).then(() => sleep(gapMs));
    return job;
  }

  function edit(chatId, messageId, text, extra = {}) {
    const payload = { chat_id: chatId, message_id: Number(messageId), text: String(text == null ? '' : text), parse_mode: 'HTML' };
    if (extra.reply_markup) payload.reply_markup = extra.reply_markup;
    if (extra.disable_web_page_preview !== false) payload.disable_web_page_preview = true;
    const job = queue.then(() => call('editMessageText', payload));
    queue = job.catch(() => {}).then(() => sleep(gapMs));
    return job;
  }

  function answer(callbackQueryId, text, showAlert = false) {
    return call('answerCallbackQuery', {
      callback_query_id: String(callbackQueryId),
      text: String(text || '').slice(0, 180),
      show_alert: !!showAlert,
    }).catch(e => { log.warn && log.warn('answerCallbackQuery failed', e.message); return null; });
  }

  async function poll(onUpdate, { stop = () => false, offset = 0, onOffset, allowedUpdates, timeoutSec = 25 } = {}) {
    while (!stop()) {
      try {
        const payload = { offset, timeout: timeoutSec };
        if (Array.isArray(allowedUpdates) && allowedUpdates.length) payload.allowed_updates = allowedUpdates;
        const updates = await call('getUpdates', payload, 1);
        const list = Array.isArray(updates) ? updates : [];
        for (const u of list) {
          if (Number.isFinite(Number(u && u.update_id))) {
            offset = Math.max(offset, Number(u.update_id) + 1);
            if (typeof onOffset === 'function') { try { onOffset(offset); } catch (_) {} }
          }
          try { await onUpdate(u); } catch (e) { log.error && log.error('update failed', e.message); }
        }
      } catch (e) {
        if (stop()) break;
        log.error && log.error('poll failed', e.message);
        await sleep(3000);
      }
    }
  }

  return { call, send, edit, answer, poll };
}

module.exports = { createBot };
