const { createFreeConsole } = require('../services/freeConsoleService');
const connections = require('../services/deviceConnectionService');
const registry = require('../devices/registry');
const handoff = require('../services/consoleHandoff');

let consoleService, devices, rows, lock, read, time, session, onStopFailure, unsub;

function add(id, type, kind = 'ble', metadata = {}, nickname) {
  rows.set(id, { id, type, name: id, nickname, data: { battery: 88 } });
  if (kind) connections.registerConnection(id, kind, { send: jest.fn() }, { metadata });
}

function sync() { return consoleService.sync({ session }); }
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function payload(id, seq, levels, seconds = 30, kind = 'set') {
  return { session, id, seq, kind, epoch: String(connections.getControlConnection(id).connectionSeq),
    ...(kind === 'set' ? { levels, seconds } : {}) };
}

beforeEach(async () => {
  jest.useFakeTimers();
  connections.clear();
  rows = new Map();
  lock = null;
  time = 0;
  onStopFailure = jest.fn();
  devices = {
    invokeDeviceCapabilityAndWait: jest.fn(async () => ({ ok: true })),
    stopExecutionDeviceAndWait: jest.fn(async () => ({ confirmed: true })),
    getDeviceById: id => rows.get(id),
    getReportedProperties: id => rows.get(id)?.data,
  };
  read = jest.fn(() => [...rows.values()].map(d => {
    const local = connections.getDeviceConnections(d.id);
    const bridged = d.type.startsWith('YCY_') && local.connections.some(c => c.mode === 'bridge');
    return { ...d, ...local, capabilities: bridged ? [] : registry.getDeviceCapabilities(d.type) };
  }));
  consoleService = createFreeConsole({ devices, bridge: { listDevicesWithCapabilities: read }, connections,
    now: () => time, getLock: () => lock, isVirtual: id => id === 'virtual', onStopFailure });
  unsub = connections.onBeforeControlChange(consoleService.beforeControlChange);
  ({ session } = await consoleService.open({}));
});

afterEach(async () => {
  handoff.bind(null);
  unsub();
  await consoleService.shutdown();
  jest.useRealTimers();
});

test('CUNZHI01 raw motor levels are exact and opt-in, with percentage clients unchanged', async () => {
  add('cz', 'CUNZHI01');
  add('td', 'TD01');
  rows.get('cz').data.safe = 1;
  sync();
  let seq = 0;
  const raw = (levels, id = 'cz') => ({ ...payload(id, ++seq, levels, 5), powerScale: 255 });
  for (let value = 0; value <= 255; value++) {
    await consoleService.send(raw({ power: value }));
    expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('cz', 'strength', 'set', { value });
  }
  await consoleService.send(payload('cz', ++seq, { power: 1 }));
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('cz', 'strength', 'set', { value: 3 });
  const invalid = [-1, 0.5, '1', 256].map(power => raw({ power }));
  invalid.push(raw({ power: 1 }, 'td'), raw({ shock: 1 }), raw({ power: 1, shock: 101 }),
    { ...raw({ power: 1 }), powerScale: '255' }, payload('cz', ++seq, { power: 101 }));
  for (const body of invalid) await expect(consoleService.send(body)).rejects.toMatchObject({ status: 400 });
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenCalledTimes(257);
  await consoleService.close({ session });
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('cz', 'strength', 'set', { value: 0 });
});

test('an offline unconfirmed stop fences that id but not an unrelated local game', async () => {
  handoff.bind(consoleService);
  add('A', 'TD01', 'ble', {}, 'Living room');
  add('B', 'TD01');
  sync();
  await consoleService.send(payload('A', 1, { power: 5 }));
  connections.unregisterConnection('A', 'ble');
  rows.delete('A');
  consoleService.sweep();
  await jest.advanceTimersByTimeAsync(0);
  expect(sync().unresolved).toEqual([{ id: 'A', name: 'Living room', connected: false }]);
  await consoleService.close({ session });
  ({ session } = await consoleService.open({}));
  sync();
  await consoleService.send(payload('B', 2, null, 1, 'stop'));
  await expect(handoff.prepare({ deviceMap: { motor: ['B'] } })).resolves.toBeUndefined();
  expect(() => handoff.assertReleased({ motor: ['B'] })).not.toThrow();
  expect(() => handoff.assertReleased({ motor: ['A', 'B'] })).toThrow();
  expect(() => handoff.assertReleased()).toThrow();
  expect(() => handoff.assertReleased({ motor: [null] })).toThrow();
  add('A', 'TD01');
  ({ session } = await consoleService.open({}));
  expect(sync().unresolved[0].connected).toBe(true);
  await expect(consoleService.send(payload('A', 3, { power: 5 }))).rejects.toMatchObject({ status: 423 });
  await consoleService.send(payload('A', 4, null, 1, 'stop'));
  expect(sync().unresolved).toBeUndefined();
  expect(() => handoff.assertReleased()).not.toThrow();
});

test('a late stop timeout on an old link cannot undo a newer explicit stop', async () => {
  add('A', 'TD01', 'ble');
  connections.registerConnection('A', 'serial', { send() {} });
  sync();
  await consoleService.send(payload('A', 1, { power: 5 }));
  devices.invokeDeviceCapabilityAndWait.mockReturnValueOnce(deferred().promise);
  connections.setControlConnection('A', 'serial');
  sync();
  await consoleService.send(payload('A', 2, null, 1, 'stop'));
  await jest.advanceTimersByTimeAsync(2500);
  expect(sync().unresolved).toBeUndefined();
  expect(consoleService.ownsOutputs()).toBe(false);
  await expect(consoleService.send(payload('A', 3, { power: 5 }))).resolves.toEqual({ ok: true });
});

test('a scoped handoff cannot bypass a write that has not settled', async () => {
  handoff.bind(consoleService);
  add('A', 'TD01');
  sync();
  const delayed = deferred();
  devices.invokeDeviceCapabilityAndWait.mockReturnValueOnce(delayed.promise);
  const sent = expect(consoleService.send(payload('A', 1, { power: 5 }))).rejects.toMatchObject({ status: 502 });
  await expect(handoff.prepare({ deviceMap: { motor: ['B'] } })).rejects.toMatchObject({ code: 'FREE_CONSOLE_BUSY' });
  delayed.resolve({ ok: true });
  await sent;
  await jest.advanceTimersByTimeAsync(0);
  expect(() => handoff.assertReleased()).not.toThrow();
});

test('sync uses nickname and authoritative epoch, hides projections and declares only real actions', () => {
  add('td', 'TD01', 'mqtt', {}, 'nickname');
  add('remote', 'TD01', 'remote');
  add('mixed', 'TD01', 'mqtt');
  connections.registerConnection('mixed', 'remote', { send() {} });
  add('virtual', 'TD01');
  add('offline', 'HRM', null);
  add('cup', 'YCY_CUP');
  add('bridge', 'YCY_CUP', 'brand', { mode: 'bridge' });
  add('stim', 'DGLAB');
  add('rt', 'RT01');
  expect(sync().devices).toEqual([
    expect.objectContaining({ id: 'td', name: 'nickname', connectionType: 'mqtt', connected: true,
      epoch: String(connections.getControlConnection('td').connectionSeq), capabilities: ['strength', 'stop'], writableLevels: ['power'] }),
    expect.objectContaining({ id: 'offline', epoch: '', connected: false, connectionType: '', capabilities: ['heartRate'] }),
    expect.objectContaining({ id: 'cup', capabilities: ['motors', 'stop'], writableLevels: ['stroke', 'vibe'] }),
    expect.objectContaining({ id: 'bridge', capabilities: [], writableLevels: [] }),
    expect.objectContaining({ id: 'stim', capabilities: ['stop'], writableLevels: [] }),
    expect.objectContaining({ id: 'rt', capabilities: ['sphincterPressure', 'buttonInput', 'stop'], writableLevels: [] }),
  ]);
  read.mockClear();
  lock = 'remote-session';
  expect(sync()).toEqual({ devices: [], locked: true, reason: 'remote-session', reopenRequired: true });
  expect(read).not.toHaveBeenCalled();
});

test('validates kind, keys, values, duration and seq, with no partial write for mixed invalid input', async () => {
  add('td', 'TD01');
  add('cup', 'YCY_CUP');
  add('stim', 'DGLAB');
  add('pump', 'YCY_ENEMA');
  sync();
  for (const body of [payload('td', 1, { power: '50' }), payload('td', 2, { power: 101 }),
    payload('td', 3, { power: 0.5 }), payload('td', 4, JSON.parse('{"__proto__": 1}')),
    payload('td', 5, { power: 50 }, 901), payload('td', NaN, { power: 50 }),
    { ...payload('td', 6), kind: 'command' }, { ...payload('td', 7, { power: 50 }), action: 'raw' },
    payload('cup', 8, { stroke: 50, axis: 1 }, 10), payload('stim', 9, { estimA: 1 }, 1),
    payload('pump', 10, { pump: 1 }, 10), payload('pump', 11, { pump: 0 }, 10)]) {
    await expect(consoleService.send(body)).rejects.toMatchObject({ status: expect.any(Number) });
  }
  expect(devices.invokeDeviceCapabilityAndWait).not.toHaveBeenCalled();
});

test('TD01 zero samples do not renew the original run; a stale set cannot restart it', async () => {
  add('td', 'TD01');
  sync();
  await consoleService.send(payload('td', 1, { power: 50 }, 3));
  time = 700;
  await consoleService.send(payload('td', 2, { power: 0 }, 900));
  time = 1400;
  await consoleService.send(payload('td', 3, { power: 50 }, 900));
  await expect(consoleService.send(payload('td', 2, { power: 99 }, 900)))
    .rejects.toMatchObject({ status: 409, code: 'FREE_CONSOLE_STALE_SEQUENCE' });
  expect(devices.invokeDeviceCapabilityAndWait.mock.calls.map(call => call[3].value)).toEqual([128, 0, 128]);
  time = 3000;
  await jest.advanceTimersByTimeAsync(100);
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('td', 'strength', 'set', { value: 0 });
  await expect(consoleService.send(payload('td', 4, { power: 50 }))).rejects.toMatchObject({ status: 423 });
});

test('only verified split transports expose independent channels; deadline cannot slide', async () => {
  add('old', 'DGLAB', 'brand', { brand: 'dglab', mode: 'ws' });
  add('split', 'DGLAB', 'brand', { brand: 'dglab', kind: 'noble-ble', proto: 'v3' });
  add('ems', 'YCY_EMS', 'brandBle', { brand: 'ycy', kind: 'ycy-webble' });
  const rows = sync().devices;
  expect(rows[0].writableLevels).toEqual([]);
  for (const d of rows.slice(1)) {
    expect(d.writableLevels).toEqual(['estimA', 'estimB']);
    expect(d.capabilities).toEqual(['estim', 'stop']);
    await expect(consoleService.send(payload(d.id, 1, { estimA: 1 }, 11))).rejects.toMatchObject({ status: 422 });
  }
  await consoleService.send(payload('split', 2, { estimB: 1 }, 2));
  expect(devices.invokeDeviceCapabilityAndWait.mock.calls).toEqual([
    ['split', 'estim', 'set', { channel: 'B', intensity: 3 }],
  ]);
  time = 1500;
  await consoleService.send(payload('split', 3, { estimB: 1 }, 10));
  time = 2000;
  await jest.advanceTimersByTimeAsync(100);
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('split', 'estim', 'set', { channel: 'B', intensity: 0 });
});

test('time limited brand controls validate the whole request before starting', async () => {
  const meta = { brand: 'ycy', kind: 'noble-ble' };
  add('cup', 'YCY_CUP', 'brand', meta);
  add('pump', 'YCY_ENEMA', 'brand', meta);
  sync();
  await expect(consoleService.send(payload('cup', 1, { vibe: 10, axis: 1 }, 11))).rejects.toMatchObject({ status: 422 });
  await expect(consoleService.send(payload('pump', 1, { pump: 1 }, 11))).rejects.toMatchObject({ status: 422 });
  expect(devices.invokeDeviceCapabilityAndWait).not.toHaveBeenCalled();
  await consoleService.send(payload('pump', 2, { pump: 1 }, 2));
  await consoleService.close({ session });
  expect(devices.invokeDeviceCapabilityAndWait.mock.calls).toEqual([
    ['pump', 'pump', 'start', { ss: 2 }], ['pump', 'pump', 'stop', {}],
  ]);
});

test('single-channel output requires current protected mode; loss stops the run', async () => {
  add('solo', 'DIANJI');
  expect(sync().devices[0].writableLevels).toEqual([]);
  await expect(consoleService.send(payload('solo', 1, { shock: 1 }, 1))).rejects.toMatchObject({ status: 400 });
  rows.get('solo').data.safe = 1;
  expect(sync().devices[0].writableLevels).toEqual(['shock']);
  await expect(consoleService.send(payload('solo', 2, { shock: 1 }, 11))).rejects.toMatchObject({ status: 422 });
  await consoleService.send(payload('solo', 3, { shock: 10 }, 2));
  rows.get('solo').data.safe = 0;
  consoleService.sweep();
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('solo', 'shock', 'stop', {});
});

test('independent devices accept out-of-order stops; duplicate stop rejects instead of faking success', async () => {
  add('a', 'TD01');
  add('b', 'TD01');
  sync();
  await consoleService.send(payload('a', 70, { power: 25 }));
  await consoleService.send(payload('b', 40, { power: 25 }));
  await consoleService.send(payload('a', 72, null, 1, 'stop'));
  await consoleService.send(payload('b', 71, null, 1, 'stop'));
  await expect(consoleService.send(payload('a', 72, null, 1, 'stop')))
    .rejects.toMatchObject({ status: 409, code: 'FREE_CONSOLE_STALE_SEQUENCE' });
  expect(devices.stopExecutionDeviceAndWait.mock.calls).toEqual([['a'], ['b']]);
  connections.unregisterConnection('b', 'ble');
  add('b', 'TD01');
  sync();
  await expect(consoleService.send(payload('b', 1, { power: 10 }))).resolves.toEqual({ ok: true });
});

test('close stops only previously nonzero, still active owned channels and invalidates the session', async () => {
  add('motor', 'YCY_TOY');
  add('bob', 'SOSEXY_PID0004');
  add('td', 'TD01');
  sync();
  await consoleService.send(payload('motor', 1, { b: 90 }));
  await consoleService.send(payload('bob', 2, { vibration: 25, suction: 10 }));
  await consoleService.send(payload('bob', 3, { vibration: 0 }));
  await consoleService.send(payload('td', 4, { power: 0 }));
  const invoke = devices.invokeDeviceCapabilityAndWait;
  expect(invoke).toHaveBeenCalledWith('motor', 'motors', 'set', { channels: { b: 230 } });
  invoke.mockClear();
  await expect(consoleService.close({ session })).resolves.toEqual({ ok: true });
  expect(invoke.mock.calls).toEqual([
    ['motor', 'motors', 'set', { channels: { b: 0 } }], ['bob', 'suction', 'set', { value: 0 }],
  ]);
  expect(() => sync()).toThrow('会话已过期');
});

test('only sync renews the heartbeat; expiry stops outputs even without a further request', async () => {
  add('td', 'TD01');
  sync();
  await consoleService.send(payload('td', 1, { power: 10 }));
  time = 3999;
  await consoleService.send(payload('td', 2, { power: 10 }));
  time = 4000;
  await jest.advanceTimersByTimeAsync(100);
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('td', 'strength', 'set', { value: 0 });
  await expect(consoleService.send(payload('td', 3, { power: 10 }))).rejects.toMatchObject({ status: 410 });
});

test('connection round trip changes epochs; stop is dispatched before an explicit switch, never to a fallback', async () => {
  add('td', 'TD01', 'mqtt');
  connections.registerConnection('td', 'serial', { send() {} });
  sync();
  const first = payload('td', 1, { power: 10 });
  const linkEpoch = connections.getControlConnection('td').linkConnectionSeq;
  await consoleService.send(first);
  const oldAtStop = [];
  devices.invokeDeviceCapabilityAndWait.mockImplementationOnce(async () => {
    oldAtStop.push(connections.getControlConnection('td').type);
    return { ok: true };
  });
  connections.setControlConnection('td', 'serial');
  connections.setControlConnection('td', 'mqtt');
  await jest.advanceTimersByTimeAsync(0);
  sync();
  expect(oldAtStop).toEqual(['mqtt']);
  expect(connections.getControlConnection('td').linkConnectionSeq).toBe(linkEpoch);
  await expect(consoleService.send({ ...first, seq: 2 })).rejects.toMatchObject({ status: 409 });
  await consoleService.send(payload('td', 3, { power: 10 }));
  const count = devices.invokeDeviceCapabilityAndWait.mock.calls.length;
  connections.unregisterConnection('td', 'mqtt');
  consoleService.sweep();
  await jest.advanceTimersByTimeAsync(0);
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenCalledTimes(count);
  expect(onStopFailure).toHaveBeenCalled();
  expect(sync().reason).toBe('stop-unconfirmed');
});

test.each(['remote-session', 'game-active', 'firmware-update'])('%s prevents write and invalidates old session authority', async reason => {
  add('td', 'TD01');
  sync();
  await consoleService.send(payload('td', 1, { power: 10 }));
  lock = reason;
  expect(sync()).toMatchObject({ locked: true, reason });
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('td', 'strength', 'set', { value: 0 });
  await expect(consoleService.send(payload('td', 2, { power: 40 }))).rejects.toMatchObject({ status: 423 });
  lock = null;
  expect(sync()).toMatchObject({ locked: true, reason: 'reopen-required' });
});

test('explicit stop addresses one device; pure sensors and lock stop cannot send; SK02 only releases', async () => {
  add('pump', 'YCY_ENEMA');
  add('rt', 'RT01');
  add('hr', 'HRM');
  add('lock', 'SK02');
  sync();
  await consoleService.send(payload('pump', 1, null, 1, 'stop'));
  await consoleService.send(payload('rt', 2, null, 1, 'stop'));
  await expect(consoleService.send(payload('hr', 3, null, 1, 'stop'))).rejects.toMatchObject({ status: 422 });
  await expect(consoleService.send(payload('lock', 4, null, 1, 'stop'))).rejects.toMatchObject({ status: 422 });
  await consoleService.send(payload('lock', 5, null, 1, 'release'));
  await consoleService.close({ session });
  expect(devices.stopExecutionDeviceAndWait.mock.calls).toEqual([['pump'], ['rt']]);
  expect(devices.invokeDeviceCapabilityAndWait.mock.calls).toEqual([['lock', 'lock', 'setOpen', { open: true }]]);
});

test('a stop racing a multi-channel send cancels the remainder and reports uncertainty', async () => {
  add('bob', 'SOSEXY_PID0004');
  sync();
  let finish;
  const compensation = deferred();
  devices.stopExecutionDeviceAndWait.mockResolvedValueOnce({ confirmed: true })
    .mockReturnValueOnce(compensation.promise);
  devices.invokeDeviceCapabilityAndWait.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const sent = expect(consoleService.send(payload('bob', 1, { vibration: 30, suction: 30 }))).rejects.toMatchObject({ status: 502 });
  await expect(consoleService.send(payload('bob', 2, null, 0, 'stop'))).rejects.toMatchObject({ status: 502 });
  finish({ ok: true });
  await sent;
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenCalledTimes(1);
  expect(devices.stopExecutionDeviceAndWait.mock.calls).toEqual([['bob'], ['bob']]);
  expect(sync()).toMatchObject({ reason: 'stop-unconfirmed', reopenRequired: false });
  compensation.resolve({ confirmed: true });
  await jest.advanceTimersByTimeAsync(0);
  expect(consoleService.ownsOutputs()).toBe(false);
});

test('hung write returns timeout and attempts zero immediately, without retaining write authority', async () => {
  add('td', 'TD01');
  sync();
  devices.invokeDeviceCapabilityAndWait.mockImplementationOnce(() => new Promise(() => {}));
  const sent = expect(consoleService.send(payload('td', 1, { power: 25 }))).rejects.toMatchObject({ status: 504 });
  await jest.advanceTimersByTimeAsync(2400);
  await sent;
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('td', 'strength', 'set', { value: 0 });
  expect(sync().reason).toBe('stop-unconfirmed');
  await expect(consoleService.send(payload('td', 2, { power: 25 }))).rejects.toMatchObject({ status: 423 });
});

test('close destroys the session even when a stop cannot be confirmed', async () => {
  add('td', 'TD01');
  sync();
  await consoleService.send(payload('td', 1, { power: 25 }));
  devices.invokeDeviceCapabilityAndWait.mockRejectedValueOnce(new Error('transport failure'));
  await expect(consoleService.close({ session })).rejects.toMatchObject({ status: 502, code: 'FREE_CONSOLE_STOP_UNCONFIRMED' });
  expect(() => sync()).toThrow('会话已过期');
  ({ session } = await consoleService.open({}));
  expect(sync().reason).toBe('stop-unconfirmed');
  await expect(consoleService.send(payload('td', 1, { power: 25 }))).rejects.toMatchObject({ status: 423 });
  await consoleService.send(payload('td', 2, null, 1, 'stop'));
  expect(sync().reason).toBeUndefined();
});

test('route/window suspension invalidates the session and does not wait for the heartbeat deadline', async () => {
  add('td', 'TD01');
  sync();
  await consoleService.send(payload('td', 1, { power: 25 }));
  consoleService.suspend();
  expect(devices.invokeDeviceCapabilityAndWait).toHaveBeenLastCalledWith('td', 'strength', 'set', { value: 0 });
  expect(() => sync()).toThrow('会话已过期');
});

test.each(['timeout', 'close', 'expire', 'suspend', 'shutdown'])('%s: re-zero a late applied SET even after session disposal', async mode => {
  add('td', 'TD01');
  sync();
  const delayed = deferred();
  const confirmation = deferred();
  const applied = [];
  devices.invokeDeviceCapabilityAndWait.mockImplementation(async (_id, _cap, _action, { value }) => {
    if (value) await delayed.promise;
    applied.push(value);
    return applied.length === 3 ? confirmation.promise : { ok: true };
  });
  const sent = expect(consoleService.send(payload('td', 1, { power: 20 })))
    .rejects.toMatchObject({ status: mode === 'timeout' ? 504 : 502 });
  if (mode === 'timeout') await jest.advanceTimersByTimeAsync(2400);
  if (mode === 'close') await expect(consoleService.close({ session })).rejects.toMatchObject({ status: 502 });
  if (mode === 'expire') { time = 4000; consoleService.sweep(); }
  if (mode === 'suspend') consoleService.suspend();
  if (mode === 'shutdown') await consoleService.shutdown();
  await jest.advanceTimersByTimeAsync(0);
  expect(applied).toEqual([0]);
  expect(consoleService.ownsOutputs()).toBe(true);
  delayed.resolve();
  await sent;
  await jest.advanceTimersByTimeAsync(0);
  expect(applied).toEqual([0, 51, 0]);
  expect(consoleService.ownsOutputs()).toBe(true);
  if (mode === 'timeout') {
    expect(sync().reason).toBe('stop-unconfirmed');
    await expect(consoleService.send(payload('td', 2, { power: 15 }))).rejects.toMatchObject({ status: 423 });
  }
  confirmation.resolve({ ok: true });
  await jest.advanceTimersByTimeAsync(0);
  expect(consoleService.ownsOutputs()).toBe(false);
});

test('stale SET rejection after clear and replacement never targets a different connection', async () => {
  add('td', 'TD01');
  sync();
  const delayed = deferred();
  const invoke = devices.invokeDeviceCapabilityAndWait.mockReturnValueOnce(delayed.promise);
  const sent = expect(consoleService.send(payload('td', 1, { power: 10 }))).rejects.toMatchObject({ status: 504 });
  await jest.advanceTimersByTimeAsync(2400);
  await sent;
  connections.clear();
  add('td', 'TD01');
  delayed.reject(new Error('lost reply'));
  await jest.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(consoleService.ownsOutputs()).toBe(true);
  expect(sync().reason).toBe('stop-unconfirmed');
  await expect(consoleService.send(payload('td', 2, { power: 20 }))).rejects.toMatchObject({ status: 423 });
  await consoleService.send(payload('td', 3, null, 1, 'stop'));
  expect(consoleService.ownsOutputs()).toBe(false);
});

test('reopening waits for old write ownership; an unsuccessful compensation remains latched', async () => {
  add('td', 'TD01');
  sync();
  const delayed = deferred();
  devices.invokeDeviceCapabilityAndWait.mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('lost compensation'));
  const sent = expect(consoleService.send(payload('td', 1, { power: 10 }))).rejects.toMatchObject({ status: 504 });
  await jest.advanceTimersByTimeAsync(2400);
  await sent;
  consoleService.suspend();
  await expect(consoleService.open({})).rejects.toMatchObject({ status: 423 });
  delayed.resolve({ ok: true });
  await jest.advanceTimersByTimeAsync(0);
  expect(consoleService.ownsOutputs()).toBe(true);
  ({ session } = await consoleService.open({}));
  expect(sync()).toMatchObject({ reason: 'stop-unconfirmed', reopenRequired: false });
  await expect(consoleService.send(payload('td', 1, { power: 10 }))).rejects.toMatchObject({ status: 423 });
  await consoleService.send(payload('td', 2, null, 1, 'stop'));
  expect(consoleService.ownsOutputs()).toBe(false);
});

test('takeover freezes synchronously and drains both the first stop and the immediate compensation', async () => {
  add('td', 'TD01');
  sync();
  const delayed = deferred(), first = deferred(), second = deferred();
  const invoke = devices.invokeDeviceCapabilityAndWait.mockReturnValueOnce(delayed.promise)
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const sent = expect(consoleService.send(payload('td', 1, { power: 10 }))).rejects.toMatchObject({ status: 502 });
  const ready = jest.fn();
  const takeover = consoleService.prepareTakeover().then(ready);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(sync()).toMatchObject({ locked: true, reopenRequired: true, reason: 'stop-unconfirmed' });
  await expect(consoleService.open({})).rejects.toMatchObject({ status: 423 });
  await expect(consoleService.send(payload('td', 2, { power: 10 }))).rejects.toMatchObject({ status: 423 });
  delayed.reject(new Error('lost reply after apply'));
  await sent;
  expect(invoke.mock.calls.map(c => c[3].value)).toEqual([26, 0, 0]);
  first.resolve({ ok: true });
  await jest.advanceTimersByTimeAsync(0);
  expect(ready).not.toHaveBeenCalled();
  second.resolve({ ok: true });
  await takeover;
  expect(consoleService.ownsOutputs()).toBe(false);
  expect(sync()).toMatchObject({ locked: true, reopenRequired: true, reason: 'reopen-required' });
});

test('takeover waits for a manual stop even without an output record and prevents an overlapping open', async () => {
  add('td', 'TD01');
  sync();
  const done = deferred();
  devices.stopExecutionDeviceAndWait.mockReturnValueOnce(done.promise);
  const stopped = consoleService.send(payload('td', 1, null, 1, 'stop'));
  const opening = expect(consoleService.open({})).rejects.toMatchObject({ status: 423 });
  const ready = jest.fn();
  const takeover = consoleService.prepareTakeover().then(ready);
  await jest.advanceTimersByTimeAsync(0);
  expect(ready).not.toHaveBeenCalled();
  expect(consoleService.ownsOutputs()).toBe(true);
  done.resolve({ confirmed: true });
  await Promise.all([stopped, opening, takeover]);
  expect(consoleService.ownsOutputs()).toBe(false);
});

test('takeover still waits for an original stop after compensation succeeds first', async () => {
  add('td', 'TD01');
  sync();
  const delayed = deferred(), first = deferred();
  const invoke = devices.invokeDeviceCapabilityAndWait.mockReturnValueOnce(delayed.promise)
    .mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ok: true });
  const sent = expect(consoleService.send(payload('td', 1, { power: 10 }))).rejects.toMatchObject({ status: 502 });
  const ready = jest.fn();
  const takeover = consoleService.prepareTakeover().then(ready);
  delayed.resolve({ ok: true });
  await sent;
  await jest.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(consoleService.ownsOutputs()).toBe(true);
  expect(ready).not.toHaveBeenCalled();
  first.reject(new Error('late original failure'));
  await takeover;
  expect(consoleService.ownsOutputs()).toBe(false);
  expect(sync().reason).toBe('reopen-required');
});

test('console properties override historical reports, including a missing protected status', () => {
  add('solo', 'DIANJI');
  rows.get('solo').data.safe = 1;
  devices.getConsoleProperties = jest.fn(() => ({ battery: 8 }));
  expect(sync().devices[0]).toMatchObject({ data: { battery: 8 }, writableLevels: [] });
  devices.getConsoleProperties.mockReturnValue(undefined);
  expect(sync().devices[0]).toMatchObject({ data: {}, writableLevels: [] });
});
