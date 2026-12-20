const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore, endpoint } = require('../../electron/game-studio/store');
const { checkGame, parseReply } = require('../../electron/game-studio/game');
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
