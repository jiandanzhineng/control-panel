const { bleOtaError } = require('./bleOtaClient');

const FINISHING_OTA_STAGES = new Set(['verifying', 'finishing', 'awaiting_reboot', 'confirming_version']);

function createBleMainIntegration({
  ipcMain, getDeviceService, logger = console,
  otaStartTimeoutMs = 20000, otaStallTimeoutMs = 45000, otaMaxDurationMs = 900000,
  otaFinishGraceTimeoutMs = 40000, abortTimeoutMs = 4000,
  commandTimeoutMs = 8000, commandQueueTimeoutMs = 15000,
}) {
  const selections = new Map();
  const scanPurposes = new Map();
  const ownerGenerations = new Map();
  const deviceOwners = new Map();
  const commandRequests = new Map();
  const sessionCommandQueues = new Map();
  const disconnectRequests = new Map();
  const otaRequests = new Map();
  const abortRequests = new Map();
  let commandRequestSequence = 0;
  let disconnectRequestSequence = 0;
  let otaRequestSequence = 0;
  let abortRequestSequence = 0;
  let scanSequence = 0;
  let sessionSequence = 0;
  let handlersRegistered = false;

  function selectionFor(sender) {
    return selections.get(sender.id);
  }

  function ownerFor(sender) {
    return { ownerId: sender.id, generation: ownerGenerations.get(sender.id) };
  }

  function isCurrentOwner(sender, owner) {
    const generation = ownerGenerations.get(sender.id);
    return generation != null && owner?.ownerId === sender.id && owner.generation === generation;
  }

  function isOwner(sender, deviceId, generation, sessionId) {
    const owner = deviceOwners.get(deviceId);
    return isCurrentOwner(sender, owner)
      && owner.generation === generation
      && sessionId != null
      && owner.sessionId === sessionId;
  }

  function clearScan(ownerId, selectedId = '') {
    const selection = selections.get(ownerId);
    selections.delete(ownerId);
    scanPurposes.delete(ownerId);
    selection?.callback(selectedId);
  }

  function finishAbortRequest(abortRequestId, result) {
    const pending = abortRequests.get(abortRequestId);
    if (!pending) return;
    abortRequests.delete(abortRequestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  function finishDisconnectRequest(requestId, result) {
    const pending = disconnectRequests.get(requestId);
    if (!pending) return;
    disconnectRequests.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  function getCommandLane(laneKey, create = false) {
    let lane = sessionCommandQueues.get(laneKey);
    if (!lane && create) {
      lane = { active: null, queue: [] };
      sessionCommandQueues.set(laneKey, lane);
    }
    return lane;
  }

  function cleanupCommandLane(laneKey) {
    const lane = sessionCommandQueues.get(laneKey);
    if (lane && !lane.active && lane.queue.length === 0) {
      sessionCommandQueues.delete(laneKey);
    }
  }

  function armCommandTimer(pending, durationMs) {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      finishCommandRequest(pending.requestId, {
        ok: false,
        code: 'BLE_COMMAND_TIMEOUT',
        error: 'BLE command execution timed out',
      }, { skipDrain: true });
      if (!pending.sender.isDestroyed() && isOwner(pending.sender, pending.deviceId, pending.generation, pending.sessionId)) {
        try { pending.sender.send('ble:disconnect-session', { id: pending.deviceId, sessionId: pending.sessionId }); } catch (_) {}
      }
    }, durationMs);
  }

  function drainCommandLane(laneKey) {
    const lane = sessionCommandQueues.get(laneKey);
    if (!lane || lane.active) return;
    while (lane.queue.length > 0 && !lane.active) {
      const next = lane.queue.shift();
      if (!commandRequests.has(next.requestId)) continue;
      clearTimeout(next.timer);
      next.timer = null;
      if (next.sender.isDestroyed() || !isOwner(next.sender, next.deviceId, next.generation, next.sessionId)) {
        finishCommandRequest(next.requestId, {
          ok: false,
          code: 'BLE_DEVICE_NOT_CONNECTED',
          error: 'BLE device is not connected',
        }, { skipDrain: true });
        continue;
      }
      lane.active = next;
      next.dispatched = true;
      armCommandTimer(next, next.execTimeoutMs);
      try {
        next.sender.send('ble:command', {
          id: next.deviceId,
          sessionId: next.sessionId,
          message: next.message,
          requestId: next.requestId,
        });
      } catch (error) {
        finishCommandRequest(next.requestId, { code: error.code, error: error.message }, { skipDrain: true });
      }
    }
    cleanupCommandLane(laneKey);
  }

  function finishCommandRequest(requestId, result, { skipDrain = false } = {}) {
    const pending = commandRequests.get(requestId);
    if (!pending) return;
    commandRequests.delete(requestId);
    clearTimeout(pending.timer);
    pending.timer = null;
    const lane = sessionCommandQueues.get(pending.laneKey);
    if (lane) {
      if (lane.active === pending) {
        lane.active = null;
      } else {
        const idx = lane.queue.indexOf(pending);
        if (idx >= 0) lane.queue.splice(idx, 1);
      }
      cleanupCommandLane(pending.laneKey);
    }
    if (result?.ok === true) {
      pending.resolve({ ok: true });
    } else {
      const error = new Error(result?.error || 'BLE command failed');
      error.code = result?.code || 'BLE_COMMAND_FAILED';
      pending.reject(error);
    }
    if (!skipDrain) {
      drainCommandLane(pending.laneKey);
    }
  }

  function rejectPendingSessionRequests(
    deviceId,
    sessionId,
    { expectedReboot = false, preserveFinishingOta = false, otaFailure = null } = {},
  ) {
    for (const [abortRequestId, pending] of [...abortRequests.entries()]) {
      if (pending.deviceId === deviceId && pending.sessionId === sessionId) {
        const targetOta = otaRequests.get(pending.requestId);
        const keepFinishing = expectedReboot === true || (preserveFinishingOta === true && targetOta?.finishing === true);
        finishAbortRequest(abortRequestId, {
          ok: false,
          aborted: false,
          code: keepFinishing ? 'BLE_OTA_CANNOT_ABORT_FINISHING' : 'BLE_OTA_ABORT_UNCONFIRMED',
        });
      }
    }
    for (const [requestId, pending] of [...commandRequests.entries()]) {
      if (pending.deviceId === deviceId && pending.sessionId === sessionId) {
        finishCommandRequest(
          requestId,
          { code: 'BLE_DEVICE_NOT_CONNECTED', error: 'BLE device disconnected' },
          { skipDrain: true },
        );
      }
    }
    if (expectedReboot !== true) {
      for (const [requestId, pending] of [...otaRequests.entries()]) {
        if (pending.deviceId !== deviceId || pending.sessionId !== sessionId) continue;
        if (otaFailure && otaFailure.requestId === requestId) {
          finishOtaRequest(requestId, {
            ok: false,
            code: otaFailure.code || 'BLE_OTA_FAILED',
            error: otaFailure.error || 'BLE OTA failed',
          });
          continue;
        }
        if (preserveFinishingOta === true && pending.finishing) {
          armFinishGraceTimer(requestId, pending);
          continue;
        }
        finishOtaRequest(requestId, { code: 'BLE_OTA_DISCONNECTED', error: '设备在蓝牙升级过程中断开连接' });
      }
    }
  }

  function computeCommandExecTimeoutMs(message, baseTimeoutMs) {
    if (message?.method !== 'update') return baseTimeoutMs;
    const propCount = Object.keys(message).filter((key) => key !== 'method').length;
    if (propCount <= 1) return baseTimeoutMs;
    const maxBudget = Math.max(180000, baseTimeoutMs);
    return Math.min(maxBudget, propCount * baseTimeoutMs);
  }

  function sendCommand(sender, deviceId, generation, sessionId, message, {
    timeoutMs = commandTimeoutMs,
    queueTimeoutMs = commandQueueTimeoutMs,
  } = {}) {
    if (sender.isDestroyed()) {
      return Promise.reject(new Error(`BLE renderer is unavailable: ${deviceId}`));
    }
    if (!isOwner(sender, deviceId, generation, sessionId)) {
      return Promise.reject(bleOtaError('BLE_DEVICE_NOT_CONNECTED', 'BLE device is not connected'));
    }
    const requestId = `ble-command-${Date.now()}-${++commandRequestSequence}`;
    const laneKey = `${deviceId}\0${sessionId}`;
    const execTimeoutMs = computeCommandExecTimeoutMs(message, timeoutMs);
    return new Promise((resolve, reject) => {
      const pending = {
        ...ownerFor(sender),
        sender,
        deviceId,
        sessionId,
        laneKey,
        message,
        requestId,
        execTimeoutMs,
        queueTimeoutMs,
        dispatched: false,
        resolve,
        reject,
        timer: null,
      };
      commandRequests.set(requestId, pending);
      const lane = getCommandLane(laneKey, true);
      if (lane.active) {
        lane.queue.push(pending);
        if (Number.isFinite(queueTimeoutMs) && queueTimeoutMs > 0) {
          pending.timer = setTimeout(() => {
            // Queue expiration only cancels the unstarted command without disconnecting a healthy link.
            finishCommandRequest(requestId, {
              ok: false,
              code: 'BLE_GATT_QUEUE_TIMEOUT',
              error: 'BLE command queue timed out',
            }, { skipDrain: true });
          }, queueTimeoutMs);
        }
      } else {
        lane.queue.push(pending);
        drainCommandLane(laneKey);
      }
    });
  }

  function finishOtaRequest(requestId, { ok, result, code, error }) {
    const pending = otaRequests.get(requestId);
    if (!pending) return;
    otaRequests.delete(requestId);
    clearTimeout(pending.timer);
    clearTimeout(pending.deadlineTimer);
    clearTimeout(pending.finishGraceTimer);
    if (ok === true) pending.resolve(result);
    else pending.reject(bleOtaError(code || 'BLE_OTA_FAILED', error || 'BLE OTA failed'));
  }

  function armFinishGraceTimer(requestId, pending, { refresh = false } = {}) {
    if (otaRequests.get(requestId) !== pending) return;
    if (pending.finishGraceTimer && !refresh) return;
    if (pending.finishGraceTimer) clearTimeout(pending.finishGraceTimer);
    pending.finishGraceTimer = setTimeout(() => {
      finishOtaRequest(requestId, {
        code: 'BLE_OTA_FINISH_TIMEOUT',
        error: '等待设备固件提交结果超时',
      });
    }, otaFinishGraceTimeoutMs);
  }

  function handleOtaTimeout(requestId, pending, code, error) {
    if (otaRequests.get(requestId) !== pending) return;
    if (pending.finishing) {
      // Once FINISH/verifying is underway, keep ownership of the request for a bounded grace
      // window so a late success/failure result is not discarded.
      armFinishGraceTimer(requestId, pending);
      return;
    }
    finishOtaRequest(requestId, { code, error });
    if (!pending.sender.isDestroyed() && isOwner(pending.sender, pending.deviceId, pending.generation, pending.sessionId)) {
      try { pending.sender.send('ble:ota-abort', { id: pending.deviceId, sessionId: pending.sessionId, requestId }); } catch (_) {}
    }
  }

  function armOtaWatchdog(requestId, pending, hasProgress) {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      handleOtaTimeout(
        requestId,
        pending,
        hasProgress ? 'BLE_OTA_TIMEOUT' : 'BLE_OTA_START_TIMEOUT',
        hasProgress ? '等待蓝牙升级进度超时' : '等待蓝牙升级启动超时',
      );
    }, hasProgress ? otaStallTimeoutMs : otaStartTimeoutMs);
  }

  function startBleOta(sender, deviceId, generation, sessionId, payload, onProgress) {
    if (sender.isDestroyed()) {
      return Promise.reject(bleOtaError('BLE_RENDERER_DESTROYED', 'BLE renderer was destroyed'));
    }
    if (!isOwner(sender, deviceId, generation, sessionId)) {
      return Promise.reject(bleOtaError('BLE_DEVICE_NOT_CONNECTED', 'BLE device is not connected'));
    }
    const requestId = `ble-ota-${++otaRequestSequence}`;
    return new Promise((resolve, reject) => {
      const pending = {
        ...ownerFor(sender),
        sender,
        deviceId,
        sessionId,
        resolve,
        reject,
        onProgress,
        finishing: false,
        timer: null,
        deadlineTimer: null,
        finishGraceTimer: null,
      };
      otaRequests.set(requestId, pending);
      armOtaWatchdog(requestId, pending, false);
      if (Number.isFinite(otaMaxDurationMs) && otaMaxDurationMs > 0) {
        pending.deadlineTimer = setTimeout(() => {
          handleOtaTimeout(requestId, pending, 'BLE_OTA_TOTAL_TIMEOUT', '蓝牙升级总耗时超时');
        }, otaMaxDurationMs);
      }
      try {
        sender.send('ble:ota-start', { id: deviceId, sessionId, requestId, payload });
      } catch (error) {
        finishOtaRequest(requestId, { code: error.code, error: error.message });
      }
    });
  }

  function ownedOtaRequest(event, payload) {
    const pending = otaRequests.get(payload?.requestId);
    if (isCurrentOwner(event.sender, pending)
        && pending.deviceId === payload?.id
        && pending.sessionId === payload?.sessionId) {
      return pending;
    }
    return null;
  }

  function abortBleOta(sender, deviceId, generation, sessionId, requestId) {
    const matches = (pending) => isCurrentOwner(sender, pending)
      && pending.deviceId === deviceId
      && pending.sessionId === sessionId;
    if (requestId == null) {
      for (const [id, pending] of otaRequests) if (matches(pending)) requestId = id;
    }
    if (sender.isDestroyed() || !isOwner(sender, deviceId, generation, sessionId) || !matches(otaRequests.get(requestId))) {
      return Promise.resolve({ ok: true, aborted: false });
    }
    const abortRequestId = `ble-ota-abort-${++abortRequestSequence}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishAbortRequest(abortRequestId, { ok: false, aborted: false, code: 'BLE_OTA_ABORT_TIMEOUT' });
      }, abortTimeoutMs);
      abortRequests.set(abortRequestId, { ...ownerFor(sender), deviceId, sessionId, requestId, resolve, timer });
      try {
        sender.send('ble:ota-abort', { id: deviceId, sessionId, requestId, abortRequestId });
      } catch (error) {
        finishAbortRequest(abortRequestId, { ok: false, aborted: false, code: error.code, message: error.message });
      }
    });
  }

  function registerHandlers() {
    if (handlersRegistered) return;
    handlersRegistered = true;

    ipcMain.handle('ble:begin-scan', (event, purpose) => {
      if (purpose !== 'device' && purpose !== 'blufi') throw new TypeError('Invalid BLE scan purpose');
      const { ownerId, generation } = ownerFor(event.sender);
      if (generation == null) throw bleOtaError('BLE_RENDERER_DESTROYED', 'BLE renderer is unavailable');
      clearScan(ownerId);
      const scanId = ++scanSequence;
      scanPurposes.set(ownerId, { purpose, scanId });
      return { ok: true, scanId, generation };
    });

    ipcMain.handle('ble:end-scan', (event, scanId) => {
      const ownerId = event.sender.id;
      if (scanId == null || scanPurposes.get(ownerId)?.scanId === scanId) clearScan(ownerId);
      return { ok: true };
    });

    ipcMain.handle('ble:select-device', (event, deviceId) => {
      const selection = selectionFor(event.sender);
      if (!selection || !selection.candidates.has(deviceId)) {
        const error = new Error('BLE device is not an active scan candidate');
        error.code = 'BLE_DEVICE_NOT_AVAILABLE';
        throw error;
      }
      clearScan(event.sender.id, deviceId);
      return { ok: true };
    });

    ipcMain.handle('ble:cancel-selection', (event) => {
      clearScan(event.sender.id);
      return { ok: true };
    });

    ipcMain.handle('ble:connected', (event, metadata, generation) => {
      if (!metadata?.id || metadata.connectionType !== 'ble') {
        throw new TypeError('Invalid BLE device metadata');
      }
      const sender = event.sender;
      if (generation == null || generation !== ownerGenerations.get(sender.id)) {
        throw bleOtaError('BLE_RENDERER_NAVIGATED', 'BLE renderer navigated');
      }
      const previousOwner = deviceOwners.get(metadata.id);
      const sessionId = metadata.sessionId || `ble-session-${++sessionSequence}`;
      const adapter = {
        kind: 'ble',
        sessionId,
        otaSupported: metadata.otaSupported,
        send(message) {
          return sendCommand(sender, metadata.id, generation, sessionId, message);
        },
        startBleOta(payload, onProgress) {
          return startBleOta(sender, metadata.id, generation, sessionId, payload, onProgress);
        },
        abortBleOta(requestId) {
          return abortBleOta(sender, metadata.id, generation, sessionId, requestId);
        },
      };
      deviceOwners.set(metadata.id, { ...ownerFor(sender), sessionId, adapter });
      if (previousOwner && previousOwner.sessionId !== sessionId) {
        rejectPendingSessionRequests(metadata.id, previousOwner.sessionId, { preserveFinishingOta: true });
      }
      return getDeviceService().connectTransportDevice(metadata, adapter);
    });

    ipcMain.on('ble:ota-progress', (event, payload) => {
      const pending = ownedOtaRequest(event, payload);
      if (!pending || !payload.progress || typeof payload.progress.stage !== 'string') return;
      if (FINISHING_OTA_STAGES.has(payload.progress.stage)) {
        pending.finishing = true;
        if (payload.progress.stage === 'awaiting_reboot' && pending.finishGraceTimer) {
          armFinishGraceTimer(payload.requestId, pending, { refresh: true });
        }
      }
      armOtaWatchdog(payload.requestId, pending, true);
      try { pending.onProgress?.(payload.progress); } catch (error) {
        logger.warn?.('[electron] BLE OTA progress handler failed', error);
      }
    });

    ipcMain.on('ble:ota-result', (event, payload) => {
      if (ownedOtaRequest(event, payload)) finishOtaRequest(payload.requestId, payload);
    });

    ipcMain.on('ble:ota-abort-result', (event, payload) => {
      const pending = abortRequests.get(payload?.abortRequestId);
      if (!isCurrentOwner(event.sender, pending) || pending.deviceId !== payload.id
          || pending.requestId !== payload.requestId || pending.sessionId !== payload.sessionId
          || !isOwner(event.sender, payload.id, pending.generation, pending.sessionId)) return;
      const { ok, aborted, committed, code, message } = payload;
      finishAbortRequest(payload.abortRequestId, {
        ok,
        aborted,
        ...(committed !== undefined ? { committed: Boolean(committed) } : {}),
        code,
        message,
      });
    });

    ipcMain.on('ble:property', (event, payload) => {
      if (!payload?.id || !payload?.key || !isOwner(event.sender, payload.id, payload.generation, payload.sessionId)) return;
      getDeviceService().handleTransportProperty(
        payload.id,
        payload.key,
        payload.value,
        'ble',
        { sessionId: payload.sessionId },
      );
    });

    ipcMain.on('ble:message', (event, payload) => {
      if (!payload?.id || !payload?.message || !isOwner(event.sender, payload.id, payload.generation, payload.sessionId)) return;
      getDeviceService().handleTransportMessage(payload.id, payload.message, 'ble', { sessionId: payload.sessionId });
    });

    ipcMain.on('ble:disconnected', (event, payload) => {
      if (!payload?.id || !isOwner(event.sender, payload.id, payload.generation, payload.sessionId)) return;
      const owner = deviceOwners.get(payload.id);
      deviceOwners.delete(payload.id);
      rejectPendingSessionRequests(payload.id, owner.sessionId, {
        expectedReboot: payload.expectedReboot === true,
        otaFailure: payload.otaFailure || null,
      });
      getDeviceService().disconnectTransportDevice(payload.id, 'ble', {
        sessionId: owner.sessionId,
        adapter: owner.adapter,
      });
    });

    ipcMain.on('ble:command-queued', (event, payload) => {
      const pending = commandRequests.get(payload?.requestId);
      if (!isCurrentOwner(event.sender, pending) || pending.deviceId !== payload?.id
          || pending.sessionId !== payload?.sessionId
          || !isOwner(event.sender, pending.deviceId, pending.generation, pending.sessionId)) return;
      if (pending.started) return;
      const queueGuardMs = Number.isFinite(pending.queueTimeoutMs) && pending.queueTimeoutMs > 0
        ? pending.queueTimeoutMs + Math.min(2000, Math.max(20, Math.floor(pending.queueTimeoutMs * 0.25)))
        : pending.execTimeoutMs;
      armCommandTimer(pending, Math.max(pending.execTimeoutMs, queueGuardMs));
    });

    ipcMain.on('ble:command-started', (event, payload) => {
      const pending = commandRequests.get(payload?.requestId);
      if (!isCurrentOwner(event.sender, pending) || pending.deviceId !== payload?.id
          || pending.sessionId !== payload?.sessionId
          || !isOwner(event.sender, pending.deviceId, pending.generation, pending.sessionId)) return;
      pending.started = true;
      armCommandTimer(pending, pending.execTimeoutMs);
    });

    ipcMain.on('ble:command-error', (event, payload) => {
      if (!payload?.id || !isOwner(event.sender, payload.id, payload.generation, payload.sessionId)) return;
      const pending = commandRequests.get(payload.requestId);
      if (isCurrentOwner(event.sender, pending) && pending.deviceId === payload.id && pending.sessionId === payload.sessionId) {
        finishCommandRequest(payload.requestId, {
          ok: false,
          code: payload.code,
          error: payload.error,
        });
      }
      logger.warn?.('[electron] BLE command failed', payload);
    });

    ipcMain.on('ble:command-result', (event, payload) => {
      const pending = commandRequests.get(payload?.requestId);
      if (!isCurrentOwner(event.sender, pending) || pending.deviceId !== payload?.id
          || pending.sessionId !== payload?.sessionId
          || !isOwner(event.sender, pending.deviceId, pending.generation, pending.sessionId)) return;
      if (payload.ok !== true) logger.warn?.('[electron] BLE command failed', payload);
      finishCommandRequest(payload.requestId, payload);
    });

    ipcMain.on('ble:disconnect-all-complete', (event, payload) => {
      const pending = disconnectRequests.get(payload?.requestId);
      if (!isCurrentOwner(event.sender, pending)) return;
      finishDisconnectRequest(payload.requestId, {
        ok: payload.ok === true,
        ...(payload.safeStopConfirmed !== undefined ? { safeStopConfirmed: payload.safeStopConfirmed === true } : {}),
        ...(payload.linkClosed !== undefined ? { linkClosed: payload.linkClosed === true } : {}),
        ...(payload.safeStopTimedOut ? { safeStopTimedOut: true } : {}),
        ...(payload.closeTimedOut ? { closeTimedOut: true } : {}),
        ...(payload.forcedDisconnect ? { forcedDisconnect: true } : {}),
        ...(Array.isArray(payload.unconfirmedDeviceIds) && payload.unconfirmedDeviceIds.length
          ? { unconfirmedDeviceIds: payload.unconfirmedDeviceIds }
          : {}),
      });
    });
  }

  function requestDisconnectAll(window, { timeoutMs = 3000 } = {}) {
    const contents = window?.webContents;
    if (!contents || contents.isDestroyed() || !ownerGenerations.has(contents.id)) {
      return Promise.resolve({ ok: true, alreadyDisconnected: true, safeStopConfirmed: true, linkClosed: true });
    }

    const requestId = `ble-disconnect-${Date.now()}-${++disconnectRequestSequence}`;
    const reserveMs = timeoutMs > 500 ? 250 : Math.floor(timeoutMs * 0.2);
    const rendererTimeoutMs = Math.max(1, Math.min(timeoutMs, timeoutMs - reserveMs));
    const deadlineAt = Date.now() + rendererTimeoutMs;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishDisconnectRequest(requestId, {
          ok: false,
          safeStopConfirmed: false,
          linkClosed: false,
          timedOut: true,
        });
      }, timeoutMs);
      disconnectRequests.set(requestId, { ...ownerFor(contents), resolve, timer });
      try {
        contents.send('ble:disconnect-all', { requestId, timeoutMs: rendererTimeoutMs, deadlineAt });
      } catch (_) {
        finishDisconnectRequest(requestId, {
          ok: false,
          safeStopConfirmed: false,
          linkClosed: false,
          rendererDestroyed: true,
        });
      }
    });
  }

  function attachWindow(window) {
    const contents = window.webContents;
    const ownerId = contents.id;
    ownerGenerations.set(ownerId, 1);
    contents.on('select-bluetooth-device', (event, devices, callback) => {
      const purpose = scanPurposes.get(ownerId)?.purpose;
      if (!purpose) return;
      event.preventDefault();
      let selection = selections.get(contents.id);
      if (!selection) {
        selection = { callback, candidates: new Map() };
        selections.set(contents.id, selection);
      } else {
        selection.callback = callback;
      }

      for (const device of devices || []) {
        const name = String(device.deviceName || '');
        if (purpose === 'blufi' && !name.toUpperCase().includes('BLUFI')) continue;
        selection.candidates.set(device.deviceId, {
          id: device.deviceId,
          name: name || 'UnderSilicon',
        });
      }
      contents.send('ble:scan-results', [...selection.candidates.values()]);
    });

    const cleanup = (code, error) => {
      try { clearScan(ownerId); } catch (_) {}
      for (const [requestId, pending] of otaRequests) {
        if (pending.ownerId === ownerId) {
          finishOtaRequest(requestId, { code, error });
        }
      }
      for (const [abortRequestId, pending] of abortRequests) {
        if (pending.ownerId === ownerId) {
          finishAbortRequest(abortRequestId, { ok: false, aborted: false, code, message: error });
        }
      }
      for (const [requestId, pending] of [...disconnectRequests.entries()]) {
        if (pending.ownerId === ownerId) {
          finishDisconnectRequest(requestId, {
            ok: false,
            safeStopConfirmed: false,
            linkClosed: false,
            code,
            ...(code === 'BLE_RENDERER_DESTROYED' && { rendererDestroyed: true }),
          });
        }
      }
      for (const [requestId, pending] of [...commandRequests.entries()]) {
        if (pending.ownerId === ownerId) {
          finishCommandRequest(requestId, {
            ok: false,
            code,
            error,
          }, { skipDrain: true });
        }
      }
      for (const [deviceId, owner] of deviceOwners) {
        if (owner.ownerId !== ownerId) continue;
        deviceOwners.delete(deviceId);
        getDeviceService().disconnectTransportDevice(deviceId, 'ble', {
          sessionId: owner.sessionId,
          adapter: owner.adapter,
        });
      }
    };
    const nextGeneration = () => ownerGenerations.set(ownerId, ownerGenerations.get(ownerId) + 1);
    contents.on('did-start-navigation', (event, _url, isInPlace, isMainFrame) => {
      if ((event?.isMainFrame ?? isMainFrame) && !(event?.isSameDocument ?? event?.isInPlace ?? isInPlace)) {
        nextGeneration();
        cleanup('BLE_RENDERER_NAVIGATED', 'BLE renderer navigated');
      }
    });
    contents.on('render-process-gone', () => {
      nextGeneration();
      cleanup('BLE_RENDERER_DESTROYED', 'BLE renderer was destroyed');
    });
    contents.on('destroyed', () => {
      ownerGenerations.delete(ownerId);
      cleanup('BLE_RENDERER_DESTROYED', 'BLE renderer was destroyed');
    });
  }

  return { registerHandlers, attachWindow, requestDisconnectAll, hasActiveScan: (id) => scanPurposes.has(id) };
}

module.exports = { createBleMainIntegration };
