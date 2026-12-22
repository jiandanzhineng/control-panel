// room-sdk.js 是纯浏览器 IIFE（挂 window.UnderSiliconRoom）：注入假 WebSocket 验证薄桥接行为。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'room-sdk.js'), 'utf8');

function load() {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(text) { this.sent.push(JSON.parse(text)); }
    open() { this.readyState = 1; this.onopen(); }
    reply(data) { this.onmessage({ data: JSON.stringify(data) }); }
    drop() { this.readyState = 3; this.onclose({ code: 1006 }); }
  }
  const timers = [];
  const window = {};
  const context = {
    window, WebSocket: FakeWebSocket, URL, URLSearchParams, Map, Set, Promise, JSON, Error, Object, TextEncoder,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    location: { href: 'http://127.0.0.1:5277/games/doudizhu-room/index.html?x=1#gameToken=tok%2B1',
      protocol: 'http:', host: '127.0.0.1:5277', hash: '#gameToken=tok%2B1', search: '?x=1' },
    document: { currentScript: { src: 'http://127.0.0.1:5277/bridge-api/room-sdk.js' } },
  };
  vm.runInNewContext(code, context);
  return { room: window.UnderSiliconRoom, sockets, timers };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('连 /bridge/room 并带上启动令牌；调用排队到 init 完成', async () => {
  const { room, sockets } = load();
  expect(Object.isFrozen(room)).toBe(true);
  expect(sockets[0].url).toBe('ws://127.0.0.1:5277/bridge/room');
  const created = room.create({ capacity: 3 });
  sockets[0].open();
  expect(sockets[0].sent[0]).toMatchObject({ action: 'init', gameToken: 'tok+1' });
  sockets[0].reply({ id: sockets[0].sent[0].id, result: { ready: true } });
  await tick();
  const call = sockets[0].sent[1];
  expect(call).toMatchObject({ action: 'call', method: 'create', args: [{ capacity: 3 }] });
  sockets[0].reply({ id: call.id, result: { id: 'r1' } });
  await expect(created).resolves.toEqual({ id: 'r1' });
});

test('错误带 code；推送分发到各回调；取消订阅生效', async () => {
  const { room, sockets } = load();
  sockets[0].open();
  sockets[0].reply({ id: sockets[0].sent[0].id, result: { ready: true } });
  await tick();
  const pending = room.publishEvent('state', { n: 1 });
  await tick();
  const call = sockets[0].sent[1];
  expect(call).toMatchObject({ method: 'publishEvent', args: ['state', { n: 1 }] });
  sockets[0].reply({ id: call.id, error: { code: 'ROOM_NOT_HOST', message: 'x' } });
  await expect(pending).rejects.toMatchObject({ code: 'ROOM_NOT_HOST' });
  const events = [];
  const states = [];
  const off = room.onEvent((m) => events.push(m));
  room.onConnectionChange((s) => states.push(s));
  sockets[0].reply({ event: 'message', data: { kind: 'event', message: { topic: 't', envelope: { sequence: 1 } } } });
  sockets[0].reply({ event: 'connection', data: 'connected' });
  off();
  sockets[0].reply({ event: 'message', data: { kind: 'event', message: { topic: 't2' } } });
  expect(events).toEqual([{ topic: 't', envelope: { sequence: 1 } }]);
  expect(states).toEqual(['connected']);
  await expect(room.publishCommand('x', { toJSON() { throw new Error('no'); } }))
    .rejects.toMatchObject({ code: 'ROOM_INVALID_ARGUMENT' });
  const sentBefore = sockets[0].sent.length;
  await expect(room.publishEvent('big', { pad: 'x'.repeat(70000) }))
    .rejects.toMatchObject({ code: 'ROOM_PAYLOAD_TOO_LARGE' });
  expect(sockets[0].sent).toHaveLength(sentBefore);
});

test('init 被拒：所有调用报 ROOM_FORBIDDEN，不再重连', async () => {
  const { room, sockets, timers } = load();
  sockets[0].open();
  sockets[0].reply({ id: sockets[0].sent[0].id, error: { code: 'ROOM_FORBIDDEN', message: 'no' } });
  sockets[0].drop();
  await expect(room.join('CODE')).rejects.toMatchObject({ code: 'ROOM_FORBIDDEN' });
  expect(timers).toHaveLength(0);
});

test('通道断开：在房间里时通知 onRoomChange(null) 与 closed，并重连', async () => {
  const { room, sockets, timers } = load();
  sockets[0].open();
  sockets[0].reply({ id: sockets[0].sent[0].id, result: { ready: true } });
  const changes = [];
  room.onRoomChange((r) => changes.push(r));
  sockets[0].reply({ event: 'roomChange', data: { id: 'r1' } });
  sockets[0].drop();
  expect(changes).toEqual([{ id: 'r1' }, null]);
  expect(timers[0].ms).toBe(2000);
});
