const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const deviceConnections = require('./deviceConnectionService');
const logService = require('./logService');
const manifestService = require('./firmwareManifestService');

const {
  createServiceError,
  fetchLatestManifest,
  toFirmwareInfo,
  findAppFirmware,
  isUpdateAvailable,
  compareVersions,
  isValidVersion,
  extractBuildMetadata,
} = manifestService;

const otaStatusMap = new Map();
const activeRemoteOtas = new Map();
const activeFinishObservers = new Map();
const pendingRebootConfirmations = new Map();
const MQTT_OTA_LOCK_TIMEOUT_MS = 120000;
const DEFAULT_REBOOT_CONFIRM_TIMEOUT_MS = 90000;
const BLE_OTA_ABORT_TIMEOUT_MS = 4000;
const MAX_BLE_FIRMWARE_BYTES = 4 * 1024 * 1024;
const THIRD_PARTY_TRANSPORTS = new Set(['brand', 'brandBle', 'remote']);
const OTA_TRANSPORTS = new Set(['mqtt', 'ble', 'serial']);
const ACTIVE_OTA_STATUSES = new Set(['requested', 'start', 'downloading', 'awaiting_reboot']);
const deflate = promisify(zlib.deflate);
const statusHandlers = new Map();
const bleJobs = new Map();
const bleQueue = [];
const bleIdleWaiters = new Set();
let activeBleJob = null;
let rebootConfirmTimeoutMs = DEFAULT_REBOOT_CONFIRM_TIMEOUT_MS;
let firmwareBinaryFetcher = defaultBinaryFetcher;

function checkFirmwareSize(size, maxBytes, expectedSizeBytes, exact = true) {
  if (size > maxBytes) throw createServiceError('FIRMWARE_TOO_LARGE', '固件超过蓝牙升级大小上限', 413);
  if (expectedSizeBytes != null && (exact ? size !== Number(expectedSizeBytes) : size > Number(expectedSizeBytes))) {
    throw createServiceError('FIRMWARE_SIZE_MISMATCH', '固件大小与清单不符', 422);
  }
}

async function defaultBinaryFetcher(url, { signal, maxBytes = MAX_BLE_FIRMWARE_BYTES, expectedSizeBytes }) {
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) });
  if (!res.ok) throw new Error(`固件下载失败: HTTP ${res.status}`);
  const contentLength = res.headers?.get('content-length');
  try {
    if (contentLength != null) checkFirmwareSize(Number(contentLength), maxBytes, expectedSizeBytes);
  } catch (error) {
    void Promise.resolve(res.body?.cancel?.()).catch(() => {});
    throw error;
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const raw = Buffer.from(await res.arrayBuffer());
    checkFirmwareSize(raw.length, maxBytes, expectedSizeBytes);
    return raw;
  }
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      checkFirmwareSize(received, maxBytes, expectedSizeBytes, false);
      chunks.push(value);
    }
    checkFirmwareSize(received, maxBytes, expectedSizeBytes);
    return Buffer.concat(chunks, received);
  } catch (error) {
    void Promise.resolve(reader.cancel()).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function getLatestFirmwareForDevice(device) {
  const manifest = await fetchLatestManifest();
  return getLatestFirmwareFromManifest(device, manifest);
}

async function getLatestFirmwareForDevices(devices = []) {
  const manifest = await fetchLatestManifest();
  return devices.map((device) => getLatestFirmwareFromManifest(device, manifest));
}

function getLatestFirmwareFromManifest(device, manifest) {
  const currentVersion = getCurrentVersion(device);
  const firmwareEntry = isThirdPartyDevice(device) ? null : findAppFirmware(manifest, device.type);
  const firmware = toFirmwareInfo(firmwareEntry);
  const latestVersion = manifest.latest_version || null;

  return {
    supported: !!firmware,
    currentVersion,
    latestVersion,
    updateAvailable: !!firmware && isUpdateAvailable(currentVersion, latestVersion),
    manifestGeneratedAt: manifest.generated_at || null,
    commit: manifest.commit || null,
    firmware,
  };
}

function getKnownTransports(device) {
  const runtime = deviceConnections.getDeviceConnections(device?.id);
  return [...runtime.connections, ...(device?.connections || [])]
    .map((connection) => connection.type).filter(Boolean);
}

function getResolvedTransport(device) {
  const runtime = deviceConnections.getDeviceConnections(device?.id);
  const transport = runtime.controlConnection || device?.controlConnection || device?.connectionType;
  if (transport) return transport;
  const known = getKnownTransports(device);
  return known.length && known.every((type) => THIRD_PARTY_TRANSPORTS.has(type)) ? known[0] : null;
}

function isThirdPartyDevice(device, transport = getResolvedTransport(device)) {
  if (THIRD_PARTY_TRANSPORTS.has(transport)) return true;
  const known = getKnownTransports(device);
  return known.length > 0 && known.every((type) => THIRD_PARTY_TRANSPORTS.has(type));
}

function checkUpdateTransport(device) {
  const transport = getResolvedTransport(device);
  if (isThirdPartyDevice(device, transport) || !OTA_TRANSPORTS.has(transport)) {
    throw createServiceError('FIRMWARE_TRANSPORT_UNSUPPORTED', '当前设备控制通道不支持固件升级', 409);
  }
  return transport;
}

function isRemoteOtaActive(deviceId) {
  const job = activeRemoteOtas.get(deviceId);
  if (!job) return false;
  if (Date.now() - job.updatedAt < MQTT_OTA_LOCK_TIMEOUT_MS) return true;
  activeRemoteOtas.delete(deviceId);
  return false;
}

function getActiveOtaTransport(deviceId) {
  if (bleJobs.has(deviceId) || pendingRebootConfirmations.has(deviceId)) return 'ble';
  return isRemoteOtaActive(deviceId) ? activeRemoteOtas.get(deviceId).transport : null;
}

function hasActiveOta(deviceId) {
  return getActiveOtaTransport(deviceId) !== null;
}

function hasAnyActiveOta() {
  return bleJobs.size > 0 || pendingRebootConfirmations.size > 0
    || [...activeRemoteOtas.keys()].some(isRemoteOtaActive);
}

function checkOtaAvailable(deviceId) {
  if (hasActiveOta(deviceId)) {
    throw createServiceError('OTA_ALREADY_IN_PROGRESS', '该设备正在进行固件升级', 409);
  }
}

function getCurrentVersion(device) {
  const control = deviceConnections.getControlConnection(device?.id);
  const value = (control?.type === 'ble' && control.firmwareVersion) || device?.data?.ver;
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

async function updateDeviceToLatest(device, options = {}) {
  if (isThirdPartyDevice(device)) checkUpdateTransport(device);
  if (!device.connected) {
    throw createServiceError('DEVICE_OFFLINE', '设备离线，无法下发 OTA 指令', 409);
  }
  checkOtaAvailable(device.id);
  const manifest = await fetchLatestManifest();
  await require('./consoleHandoff').prepare({ firmware: true });
  return updateDeviceToLatestFromManifest(device, manifest, options);
}

async function updateDevicesToLatest(devices = [], options = {}) {
  const manifest = await fetchLatestManifest();
  await require('./consoleHandoff').prepare({ firmware: true });
  const results = devices.map((device) => {
    try {
      const result = updateDeviceToLatestFromManifest(device, manifest, options);
      return {
        deviceId: device.id,
        ok: true,
        skipped: false,
        failed: false,
        status: result.status,
        firmware: result.firmware,
        topic: result.topic,
        message: result.message,
      };
    } catch (error) {
      return {
        deviceId: device.id,
        ok: false,
        skipped: isSkippableUpdateError(error),
        failed: !isSkippableUpdateError(error),
        error: {
          code: error.code || 'FIRMWARE_UPDATE_FAILED',
          message: error.message || String(error),
          status: error.status || 500,
        },
      };
    }
  });

  return {
    ok: true,
    requestedCount: results.filter((item) => item.ok).length,
    skippedCount: results.filter((item) => item.skipped).length,
    failedCount: results.filter((item) => item.failed).length,
    results,
  };
}

async function blinkLatestDevices(devices = [], publisher) {
  const manifest = await fetchLatestManifest();
  const results = devices.map((device) => {
    const latest = getLatestFirmwareFromManifest(device, manifest);

    if (!device.connected) {
      return makeBlinkSkippedResult(device.id, 'DEVICE_OFFLINE', '设备离线，无法下发指示灯闪烁');
    }
    if (!latest.supported) {
      return makeBlinkSkippedResult(device.id, 'FIRMWARE_NOT_SUPPORTED', `设备类型 ${device.type} 暂无 OTA 应用固件`);
    }
    if (!latest.currentVersion) {
      return makeBlinkSkippedResult(device.id, 'FIRMWARE_VERSION_UNKNOWN', '当前固件版本未知，无法确认是否最新');
    }
    if (latest.updateAvailable) {
      return makeBlinkSkippedResult(device.id, 'FIRMWARE_UPDATE_AVAILABLE', '当前设备不是最新固件版本');
    }

    try {
      const publishResult = publisher(device.id, 'blink');
      return {
        deviceId: device.id,
        ok: true,
        skipped: false,
        failed: false,
        firmware: latest,
        topic: publishResult?.topic || `/drecv/${device.id}`,
        message: publishResult?.message || { method: 'action', action: 'blink' },
      };
    } catch (error) {
      return {
        deviceId: device.id,
        ok: false,
        skipped: false,
        failed: true,
        firmware: latest,
        error: {
          code: 'DEVICE_ACTION_PUBLISH_FAILED',
          message: error?.message || '指示灯闪烁指令下发失败',
          status: 500,
        },
      };
    }
  });

  return {
    ok: true,
    requestedCount: results.filter((item) => item.ok).length,
    skippedCount: results.filter((item) => item.skipped).length,
    failedCount: results.filter((item) => item.failed).length,
    results,
  };
}

function makeBlinkSkippedResult(deviceId, code, message) {
  return {
    deviceId,
    ok: false,
    skipped: true,
    failed: false,
    error: {
      code,
      message,
      status: 409,
    },
  };
}

function updateDeviceToLatestFromManifest(device, manifest, options = {}) {
  if (isThirdPartyDevice(device)) checkUpdateTransport(device);
  if (!device.connected) {
    throw createServiceError('DEVICE_OFFLINE', '设备离线，无法下发 OTA 指令', 409);
  }
  checkOtaAvailable(device.id);
  const controlConnection = checkUpdateTransport(device);
  const latest = getLatestFirmwareFromManifest(device, manifest);
  if (!latest.supported || !latest.firmware) {
    throw createServiceError('FIRMWARE_NOT_SUPPORTED', `设备类型 ${device.type} 暂无 OTA 应用固件`, 404);
  }

  if (!options.force && latest.currentVersion && !latest.updateAvailable) {
    throw createServiceError('ALREADY_LATEST', '当前设备已是最新固件版本', 409);
  }

  if (controlConnection === 'ble') return queueBleOta(device, latest, options);

  const message = {
    method: 'ota_update',
    url: latest.firmware.url,
  };

  const context = {
    firmwareVersion: latest.latestVersion,
    filename: latest.firmware.filename,
    url: latest.firmware.url,
    sourceTransport: controlConnection,
  };
  const startedAt = Date.now();
  const job = { transport: controlConnection, startedAt, updatedAt: startedAt, context };
  activeRemoteOtas.set(device.id, job);
  const previous = otaStatusMap.get(device.id);
  try {
    const { result } = deviceConnections.send(device.id, message);
    Promise.resolve(result).catch((error) => {
      if (activeRemoteOtas.get(device.id) !== job) return;
      recordOtaStatus(device.id, { status: 'failed', msg: error?.message || 'OTA 指令下发失败' }, context);
    });
  } catch (error) {
    if (activeRemoteOtas.get(device.id) === job) activeRemoteOtas.delete(device.id);
    throw createServiceError('OTA_PUBLISH_FAILED', error?.message || 'OTA 指令下发失败', 500);
  }
  const status = otaStatusMap.get(device.id) !== previous ? getOtaStatus(device.id) : recordOtaStatus(device.id, {
    status: 'requested', progress: 0, msg: 'OTA 指令已下发',
  }, context);

  return {
    ok: true,
    ...(controlConnection === 'mqtt' ? { topic: `/drecv/${device.id}` } : {}),
    connectionType: controlConnection,
    transport: controlConnection,
    message,
    firmware: latest.firmware,
    status,
  };
}

function queueBleOta(device, latest, options = {}) {
  const connection = deviceConnections.getControlConnection(device.id);
  if (connection?.metadata?.otaSupported === false || connection?.adapter?.otaSupported === false
      || device.otaSupported === false || device.connections?.find((item) => item.type === 'ble')?.otaSupported === false
      || typeof connection?.adapter?.startBleOta !== 'function') {
    throw createServiceError(
      'BLE_OTA_NOT_SUPPORTED', '当前设备固件不支持蓝牙升级，请先通过 Wi-Fi 或有线烧录升级到新版固件', 409,
    );
  }

  const { firmware, latestVersion, currentVersion } = latest;
  const previousVersion = currentVersion || getCurrentVersion(device) || null;
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  const job = {
    id: device.id,
    connection,
    firmware,
    abortController: new AbortController(),
    context: { firmwareVersion: latestVersion, filename: firmware.filename, url: firmware.url },
    previousVersion,
    previousBuildMetadata: extractBuildMetadata(previousVersion),
    force: Boolean(options.force),
    settled,
    settle,
    finishing: false,
  };
  bleJobs.set(job.id, job);
  bleQueue.push(job);
  const status = writeBleStatus(job, { status: 'requested', stage: 'queued', progress: 0, msg: '蓝牙升级已排队' });
  queueMicrotask(drainBleQueue);
  return { ok: true, connectionType: 'ble', transport: 'ble', firmware, status };
}

function writeBleStatus(job, payload, extraContext = null) {
  if (bleJobs.get(job.id) !== job) return;
  job.stage = payload.stage || payload.status;
  if (job.stage === 'verifying') job.finishing = true;
  return recordOtaStatus(
    job.id,
    { ...payload, transport: 'ble' },
    { ...job.context, ...(extraContext || {}), bleJob: job },
  );
}

function formatBleOtaFailureMessage(error) {
  if (error?.code === 'BLE_OTA_DEVICE_MISMATCH') {
    return error.message || '待刷固件机型与当前设备不匹配，设备已拒绝升级';
  }
  return error?.message || '蓝牙升级失败';
}

async function drainBleQueue() {
  if (activeBleJob) return;
  while (bleQueue.length) {
    const job = bleQueue.shift();
    activeBleJob = job;
    try {
      await runBleJob(job);
    } catch (error) {
      writeBleStatus(job, {
        status: 'failed', code: error?.code, progress: getOtaStatus(job.id).progress,
        msg: formatBleOtaFailureMessage(error),
      });
    } finally {
      if (bleJobs.get(job.id) === job) bleJobs.delete(job.id);
      if (activeFinishObservers.get(job.id)?.job === job) activeFinishObservers.delete(job.id);
      activeBleJob = null;
      job.settle(getOtaStatus(job.id));
    }
  }
  for (const resolve of bleIdleWaiters) resolve();
  bleIdleWaiters.clear();
}

function fetchBleBinary(url, signal, expectedSizeBytes) {
  // Release the queue immediately on cancellation even if an injected fetcher
  // cannot cancel its I/O. The cancelled download can never start GATT writes.
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => firmwareBinaryFetcher(url, { signal, maxBytes: MAX_BLE_FIRMWARE_BYTES, expectedSizeBytes }))
      .then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function clearPendingReboot(deviceId) {
  const existing = pendingRebootConfirmations.get(deviceId);
  if (!existing) return null;
  clearTimeout(existing.timer);
  pendingRebootConfirmations.delete(deviceId);
  return existing;
}

const linkSeq = record => record?.linkConnectionSeq ?? record?.connectionSeq;

function snapshotDeviceConnections(deviceId) {
  const map = new Map();
  for (const record of deviceConnections.listConnectionRecords(deviceId)) {
    map.set(record.type, {
      record,
      sessionId: record.sessionId ?? null,
      connectionSeq: linkSeq(record) ?? 0,
    });
  }
  return map;
}

function isSameBleSession(target, { connectionType, sessionId, connection }) {
  if (connectionType !== 'ble') return false;
  if (target.previousSessionId != null && sessionId != null && sessionId === target.previousSessionId) return true;
  if (connection && target.previousConnection && connection === target.previousConnection) return true;
  if (
    linkSeq(connection) != null
    && target.previousConnectionSeq != null
    && linkSeq(connection) === target.previousConnectionSeq
  ) {
    return true;
  }
  return false;
}

function isOldBleStillActive(target) {
  return !target.oldBleDisconnected
    && deviceConnections.listConnectionRecords(target.deviceId).includes(target.previousConnection);
}

function beginFinishObserver(job) {
  const previousSessionId = job.connection?.sessionId ?? job.connection?.metadata?.sessionId ?? null;
  const previousConnectionSeq = linkSeq(job.connection) ?? null;
  const baselineConnectionSeq = deviceConnections.getConnectionSequence?.() ?? 0;
  const oldBleDisconnected = !deviceConnections.listConnectionRecords(job.id).includes(job.connection);
  const observer = {
    job,
    deviceId: job.id,
    previousConnection: job.connection,
    previousSessionId,
    previousConnectionSeq,
    baselineConnectionSeq,
    postDisconnectConnectionSeq: oldBleDisconnected ? baselineConnectionSeq : null,
    finishPhaseEntered: false,
    oldBleDisconnected,
    preFinishTransports: snapshotDeviceConnections(job.id),
    bufferedEvents: [],
  };
  activeFinishObservers.set(job.id, observer);
  return observer;
}

function markFinishPhaseStarted(job) {
  const observer = activeFinishObservers.get(job.id);
  if (!observer || observer.job !== job || observer.finishPhaseEntered) return;
  observer.finishPhaseEntered = true;
  observer.baselineConnectionSeq = deviceConnections.getConnectionSequence?.() ?? observer.baselineConnectionSeq;
  observer.preFinishTransports = snapshotDeviceConnections(job.id);
  const disconnectedNow = observer.oldBleDisconnected
    || !deviceConnections.listConnectionRecords(job.id).includes(job.connection);
  if (disconnectedNow) {
    observer.oldBleDisconnected = true;
    if (observer.postDisconnectConnectionSeq == null) {
      observer.postDisconnectConnectionSeq = observer.baselineConnectionSeq;
    }
  }
  observer.bufferedEvents = [];
}

function hasFreshRebootEvidence(pending, info, eventKind, reported) {
  const { connectionType, sessionId = null, connection = null } = info;
  const effectiveConn = connection || deviceConnections.getConnectionRecord?.(pending.deviceId, connectionType) || null;
  const oldBleStillActive = isOldBleStillActive(pending);

  if (connectionType === 'ble') {
    if (isSameBleSession(pending, info)) return false;
    if (Number.isFinite(linkSeq(connection))) {
      return linkSeq(connection) > pending.baselineConnectionSeq;
    }
    if (sessionId != null && sessionId !== pending.previousSessionId) return true;
    if (info.isNewConnection === true || info.freshSession === true || info.bootEvidence === true) return true;
    if (Number.isFinite(linkSeq(effectiveConn))) {
      return linkSeq(effectiveConn) > pending.baselineConnectionSeq;
    }
    return eventKind === 'connected' && !oldBleStillActive;
  }

  // Non-BLE channels (serial/mqtt) cannot settle before the pre-OTA BLE link disconnects,
  // nor from pre-disconnect reports that occurred while the old BLE link was still active.
  if (oldBleStillActive) return false;
  if (info.afterOldBleDisconnect === false) return false;
  if (info.bootEvidence === true || info.freshSession === true) {
    return true;
  }
  const nonBleBaselineSeq = pending.postDisconnectConnectionSeq ?? pending.baselineConnectionSeq;
  if (Number.isFinite(linkSeq(effectiveConn)) && linkSeq(effectiveConn) > nonBleBaselineSeq) {
    return true;
  }
  // Dual-mode devices (Wi-Fi/MQTT + BLE) reconnecting within DEVICE_OFFLINE_TIMEOUT reuse the
  // existing MQTT connection record without incrementing connectionSeq. Once the old BLE session
  // has disconnected, a post-disconnect report whose version explicitly transitions from
  // previousVersion to targetVersion is verifiable reboot confirmation evidence (without mis-flagging
  // stale old-version heartbeats as rollbacks).
  if (
    reported
    && isValidVersion(reported)
    && pending.targetVersion
    && isValidVersion(pending.targetVersion)
    && pending.previousVersion
    && isValidVersion(pending.previousVersion)
    && compareVersions(reported, pending.targetVersion) === 0
    && compareVersions(reported, pending.previousVersion) !== 0
  ) {
    return true;
  }
  if (!effectiveConn && info.isNewConnection === true && !pending.preFinishTransports.has(connectionType)) {
    return true;
  }
  return false;
}

function enterAwaitingReboot(job, result = {}) {
  job.finishing = true;
  clearPendingReboot(job.id);
  const observer = activeFinishObservers.get(job.id)?.job === job
    ? activeFinishObservers.get(job.id)
    : beginFinishObserver(job);
  activeFinishObservers.delete(job.id);

  const doneConfirmed = result.doneConfirmed !== false;
  const commitUncertain = result.commitUncertain === true || !doneConfirmed;
  const committed = !commitUncertain && result.committed !== false;
  const disconnectReason = typeof result.disconnectReason === 'string' && result.disconnectReason
    ? result.disconnectReason
    : null;
  const targetVersion = job.context.firmwareVersion || null;
  const timeoutMs = rebootConfirmTimeoutMs;
  const deadlineAt = new Date(Date.now() + timeoutMs).toISOString();
  const oldBleDisconnected = observer.oldBleDisconnected
    || !deviceConnections.listConnectionRecords(job.id).includes(observer.previousConnection);
  const postDisconnectConnectionSeq = oldBleDisconnected
    ? (observer.postDisconnectConnectionSeq ?? observer.baselineConnectionSeq)
    : null;
  const pending = {
    deviceId: job.id,
    targetVersion,
    previousVersion: job.previousVersion || null,
    previousBuildMetadata: job.previousBuildMetadata || null,
    force: Boolean(job.force),
    previousConnection: observer.previousConnection,
    previousSessionId: observer.previousSessionId,
    previousConnectionSeq: observer.previousConnectionSeq,
    baselineConnectionSeq: observer.baselineConnectionSeq,
    postDisconnectConnectionSeq,
    preFinishTransports: observer.preFinishTransports,
    oldBleDisconnected,
    doneConfirmed,
    committed,
    commitUncertain,
    disconnectReason,
    context: { ...job.context },
    speedKBs: result.speedKBs,
    startedAt: Date.now(),
    deadlineAt,
    timer: null,
  };
  pending.timer = setTimeout(() => {
    if (pendingRebootConfirmations.get(job.id) !== pending) return;
    pendingRebootConfirmations.delete(job.id);
    recordOtaStatus(job.id, {
      status: 'failed',
      stage: 'failed',
      progress: 99,
      transport: 'ble',
      doneConfirmed: pending.doneConfirmed,
      committed: pending.committed,
      commitUncertain: pending.commitUncertain,
      ...(pending.disconnectReason ? { disconnectReason: pending.disconnectReason } : {}),
      versionConfirmed: false,
      code: pending.doneConfirmed ? 'BLE_OTA_REBOOT_UNCONFIRMED' : 'BLE_OTA_REBOOT_TIMEOUT',
      msg: pending.doneConfirmed
        ? '固件已提交重启，但等待设备重连确认新版本超时，请重连设备查看当前版本'
        : '已发送提交指令后连接断开，提交状态待确认且等待重启确认超时，请重连设备检查当前版本',
    }, { ...pending.context, pendingReboot: pending });
  }, timeoutMs);
  pending.timer.unref?.();
  pendingRebootConfirmations.set(job.id, pending);

  writeBleStatus(job, {
    status: 'awaiting_reboot',
    stage: doneConfirmed ? 'awaiting_reboot' : 'confirming_version',
    progress: 99,
    speedKBs: result.speedKBs,
    doneConfirmed,
    versionConfirmed: false,
    committed,
    commitUncertain,
    ...(disconnectReason ? { disconnectReason } : {}),
    rebootDeadlineAt: deadlineAt,
    msg: doneConfirmed
      ? '固件已写入启动区，等待设备重启并确认新版本...'
      : '已发送提交指令后连接断开，提交状态待确认，等待设备重启核验版本...',
  }, { pendingReboot: pending });

  // Replay buffered early reconnect/version events captured during FINISH.
  for (const event of observer.bufferedEvents) {
    if (pendingRebootConfirmations.get(job.id) !== pending) break;
    settlePendingReboot(job.id, event.info, event.kind);
  }
  // Also inspect already-registered fresh connections in case they landed before enterAwaitingReboot.
  if (pendingRebootConfirmations.get(job.id) === pending) {
    for (const record of deviceConnections.listConnectionRecords(job.id)) {
      if (pendingRebootConfirmations.get(job.id) !== pending) break;
      if (THIRD_PARTY_TRANSPORTS.has(record.type)) continue;
      if (!record.firmwareVersion) continue;
      if (record.type === 'ble') {
        if (isSameBleSession(pending, { connectionType: 'ble', sessionId: record.sessionId, connection: record })) continue;
        if (!Number.isFinite(linkSeq(record)) || linkSeq(record) <= pending.baselineConnectionSeq) continue;
      } else {
        if (!pending.oldBleDisconnected || pending.postDisconnectConnectionSeq == null) continue;
        if (!Number.isFinite(linkSeq(record)) || linkSeq(record) <= pending.postDisconnectConnectionSeq) continue;
      }
      settlePendingReboot(job.id, {
        connectionType: record.type,
        sessionId: record.sessionId ?? null,
        firmwareVersion: record.firmwareVersion,
        connection: record,
        isNewConnection: true,
        afterOldBleDisconnect: pending.oldBleDisconnected,
      }, 'connected');
    }
  }
}

function settlePendingReboot(deviceId, info = {}, eventKind = 'version') {
  const {
    connectionType = null,
    firmwareVersion = null,
  } = info;
  const pending = pendingRebootConfirmations.get(deviceId);
  if (!pending) return null;
  if (THIRD_PARTY_TRANSPORTS.has(connectionType)) return null;

  const reported = firmwareVersion === undefined || firmwareVersion === null || firmwareVersion === ''
    ? null
    : String(firmwareVersion).trim();
  if (!reported || !isValidVersion(reported)) return null;

  if (!hasFreshRebootEvidence(pending, info, eventKind, reported)) return null;

  // Without a valid targetVersion, keep reboot confirmation pending instead of assuming success
  // (preventing downgrades such as 1.2.2 -> 0.9.9 from being marked successful).
  const statusContext = { ...pending.context, bleJob: bleJobs.get(deviceId), pendingReboot: pending };
  if (!pending.targetVersion || !isValidVersion(pending.targetVersion)) {
    return null;
  }

  const isSameVersionReflash = Boolean(
    pending.previousVersion
    && isValidVersion(pending.previousVersion)
    && compareVersions(pending.previousVersion, pending.targetVersion) === 0,
  );
  if (isSameVersionReflash) {
    const reportedBuildMeta = extractBuildMetadata(reported);
    const hasImageEvidence = Boolean(
      info.imageChanged === true
      || info.bootIdChanged === true
      || info.bootEvidence === 'image_changed'
      || (reportedBuildMeta && pending.previousBuildMetadata && reportedBuildMeta !== pending.previousBuildMetadata),
    );
    if (!hasImageEvidence) {
      // Same-version reflash without distinct boot/image evidence stays unconfirmed.
      return null;
    }
  }

  const isExactTarget = compareVersions(reported, pending.targetVersion) === 0;
  if (isExactTarget) {
    clearPendingReboot(deviceId);
    return recordOtaStatus(deviceId, {
      status: 'success',
      stage: 'confirmed',
      progress: 100,
      transport: 'ble',
      doneConfirmed: pending.doneConfirmed,
      committed: true,
      versionConfirmed: true,
      confirmedVersion: reported,
      speedKBs: pending.speedKBs,
      msg: `蓝牙固件升级成功，已确认版本 ${reported}`,
    }, statusContext);
  }

  clearPendingReboot(deviceId);
  return recordOtaStatus(deviceId, {
    status: 'failed',
    stage: 'failed',
    progress: 99,
    transport: 'ble',
    doneConfirmed: pending.doneConfirmed,
    committed: pending.committed,
    commitUncertain: pending.commitUncertain,
    versionConfirmed: false,
    reportedVersion: reported,
    code: 'BLE_OTA_ROLLBACK_DETECTED',
    msg: `设备重连后仍报告旧版本 ${reported}（目标 ${pending.targetVersion}），升级可能已回滚`,
  }, statusContext);
}

function handleDeviceDisconnected(deviceId, info = {}) {
  const observer = activeFinishObservers.get(deviceId);
  if (observer && isSameBleSession(observer, info)) {
    observer.oldBleDisconnected = true;
    if (observer.postDisconnectConnectionSeq == null) {
      observer.postDisconnectConnectionSeq = deviceConnections.getConnectionSequence?.() ?? observer.baselineConnectionSeq;
    }
  }
  const pending = pendingRebootConfirmations.get(deviceId);
  if (pending && isSameBleSession(pending, info)) {
    pending.oldBleDisconnected = true;
    if (pending.postDisconnectConnectionSeq == null) {
      pending.postDisconnectConnectionSeq = deviceConnections.getConnectionSequence?.() ?? pending.baselineConnectionSeq;
    }
  }
}

function handleDeviceConnected(deviceId, info = {}) {
  if (pendingRebootConfirmations.has(deviceId)) {
    return settlePendingReboot(deviceId, info, 'connected');
  }
  const observer = activeFinishObservers.get(deviceId);
  if (!observer || !observer.finishPhaseEntered || THIRD_PARTY_TRANSPORTS.has(info.connectionType)) {
    return null;
  }
  if (info.connectionType === 'ble') {
    if (!isSameBleSession(observer, info)) {
      observer.bufferedEvents.push({ kind: 'connected', info: { ...info } });
    }
    return null;
  }
  if (!isOldBleStillActive(observer)) {
    observer.bufferedEvents.push({
      kind: 'connected',
      info: { ...info, afterOldBleDisconnect: true },
    });
  }
  return null;
}

function handleDeviceVersionReport(deviceId, info = {}) {
  if (pendingRebootConfirmations.has(deviceId)) {
    return settlePendingReboot(deviceId, info, 'version');
  }
  const observer = activeFinishObservers.get(deviceId);
  if (!observer || !observer.finishPhaseEntered || THIRD_PARTY_TRANSPORTS.has(info.connectionType)) {
    return null;
  }
  if (info.connectionType === 'ble') {
    if (!isSameBleSession(observer, info)) {
      observer.bufferedEvents.push({ kind: 'version', info: { ...info } });
    }
    return null;
  }
  if (!isOldBleStillActive(observer)) {
    observer.bufferedEvents.push({
      kind: 'version',
      info: { ...info, afterOldBleDisconnect: true },
    });
  }
  return null;
}

async function runBleJob(job) {
  const { id, connection, firmware, abortController: { signal } } = job;
  const checkConnection = () => {
    if (!deviceConnections.listConnectionRecords(id).includes(connection)) {
      throw createServiceError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接', 409);
    }
    if (deviceConnections.getControlConnection(id) !== connection
        || deviceConnections.getDeviceConnections(id).controlConnection !== 'ble') {
      throw createServiceError('BLE_OTA_TRANSPORT_CHANGED', '设备控制通道已切换，取消本次蓝牙升级', 409);
    }
  };
  checkConnection();
  checkFirmwareSize(Number(firmware.sizeBytes), MAX_BLE_FIRMWARE_BYTES, null);
  writeBleStatus(job, { status: 'start', stage: 'downloading_firmware', progress: 0, msg: '正在下载并校验固件...' });
  const raw = await fetchBleBinary(firmware.url, signal, firmware.sizeBytes);
  signal.throwIfAborted();
  if (!Buffer.isBuffer(raw) || !raw.length) throw new Error('固件下载结果为空或格式无效');
  checkFirmwareSize(raw.length, MAX_BLE_FIRMWARE_BYTES, Number(firmware.sizeBytes));
  const digest = crypto.createHash('sha256').update(raw).digest();
  if (digest.toString('hex') !== String(firmware.sha256 ?? '').trim().toLowerCase()) {
    throw createServiceError('FIRMWARE_SHA256_MISMATCH', '固件 SHA-256 与清单不符', 422);
  }
  const wire = await deflate(raw, { level: 6 });
  signal.throwIfAborted();
  checkConnection();
  job.transferStarted = true;
  beginFinishObserver(job);
  let lastAwaitingProgress = null;
  let result;
  try {
    result = await connection.adapter.startBleOta({
      wireData: new Uint8Array(wire), rawSize: raw.length, wireSize: wire.length,
      expectedSha256: new Uint8Array(digest), flags: 0x05, windowSize: 16384,
    }, (progress) => {
      if (progress?.stage === 'awaiting_reboot' || progress?.stage === 'success') {
        job.finishing = true;
        markFinishPhaseStarted(job);
        lastAwaitingProgress = progress;
      } else if (!signal.aborted && progress?.stage === 'starting') {
        writeBleStatus(job, { ...progress, status: 'start' });
      } else if (!signal.aborted && ['start', 'downloading', 'verifying'].includes(progress?.stage)) {
        const verifying = progress.stage === 'verifying';
        if (verifying) markFinishPhaseStarted(job);
        writeBleStatus(job, {
          ...progress, status: 'downloading', stage: verifying ? 'verifying' : 'transferring',
          progress: verifying ? 99 : Math.min(98, Math.max(0, progress.progress || 0)),
        });
      }
    });
  } catch (error) {
    if (lastAwaitingProgress && (error?.code === 'BLE_RENDERER_NAVIGATED' || error?.code === 'BLE_OTA_FINISH_TIMEOUT')) {
      enterAwaitingReboot(job, {
        ...lastAwaitingProgress,
        disconnectReason: error.code === 'BLE_RENDERER_NAVIGATED' ? 'renderer_navigated' : 'finish_grace_timeout',
      });
      return;
    }
    throw error;
  }
  if (result?.ok !== true) throw new Error('蓝牙升级未收到设备成功确认');
  enterAwaitingReboot(job, { ...(lastAwaitingProgress || {}), ...result });
}

async function abortDeviceOta(deviceId) {
  if (pendingRebootConfirmations.has(deviceId)) {
    throw createServiceError(
      'BLE_OTA_CANNOT_ABORT_FINISHING', '固件已提交重启，无法取消，请等待设备重连确认版本', 409,
    );
  }
  const job = bleJobs.get(deviceId);
  if (!job || ['success', 'failed', 'awaiting_reboot'].includes(job.stage)) {
    return { ok: true, aborted: false, status: getOtaStatus(deviceId) };
  }
  if (job.abortPromise) return job.abortPromise;
  job.abortPromise = cancelBleJob(job).finally(() => { job.abortPromise = null; });
  return job.abortPromise;
}

async function cancelBleJob(job) {
  const deviceId = job.id;
  const cannotAbort = () => createServiceError(
    'BLE_OTA_CANNOT_ABORT_FINISHING', '固件正在校验提交，无法取消，请等待设备完成', 409,
  );
  if (job.finishing || job.stage === 'verifying') throw cannotAbort();
  const completion = [];
  if (job.transferStarted) {
    // An adapter ACK is not the OTA result. Keep progress and ownership intact
    // until this exact job settles, even if the cancel request times out.
    // A completed/failed transfer other than cancellation is definitive even
    // if the renderer never answers our cancellation request.
    const cancelled = job.settled.then(status => {
      if (status.code !== 'BLE_OTA_ABORTED') throw bleAbortError();
      return status;
    });
    completion.push(Promise.all([cancelled, requestBleAbort(job)]).then(([status]) => status));
  } else {
    completion.push(job.settled);
    const error = createServiceError('BLE_OTA_ABORTED', '蓝牙升级已取消', 409);
    job.abortController.abort(error);
    const queuedIndex = bleQueue.indexOf(job);
    if (queuedIndex >= 0) {
      bleQueue.splice(queuedIndex, 1);
      const status = writeBleStatus(job, { status: 'failed', code: error.code, progress: 0, msg: error.message });
      bleJobs.delete(deviceId);
      job.settle(status);
    }
  }
  let timer;
  try {
    completion.push(new Promise((_, reject) => {
      timer = setTimeout(() => reject(bleAbortError({ code: 'BLE_OTA_ABORT_TIMEOUT' })), BLE_OTA_ABORT_TIMEOUT_MS);
    }));
    const status = await Promise.race(completion);
    if (status.active || status.code !== 'BLE_OTA_ABORTED') throw bleAbortError();
    return { ok: true, aborted: true, status };
  } catch (error) {
    if (job.finishing) throw cannotAbort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function bleAbortError(result) {
  if (result?.code === 'BLE_OTA_ABORT_TIMEOUT') {
    return createServiceError(result.code, '等待蓝牙升级取消确认超时，请查看升级状态或重试取消', 504);
  }
  return createServiceError(
    result?.code || 'BLE_OTA_ABORT_UNCONFIRMED',
    result?.message || '未确认蓝牙升级已取消，请查看升级状态',
    409,
  );
}

async function requestBleAbort(job) {
  let result;
  try {
    result = await job.connection.adapter.abortBleOta?.();
  } catch (error) {
    result = { code: error?.code, message: error?.message };
  }
  if (result?.code === 'BLE_OTA_CANNOT_ABORT_FINISHING' || result?.committed === true) {
    job.finishing = true;
  }
  if (job.finishing || result?.ok !== true || result?.aborted !== true) throw bleAbortError(result);
}

function waitForBleOtaIdle() {
  if (!activeBleJob && !bleQueue.length) return Promise.resolve();
  return new Promise((resolve) => bleIdleWaiters.add(resolve));
}

function isSkippableUpdateError(error) {
  return [
    'DEVICE_OFFLINE',
    'FIRMWARE_NOT_SUPPORTED',
    'FIRMWARE_TRANSPORT_UNSUPPORTED',
    'BLE_OTA_NOT_SUPPORTED',
    'ALREADY_LATEST',
  ].includes(error?.code);
}

function recordOtaStatus(deviceId, payload = {}, context = {}) {
  const bleJob = bleJobs.get(deviceId);
  if (bleJob && context.bleJob !== bleJob) return getOtaStatus(deviceId);
  const pendingReboot = pendingRebootConfirmations.get(deviceId);
  if (pendingReboot && context.pendingReboot !== pendingReboot) return getOtaStatus(deviceId);
  const incomingTransport = context.sourceTransport || payload.transport || null;
  if (THIRD_PARTY_TRANSPORTS.has(incomingTransport)) return getOtaStatus(deviceId);
  const remote = isRemoteOtaActive(deviceId) ? activeRemoteOtas.get(deviceId) : null;
  if (remote && incomingTransport && incomingTransport !== remote.transport) return getOtaStatus(deviceId);
  const previous = otaStatusMap.get(deviceId) || {};
  const status = normalizeStatus(payload.status);
  const progress = normalizeProgress(payload.progress, status);
  const active = ACTIVE_OTA_STATUSES.has(status);
  if (remote) {
    if (status === 'success' || status === 'failed') activeRemoteOtas.delete(deviceId);
    if (status === 'start' || status === 'downloading') remote.updatedAt = Date.now();
  }

  const next = {
    deviceId,
    status,
    stage: payload.stage || (active && bleJob ? bleJob.stage : status),
    active,
    progress,
    msg: typeof payload.msg === 'string' ? payload.msg : '',
    transport: incomingTransport || remote?.transport || previous.transport || null,
    ...(payload.code ? { code: payload.code } : {}),
    ...(payload.retrying === true ? { retrying: true } : {}),
    ...(Number.isFinite(payload.retries) ? { retries: payload.retries } : {}),
    ...(Number.isFinite(payload.speedKBs) ? { speedKBs: payload.speedKBs } : {}),
    ...(payload.doneConfirmed !== undefined ? { doneConfirmed: Boolean(payload.doneConfirmed) } : {}),
    ...(payload.versionConfirmed !== undefined ? { versionConfirmed: Boolean(payload.versionConfirmed) } : {}),
    ...(payload.committed !== undefined ? { committed: Boolean(payload.committed) } : {}),
    ...(payload.commitUncertain === true ? { commitUncertain: true } : {}),
    ...(payload.disconnectReason ? { disconnectReason: payload.disconnectReason } : {}),
    ...(payload.confirmedVersion ? { confirmedVersion: payload.confirmedVersion } : {}),
    ...(payload.reportedVersion ? { reportedVersion: payload.reportedVersion } : {}),
    ...(payload.rebootDeadlineAt ? { rebootDeadlineAt: payload.rebootDeadlineAt } : {}),
    updatedAt: new Date().toISOString(),
    firmwareVersion: context.firmwareVersion || remote?.context.firmwareVersion || previous.firmwareVersion || null,
    filename: context.filename || remote?.context.filename || previous.filename || null,
    url: context.url || remote?.context.url || previous.url || null,
  };

  otaStatusMap.set(deviceId, next);
  emitOtaStatus(deviceId, next);
  return next;
}

function normalizeStatus(value) {
  if (ACTIVE_OTA_STATUSES.has(value) || value === 'success' || value === 'failed') return value;
  return 'idle';
}

function normalizeProgress(value, status) {
  if (status === 'success') return 100;
  if (status === 'awaiting_reboot') return 99;
  if (status === 'start' || status === 'requested') return 0;

  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function getOtaStatus(deviceId) {
  return otaStatusMap.get(deviceId) || {
    deviceId,
    status: 'idle',
    stage: 'idle',
    active: false,
    progress: null,
    msg: '暂无升级任务',
    transport: null,
    updatedAt: null,
    firmwareVersion: null,
    filename: null,
    url: null,
  };
}

function onOtaStatus(deviceId, handler) {
  if (!statusHandlers.has(deviceId)) statusHandlers.set(deviceId, new Set());
  const handlers = statusHandlers.get(deviceId);
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0) statusHandlers.delete(deviceId);
  };
}

function emitOtaStatus(deviceId, status) {
  const handlers = statusHandlers.get(deviceId);
  if (!handlers) return;
  for (const handler of handlers) {
    try {
      handler(status);
    } catch (error) {
      logService.warn('FirmwareOTA', `OTA 状态推送失败: ${error?.message || error}`);
    }
  }
}

function setManifestFetcher(fetcher) {
  manifestService.setManifestFetcher(fetcher);
}

function setBinaryFetcher(fetcher) {
  firmwareBinaryFetcher = fetcher || defaultBinaryFetcher;
}

function setRebootConfirmTimeoutMs(timeoutMs) {
  rebootConfirmTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_REBOOT_CONFIRM_TIMEOUT_MS;
}

function resetForTests() {
  for (const job of bleJobs.values()) job.abortController.abort();
  bleJobs.clear();
  bleQueue.length = 0;
  activeFinishObservers.clear();
  for (const deviceId of [...pendingRebootConfirmations.keys()]) clearPendingReboot(deviceId);
  rebootConfirmTimeoutMs = DEFAULT_REBOOT_CONFIRM_TIMEOUT_MS;
  activeRemoteOtas.clear();
  setBinaryFetcher();
  otaStatusMap.clear();
  statusHandlers.clear();
  manifestService.resetForTests();
}

module.exports = {
  getLatestFirmwareForDevice,
  getLatestFirmwareForDevices,
  updateDeviceToLatest,
  updateDevicesToLatest,
  abortDeviceOta,
  waitForBleOtaIdle,
  blinkLatestDevices,
  recordOtaStatus,
  getOtaStatus,
  onOtaStatus,
  handleDeviceConnected,
  handleDeviceDisconnected,
  handleDeviceVersionReport,
  isUpdateAvailable,
  compareVersions,
  setManifestFetcher,
  setBinaryFetcher,
  setRebootConfirmTimeoutMs,
  resetForTests,
  hasActiveOta,
  hasAnyActiveOta,
  getActiveOtaTransport,
  MAX_BLE_FIRMWARE_BYTES,
  DEFAULT_REBOOT_CONFIRM_TIMEOUT_MS,
};
