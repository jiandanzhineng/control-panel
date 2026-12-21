const fs = require('fs');
const path = require('path');
const vm = require('vm');

const bridgePath = path.join(__dirname, '..', 'public', 'device-api-bridge.js');

class FakeWebSocket {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }
}
FakeWebSocket.instances = [];

function reply(ws, request, result) {
  ws.onmessage({ data: JSON.stringify({ id: request.id, result }) });
}

describe('browser DeviceAPI capability values', () => {
  it.each([['?runtime=host', true], ['?runtime=remote', false], ['', false]])(
    'identifies the local host renderer on init: %s', (search, hostRenderer) => {
      const context = {
        window: {}, document: { getElementById: () => null },
        location: { protocol: 'http:', host: 'localhost:5278', search },
        WebSocket: FakeWebSocket, URLSearchParams, Promise, Map, setTimeout: jest.fn(),
      };
      vm.runInNewContext(fs.readFileSync(bridgePath, 'utf8'), context);
      const ws = FakeWebSocket.instances.pop();
      ws.onopen();
      expect(ws.sent[0]).toMatchObject({ action: 'init', hostRenderer });
    },
  );

  it('holds initial list and mapping reads until the bridge handshake completes', async () => {
    const context = {
      window: {}, document: { getElementById: () => null },
      location: { protocol: 'http:', host: 'localhost:5278', search: '' },
      WebSocket: FakeWebSocket, URLSearchParams, Promise, Map, setTimeout: jest.fn(),
    };
    vm.runInNewContext(fs.readFileSync(bridgePath, 'utf8'), context);
    const ws = FakeWebSocket.instances.pop();
    ws.readyState = 0;
    const api = context.window.DeviceAPI;
    const reads = Promise.all([api.getDevices(), api.getDeviceMap()]);
    ws.readyState = 1;
    ws.onopen();
    expect(ws.sent.map(r => r.action)).toEqual(['init']);
    reply(ws, ws.sent[0], { ready: true });
    await api.ready;
    expect(ws.sent.map(r => r.action)).toEqual(['init', 'getDevices', 'getDeviceMap']);
    reply(ws, ws.sent[1], []);
    reply(ws, ws.sent[2], {});
    await expect(reads).resolves.toEqual([[], {}]);
  });

  it('sends guard checks only for an acknowledged SK02 game in a live document', async () => {
    const events = {};
    const context = {
      window: { addEventListener: (name, fn) => { (events[name] ??= []).push(fn); } },
      document: { getElementById: () => null },
      location: { protocol: 'http:', host: 'localhost:5278', search: '' },
      WebSocket: FakeWebSocket, URLSearchParams, Promise, Map,
      setTimeout: jest.fn(), clearTimeout: jest.fn(),
    };
    vm.runInNewContext(fs.readFileSync(bridgePath, 'utf8'), context);
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen();
    reply(ws, ws.sent[0], { ready: true });
    const device = context.window.DeviceAPI.device('lock');
    const start = () => device.invoke('lock', 'setOpen', { open: false });
    const legacy = start();
    reply(ws, ws.sent.at(-1), { ok: true });
    await legacy;
    expect(context.setTimeout).not.toHaveBeenCalled();
    const active = start();
    reply(ws, ws.sent.at(-1), { ok: true, gameGuard: true });
    await active;
    const [tick, delay] = context.setTimeout.mock.calls.at(-1);
    expect(delay).toBe(10000);
    tick();
    expect(ws.sent.at(-1).actionName).toBe('gameAlive');
    events.pagehide.forEach(fn => fn());
    reply(ws, ws.sent.at(-1), { ok: true });
    await Promise.resolve();
    expect(context.setTimeout).toHaveBeenCalledTimes(1);
    FakeWebSocket.instances = [];
  });

  it('reads values and dispatches value subscriptions', async () => {
    const context = {
      window: {},
      document: { getElementById: () => null },
      location: { protocol: 'http:', host: 'localhost:5278', search: '' },
      WebSocket: FakeWebSocket,
      URLSearchParams,
      Promise,
      Map,
      setTimeout: jest.fn(),
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(bridgePath, 'utf8'), context);
    const ws = FakeWebSocket.instances[0];
    ws.onopen();
    reply(ws, ws.sent[0], { ready: true });

    const sensor = context.window.DeviceAPI.device('sensor');
    const callback = jest.fn();
    sensor.onValue('tiptoePressure', callback);
    expect(ws.sent.at(-1)).toMatchObject({
      action: 'subscribeValue',
      deviceId: 'sensor',
      capability: 'tiptoePressure',
    });

    ws.onmessage({ data: JSON.stringify({
      event: 'capabilityValueChange',
      deviceId: 'sensor',
      capability: 'tiptoePressure',
      value: 200,
      oldValue: 0,
      physicalId: 'qtz-1',
    }) });
    expect(callback).toHaveBeenCalledWith(200, 0, 'qtz-1');

    expect(context.window.DeviceAPI.locale).toBe('zh');
    expect(context.window.DeviceAPI.localeTag).toBe('zh-CN');

    const readPromise = sensor.readValue('tiptoePressure');
    const readRequest = ws.sent.at(-1);
    expect(readRequest).toMatchObject({
      action: 'readValue',
      deviceId: 'sensor',
      capability: 'tiptoePressure',
    });
    reply(ws, readRequest, [200]);
    await expect(readPromise).resolves.toEqual([200]);
  });

  it('reads locale from URL query',
    () => {
      FakeWebSocket.instances = [];
      const context = {
        window: {},
        document: { getElementById: () => null },
        location: {
          protocol: 'http:',
          host: 'localhost:5278',
          search: '?locale=en&localeTag=en-US',
        },
        WebSocket: FakeWebSocket,
        URLSearchParams,
        Promise,
        Map,
        setTimeout: jest.fn(),
      };
      vm.createContext(context);
      vm.runInContext(fs.readFileSync(bridgePath, 'utf8'), context);
      expect(context.window.DeviceAPI.locale).toBe('en');
      expect(context.window.DeviceAPI.localeTag).toBe('en-US');
    });
});
