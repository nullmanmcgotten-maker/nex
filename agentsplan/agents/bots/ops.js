'use strict';
// Ops agent: status, kill switch and failure alerts. Owner only.
function createOpsAgent({ nexus, bot, ownerId, commands = {} }) {
  const owner = String(ownerId);
  const down = new Set();
  async function onUpdate(u) {
    const msg = u.message;
    if (!msg || !msg.from || String(msg.from.id) !== owner) return;
    if (msg.text === '/status') await bot.send(owner, JSON.stringify(await nexus.engineStatus(), null, 1).slice(0, 3500));
    else if (msg.text === '/kill') await bot.send(owner, 'This closes positions and halts. Send /kill CONFIRM');
    else if (msg.text === '/kill CONFIRM') await bot.send(owner, JSON.stringify(await nexus.kill()).slice(0, 3500));
    else if (typeof commands[msg.text] === 'function') await commands[msg.text]();
  }
  // Alert once when something starts failing and once when it recovers.
  async function watch(name, fn) {
    try {
      await fn();
      if (down.delete(name)) await bot.send(owner, `${name} recovered`);
    } catch (e) {
      console.error(name, e.message);
      if (!down.has(name)) { down.add(name); await bot.send(owner, `${name} is failing: ${e.message}`).catch(() => down.delete(name)); }
    }
  }
  return { onUpdate, watch };
}
module.exports = { createOpsAgent };
