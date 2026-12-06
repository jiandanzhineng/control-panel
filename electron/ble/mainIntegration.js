const { bleOtaError } = require('./bleOtaClient');

function createBleMainIntegration({
  ipcMain, getDeviceService, logger = console,
  otaStartTimeoutMs = 20000, otaStallTimeoutMs = 45000, abortTimeoutMs = 4000,
}) {
  const selections = new Map();
  const scanPurposes = new Map();
  const ownerGenerations = new Map();
  const deviceOwners = new Map();
  const commandRequests = new Map();
  const disconnectRequests = new Map();
  const otaRequests = new Map();
  const abortRequests = new Map();
  let commandRequestSequence = 0;
  let disconnectRequestSequence = 0;
  let otaRequestSequence = 0;
  let abortRequestSequence = 0;
  let scanSequence = 0;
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

  function isOwner(sender, deviceId, generation) {
    const owner = deviceOwners.get(deviceId);
    return isCurrentOwner(sender, owner) && owner.generation === generation;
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

  function finishCommandRequest(requestId, result) {
    const pending = commandRequests.get(requestId);
    if (!pending) return;
    commandRequests.delete(requestId);
    clearTimeout(pending.timer);
    if (result?.ok === true) {
      pending.resolve({ ok: true });
      return;
    }
    const error = new Error(result?.error || 'BLE command failed');
    error.code = result?.code || 'BLE_COMMAND_FAILED';
    pending.reject(error);
  }

  function sendCommand(sender, deviceId, generation, message, { timeoutMs = 8000 } = {}) {
    if (sender.isDestroyed()) {
      return Promise.reject(new Error(`BLE renderer is unavailable: ${deviceId}`));
    }
    if (!isOwner(sender, deviceId, generation)) {
      return Promise.reject(bleOtaError('BLE_DEVICE_NOT_CONNECTED', 'BLE device is not connected'));
    }
    const requestId = `ble-command-${Date.now()}-${++commandRequestSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finishCommandRequest(requestId, {
          ok: false,
          code: 'BLE_COMMAND_TIMEOUT',
          error: 'BLE command execution timed out',
        });
      }, timeoutMs);
      commandRequests.set(requestId, {
        ...ownerFor(sender),
        deviceId,
        resolve,
        reject,
        timer,
      });
      try {
        sender.send('ble:command', { id: deviceId, message, requestId });
      } catch (error) {
        finishCommandRequest(requestId, { code: error.code, error: error.message });
      }
    });
  }

  function finishOtaRequest(requestId, { ok, result, code, error }) {
    const pending = otaRequests.get(requestId);
    if (!pending) return;
    otaRequests.delete(requestId);
    clearTimeout(pending.timer);
    if (ok === true) pending.resolve(result);
    else pending.reject(bleOtaError(code || 'BLE_OTA_FAILED', error || 'BLE OTA failed'));
  }

  function armOtaWatchdog(requestId, pending, hasProgress) {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      finishOtaRequest(requestId, {
        code: hasProgress ? 'BLE_OTA_TIMEOUT' : 'BLE_OTA_START_TIMEOUT',
        error: hasProgress ? '等待蓝牙升级进度超时' : '等待蓝牙升级启动超时',
      });
      if (!pending.sender.isDestroyed() && isOwner(pending.sender, pending.deviceId, pending.generation)) {
        try { pending.sender.send('ble:ota-abort', { id: pending.deviceId, requestId }); } catch (_) {}
      }
    }, hasProgress ? otaStallTimeoutMs : otaStartTimeoutMs);
  }

  function startBleOta(sender, deviceId, generation, payload, onProgress) {
    if (sender.isDestroyed()) {
      return Promise.reject(bleOtaError('BLE_RENDERER_DESTROYED', 'BLE renderer was destroyed'));
    }
    if (!isOwner(sender, deviceId, generation)) {
      return Promise.reject(bleOtaError('BLE_DEVICE_NOT_CONNECTED', 'BLE device is not connected'));
    }
    const requestId = `ble-ota-${++otaRequestSequence}`;
    return new Promise((resolve, reject) => {
      const pending = { ...ownerFor(sender), sender, deviceId, resolve, reject, onProgress };
      otaRequests.set(requestId, pending);
      armOtaWatchdog(requestId, pending, false);
      try {
        sender.send('ble:ota-start', { id: deviceId, requestId, payload });
      } catch (error) {
        finishOtaRequest(requestId, { code: error.code, error: error.message });
      }
    });
  }

  function ownedOtaRequest(event, payload) {
    const pending = otaRequests.get(payload?.requestId);
    if (isCurrentOwner(event.sender, pending) && pending.deviceId === payload?.id) return pending;
    return null;
  }

  function abortBleOta(sender, deviceId, generation, requestId) {
    const matches = (pending) => isCurrentOwner(sender, pending) && pending.deviceId === deviceId;
    if (requestId == null) {
      for (const [id, pending] of otaRequests) if (matches(pending)) requestId = id;
    }
    if (sender.isDestroyed() || !isOwner(sender, deviceId, generation) || !matches(otaRequests.get(requestId))) {
      return Promise.resolve({ ok: true, aborted: false });
    }
    const abortRequestId = `ble-ota-abort-${++abortRequestSequence}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishAbortRequest(abortRequestId, { ok: false, aborted: false, code: 'BLE_OTA_ABORT_TIMEOUT' });
      }, abortTimeoutMs);
      abortRequests.set(abortRequestId, { ...ownerFor(sender), deviceId, requestId, resolve, timer });
      try {
        sender.send('ble:ota-abort', { id: deviceId, requestId, abortRequestId });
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
      deviceOwners.set(metadata.id, ownerFor(sender));
      return getDeviceService().connectTransportDevice(metadata, {
        kind: 'ble',
        otaSupported: metadata.otaSupported,
        send(message) {
          return sendCommand(sender, metadata.id, generation, message);
        },
        startBleOta(payload, onProgress) {
          return startBleOta(sender, metadata.id, generation, payload, onProgress);
        },
        abortBleOta(requestId) {
          return abortBleOta(sender, metadata.id, generation, requestId);
        },
      });
    });

    ipcMain.on('ble:ota-progress', (event, payload) => {
      const pending = ownedOtaRequest(event, payload);
      if (!pending || !payload.progress || typeof payload.progress.stage !== 'string') return;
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
          || pending.requestId !== payload.requestId || !isOwner(event.sender, payload.id, pending.generation)) return;
      const { ok, aborted, committed, code, message } = payload;
      finishAbortRequest(payload.abortRequestId, { ok, aborted, ...(committed && { committed }), code, message });
    });

    ipcMain.on('ble:property', (event, payload) => {
      if (!payload?.id || !payload?.key || !isOwner(event.sender, payload.id, payload.generation)) return;
      getDeviceService().handleTransportProperty(
        payload.id,
        payload.key,
        payload.value,
        'ble',
      );
    });

    ipcMain.on('ble:message', (event, payload) => {
      if (!payload?.id || !payload?.message || !isOwner(event.sender, payload.id, payload.generation)) return;
      getDeviceService().handleTransportMessage(payload.id, payload.message, 'ble');
    });

    ipcMain.on('ble:disconnected', (event, payload) => {
      if (!payload?.id || !isOwner(event.sender, payload.id, payload.generation)) return;
      deviceOwners.delete(payload.id);
      for (const [abortRequestId, pending] of abortRequests) {
        if (isCurrentOwner(event.sender, pending) && pending.deviceId === payload.id) {
          finishAbortRequest(abortRequestId, {
            ok: true, aborted: payload.expectedReboot !== true,
            ...(payload.expectedReboot && { code: 'BLE_OTA_CANNOT_ABORT_FINISHING' }),
          });
        }
      }
      for (const [requestId, pending] of commandRequests) {
        if (isCurrentOwner(event.sender, pending) && pending.deviceId === payload.id) {
          finishCommandRequest(requestId, { code: 'BLE_DEVICE_NOT_CONNECTED', error: 'BLE device disconnected' });
        }
      }
      if (payload.expectedReboot !== true) {
        for (const [requestId, pending] of otaRequests) {
          if (isCurrentOwner(event.sender, pending) && pending.deviceId === payload.id) {
            finishOtaRequest(requestId, { code: 'BLE_OTA_DISCONNECTED', error: '设备在蓝牙升级过程中断开连接' });
          }
        }
      }
      getDeviceService().disconnectTransportDevice(payload.id, 'ble');
    });

    ipcMain.on('ble:command-error', (event, payload) => {
      if (!payload?.id || !isOwner(event.sender, payload.id, payload.generation)) return;
      const pending = commandRequests.get(payload.requestId);
      if (isCurrentOwner(event.sender, pending) && pending.deviceId === payload.id) finishCommandRequest(payload.requestId, {
        ok: false,
        code: payload.code,
        error: payload.error,
      });
      logger.warn?.('[electron] BLE command failed', payload);
    });

    ipcMain.on('ble:command-result', (event, payload) => {
      const pending = commandRequests.get(payload?.requestId);
      if (!isCurrentOwner(event.sender, pending) || pending.deviceId !== payload?.id
          || !isOwner(event.sender, pending.deviceId, pending.generation)) return;
      if (payload.ok !== true) logger.warn?.('[electron] BLE command failed', payload);
      finishCommandRequest(payload.requestId, payload);
    });

    ipcMain.on('ble:disconnect-all-complete', (event, payload) => {
      const pending = disconnectRequests.get(payload?.requestId);
      if (!isCurrentOwner(event.sender, pending)) return;
      finishDisconnectRequest(payload.requestId, { ok: payload.ok === true });
    });
  }

  function requestDisconnectAll(window, { timeoutMs = 3000 } = {}) {
    const contents = window?.webContents;
    if (!contents || contents.isDestroyed() || !ownerGenerations.has(contents.id)) {
      return Promise.resolve({ ok: true, alreadyDisconnected: true });
    }

    const requestId = `ble-disconnect-${Date.now()}-${++disconnectRequestSequence}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishDisconnectRequest(requestId, { ok: false, timedOut: true });
      }, timeoutMs);
      disconnectRequests.set(requestId, { ...ownerFor(contents), resolve, timer });
      try {
        contents.send('ble:disconnect-all', { requestId });
      } catch (_) {
        finishDisconnectRequest(requestId, { ok: false, rendererDestroyed: true });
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
            ok: false, code, ...(code === 'BLE_RENDERER_DESTROYED' && { rendererDestroyed: true }),
          });
        }
      }
      for (const [requestId, pending] of [...commandRequests.entries()]) {
        if (pending.ownerId === ownerId) {
          finishCommandRequest(requestId, {
            ok: false,
            code,
            error,
          });
        }
      }
      for (const [deviceId, owner] of deviceOwners) {
        if (owner.ownerId !== ownerId) continue;
        deviceOwners.delete(deviceId);
        getDeviceService().disconnectTransportDevice(deviceId, 'ble');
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
