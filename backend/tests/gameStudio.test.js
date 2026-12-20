const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore, endpoint } = require('../../electron/game-studio/store');
const { checkGame, parseReply, convertLegacyFeedback } = require('../../electron/game-studio/game');
const { createDiagnostics } = require('../../electron/game-studio/diagnostics');
const { createDevices } = require('../../electron/game-studio/devices');
const { createFreeConsole } = require('../services/freeConsoleService');

const secure = {
  isEncryptionAvailable: () => true,
  encryptString: key => Buffer.from(key.split('').reverse().join('')),
  decryptString: buf => buf.toString().split('').reverse().join(''),
};
let dir, store, completion, example;
const config = { baseUrl: 'https://example.org/v1/', model: 'example', key: 'fake-test-credential' };
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-studio-'));
  example = await fs.readFile(path.join(__dirname, '../../frontend/src/game-studio/reaction.html'), 'utf8');
  completion = jest.fn(async () => `Done\n\`\`\`html\n${example}\n\`\`\``);
  store = createStore(dir, secure, completion);
});
afterEach(async () => {
  jest.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

test('rejects insecure, ambiguous and credential-bearing URLs', () => {
  expect(endpoint(config.baseUrl)).toBe('https://example.org/v1/chat/completions');
  expect(endpoint('http://127.0.0.1:9999/chat/completions')).toBe('http://127.0.0.1:9999/chat/completions');
  for (const url of ['http://example.org', 'https://user:key@example.org', 'https://example.org?key=bad', 'file:///x'])
    expect(() => endpoint(url)).toThrow();
});
test('binds credentials to one endpoint and never returns the secret', async () => {
  expect(await store('configure', config)).toEqual({ baseUrl: config.baseUrl, model: config.model, hasKey: true });
  expect(await fs.readFile(path.join(dir, 'model.json'), 'utf8')).not.toContain(config.key);
  await expect(store('configure', { ...config, baseUrl: 'https://other.test', key: '' })).rejects.toThrow('密钥');
  await store('configure', { ...config, model: 'other', key: '' });
  await store('chat', { prompt: 'play' });
  expect(completion.mock.calls[0][1]).toBe(config.key);
  expect((await store('clear')).hasKey).toBe(false);
  await expect(store('chat', { prompt: 'play' })).rejects.toThrow('配置');
});
test('offline import, checkout and branching preserve all versions after restart', async () => {
  const { id } = await store('import', { html: example });
  const other = await store('import', { html: example });
  expect(other.id).not.toBe(id);
  await store('configure', config);
  completion.mockResolvedValueOnce(example.replace('绿灯挑战', 'second'));
  expect((await store('chat', { id, prompt: 'change' })).current).toBe(2);
  await store('checkout', { id, version: 1 });
  expect((await store('chat', { id, prompt: 'branch' })).current).toBe(3);
  expect(completion.mock.calls[1][2].at(-1).content).toContain(example);
  const reopened = createStore(dir, secure);
  expect((await reopened('get', { id })).versions.map(x => x.title)).toEqual(['绿灯挑战', 'second', '绿灯挑战']);
  await reopened('delete', { id });
  expect(await reopened('list')).toHaveLength(1);
  await expect(reopened('delete', { id: '../model' })).rejects.toThrow();
});
test('supports clarifying questions, protects the current version on invalid output', async () => {
  await store('configure', config);
  completion.mockResolvedValueOnce('How many rounds?');
  const { id, current } = await store('chat', { prompt: 'reaction' });
  expect(current).toBe(0);
  const ready = await store('chat', { id, prompt: 'five' });
  expect(completion.mock.calls[1][2][2].content).toBe('How many rounds?');
  completion.mockResolvedValueOnce('<html>invalid');
  await expect(store('chat', { id, prompt: 'fail' })).rejects.toThrow();
  expect(await store('get', { id })).toEqual(ready);
});
test('cancel and concurrent edits cannot overwrite an existing version', async () => {
  await store('configure', config);
  let release;
  const started = new Promise(resolve => {
    completion.mockImplementation(() => new Promise(done => { release = done; resolve(); }));
  });
  const generating = store('chat', { prompt: 'reaction' });
  await started;
  await expect(store('import', { html: example })).rejects.toThrow('稍后');
  await store('cancel');
  release(example);
  await expect(generating).rejects.toThrow('取消');
  expect(await store('list')).toEqual([]);
});
test('validates device contract, script syntax and offline resources without executing JS', () => {
  expect(parseReply(example).game.devices).toHaveLength(2);
  expect(checkGame(example.replace('button.onclick', 'throw new Error(); button.onclick')).title).toBe('绿灯挑战');
  for (const [from, to] of [['buttonInput', 'unknown'], ['"motor"', '"key"'], ['button.onclick', 'let %%%'],
    ['<head>', '<head><script src="x"></script>'], ['"key"', '"__proto__"']])
    expect(() => checkGame(example.replace(from, to))).toThrow();
});

test('the prompt and manifest use registered models; invalid model/capability pairs are rejected', async () => {
  const html = example.replace('"motor","capabilities"', '"motor","model":"cunzhi01","capabilities"');
  expect(checkGame(html).devices[1].model).toBe('CUNZHI01');
  expect(() => checkGame(html.replace('cunzhi01', 'unknown'))).toThrow('型号');
  expect(() => checkGame(html.replace('cunzhi01', 'HRM'))).toThrow('型号');
  await store('configure', config);
  await store('chat', { prompt: 'play' });
  expect(completion.mock.calls[0][2][0].content).toContain('"CUNZHI01":["sphincterPressure","tiptoePressure","strength","shock"]');
  const old = html.replace('cunzhi01', 'TD01').replace('绿灯挑战', '电击');
  expect(convertLegacyFeedback(old).devices[1]).toEqual({ id: 'motor', capability: 'shock' });
});

test('logs only known compatible simulation models and no hardware identifiers', async () => {
  const log = createDiagnostics(dir);
  for (const [mode, model] of [['mock', 'CUNZHI01'], ['mock', 'QTZ'], ['mock', config.key], ['live', 'CUNZHI01']])
    log.record('device.output', { mode, model, capability: 'shock' });
  expect((await log.recent()).map(row => row.model)).toEqual([undefined, undefined, undefined, 'CUNZHI01']);
});

test('legacy electric feedback is saved offline in a separate version, with the same input and no motor output', async () => {
  const html = example.replaceAll('绿灯挑战', '电击挑战');
  const { id } = await store('import', { html });
  const next = await store('convert', { id, version: 1 });
  expect(next.current).toBe(2);
  expect(next.versions[0].html).toBe(html);
  expect(next.versions[1].devices.map(d => d.capability)).toEqual(['buttonInput', 'shock']);
  expect(next.versions[1].html).toContain(".invoke('shock','pulse',{level:12})");
  expect(next.versions[1].html).not.toContain('strength');
  expect(next.turns).toHaveLength(0);
  expect(completion).not.toHaveBeenCalled();
  await expect(store('convert', { id, version: 1 })).rejects.toThrow();
  expect((await store('checkout', { id, version: 1 })).versions[0].html).toBe(html);
});

test('does not guess at a conversion for normal, dynamic or multiple motor outputs', () => {
  const old = example.replace('绿灯挑战', '电刺激');
  for (const html of [example, old.replace('value: 12', 'value: points'),
    old.replace("DeviceAPI.device('motor')", "// DeviceAPI.device('motor')"),
    old.replace("DeviceAPI.device('motor')", "DeviceAPI.device('key')"),
    old.replace("invoke('strength'", 'invoke(`strength`'),
    old.replace('{"id":"motor"', '{"id":"other","capabilities":["strength"]},{"id":"motor"')])
    expect(() => convertLegacyFeedback(html)).toThrow();
  const named = old.replace("DeviceAPI.device('motor').invoke", "var m = DeviceAPI.device('motor'); m.invoke");
  expect(convertLegacyFeedback(named).html).toContain("m.invoke('shock','pulse',{level:12})");
  const assigned = named.replace('var m = DeviceAPI', 'var m = null; m = DeviceAPI');
  expect(convertLegacyFeedback(assigned).html).toContain("m.invoke('shock','pulse',{level:12})");
  expect(() => convertLegacyFeedback(assigned.replace('m.invoke', "m = DeviceAPI.device('key'); m.invoke"))).toThrow();
});

test('simulation-only feedback is not bindable even if a physical device advertises shock', async () => {
  const hardware = {
    open: async () => ({ session: 's' }), send: jest.fn(),
    sync: () => ({ devices: [{ id: 'demo', epoch: '1', connected: true, capabilities: ['shock'], writableLevels: ['power'] }] }),
  };
  const api = createDevices(hardware);
  const { session, devices } = await api('devices.open');
  expect(devices[0].capabilities).not.toContain('shock');
  const roles = [{ id: 'spark', target: 'demo', epoch: '1', capability: 'shock' }];
  await expect(api('devices.start', { session, roles, limit: 10 })).rejects.toThrow('仅支持模拟');
  await expect(api('devices.pulse', { session, id: 'spark', value: 12 })).rejects.toThrow();
  expect(hardware.send).not.toHaveBeenCalled();
});

test('generation events retain timing, status, trace and failure stage, never the conversation or key', async () => {
  const log = createDiagnostics(dir);
  const call = createStore(dir, secure, async (_cfg, _key, messages, _signal, onStatus) => {
    expect(messages[0].content).toContain('"shock","pulse"');
    onStatus(200);
    return messages.at(-1).content.includes('fail') ? '<html>broken' : example;
  }, log.record);
  await call('configure', config);
  const { id } = await call('chat', { prompt: 'private play' });
  await expect(call('chat', { id, prompt: 'private fail' })).rejects.toThrow();
  const rows = (await log.recent()).reverse();
  expect(rows.map(r => r.event)).toEqual(['chat.begin', 'chat.http', 'chat.reply', 'chat.saved',
    'chat.begin', 'chat.http', 'chat.reply', 'chat.failed']);
  expect(rows[3]).toMatchObject({ project: id, trace: rows[0].trace, version: 1, ms: expect.any(Number) });
  expect(rows[7]).toMatchObject({ project: id, trace: rows[4].trace, base: 1, status: 200, reason: 'validation' });
  expect(rows[3].trace).not.toBe(rows[7].trace);
  const text = await fs.readFile(path.join(dir, 'diagnostics.jsonl'), 'utf8');
  for (const secret of [config.key, config.baseUrl, 'private', '绿灯挑战', 'broken', '<html>']) expect(text).not.toContain(secret);
});

test('cancel events are distinguished from timeouts and write no project', async () => {
  const log = createDiagnostics(dir);
  let started;
  const begin = new Promise(resolve => { started = resolve; });
  const call = createStore(dir, secure, (_cfg, _key, _messages, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('user cancel')));
    started();
  }), log.record);
  await call('configure', config);
  const task = call('chat', { prompt: 'test' });
  await begin;
  await call('cancel');
  await expect(task).rejects.toThrow('取消');
  const [last] = await log.recent();
  expect(last.event).toBe('chat.cancelled');
  expect(last.reason).toBeUndefined();
  expect(await call('list')).toEqual([]);
});

test('diagnostics keep only known events and mock values, skip malformed lines, and rotate', async () => {
  const log = createDiagnostics(dir, 160);
  log.record('device.input', { mode: 'live', value: 177, capability: 'heartRate', project: config.key, reason: config.key });
  log.record(config.key, { message: config.key });
  log.record('device.output', { mode: 'mock', value: 15, capability: 'shock', key: config.key });
  const rows = await log.recent();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ value: 15, capability: 'shock' });
  expect(rows[1]).not.toHaveProperty('value');
  expect(JSON.stringify(rows)).not.toContain(config.key);
  log.record('game.error', { reason: 'TypeError', line: 42, column: 12 });
  await log.recent();
  await fs.appendFile(path.join(dir, 'diagnostics.jsonl'), 'bad json\n');
  const rotated = await createDiagnostics(dir).recent();
  expect(rotated.map(r => r.event)).toEqual(['game.error', 'device.output']);
  expect(rotated[0]).toMatchObject({ line: 42, column: 12, reason: 'TypeError' });
});

test('diagnostic write failure does not block generation', async () => {
  const log = createDiagnostics(path.join(dir, 'model.json'));
  const call = createStore(dir, secure, completion, log.record);
  await call('configure', config);
  expect((await call('chat', { prompt: 'run' })).current).toBe(1);
  await expect(log.recent()).rejects.toThrow('写入失败');
});

test('real feedback requires a selected role and binding, limits power, stops and rejects stale sessions', async () => {
  jest.useFakeTimers();
  let epoch = 1;
  let time = 0;
  const write = jest.fn(async () => ({ ok: true }));
  const service = createFreeConsole({
    devices: { invokeDeviceCapabilityAndWait: write },
    connections: { getControlConnection: () => ({ type: 'ble', connectionSeq: epoch }) },
    bridge: { listDevicesWithCapabilities: () => [{ id: 'demo', type: 'TD01', data: { button0: 1 }, capabilities: ['strength', 'buttonInput'] }] },
    now: () => time, getLock: () => null,
  });
  const api = createDevices(service, () => time);
  const { session } = await api('devices.open');
  const request = { session, id: 'motor', value: 20 };
  await expect(api('devices.pulse', request)).rejects.toThrow();
  const roles = checkGame(example).devices.map(d => ({ ...d, target: 'demo', epoch: '1' }));
  expect((await api('devices.start', { session, roles, limit: 10 })).values.key).toBe(1);
  await expect(api('devices.pulse', { ...request, value: 99 })).rejects.toThrow();
  await expect(api('devices.pulse', { ...request, id: 'key' })).rejects.toThrow();
  await api('devices.pulse', request);
  await api('devices.pulse', request);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith('demo', 'strength', 'set', { value: 26 });
  await jest.advanceTimersByTimeAsync(670);
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 0 });
  time = 3100;
  await api('devices.pulse', request);
  await api('devices.close', { session });
  expect(write).toHaveBeenCalledTimes(4);
  await expect(api('devices.pulse', request)).rejects.toThrow();
  const { session: next } = await api('devices.open');
  await api('devices.start', { session: next, roles, limit: 10 });
  epoch++;
  await expect(api('devices.sync', { session: next })).rejects.toThrow('连接已变化');
  await service.shutdown();
});

test('short button events and QTZ numeric strings survive the polling boundary', async () => {
  let notify;
  const devices = [
    { type: 'ZIDONGSUO', id: 'key', epoch: '1', capabilities: ['buttonInput'], data: {} },
    { type: 'QTZ', id: 'foot', epoch: '2', capabilities: ['tiptoePressure'], data: { button0: '1' } },
  ].map(d => ({ ...d, connected: true, writableLevels: [] }));
  const api = createDevices({
    open: async () => ({ session: 'a' }), sync: () => ({ devices }),
  }, undefined, fn => { notify = fn; });
  const { session } = await api('devices.open');
  const roles = devices.map(d => ({ id: d.id, target: d.id, epoch: d.epoch, capability: d.capabilities[0] }));
  expect((await api('devices.start', { session, roles, limit: 1 })).values).toEqual({ key: 0, foot: 200 });
  notify({ deviceId: 'key', payload: { method: 'action', action: 'key_clicked' } });
  expect((await api('devices.sync', { session })).values.key).toBe(1);
  expect((await api('devices.sync', { session })).values.key).toBe(0);
});

test('unconfirmed pulse stop remains an error even after automatic cleanup', async () => {
  jest.useFakeTimers();
  const service = createFreeConsole({
    devices: { invokeDeviceCapabilityAndWait: async (_, cap, action, params) => ({ ok: params.value !== 0 }) },
    connections: { getControlConnection: () => ({ type: 'ble', connectionSeq: 1 }) },
    bridge: { listDevicesWithCapabilities: () => [{ id: 'demo', type: 'TD01', capabilities: ['strength'] }] },
    getLock: () => null,
  });
  const api = createDevices(service);
  const { session } = await api('devices.open');
  const roles = [{ id: 'motor', target: 'demo', epoch: '1', capability: 'strength' }];
  await api('devices.start', { session, roles, limit: 10 });
  await api('devices.pulse', { session, id: 'motor', value: 8 });
  await jest.advanceTimersByTimeAsync(670);
  await expect(api('devices.close', { session })).rejects.toThrow('停止未确认');
  expect(service.ownsOutputs()).toBe(true);
  await service.shutdown();
});
