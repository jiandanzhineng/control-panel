const logService = require('./logService');

// 固件清单共用逻辑(从 firmwareOtaService 抽取,供 WiFi OTA 与插线烧录共用)。
// 清单地址: FIRMWARE_BASE_URL/firmware/latest/version.json
// 条目结构: { device, kind: 'app'|'merged', filename, object_key, size_bytes, sha256 }
const FIRMWARE_BASE_URL = (process.env.FIRMWARE_BASE_URL || 'http://firmware.undersilicon.cn').replace(/\/+$/, '');
const MANIFEST_URL = `${FIRMWARE_BASE_URL}/firmware/latest/version.json`;
const DEFAULT_MANIFEST_TIMEOUT_MS = 15000;

let manifestFetcher = defaultManifestFetcher;
let manifestTimeoutMs = DEFAULT_MANIFEST_TIMEOUT_MS;
let inFlightManifest = null;

function createServiceError(code, message, status = 500) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function createManifestTimeoutError(timeoutMs) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return createServiceError(
    'FIRMWARE_MANIFEST_TIMEOUT',
    `固件清单请求超时（超过 ${seconds} 秒）`,
    504,
  );
}

function isTimeoutError(error, signal) {
  return Boolean(
    error?.code === 'FIRMWARE_MANIFEST_TIMEOUT'
    || signal?.aborted
    || error?.name === 'TimeoutError'
    || error?.name === 'AbortError',
  );
}

async function defaultManifestFetcher(url, { signal, timeoutMs = manifestTimeoutMs } = {}) {
  if (typeof fetch !== 'function') {
    throw createServiceError('FIRMWARE_MANIFEST_FAILED', '当前 Node.js 运行环境不支持 fetch', 500);
  }

  let localController = null;
  let timer = null;
  let effectiveSignal = signal;
  if (!effectiveSignal && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    localController = new AbortController();
    effectiveSignal = localController.signal;
    timer = setTimeout(() => {
      localController.abort(createManifestTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  }

  try {
    const res = await fetch(url, {
      signal: effectiveSignal,
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
    });

    if (!res.ok) {
      throw createServiceError('FIRMWARE_MANIFEST_FAILED', `固件清单请求失败: HTTP ${res.status}`, 502);
    }

    return await res.json();
  } catch (error) {
    if (isTimeoutError(error, effectiveSignal)) {
      throw createManifestTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function acquireInFlightManifest(effectiveTimeoutMs) {
  if (inFlightManifest && !inFlightManifest.settled && !inFlightManifest.controller.signal.aborted) {
    inFlightManifest.waiters += 1;
    return inFlightManifest;
  }
  const url = `${MANIFEST_URL}?_=${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const controller = new AbortController();
  const entry = {
    controller,
    waiters: 1,
    settled: false,
    promise: null,
  };
  let fetchOp;
  try {
    fetchOp = Promise.resolve(manifestFetcher(url, {
      signal: controller.signal,
      timeoutMs: effectiveTimeoutMs,
    }));
  } catch (error) {
    fetchOp = Promise.reject(error);
  }
  entry.promise = fetchOp
    .then((manifest) => {
      validateManifest(manifest);
      return manifest;
    })
    .finally(() => {
      entry.settled = true;
      if (inFlightManifest === entry) inFlightManifest = null;
    });
  entry.promise.catch(() => {});
  inFlightManifest = entry;
  return entry;
}

async function fetchLatestManifest({ timeoutMs = manifestTimeoutMs, signal } = {}) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_MANIFEST_TIMEOUT_MS;
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason?.code === 'FIRMWARE_MANIFEST_TIMEOUT') throw reason;
    throw createServiceError('FIRMWARE_MANIFEST_ABORTED', reason?.message || '固件清单请求已取消', 499);
  }
  const entry = acquireInFlightManifest(effectiveTimeoutMs);
  let timer = null;
  let onCallerAbort = null;
  let waiterReleased = false;
  const releaseWaiter = (abortError = null) => {
    if (waiterReleased) return;
    waiterReleased = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (abortError && entry.waiters === 0 && !entry.settled) {
      entry.controller.abort(abortError);
      if (inFlightManifest === entry) inFlightManifest = null;
    }
  };

  try {
    const racers = [
      entry.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeoutError = createManifestTimeoutError(effectiveTimeoutMs);
          releaseWaiter(timeoutError);
          reject(timeoutError);
        }, effectiveTimeoutMs);
        timer.unref?.();
      }),
    ];
    if (signal) {
      racers.push(new Promise((_, reject) => {
        onCallerAbort = () => {
          const reason = signal.reason;
          const abortErr = reason?.code
            ? reason
            : createServiceError('FIRMWARE_MANIFEST_ABORTED', reason?.message || '固件清单请求已取消', 499);
          releaseWaiter(abortErr);
          reject(abortErr);
        };
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }));
    }
    const manifest = await Promise.race(racers);
    releaseWaiter();
    return manifest;
  } catch (error) {
    releaseWaiter();
    if (error?.code === 'FIRMWARE_MANIFEST_ABORTED') throw error;
    if (error?.code === 'FIRMWARE_MANIFEST_TIMEOUT' || isTimeoutError(error, entry.controller.signal)) {
      const timeoutError = error?.code === 'FIRMWARE_MANIFEST_TIMEOUT'
        ? error
        : createManifestTimeoutError(effectiveTimeoutMs);
      logService.warn('FirmwareManifest', `固件清单获取超时: ${timeoutError.message}`);
      throw timeoutError;
    }
    if (error?.code === 'FIRMWARE_MANIFEST_FAILED') throw error;
    logService.warn('FirmwareManifest', `固件清单获取失败: ${error?.message || error}`);
    throw createServiceError('FIRMWARE_MANIFEST_FAILED', error?.message || '固件清单获取失败', 502);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onCallerAbort) signal.removeEventListener('abort', onCallerAbort);
    releaseWaiter();
  }
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw createServiceError('FIRMWARE_MANIFEST_FAILED', '固件清单格式错误', 502);
  }
  if (!Array.isArray(manifest.firmwares)) {
    throw createServiceError('FIRMWARE_MANIFEST_FAILED', '固件清单缺少 firmwares 列表', 502);
  }
}

function toFirmwareInfo(entry) {
  if (!entry) return null;
  return {
    device: entry.device,
    kind: entry.kind,
    filename: entry.filename,
    objectKey: entry.object_key,
    url: `${FIRMWARE_BASE_URL}/${String(entry.object_key || '').replace(/^\/+/, '')}`,
    sizeBytes: entry.size_bytes,
    sha256: entry.sha256,
  };
}

function findFirmware(manifest, deviceType, kind) {
  const normalizedType = String(deviceType || '').trim().toUpperCase();
  if (!normalizedType) return undefined;
  return manifest.firmwares.find((item) => (
    item
    && String(item.device || '').trim().toUpperCase() === normalizedType
    && item.kind === kind
    && item.object_key
  ));
}

function findAppFirmware(manifest, deviceType) {
  return findFirmware(manifest, deviceType, 'app');
}

function isUpdateAvailable(currentVersion, latestVersion) {
  if (!latestVersion) return false;
  if (!parseVersion(latestVersion).valid) return false;
  if (!currentVersion) return true;
  const compare = compareVersions(currentVersion, latestVersion);
  return compare < 0;
}

const NUMERIC_IDENT_RE = /^\d+$/;
const SEMVER_NUMERIC_RE = /^(?:0|[1-9]\d*)$/;
const SEMVER_IDENT_RE = /^[0-9A-Za-z-]+$/;

function parseVersion(value) {
  const raw = String(value ?? '').trim().replace(/^v/i, '');
  if (!raw) return { valid: false, raw: '', core: [], prerelease: [], build: null };

  const plusIndex = raw.indexOf('+');
  const withoutBuild = plusIndex >= 0 ? raw.slice(0, plusIndex) : raw;
  const buildRaw = plusIndex >= 0 ? raw.slice(plusIndex + 1) : null;
  if (buildRaw !== null) {
    if (!buildRaw) return { valid: false, raw, core: [], prerelease: [], build: null };
    const buildParts = buildRaw.split('.');
    if (buildParts.some((part) => !part || !SEMVER_IDENT_RE.test(part))) {
      return { valid: false, raw, core: [], prerelease: [], build: null };
    }
  }

  const dashIndex = withoutBuild.indexOf('-');
  const coreStr = dashIndex >= 0 ? withoutBuild.slice(0, dashIndex) : withoutBuild;
  const preStr = dashIndex >= 0 ? withoutBuild.slice(dashIndex + 1) : null;

  const coreParts = coreStr.split('.');
  if (!coreStr || coreParts.some((part) => !part || !NUMERIC_IDENT_RE.test(part))) {
    return { valid: false, raw, core: [], prerelease: [], build: null };
  }

  let prerelease = [];
  if (preStr !== null) {
    if (!preStr) return { valid: false, raw, core: [], prerelease: [], build: null };
    const preParts = preStr.split('.');
    for (const part of preParts) {
      if (!part || !SEMVER_IDENT_RE.test(part)) {
        return { valid: false, raw, core: [], prerelease: [], build: null };
      }
      if (NUMERIC_IDENT_RE.test(part) && !SEMVER_NUMERIC_RE.test(part)) {
        return { valid: false, raw, core: [], prerelease: [], build: null };
      }
    }
    prerelease = preParts;
  }

  return { valid: true, raw, core: coreParts, prerelease, build: buildRaw };
}

function isValidVersion(value) {
  return parseVersion(value).valid;
}

function compareIdentifiers(x, y) {
  if (x === y) return 0;
  const xNum = NUMERIC_IDENT_RE.test(x);
  const yNum = NUMERIC_IDENT_RE.test(y);
  if (xNum && yNum) {
    const bx = BigInt(x);
    const by = BigInt(y);
    if (bx === by) return 0;
    return bx > by ? 1 : -1;
  }
  // SemVer 2.0.0 §11.4.3: numeric identifiers have lower precedence than non-numeric.
  if (xNum !== yNum) return xNum ? -1 : 1;
  // SemVer 2.0.0 §11.4.2: compare non-numeric identifiers lexically in ASCII sort order (case-sensitive).
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left.valid || !right.valid) {
    if (left.valid !== right.valid) return left.valid ? 1 : -1;
    if (left.raw === right.raw) return 0;
    return left.raw < right.raw ? -1 : 1;
  }
  const coreLen = Math.max(left.core.length, right.core.length);

  for (let i = 0; i < coreLen; i += 1) {
    const x = left.core[i] ?? '0';
    const y = right.core[i] ?? '0';
    const diff = compareIdentifiers(x, y);
    if (diff !== 0) return diff;
  }

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  // SemVer 2.0.0 §11.3: a normal release has higher precedence than a pre-release.
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;

  const preLen = Math.max(leftPre.length, rightPre.length);
  for (let i = 0; i < preLen; i += 1) {
    if (i >= leftPre.length) return -1;
    if (i >= rightPre.length) return 1;
    const diff = compareIdentifiers(leftPre[i], rightPre[i]);
    if (diff !== 0) return diff;
  }

  return 0;
}

function extractBuildMetadata(value) {
  const parsed = parseVersion(value);
  return parsed.valid ? parsed.build : null;
}

function isSameReleaseVersion(a, b) {
  if (!a || !b) return false;
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left.valid || !right.valid) return false;
  return compareVersions(a, b) === 0;
}

function setManifestFetcher(fetcher) {
  manifestFetcher = fetcher || defaultManifestFetcher;
}

function setManifestTimeoutMs(timeoutMs) {
  manifestTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_MANIFEST_TIMEOUT_MS;
}

function resetForTests() {
  manifestFetcher = defaultManifestFetcher;
  manifestTimeoutMs = DEFAULT_MANIFEST_TIMEOUT_MS;
  inFlightManifest = null;
}

module.exports = {
  FIRMWARE_BASE_URL,
  MANIFEST_URL,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  createServiceError,
  defaultManifestFetcher,
  fetchLatestManifest,
  validateManifest,
  toFirmwareInfo,
  findFirmware,
  findAppFirmware,
  isUpdateAvailable,
  compareVersions,
  parseVersion,
  isValidVersion,
  extractBuildMetadata,
  isSameReleaseVersion,
  setManifestFetcher,
  setManifestTimeoutMs,
  resetForTests,
};
