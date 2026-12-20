// window.UnderSiliconRoom：联机游戏房间接口（docs/guides/ROOM_PROTOCOL.md 第 1 节）。
// 薄桥接：所有调用经 /bridge/room WebSocket 转给客户端后端，连接、凭据、心跳、轮询都在后端。
// 只有声明 room 权限、且是内置或来自 game.undersilicon.cn 的游戏页会拿到本脚本。
(function () {
  'use strict';
  if (window.UnderSiliconRoom) return;

  function resolveBase() {
    try {
      var src = document.currentScript && document.currentScript.src;
      if (src) {
        var u = new URL(src, location.href);
        return (u.protocol === 'https:' ? 'wss://' : 'ws://') + u.host;
      }
    } catch (_) {}
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
  }

  var WS_URL = resolveBase() + '/bridge/room';
  var ws = null;
  var ready = false;
  var forbidden = false;
  var readyWaiters = [];
  var pending = new Map();
  var idCounter = 0;
  var currentRoom = null;
  var listeners = { room: new Set(), connection: new Set(), event: new Set(), private: new Set(), command: new Set() };

  function gameToken() {
    try {
      var hash = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
      return hash.get('gameToken') || new URLSearchParams(location.search).get('gameToken') || '';
    } catch (_) { return ''; }
  }

  function roomError(code, message) {
    var error = new Error(message || code);
    error.code = code;
    return error;
  }

  function notify(set, value) {
    set.forEach(function (cb) { try { cb(value); } catch (e) { setTimeout(function () { throw e; }); } });
  }

  function setRoom(room) {
    currentRoom = room || null;
    notify(listeners.room, currentRoom);
  }

  function handlePush(msg) {
    if (msg.event === 'roomChange') return setRoom(msg.data);
    if (msg.event === 'connection') return notify(listeners.connection, msg.data);
    if (msg.event === 'message' && msg.data && listeners[msg.data.kind]) {
      notify(listeners[msg.data.kind], msg.data.message);
    }
  }

  function connect() {
    if (forbidden) return;
    ws = new WebSocket(WS_URL);
    ws.onopen = function () {
      var id = 'init_' + (++idCounter);
      pending.set(id, {
        resolve: function () {
          ready = true;
          readyWaiters.splice(0).forEach(function (w) { w.resolve(); });
        },
        reject: function (error) {
          forbidden = true;
          readyWaiters.splice(0).forEach(function (w) { w.reject(error); });
        },
      });
      ws.send(JSON.stringify({ id: id, action: 'init', gameToken: gameToken() }));
    };
    ws.onmessage = function (evt) {
      var msg;
      try { msg = JSON.parse(evt.data); } catch (_) { return; }
      if (msg && msg.id && pending.has(msg.id)) {
        var p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(roomError(msg.error.code || 'ROOM_UNAVAILABLE', msg.error.message));
        else p.resolve(msg.result);
        return;
      }
      if (msg && msg.event) handlePush(msg);
    };
    ws.onclose = function () {
      var wasReady = ready;
      ready = false;
      pending.forEach(function (p) { p.reject(roomError('ROOM_UNAVAILABLE', '客户端房间通道已断开')); });
      pending.clear();
      // 通道断了后端会离开房间：页面这边同步结束
      if (currentRoom) { setRoom(null); notify(listeners.connection, 'closed'); }
      if (forbidden) return;
      if (!wasReady) readyWaiters.splice(0).forEach(function (w) { w.reject(roomError('ROOM_UNAVAILABLE', '无法连接客户端房间通道')); });
      setTimeout(connect, 2000);
    };
  }

  function whenReady() {
    if (ready) return Promise.resolve();
    if (forbidden) return Promise.reject(roomError('ROOM_FORBIDDEN', '当前游戏不能使用联机房间'));
    return new Promise(function (resolve, reject) { readyWaiters.push({ resolve: resolve, reject: reject }); });
  }

  function call(method, args) {
    return whenReady().then(function () {
      return new Promise(function (resolve, reject) {
        if (!ws || ws.readyState !== 1) return reject(roomError('ROOM_UNAVAILABLE', '客户端房间通道未连接'));
        var id = 'req_' + (++idCounter);
        pending.set(id, { resolve: resolve, reject: reject });
        ws.send(JSON.stringify({ id: id, action: 'call', method: method, args: args }));
      });
    });
  }

  function trackRoom(result) {
    if (result && typeof result === 'object' && result.id) currentRoom = result;
    return result;
  }

  var MAX_PAYLOAD_BYTES = 64 * 1024;

  function message(method, head, payload) {
    var value = payload === undefined ? null : payload;
    var text;
    try {
      text = JSON.stringify(value);
      if (typeof text !== 'string') throw new Error('not json');
    } catch (_) {
      return Promise.reject(roomError('ROOM_INVALID_ARGUMENT', 'payload 必须能序列化为 JSON'));
    }
    // 光 payload 就超限时就地报错，不把大消息塞进通道（整条信封的精确检查在客户端后端）
    if (new TextEncoder().encode(text).length > MAX_PAYLOAD_BYTES) {
      return Promise.reject(roomError('ROOM_PAYLOAD_TOO_LARGE', '消息超过 64 KiB'));
    }
    return call(method, head.concat([value]));
  }

  function listen(set, cb) {
    if (typeof cb !== 'function') return function () {};
    set.add(cb);
    return function () { set.delete(cb); };
  }

  window.UnderSiliconRoom = Object.freeze({
    create: function (options) { return call('create', [options || {}]).then(trackRoom); },
    join: function (joinCode) { return call('join', [joinCode]).then(trackRoom); },
    current: function () { return call('current', []).then(function (room) { currentRoom = room || null; return currentRoom; }); },
    refresh: function () { return call('refresh', []).then(trackRoom); },
    activate: function () { return call('activate', []).then(trackRoom); },
    kick: function (userId) { return call('kick', [userId]).then(trackRoom); },
    leave: function () { return call('leave', []).then(function () { currentRoom = null; }); },
    onRoomChange: function (cb) { return listen(listeners.room, cb); },
    onConnectionChange: function (cb) { return listen(listeners.connection, cb); },
    publishEvent: function (type, payload) { return message('publishEvent', [type], payload); },
    publishPrivate: function (userId, type, payload) { return message('publishPrivate', [userId, type], payload); },
    publishCommand: function (type, payload) { return message('publishCommand', [type], payload); },
    requestSync: function (lastEventSeq) { return call('requestSync', [lastEventSeq]); },
    onEvent: function (cb) { return listen(listeners.event, cb); },
    onPrivate: function (cb) { return listen(listeners.private, cb); },
    onCommand: function (cb) { return listen(listeners.command, cb); },
  });

  connect();
})();
