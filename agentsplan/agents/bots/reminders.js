'use strict';
// Task T6: sends reminder notifications through their own Telegram bot token.
// Polls the app's notification log, dedupes in a local state file so restarts
// never resend, and marks each delivered in the app.
const fs = require('fs');
const path = require('path');

function createRemindersAgent({ nexus, bot, ownerId, stateFile, log = console }) {
  const owner = String(ownerId);
  const sent = new Set();
  if (stateFile && fs.existsSync(stateFile)) {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (Array.isArray(j.sent)) for (const id of j.sent) sent.add(String(id));
    } catch (_) { /* fresh state */ }
  }
  function save() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const ids = [...sent].slice(-2000);
      const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, sent: ids }), { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
    } catch (e) { log.error('reminders state save failed', e.message); }
  }
  async function tick() {
    if (typeof nexus.remindersNotifications !== 'function') return { sent: 0 };
    const res = await nexus.remindersNotifications(100);
    if (!res || !res.ok || !Array.isArray(res.notifications)) throw new Error((res && res.error) || 'notifications unavailable');
    let count = 0;
    const list = [...res.notifications].sort((a, b) => (a.at || 0) - (b.at || 0));
    for (const n of list) {
      if (!n || !n.id || sent.has(String(n.id))) continue;
      if (!n.channels || !n.channels.telegram) continue;
      if (n.delivered && n.delivered.telegram) continue;
      try {
        await bot.send(owner, n.text || n.title || 'Reminder');
      } catch (e) {
        log.error('reminder send failed', n.id, e.message);
        continue;
      }
      sent.add(String(n.id));
      save();
      count++;
      if (typeof nexus.reminderAck === 'function') {
        try { await nexus.reminderAck(n.id, 'telegram'); } catch (_) { /* local dedupe still prevents resend */ }
      }
    }
    return { sent: count };
  }
  return { tick, sentIds: () => [...sent] };
}
module.exports = { createRemindersAgent };
