// 联机房间接口契约：用假 roomApiService + 假 MQTT 覆盖返回值、错误码与生命周期（ROOM_PROTOCOL.md 第 1–3 节）。
const { setup, enter, flush, apiError, createApi } = require('./helpers/roomFakes');

const HOST = { roomId: 'r1', hostEpoch: 2, userId: 'u1', role: 'host' };
const PLAYER = { roomId: 'r1', hostEpoch: 0, userId: 'u2', role: 'player' };

describe('create / join', () => {
  test('create 用页面所属游戏的 gameId/gameVersion，返回 RoomInfo，按协议连 MQTT', async () => {
    const ctx = setup({ self: HOST });
    const info = await ctx.page.create({ capacity: 3, gameId: 'evil', gameVersion: '9.9.9' });
    expect(ctx.api.createRoom).toHaveBeenCalledWith('account-token', 3, { gameId: 'doudizhu-room', gameVersion: '1.1.0' });
    expect(info).toMatchObject({
      id: 'r1', joinCode: 'CODE123', gameId: 'doudizhu-room', capacity: 3, status: 'waiting',
      hostUserId: 'u1', hostEpoch: 2, self: { userId: 'u1', role: 'host' }, roomSessionId: 'r1:2',
    });
    expect(JSON.stringify(info)).not.toContain('jwt-secret');
    const client = ctx.fake.last;
    expect(client.url).toBe('wss://broker.test:8084/mqtt');
    expect(client.options).toMatchObject({
      protocolVersion: 5, clean: true, clientId: 'room_r1_u1', username: 'u1', password: 'jwt-secret',
      will: { topic: 'rooms/r1/presence/u1', payload: '{"status":"offline"}', qos: 1, retain: true },
    });
    expect(client.subscriptions).toEqual(['rooms/r1/events', 'rooms/r1/private/u1', 'rooms/r1/commands/+']);
    expect(client.subscribeOptions).toEqual({ qos: 1 });
    expect(ctx.fake.publishes[0]).toMatchObject({
      topic: 'rooms/r1/presence/u1', payload: '{"status":"online"}', options: { qos: 1, retain: true },
    });
    expect(ctx.states()).toEqual(['connecting', 'connected']);
    expect(ctx.page.current()).toEqual(info);
  });

  test('join 以玩家身份连接，不订阅 commands', async () => {
    const ctx = setup({ self: PLAYER });
    const info = await ctx.page.join(' CODE123 ');
    expect(ctx.api.joinRoom).toHaveBeenCalledWith('account-token', 'CODE123');
    expect(info.self).toEqual({ userId: 'u2', role: 'player' });
    expect(ctx.fake.last.subscriptions).toEqual(['rooms/r1/events', 'rooms/r1/private/u2']);
  });

  test.each([
    [undefined], [{}], [{ capacity: 0 }], [{ capacity: 9 }], [{ capacity: 2.5 }], [{ capacity: '3' }],
  ])('create 参数不对报 ROOM_INVALID_ARGUMENT：%p', async (options) => {
    const ctx = setup({ self: HOST });
    await expect(ctx.page.create(options)).rejects.toMatchObject({ code: 'ROOM_INVALID_ARGUMENT' });
    expect(ctx.api.createRoom).not.toHaveBeenCalled();
  });

  test.each([[''], ['a/b'], [42], [null], ['x'.repeat(65)]])('join 房间码不对报 ROOM_INVALID_ARGUMENT：%p', async (code) => {
    const ctx = setup({ self: PLAYER });
    await expect(ctx.page.join(code)).rejects.toMatchObject({ code: 'ROOM_INVALID_ARGUMENT' });
  });

  test('未登录报 ROOM_NOT_LOGGED_IN', async () => {
    const ctx = setup({ self: HOST, token: null });
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_NOT_LOGGED_IN' });
  });

  test('已在房间里再 create / join 报 ROOM_BUSY', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_BUSY' });
    await expect(ctx.page.join('CODE123')).rejects.toMatchObject({ code: 'ROOM_BUSY' });
  });

  test.each([
    [401, 'ROOM_NOT_LOGGED_IN'], [403, 'ROOM_FORBIDDEN'], [404, 'ROOM_NOT_FOUND'],
    [409, 'ROOM_CONFLICT'], [502, 'ROOM_UNAVAILABLE'], [503, 'ROOM_UNAVAILABLE'], [400, 'ROOM_INVALID_ARGUMENT'],
  ])('服务端 %i 映射为 %s，message 保留服务端原文', async (status, code) => {
    const ctx = setup({ self: PLAYER });
    ctx.api.joinRoom.mockRejectedValueOnce(apiError(status, 'Room is full'));
    await expect(ctx.page.join('CODE123')).rejects.toMatchObject({ code, message: 'Room is full' });
    expect(ctx.page.current()).toBeNull();
  });

  test('brokerUrl 不是 wss: 拒绝连接，并把刚建的房间关掉', async () => {
    const api = createApi(HOST);
    api.getMqttCredential.mockResolvedValueOnce({ brokerUrl: 'ws://broker.test', userId: 'u1', role: 'host' });
    const ctx = setup({ self: HOST, api });
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    expect(ctx.fake.clients).toHaveLength(0);
    expect(api.closeRoom).toHaveBeenCalledWith('account-token', 'r1');
    expect(api.leaveRoom).not.toHaveBeenCalled();
  });

  test('建房后获取 MQTT 凭据失败：房主调用 closeRoom 回滚', async () => {
    const api = createApi(HOST);
    api.getMqttCredential.mockRejectedValueOnce(apiError(502, 'mqtt token failed'));
    const ctx = setup({ self: HOST, api });
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    expect(api.closeRoom).toHaveBeenCalledWith('account-token', 'r1');
    expect(api.leaveRoom).not.toHaveBeenCalled();
  });

  test('MQTT 连不上：报 ROOM_UNAVAILABLE，房主关房并推 closed', async () => {
    const ctx = setup({ self: HOST });
    ctx.fake.failConnect = true;
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    expect(ctx.api.closeRoom).toHaveBeenCalledWith('account-token', 'r1');
    expect(ctx.page.current()).toBeNull();
    expect(ctx.states()).toEqual(['connecting', 'closed']);
    expect(ctx.roomChanges()).toEqual([]);
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    expect(ctx.states()).toEqual(['connecting', 'closed', 'connecting', 'closed']);
  });

  test('broker 拒绝订阅（SUBACK >= 0x80）：不当作已连接，报 ROOM_UNAVAILABLE 并推 closed', async () => {
    const ctx = setup({ self: HOST });
    ctx.fake.refuseSubscribe = true;
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    expect(ctx.page.current()).toBeNull();
    expect(ctx.states()).toEqual(['connecting', 'closed']);
  });

  test('加入别的游戏的房间：报 ROOM_CONFLICT，不调离开（可能是自己在别处的房间）', async () => {
    const ctx = setup({ self: PLAYER, api: createApi(PLAYER, 'remote-game') });
    await expect(ctx.page.join('CODE123')).rejects.toMatchObject({ code: 'ROOM_CONFLICT' });
    expect(ctx.api.getMqttCredential).not.toHaveBeenCalled();
    expect(ctx.api.leaveRoom).not.toHaveBeenCalled();
    expect(ctx.api.closeRoom).not.toHaveBeenCalled();
  });
});

describe('房间管理', () => {
  test('不在房间里：refresh / activate / kick / 发消息报 ROOM_NOT_IN_ROOM；current 为 null；leave 无操作', async () => {
    const ctx = setup({ self: HOST });
    expect(ctx.page.current()).toBeNull();
    await expect(ctx.page.refresh()).rejects.toMatchObject({ code: 'ROOM_NOT_IN_ROOM' });
    await expect(ctx.page.activate()).rejects.toMatchObject({ code: 'ROOM_NOT_IN_ROOM' });
    await expect(ctx.page.kick('u2')).rejects.toMatchObject({ code: 'ROOM_NOT_IN_ROOM' });
    await expect(ctx.page.publish('command', null, 'x', {})).rejects.toMatchObject({ code: 'ROOM_NOT_IN_ROOM' });
    await expect(ctx.page.leave()).resolves.toBeUndefined();
    expect(ctx.api.leaveRoom).not.toHaveBeenCalled();
  });

  test('玩家调 activate / kick 报 ROOM_NOT_HOST', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    await expect(ctx.page.activate()).rejects.toMatchObject({ code: 'ROOM_NOT_HOST' });
    await expect(ctx.page.kick('h0')).rejects.toMatchObject({ code: 'ROOM_NOT_HOST' });
    expect(ctx.api.activateRoom).not.toHaveBeenCalled();
  });

  test('activate 后返回最新 RoomInfo，并每 10 秒发心跳', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    expect(ctx.timers.delays()).not.toContain(10000);
    const info = await ctx.page.activate();
    expect(info.status).toBe('active');
    expect(ctx.api.activateRoom).toHaveBeenCalledWith('account-token', 'r1');
    await ctx.timers.fire(10000);
    await ctx.timers.fire(10000);
    expect(ctx.api.heartbeat).toHaveBeenCalledTimes(2);
    expect(ctx.api.heartbeat).toHaveBeenCalledWith('account-token', 'r1');
  });

  test('房主重进已 active 房间时立即续租并启动 10 秒心跳', async () => {
    const api = createApi(HOST);
    api.room.status = 'active';
    const ctx = setup({ self: HOST, api });
    await ctx.page.join('CODE123');
    expect(ctx.api.heartbeat).toHaveBeenCalledTimes(1);
    expect(ctx.timers.delays()).toContain(10000);
    await ctx.timers.fire(10000);
    expect(ctx.api.heartbeat).toHaveBeenCalledTimes(2);
    expect(ctx.api.heartbeat).toHaveBeenCalledWith('account-token', 'r1');
  });

  test('房主轮询发现房间变为 active 时立即续租并补启 10 秒心跳', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    expect(ctx.timers.delays()).not.toContain(10000);
    ctx.api.room.status = 'active';
    await ctx.timers.fire(3000);
    expect(ctx.api.heartbeat).toHaveBeenCalledTimes(1);
    expect(ctx.timers.delays()).toContain(10000);
    await ctx.timers.fire(10000);
    expect(ctx.api.heartbeat).toHaveBeenCalledTimes(2);
    expect(ctx.api.heartbeat).toHaveBeenCalledWith('account-token', 'r1');
  });

  test('kick 校验 userId，成功后返回最新 RoomInfo；服务端 409 报 ROOM_CONFLICT', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await expect(ctx.page.kick('a/b')).rejects.toMatchObject({ code: 'ROOM_INVALID_ARGUMENT' });
    const info = await ctx.page.kick('u2');
    expect(ctx.api.kickMember).toHaveBeenCalledWith('account-token', 'r1', 'u2');
    expect(info.id).toBe('r1');
    ctx.api.kickMember.mockRejectedValueOnce(apiError(409, 'Host cannot be kicked'));
    await expect(ctx.page.kick('u1')).rejects.toMatchObject({ code: 'ROOM_CONFLICT' });
  });

  test('refresh 立即查询服务端', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    ctx.api.room.capacity = 4;
    const info = await ctx.page.refresh();
    expect(info.capacity).toBe(4);
    expect(ctx.page.current().capacity).toBe(4);
  });
});

describe('每 3 秒轮询房间', () => {
  test('内容变化才回调 onRoomChange', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.timers.fire(3000);
    expect(ctx.api.getRoom).toHaveBeenCalledTimes(1);
    expect(ctx.roomChanges()).toHaveLength(0);
    ctx.api.room.members.push({ userId: 'u2', role: 'player', status: 'joined', joinedAt: '2026-12-20T00:00:02.000Z' });
    await ctx.timers.fire(3000);
    const changes = ctx.roomChanges();
    expect(changes[changes.length - 1].members.map((m) => m.userId)).toEqual(['u1', 'u2']);
    const count = changes.length;
    await ctx.timers.fire(3000);
    expect(ctx.roomChanges()).toHaveLength(count);
  });

  test.each([
    ['房间关闭', (api) => { api.room.status = 'closed'; }],
    ['被踢', (api) => { api.room.members[1].status = 'kicked'; }],
    ['服务端 403', (api) => { api.getRoom.mockRejectedValue(apiError(403)); }],
    ['服务端 404', (api) => { api.getRoom.mockRejectedValue(apiError(404)); }],
  ])('%s：onRoomChange(null) 后 onConnectionChange("closed")，断开 MQTT，不再调离开接口', async (_name, mutate) => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    mutate(ctx.api);
    await ctx.timers.fire(3000);
    const tail = ctx.pushes.slice(-2);
    expect(tail).toEqual([{ event: 'roomChange', data: null }, { event: 'connection', data: 'closed' }]);
    expect(ctx.page.current()).toBeNull();
    expect(ctx.fake.last.ended).toBe(true);
    expect(ctx.api.leaveRoom).not.toHaveBeenCalled();
    expect(ctx.timers.items.size).toBe(0);
    await expect(ctx.page.publish('command', null, 'x', {})).rejects.toMatchObject({ code: 'ROOM_NOT_IN_ROOM' });
  });

  test('网络错误不结束房间，继续轮询', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    ctx.api.getRoom.mockRejectedValueOnce(apiError(502));
    await ctx.timers.fire(3000);
    expect(ctx.page.current()).not.toBeNull();
    expect(ctx.timers.delays()).toContain(3000);
  });
});

describe('离开与生命周期', () => {
  async function expectLeft(ctx, apiMethod) {
    expect(ctx.api[apiMethod]).toHaveBeenCalledWith('account-token', 'r1');
    const offline = ctx.fake.publishes.filter((p) => p.payload === '{"status":"offline"}');
    expect(offline).toHaveLength(1);
    expect(offline[0].options).toEqual({ qos: 1, retain: true });
    expect(ctx.fake.last.ended).toBe(true);
    expect(ctx.fake.last.endForce).toBe(false);
    expect(ctx.timers.items.size).toBe(0);
    expect(ctx.page.current()).toBeNull();
  }

  test('房主 leave 即关房（closeRoom），停心跳与轮询，发 offline 后断开', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.page.activate();
    await ctx.page.leave();
    await expectLeft(ctx, 'closeRoom');
    expect(ctx.api.leaveRoom).not.toHaveBeenCalled();
    expect(ctx.pushes.slice(-2)).toEqual([{ event: 'roomChange', data: null }, { event: 'connection', data: 'closed' }]);
    await ctx.page.create({ capacity: 2 });
    expect(ctx.page.current().capacity).toBe(2);
  });

  test('玩家 leave 调 leaveRoom', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    await ctx.page.leave();
    await expectLeft(ctx, 'leaveRoom');
    expect(ctx.api.closeRoom).not.toHaveBeenCalled();
  });

  test('页面关闭（桥接断开）自动离开，之后不能再用', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.page.close();
    await expectLeft(ctx, 'closeRoom');
    expect(ctx.service.pages.size).toBe(0);
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
  });

  test('leaveAll（游戏退出 / 退出登录 / 客户端退出）离开所有游戏页的房间', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.service.shutdown();
    await expectLeft(ctx, 'closeRoom');
  });

  test('leaveGame 只离开该游戏的房间，不误关其他联机游戏', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.service.leaveGame('other-game', 'game-exit:grace-expired');
    expect(ctx.page.current()).not.toBeNull();
    expect(ctx.api.closeRoom).not.toHaveBeenCalled();
    await ctx.service.leaveGame(ctx.page.gameId, 'game-exit:ended');
    await expectLeft(ctx, 'closeRoom');
  });

  test('离开接口失败也照样断开本地连接', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    ctx.api.leaveRoom.mockRejectedValueOnce(apiError(502));
    await ctx.page.leave();
    expect(ctx.fake.last.ended).toBe(true);
    expect(ctx.page.current()).toBeNull();
  });

  test('建房途中页面关闭：建好的房间随即关掉', async () => {
    const ctx = setup({ self: HOST });
    let release;
    ctx.api.getMqttCredential.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const creating = ctx.page.create({ capacity: 3 });
    await flush();
    let closed = false;
    const closing = ctx.page.close().then(() => { closed = true; });
    await flush();
    expect(closed).toBe(false); // 等建房请求回滚完才算关闭
    release({ brokerUrl: 'wss://broker.test', userId: 'u1', role: 'host', clientId: 'c', username: 'u1', password: 'p' });
    await expect(creating).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    await closing;
    expect(ctx.fake.clients).toHaveLength(0);
    expect(ctx.api.closeRoom).toHaveBeenCalledWith('account-token', 'r1');
    expect(ctx.api.leaveRoom).not.toHaveBeenCalled();
  });

  test('取消加入后马上重新加入：旧请求的回滚不会打到新会话', async () => {
    const ctx = setup({ self: PLAYER });
    let release;
    ctx.api.joinRoom.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = ctx.page.join('CODE123');
    await flush();
    const leaving = ctx.page.leave();
    await expect(ctx.page.join('CODE123')).rejects.toMatchObject({ code: 'ROOM_BUSY' });
    release(JSON.parse(JSON.stringify(ctx.api.room)));
    await expect(first).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    await leaving;
    expect(ctx.api.leaveRoom).toHaveBeenCalledTimes(1);
    await ctx.page.join('CODE123');
    expect(ctx.api.leaveRoom).toHaveBeenCalledTimes(1);
    expect(ctx.page.current()).not.toBeNull();
  });

  test('MQTT 连接途中取消：旧回滚结束前新 join 保持 ROOM_BUSY', async () => {
    const ctx = setup({ self: PLAYER });
    let releaseLeave;
    ctx.api.leaveRoom.mockImplementationOnce(() => new Promise((resolve) => { releaseLeave = resolve; }));
    const originalConnect = ctx.fake.connect;
    ctx.service.mqttConnect = (url, options) => {
      const client = originalConnect(url, options);
      client.subscribe = () => {}; // 卡在 MQTT 连接/订阅阶段
      return client;
    };
    const first = ctx.page.join('CODE123');
    await flush();
    const leaving = ctx.page.leave();
    await flush();
    await expect(ctx.page.join('CODE123')).rejects.toMatchObject({ code: 'ROOM_BUSY' });
    releaseLeave();
    await expect(first).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
    await leaving;
    ctx.service.mqttConnect = originalConnect;
    await ctx.page.join('CODE123');
    expect(ctx.page.current()).not.toBeNull();
  });

  test('shutdown 后不再接受建房', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.service.shutdown();
    expect(ctx.api.closeRoom).toHaveBeenCalledTimes(1);
    await expect(ctx.page.create({ capacity: 3 })).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
  });
});

describe('断线重连与凭据刷新', () => {
  test('异常断线：通知 reconnecting，用同一 clientId 换凭据重连，序号继续递增', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    await ctx.page.publish('event', null, 'state', { n: 1 });
    const first = ctx.fake.last;
    first.emit('close');
    await flush();
    expect(ctx.states()).toEqual(['connecting', 'connected', 'reconnecting']);
    await expect(ctx.page.publish('event', null, 'state', {})).rejects.toMatchObject({ code: 'ROOM_NOT_CONNECTED' });
    await ctx.timers.fire(1000);
    expect(ctx.api.getMqttCredential).toHaveBeenLastCalledWith('account-token', 'r1', 'room_r1_u1');
    expect(ctx.fake.clients).toHaveLength(2);
    expect(ctx.states()).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
    await ctx.page.publish('event', null, 'state', { n: 2 });
    const events = ctx.fake.gameplay().map((p) => JSON.parse(p.payload));
    expect(events.map((e) => e.sequence)).toEqual([1, 2]);
    expect(events[0].senderConnectionEpoch).not.toBe(events[1].senderConnectionEpoch);
  });

  test('重连失败按 5 / 10 / 30 秒重试', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    ctx.api.getMqttCredential.mockRejectedValue(apiError(502));
    ctx.fake.last.emit('close');
    await flush();
    await ctx.timers.fire(1000);
    expect(ctx.timers.delays()).toContain(5000);
    await ctx.timers.fire(5000);
    expect(ctx.timers.delays()).toContain(10000);
    await ctx.timers.fire(10000);
    expect(ctx.timers.delays()).toContain(30000);
    await ctx.timers.fire(30000);
    expect(ctx.timers.delays()).toContain(30000);
    expect(ctx.page.current()).not.toBeNull();
  });

  test('重连时房间已不在（403）：结束并通知', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    ctx.api.getMqttCredential.mockRejectedValueOnce(apiError(403));
    ctx.fake.last.emit('close');
    await flush();
    await ctx.timers.fire(1000);
    expect(ctx.pushes.slice(-2)).toEqual([{ event: 'roomChange', data: null }, { event: 'connection', data: 'closed' }]);
  });

  test('凭据到期前 2 分钟换新并重连', async () => {
    const api = createApi(HOST);
    const base = api.getMqttCredential.getMockImplementation();
    api.getMqttCredential.mockImplementation(async (...args) => ({
      ...(await base(...args)), expiresAt: '2026-12-20T00:10:00.000Z',
    }));
    const ctx = setup({ self: HOST, api });
    await ctx.page.create({ capacity: 3 });
    expect(ctx.timers.delays()).toContain(8 * 60 * 1000);
    await ctx.timers.fire(8 * 60 * 1000);
    expect(api.getMqttCredential).toHaveBeenLastCalledWith('account-token', 'r1', 'room_r1_u1');
    expect(ctx.fake.clients[0].ended).toBe(true);
    expect(ctx.fake.clients[0].endForce).toBe(false);
    expect(ctx.fake.clients).toHaveLength(2);
    expect(ctx.states().slice(-1)).toEqual(['connected']);
  });

  test('远期到期时间不会让刷新定时器溢出成立即触发', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    expect(ctx.timers.delays()).toContain(2 ** 31 - 1);
  });
});

describe('生命周期挂钩', () => {
  function attachFresh() {
    let bus;
    let localSession;
    const ctx = setup({ self: HOST });
    jest.isolateModules(() => {
      bus = require('../services/playCarrierBus');
      localSession = require('../services/localSessionService');
      require('../services/roomGameService').attachLifecycle(ctx.service);
    });
    return { ctx, bus, localSession };
  }

  test('页面游戏退出（停止 / 切走 / 被顶替）时离开房间', async () => {
    const { ctx, bus } = attachFresh();
    await ctx.page.create({ capacity: 3 });
    bus.emitPlayCarrierStart({ kind: 'bridge', gameId: 'doudizhu-room' });
    await flush();
    expect(ctx.page.current()).not.toBeNull();
    bus.emitPlayCarrierExit({ kind: 'bridge', reason: 'explicit-exit' });
    await flush();
    expect(ctx.page.current()).toBeNull();
    expect(ctx.api.closeRoom).toHaveBeenCalled();
  });

  test('退出登录（本机会话清除）或换账号时离开房间', async () => {
    const { ctx, localSession } = attachFresh();
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-session-'));
    process.env.LOCAL_SESSION_PATH = path.join(dir, 'local-session.json');
    try {
      localSession.deposit('account-token', { id: 'u1' });
      await ctx.page.create({ capacity: 3 });
      localSession.deposit('account-token', { id: 'u1', nickname: 'n' });
      await flush();
      expect(ctx.page.current()).not.toBeNull();
      localSession.deposit('other-token', { id: 'u9' });
      await flush();
      expect(ctx.page.current()).toBeNull();
      await ctx.page.create({ capacity: 3 });
      localSession.clear();
      await flush();
      expect(ctx.page.current()).toBeNull();
      expect(ctx.api.closeRoom).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.LOCAL_SESSION_PATH;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('并发与顺序（审查补充）', () => {
  const event = (seq) => JSON.stringify({
    protocolVersion: 1, roomSessionId: 'r1:0', messageId: `m${seq}`, type: 's', senderConnectionEpoch: 'e',
    sequence: seq, timestamp: '2026-12-20T00:00:00.000Z', payload: null,
  });

  test('重连中收到跳号事件：连上后补发 sync.request', async () => {
    const ctx = setup({ self: PLAYER });
    await ctx.page.join('CODE123');
    ctx.fake.last.emit('message', 'rooms/r1/events', Buffer.from(event(1)));
    await flush();
    ctx.fake.last.emit('close');
    await flush();
    const originalConnect = ctx.fake.connect;
    ctx.service.mqttConnect = (url, options) => {
      const client = originalConnect(url, options);
      // 订阅后、上线确认前就收到消息
      const subscribe = client.subscribe;
      client.subscribe = (topics, opts, cb) => subscribe(topics, opts, (error) => {
        client.emit('message', 'rooms/r1/events', Buffer.from(event(3)));
        cb(error);
      });
      return client;
    };
    await ctx.timers.fire(1000);
    const syncs = ctx.fake.gameplay().map((p) => JSON.parse(p.payload)).filter((e) => e.type === 'sync.request');
    expect(syncs.map((e) => e.payload)).toEqual([{ lastEventSeq: 1 }]);
  });

  test('凭据刷新与断线重连不会同时跑', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    let release;
    ctx.api.getMqttCredential.mockImplementationOnce((...args) => new Promise((resolve) => {
      release = () => resolve(createApi(HOST).getMqttCredential(...args));
    }));
    const first = ctx.service._reconnect(ctx.page.session);
    await ctx.service._reconnect(ctx.page.session);
    expect(ctx.api.getMqttCredential).toHaveBeenCalledTimes(2); // 建房一次 + 在途一次
    release();
    await first;
    await flush();
    expect(ctx.states().slice(-1)).toEqual(['connected']);
    expect(ctx.fake.clients.filter((c) => !c.ended)).toHaveLength(1);
  });

  test('旧的轮询结果不覆盖 activate 之后的新状态', async () => {
    const ctx = setup({ self: HOST });
    await ctx.page.create({ capacity: 3 });
    let releasePoll;
    const stale = JSON.parse(JSON.stringify(ctx.api.room));
    ctx.api.getRoom.mockImplementationOnce(() => new Promise((resolve) => { releasePoll = () => resolve(stale); }));
    const polling = ctx.timers.fire(3000);
    await flush();
    const info = await ctx.page.activate();
    expect(info.status).toBe('active');
    releasePoll();
    await polling;
    expect(ctx.page.current().status).toBe('active');
  });
});
