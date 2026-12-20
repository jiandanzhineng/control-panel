const fs = require('node:fs/promises');
const path = require('node:path');
const { capabilities } = require('./game');
const { isValidDeviceType, hasCapability } = require('../../backend/devices/registry');

const events = new Set([
  'chat.begin', 'chat.http', 'chat.reply', 'chat.saved', 'chat.failed', 'chat.cancelled',
  'game.import', 'game.checkout', 'game.delete', 'game.ready', 'game.error', 'game.export', 'game.publish', 'publish.failed',
  'device.input', 'device.output', 'device.idle', 'device.rejected', 'device.cooldown',
  'devices.open', 'devices.start', 'devices.close', 'devices.error',
]);
const reasons = new Set(['config', 'request', 'timeout', 'response', 'validation', 'storage', 'device',
  'SyntaxError', 'TypeError', 'ReferenceError', 'RangeError', 'Error', 'rejection', 'navigation']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// No free-form strings from models, drivers or the game frame belong in this file.
function entry(event, data) {
  if (!events.has(event)) return null;
  const row = { at: new Date().toISOString(), event };
  for (const key of ['project', 'trace']) {
    if (typeof data[key] === 'string' && uuid.test(data[key])) row[key] = data[key];
  }
  if (reasons.has(data.reason)) row.reason = data.reason;
  if (capabilities.includes(data.capability)) row.capability = data.capability;
  if (['mock', 'live'].includes(data.mode)) row.mode = data.mode;
  for (const key of ['version', 'base', 'ms', 'status', 'chars', 'line', 'column', 'slot', 'count']) {
    if (Number.isSafeInteger(data[key]) && data[key] >= 0) row[key] = data[key];
  }
  if (row.mode === 'mock' && Number.isFinite(data.value)) row.value = data.value;
  if (row.mode === 'mock' && row.capability && isValidDeviceType(data.model) && hasCapability(data.model, row.capability))
    row.model = data.model;
  return row;
}

function createDiagnostics(directory, maxBytes = 1024 * 1024) {
  const file = path.join(directory, 'diagnostics.jsonl');
  const previous = `${file}.1`;
  let queue = Promise.resolve();
  let size;
  let pending = 0;
  let failed = false;
  function record(event, data = {}) {
    const row = entry(event, data);
    if (!row || pending >= 160) return;
    pending++;
    const line = JSON.stringify(row) + '\n';
    queue = queue.then(async () => {
      if (size === undefined) {
        await fs.mkdir(directory, { recursive: true });
        size = await fs.stat(file).then(s => s.size, () => 0);
      }
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
        await fs.rename(file, previous);
        size = 0;
      }
      await fs.appendFile(file, line, { mode: 0o600 });
      size += Buffer.byteLength(line);
      failed = false;
    }).catch(() => { failed = true; size = undefined; }).finally(() => { pending--; });
  }
  async function recent() {
    await queue;
    if (failed) throw new Error('诊断日志写入失败');
    const files = await Promise.all([previous, file].map(name =>
      fs.readFile(name, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; })));
    return files.join('\n').split('\n').filter(Boolean).slice(-200).reverse().flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }
  return { record, recent };
}

module.exports = { createDiagnostics };
