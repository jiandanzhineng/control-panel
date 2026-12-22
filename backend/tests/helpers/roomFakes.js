// 联机房间测试共用的假 MQTT、假房间服务与手动定时器。
const { EventEmitter } = require('events');
const { RoomGameService } = require('../../services/roomGameService');

class FakeMqtt {
  constructor() {
    this.clients = [];
    this.publishes = [];
    this.failConnect = false;
  }

  connect = (url, options) => {
    const client = new EventEmitter();
    client.url = url;
    client.options = { ...options };
    client.subscriptions = [];
    client.ended = false;
    client.subscribe = (topics, opts, callback) => {
      client.subscriptions.push(...topics);
      client.subscribeOptions = opts;
      callback(null, topics.map((topic) => ({ topic, qos: this.refuseSubscribe ? 0x87 : 1 })));
    };
    client.publish = (topic, payload, options, callback) => {
      this.publishes.push({ client, topic, payload: String(payload), options: { ...options } });
      callback(null);
    };
    client.end = (force, _opts, callback) => {
      client.ended = true;
      client.endForce = force;
      queueMicrotask(() => { client.emit('close'); callback?.(); });
    };
    this.clients.push(client);
    queueMicrotask(() => {
      if (this.failConnect) client.emit('error', new Error('connect refused'));
      else client.emit('connect');
    });
    return client;
  };

  get last() { return this.clients[this.clients.length - 1]; }

  /** 只看游戏消息（去掉 presence）。 */
  gameplay() { return this.publishes.filter((item) => !item.topic.includes('/presence/')); }
}

class ManualTimers {
  constructor() { this.items = new Map(); this.nextId = 1; }
  set = (fn, delay) => { const id = this.nextId++; this.items.set(id, { fn, delay }); return id; };
  clear = (id) => { this.items.delete(id); };
  delays() { return Array.from(this.items.values(), (item) => item.delay); }
  /** 触发所有指定延时的定时器（触发期间新排的不算）。 */
  async fire(delay) {
    const due = Array.from(this.items.entries()).filter(([, item]) => item.delay === delay);
    for (const [id, item] of due) { this.items.delete(id); await item.fn(); }
    await flush();
  }
}

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function apiError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status, code: 'X' });
}

/** self: { roomId, hostEpoch, userId, role }。房主 create，玩家 join。 */
function createApi(self = { roomId: 'r1', hostEpoch: 0, userId: 'u1', role: 'host' }, gameId = 'doudizhu-room') {
  const hostUserId = self.role === 'host' ? self.userId : (self.userId === 'h0' ? 'h1' : 'h0');
  const room = {
    id: self.roomId, joinCode: 'CODE123', gameId, gameVersion: '1.1.0', capacity: 3, status: 'waiting',
    hostUserId, hostEpoch: self.hostEpoch, expiresAt: '2099-01-01T00:00:00.000Z',
    members: [{ userId: hostUserId, role: 'host', status: 'joined', joinedAt: '2026-12-20T00:00:00.000Z' }],
  };
  if (self.role !== 'host') {
    room.members.push({ userId: self.userId, role: 'player', status: 'joined', joinedAt: '2026-12-20T00:00:01.000Z' });
  }
  const credential = (clientId) => ({
    brokerUrl: 'wss://broker.test:8084/mqtt', roomId: self.roomId, userId: self.userId, role: self.role,
    clientId: clientId || `room_${self.roomId}_${self.userId}`, username: self.userId, password: 'jwt-secret',
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const clone = () => JSON.parse(JSON.stringify(room));
  return {
    room,
    createRoom: jest.fn(async (_token, capacity, options) => ({ ...clone(), capacity, ...options })),
    joinRoom: jest.fn(async () => clone()),
    getRoom: jest.fn(async () => clone()),
    getMqttCredential: jest.fn(async (_token, _roomId, clientId) => credential(clientId)),
    activateRoom: jest.fn(async () => { room.status = 'active'; return null; }),
    heartbeat: jest.fn(async () => null),
    kickMember: jest.fn(async () => null),
    leaveRoom: jest.fn(async () => null),
    closeRoom: jest.fn(async () => null),
  };
}

/** 建服务和一个游戏页；pushes 记下推给网页的所有事件。 */
function setup({ self, api, token = 'account-token', gameId = 'doudizhu-room', options = {} } = {}) {
  const fake = new FakeMqtt();
  const timers = new ManualTimers();
  const roomApi = api || createApi(self, gameId);
  let currentToken = token;
  let ids = 0;
  const service = new RoomGameService({
    api: roomApi,
    mqttConnect: fake.connect,
    getToken: () => currentToken,
    setTimer: timers.set,
    clearTimer: timers.clear,
    randomId: () => `id-${++ids}`,
    now: () => Date.parse('2026-12-20T00:00:00.000Z'),
    log: () => {},
    ...options,
  });
  const pushes = [];
  const page = service.openPage({ gameId, gameVersion: '1.1.0', emit: (event, data) => pushes.push({ event, data }) });
  return {
    fake, timers, api: roomApi, service, page, pushes,
    setToken: (value) => { currentToken = value; },
    messages: () => pushes.filter((item) => item.event === 'message').map((item) => item.data),
    states: () => pushes.filter((item) => item.event === 'connection').map((item) => item.data),
    roomChanges: () => pushes.filter((item) => item.event === 'roomChange').map((item) => item.data),
  };
}

/** 以 self 的身份进房（房主建房、玩家加入）。 */
async function enter(ctx, self) {
  if (self.role === 'host') return ctx.page.create({ capacity: 3 });
  return ctx.page.join('CODE123');
}

module.exports = { FakeMqtt, ManualTimers, flush, apiError, createApi, setup, enter };
