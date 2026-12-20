const { inputs } = require('./game');
const { getDeviceType } = require('../../backend/devices/registry');

// Legacy studio games request a hold time per output, in seconds. Shock channels are short by protocol.
const MAX_SECONDS = { strength: 60, shock: 10 };
// Free-console channel limits. v2 outputs last until stop, so the host renews them while the session lives.
const CHANNEL_SECONDS = { strength: 900, shock: 10 };
// Renew this long before the channel limit. A dead renderer stops syncing, which ends the session and its outputs.
const RENEW_MS = 3000;

// Official DeviceAPI values to free-console percent: strength 0~255, shock voltage 0~100.
function officialLevel(capability, value) {
  if (capability === 'shock') return value;
  return value ? Math.max(1, Math.round(value * 100 / 255)) : 0;
}

function sensor(row, cap) {
  const raw = cap === 'buttonInput' ? row.data.button0 ?? 0 :
    getDeviceType(row.type).resolveCapabilityValue(cap, row.data);
  if (raw == null || raw === '') return null;
  return Number.isFinite(Number(raw)) ? Number(raw) : null;
}

// Free-console channels driven by one studio output role.
function outputFields(row, cap) {
  const levels = row.writableLevels || [];
  if (cap === 'shock') return levels.includes('shock') ? ['shock'] : levels.filter(k => ['estimA', 'estimB'].includes(k));
  if (cap !== 'strength') return [];
  const single = ['vibration', 'power'].find(k => levels.includes(k));
  return single ? [single] : levels.filter(k => ['a', 'b', 'c', 'stroke', 'vibe'].includes(k));
}

function candidates(rows) {
  return rows.filter(d => d.connected).map(d => {
    const capabilities = Object.keys(inputs).filter(cap => d.capabilities.includes(cap));
    for (const cap of ['strength', 'shock']) if (outputFields(d, cap).length) capabilities.push(cap);
    return { id: d.id, epoch: d.epoch, name: d.name, capabilities };
  });
}

function createDevices(hardware, now = () => performance.now(), subscribe) {
  let active;
  let seq = 0;
  // Preserve short button edges between polls, without replaying old events on reconnect.
  subscribe?.(({ deviceId, payload }) => {
    if (!active?.roles || !payload) return;
    for (const role of active.roles) {
      if (role.capability !== 'buttonInput' || role.target !== deviceId) continue;
      const edges = role.edges;
      if (payload.method === 'action' && payload.action === 'key_clicked') edges.push(1, 0);
      else if (payload.method === 'low' || payload.method === 'high') edges.push(payload.method === 'low' ? 1 : 0);
      else if (payload.button0 != null && [0, 1].includes(Number(payload.button0))) {
        const next = Number(payload.button0);
        if (next !== (edges.at(-1) ?? role.button)) edges.push(next);
      }
      if (edges.length > 8) edges.splice(0, edges.length - 8);
    }
  });

  function sync(run) {
    const state = hardware.sync({ session: run.token });
    if (state.locked || state.unresolved?.length || run.failed) throw new Error('设备忙或停止未确认，请检查设备状态');
    const devices = candidates(state.devices);
    const values = {};
    for (const role of run.roles || []) {
      const row = devices.find(d => d.id === role.target && d.epoch === role.epoch);
      if (!row?.capabilities.includes(role.capability)) throw new Error('设备连接已变化，请重新选择设备');
      const physical = state.devices.find(d => d.id === row.id);
      if (role.capability === 'buttonInput') {
        role.button = role.edges.shift() ?? role.button ?? sensor(physical, role.capability);
        values[role.id] = role.button;
      } else if (role.capability in MAX_SECONDS) role.fields = outputFields(physical, role.capability);
      else values[role.id] = sensor(physical, role.capability);
    }
    return { devices, values };
  }
  async function close(run) {
    if (active !== run) return;
    active = null;
    for (const role of run.roles || []) clearTimeout(role.timer);
    await hardware.close({ session: run.token });
    if (run.failed || hardware.ownsOutputs((run.roles || []).map(role => role.target)))
      throw new Error('停止未确认，请检查设备');
  }
  // Latest end of the outputs a physical device still holds, plus a one-second fallback margin.
  function holdMs(run, target) {
    const ends = run.roles.filter(r => r.target === target && r.value).map(r => r.until);
    return ends.length ? Math.max(1000, Math.max(...ends) - now() + 1000) : 0;
  }
  // One physical device takes one write at a time. A newer request for a role replaces its queued one.
  // Each role's timer starts when its write is dispatched, not while it waits in the queue.
  // hold: a v2 output that lasts until stop. It is rewritten before the channel limit instead of ending.
  function output(run, role, value, seconds, hold = false) {
    clearTimeout(role.timer);
    const ticket = role.ticket = (role.ticket || 0) + 1;
    role.value = value;
    role.until = value ? now() + seconds * 1000 : 0;
    const task = (run.queues.get(role.target) || Promise.resolve()).catch(() => {}).then(async () => {
      if (run !== active || run.failed) throw new Error('设备会话已结束');
      if (role.ticket !== ticket) return { skipped: true };
      if (value) {
        role.until = now() + seconds * 1000;
        role.timer = setTimeout(() => {
          if (run === active && role.ticket === ticket)
            void output(run, role, hold ? value : 0, hold ? seconds : 0, hold).catch(() => { run.failed = true; });
        }, hold ? seconds * 1000 - RENEW_MS : seconds * 1000);
        role.timer.unref?.();
      }
      const deadline = holdMs(run, role.target);
      if (!deadline) return hardware.finishPulse(run.token, role.target);
      // Low percentages must not round down to a stop on coarse channels (shock voltage is 0~36).
      const level = Math.max(Math.min(value, run.limit), value && role.capability === 'shock' ? 2 : 0);
      await hardware.send({ session: run.token, id: role.target, epoch: role.epoch, seq: ++seq, kind: 'set',
        seconds: Math.max(1, seconds), levels: Object.fromEntries(role.fields.map(k => [k, level])) }, deadline);
      // Other roles may have changed during the write. Stops queued behind this task end the device.
      const after = run === active && holdMs(run, role.target);
      if (after) hardware.holdOutput(run.token, role.target, after);
    });
    run.queues.set(role.target, task);
    return task;
  }

  return async (method, data) => {
    if (method === 'devices.open') {
      const { session } = await hardware.open({});
      const run = active = { token: session, queues: new Map() };
      try { return { session, ...sync(run) }; }
      catch (error) { await close(run); throw error; }
    }
    const run = active;
    if (!run || run.token !== data.session) throw new Error('设备会话已结束');
    if (method === 'devices.close') return close(run);
    if (method === 'devices.sync') return sync(run);
    if (method === 'devices.start' && !run.roles) {
      if (!Array.isArray(data.roles) || !data.roles.length || data.roles.length > 8 ||
        !Number.isInteger(data.limit) || data.limit < 1 || data.limit > 100) throw new Error('请确认设备和强度上限');
      run.roles = data.roles.map(({ id, capability, target, epoch }) => ({ id, capability, target, epoch, edges: [] }));
      run.limit = data.limit;
      return sync(run);
    }
    if (method === 'devices.output') {
      const role = run.roles?.find(r => r.id === data.id && r.capability in CHANNEL_SECONDS);
      const { value } = data;
      if (!role?.fields?.length || !Number.isInteger(value) || value < 0 || value > (role.capability === 'shock' ? 100 : 255))
        throw new Error('无效的反馈请求');
      return output(run, role, officialLevel(role.capability, value), CHANNEL_SECONDS[role.capability], true);
    }
    if (method !== 'devices.pulse') throw new Error('未知设备操作');
    const role = run.roles?.find(r => r.id === data.id && r.capability in MAX_SECONDS);
    const { value, seconds = 1 } = data;
    if (!role?.fields?.length || !Number.isInteger(value) || value < 0 || value > 100 || !Number.isInteger(seconds)
      || seconds < 1 || seconds > MAX_SECONDS[role.capability]) throw new Error('无效的反馈请求');
    return output(run, role, value, seconds);
  };
}

module.exports = { createDevices, MAX_SECONDS, CHANNEL_SECONDS, officialLevel };
