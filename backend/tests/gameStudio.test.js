const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore, endpoint, complete, FREE_CONFIG } = require('../../electron/game-studio/store');
const { checkGame, parseReply } = require('../../electron/game-studio/game');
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
  example = await fs.readFile(path.join(__dirname, 'fixtures/studio-reaction.html'), 'utf8');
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
  expect(await store('configure', config)).toEqual({ baseUrl: config.baseUrl, model: config.model, hasKey: true, free: false });
  expect(await fs.readFile(path.join(dir, 'model.json'), 'utf8')).not.toContain(config.key);
  await expect(store('configure', { ...config, baseUrl: 'https://other.test', key: '' })).rejects.toThrow('密钥');
  await store('configure', { ...config, model: 'other', key: '' });
  await store('chat', { prompt: 'play' });
  expect(completion.mock.calls[0][1]).toBe(config.key);
  expect(await store('clear')).toEqual({ baseUrl: '', model: '', hasKey: false, free: true });
  await expect(store('chat', { prompt: 'play' })).rejects.toThrow('配置');
});
test('free chat uses only the login token and preserves the encrypted personal configuration', async () => {
  const token = 'fake-account-credential';
  expect(await store('config')).toEqual({ baseUrl: '', model: '', hasKey: false, free: true });
  await expect(store('chat', { prompt: 'play' })).rejects.toThrow('请先配置模型');
  await expect(store('chat', { prompt: 'play', token: '  ' })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  await expect(store('chat', { prompt: 'play', token: 123 })).rejects.toThrow('请先配置模型');
  const personal = await store('configure', config);
  expect(personal.free).toBe(false);
  await expect(store('chat', { prompt: 'play', token })).rejects.toThrow('请先配置模型');
  expect(await store('selectFree')).toEqual({ ...personal, free: true });
  const log = createDiagnostics(dir);
  const reopened = createStore(dir, secure, completion, log.record);
  for (const prompt of [config.key, token]) {
    await expect(reopened('chat', { prompt, token })).rejects.toThrow('不要在对话中输入密钥');
  }
  const { id } = await reopened('chat', { prompt: 'play', token: ` ${token} ` });
  expect(completion).toHaveBeenCalledTimes(1);
  const [cfg, key] = completion.mock.calls[0];
  expect(cfg).toEqual(FREE_CONFIG);
  expect(cfg.model).toBe('deepseek-v4.1-flash');
  expect(endpoint(cfg.baseUrl)).toBe('https://mqtt.undersilicon.cn:8790/v1/game-studio/chat/completions');
  expect(key).toBe(token);
  await log.recent();
  for (const file of ['model.json', `projects/${id}.json`, 'diagnostics.jsonl']) {
    expect(await fs.readFile(path.join(dir, file), 'utf8')).not.toContain(token);
  }
  expect(await reopened('configure', { ...config, key: '' })).toEqual(personal);
  await reopened('chat', { prompt: 'play' });
  expect(completion.mock.calls[1][0]).toMatchObject({ free: false, baseUrl: config.baseUrl });
  expect(completion.mock.calls[1][1]).toBe(config.key);
});
test('checks earlier messages and current game source for credentials before sending', async () => {
  const token = 'fake-account-credential';
  const { id } = await store('chat', { prompt: `play ${config.key}`, token });
  const imported = await store('import', { html: example.replace('绿灯挑战', token) });
  await store('configure', config);
  await store('selectFree');
  for (const project of [id, imported.id]) {
    await expect(store('chat', { id: project, prompt: 'edit', token })).rejects.toThrow('不要在对话中输入密钥');
  }
  expect(completion).toHaveBeenCalledTimes(1);
});
test('damaged or unreadable settings never default to the free service', async () => {
  const file = path.join(dir, 'model.json');
  await fs.mkdir(file);
  expect((await store('config')).free).toBe(false);
  await fs.rmdir(file);
  for (const invalid of ['{', '{}', 'null', '[]', '{"baseUrl":123}', '{"model":{}}']) {
    await fs.writeFile(file, invalid);
    expect(await store('config')).toEqual({ baseUrl: '', model: '', hasKey: false, free: false });
    await expect(store('chat', { prompt: 'play', token: 'fake-account' })).rejects.toThrow('请先配置模型');
    await expect(store('chat', { prompt: 'play' })).rejects.toThrow('请先配置模型');
  }
  expect(completion).not.toHaveBeenCalled();
  expect((await store('selectFree')).free).toBe(true);
  await store('chat', { prompt: 'play', token: 'fake-account' });
  expect(completion).toHaveBeenCalledTimes(1);
});
test.each([
  [401, {}, 'AUTH_REQUIRED', '未登录或登录已失效，请重新登录'],
  [429, { 'x-studio-limit': 'global' }, 'FREE_QUOTA', '免费额度已用完，请在「模型设置」中配置自己的 API 继续使用。'],
  [429, {}, 'BUSY', '正在保存或生成作品，请稍后再试'],
  [500, {}, 'FREE_UNAVAILABLE', '免费服务暂时不可用，请稍后重试。'],
])('free HTTP %i (%j) cancels the response and reports %s', async (status, headers, code, message) => {
  const response = new Response('not for display', { status, headers });
  const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(response);
  const onStatus = jest.fn();
  try {
    await expect(complete({ ...FREE_CONFIG, baseUrl: config.baseUrl }, 'fake-account', [], undefined, onStatus))
      .rejects.toMatchObject({ code, message });
    expect(response.bodyUsed).toBe(true);
    expect(onStatus).toHaveBeenCalledWith(status);
    expect(fetcher.mock.calls[0][0]).toBe('https://mqtt.undersilicon.cn:8790/v1/game-studio/chat/completions');
  } finally { fetcher.mockRestore(); }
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
test('clarifying questions are parsed, saved and sent back to the model as context', async () => {
  await store('configure', config);
  const asked = '你想做节奏游戏。\n```questions\n[{"question":"玩多久？","options":["3 分钟","1 分钟","3 分钟",""]},{"question":"","options":["x"]}]\n```';
  completion.mockResolvedValueOnce(asked);
  const { id, current, turns } = await store('chat', { prompt: '节奏游戏' });
  expect(current).toBe(0);
  expect(turns[0]).toMatchObject({ reply: '你想做节奏游戏。', questions: [{ question: '玩多久？', options: ['3 分钟', '1 分钟'] }] });
  expect(completion.mock.calls[0][2][0].content).toContain('```questions');
  const built = await store('chat', { id, prompt: '我的回答：\n1. 玩多久？ 3 分钟' });
  expect(built.current).toBe(1);
  expect(completion.mock.calls[1][2][2].content).toContain('"question":"玩多久？"');
  expect(() => parseReply('```questions\nnot json\n```')).toThrow('提问格式');
  expect(parseReply(`${asked}\n\`\`\`html\n${example}\n\`\`\``).game.title).toBe('绿灯挑战');
});

test('reply parsing prefers a complete game and tolerates sloppy question blocks', () => {
  const q = (rows, before = '', after = '') => `${before}\`\`\`questions\n${JSON.stringify(rows)}\n\`\`\`${after}`;
  const html = `\`\`\`html\n${example}\n\`\`\``;
  expect(parseReply(q([{ question: '要不要 <html> 风格？', options: ['要', '不要'] }])).questions).toHaveLength(1);
  const sample = example.replace('<body>', '<body><pre>```questions\n[]\n```</pre>');
  expect(parseReply(`\`\`\`html\n${sample}\n\`\`\``).game.html).toContain('```questions');
  expect(parseReply(`\`\`\`questions[{"question":"x"}]\n${html}`).game.title).toBe('绿灯挑战');
  expect(parseReply(`\`\`\`questions\n[1,\n${html}`).game.title).toBe('绿灯挑战');
  expect(parseReply('```questions [{"question":"多久？","options":["1","2"]}]```').questions).toHaveLength(1);
  expect(() => parseReply(q([{ question: '多久？', options: ['一分钟', '一分钟', ''] }]))).toThrow('提问格式');
  expect(() => parseReply('<html><body>半截')).toThrow();
  expect(parseReply('多少轮？').reply).toBe('多少轮？');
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
test('the welcome sample is a device game that passes the studio checks', async () => {
  const sample = await fs.readFile(path.join(__dirname, '../../frontend/src/game-studio/pressure.html'), 'utf8');
  const game = checkGame(sample);
  expect(game.title).toBe('压力稳住挑战');
  expect(game.api).toBe(2);
  expect(game.devices.map(d => `${d.id}:${d.capability}:${d.required}`))
    .toEqual(['pressure:sphincterPressure:false', 'motor:strength:false']);
  expect(game.params.find(p => p.key === 'duration')).toMatchObject({ default: 60, min: 20, max: 180 });
});

test('validates device contract, script syntax and offline resources without executing JS', () => {
  expect(parseReply(example).game.devices).toHaveLength(2);
  expect(checkGame(example.replace('button.onclick', 'throw new Error(); button.onclick')).title).toBe('绿灯挑战');
  for (const [from, to] of [['buttonInput', 'unknown'], ['"motor"', '"key"'], ['button.onclick', 'let %%%'],
    ['<head>', '<head><script src="x"></script>'], ['"key"', '"__proto__"']])
    expect(() => checkGame(example.replace(from, to))).toThrow();
});

test('the prompt and manifest use registered models; invalid model/capability pairs are rejected', async () => {
  const html = example.replace('"motor","label":"电机","capabilities"', '"motor","model":"cunzhi01","capabilities"');
  expect(checkGame(html).devices[1].model).toBe('CUNZHI01');
  expect(() => checkGame(html.replace('cunzhi01', 'unknown'))).toThrow('型号');
  expect(() => checkGame(html.replace('cunzhi01', 'HRM'))).toThrow('型号');
  await store('configure', config);
  await store('chat', { prompt: 'play' });
  expect(completion.mock.calls[0][2][0].content).toContain('"CUNZHI01":["sphincterPressure","tiptoePressure","strength","shock"]');
});

test('logs only known compatible simulation models and no hardware identifiers', async () => {
  const log = createDiagnostics(dir);
  for (const [mode, model] of [['mock', 'CUNZHI01'], ['mock', 'QTZ'], ['mock', config.key], ['live', 'CUNZHI01']])
    log.record('device.output', { mode, model, capability: 'shock' });
  expect((await log.recent()).map(row => row.model)).toEqual([undefined, undefined, undefined, 'CUNZHI01']);
});

function console(type, capabilities, clock, data = {}) {
  const write = jest.fn(async () => ({ ok: true }));
  const service = createFreeConsole({
    devices: { invokeDeviceCapabilityAndWait: write, getReportedProperties: () => data },
    connections: { getControlConnection: () => ({ type: 'ble', connectionSeq: 1 }) },
    bridge: { listDevicesWithCapabilities: () => [{ id: 'demo', type, data, capabilities }] },
    now: () => clock.time, getLock: () => null,
  });
  return { write, service };
}
// Advance in small steps and keep the session alive, like the player's polling.
async function tick(clock, ms, beat) {
  for (let left = ms; left > 0; left -= 100) {
    const step = Math.min(100, left);
    clock.time += step;
    await jest.advanceTimersByTimeAsync(step);
    await beat?.();
  }
}

test('shock drives a real protected-mode device for the requested time', async () => {
  jest.useFakeTimers();
  const clock = { time: 0 };
  const { write, service } = console('DIANJI', ['shock'], clock, { safe: 1 });
  const api = createDevices(service, () => clock.time);
  const { session, devices } = await api('devices.open');
  expect(devices[0].capabilities).toContain('shock');
  await api('devices.start', { session, roles: [{ id: 'spark', target: 'demo', epoch: '1', capability: 'shock' }], limit: 100 });
  await expect(api('devices.pulse', { session, id: 'spark', value: 50, seconds: 11 })).rejects.toThrow();
  await api('devices.pulse', { session, id: 'spark', value: 50, seconds: 2 });
  expect(write).toHaveBeenLastCalledWith('demo', 'shock', 'start', { voltage: 18 });
  await tick(clock, 1500);
  expect(write).toHaveBeenCalledTimes(1);
  await tick(clock, 600);
  expect(write).toHaveBeenLastCalledWith('demo', 'shock', 'stop', {});
  await api('devices.pulse', { session, id: 'spark', value: 20 });
  expect(write).toHaveBeenCalledTimes(3);
  await api('devices.close', { session });
  await service.shutdown();
});

test('motor and shock on one device end independently', async () => {
  jest.useFakeTimers();
  const clock = { time: 0 };
  const { write, service } = console('CUNZHI01', ['strength', 'shock'], clock, { safe: 1 });
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  const beat = () => api('devices.sync', { session });
  const roles = [{ id: 'motor', capability: 'strength' }, { id: 'spark', capability: 'shock' }]
    .map(r => ({ ...r, target: 'demo', epoch: '1' }));
  await api('devices.start', { session, roles, limit: 100 });
  await api('devices.pulse', { session, id: 'motor', value: 40, seconds: 5 });
  await api('devices.pulse', { session, id: 'spark', value: 30, seconds: 1 });
  await tick(clock, 1100, beat);
  expect(write).toHaveBeenLastCalledWith('demo', 'shock', 'stop', {});
  expect(write.mock.calls.filter(c => c[1] === 'strength')).toHaveLength(1);
  await tick(clock, 2000, beat);
  await api('devices.pulse', { session, id: 'spark', value: 30 });
  expect(write).toHaveBeenLastCalledWith('demo', 'shock', 'start', { voltage: 11 });
  await tick(clock, 2000, beat);
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 0 });
  await api('devices.close', { session });
  await service.shutdown();
});

test('a slow shock write does not cut the motor short on the same device', async () => {
  jest.useFakeTimers();
  const clock = { time: 0 };
  const { write, service } = console('CUNZHI01', ['strength', 'shock'], clock, { safe: 1 });
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  const beat = () => api('devices.sync', { session });
  const roles = [{ id: 'motor', capability: 'strength' }, { id: 'spark', capability: 'shock' }]
    .map(r => ({ ...r, target: 'demo', epoch: '1' }));
  await api('devices.start', { session, roles, limit: 100 });
  await api('devices.pulse', { session, id: 'motor', value: 40, seconds: 10 });
  write.mockImplementationOnce(() => new Promise(done => setTimeout(() => done({ ok: true }), 1150)));
  const shock = api('devices.pulse', { session, id: 'spark', value: 1, seconds: 1 });
  await tick(clock, 1200, beat);
  await expect(shock).resolves.toBeUndefined();
  expect(write).toHaveBeenCalledWith('demo', 'shock', 'start', { voltage: 1 });
  await tick(clock, 1000, beat);
  expect(write).toHaveBeenLastCalledWith('demo', 'shock', 'stop', {});
  expect(write.mock.calls.filter(c => c[1] === 'strength')).toHaveLength(1);
  await api('devices.pulse', { session, id: 'motor', value: 50, seconds: 2 });
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 128 });
  await api('devices.close', { session });
  await service.shutdown();
});

test('generation events retain timing, status, trace and failure stage, never the conversation or key', async () => {
  const log = createDiagnostics(dir);
  const call = createStore(dir, secure, async (_cfg, _key, messages, _signal, onStatus) => {
    expect(messages[0].content).toContain('"shock","start"');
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

test('real feedback requires a selected role and binding, applies the limit, and rejects stale sessions', async () => {
  jest.useFakeTimers();
  let epoch = 1;
  const clock = { time: 0 };
  const write = jest.fn(async () => ({ ok: true }));
  const service = createFreeConsole({
    devices: { invokeDeviceCapabilityAndWait: write },
    connections: { getControlConnection: () => ({ type: 'ble', connectionSeq: epoch }) },
    bridge: { listDevicesWithCapabilities: () => [{ id: 'demo', type: 'TD01', data: { button0: 1 }, capabilities: ['strength', 'buttonInput'] }] },
    now: () => clock.time, getLock: () => null,
  });
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  const request = { session, id: 'motor', value: 20 };
  const beat = () => api('devices.sync', { session });
  await expect(api('devices.pulse', request)).rejects.toThrow();
  const roles = checkGame(example).devices.map(d => ({ ...d, target: 'demo', epoch: '1' }));
  expect((await api('devices.start', { session, roles, limit: 10 })).values.key).toBe(1);
  for (const bad of [{ value: 101 }, { id: 'key' }, { seconds: 61 }, { seconds: 0 }])
    await expect(api('devices.pulse', { ...request, ...bad })).rejects.toThrow();
  await api('devices.pulse', request);
  await api('devices.pulse', request);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledWith('demo', 'strength', 'set', { value: 26 });
  await tick(clock, 1000, beat);
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 0 });
  await api('devices.pulse', { ...request, value: 5, seconds: 3 });
  await tick(clock, 2000, beat);
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 13 });
  await tick(clock, 1000, beat);
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 0 });
  await api('devices.close', { session });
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
  await jest.advanceTimersByTimeAsync(1000);
  await expect(api('devices.close', { session })).rejects.toThrow('停止未确认');
  expect(service.ownsOutputs()).toBe(true);
  await service.shutdown();
});

const AdmZip = require('adm-zip');
const { buildPackage, platformCheck } = require('../../electron/game-studio/package');
const { submit, apiBase, createClient } = require('../../electron/game-studio/publish');
const BRIDGE = '<script src="/bridge-api/device-api-bridge.js"></script>';
// Old studio games: no official bridge, and no v2 manifest fields.
const legacyOf = html => html.replace(/<script src="\/bridge-api\/device-api-bridge\.js"><\/script>\r?\n?/, '')
  .replace(/,"required":false/g, '');

test('v2 games load only the official bridge and declare the full manifest; old ones stay usable', () => {
  const game = checkGame(example);
  expect(game).toMatchObject({ api: 2, description: expect.any(String), howTo: expect.any(String) });
  expect(game.devices[0]).toEqual({ id: 'key', capability: 'buttonInput', required: false, label: '按键' });
  const legacy = checkGame(legacyOf(example));
  expect(legacy.api).toBeUndefined();
  // Old archives keep the old checks and fields: no v2 schema, no resource rules.
  expect(legacy.devices).toEqual([{ id: 'key', capability: 'buttonInput' }, { id: 'motor', capability: 'strength' }]);
  const looseOld = legacyOf(example).replace('"devices":', '"params":"x","description":7,"devices":')
    .replace('"label":"按键"', '"label":9,"required":"yes"').replace('<body>', '<body><a href="https://example.org">x</a>');
  expect(checkGame(looseOld)).toMatchObject({ title: '绿灯挑战', devices: [{ id: 'key', capability: 'buttonInput' }, expect.anything()] });
  const params = example.replace('"devices":', '"params":[{"key":"rounds","label":"轮数","type":"number","default":5,"min":1}],"devices":');
  expect(checkGame(params).params[0]).toMatchObject({ key: 'rounds', default: 5 });
  for (const bad of [
    example.replace(BRIDGE, '<script src="/bridge-api/other.js"></script>'),
    example.replace(BRIDGE, '<script src="https://cdn.test/device-api-bridge.js"></script>'),
    example.replace('</head>', `${BRIDGE}</head>`),
    example.replace('<body>', `<body>${BRIDGE}`),
    example.replace('<body>', '<body><img src="/logo.png">'),
    example.replace('<body>', '<body><a href="https://example.org">x</a>'),
    params.replace('"default":5', '"default":"5"'),
    params.replace('"type":"number"', '"type":"color"'),
    example.replace('"required":false', '"required":"no"'),
  ]) expect(() => checkGame(bad)).toThrow();
});

test('export builds an official package with a stable gameId; old versions cannot be exported', async () => {
  const project = await store('import', { html: example });
  const first = await store('export', { id: project.id, version: 1 });
  expect(first.project.gameId).toMatch(/^studio-[0-9a-f]{8}$/);
  const again = await store('export', { id: project.id, version: 1 });
  expect(again.project.gameId).toBe(first.project.gameId);
  expect((await store('get', { id: project.id })).gameId).toBe(first.project.gameId);
  const entries = new AdmZip(first.zip).getEntries();
  expect(entries.map(e => e.entryName)).toEqual(['index.html']);
  const html = entries[0].getData().toString('utf8');
  const manifest = platformCheck(html);
  expect(manifest).toMatchObject({ id: first.project.gameId, version: '1.0.1', title: '绿灯挑战',
    devices: [{ id: 'key', required: false, capabilities: ['buttonInput'] }, { id: 'motor', required: false }] });
  expect(html).toContain(BRIDGE);
  expect(first.name).toBe(`${first.project.gameId}-1.0.1.zip`);
  // Defaults: required is true and the description falls back to the title.
  const bare = example.replace(/"description":"[^"]*",/, '').replace(/,"required":false/g, '');
  const pack = buildPackage({ html: bare, version: 3 }, 'studio-0123abcd');
  expect(pack.manifest).toMatchObject({ version: '1.0.3', description: '绿灯挑战', devices: [{ required: true }, { required: true }] });
  expect(pack.html).not.toMatch(/"<\//);
  const old = await store('import', { html: legacyOf(example) });
  await expect(store('export', { id: old.id, version: 1 })).rejects.toThrow('旧接口');
  expect((await store('get', { id: old.id })).gameId).toMatch(/^studio-/);
  expect(() => platformCheck(pack.html.replace('<body>', '<body><img src="/x.png">'))).toThrow();
});

// A fake game API: records every request and answers like game-platform api.go.
function fakeApi(mode, fail = {}) {
  const calls = [];
  const fetcher = jest.fn(async (url, options) => {
    calls.push({ url, ...options });
    const path = new URL(url).pathname;
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (fail[path]) return reply(fail[path][0], { error: { code: 'X', message: fail[path][1] } });
    if (path === '/api/submissions') return reply(201, { submission: { id: 'sub_1' },
      upload: mode === 'local' ? { mode } : { mode, action: 'https://bucket.oss.test/', fields: { key: 'submissions/a.zip', policy: 'p' } } });
    if (path === '/' || path.endsWith('/local-upload')) return mode === 'local' ? reply(200, { ok: true }) : new Response(null, { status: 204 });
    if (path.endsWith('/complete')) return reply(200, { submission: { id: 'sub_1', status: 'pending' } });
    return reply(404, { error: { message: 'not found' } });
  });
  return { calls, fetcher };
}
const base = 'http://127.0.0.1:8787';
const zip = Buffer.from('PK-test');

test('publish uploads through OSS form fields before the file, then completes, with no Origin header', async () => {
  const { calls, fetcher } = fakeApi('oss-form');
  const result = await submit({ token: 'tok', zip, name: 'g.zip', title: 'T', description: 'D', authorName: 'A', base, fetcher });
  expect(result).toEqual({ submissionId: 'sub_1', status: 'pending' });
  expect(calls.map(c => c.url)).toEqual([`${base}/api/submissions`, 'https://bucket.oss.test/', `${base}/api/submissions/sub_1/complete`]);
  expect(JSON.parse(calls[0].body)).toEqual({ authorName: 'A', title: 'T', description: 'D', kind: 'zip', gitUrl: '' });
  expect(calls[0].headers.Authorization).toBe('Bearer tok');
  expect(calls[1].headers).toBeUndefined();
  expect([...calls[1].body.keys()]).toEqual(['key', 'policy', 'file']);
  expect(Buffer.from(await calls[1].body.get('file').arrayBuffer())).toEqual(zip);
  expect(calls[2].body).toBe('{}');
  for (const c of calls) expect(JSON.stringify(c.headers || {})).not.toMatch(/origin/i);
});

test('publish uses the local upload route with the token and passes server errors through unchanged', async () => {
  const local = fakeApi('local');
  await submit({ token: 'tok', zip, name: 'g.zip', title: 'T', base, fetcher: local.fetcher });
  expect(local.calls[1]).toMatchObject({ url: `${base}/api/submissions/sub_1/local-upload`, headers: { Authorization: 'Bearer tok' } });
  expect([...local.calls[1].body.keys()]).toEqual(['file']);
  const message = 'manifest version 1.0.1 must be greater than published version 1.0.2';
  const failing = fakeApi('local', { '/api/submissions/sub_1/complete': [400, message] });
  await expect(submit({ token: 'tok', zip, name: 'g.zip', title: 'T', base, fetcher: failing.fetcher })).rejects.toThrow(message);
  const signedOut = fakeApi('local', { '/api/submissions': [401, 'please sign in with your mobile account'] });
  await expect(submit({ token: 'old', zip, name: 'g.zip', title: 'T', base, fetcher: signedOut.fetcher }))
    .rejects.toMatchObject({ code: 'AUTH_REQUIRED', message: 'please sign in with your mobile account' });
  await expect(submit({ token: '', zip, base, fetcher: local.fetcher })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(apiBase(undefined)).toBe('https://game-api.undersilicon.cn');
  expect(apiBase('http://127.0.0.1:8787/')).toBe(base);
  expect(() => apiBase('http://game.example.org')).toThrow();
});

test('v2 shock stops 10 s after the last start, is never renewed, and reports the voltage actually sent', async () => {
  jest.useFakeTimers();
  const clock = { time: 0 };
  const { write, service } = console('DIANJI', ['shock'], clock, { safe: 1 });
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  const beat = () => api('devices.sync', { session });
  await api('devices.start', { session, roles: [{ id: 'spark', target: 'demo', epoch: '1', capability: 'shock' }], limit: 50 });
  for (const value of [101, -1, 1.5]) await expect(api('devices.output', { session, id: 'spark', value })).rejects.toThrow();
  // Voltage 80 under a 50 % limit is level 50 on the protected 0~36 V range.
  expect(await api('devices.output', { session, id: 'spark', value: 80 })).toEqual({ voltage: 18 });
  expect(write).toHaveBeenLastCalledWith('demo', 'shock', 'start', { voltage: 18 });
  await tick(clock, 6000, beat);
  expect(await api('devices.output', { session, id: 'spark', value: 24 })).toEqual({ voltage: 9 });
  await tick(clock, 9500, beat);
  expect(write.mock.calls.map(c => c[2])).toEqual(['start', 'start']);
  await tick(clock, 600, beat);
  expect(write.mock.calls.map(c => c[2])).toEqual(['start', 'start', 'stop']);
  await tick(clock, 12000, beat);
  expect(write).toHaveBeenCalledTimes(3);
  expect(await api('devices.output', { session, id: 'spark', value: 0 })).toEqual({ voltage: 0 });
  await api('devices.close', { session });
  await service.shutdown();
});

test('roles sharing one channel: a later set or stop cancels the earlier renewal', async () => {
  jest.useFakeTimers();
  const clock = { time: 0 };
  const { write, service } = console('TD01', ['strength'], clock);
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  const beat = () => api('devices.sync', { session });
  const roles = ['a', 'b'].map(id => ({ id, target: 'demo', epoch: '1', capability: 'strength' }));
  await api('devices.start', { session, roles, limit: 100 });
  await api('devices.output', { session, id: 'a', value: 255 });
  await api('devices.output', { session, id: 'b', value: 128 });
  await api('devices.output', { session, id: 'b', value: 0 });
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 0 });
  const count = write.mock.calls.length;
  for (let i = 0; i < 950; i++) {
    clock.time += 1000;
    await jest.advanceTimersByTimeAsync(1000);
    await beat();
  }
  expect(write).toHaveBeenCalledTimes(count);
  await api('devices.close', { session });
  await service.shutdown();
});

test('v2 strength maps 0~255 under the percent limit and outlasts the 900 s channel limit until stop', async () => {
  jest.useFakeTimers();
  const clock = { time: 0 };
  const { write, service } = console('TD01', ['strength'], clock);
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  const beat = () => api('devices.sync', { session });
  await api('devices.start', { session, roles: [{ id: 'motor', target: 'demo', epoch: '1', capability: 'strength' }], limit: 50 });
  await expect(api('devices.output', { session, id: 'motor', value: 256 })).rejects.toThrow();
  await api('devices.output', { session, id: 'motor', value: 255 });
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 128 });
  await api('devices.output', { session, id: 'motor', value: 1 });
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 3 });
  for (let i = 0; i < 1000; i++) {
    clock.time += 1000;
    await jest.advanceTimersByTimeAsync(1000);
    await beat();
  }
  expect(write.mock.calls.every(c => c[3].value > 0)).toBe(true);
  expect(write).toHaveBeenCalledTimes(3);
  await api('devices.output', { session, id: 'motor', value: 0 });
  expect(write).toHaveBeenLastCalledWith('demo', 'strength', 'set', { value: 0 });
  await api('devices.close', { session });
  await service.shutdown();
});

test('a connection change found by sync ends the session at once: no renewal and no further output', async () => {
  jest.useFakeTimers();
  let epoch = 1;
  const clock = { time: 0 };
  const write = jest.fn(async () => ({ ok: true }));
  const service = createFreeConsole({
    devices: { invokeDeviceCapabilityAndWait: write, stopExecutionDeviceAndWait: async () => ({ confirmed: true }) },
    connections: { getControlConnection: () => ({ type: 'ble', connectionSeq: epoch }) },
    bridge: { listDevicesWithCapabilities: () => [{ id: 'demo', type: 'TD01', data: {}, capabilities: ['strength'] }] },
    now: () => clock.time, getLock: () => null,
  });
  const close = jest.spyOn(service, 'close');
  const api = createDevices(service, () => clock.time);
  const { session } = await api('devices.open');
  await api('devices.start', { session, roles: [{ id: 'motor', target: 'demo', epoch: '1', capability: 'strength' }], limit: 100 });
  await api('devices.output', { session, id: 'motor', value: 200 });
  epoch++;
  await expect(api('devices.sync', { session })).rejects.toThrow('连接已变化');
  expect(close).toHaveBeenCalledTimes(1);
  await expect(api('devices.output', { session, id: 'motor', value: 10 })).rejects.toThrow('会话已结束');
  await expect(api('devices.sync', { session })).rejects.toThrow('会话已结束');
  const count = write.mock.calls.length;
  clock.time += 1000 * 1000;
  await jest.advanceTimersByTimeAsync(1000 * 1000);
  expect(write).toHaveBeenCalledTimes(count);
  await api('devices.close', { session }).catch(() => {});
  expect(close).toHaveBeenCalledTimes(1);
  await service.shutdown();
});

test('hardware button messages become the official pushDown, pushUp and pressed events', async () => {
  let notify;
  const devices = [{ type: 'ZIDONGSUO', id: 'key', epoch: '1', capabilities: ['buttonInput'], data: {}, connected: true, writableLevels: [] }];
  const api = createDevices({ open: async () => ({ session: 'a' }), sync: () => ({ devices }) }, undefined, fn => { notify = fn; });
  const { session } = await api('devices.open');
  await api('devices.start', { session, roles: [{ id: 'key', target: 'key', epoch: '1', capability: 'buttonInput' }], limit: 1 });
  for (const payload of [{ method: 'low' }, { method: 'high' }, { method: 'action', action: 'key_clicked' }, { method: 'other' }])
    notify({ deviceId: 'key', payload });
  expect((await api('devices.sync', { session })).events).toEqual({ key: ['pushDown', 'pushUp', 'pressed'] });
  expect((await api('devices.sync', { session })).events).toBeUndefined();
});

test('only executable script tags count as the official bridge; export puts the manifest first', () => {
  const head = '<meta charset="UTF-8">';
  const old = legacyOf(example);
  for (const inert of [`<!-- ${BRIDGE} -->`, `<template>${BRIDGE}</template>`, `<noscript>${BRIDGE}</noscript>`])
    expect(checkGame(old.replace(head, `${head}${inert}`)).api).toBeUndefined();
  // Bridge text inside a script body never counts, and any other script src stays forbidden.
  expect(() => checkGame(old.replace(head, `${head}<script>const tag = '${BRIDGE.replace('</script>', '<\\/script>')}'</script>`))).toThrow();
  expect(checkGame(example.replace(head, `${head}<!-- ${BRIDGE} -->`)).api).toBe(2);
  // A model that put the bridge first still exports with the manifest ahead of it.
  const bridgeFirst = example.replace(`${BRIDGE}\n`, '').replace(head, `${head}\n${BRIDGE}`);
  expect(checkGame(bridgeFirst).api).toBe(2);
  const { html } = buildPackage({ html: bridgeFirst, version: 1 }, 'studio-0123abcd');
  expect(html.indexOf('id="game-manifest"')).toBeLessThan(html.indexOf(BRIDGE));
  expect(() => platformCheck(bridgeFirst.replace('"title"', '"id":"studio-0123abcd","version":"1.0.1","title"'))).toThrow('precede');
});

// A fake game API whose failures can be armed for the next call to a path.
function flakyApi(mode) {
  const { calls, fetcher } = fakeApi(mode);
  const failures = new Map();
  const flaky = jest.fn(async (url, options) => {
    const path = new URL(url).pathname;
    if (failures.has(path)) {
      calls.push({ url, ...options });
      const message = failures.get(path);
      failures.delete(path);
      return new Response(JSON.stringify({ error: { code: 'X', message } }), { status: 400 });
    }
    return fetcher(url, options);
  });
  const platform = ({ token }) => createClient({ token, base, fetcher: flaky });
  return { calls, failures, platform, paths: () => calls.map(c => new URL(c.url).pathname) };
}
const publishData = id => ({ id, version: 1, token: 'secret-token', title: '弹窗标题', description: '弹窗简介', authorName: '作者' });

test('publish writes the dialog title and description into the package manifest and keeps no token', async () => {
  const api = flakyApi('local');
  const call = createStore(dir, secure, completion, () => {}, api.platform);
  const { id } = await call('import', { html: example });
  const { project } = await call('publish', publishData(id));
  const upload = api.calls.find(c => c.url.endsWith('/local-upload'));
  const html = new AdmZip(Buffer.from(await upload.body.get('file').arrayBuffer())).getEntries()[0].getData().toString('utf8');
  expect(platformCheck(html)).toMatchObject({ title: '弹窗标题', description: '弹窗简介' });
  expect(project.publishes).toEqual([expect.objectContaining({ version: 1, gameVersion: '1.0.1', submissionId: 'sub_1',
    status: 'pending', stage: 'submitted', mode: 'local' })]);
  for (const name of await fs.readdir(path.join(dir, 'projects')))
    expect(await fs.readFile(path.join(dir, 'projects', name), 'utf8')).not.toContain('secret-token');
  // A version under review is never sent again.
  const before = api.calls.length;
  await expect(call('publish', publishData(id))).rejects.toThrow('该版本已提交审核');
  expect(api.calls).toHaveLength(before);
});

test('a failed complete resumes the same local draft: changed content is uploaded again, never a new submission', async () => {
  const api = flakyApi('local');
  const call = createStore(dir, secure, completion, () => {}, api.platform);
  const { id } = await call('import', { html: example });
  api.failures.set('/api/submissions/sub_1/complete', 'manifest id is owned by another author');
  await expect(call('publish', publishData(id))).rejects.toThrow('owned by another author');
  expect((await call('get', { id })).publishes[0]).toMatchObject({ status: 'draft', stage: 'uploaded' });
  api.calls.length = 0;
  await call('publish', publishData(id));
  expect(api.paths()).toEqual(['/api/submissions/sub_1/complete']);
  api.failures.set('/api/submissions/sub_1/complete', 'try again');
  const other = await call('import', { html: example });
  await expect(call('publish', publishData(other.id))).rejects.toThrow('try again');
  api.calls.length = 0;
  await call('publish', { ...publishData(other.id), title: '改过的标题' });
  expect(api.paths()).toEqual(['/api/submissions/sub_1/local-upload', '/api/submissions/sub_1/complete']);
  expect((await call('get', { id: other.id })).publishes).toHaveLength(1);
});

test('an OSS draft resumes only to complete; a failed OSS upload needs a new ticket and a new submission', async () => {
  const api = flakyApi('oss-form');
  const call = createStore(dir, secure, completion, () => {}, api.platform);
  const { id } = await call('import', { html: example });
  api.failures.set('/', 'upload denied');
  await expect(call('publish', publishData(id))).rejects.toThrow('upload denied');
  api.calls.length = 0;
  await call('publish', publishData(id));
  expect(api.paths()).toEqual(['/api/submissions', '/', '/api/submissions/sub_1/complete']);
  expect((await call('get', { id })).publishes.map(p => p.status)).toEqual(['abandoned', 'pending']);
  const other = await call('import', { html: example });
  api.failures.set('/api/submissions/sub_1/complete', 'busy');
  await expect(call('publish', publishData(other.id))).rejects.toThrow('busy');
  api.calls.length = 0;
  await call('publish', publishData(other.id));
  expect(api.paths()).toEqual(['/api/submissions/sub_1/complete']);
});
