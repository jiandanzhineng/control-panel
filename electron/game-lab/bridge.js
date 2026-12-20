// Runs only in the untrusted, opaque-origin game frame. No host bridge, tokens or device access.
function virtualBridge(meta, params, assets) {
  'use strict';
  const send = (kind, text) => parent.postMessage({ kind, text: String(text).slice(0, 4096) }, '*');
  const log = (...args) => send('log', args.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
  addEventListener('error', e => log('ERROR', e.message || '资源加载失败'));
  addEventListener('unhandledrejection', e => log('ERROR', String(e.reason)));
  for (const level of ['log', 'info', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => { original(...args); try { log(level, ...args); } catch {} };
  }
  const cache = new Map();
  const memory = {
    setItem: (key, value) => cache.set(String(key), String(value)),
    getItem: key => cache.get(String(key)) ?? null,
    removeItem: key => cache.delete(String(key)),
    clear: () => cache.clear(),
  };
  for (const name of ['localStorage', 'sessionStorage']) {
    try { Object.defineProperty(window, name, { value: memory }); } catch {}
  }
  const resolve = raw => assets[String(raw).split(/[?#]/)[0].replace(/^\.\//, '')];
  const fetchData = window.fetch.bind(window);
  window.fetch = async url => {
    const data = resolve(url);
    if (!data) throw Error('仅限包内资源');
    return fetchData(data);
  };
  const AudioCtor = window.Audio;
  window.Audio = function (src) { return new AudioCtor(resolve(src) || ''); };
  const deviceMap = Object.fromEntries((meta.devices || []).map(d => [d.id, [`virtual:${d.id}`]]));
  const values = new Map();
  const listeners = new Map();
  const keyFor = (role, name) => `${role}:${name}`;
  function subscribe(key, fn) {
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(fn);
    return () => listeners.get(key).delete(fn);
  }
  function device(role) {
    return {
      isMapped: () => !!deviceMap[role]?.length,
      readValue: async name => [values.get(keyFor(role, name)) ?? null],
      onValue: (name, fn) => subscribe(keyFor(role, name), fn),
      onProperty: (name, fn) => subscribe(keyFor(role, name), fn),
      onEvent: (name, fn) => subscribe(keyFor(role, name), fn),
      onMessage: fn => subscribe(keyFor(role, '$message'), fn),
      invoke: async (cap, action, payload) => { log('OUT', role, `${cap}.${action}`, payload); return { ok: true }; },
      operate: async (name, data) => { log('OUT', role, name, data); return { ok: true }; },
    };
  }
  window.DeviceAPI = {
    ready: Promise.resolve(), device, params, deviceMap, log, locale: 'zh', localeTag: 'zh-CN',
    noteGameTick() {}, onSystemLog() {}, offSystemLog() {},
    getDevices: async () => meta.devices || [], getDeviceMap: async () => deviceMap,
    close: () => send('end', '游戏已结束'), stop: () => send('end', '已停止'),
  };
  let core, timer, last;
  const subscribers = new Set();
  function publish(result) {
    if (!result) return;
    if (result.ok === false) { log('ERROR', result.message); return; }
    for (const effect of result.effects || []) log('OUT', effect);
    for (const line of result.logs || []) log('CORE', line);
    const snapshot = result.snapshot || core.snapshot();
    last = { running: snapshot.running !== false, gameId: meta.id, snapshot };
    for (const fn of subscribers) fn(last, snapshot);
    if (!last.running) clearInterval(timer);
    return last;
  }
  function dispatch(event) {
    if (!core) return;
    const nowMs = Date.now();
    return publish(core.step({ nowMs, events: event ? [event] : [] }));
  }
  if (meta.runtime === 'host') {
    window.GameRuntimeBridge = {
      mode: 'host',
      onSnapshot(fn) { subscribers.add(fn); if (last) fn(last, last.snapshot); },
      start() {},
      requestSnapshot: async () => { if (last) for (const fn of subscribers) fn(last, last.snapshot); },
      sendAction: async (name, payload) => publish(['pause', 'resume', 'stop'].includes(name)
        ? core[name](Date.now()) : core.action(name, payload || {}, Date.now())),
      setParams: async patch => publish(core.setParams(patch)),
      stop: async reason => publish(core.stop(Date.now(), reason)),
    };
    window.startLabCore = api => {
      const types = Object.keys(api).filter(key => key.endsWith('Core') && typeof api[key] === 'function');
      if (types.length !== 1) throw Error('托管核心需要导出唯一的 *Core 类');
      core = new api[types[0]]({ params, random: Math.random });
      publish(core.start(Date.now()));
      if (last?.running) timer = setInterval(() => {
        try { dispatch(); } catch (error) { clearInterval(timer); log('ERROR', error.message); }
      }, 80);
    };
  }
  window.addEventListener('message', event => {
    if (event.source !== parent) return;
    const { role, name, value, type } = event.data || {};
    if (type === 'stop') {
      clearInterval(timer);
      if (core) publish(core.stop(Date.now(), 'lab_stop'));
      return;
    }
    if (!Object.hasOwn(deviceMap, role)) return;
    const key = keyFor(role, name);
    if (type === 'device-event' && ['connected', 'disconnected'].includes(name)) {
      deviceMap[role] = name === 'disconnected' ? [] : [`virtual:${role}`];
    }
    else if (deviceMap[role].length) values.set(key, value);
    else return;
    for (const fn of listeners.get(key) || []) fn(value, `virtual:${role}`);
    const payload = { method: name, value };
    if (type === 'device-event') {
      for (const fn of listeners.get(keyFor(role, '$message')) || []) fn(payload, `virtual:${role}`);
    }
    dispatch({ role, type, name, value, payload, deviceId: `virtual:${role}`, atMs: Date.now() });
  });
  addEventListener('DOMContentLoaded', () => log('READY', meta.id, meta.version));
}
