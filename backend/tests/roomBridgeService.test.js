// 联机房间的信任规则与网页通道：只给声明 room 的内置 / game.undersilicon.cn 游戏开放，
// 开发放行的外部来源拿不到脚本和通道，MQTT 凭据不进网页。
const GAMES = {
  'room-builtin': { id: 'room-builtin', version: '1.1.0', source: 'builtin', release: { kind: 'builtin', version: '1.1.0' },
    permissions: ['room'], gamePath: '/games/room-builtin/index.html' },
  'room-official': { id: 'room-official', version: '2.0.0', source: 'saved', cached: true,
    release: { kind: 'cache', version: '2.0.0', registrySource: 'https://game.undersilicon.cn/registry.json' },
    permissions: ['room'], gamePath: '/games/cache/room-official/2.0.0/index.html',
    externalUrl: 'https://game.undersilicon.cn/games/room-official/' },
  'room-other-source': { id: 'room-other-source', version: '1.0.0', source: 'saved', cached: true,
    release: { kind: 'cache', version: '1.0.0', registrySource: 'https://evil.example/registry.json' },
    permissions: ['room'], gamePath: '/games/cache/room-other-source/1.0.0/index.html' },
  'room-imported': { id: 'room-imported', version: '1.0.0', source: 'saved', permissions: ['room'],
    gamePath: '/games/room-imported/index.html' },
  'plain-builtin': { id: 'plain-builtin', version: '1.0.0', source: 'builtin', release: { kind: 'builtin', version: '1.0.0' },
    permissions: [], gamePath: '/games/plain-builtin/index.html' },
};

jest.mock('../services/gameReleaseService', () => ({
  resolveLaunch: jest.fn((id) => GAMES[id] || null),
  resolveLocal: jest.fn(),
}));
jest.mock('../services/localAppProcessService', () => ({ stopAll: jest.fn(async () => {}) }));
jest.mock('../services/remoteSessionService', () => ({ isOperatorRemoteMode: () => false }));
jest.mock('../game-runtime/gameHostService', () => ({ isHostGame: () => false, start: jest.fn(), stop: jest.fn() }));
jest.mock('../services/consoleHandoff', () => ({ prepare: jest.fn(async () => {}) }));

const { EventEmitter } = require('events');
const externalGameAccessService = require('../services/externalGameAccessService');
const gameLaunchService = require('../services/gameLaunchService');
const tokens = require('../services/gameLaunchTokenService');
const trust = require('../services/roomGameTrust');
const roomBridge = require('../services/roomBridgeService');
const { BRIDGE_INTERNAL_HEADER } = require('../constants/bridgeAccess');
const { setup, flush } = require('./helpers/roomFakes');

beforeEach(() => tokens._resetForTests());

async function launch(id) {
  const result = await gameLaunchService.startGame({ gameId: id });
  return result.runtime.gameToken;
}

describe('信任规则（启动时判定，写进启动令牌）', () => {
  test.each([
    ['room-builtin', { gameId: 'room-builtin', gameVersion: '1.1.0' }],
    ['room-official', { gameId: 'room-official', gameVersion: '2.0.0' }],
  ])('%s 拿到房间身份', async (id, identity) => {
    const token = await launch(id);
    expect(roomBridge.resolveRoomIdentity(token)).toMatchObject(identity);
  });

  test.each(['room-other-source', 'room-imported', 'plain-builtin'])('%s 拿不到房间身份', async (id) => {
    const token = await launch(id);
    expect(token).toBeTruthy();
    expect(roomBridge.resolveRoomIdentity(token)).toBeNull();
  });

  test('外部网页（开发放行 / 代理）没有令牌也没有房间身份', async () => {
    const result = await gameLaunchService.startGame({ gameId: '', externalUrl: 'http://localhost:8080/game.html' });
    expect(result.runtime.gameToken).toBeUndefined();
    expect(roomBridge.resolveRoomIdentity(undefined)).toBeNull();
    expect(roomBridge.resolveRoomIdentity('forged')).toBeNull();
  });

  test('来源判定只认 https://game.undersilicon.cn', () => {
    expect(trust.isOfficialRegistrySource('https://game.undersilicon.cn/registry.json')).toBe(true);
    expect(trust.isOfficialRegistrySource('http://game.undersilicon.cn/registry.json')).toBe(false);
    expect(trust.isOfficialRegistrySource('https://game.undersilicon.cn.evil.example/registry.json')).toBe(false);
    expect(trust.isOfficialRegistrySource('https://user@game.undersilicon.cn/registry.json')).toBe(false);
    expect(trust.describe({ ...GAMES['room-builtin'], gamePath: '/games/proxy/abc/index.html' })).toBeNull();
    expect(trust.describe({ ...GAMES['room-builtin'], gamePath: 'https://evil.example/index.html' })).toBeNull();
    expect(trust.describe({ ...GAMES['room-builtin'], gamePath: undefined })).toBeNull();
  });
});

describe('/bridge/room 握手', () => {
  const req = (headers) => ({ req: { headers }, origin: headers.origin });

  test('只接受带内部头、Origin 为控制台自身的连接', () => {
    expect(roomBridge.verifyRoomClient(req({ [BRIDGE_INTERNAL_HEADER]: '1', origin: 'http://127.0.0.1:5277' }))).toBe(true);
    expect(roomBridge.verifyRoomClient(req({ [BRIDGE_INTERNAL_HEADER]: '1', origin: 'http://localhost:5173' }))).toBe(true);
    expect(roomBridge.verifyRoomClient(req({ origin: 'http://127.0.0.1:5277' }))).toBe(false);
    expect(roomBridge.verifyRoomClient(req({ [BRIDGE_INTERNAL_HEADER]: '1' }))).toBe(false);
    expect(roomBridge.verifyRoomClient(req({ [BRIDGE_INTERNAL_HEADER]: '1', origin: 'http://localhost:8080' }))).toBe(false);
    expect(roomBridge.verifyRoomClient(req({ [BRIDGE_INTERNAL_HEADER]: '1', origin: 'https://evil.example' }))).toBe(false);
  });

  test('开发放行开着时，本地任意端口的外部页面仍被拒绝', () => {
    const spy = jest.spyOn(externalGameAccessService, 'isTrustedDevOrigin').mockReturnValue(true);
    try {
      expect(roomBridge.verifyRoomClient(req({ [BRIDGE_INTERNAL_HEADER]: '1', origin: 'http://localhost:8080' }))).toBe(false);
      expect(roomBridge.verifyRoomClient(req({ origin: 'http://localhost:8080' }))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('路径只认 /bridge/room', () => {
    expect(roomBridge.isRoomUpgradePath('/bridge/room')).toBe(true);
    expect(roomBridge.isRoomUpgradePath('/bridge/room?x=1')).toBe(true);
    expect(roomBridge.isRoomUpgradePath('/bridge')).toBe(false);
    expect(roomBridge.isRoomUpgradePath('/bridge/room/x')).toBe(false);
  });
});

describe('/bridge-api/room-sdk.js', () => {
  function call(headers) {
    const res = { statusCode: 200, headers: {}, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
    res.json = (body) => { res.body = body; return res; };
    let done;
    const finished = new Promise((resolve) => { done = resolve; });
    res.send = (body) => { res.body = body; done(); return res; };
    res.json = (body) => { res.body = body; done(); return res; };
    roomBridge.serveRoomSdk({ get: (name) => headers[name.toLowerCase()] }, res);
    return finished.then(() => res);
  }

  test('没有内部头（开发放行的外部页面直连后端）：403', async () => {
    const res = await call({ referer: 'http://localhost:8080/game.html' });
    expect(res.statusCode).toBe(403);
  });

  test('受信联机游戏页拿到真实脚本，其他页面拿到空脚本', async () => {
    await launch('room-official');
    await launch('room-imported');
    const internal = { [BRIDGE_INTERNAL_HEADER]: '1' };
    const real = await call({ ...internal, referer: 'http://127.0.0.1:5277/games/cache/room-official/2.0.0/index.html?x=1' });
    expect(real.body).toContain('window.UnderSiliconRoom = Object.freeze');
    const imported = await call({ ...internal, referer: 'http://127.0.0.1:5277/games/room-imported/index.html' });
    expect(imported.body).not.toContain('UnderSiliconRoom =');
    const proxied = await call({ ...internal, referer: 'http://127.0.0.1:5277/games/proxy/abc/index.html' });
    expect(proxied.body).not.toContain('UnderSiliconRoom =');
    const foreign = await call({ ...internal, referer: 'http://localhost:8080/games/cache/room-official/2.0.0/index.html' });
    expect(foreign.body).not.toContain('UnderSiliconRoom =');
    const none = await call(internal);
    expect(none.body).not.toContain('UnderSiliconRoom =');
  });
});

describe('/bridge/room 消息', () => {
  function fakeWs() {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.sent = [];
    ws.send = (text) => ws.sent.push(JSON.parse(text));
    ws.close = jest.fn((code) => { ws.closedWith = code; });
    ws.deliver = async (msg) => { ws.emit('message', Buffer.from(JSON.stringify(msg))); await flush(); };
    return ws;
  }

  test('令牌没有房间身份：init 报 ROOM_FORBIDDEN 并关闭，后续调用被拒', async () => {
    const ctx = setup({ self: { roomId: 'r1', hostEpoch: 0, userId: 'u1', role: 'host' } });
    const ws = fakeWs();
    roomBridge.handleConnection(ws, ctx.service);
    await ws.deliver({ id: 'i', action: 'init', gameToken: await launch('room-imported') });
    expect(ws.sent[0]).toEqual({ id: 'i', error: { code: 'ROOM_FORBIDDEN', message: expect.any(String) } });
    expect(ws.closedWith).toBe(4003);
    await ws.deliver({ id: 'c', action: 'call', method: 'create', args: [{ capacity: 3 }] });
    expect(ws.sent[1].error.code).toBe('ROOM_FORBIDDEN');
    expect(ctx.api.createRoom).not.toHaveBeenCalled();
  });

  test('受信游戏：create 用令牌里的游戏身份，凭据不进网页，推送消息，断开即关房', async () => {
    const ctx = setup({ self: { roomId: 'r1', hostEpoch: 0, userId: 'u1', role: 'host' } });
    const ws = fakeWs();
    roomBridge.handleConnection(ws, ctx.service);
    await ws.deliver({ id: 'i', action: 'init', gameToken: await launch('room-builtin') });
    expect(ws.sent[0]).toEqual({ id: 'i', result: { ready: true } });
    await ws.deliver({ id: 'c', action: 'call', method: 'create', args: [{ capacity: 3, gameId: 'x' }] });
    expect(ctx.api.createRoom).toHaveBeenCalledWith('account-token', 3, { gameId: 'room-builtin', gameVersion: '1.1.0' });
    const created = ws.sent.find((m) => m.id === 'c');
    expect(created.result).toMatchObject({ id: 'r1', gameId: 'room-builtin', roomSessionId: 'r1:0' });
    expect(JSON.stringify(ws.sent)).not.toMatch(/jwt-secret|password|clientId|brokerUrl/);
    expect(ws.sent.filter((m) => m.event === 'connection').map((m) => m.data)).toEqual(['connecting', 'connected']);

    ctx.fake.last.emit('message', 'rooms/r1/commands/u2', Buffer.from(JSON.stringify({
      protocolVersion: 1, roomSessionId: 'r1:0', messageId: 'm1', type: 'play', senderConnectionEpoch: 'e',
      sequence: 1, timestamp: '2026-12-20T00:00:00.000Z', payload: { a: 1 },
    })));
    await flush();
    const pushed = ws.sent.find((m) => m.event === 'message');
    expect(pushed.data).toMatchObject({ kind: 'command', message: { topic: 'rooms/r1/commands/u2', topicUserId: 'u2' } });

    await ws.deliver({ id: 'p', action: 'call', method: 'publishEvent', args: ['state', { n: 1 }] });
    expect(typeof ws.sent.find((m) => m.id === 'p').result).toBe('string');
    await ws.deliver({ id: 'bad', action: 'call', method: 'publishEvent', args: ['bad type', {}] });
    expect(ws.sent.find((m) => m.id === 'bad').error.code).toBe('ROOM_INVALID_ARGUMENT');
    await ws.deliver({ id: 's', action: 'call', method: 'requestSync', args: [-1] });
    expect(ws.sent.find((m) => m.id === 's').error.code).toBe('ROOM_INVALID_ARGUMENT');
    await ws.deliver({ id: 'u', action: 'call', method: '_teardown', args: [] });
    expect(ws.sent.find((m) => m.id === 'u').error.code).toBe('ROOM_INVALID_ARGUMENT');

    ws.emit('close');
    await flush();
    expect(ctx.api.closeRoom).toHaveBeenCalledWith('account-token', 'r1');
    expect(ctx.fake.last.ended).toBe(true);
  });
});
