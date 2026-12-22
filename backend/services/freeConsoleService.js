const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { buildSet, canStop, failure, isObject, publicCapabilities, requireShape, validateLevels,
  validateSend, writableFields } = require('./freeConsoleCommands');

const LOCAL_TRANSPORTS = new Set(['mqtt', 'serial', 'ble', 'brand', 'brandBle']);
const HEARTBEAT_MS = 4000;
const WRITE_TIMEOUT_MS = 2400;
const STOP_UNCONFIRMED = 'stop-unconfirmed';
const gone = () => failure(410, 'FREE_CONSOLE_EXPIRED', '会话已过期，请重新打开');
const stale = () => failure(409, 'FREE_CONSOLE_STALE_DEVICE', '设备离线、已切换或尚未同步');
const locked = reason => failure(423, 'FREE_CONSOLE_LOCKED', reason);
const timedOut = () => failure(504, 'FREE_CONSOLE_TIMEOUT', '设备写入超时');

function withTimeout(task, ms = WRITE_TIMEOUT_MS) {
  let timer;
  return Promise.race([task, new Promise((_, reject) => {
    timer = setTimeout(() => reject(timedOut()), ms);
  })]).finally(() => clearTimeout(timer));
}

function createFreeConsole({ devices, connections, bridge, getLock, isPortBusy = () => false,
  isVirtual = () => false, onStopFailure = () => {}, now = () => performance.now() }) {
  let session = null;
  let timer = null;
  let disabled = false;
  let pendingOpen = false;
  let takeover = null;
  let lifecycle = 0;
  // Stop failures survive the session so reopening cannot bypass an unconfirmed write.
  const outputs = new Map();
  const pending = new Map();
  const stops = new Map();
  const stopFailures = new Map();
  // Never hand off while work is in flight. Once drained, a game with a
  // known device map only needs to fence the affected physical devices.
  const ownsOutputs = ids => outputs.size + stops.size + pending.size > 0 ||
    (ids ? ids.some(id => stopFailures.has(id)) : stopFailures.size > 0);
  const consoleProperties = id => devices.getConsoleProperties
    ? devices.getConsoleProperties(id) ?? {} : devices.getReportedProperties?.(id);

  function rows() {
    return bridge.listDevicesWithCapabilities().flatMap(d => {
      if (typeof d.id !== 'string' || !d.id.trim() || isVirtual(d.id) || d.connections?.some(c => c.type === 'remote')) return [];
      const connection = connections.getControlConnection(d.id);
      if (connection && !LOCAL_TRANSPORTS.has(connection.type)) return [];
      const bridged = /^YCY_/.test(d.type) && d.connections?.some(c => c.type === 'brand' && c.mode === 'bridge');
      const meta = connection?.metadata || {};
      const data = consoleProperties(d.id) ?? d.data;
      const protectedOutput = ['DIANJI', 'CUNZHI01'].includes(d.type) && data?.safe === 1;
      const directBrand = ['brand', 'brandBle'].includes(connection?.type)
        && ['noble-ble', 'ycy-webble', 'ycy-ble', 'dglab-v2-webble'].includes(meta.kind);
      const splitChannels = directBrand && (
        (d.type === 'YCY_EMS' && meta.brand === 'ycy') ||
        (d.type === 'DGLAB' && meta.brand === 'dglab' && (meta.v2 === true || ['v2', 'v3'].includes(meta.proto)))
      );
      const target = { id: d.id, type: typeof d.type === 'string' ? d.type : 'base',
        name: [d.nickname, d.name, d.type, d.id].find(s => typeof s === 'string' && s.trim()),
        connected: Boolean(connection), connectionType: connection?.type || '',
        epoch: connection ? String(connection.connectionSeq) : '', capabilities: d.capabilities || [],
        data: isObject(data) ? data : {}, bridge: Boolean(bridged), directBrand, splitChannels, protectedOutput };
      return [target];
    });
  }

  const matches = target => {
    const active = connections.getControlConnection(target.id);
    return active?.type === target.connectionType && String(active.connectionSeq) === target.epoch
      && (!devices.getDeviceById || devices.getDeviceById(target.id)?.type === target.type);
  };
  const keyOf = target => JSON.stringify([target.id, target.epoch]);
  const hasUnsettledWrite = id => [...pending.values()].some(op => op.id === id && op.writing);
  const rememberFailure = (target, error) => {
    stopFailures.set(target.id, { epoch: target.epoch, name: target.name });
    try { onStopFailure(target, error); } catch (_) {}
  };

  function stopTarget(target, run = outputs.get(target.id), explicit = false, compensate = false) {
    const key = keyOf(target);
    const existing = stops.get(key);
    if (existing && !compensate) return explicit && !existing.explicit
      ? existing.task.then(() => stopTarget(target, undefined, true)) : existing.task;
    if (run?.target.epoch !== target.epoch) run = undefined;
    if (run) run.invalid = true;
    const operation = pending.get(key);
    if (operation) {
      operation.cancelled = true;
      // A stop sent before SET settles cannot fence a late transport write.
      if (operation.writing && (explicit || run?.levels.size)) {
        operation.restop = { run, explicit };
        stopFailures.set(target.id, { epoch: target.epoch, name: target.name });
      }
    }
    if (!explicit && !run?.levels.size) {
      if (run) outputs.delete(target.id);
      return Promise.resolve();
    }
    const stop = { explicit, id: target.id };
    let task;
    try {
      if (!matches(target) || isPortBusy(target)) throw stale();
      // Automatic stops zero only channels owned by this run. An explicit stop stops this entire device.
      const writes = explicit ? [Promise.resolve(devices.stopExecutionDeviceAndWait(target.id)).then(result => result?.confirmed)]
        : buildSet(target, Object.fromEntries([...run.levels].map(k => [k, 0])))
          .map(async cmd => (await devices.invokeDeviceCapabilityAndWait(target.id, cmd.capability, cmd.action, cmd.input))?.ok);
      task = withTimeout(Promise.allSettled(writes)).then(results => {
        if (stops.get(key) !== stop) throw new Error(STOP_UNCONFIRMED);
        if (!results.every(r => r.status === 'fulfilled' && r.value === true)) throw new Error(STOP_UNCONFIRMED);
        if (hasUnsettledWrite(target.id)) throw new Error('前一条设备写入尚未确认完成');
        if (explicit && !matches(target)) throw stale();
        if (explicit) {
          for (const old of stops.values()) {
            if (old !== stop && old.id === target.id) old.superseded = true;
          }
        }
        if (explicit || stopFailures.get(target.id)?.epoch === target.epoch) stopFailures.delete(target.id);
      });
    } catch (error) { task = Promise.reject(error); }
    // Dispatch compensation immediately, even if the first stop is still in flight.
    // Drain both attempts, but only the post-SET result can resolve uncertainty.
    if (existing) {
      const latest = task;
      task = Promise.allSettled([existing.task, latest]).then(() => latest);
    }
    stop.task = task.catch(error => {
      if (stops.get(key) === stop && !stop.superseded) rememberFailure(target, error);
      throw failure(error.status === 504 ? 504 : 502, 'FREE_CONSOLE_STOP_UNCONFIRMED', '停止未确认，请检查设备');
    }).finally(() => {
      if (stops.get(key) !== stop) return;
      stops.delete(key);
      if (run && outputs.get(target.id) === run) outputs.delete(target.id);
    });
    stops.set(key, stop);
    return stop.task;
  }

  async function invalidate(active) {
    if (active) {
      active.barrier = true;
      active.seen.clear();
    }
    const tasks = new Set([...outputs.values()].filter(run => !active || run.session === active)
      .map(run => stopTarget(run.target, run)));
    for (const stop of stops.values()) tasks.add(stop.task);
    const outcomes = await Promise.allSettled(tasks);
    // A late SET can add a follow-up stop while the original batch drains.
    while (stops.size) outcomes.push(...await Promise.allSettled([...stops.values()].map(stop => stop.task)));
    return outcomes;
  }

  function sweep() {
    if (session && session.deadline <= now()) {
      const expired = session;
      session = null;
      void invalidate(expired);
    }
    if (session) {
      const status = getLock();
      if (status && session.wasWritable && !session.barrier) void invalidate(session);
    }
    for (const run of outputs.values()) {
      if (run.invalid) continue;
      if (!matches(run.target) || now() >= run.end ||
        (run.levels.has('shock') && consoleProperties(run.target.id)?.safe !== 1)) {
        run.session.blockedEpochs.add(keyOf(run.target));
        void stopTarget(run.target, run).catch(() => {});
      }
    }
    if (!session && !outputs.size) {
      clearInterval(timer);
      timer = null;
    }
  }

  function check(body) {
    sweep();
    if (!session || typeof body.session !== 'string' || session.token !== body.session) throw gone();
    return session;
  }

  async function open(body) {
    requireShape(body, []);
    if (disabled || pendingOpen || takeover) throw locked('unavailable');
    pendingOpen = true;
    const openedAt = lifecycle;
    try {
      sweep();
      if (session || stops.size || outputs.size) {
        const previous = session;
        session = null;
        await invalidate(previous);
      }
      if (disabled || lifecycle !== openedAt) throw locked('unavailable');
      if (pending.size || stops.size) throw locked(STOP_UNCONFIRMED);
      session = { token: randomUUID(), deadline: now() + HEARTBEAT_MS, sequences: new Map(),
        seen: new Map(), blockedEpochs: new Set(), barrier: false, wasWritable: false };
      if (!timer) {
        timer = setInterval(sweep, 100);
        timer.unref?.();
      }
      return { session: session.token };
    } finally { pendingOpen = false; }
  }

  function publicRow(target) {
    const { bridge: _bridge, directBrand: _direct, splitChannels: _split, protectedOutput: _safe, ...d } = target;
    return { ...d, capabilities: publicCapabilities(target), writableLevels: writableFields(target) };
  }
  // Private to the desktop host: local saved devices for the studio prompt. No session, no writes.
  const list = () => rows().map(publicRow);

  function sync(body) {
    requireShape(body, ['session']);
    const active = check(body);
    active.deadline = now() + HEARTBEAT_MS;
    const lock = getLock();
    const list = lock === 'remote-session' ? [] : rows();
    active.wasWritable ||= !lock;
    active.seen = new Map(lock || active.barrier ? [] : list.filter(d => d.connected).map(d => [d.id, `${d.epoch}/${d.type}`]));
    const reason = lock || (stopFailures.size ? STOP_UNCONFIRMED : active.barrier ? 'reopen-required' : null);
    const unresolved = lock ? [] : [...stopFailures].map(([id, info]) => ({
      id, name: info.name, connected: list.some(d => d.id === id && d.connected),
    }));
    return { devices: list.map(publicRow), locked: Boolean(lock || active.barrier), reopenRequired: active.barrier,
    ...(unresolved.length ? { unresolved } : {}), ...(reason ? { reason } : {}) };
  }

  function guard(active, target) {
    sweep();
    if (session !== active) throw gone();
    const reason = getLock();
    if (reason || active.barrier) throw locked(reason || 'reopen-required');
    if (!matches(target) || isPortBusy(target) || active.seen.get(target.id) !== `${target.epoch}/${target.type}`) throw stale();
  }

  // holdMs is private to the desktop host: it replaces the device deadline instead of shortening it.
  async function send(body, holdMs) {
    validateSend(body);
    const active = check(body);
    const lock = getLock();
    if (lock || active.barrier) throw locked(lock || 'reopen-required');
    const target = rows().find(d => d.id === body.id && d.epoch === body.epoch);
    if (!target) throw stale();
    guard(active, target);
    const key = keyOf(target);
    if (body.seq <= (active.sequences.get(key) || 0)) {
      throw failure(409, 'FREE_CONSOLE_STALE_SEQUENCE', '该设备的请求序号已过时');
    }
    active.sequences.set(key, body.seq);
    const oldRun = outputs.get(target.id);
    if (body.kind === 'stop') {
      if (!canStop(target)) throw failure(422, 'FREE_CONSOLE_UNSUPPORTED', '设备没有可用的停止操作');
      await stopTarget(target, oldRun, true);
      active.blockedEpochs.delete(key);
      return { ok: true };
    }
    if (pending.has(key) || hasUnsettledWrite(target.id) || stops.has(key) || oldRun?.invalid || stopFailures.has(target.id)) {
      throw locked(STOP_UNCONFIRMED);
    }
    if (body.kind === 'release') {
      if (!target.capabilities.includes('lock')) throw failure(422, 'FREE_CONSOLE_UNSUPPORTED', '设备不支持释放');
      try {
        const result = await withTimeout(devices.invokeDeviceCapabilityAndWait(target.id, 'lock', 'setOpen', { open: true }));
        if (result?.ok !== true) throw new Error('release failed');
      } catch (error) {
        throw failure(error.status === 504 ? 504 : 502, 'FREE_CONSOLE_WRITE_FAILED', '释放未确认');
      }
      return { ok: true };
    }
    validateLevels(target, body.levels, body.seconds, body.powerScale);
    const commands = buildSet(target, body.levels, body.seconds, body.powerScale);
    if (active.blockedEpochs.has(key) || (oldRun && oldRun.session !== active)) throw locked('reopen-required');
    const nonzero = commands.some(cmd => cmd.keys.some(k => body.levels[k] > 0));
    const end = now() + body.seconds * 1000;
    const run = oldRun || (nonzero ? { target, session: active, end, levels: new Set() } : null);
    if (run) {
      run.end = holdMs > 0 ? now() + holdMs : Math.min(run.end, end);
      outputs.set(target.id, run);
    }
    const operation = { id: target.id, cancelled: false, writing: false };
    const deadline = now() + WRITE_TIMEOUT_MS;
    pending.set(key, operation);
    try {
      for (const cmd of commands) {
        guard(active, target);
        if (operation.cancelled || run?.invalid) throw locked('stopping');
        if (cmd.capability === 'shock' && cmd.action === 'start'
          && consoleProperties(target.id)?.safe !== 1) throw locked('protected-mode-required');
        const remaining = deadline - now();
        if (remaining <= 0) throw timedOut();
        // Register before dispatch: a write failure may still have reached its target.
        for (const k of cmd.keys) if (body.levels[k] > 0) run.levels.add(k);
        operation.writing = true;
        const done = () => {
          operation.writing = false;
          if (operation.restop) {
            const { run: cancelled, explicit } = operation.restop;
            operation.restop = null;
            void stopTarget(target, cancelled, explicit, true).catch(() => {});
          }
          if (operation.finished && pending.get(key) === operation) pending.delete(key);
        };
        let write;
        try {
          write = Promise.resolve(devices.invokeDeviceCapabilityAndWait(target.id, cmd.capability, cmd.action, cmd.input));
        } catch (error) {
          done();
          throw error;
        }
        write.then(done, done);
        const result = await withTimeout(write, remaining);
        if (result?.ok !== true) throw new Error('write failed');
        if (!operation.cancelled) {
          for (const k of cmd.keys) if (body.levels[k] === 0) run?.levels.delete(k);
        }
      }
      guard(active, target);
      if (operation.cancelled || run?.invalid) throw locked('stopping');
      return { ok: true };
    } catch (error) {
      if (!operation.cancelled) {
        active.blockedEpochs.add(key);
        if (run && !run.invalid) void stopTarget(target, run).catch(() => {});
      }
      throw failure(error.status === 504 ? 504 : 502, 'FREE_CONSOLE_WRITE_FAILED', '设备写入未确认');
    } finally {
      operation.finished = true;
      if (!operation.writing && pending.get(key) === operation) pending.delete(key);
    }
  }

  async function close(body) {
    requireShape(body, ['session']);
    const closing = check(body);
    session = null;
    const outcomes = await invalidate(closing);
    if (outcomes.some(x => x.status === 'rejected')) {
      throw failure(502, 'FREE_CONSOLE_STOP_UNCONFIRMED', '停止未确认，请检查设备');
    }
    return { ok: true };
  }

  function beforeControlChange(deviceId) {
    const run = outputs.get(deviceId);
    if (run && !run.invalid) {
      run.session.blockedEpochs.add(keyOf(run.target));
      void stopTarget(run.target, run).catch(() => {});
    }
  }

  function suspend() {
    lifecycle += 1;
    if (!session) return;
    const closing = session;
    session = null;
    void invalidate(closing);
  }

  function prepareTakeover() {
    if (takeover) return takeover;
    lifecycle += 1;
    takeover = invalidate(session).finally(() => { takeover = null; });
    return takeover;
  }

  async function shutdown() {
    disabled = true;
    lifecycle += 1;
    session = null;
    clearInterval(timer);
    timer = null;
    await invalidate(null);
  }

  // Private to the desktop host: end a short feedback pulse without stopping unrelated channels.
  async function finishPulse(token, id) {
    const run = outputs.get(id);
    if (run?.session.token === token) await stopTarget(run.target, run);
  }
  // Private to the desktop host: it ends each output itself and sets the fallback deadline for the device.
  function holdOutput(token, id, ms) {
    const run = outputs.get(id);
    if (run?.session.token === token && !run.invalid) run.end = now() + ms;
  }

  return { open, sync, list, send, close, finishPulse, holdOutput, sweep, suspend, beforeControlChange, shutdown, ownsOutputs, prepareTakeover,
    enable: () => { disabled = false; } };
}

module.exports = { createFreeConsole };
