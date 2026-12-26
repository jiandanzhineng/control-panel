const EventEmitter = require('events');

jest.mock('../services/logService', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/virtualDeviceService', () => ({
  isVirtualDevice: jest.fn(() => false),
  interceptCommand: jest.fn(),
}));

jest.mock('../devices/registry', () => ({
  hasCapability: jest.fn((type, cap) => type === 'SK02' && cap === 'lock'),
  getDeviceCapabilities: jest.fn(() => ['shock', 'strength']),
}));

jest.mock('../devices/capabilities', () => ({
  getCapabilityDefinition: jest.fn(() => null),
}));

const mockInvokeDeviceCapability = jest.fn();

jest.mock('../services/deviceService', () => ({
  onDeviceDataChange: jest.fn(),
  onDeviceRawMessage: jest.fn(),
  listDevicesForApi: jest.fn(() => []),
  getDeviceById: jest.fn(() => ({ id: 'dev-1', type: 'CUNZHI01' })),
  invokeDeviceCapability: (...args) => mockInvokeDeviceCapability(...args),
  publishDeviceMessage: jest.fn(),
}));

class MockWebSocketServer extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    MockWebSocketServer.instance = this;
  }
}

jest.mock('ws', () => ({
  WebSocketServer: MockWebSocketServer,
}));

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

function initSession(server, ws, deviceMap = { shock: ['dev-1'] }) {
  server.emit('connection', ws, {});
  ws.emit('message', Buffer.from(JSON.stringify({
    id: 'init-1',
    action: 'init',
    deviceMap,
    params: {},
  })));
}

describe('bridgeService lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetModules();
    mockInvokeDeviceCapability.mockClear();
  });

  it('emits play carrier start / exit so remote occupancy follows the local play', () => {
    const playCarrierBus = require('../services/playCarrierBus');
    const events = [];
    const unsubscribe = playCarrierBus.onPlayCarrierChange((event) => events.push(event));
    try {
      const bridgeService = require('../services/bridgeService');
      bridgeService.init({});
      const server = MockWebSocketServer.instance;
      const ws = new FakeWs();
      initSession(server, ws);
      expect(events).toEqual([{ action: 'start', kind: 'bridge', gameId: null, gameName: null, source: null }]);

      bridgeService.exitCurrent();
      expect(events[1]).toEqual({ action: 'exit', kind: 'bridge', reason: 'explicit-exit', source: null });

      // 宽限超时（ADR-0005 兜底复位）同样是一次退出
      events.length = 0;
      const ws2 = new FakeWs();
      initSession(server, ws2);
      ws2.emit('close');
      jest.advanceTimersByTime(60000);
      expect(events.map((event) => `${event.action}:${event.reason || ''}`)).toEqual(['start:', 'exit:grace-expired']);
    } finally {
      unsubscribe();
    }
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    [{ hostRenderer: true }, 'host-renderer'],
    [{}, 'play'],
    [{ hostRenderer: true, deviceMap: { motor: ['m'] } }, 'play'],
    [{ hostRenderer: true, gameToken: 'page-token' }, 'play'],
  ])('only an empty untokened host renderer is marked as such: %j', (config, kind) => {
    const bridge = require('../services/bridgeService');
    bridge.init({});
    const ws = new FakeWs();
    MockWebSocketServer.instance.emit('connection', ws, {});
    ws.emit('message', Buffer.from(JSON.stringify({ action: 'init', ...config })));
    expect(bridge.getActiveSessions().map(session => session.kind)).toEqual([kind]);
  });

  it('isDeviceInUse follows the active bridge session device map', () => {
    const bridge = require('../services/bridgeService');
    bridge.init({});
    const ws = new FakeWs();
    MockWebSocketServer.instance.emit('connection', ws, {});
    ws.emit('message', Buffer.from(JSON.stringify({
      id: 'dev-use-1',
      action: 'init',
      deviceMap: { motor: ['m1'], sensor: ['s1', 's2'] },
    })));
    expect(bridge.isDeviceInUse('m1')).toBe(true);
    expect(bridge.isDeviceInUse('s2')).toBe(true);
    expect(bridge.isDeviceInUse('other')).toBe(false);
    bridge.exitCurrent();
    expect(bridge.isDeviceInUse('m1')).toBe(false);
  });

  it('does not emit local play carrier events for host-renderer sessions', () => {
    const playCarrierBus = require('../services/playCarrierBus');
    const events = [];
    const unsubscribe = playCarrierBus.onPlayCarrierChange((event) => events.push(event));
    try {
      const bridge = require('../services/bridgeService');
      bridge.init({});
      const ws = new FakeWs();
      MockWebSocketServer.instance.emit('connection', ws, {});
      ws.emit('message', Buffer.from(JSON.stringify({ id: 'hr-1', action: 'init', hostRenderer: true })));
      expect(bridge.getActiveSessions().map(session => session.kind)).toEqual(['host-renderer']);
      expect(events).toEqual([]);

      ws.emit('close');
      jest.advanceTimersByTime(60000);
      expect(events).toEqual([]);

      const ws2 = new FakeWs();
      MockWebSocketServer.instance.emit('connection', ws2, {});
      ws2.emit('message', Buffer.from(JSON.stringify({ id: 'hr-2', action: 'init', hostRenderer: true })));
      bridge.exitCurrent();
      expect(events).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('only opts SK02 into page liveness reports and releases it on exit', () => {
    const bridge = require('../services/bridgeService');
    const service = require('../services/deviceService');
    service.getDeviceById.mockReturnValue({ id: 'sk', type: 'SK02', data: { game_guard: 0 } });
    bridge.init({});
    const ws = new FakeWs();
    initSession(MockWebSocketServer.instance, ws, { lock: ['sk'] });
    ws.emit('message', Buffer.from(JSON.stringify({
      id: 'begin', action: 'invoke', deviceId: 'lock', capability: 'lock',
      actionName: 'setOpen', params: { open: false },
    })));
    expect(ws.sent.find(r => r.id === 'begin')?.result).toEqual({ ok: true, gameGuard: true });
    bridge.exitCurrent();
    expect(mockInvokeDeviceCapability).toHaveBeenLastCalledWith('sk', 'lock', 'setOpen', { open: true });
  });

  function lockSession(lockCalls) {
    const bridge = require('../services/bridgeService');
    const service = require('../services/deviceService');
    const registry = require('../devices/registry');
    service.getDeviceById.mockReturnValue({ id: 'lk', type: 'ZIDONGSUO' });
    registry.getDeviceCapabilities.mockReturnValue(['lock', 'buttonInput']);
    registry.hasCapability.mockImplementation((type, cap) => cap === 'lock' && ['SK02', 'ZIDONGSUO'].includes(type));
    bridge.init({});
    const ws = new FakeWs();
    initSession(MockWebSocketServer.instance, ws, { lock: ['lk'] });
    lockCalls.forEach((open, i) => ws.emit('message', Buffer.from(JSON.stringify({
      id: 'l' + i, action: 'invoke', deviceId: 'lock', capability: 'lock', actionName: 'setOpen', params: { open },
    }))));
    mockInvokeDeviceCapability.mockClear();
    return bridge;
  }

  it('releases a ZIDONGSUO lock the session locked on explicit exit', () => {
    lockSession([false]).exitCurrent();
    expect(mockInvokeDeviceCapability).toHaveBeenCalledWith('lk', 'lock', 'setOpen', { open: true });
    expect(mockInvokeDeviceCapability).not.toHaveBeenCalledWith('lk', 'shock', 'stop', {});
  });

  it('leaves locks the session never locked or already released', () => {
    lockSession([]).exitCurrent();
    expect(mockInvokeDeviceCapability).not.toHaveBeenCalledWith('lk', 'lock', 'setOpen', expect.anything());
    lockSession([false, true]).exitCurrent();
    expect(mockInvokeDeviceCapability).not.toHaveBeenCalledWith('lk', 'lock', 'setOpen', expect.anything());
  });

  it('releases the lock outside an expired agent context', () => {
    const agentControl = require('../services/agentControlService');
    const bridge = lockSession([false]);
    let seen = 'unset';
    mockInvokeDeviceCapability.mockImplementation((id, cap) => { if (cap === 'lock') seen = agentControl.currentClientId(); });
    agentControl.runWithClient('agent-x', () => bridge.exitCurrent());
    mockInvokeDeviceCapability.mockImplementation(() => {});
    expect(seen).toBeNull();
  });

  it('resets active session on explicit exit', () => {
    const bridgeService = require('../services/bridgeService');
    bridgeService.init({});
    const server = MockWebSocketServer.instance;
    const ws = new FakeWs();
    initSession(server, ws);

    bridgeService.exitCurrent();

    expect(mockInvokeDeviceCapability).toHaveBeenCalledWith('dev-1', 'shock', 'stop', {});
    expect(mockInvokeDeviceCapability).toHaveBeenCalledWith('dev-1', 'strength', 'stop', {});
    expect(bridgeService.getActiveSessions()).toHaveLength(0);
  });

  it('does not reset immediately on websocket close', () => {
    const bridgeService = require('../services/bridgeService');
    bridgeService.init({});
    const server = MockWebSocketServer.instance;
    const ws = new FakeWs();
    initSession(server, ws);

    ws.emit('close');

    expect(mockInvokeDeviceCapability).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60000);
    expect(mockInvokeDeviceCapability).toHaveBeenCalledWith('dev-1', 'shock', 'stop', {});
  });
});
