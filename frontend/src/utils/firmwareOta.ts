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
}

const OTA_PROGRESS_TIMEOUT_MS = 20000;
const BLE_OTA_PROGRESS_TIMEOUT_MS = 90000;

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
  return ['requested', 'start', 'downloading'].includes(status || '');
}

export function isOtaProgressTimedOut(status: OtaProgress | null | undefined, now: number) {
  if (!status || status.active === false || !isOtaBusy(status.status)) return false;
  const isBle = status.transport === 'ble';
  if (isBle && status.status === 'requested') return false;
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
  return !!status && status.transport === 'ble' && status.active !== false && isOtaBusy(status.status)
    && status.stage !== 'verifying' && status.stage !== 'finishing'
    && !(status.status === 'downloading' && (status.progress ?? 0) >= 99);
}

export function isUpgradedVersionConfirmed(
  connected: boolean,
  firmware: { currentVersion: string | null; updateAvailable: boolean; supported?: boolean } | null,
  targetVersion: string | null,
) {
  return connected && !!firmware?.currentVersion
    && (firmware.currentVersion === targetVersion || (firmware.supported !== false && !firmware.updateAvailable));
}
