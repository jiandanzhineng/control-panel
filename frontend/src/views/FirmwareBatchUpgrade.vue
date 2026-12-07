<template>
  <div class="firmware-batch-page">
    <el-card class="summary-card" shadow="never">
      <div class="summary-header">
        <div class="summary-actions">
          <el-button :icon="Refresh" :loading="loading" @click="loadBatchFirmware">
            {{ loading ? t('firmware.checking') : t('firmware.refreshCheck') }}
          </el-button>
          <el-button
            type="primary"
            :icon="Upload"
            :loading="batchUpdating"
            :disabled="upgradeTargets.length === 0 || loading || blinkLoading"
            @click="startBatchUpgrade"
          >
            {{ t('firmware.batchUpgrade') }} {{ upgradeTargets.length ? `(${upgradeTargets.length})` : '' }}
          </el-button>
          <el-button
            type="success"
            :icon="Sunny"
            :loading="blinkLoading"
            :disabled="latestRows.length === 0 || loading || batchUpdating"
            @click="blinkLatestDevices"
          >
            {{ t('firmware.blinkLatest') }} {{ latestRows.length ? `(${latestRows.length})` : '' }}
          </el-button>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat-item">
          <span class="stat-label">{{ t('devices.online') }}</span>
          <strong>{{ rows.length }}</strong>
        </div>
        <div class="stat-item stat-warning">
          <span class="stat-label">{{ t('firmware.needUpgrade') }}</span>
          <strong>{{ upgradeTargets.length }}</strong>
        </div>
        <div class="stat-item stat-success">
          <span class="stat-label">{{ t('firmware.alreadyLatest') }}</span>
          <strong>{{ latestCount }}</strong>
        </div>
        <div class="stat-item stat-muted">
          <span class="stat-label">{{ t('firmware.unsupported') }}</span>
          <strong>{{ unsupportedCount }}</strong>
        </div>
      </div>
    </el-card>

    <el-alert
      v-if="loadError"
      :title="loadError"
      type="error"
      :closable="false"
      show-icon
      class="page-alert"
    />

    <el-card shadow="never">
      <template #header>
        <div class="table-header">
          <span>{{ t('firmware.onlineStatus') }}</span>
          <el-tag :type="streamConnected ? 'success' : 'info'" size="small">
            {{ streamConnected ? t('firmware.streamOn') : t('firmware.streamOff') }}
          </el-tag>
        </div>
      </template>

      <el-table
        :data="rows"
        v-loading="loading"
        class="desktop-table"
        :empty-text="t('devices.emptyOnline')"
        style="width: 100%"
      >
        <el-table-column :label="t('common.device')" min-width="180">
          <template #default="{ row }">
            <div class="device-cell">
              <strong>{{ formatDeviceName(row.device) }}</strong>
              <span>{{ row.device.id }}</span>
              <el-tag v-if="transportLabel(row)" size="small" effect="plain">{{ t(transportLabel(row)) }}</el-tag>
            </div>
          </template>
        </el-table-column>

        <el-table-column :label="t('common.type')" width="130">
          <template #default="{ row }">
            {{ deviceTypeName(row.device.type) }}
          </template>
        </el-table-column>

        <el-table-column :label="t('firmware.currentVersion')" width="130">
          <template #default="{ row }">
            {{ row.firmware.currentVersion || t('common.unknown') }}
          </template>
        </el-table-column>

        <el-table-column :label="t('firmware.latestVersion')" width="130">
          <template #default="{ row }">
            {{ row.firmware.latestVersion || '-' }}
          </template>
        </el-table-column>

        <el-table-column :label="t('firmware.versionStatus')" width="130">
          <template #default="{ row }">
            <el-tag :type="getVersionTagType(row)" size="small">
              {{ getVersionLabel(row) }}
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column :label="t('firmware.upgradeStatus')" min-width="220">
          <template #default="{ row }">
            <div class="status-cell">
              <div class="status-row">
                <el-tag :type="getOtaStatusTagType(row.status.status)" size="small">
                  {{ getOtaStatusLabel(row.status.stage || row.status.status) }}
                </el-tag>
                <span>{{ getStatusMessage(row) }}</span>
              </div>
              <el-progress
                v-if="showProgress(row.status.status)"
                :percentage="getProgress(row.status)"
                :status="getProgressStatus(row.status.status)"
              />
            </div>
          </template>
        </el-table-column>

        <el-table-column :label="t('common.actions')" width="150" align="center">
          <template #default="{ row }">
            <el-button
              v-if="canAbortRow(row)"
              type="danger"
              plain
              size="small"
              :loading="abortingIds.has(row.device.id)"
              @click="abortRow(row)"
            >
              {{ t('firmware.cancelBle') }}
            </el-button>
            <el-button
              v-else
              type="primary"
              size="small"
              :disabled="!canUpgradeRow(row) || batchUpdating"
              @click="upgradeOne(row)"
            >
              {{ t(isLegacyBleOta(row.device) ? 'firmware.legacyBleLabel' : 'firmware.upgrade') }}
            </el-button>
          </template>
        </el-table-column>
      </el-table>

      <div class="mobile-list">
        <div v-for="row in rows" :key="row.device.id" class="device-card">
          <div class="card-top">
            <div class="device-cell">
              <strong>{{ formatDeviceName(row.device) }}</strong>
              <span>{{ deviceTypeName(row.device.type) }} · {{ row.device.id }}</span>
              <el-tag v-if="transportLabel(row)" size="small" effect="plain">{{ t(transportLabel(row)) }}</el-tag>
            </div>
            <el-tag :type="getVersionTagType(row)" size="small">
              {{ getVersionLabel(row) }}
            </el-tag>
          </div>

          <div class="card-grid">
            <span>{{ t('firmware.currentVersion') }}</span>
            <strong>{{ row.firmware.currentVersion || t('common.unknown') }}</strong>
            <span>{{ t('firmware.latestVersion') }}</span>
            <strong>{{ row.firmware.latestVersion || '-' }}</strong>
          </div>

          <div class="status-cell">
            <div class="status-row">
              <el-tag :type="getOtaStatusTagType(row.status.status)" size="small">
                {{ getOtaStatusLabel(row.status.stage || row.status.status) }}
              </el-tag>
              <span>{{ getStatusMessage(row) }}</span>
            </div>
            <el-progress
              v-if="showProgress(row.status.status)"
              :percentage="getProgress(row.status)"
              :status="getProgressStatus(row.status.status)"
            />
          </div>

          <el-button
            v-if="canAbortRow(row)"
            type="danger"
            plain
            size="small"
            :loading="abortingIds.has(row.device.id)"
            @click="abortRow(row)"
          >
            {{ t('firmware.cancelBle') }}
          </el-button>
          <el-button
            v-else
            type="primary"
            size="small"
            :disabled="!canUpgradeRow(row) || batchUpdating"
            @click="upgradeOne(row)"
          >
            {{ t(isLegacyBleOta(row.device) ? 'firmware.legacyBleLabel' : 'firmware.upgrade') }}
          </el-button>
        </div>
        <el-empty v-if="!loading && rows.length === 0" :description="t('devices.emptyOnline')" />
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Refresh, Sunny, Upload } from '@element-plus/icons-vue';
import { track } from '../analytics';
import {
  applyConfirmedVersionToFirmware, canCancelBleOta, canUpgradeBatchRow,
  getControlTransport, getOtaStatusMessageKey, getOtaTransportLabelKey, isLegacyBleOta,
  isOtaActive, isOtaBusy, isOtaProgressTimedOut, isOtaStale, nextOfflineSuccessTracking,
  resolveSnapshotFirmware, shouldTrackBatchRowRefresh, type TrackedUpgradeEntry,
} from '../utils/firmwareOta';

const { t } = useI18n();

function deviceTypeName(type?: string) {
  if (!type) return '';
  const key = `deviceTypes.${type}`;
  const translated = t(key);
  return translated === key ? (deviceTypeMap.value[type] || type) : translated;
}

interface Device {
  id: string;
  name: string;
  nickname?: string;
  type: string;
  connected: boolean;
  controlConnection?: string | null;
  connectionType?: string | null;
  connections?: Array<{ type: string; connected: boolean; otaSupported?: boolean; firmwareVersion?: string }>;
  lastReport: string | null;
  data: Record<string, any>;
}

interface FirmwareInfo {
  supported: boolean;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  manifestGeneratedAt: string | null;
  commit: string | null;
  firmware: null | {
    device: string;
    kind: string;
    filename: string;
    objectKey: string;
    url: string;
    sizeBytes: number;
    sha256: string;
  };
}

interface OtaStatus {
  stage?: string;
  active?: boolean;
  transport?: string | null;
  deviceId: string;
  status: string;
  progress: number | null;
  msg: string;
  updatedAt: string | null;
  firmwareVersion: string | null;
  filename: string | null;
  url: string | null;
  doneConfirmed?: boolean;
  versionConfirmed?: boolean;
  committed?: boolean;
  confirmedVersion?: string;
  reportedVersion?: string;
  rebootDeadlineAt?: string | null;
  code?: string;
}

interface BatchRow {
  device: Device;
  firmware: FirmwareInfo;
  status: OtaStatus;
}

interface BatchUpdateResult {
  deviceId: string;
  ok: boolean;
  skipped: boolean;
  failed: boolean;
  status?: OtaStatus;
  error?: {
    code: string;
    message: string;
    status: number;
  };
}

const rows = ref<BatchRow[]>([]);
const deviceTypeMap = ref<Record<string, string>>({});
const loading = ref(false);
const batchUpdating = ref(false);
const abortingIds = ref(new Set<string>());
const blinkLoading = ref(false);
const loadError = ref('');
const statusEventSource = ref<EventSource | null>(null);
const streamConnected = ref(false);
const otaStatusNow = ref(Date.now());
const otaStatusTimer = ref<number | null>(null);
const recentlyUpgradedIds = ref(new Map<string, TrackedUpgradeEntry>());
const rowStateGenerations = new Map<string, number>();
const snapshotLifetime = new AbortController();
let refreshingStatuses = false;
let nextStatusRefreshAt = 0;
let pollingVersions = false;
let nextVersionPollAt = 0;

function bumpRowGeneration(id: string) {
  rowStateGenerations.set(id, (rowStateGenerations.get(id) || 0) + 1);
}

const upgradeTargets = computed(() => rows.value.filter(canUpgradeRow));
const latestRows = computed(() => rows.value.filter(isLatestRow));
const latestCount = computed(() => latestRows.value.length);
const unsupportedCount = computed(() => rows.value.filter((row) => !row.firmware.supported || isLegacyBleOta(row.device)).length);

onMounted(async () => {
  startOtaStatusTimer();
  await Promise.all([loadDeviceTypes(), loadBatchFirmware()]);
});

onUnmounted(() => {
  snapshotLifetime.abort();
  closeStatusStream();
  stopOtaStatusTimer();
});

async function loadDeviceTypes() {
  const res = await fetch('/api/device-types');
  if (!res.ok) throw new Error(t('firmware.typesFailed'));
  deviceTypeMap.value = await res.json();
}

async function loadBatchFirmware() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await fetch('/api/devices/firmware/batch?scope=online', { signal: snapshotLifetime.signal });
    const data = await res.json();
    if (snapshotLifetime.signal.aborted) return;
    if (!res.ok || data.error) throw new Error(data.error?.message || data.message || t('firmware.batchCheckFailed'));
    const online: BatchRow[] = Array.isArray(data.devices) ? data.devices : [];
    const onlineIds = new Set(online.map((row) => row.device.id));
    const pendingReconnect = rows.value
      .filter((row) => recentlyUpgradedIds.value.has(row.device.id) && !onlineIds.has(row.device.id))
      .map((row) => ({ ...row, device: { ...row.device, connected: false } }));
    rows.value = [...online, ...pendingReconnect];
    for (const row of rows.value) {
      bumpRowGeneration(row.device.id);
      trackUpgradedRow(row);
    }
    setupStatusStream();
  } catch (error: any) {
    if (snapshotLifetime.signal.aborted) return;
    loadError.value = error?.message || t('firmware.batchCheckFailed');
    rows.value = [];
    closeStatusStream();
  } finally {
    loading.value = false;
  }
}

function setupStatusStream() {
  closeStatusStream();
  const ids = rows.value.map((row) => row.device.id);
  if (ids.length === 0) return;

  const eventSource = new EventSource(`/api/devices/firmware/batch/status-stream?ids=${encodeURIComponent(ids.join(','))}`);
  const handleStatus = (event: MessageEvent) => {
    try {
      const status = JSON.parse(event.data);
      updateRowStatus(status);
    } catch (error) {
      console.error('解析批量 OTA 状态失败:', error);
    }
  };

  eventSource.addEventListener('status', handleStatus);
  eventSource.onmessage = handleStatus;
  eventSource.onopen = () => {
    streamConnected.value = true;
  };
  eventSource.onerror = () => {
    streamConnected.value = false;
  };

  statusEventSource.value = eventSource;
}

function closeStatusStream() {
  if (statusEventSource.value) {
    statusEventSource.value.close();
    statusEventSource.value = null;
  }
  streamConnected.value = false;
}

function startOtaStatusTimer() {
  stopOtaStatusTimer();
  otaStatusTimer.value = window.setInterval(() => {
    otaStatusNow.value = Date.now();
    if (loading.value) return;
    if (!refreshingStatuses && otaStatusNow.value >= nextStatusRefreshAt) {
      const staleIds = rows.value
        .filter((row) => isOtaStale(row.status, otaStatusNow.value))
        .map((row) => row.device.id);
      if (staleIds.length) void refreshBatchStatuses(staleIds);
    }
    if (!pollingVersions && otaStatusNow.value >= nextVersionPollAt
        && [...recentlyUpgradedIds.value.values()].some((upgrade) => upgrade.attempts < 15)) {
      void refreshUpgradedRows();
    }
  }, 1000);
}

function stopOtaStatusTimer() {
  if (otaStatusTimer.value) {
    clearInterval(otaStatusTimer.value);
    otaStatusTimer.value = null;
  }
}

function resolveDeviceVersion(device: Device, fallback: string | null) {
  const bleVersion = getControlTransport(device) === 'ble'
    ? device.connections?.find((conn) => conn.type === 'ble' && conn.connected)?.firmwareVersion
    : undefined;
  const raw = bleVersion ?? device.data?.ver;
  if (raw !== undefined && raw !== null && raw !== '') return String(raw);
  return fallback;
}

function updateRowStatus(status: OtaStatus) {
  let needImmediateRefresh = false;
  bumpRowGeneration(status.deviceId);
  rows.value = rows.value.map((row) => {
    if (row.device.id !== status.deviceId) return row;
    const nextFirmware = status.status === 'success' && status.versionConfirmed === true && status.confirmedVersion
      ? applyConfirmedVersionToFirmware(row.firmware, status.confirmedVersion)
      : row.firmware;
    const next = { ...row, firmware: nextFirmware, status };
    if (!shouldTrackBatchRowRefresh(next)) {
      recentlyUpgradedIds.value.delete(row.device.id);
    } else if (
      status.status === 'success' && status.versionConfirmed === true && !next.device.connected
    ) {
      const targetVersion = status.confirmedVersion || status.firmwareVersion || next.firmware.latestVersion;
      const tracking = nextOfflineSuccessTracking(
        recentlyUpgradedIds.value.get(row.device.id),
        targetVersion,
        status.updatedAt ?? null,
      );
      recentlyUpgradedIds.value.set(row.device.id, tracking.entry);
      if (tracking.shouldTriggerImmediateRefresh) needImmediateRefresh = true;
    } else if (
      (status.status === 'awaiting_reboot' || status.status === 'success')
      && row.status.status !== status.status
    ) {
      trackUpgradedRow(next);
    }
    return next;
  });
  if (needImmediateRefresh && !pollingVersions && !loading.value) {
    void refreshUpgradedRows();
  }
}

function trackUpgradedRow(row: BatchRow) {
  const id = row.device.id;
  if (!shouldTrackBatchRowRefresh(row)) {
    recentlyUpgradedIds.value.delete(id);
    return;
  }
  const targetVersion = row.status.confirmedVersion || row.status.firmwareVersion || row.firmware.latestVersion;
  const existing = recentlyUpgradedIds.value.get(id);
  if (existing?.targetVersion !== targetVersion) {
    recentlyUpgradedIds.value.set(id, {
      targetVersion,
      updatedAt: row.status.updatedAt ?? null,
      attempts: 0,
    });
  }
}

async function refreshBatchStatuses(ids: string[]) {
  if (refreshingStatuses || !ids.length) return;
  refreshingStatuses = true;
  nextStatusRefreshAt = Date.now() + 3000;
  const previous = new Map(rows.value.map((row) => [row.device.id, row.status]));
  const signal = AbortSignal.any([snapshotLifetime.signal, AbortSignal.timeout(5000)]);
  try {
    await Promise.allSettled(ids.map(async (id) => {
      const res = await fetch(`/api/devices/${encodeURIComponent(id)}/firmware/status`, { signal });
      if (!res.ok) return;
      const status: OtaStatus = await res.json();
      if (!signal.aborted && status.deviceId === id
          && rows.value.find((row) => row.device.id === id)?.status === previous.get(id)) updateRowStatus(status);
    }));
  } finally {
    refreshingStatuses = false;
  }
}

async function refreshUpgradedRows() {
  pollingVersions = true;
  nextVersionPollAt = Date.now() + 3000;
  for (const upgrade of recentlyUpgradedIds.value.values()) {
    if (upgrade.attempts < 15) upgrade.attempts++;
  }
  const generationSnapshot = new Map(
    rows.value.map((row) => [row.device.id, rowStateGenerations.get(row.device.id) || 0]),
  );
  const signal = AbortSignal.any([snapshotLifetime.signal, AbortSignal.timeout(3000)]);
  try {
    // Poll local device state only so version confirmation does not depend on remote manifest latency.
    const res = await fetch('/api/devices', { signal });
    if (!res.ok) return;
    const devices: Device[] = await res.json();
    if (signal.aborted || loading.value || !Array.isArray(devices)) return;
    const snapshots = new Map<string, Device>(devices.map((device) => [device.id, device]));
    rows.value = rows.value.map((row) => {
      const id = row.device.id;
      const upgrade = recentlyUpgradedIds.value.get(id);
      const snapshot = snapshots.get(id);
      if (!upgrade || !snapshot) return row;
      // Ignore stale /api/devices snapshots if SSE updated this row while the request was in flight.
      if ((rowStateGenerations.get(id) || 0) !== generationSnapshot.get(id)) return row;
      const snapshotVersion = resolveDeviceVersion(snapshot, row.firmware.currentVersion);
      const nextFirmware: FirmwareInfo = resolveSnapshotFirmware(row.firmware, row.status, snapshotVersion);
      const nextRow = { ...row, device: snapshot, firmware: nextFirmware };
      if (!shouldTrackBatchRowRefresh(nextRow)) {
        recentlyUpgradedIds.value.delete(id);
      }
      return nextRow;
    });
  } catch (_) {
    // Keep the last state when the backend cannot be reached.
  } finally {
    pollingVersions = false;
  }
}

async function startBatchUpgrade() {
  const targets = upgradeTargets.value;
  if (targets.length === 0) return;

  try {
    const latestVersions = [...new Set(targets.map((row) => row.firmware.latestVersion).filter(Boolean))].join(t('common.sep'));
    await ElMessageBox.confirm(
      t('firmware.confirmBatch', { n: targets.length, versions: latestVersions ? `（${latestVersions}）` : '' }),
      t('firmware.confirmTitle'),
      {
        confirmButtonText: t('firmware.startUpgrade'),
        cancelButtonText: t('common.cancel'),
        type: 'warning',
      }
    );

    const confirmedIds = new Set(targets.map((row) => row.device.id));
    const eligibleIds = upgradeTargets.value.map((row) => row.device.id).filter((id) => confirmedIds.has(id));
    if (!eligibleIds.length) return;
    await updateDevices(eligibleIds);
    track('firmware_upgrade', { batch_count: eligibleIds.length });
  } catch (error: any) {
    if (error !== 'cancel' && error !== 'close') {
      ElMessage.error(error?.message || t('firmware.batchFailed'));
    }
  }
}

async function upgradeOne(row: BatchRow) {
  if (!canUpgradeRow(row)) return;
  try {
    await updateDevices([row.device.id]);
  } catch (error: any) {
    ElMessage.error(error?.message || t('firmware.sendFailed'));
  }
}

async function abortRow(row: BatchRow) {
  const id = row.device.id;
  if (!canAbortRow(row) || abortingIds.value.has(id)) return;
  abortingIds.value.add(id);
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(id)}/firmware/abort`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error?.message || t('firmware.cancelFailed'));
    if (data.status && rows.value.find((item) => item.device.id === id)?.status === row.status) {
      updateRowStatus(data.status);
    }
  } catch (error: any) {
    ElMessage.error(error?.message || t('firmware.cancelFailed'));
  } finally {
    abortingIds.value.delete(id);
  }
}

async function updateDevices(deviceIds: string[]) {
  batchUpdating.value = true;
  const previousById = new Map(rows.value.map((row) => [row.device.id, row.status]));
  try {
    const res = await fetch('/api/devices/firmware/batch/update-latest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error?.message || data.message || t('firmware.otaFailed'));

    applyBatchResults(data.results || [], previousById);
    ElMessage.success(t('firmware.sentCount', { n: data.requestedCount || 0 }));
    if (data.failedCount) ElMessage.warning(t('firmware.failCount', { n: data.failedCount }));
  } finally {
    batchUpdating.value = false;
  }
}

async function blinkLatestDevices() {
  const targets = latestRows.value;
  if (targets.length === 0) return;

  try {
    blinkLoading.value = true;
    const res = await fetch('/api/devices/firmware/batch/blink-latest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error?.message || data.message || t('firmware.blinkFailed'));

    ElMessage.success(t('firmware.blinkSent', { n: data.requestedCount || 0 }));
    if (data.failedCount) ElMessage.warning(t('firmware.failCount', { n: data.failedCount }));
    if (!data.requestedCount && data.skippedCount) ElMessage.info(t('firmware.blinkNone'));
  } catch (error: any) {
    ElMessage.error(error?.message || t('firmware.blinkFailed'));
  } finally {
    blinkLoading.value = false;
  }
}

function applyBatchResults(results: BatchUpdateResult[], previousById: Map<string, OtaStatus>) {
  const resultMap = new Map(results.map((result) => [result.deviceId, result]));
  rows.value = rows.value.map((row) => {
    const result = resultMap.get(row.device.id);
    if (!result || (row.status.updatedAt && row.status !== previousById.get(row.device.id))) return row;
    if (result.status) {
      const next = { ...row, status: result.status };
      trackUpgradedRow(next);
      return next;
    }
    if (result.error?.code === 'OTA_ALREADY_IN_PROGRESS') return row;
    if (result.error) {
      return {
        ...row,
        status: {
          ...row.status,
          status: result.failed ? 'failed' : row.status.status,
          ...(result.failed && { stage: 'failed', active: false }),
          msg: result.error.message,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    return row;
  });
  void refreshBatchStatuses(results.filter((result) => result.error?.code === 'OTA_ALREADY_IN_PROGRESS')
    .map((result) => result.deviceId));
}

function isLatestRow(row: BatchRow) {
  return row.device.connected
    && row.firmware.supported
    && !isLegacyBleOta(row.device)
    && !!row.firmware.currentVersion
    && !row.firmware.updateAvailable;
}

function canUpgradeRow(row: BatchRow) {
  return canUpgradeBatchRow(row, otaStatusNow.value, recentlyUpgradedIds.value.get(row.device.id));
}

function canAbortRow(row: BatchRow) {
  return canCancelBleOta(row.status);
}

function transportLabel(row: BatchRow) {
  return getOtaTransportLabelKey(
    (isOtaBusy(row.status.status) ? row.status.transport : getControlTransport(row.device)) || row.status.transport,
  );
}

function isTimedOutOtaStatus(status: OtaStatus | null | undefined) {
  return isOtaProgressTimedOut(status, otaStatusNow.value);
}

function getVersionLabel(row: BatchRow) {
  if (!row.firmware.supported || isLegacyBleOta(row.device)) return t('firmware.unsupported');
  if (!row.firmware.currentVersion && row.firmware.latestVersion) return t('firmware.needConfirm');
  return row.firmware.updateAvailable ? t('firmware.needUpgrade') : t('firmware.alreadyLatest');
}

function getVersionTagType(row: BatchRow): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  if (!row.firmware.supported || isLegacyBleOta(row.device)) return 'info';
  if (!row.firmware.currentVersion && row.firmware.latestVersion) return 'warning';
  return row.firmware.updateAvailable ? 'warning' : 'success';
}

function getRowSummary(row: BatchRow) {
  if (!row.firmware.supported) return t('firmware.noOta');
  if (row.firmware.updateAvailable) return t('firmware.canUpgradeTo', { version: row.firmware.latestVersion || t('firmware.latestVersionWord') });
  return t('firmware.alreadyLatestMsg');
}

function getStatusMessage(row: BatchRow) {
  if (isLegacyBleOta(row.device)) return t('firmware.legacyBleHint');
  if (isOtaStale(row.status, otaStatusNow.value)) return t('firmware.syncingStatus');
  if (isTimedOutOtaStatus(row.status)) return t('firmware.timeout');
  const codeKey = getOtaStatusMessageKey(row.status);
  if (codeKey) return t(codeKey);
  return row.status.msg || getRowSummary(row);
}

function getOtaStatusLabel(status?: string) {
  const key = `firmware.${status || 'idle'}`;
  const translated = t(key);
  return translated === key ? (status || t('firmware.idle')) : translated;
}

function getOtaStatusTagType(status?: string): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  if (status === 'success') return 'success';
  if (status === 'failed') return 'danger';
  if (isOtaBusy(status)) return 'warning';
  return 'info';
}

function showProgress(status?: string) {
  return ['requested', 'start', 'downloading', 'awaiting_reboot', 'success', 'failed'].includes(status || '');
}

function getProgress(status: OtaStatus) {
  if (typeof status.progress === 'number') return status.progress;
  if (status.status === 'awaiting_reboot') return 99;
  if (status.status === 'success') return 100;
  return 0;
}

function getProgressStatus(status?: string): 'success' | 'exception' | 'warning' | undefined {
  if (status === 'success') return 'success';
  if (status === 'failed') return 'exception';
  if (status === 'requested' || status === 'start' || status === 'awaiting_reboot') return 'warning';
  return undefined;
}

function formatDeviceName(device: Device) {
  if (device.nickname) return `${device.nickname}-${String(device.id).slice(-4)}`;
  return device.name || device.id;
}
</script>

<style scoped>
.firmware-batch-page {
  width: 100%;
  max-width: 1200px;
  margin: 0 auto;
  box-sizing: border-box;
}

.summary-card {
  margin-bottom: 16px;
}

.summary-header,
.table-header,
.status-row,
.card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.summary-header {
  margin-bottom: 18px;
  flex-wrap: wrap;
}

.summary-title h2 {
  margin: 0;
  font-size: 22px;
  line-height: 1.2;
  color: var(--text-primary);
}

.summary-title span {
  display: block;
  margin-top: 4px;
  color: var(--text-secondary);
  font-size: 13px;
}

.summary-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(120px, 1fr));
  gap: 12px;
}

.stat-item {
  min-height: 76px;
  border: 1px solid #e4e7ed;
  border-radius: 8px;
  padding: 14px;
  background: var(--bg-surface);
}

.stat-label {
  display: block;
  color: var(--text-secondary);
  font-size: 13px;
  margin-bottom: 8px;
}

.stat-item strong {
  color: var(--text-primary);
  font-size: 28px;
  line-height: 1;
}

.stat-warning strong {
  color: #e6a23c;
}

.stat-success strong {
  color: #67c23a;
}

.stat-muted strong {
  color: var(--text-muted);
}

.page-alert {
  margin-bottom: 16px;
}

.device-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.device-cell strong {
  color: var(--text-primary);
  font-size: 14px;
  word-break: break-all;
}

.device-cell span {
  color: var(--text-muted);
  font-size: 12px;
  word-break: break-all;
}

.status-cell {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.status-row {
  justify-content: flex-start;
}

.status-row span:last-child {
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.4;
}

.mobile-list {
  display: none;
}

.device-card {
  border: 1px solid #e4e7ed;
  border-radius: 8px;
  padding: 14px;
  background: var(--bg-surface);
  margin-bottom: 12px;
}

.card-top {
  align-items: flex-start;
  margin-bottom: 12px;
}

.card-grid {
  display: grid;
  grid-template-columns: 80px 1fr;
  gap: 8px 12px;
  margin-bottom: 12px;
  color: var(--text-secondary);
  font-size: 13px;
}

.card-grid strong {
  color: var(--text-primary);
  word-break: break-all;
}

.device-card .el-button {
  width: 100%;
  margin-top: 12px;
}

@media (max-width: 768px) {
  .summary-header,
  .summary-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .summary-actions .el-button {
    width: 100%;
    margin-left: 0;
  }

  .stat-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .desktop-table {
    display: none;
  }

  .mobile-list {
    display: block;
  }
}

@media (max-width: 480px) {
  .stat-grid {
    grid-template-columns: 1fr;
  }
}
</style>
