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
} = manifestService;

const otaStatusMap = new Map();
const activeRemoteOtas = new Map();
const MQTT_OTA_LOCK_TIMEOUT_MS = 120000;
const MAX_BLE_FIRMWARE_BYTES = 4 * 1024 * 1024;
const THIRD_PARTY_TRANSPORTS = new Set(['brand', 'brandBle', 'remote']);
const OTA_TRANSPORTS = new Set(['mqtt', 'ble', 'serial']);
const ACTIVE_OTA_STATUSES = new Set(['requested', 'start', 'downloading']);
const deflate = promisify(zlib.deflate);
const statusHandlers = new Map();
const bleJobs = new Map();
const bleQueue = [];
const bleIdleWaiters = new Set();
let activeBleJob = null;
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
  if (bleJobs.has(deviceId)) return 'ble';
  return isRemoteOtaActive(deviceId) ? activeRemoteOtas.get(deviceId).transport : null;
}

function hasActiveOta(deviceId) {
  return getActiveOtaTransport(deviceId) !== null;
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
  return updateDeviceToLatestFromManifest(device, manifest, options);
}

async function updateDevicesToLatest(devices = [], options = {}) {
  const manifest = await fetchLatestManifest();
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

  if (controlConnection === 'ble') return queueBleOta(device, latest);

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

function queueBleOta(device, latest) {
  const connection = deviceConnections.getControlConnection(device.id);
  if (connection?.metadata?.otaSupported === false || connection?.adapter?.otaSupported === false
      || device.otaSupported === false || device.connections?.find((item) => item.type === 'ble')?.otaSupported === false
      || typeof connection?.adapter?.startBleOta !== 'function') {
    throw createServiceError(
      'BLE_OTA_NOT_SUPPORTED', '当前设备固件不支持蓝牙升级，请先通过 Wi-Fi 或有线烧录升级到新版固件', 409,
    );
  }

  const { firmware, latestVersion } = latest;
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  const job = {
    id: device.id, connection, firmware, abortController: new AbortController(),
    context: { firmwareVersion: latestVersion, filename: firmware.filename, url: firmware.url },
    settled, settle, finishing: false,
  };
  bleJobs.set(job.id, job);
  bleQueue.push(job);
  const status = writeBleStatus(job, { status: 'requested', stage: 'queued', progress: 0, msg: '蓝牙升级已排队' });
  queueMicrotask(drainBleQueue);
  return { ok: true, connectionType: 'ble', transport: 'ble', firmware, status };
}

function writeBleStatus(job, payload) {
  if (bleJobs.get(job.id) !== job) return;
  job.stage = payload.stage || payload.status;
  if (job.stage === 'verifying') job.finishing = true;
  return recordOtaStatus(job.id, { ...payload, transport: 'ble' }, { ...job.context, bleJob: job });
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
        msg: error?.message || '蓝牙升级失败',
      });
    } finally {
      if (bleJobs.get(job.id) === job) bleJobs.delete(job.id);
      activeBleJob = null;
      job.settle();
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
  const result = await connection.adapter.startBleOta({
    wireData: new Uint8Array(wire), rawSize: raw.length, wireSize: wire.length,
    expectedSha256: new Uint8Array(digest), flags: 0x05, windowSize: 16384,
  }, (progress) => {
    if (progress?.stage === 'success') {
      writeBleStatus(job, { ...progress, status: 'success' });
    } else if (!signal.aborted && progress?.stage === 'starting') {
      writeBleStatus(job, { ...progress, status: 'start' });
    } else if (!signal.aborted && ['start', 'downloading', 'verifying'].includes(progress?.stage)) {
      const verifying = progress.stage === 'verifying';
      writeBleStatus(job, {
        ...progress, status: 'downloading', stage: verifying ? 'verifying' : 'transferring',
        progress: verifying ? 99 : Math.min(98, Math.max(0, progress.progress || 0)),
      });
    }
  });
  if (result?.ok !== true) throw new Error('蓝牙升级未收到设备成功确认');
  if (getOtaStatus(id).status !== 'success') {
    writeBleStatus(job, {
      status: 'success', progress: 100, speedKBs: result.speedKBs, msg: '蓝牙固件升级成功，设备正在重启',
    });
  }
}

async function abortDeviceOta(deviceId) {
  const job = bleJobs.get(deviceId);
  if (!job || ['success', 'failed'].includes(job.stage)) {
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
  if (job.transferStarted) {
    const result = await job.connection.adapter.abortBleOta?.();
    if (result?.code === 'BLE_OTA_CANNOT_ABORT_FINISHING' || job.finishing) {
      job.finishing = true;
      throw cannotAbort();
    }
  }
  const error = createServiceError('BLE_OTA_ABORTED', '蓝牙升级已取消', 409);
  job.abortController.abort(error);
  const queuedIndex = bleQueue.indexOf(job);
  if (queuedIndex >= 0) {
    bleQueue.splice(queuedIndex, 1);
    writeBleStatus(job, { status: 'failed', code: error.code, progress: 0, msg: error.message });
    bleJobs.delete(deviceId);
    job.settle();
  }
  let timer;
  try {
    await Promise.race([job.settled, new Promise((resolve) => { timer = setTimeout(resolve, 4000); })]);
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, aborted: true, status: getOtaStatus(deviceId) };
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
    stage: active && bleJob ? bleJob.stage : status,
    active,
    progress,
    msg: typeof payload.msg === 'string' ? payload.msg : '',
    transport: incomingTransport || remote?.transport || previous.transport || null,
    ...(payload.code ? { code: payload.code } : {}),
    ...(payload.retrying === true ? { retrying: true } : {}),
    ...(Number.isFinite(payload.retries) ? { retries: payload.retries } : {}),
    ...(Number.isFinite(payload.speedKBs) ? { speedKBs: payload.speedKBs } : {}),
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

function resetForTests() {
  for (const job of bleJobs.values()) job.abortController.abort();
  bleJobs.clear();
  bleQueue.length = 0;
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
  isUpdateAvailable,
  compareVersions,
  setManifestFetcher,
  setBinaryFetcher,
  resetForTests,
  hasActiveOta,
  getActiveOtaTransport,
  MAX_BLE_FIRMWARE_BYTES,
};
