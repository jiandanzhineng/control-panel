// 游戏页联机房间会话（ROOM_PROTOCOL.md 第 1–3 节）。
// 网页 ⇄ /bridge/room WebSocket ⇄ 本服务 ⇄ 服务端 /rooms（roomApiService）+ 房间 MQTT。
// MQTT 凭据只在本进程内使用，任何时候都不发给网页。与远程会话（remoteGameService）互不影响。
const mqtt = require('mqtt');
const { randomUUID } = require('crypto');
const { RoomMessenger, roomError, isTopicSegment } = require('../game-runtime/roomProtocol');

const HEARTBEAT_MS = 10000;
const POLL_MS = 3000;
const CONNECT_TIMEOUT_MS = 12000;
const PUBLISH_TIMEOUT_MS = 8000;
const END_TIMEOUT_MS = 3000;
const CREDENTIAL_REFRESH_EARLY_MS = 2 * 60 * 1000;
const RETRY_DELAYS_MS = [5000, 10000, 30000];
const FIRST_RECONNECT_MS = 1000;
const JOIN_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ROOM_ENDED_STATUSES = new Set([403, 404, 409]);
const MAX_TIMER_MS = 2 ** 31 - 1;
const OFFLINE_TIMEOUT_MS = 1500;

/** 服务端 / 网络错误 → 第 3 节错误码。 */
function mapApiError(error) {
  if (typeof error?.code === 'string' && error.roomCode) return error;
  const status = Number(error?.status) || 0;
  const message = error?.message || '房间服务不可用';
  let code = 'ROOM_UNAVAILABLE';
  if (status === 401) code = 'ROOM_NOT_LOGGED_IN';
  else if (status === 403) code = 'ROOM_FORBIDDEN';
  else if (status === 404) code = 'ROOM_NOT_FOUND';
  else if (status === 409) code = 'ROOM_CONFLICT';
  else if (status === 400 || status === 422) code = 'ROOM_INVALID_ARGUMENT';
  return tagged(roomError(code, message));
}

function tagged(error) {
  error.roomCode = true;
  return error;
}

function fail(code, message) {
  return tagged(roomError(code, message));
}

function isWss(url) {
  try { return new URL(String(url)).protocol === 'wss:'; } catch (_) { return false; }
}

/** 服务端 RoomDto + self + roomSessionId，只拷贝约定字段。 */
function toRoomInfo(room, self) {
  if (!room) return null;
  const members = Array.isArray(room.members) ? room.members : [];
  return {
    id: String(room.id),
    joinCode: String(room.joinCode ?? ''),
    gameId: String(room.gameId ?? ''),
    gameVersion: String(room.gameVersion ?? ''),
    capacity: Number(room.capacity) || 0,
    status: room.status,
    hostUserId: String(room.hostUserId ?? ''),
    hostEpoch: Number(room.hostEpoch) || 0,
    expiresAt: String(room.expiresAt ?? ''),
    members: members.map((member) => ({
      userId: String(member.userId),
      role: member.role,
      status: member.status,
      joinedAt: String(member.joinedAt ?? ''),
    })),
    self: { userId: self.userId, role: self.role },
    roomSessionId: `${room.id}:${Number(room.hostEpoch) || 0}`,
  };
}

/**
 * 一个游戏页（一条 /bridge/room 连接）的房间状态。同一时间只能在一个房间里。
 * emit(event, data)：推给网页，event 为 roomChange / connection / message。
 */
class RoomPage {
  constructor(service, { gameId, gameVersion, emit }) {
    this.service = service;
    this.gameId = gameId;
    this.gameVersion = gameVersion;
    this.emit = typeof emit === 'function' ? emit : () => {};
    this.session = null;
    this.pending = null; // 正在 create / join
    this.closed = false;
  }

  _push(event, data) {
    try { this.emit(event, data); } catch (_) { /* 网页已断开 */ }
  }

  _requireSession() {
    if (!this.session) throw fail('ROOM_NOT_IN_ROOM', '当前不在房间里');
    return this.session;
  }

  _requireHost() {
    const session = this._requireSession();
    if (session.role !== 'host') throw fail('ROOM_NOT_HOST', '只有房主能这样做');
    return session;
  }

  _assertIdle() {
    if (this.closed || this.service.shuttingDown) throw fail('ROOM_UNAVAILABLE', '游戏页已关闭');
    if (this.session || this.pending) throw fail('ROOM_BUSY', '已经在房间里');
  }

  _token() {
    const token = this.service.getToken();
    if (!token) throw fail('ROOM_NOT_LOGGED_IN', '请先在客户端登录账号');
    return token;
  }

  async _api(call) {
    try { return await call(); } catch (error) { throw mapApiError(error); }
  }

  async create(options = {}) {
    const capacity = options && typeof options === 'object' ? options.capacity : undefined;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8) {
      throw fail('ROOM_INVALID_ARGUMENT', 'capacity 须为 1–8 的整数');
    }
    this._assertIdle();
    const token = this._token();
    return this._enter(token, () => this.service.api.createRoom(token, capacity, {
      gameId: this.gameId,
      gameVersion: this.gameVersion,
    }), { isCreate: true });
  }

  async join(joinCode) {
    const code = typeof joinCode === 'string' ? joinCode.trim() : '';
    if (!JOIN_CODE_RE.test(code)) throw fail('ROOM_INVALID_ARGUMENT', '房间码格式不对');
    this._assertIdle();
    const token = this._token();
    return this._enter(token, () => this.service.api.joinRoom(token, code));
  }

  _enter(token, request, { isCreate = false } = {}) {
    const marker = { aborted: false, promise: null };
    this.pending = marker;
    marker.promise = this._enterOnce(token, request, marker, isCreate);
    return marker.promise;
  }

  async _enterOnce(token, request, marker, isCreate) {
    await null; // 让 _enter 先登记 promise，leave() 才能等到回滚结束
    let room = null;
    let credential = null;
    let session = null;
    try {
      room = await this._api(request);
      if (room?.gameId !== this.gameId) {
        // 不回滚：服务端对已是成员（甚至房主）的加入直接返回原房间，离开可能把别的玩法的房间关掉
        room = null;
        throw fail('ROOM_CONFLICT', '这个房间不是当前游戏的房间');
      }
      credential = await this._api(() => this.service.api.getMqttCredential(token, room.id));
      if (!isWss(credential?.brokerUrl)) throw fail('ROOM_UNAVAILABLE', '房间消息服务地址不安全，已拒绝连接');
      if (this.closed || marker.aborted) throw fail('ROOM_UNAVAILABLE', '游戏页已关闭');
      session = this.service._newSession(this, { token, room, credential });
      this.session = session;
      await this.service._connect(session);
      if (this.closed || marker.aborted || this.session !== session) throw fail('ROOM_UNAVAILABLE', '游戏页已关闭');
      this.service._startPolling(session);
      if (session.role === 'host' && session.info?.status === 'active') {
        this.service._startHeartbeat(session, { immediate: true });
      }
      return session.info;
    } catch (error) {
      if (session && this.session === session) this.session = null;
      if (session) await this.service._teardown(session, { api: true, notify: false });
      else if (room?.id) {
        const rollbackUserId = credential?.userId || (isCreate ? room.hostUserId : null);
        await this.service._leaveApi(token, room, rollbackUserId);
      }
      throw error?.roomCode ? error : fail('ROOM_UNAVAILABLE', error?.message || '房间连接失败');
    } finally {
      if (this.pending === marker) this.pending = null;
    }
  }

  current() {
    return this.session ? this.session.info : null;
  }

  async refresh() {
    const session = this._requireSession();
    return this._api(() => this.service._fetchRoom(session));
  }

  async activate() {
    const session = this._requireHost();
    await this._api(() => this.service.api.activateRoom(session.token, session.roomId));
    if (this.session === session) this.service._startHeartbeat(session);
    return this.refresh();
  }

  async kick(userId) {
    if (!isTopicSegment(userId)) throw fail('ROOM_INVALID_ARGUMENT', 'userId 格式不对');
    const session = this._requireHost();
    await this._api(() => this.service.api.kickMember(session.token, session.roomId, userId));
    return this.refresh();
  }

  async leave() {
    const session = this.session;
    const pending = this.pending;
    if (pending) pending.aborted = true;
    this.session = null;
    if (session) await this.service._teardown(session, { api: true, notify: true });
    // 建房 / 加入还在途中：等它自己回滚（关房 / 离开）结束，避免回滚打到之后的新会话
    if (pending) await pending.promise.catch(() => {});
  }

  /** kind: event | private | command。返回 messageId。 */
  async publish(kind, to, type, payload) {
    const session = this._requireSession();
    const prepared = session.messenger.prepare({ kind, to, type, payload }, () => {
      if (!session.connected || !session.client) throw fail('ROOM_NOT_CONNECTED', '房间消息未连接');
    });
    await this.service._publish(session, prepared.topic, prepared.payload, prepared.options);
    return prepared.messageId;
  }

  /** 游戏页关闭（桥接断开）：自动离开，房主即关房。 */
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.service.pages.delete(this);
    await this.leave();
  }
}

class RoomGameService {
  constructor({
    api = null,
    mqttConnect = mqtt.connect,
    getToken = null,
    now = () => Date.now(),
    randomId = randomUUID,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    log = null,
    heartbeatMs = HEARTBEAT_MS,
    pollMs = POLL_MS,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    publishTimeoutMs = PUBLISH_TIMEOUT_MS,
    endTimeoutMs = END_TIMEOUT_MS,
    retryDelaysMs = RETRY_DELAYS_MS,
    firstReconnectMs = FIRST_RECONNECT_MS,
  } = {}) {
    this.api = api || require('./roomApiService');
    this.mqttConnect = mqttConnect;
    this.getToken = getToken || (() => require('./localSessionService').get()?.token || null);
    this.now = now;
    this.randomId = randomId;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.log = log || ((message) => { try { require('../utils/logger').info('RoomGame', message); } catch (_) {} });
    Object.assign(this, {
      heartbeatMs, pollMs, connectTimeoutMs, publishTimeoutMs, endTimeoutMs, retryDelaysMs, firstReconnectMs,
    });
    this.pages = new Set();
  }

  /** 新游戏页接入（已通过信任检查）。gameId / gameVersion 来自启动令牌。 */
  openPage({ gameId, gameVersion, emit }) {
    const page = new RoomPage(this, { gameId, gameVersion, emit });
    this.pages.add(page);
    return page;
  }

  /** 游戏停止 / 切走、退出登录、客户端退出：所有游戏页离开房间。 */
  /** 只离开属于某个游戏的房间（游戏退出事件带 gameId 时用，避免误关后启动的联机游戏）。 */
  async leaveGame(gameId, reason = 'lifecycle') {
    const pages = Array.from(this.pages).filter((page) => page.gameId === gameId);
    if (pages.some((page) => page.session || page.pending)) this.log(`leave ${gameId} rooms (${reason})`);
    await Promise.all(pages.map((page) => page.leave().catch(() => {})));
  }

  async leaveAll(reason = 'lifecycle') {
    const pages = Array.from(this.pages);
    if (pages.some((page) => page.session || page.pending)) this.log(`leave all rooms (${reason})`);
    await Promise.all(pages.map((page) => page.leave().catch(() => {})));
  }

  /** 客户端退出：离开所有房间并关闭游戏页，之后不再接受建房 / 加入。 */
  async shutdown() {
    this.shuttingDown = true;
    const pages = Array.from(this.pages);
    if (pages.some((page) => page.session || page.pending)) this.log('leave all rooms (shutdown)');
    await Promise.all(pages.map((page) => page.close().catch(() => {})));
  }

  hasRooms() {
    return Array.from(this.pages).some((page) => page.session);
  }

  _newSession(page, { token, room, credential }) {
    const userId = String(credential.userId);
    const role = credential.role === 'host' || room.hostUserId === userId ? 'host' : 'player';
    const session = {
      page,
      token,
      roomId: String(room.id),
      userId,
      role,
      credential,
      info: null,
      infoKey: '',
      client: null,
      connected: false,
      state: 'closed',
      ended: false,
      retryAttempt: 0,
      timers: { heartbeat: null, poll: null, credential: null, reconnect: null },
      messenger: new RoomMessenger(
        { roomId: room.id, hostEpoch: room.hostEpoch, userId, role },
        { randomId: this.randomId, now: this.now },
      ),
    };
    this._applyRoom(session, room, { silent: true });
    return session;
  }

  /** 更新房间信息；内容变化时推 onRoomChange。房间结束时转为结束流程。 */
  _applyRoom(session, room, { silent = false } = {}) {
    const info = toRoomInfo(room, session);
    const key = JSON.stringify(info);
    const changed = key !== session.infoKey;
    session.info = info;
    session.infoKey = key;
    const self = info.members.find((member) => member.userId === session.userId);
    if (info.status === 'closed' || !self || self.status !== 'joined') {
      void this._end(session, 'room-ended');
      return info;
    }
    if (!silent && session.role === 'host' && info.status === 'active' && session.page.session === session) {
      this._startHeartbeat(session, { immediate: true });
    }
    if (changed && !silent && session.page.session === session) session.page._push('roomChange', info);
    return info;
  }

  _setState(session, state) {
    if (session.state === state) return;
    session.state = state;
    if (session.page.session === session || state === 'closed') session.page._push('connection', state);
  }

  /** 建立一次 MQTT 连接：遗嘱 → 连上 → 订阅 → presence online。失败时关掉这次的客户端并抛错。 */
  _connect(session) {
    if (session.ended) return Promise.reject(fail('ROOM_UNAVAILABLE', '房间已结束'));
    if (!isWss(session.credential?.brokerUrl)) {
      return Promise.reject(fail('ROOM_UNAVAILABLE', '房间消息服务地址不安全，已拒绝连接'));
    }
    this._setState(session, session.connectedOnce ? 'reconnecting' : 'connecting');
    session.messenger.newConnectionEpoch();
    const { credential, messenger } = session;
    const client = this.mqttConnect(credential.brokerUrl, {
      protocolVersion: 5,
      clean: true,
      clientId: credential.clientId,
      username: credential.username,
      password: credential.password,
      reconnectPeriod: 0,
      connectTimeout: this.connectTimeoutMs,
      will: { topic: messenger.presenceTopic(), payload: JSON.stringify({ status: 'offline' }), qos: 1, retain: true },
    });
    session.client = client;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        if (!error) return resolve();
        if (session.client === client) session.client = null;
        session.connected = false;
        void this._endClient(client, true);
        reject(error);
      };
      const timer = this.setTimer(() => settle(fail('ROOM_UNAVAILABLE', '房间消息连接超时')), this.connectTimeoutMs);
      client.on('message', (topic, payload) => {
        if (session.client === client) this._onMessage(session, topic, payload);
      });
      client.on('error', (error) => settle(fail('ROOM_UNAVAILABLE', error?.message || '房间消息连接失败')));
      client.on('close', () => {
        settle(fail('ROOM_UNAVAILABLE', '房间消息连接已断开'));
        if (session.client !== client) return;
        session.client = null;
        session.connected = false;
        this._onUnexpectedClose(session);
      });
      client.on('connect', () => {
        this._afterConnect(session, client).then(() => settle(), (error) => settle(error));
      });
    });
  }

  /** 跳号自动补发；还没连上（重连中刚订阅）就记下，连上后补发最早的缺口。 */
  _requestSync(session, lastEventSeq) {
    const send = () => session.page.publish('command', null, 'sync.request', { lastEventSeq });
    if (session.connected) {
      void send().catch(() => { this._deferSync(session, lastEventSeq); });
      return;
    }
    this._deferSync(session, lastEventSeq);
  }

  _deferSync(session, lastEventSeq) {
    if (session.ended) return;
    session.pendingSync = session.pendingSync === undefined ? lastEventSeq : Math.min(session.pendingSync, lastEventSeq);
  }

  _flushSync(session) {
    if (session.pendingSync === undefined) return;
    const lastEventSeq = session.pendingSync;
    session.pendingSync = undefined;
    this._requestSync(session, lastEventSeq);
  }

  async _afterConnect(session, client) {
    try {
      await this._call(client, 'subscribe', [session.messenger.subscriptions(), { qos: 1 }]);
    } catch (error) {
      throw fail('ROOM_UNAVAILABLE', error?.message || '房间消息订阅失败');
    }
    await this._call(client, 'publish', [
      session.messenger.presenceTopic(), JSON.stringify({ status: 'online' }), { qos: 1, retain: true },
    ]);
    if (session.client !== client || session.ended) throw fail('ROOM_UNAVAILABLE', '房间已结束');
    session.connected = true;
    session.connectedOnce = true;
    session.retryAttempt = 0;
    this._clear(session, 'reconnect');
    this._setState(session, 'connected');
    this._scheduleCredentialRefresh(session);
    this._flushSync(session);
  }

  /** 调 mqtt.js 回调式方法，带超时；连接关闭也要结算。 */
  _call(client, method, args, timeoutMs = this.publishTimeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        try { client.removeListener?.('close', onClose); } catch (_) {}
        if (error) reject(fail('ROOM_NOT_CONNECTED', error?.message || '房间消息未连接'));
        else resolve();
      };
      const onClose = () => finish(new Error('房间消息连接已断开'));
      const timer = this.setTimer(() => finish(new Error('房间消息发送超时')), timeoutMs);
      client.once?.('close', onClose);
      try {
        client[method](...args, (error, granted) => {
          // SUBACK 原因码 >= 0x80 表示被 broker（ACL）拒绝，不能当作已订阅
          const refused = method === 'subscribe' && Array.isArray(granted)
            && granted.some((item) => Number(item?.qos ?? item) >= 0x80);
          finish(error || (refused ? new Error('房间消息订阅被拒绝') : null));
        });
      } catch (error) {
        finish(error);
      }
    });
  }

  async _publish(session, topic, payload, options) {
    const client = session.client;
    if (!client || !session.connected) throw fail('ROOM_NOT_CONNECTED', '房间消息未连接');
    await this._call(client, 'publish', [topic, payload, options]);
  }

  _onMessage(session, topic, raw) {
    if (session.ended || session.page.session !== session) return;
    const result = session.messenger.receive(String(topic), raw);
    if (result.syncRequest !== undefined) this._requestSync(session, result.syncRequest);
    if (result.deliver) session.page._push('message', { kind: result.deliver, message: result.received });
  }

  _retryDelay(session) {
    const delays = this.retryDelaysMs;
    const delay = delays[Math.min(session.retryAttempt, delays.length - 1)];
    session.retryAttempt += 1;
    return delay;
  }

  /** 异常断线：先尽快重连一次，之后按 5 / 10 / 30 秒重试。 */
  _onUnexpectedClose(session) {
    if (session.ended || session.page.session !== session) return;
    this._setState(session, 'reconnecting');
    if (session.timers.reconnect) return;
    const delay = session.retryAttempt === 0 ? this.firstReconnectMs : this._retryDelay(session);
    session.timers.reconnect = this.setTimer(() => {
      session.timers.reconnect = null;
      void this._reconnect(session);
    }, delay);
  }

  /** 用同一 clientId 换新凭据后重连。房间已不在（403/404/409）即结束。 */
  async _reconnect(session) {
    if (session.ended || session.page.session !== session) return;
    // 刷新凭据与断线重连共用这一条路径：同一时间只跑一个
    if (session.reconnectInFlight) return;
    session.reconnectInFlight = true;
    try {
      const credential = await this.api.getMqttCredential(session.token, session.roomId, session.credential.clientId);
      if (session.ended) return;
      session.credential = credential;
      if (session.client) {
        const old = session.client;
        session.client = null;
        session.connected = false;
        // 先告诉网页不在连接状态（游戏据此停输出），再优雅断开旧连接（broker 丢弃遗嘱，不闪 offline）
        this._setState(session, 'reconnecting');
        await this._endClient(old, false);
      }
      await this._connect(session);
    } catch (error) {
      if (session.ended) return;
      if (ROOM_ENDED_STATUSES.has(Number(error?.status))) {
        void this._end(session, 'room-ended');
        return;
      }
      this.log(`reconnect failed: ${error?.message || error}`);
      // 换凭据失败但旧连接还在：保持 connected，只排下一次重试
      if (!session.client) this._setState(session, 'reconnecting');
      if (!session.timers.reconnect) {
        session.timers.reconnect = this.setTimer(() => {
          session.timers.reconnect = null;
          void this._reconnect(session);
        }, this._retryDelay(session));
      }
    } finally {
      session.reconnectInFlight = false;
    }
  }

  /** 凭据到期前 2 分钟主动换新并重连。 */
  _scheduleCredentialRefresh(session) {
    this._clear(session, 'credential');
    const expiresAt = Date.parse(session.credential?.expiresAt);
    if (!Number.isFinite(expiresAt)) return;
    // setTimeout 超过 2^31-1 毫秒会立即触发：远期到期时间要截断，否则会反复重连
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - this.now() - CREDENTIAL_REFRESH_EARLY_MS));
    session.timers.credential = this.setTimer(() => {
      session.timers.credential = null;
      void this._reconnect(session);
    }, delay);
  }

  /** 查一次房间并应用；响应按请求先后排序，旧响应不覆盖新状态。 */
  async _fetchRoom(session) {
    const ticket = (session.roomTicket = (session.roomTicket || 0) + 1);
    const room = await this.api.getRoom(session.token, session.roomId);
    if (session.ended || ticket < (session.appliedTicket || 0)) return session.info;
    session.appliedTicket = ticket;
    return this._applyRoom(session, room);
  }

  _startPolling(session) {
    this._clear(session, 'poll');
    const tick = () => {
      session.timers.poll = this.setTimer(async () => {
        session.timers.poll = null;
        if (session.ended) return;
        try {
          await this._fetchRoom(session);
        } catch (error) {
          if (ROOM_ENDED_STATUSES.has(Number(error?.status))) {
            void this._end(session, 'room-ended');
            return;
          }
        }
        if (!session.ended) tick();
      }, this.pollMs);
    };
    tick();
  }

  _startHeartbeat(session, { immediate = false } = {}) {
    if (session.timers.heartbeat || session.ended) return;
    const sendBeat = () => {
      if (session.ended) return;
      void Promise.resolve()
        .then(() => this.api.heartbeat(session.token, session.roomId))
        .catch(() => { /* 房间结束由轮询发现 */ });
    };
    const beat = () => {
      session.timers.heartbeat = this.setTimer(() => {
        session.timers.heartbeat = null;
        if (session.ended) return;
        sendBeat();
        beat();
      }, this.heartbeatMs);
    };
    if (immediate) sendBeat();
    beat();
  }

  _clear(session, name) {
    if (session.timers[name]) this.clearTimer(session.timers[name]);
    session.timers[name] = null;
  }

  /** 被踢 / 房间关闭 / 过期：不再请求服务端，通知网页。 */
  async _end(session, reason) {
    if (session.ended) return;
    this.log(`room ended (${reason})`);
    if (session.page.session === session) session.page.session = null;
    await this._teardown(session, { api: false, notify: true });
  }

  /** 停心跳与轮询、发 offline、断 MQTT；api 为 true 时离开（房主即关房）。并发调用复用同一 Promise。 */
  _teardown(session, { api, notify }) {
    if (session.teardownPromise) return session.teardownPromise;
    if (session.ended) return Promise.resolve();
    session.ended = true;
    session.teardownPromise = this._teardownOnce(session, { api, notify });
    return session.teardownPromise;
  }

  async _teardownOnce(session, { api, notify }) {
    for (const name of Object.keys(session.timers)) this._clear(session, name);
    const client = session.client;
    session.client = null;
    const wasConnected = session.connected;
    session.connected = false;
    if (notify) {
      session.page._push('roomChange', null);
    }
    // 只要连接曾离开过 closed（例如 create/join 已推过 connecting），回滚时也要推 closed，避免页面卡在 connecting
    this._setState(session, 'closed');
    const closeMqtt = async () => {
      if (!client) return;
      if (wasConnected) {
        await this._call(client, 'publish', [
          session.messenger.presenceTopic(), JSON.stringify({ status: 'offline' }), { qos: 1, retain: true },
        ], OFFLINE_TIMEOUT_MS).catch(() => {});
      }
      await this._endClient(client, false);
    };
    // 离开接口与断开 MQTT 并行：退出登录 / 客户端退出只等几秒，不能让 MQTT 卡住挡掉关房请求
    await Promise.all([
      closeMqtt(),
      api ? this._leaveApi(session.token, session.info, session.userId) : null,
    ]);
  }

  async _leaveApi(token, room, userId) {
    if (!room?.id) return;
    const isHost = !!userId && room.hostUserId === userId;
    const call = isHost ? this.api.closeRoom : this.api.leaveRoom;
    await Promise.resolve()
      .then(() => call.call(this.api, token, room.id))
      .catch((error) => this.log(`${isHost ? 'close' : 'leave'} room failed: ${error?.message || error}`));
  }

  _endClient(client, force) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; this.clearTimer(timer); resolve(); } };
      // 优雅断开等不到（有未确认消息时 mqtt.js 会一直等）就强制断开
      const timer = this.setTimer(() => {
        try { client.end(true); } catch (_) { /* 已断开 */ }
        finish();
      }, this.endTimeoutMs);
      try { client.end(force, {}, finish); } catch (_) { finish(); }
    });
  }
}

const instance = new RoomGameService();

/** 生命周期挂钩：游戏退出 / 被顶替、退出登录或换账号时离开房间。只挂一次。 */
let lifecycleAttached = false;
function attachLifecycle(service = instance) {
  if (lifecycleAttached) return;
  lifecycleAttached = true;
  require('./playCarrierBus').onPlayCarrierChange((event) => {
    if (event?.action === 'exit' && event.kind === 'bridge') {
      const reason = `game-exit:${event.reason || ''}`;
      void (event.gameId ? service.leaveGame(event.gameId, reason) : service.leaveAll(reason));
    }
    if (event?.action === 'start' && event.kind === 'host') void service.leaveAll('host-game-start');
  });
  require('./localSessionService').onChange(({ previous, next }) => {
    if (!next?.token || (previous?.token && previous.token !== next.token)) void service.leaveAll('account-changed');
  });
}

module.exports = instance;
module.exports.RoomGameService = RoomGameService;
module.exports.RoomPage = RoomPage;
module.exports.mapApiError = mapApiError;
module.exports.toRoomInfo = toRoomInfo;
module.exports.attachLifecycle = attachLifecycle;
