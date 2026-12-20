const { inputs } = require('./game');
const { getDeviceType } = require('../../backend/devices/registry');

function sensor(row, cap) {
  const raw = cap === 'buttonInput' ? row.data.button0 ?? 0 :
    getDeviceType(row.type).resolveCapabilityValue(cap, row.data);
  if (raw == null || raw === '') return null;
  return Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function candidates(rows) {
  return rows.filter(d => d.connected).map(d => {
    const capabilities = Object.keys(inputs).filter(cap => d.capabilities.includes(cap));
    if (d.writableLevels.some(key => ['power', 'vibration'].includes(key))) capabilities.push('strength');
    return { id: d.id, epoch: d.epoch, name: d.name, capabilities };
  });
}

function createDevices(hardware, now = () => performance.now(), subscribe) {
  let active;
  let seq = 0;
  const lastPulse = new Map();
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
      } else if (role.capability === 'strength') {
        role.field = physical.writableLevels.includes('vibration') ? 'vibration' : 'power';
      } else values[role.id] = sensor(physical, role.capability);
    }
    return { devices, values };
  }
  async function close(run) {
    if (active !== run) return;
    active = null;
    await hardware.close({ session: run.token });
    if (run.failed || hardware.ownsOutputs((run.roles || []).map(role => role.target)))
      throw new Error('停止未确认，请检查设备');
  }

  return async (method, data) => {
    if (method === 'devices.open') {
      const { session } = await hardware.open({});
      const run = active = { token: session };
      try { return { session, ...sync(run) }; }
      catch (error) { await close(run); throw error; }
    }
    const run = active;
    if (!run || run.token !== data.session) throw new Error('设备会话已结束');
    if (method === 'devices.close') return close(run);
    if (method === 'devices.sync') return sync(run);
    if (method === 'devices.start' && !run.roles) {
      if (!Array.isArray(data.roles) || !data.roles.length || data.roles.length > 8 ||
        !Number.isInteger(data.limit) || data.limit < 1 || data.limit > 20) throw new Error('请确认设备和反馈上限');
      if (data.roles.some(role => role.capability === 'shock')) throw new Error('电击仅支持模拟');
      run.roles = data.roles.map(({ id, capability, target, epoch }) => ({ id, capability, target, epoch, edges: [] }));
      run.limit = data.limit;
      return sync(run);
    }
    if (method !== 'devices.pulse') throw new Error('未知设备操作');
    const role = run.roles?.find(r => r.id === data.id && r.capability === 'strength');
    const value = data.value;
    if (!role || !Number.isInteger(value) || value < 0 || value > 20) throw new Error('无效的反馈请求');
    const { target: id, epoch } = role;
    if (!value) return hardware.finishPulse(run.token, id);
    if (now() - (lastPulse.get(id) ?? -Infinity) < 3000) return { skipped: true };
    if (!role.field || run.failed) throw new Error('请检查设备状态');
    lastPulse.set(id, now());
    // A separate backend deadline (1s) still applies if this timer is delayed.
    setTimeout(() => {
      if (run === active) void hardware.finishPulse(run.token, id).catch(() => { run.failed = true; });
    }, 650).unref();
    await hardware.send({ session: run.token, id, epoch, seq: ++seq, seconds: 1, kind: 'set',
      levels: { [role.field]: Math.min(value, run.limit) } });
  };
}

module.exports = { createDevices };
