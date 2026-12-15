interface OtaDevice {
  controlConnection?: string | null;
  connectionType?: string | null;
  connections?: Array<{ type: string; connected: boolean; otaSupported?: boolean }>;
}

interface OtaProgress {
  status: string;
  active?: boolean;
  stage?: string;
  progress?: number | null;
  transport?: string | null;
  updatedAt: string | null;
  firmwareVersion?: string | null;
  doneConfirmed?: boolean;
  versionConfirmed?: boolean;
  committed?: boolean;
  commitUncertain?: boolean;
  disconnectReason?: string;
  confirmedVersion?: string;
  reportedVersion?: string;
  rebootDeadlineAt?: string | null;
  code?: string;
}

interface FirmwareSummary {
  currentVersion: string | null;
  latestVersion?: string | null;
  updateAvailable: boolean;
  supported?: boolean;
}

interface DisconnectOutcome {
  ok?: boolean;
  safeStopConfirmed?: boolean;
  linkClosed?: boolean;
  alreadyDisconnected?: boolean;
}

const OTA_PROGRESS_TIMEOUT_MS = 20000;
const BLE_OTA_PROGRESS_TIMEOUT_MS = 90000;
const NUMERIC_IDENT_RE = /^\d+$/;
const SEMVER_NUMERIC_RE = /^(?:0|[1-9]\d*)$/;
const SEMVER_IDENT_RE = /^[0-9A-Za-z-]+$/;

function parseFirmwareVersion(value: string | null | undefined) {
  const raw = String(value ?? '').trim().replace(/^v/i, '');
  if (!raw) return { valid: false, raw: '', core: [] as string[], prerelease: [] as string[] };

  const plusIndex = raw.indexOf('+');
  const withoutBuild = plusIndex >= 0 ? raw.slice(0, plusIndex) : raw;
  const buildRaw = plusIndex >= 0 ? raw.slice(plusIndex + 1) : null;
  if (buildRaw !== null) {
    if (!buildRaw || buildRaw.split('.').some((part) => !part || !SEMVER_IDENT_RE.test(part))) {
      return { valid: false, raw, core: [] as string[], prerelease: [] as string[] };
    }
  }

  const dashIndex = withoutBuild.indexOf('-');
  const coreStr = dashIndex >= 0 ? withoutBuild.slice(0, dashIndex) : withoutBuild;
  const preStr = dashIndex >= 0 ? withoutBuild.slice(dashIndex + 1) : null;

  const coreParts = coreStr.split('.');
  if (!coreStr || coreParts.some((part) => !part || !NUMERIC_IDENT_RE.test(part))) {
    return { valid: false, raw, core: [] as string[], prerelease: [] as string[] };
  }

  let prerelease: string[] = [];
  if (preStr !== null) {
    if (!preStr) return { valid: false, raw, core: [] as string[], prerelease: [] as string[] };
    const preParts = preStr.split('.');
    for (const part of preParts) {
      if (!part || !SEMVER_IDENT_RE.test(part)) {
        return { valid: false, raw, core: [] as string[], prerelease: [] as string[] };
      }
      if (NUMERIC_IDENT_RE.test(part) && !SEMVER_NUMERIC_RE.test(part)) {
        return { valid: false, raw, core: [] as string[], prerelease: [] as string[] };
      }
    }
    prerelease = preParts;
  }

  return { valid: true, raw, core: coreParts, prerelease };
}

export function isValidFirmwareVersion(value: string | null | undefined): boolean {
  return parseFirmwareVersion(value).valid;
}

function compareVersionIdentifiers(x: string, y: string) {
  if (x === y) return 0;
  const xNum = NUMERIC_IDENT_RE.test(x);
  const yNum = NUMERIC_IDENT_RE.test(y);
  if (xNum && yNum) {
    const bx = BigInt(x);
    const by = BigInt(y);
    if (bx === by) return 0;
    return bx > by ? 1 : -1;
  }
  if (xNum !== yNum) return xNum ? -1 : 1;
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

export function compareFirmwareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const left = parseFirmwareVersion(a);
  const right = parseFirmwareVersion(b);
  if (!left.valid || !right.valid) {
    if (left.valid !== right.valid) return left.valid ? 1 : -1;
    if (left.raw === right.raw) return 0;
    return left.raw < right.raw ? -1 : 1;
  }
  const coreLen = Math.max(left.core.length, right.core.length);
  for (let i = 0; i < coreLen; i += 1) {
    const diff = compareVersionIdentifiers(left.core[i] ?? '0', right.core[i] ?? '0');
    if (diff !== 0) return diff;
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const preLen = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < preLen; i += 1) {
    if (i >= left.prerelease.length) return -1;
    if (i >= right.prerelease.length) return 1;
    const diff = compareVersionIdentifiers(left.prerelease[i], right.prerelease[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isSameFirmwareVersion(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (!isValidFirmwareVersion(a) || !isValidFirmwareVersion(b)) return false;
  return compareFirmwareVersions(a, b) === 0;
}

export function applyConfirmedVersionToFirmware<T extends FirmwareSummary>(
  firmware: T,
  confirmedVersion: string | null | undefined,
): T {
  if (!confirmedVersion || !isValidFirmwareVersion(confirmedVersion)) return firmware;
  const updateAvailable = firmware.latestVersion && isValidFirmwareVersion(firmware.latestVersion)
    ? compareFirmwareVersions(confirmedVersion, firmware.latestVersion) < 0
    : false;
  return {
    ...firmware,
    currentVersion: confirmedVersion,
    updateAvailable,
  };
}

export function getOtaStatusMessageKey(status: OtaProgress | null | undefined): string | null {
  if (status?.code === 'BLE_OTA_DEVICE_MISMATCH') return 'firmware.deviceMismatch';
  return null;
}

export function getBleDisconnectFeedback(result: DisconnectOutcome | null | undefined): 'safe' | 'unconfirmed' | 'failed' {
  if (!result) return 'safe';
  if (result.linkClosed === false) return 'failed';
  if (result.safeStopConfirmed === true && result.linkClosed === true && result.ok !== false) return 'safe';
  return 'unconfirmed';
}

export interface TrackedUpgradeEntry {
  targetVersion: string | null;
  updatedAt?: string | null;
  attempts: number;
}

export function nextOfflineSuccessTracking(
  existing: TrackedUpgradeEntry | undefined,
  targetVersion: string | null,
  updatedAt: string | null,
): { entry: TrackedUpgradeEntry; shouldTriggerImmediateRefresh: boolean } {
  const sameTask = !!existing
    && existing.targetVersion === targetVersion
    && (existing.updatedAt ?? null) === updatedAt;
  if (sameTask) {
    return { entry: existing, shouldTriggerImmediateRefresh: false };
  }
  const preserveAttempts = existing && existing.targetVersion === targetVersion ? existing.attempts : 0;
  const entry: TrackedUpgradeEntry = {
    targetVersion,
    updatedAt,
    attempts: preserveAttempts,
  };
  return {
    entry,
    shouldTriggerImmediateRefresh: preserveAttempts < 15,
  };
}

export function resolveSnapshotFirmware<T extends FirmwareSummary>(
  rowFirmware: T,
  rowStatus: OtaProgress,
  snapshotVersion: string | null,
): T {
  let effectiveVersion = snapshotVersion;
  if (
    rowStatus.status === 'success'
    && rowStatus.versionConfirmed === true
    && rowStatus.confirmedVersion
    && isValidFirmwareVersion(rowStatus.confirmedVersion)
  ) {
    if (!effectiveVersion || !isValidFirmwareVersion(effectiveVersion)
        || compareFirmwareVersions(effectiveVersion, rowStatus.confirmedVersion) < 0) {
      effectiveVersion = rowStatus.confirmedVersion;
    }
  }
  const updateAvailable = rowFirmware.supported && !!rowFirmware.latestVersion && isValidFirmwareVersion(rowFirmware.latestVersion)
    ? (!effectiveVersion || !isValidFirmwareVersion(effectiveVersion)
      || compareFirmwareVersions(effectiveVersion, rowFirmware.latestVersion) < 0)
    : false;
  return {
    ...rowFirmware,
    currentVersion: effectiveVersion,
    updateAvailable,
  };
}

export function shouldTrackBatchRowRefresh(row: {
  device: { connected: boolean };
  firmware: FirmwareSummary;
  status: OtaProgress;
}): boolean {
  if (row.status.status === 'failed') return false;
  if (row.status.status === 'success' && row.status.versionConfirmed === true) {
    return !row.device.connected;
  }
  if (row.status.status !== 'awaiting_reboot' && row.status.status !== 'success') return false;
  const targetVersion = row.status.firmwareVersion || row.firmware.latestVersion || null;
  return !isUpgradedVersionConfirmed(row.device.connected, row.firmware, targetVersion);
}

export function getControlTransport(device?: OtaDevice | null) {
  return device?.controlConnection || device?.connectionType || null;
}

export function isLegacyBleOta(device?: OtaDevice | null) {
  return getControlTransport(device) === 'ble'
    && device?.connections?.find((connection) => connection.type === 'ble' && connection.connected)?.otaSupported === false;
}

export function getOtaTransportLabelKey(transport?: string | null) {
  switch (transport) {
    case 'ble': return 'firmware.transportBle';
    case 'mqtt': return 'firmware.transportWifi';
    case 'serial': return 'devices.serial';
    default: return '';
  }
}

export function isOtaBusy(status?: string) {
  return ['requested', 'start', 'downloading', 'awaiting_reboot'].includes(status || '');
}

export function isOtaProgressTimedOut(status: OtaProgress | null | undefined, now: number) {
  if (!status || status.active === false || !isOtaBusy(status.status)) return false;
  const isBle = status.transport === 'ble';
  if (isBle && status.status === 'requested') return false;
  if (status.status === 'awaiting_reboot' && status.rebootDeadlineAt) {
    const deadline = Date.parse(status.rebootDeadlineAt);
    if (Number.isFinite(deadline)) return now > deadline + 5000;
  }
  const updatedAt = status.updatedAt ? Date.parse(status.updatedAt) : NaN;
  const timeoutMs = isBle ? BLE_OTA_PROGRESS_TIMEOUT_MS : OTA_PROGRESS_TIMEOUT_MS;
  return !Number.isFinite(updatedAt) || now - updatedAt > timeoutMs;
}

export function isOtaActive(status: OtaProgress | null | undefined, now: number) {
  return !!status && status.active !== false && isOtaBusy(status.status)
    && (status.transport === 'ble' || !isOtaProgressTimedOut(status, now));
}

export function isOtaStale(status: OtaProgress | null | undefined, now: number) {
  return status?.transport === 'ble' && isOtaProgressTimedOut(status, now);
}

export function canCancelBleOta(status: OtaProgress | null | undefined) {
  return !!status && status.transport === 'ble' && status.active !== false
    && ['requested', 'start', 'downloading'].includes(status.status || '')
    && status.stage !== 'verifying' && status.stage !== 'finishing'
    && status.stage !== 'awaiting_reboot' && status.stage !== 'confirming_version'
    && !(status.status === 'downloading' && (status.progress ?? 0) >= 99);
}

export function isUpgradedVersionConfirmed(
  connected: boolean,
  firmware: FirmwareSummary | null,
  targetVersion: string | null,
) {
  return connected && !!firmware?.currentVersion
    && (isSameFirmwareVersion(firmware.currentVersion, targetVersion)
      || (firmware.supported !== false && !firmware.updateAvailable));
}

export function isAwaitingRebootConfirmation(
  status: OtaProgress | null | undefined,
  connected: boolean,
  firmware: FirmwareSummary | null,
  now: number = Date.now(),
) {
  if (!status) return false;
  if (status.status === 'awaiting_reboot' && status.active !== false) return true;
  if (status.status !== 'success') return false;
  if (status.versionConfirmed === true) return false;
  if (isUpgradedVersionConfirmed(connected, firmware, status.firmwareVersion ?? null)) return false;
  const updatedAt = status.updatedAt ? Date.parse(status.updatedAt) : NaN;
  if (!Number.isFinite(updatedAt)) return false;
  return now - updatedAt <= BLE_OTA_PROGRESS_TIMEOUT_MS;
}

export function canUpgradeBatchRow(
  row: {
    device: OtaDevice & { connected: boolean };
    firmware: {
      supported: boolean;
      updateAvailable: boolean;
      currentVersion: string | null;
      latestVersion: string | null;
    };
    status: OtaProgress;
  },
  now: number,
  pendingUpgrade?: { targetVersion: string | null; attempts?: number } | null,
) {
  if (!row.device.connected) return false;
  if (isLegacyBleOta(row.device)) return false;
  if (!row.firmware.supported || !row.firmware.updateAvailable) return false;
  if (isOtaActive(row.status, now)) return false;
  if (isAwaitingRebootConfirmation(row.status, row.device.connected, row.firmware, now)) return false;
  if (pendingUpgrade) {
    const confirmed = isUpgradedVersionConfirmed(row.device.connected, row.firmware, pendingUpgrade.targetVersion);
    const newerReleaseAvailable = !!row.firmware.latestVersion
      && !!pendingUpgrade.targetVersion
      && !isSameFirmwareVersion(row.firmware.latestVersion, pendingUpgrade.targetVersion);
    if (!confirmed && !newerReleaseAvailable && (pendingUpgrade.attempts ?? 0) < 15) return false;
  }
  return true;
}
