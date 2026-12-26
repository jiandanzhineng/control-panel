<template>
  <div class="play-config-page game-config-surface">
    <el-card shadow="never" class="config-header-card">
      <template #header>
        <div class="card-header">
          <el-icon><Setting /></el-icon>
          <span>{{ t('playConfig.title') }}</span>
          <el-tag class="carrier-type-tag" size="small" :type="carrierType === 'game' ? 'primary' : 'success'">
            {{ carrierType === 'game' ? t('plays.game') : t('plays.plugin') }}
          </el-tag>
        </div>
      </template>
      <div class="play-overview">
        <div class="play-basic-info">
          <h2 class="play-title">{{ title }}</h2>
          <p v-if="play?.description" class="play-description">{{ play?.description }}</p>
          <div class="play-meta">
            <template v-if="carrierType === 'plugin'">
              <el-tag size="small" type="info">{{ hostOf(play?.homeUrl) || t('plays.noSite') }}</el-tag>
              <el-tag size="small">{{ t('plays.version', { version: play?.version || '-' }) }}</el-tag>
            </template>
            <template v-else>
              <el-tag size="small" type="info">{{ t('plays.version', { version: play?.version || '-' }) }}</el-tag>
              <el-tag size="small" type="success">{{ t('plays.lastPlayed', { time: formatLastPlayed(play?.lastPlayed) }) }}</el-tag>
            </template>
          </div>
          <el-alert
            v-if="playHowTo"
            class="howto-alert"
            type="info"
            :closable="false"
            show-icon
          >
            <template #title>{{ t('playConfig.howTo') }}</template>
            <div class="howto-body">{{ playHowTo }}</div>
          </el-alert>
          <el-alert
            v-if="localModelNotices.length"
            class="local-model-alert"
            type="success"
            :closable="false"
            show-icon
          >
            <template #title>{{ t('playConfig.localModels') }}</template>
            <div v-for="notice in localModelNotices" :key="notice.id" class="local-model-line">
              <span>{{ t('playConfig.localModelLine', { name: notice.title, state: modelStateText(notice.state) }) }}</span>
              <el-button link type="primary" @click="goLocalModels">
                {{ notice.state === 'absent' ? t('playConfig.localModelDownload') : t('playConfig.localModelOpen') }}
              </el-button>            </div>
          </el-alert>
        </div>
        <div class="loading-status">
          <div v-if="loadingAll" class="loading-info">
            <el-icon class="is-loading"><Loading /></el-icon>
            <span>{{ t(preparingGame ? 'playConfig.preparingGame' : 'common.loading') }}</span>
          </div>
          <el-alert
            v-if="error"
            :title="error"
            type="error"
            :closable="false"
            show-icon
          />
          <el-button v-if="error" :icon="Refresh" @click="reloadConfig">{{ t('common.retry') }}</el-button>
        </div>
      </div>
    </el-card>

    <!-- 设备映射 -->
    <el-card shadow="never" class="device-mapping-card">
      <template #header>
        <div class="card-header">
          <el-icon><Connection /></el-icon>
          <span>{{ t('playConfig.mapping') }}</span>
          <el-button class="mapping-refresh" size="small" :icon="Refresh" :loading="loadingDevices" @click="refreshDevices">
            {{ t('playConfig.refreshDevices') }}
          </el-button>
        </div>
      </template>
      <div v-if="loadingDevices" class="loading-container">
        <el-skeleton :rows="3" animated />
      </div>
      <el-alert
        v-else-if="deviceError"
        :title="deviceError"
        type="error"
        :closable="false"
        show-icon
      />
      <div v-else>
        <!-- 桌面端表格布局 -->
        <el-table :data="deviceMappings" stripe style="width: 100%">
          <el-table-column prop="roleName" :label="t('playConfig.role')" width="200">
            <template #default="{ row }">
              <div class="role-info">
                <strong>{{ row.roleLabel || row.roleName }}</strong>
                <div class="role-description">
                  <span v-if="row.roleLabel && row.roleName && row.roleLabel !== row.roleName" class="role-id">{{ row.roleName }}</span>
                  <span v-if="row.capabilities && row.capabilities.length">{{ t('playConfig.capabilityPrefix', { caps: formatCapabilities(row.capabilities) }) }}</span>
                </div>
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('playConfig.mappedDevices')" width="380">
            <template #default="{ row }">
              <el-checkbox-group v-model="row.deviceIds" @change="updateMapping(row)" style="display:flex;flex-wrap:wrap;gap:8px">
                <el-checkbox
                  v-for="device in getAvailableDevicesForRole(row)"
                  :key="device.id"
                  :value="device.id"
                >{{ device.name }}</el-checkbox>
              </el-checkbox-group>
            </template>
          </el-table-column>
          <el-table-column :label="t('playConfig.deviceStatus')" width="160">
            <template #default="{ row }">
              <el-tag :type="row.required ? 'danger' : 'success'" size="small" style="margin-right:8px">{{ row.required ? t('common.required') : t('common.optional') }}</el-tag>
              <el-tag v-if="(row.deviceIds && row.deviceIds.length > 0)" type="success" size="small">{{ t('common.selectedCount', { n: row.deviceIds.length }) }}</el-tag>
              <el-tag v-else type="info" size="small">{{ t('common.unselected') }}</el-tag>
            </template>
          </el-table-column>
        </el-table>

        <!-- 移动端卡片布局 -->
        <div class="device-mapping-mobile">
          <div v-for="row in deviceMappings" :key="row.logicalId || row.roleName" class="device-card">
            <div class="device-card-header">
              <div class="device-card-title">{{ row.roleLabel || row.roleName }}</div>
              <el-tag :type="row.required ? 'danger' : 'success'" size="small" style="margin-right:8px">{{ row.required ? t('common.required') : t('common.optional') }}</el-tag>
              <el-tag v-if="(row.deviceIds && row.deviceIds.length > 0)" type="success" size="small">{{ t('common.selectedCount', { n: row.deviceIds.length }) }}</el-tag>
              <el-tag v-else type="info" size="small">{{ t('common.unselected') }}</el-tag>
            </div>
            <div class="device-card-description">
              <span v-if="row.roleLabel && row.roleName && row.roleLabel !== row.roleName">{{ t('playConfig.rolePrefix', { name: row.roleName }) }}</span>
              <span v-if="row.capabilities && row.capabilities.length">{{ t('playConfig.capabilityPrefix', { caps: formatCapabilities(row.capabilities) }) }}</span>
            </div>
            <el-checkbox-group v-model="row.deviceIds" @change="updateMapping(row)" class="device-card-select" style="display:flex;flex-direction:column;gap:8px">
              <el-checkbox
                v-for="device in getAvailableDevicesForRole(row)"
                :key="device.id"
                :value="device.id"
              >{{ device.name }}</el-checkbox>
            </el-checkbox-group>
          </div>
        </div>
      </div>
    </el-card>

    <!-- 参数配置 -->
    <el-card shadow="never" class="params-config-card">
      <template #header>
        <div class="card-header">
          <el-icon><Tools /></el-icon>
          <span>{{ t('playConfig.params') }}</span>
          <div style="margin-left:auto;display:flex;gap:8px">
            <el-button size="small" @click="resetToDefault">{{ t('playConfig.reset') }}</el-button>
          </div>
        </div>
      </template>
      <el-empty
        v-if="schemaEntries.length === 0"
        :description="t('playConfig.noParams')"
        :image-size="80"
      />
      <el-form
        v-else
        :model="parameters"
        :label-position="isMobile ? 'top' : 'right'"
        :label-width="isMobile ? undefined : '160px'"
        class="params-form"
      >
        <div
          v-for="section in basicParamSections"
          :key="section.key"
          class="param-section"
        >
          <div v-if="section.title" class="param-section-title">{{ section.title }}</div>
          <el-form-item
            v-for="p in section.items"
            :key="p.key"
            :label="p.name || p.key"
          >
            <template #label>
              <div class="param-label">
                <span>{{ p.name || p.key }}</span>
                <el-tooltip v-if="paramHelpText(p)" :content="paramHelpText(p)" placement="top">
                  <el-icon><QuestionFilled /></el-icon>
                </el-tooltip>
              </div>
            </template>

            <div class="param-control" :class="{ 'param-control--wide': p.multiline }">
              <el-input
                v-if="p.type === 'string'"
                v-model="parameters[p.key]"
                :type="p.multiline ? 'textarea' : 'text'"
                :autosize="p.multiline ? { minRows: p.rows || 4, maxRows: 12 } : undefined"
                :class="{ 'param-textarea': p.multiline }"
                :placeholder="p.placeholder || ''"
              />
              <el-input-number
                v-else-if="p.type === 'number'"
                v-model="parameters[p.key]"
                :min="p.min"
                :max="p.max"
                :step="p.step"
                :style="{ width: isMobile ? '100%' : '200px' }"
              />
              <el-select
                v-else-if="p.type === 'enum'"
                v-model="parameters[p.key]"
                :placeholder="t('playConfig.select')"
                :style="{ width: isMobile ? '100%' : '200px' }"
              >
                <el-option
                  v-for="opt in enumOptions(p)"
                  :key="String(opt.value)"
                  :label="opt.label"
                  :value="opt.value"
                />
              </el-select>
              <el-switch
                v-else-if="p.type === 'boolean'"
                v-model="parameters[p.key]"
              />
              <el-input
                v-else
                v-model="parameters[p.key]"
                :placeholder="p.placeholder || ''"
              />
              <span v-if="p.unit" class="param-unit">{{ p.unit }}</span>
              <ParamTestControl
                :param="p"
                :value="parameters[p.key]"
                :values="parameters"
                :param-defs="paramDefs"
                :mapping="deviceMapping"
                :devices="devices"
                :running="playRunning"
                :remote-mode="remoteSession.isOperatorRemote.value"
                :unsafe-confirmed="unsafeConfirmed"
                @unsafe-confirmed="unsafeConfirmed = true"
              />
            </div>

            <div v-if="p.description || p.recommended || p.default !== undefined || hasLiveTest(p)" class="param-hint">
              <div v-if="p.description" class="param-desc">{{ p.description }}</div>
              <div class="param-meta-line">
                <span v-if="p.recommended">{{ t('playConfig.recommended', { value: p.recommended }) }}</span>
                <span v-if="p.default !== undefined && !p.multiline">{{ t('playConfig.default', { value: formatDefault(p.default, p) }) }}</span>
                <span v-if="p.min !== undefined || p.max !== undefined">{{ t('playConfig.range', { value: formatRange(p) }) }}</span>
              </div>
              <ParamTestLive
                :param="p"
                :value="parameters[p.key]"
                :mapping="deviceMapping"
                :devices="devices"
                :running="playRunning"
                :remote-mode="remoteSession.isOperatorRemote.value"
                @fill="applyTestFill(p, $event)"
              />
            </div>

            <div v-if="p.required && (parameters[p.key] === undefined || parameters[p.key] === null || parameters[p.key] === '')" class="param-warning">
              <el-text type="warning" size="small">{{ t('playConfig.requiredField') }}</el-text>
            </div>
          </el-form-item>
        </div>

        <el-collapse
          v-if="advancedSchemaEntries.length > 0"
          v-model="advancedCollapseActive"
          class="advanced-collapse"
        >
          <el-collapse-item name="advanced">
            <template #title>
              <span>{{ t('playConfig.advanced', { n: advancedSchemaEntries.length }) }}</span>
            </template>

            <div
              v-for="section in advancedParamSections"
              :key="'adv-' + section.key"
              class="param-section"
            >
              <div v-if="section.title" class="param-section-title">{{ section.title }}</div>
              <el-form-item
                v-for="p in section.items"
                :key="p.key"
                :label="p.name || p.key"
              >
                <template #label>
                  <div class="param-label">
                    <span>{{ p.name || p.key }}</span>
                    <el-tooltip v-if="paramHelpText(p)" :content="paramHelpText(p)" placement="top">
                      <el-icon><QuestionFilled /></el-icon>
                    </el-tooltip>
                  </div>
                </template>

                <div class="param-control" :class="{ 'param-control--wide': p.multiline }">
                  <el-input
                    v-if="p.type === 'string'"
                    v-model="parameters[p.key]"
                    :type="p.multiline ? 'textarea' : 'text'"
                    :autosize="p.multiline ? { minRows: p.rows || 4, maxRows: 12 } : undefined"
                    :class="{ 'param-textarea': p.multiline }"
                    :placeholder="p.placeholder || ''"
                  />
                  <el-input-number
                    v-else-if="p.type === 'number'"
                    v-model="parameters[p.key]"
                    :min="p.min"
                    :max="p.max"
                    :step="p.step"
                    :style="{ width: isMobile ? '100%' : '200px' }"
                  />
                  <el-select
                    v-else-if="p.type === 'enum'"
                    v-model="parameters[p.key]"
                    :placeholder="t('playConfig.select')"
                    :style="{ width: isMobile ? '100%' : '200px' }"
                  >
                    <el-option
                      v-for="opt in enumOptions(p)"
                      :key="String(opt.value)"
                      :label="opt.label"
                      :value="opt.value"
                    />
                  </el-select>
                  <el-switch
                    v-else-if="p.type === 'boolean'"
                    v-model="parameters[p.key]"
                  />
                  <el-input
                    v-else
                    v-model="parameters[p.key]"
                    :placeholder="p.placeholder || ''"
                  />
                  <span v-if="p.unit" class="param-unit">{{ p.unit }}</span>
                  <ParamTestControl
                    :param="p"
                    :value="parameters[p.key]"
                    :values="parameters"
                    :param-defs="paramDefs"
                    :mapping="deviceMapping"
                    :devices="devices"
                    :running="playRunning"
                    :remote-mode="remoteSession.isOperatorRemote.value"
                    :unsafe-confirmed="unsafeConfirmed"
                    @unsafe-confirmed="unsafeConfirmed = true"
                  />
                </div>

                <div v-if="p.description || p.recommended || p.default !== undefined || hasLiveTest(p)" class="param-hint">
                  <div v-if="p.description" class="param-desc">{{ p.description }}</div>
                  <div class="param-meta-line">
                    <span v-if="p.recommended">{{ t('playConfig.recommended', { value: p.recommended }) }}</span>
                    <span v-if="p.default !== undefined && !p.multiline">{{ t('playConfig.default', { value: formatDefault(p.default, p) }) }}</span>
                    <span v-if="p.min !== undefined || p.max !== undefined">{{ t('playConfig.range', { value: formatRange(p) }) }}</span>
                  </div>
                  <ParamTestLive
                    :param="p"
                    :value="parameters[p.key]"
                    :mapping="deviceMapping"
                    :devices="devices"
                    :running="playRunning"
                    :remote-mode="remoteSession.isOperatorRemote.value"
                    @fill="applyTestFill(p, $event)"
                  />
                </div>
              </el-form-item>
            </div>
          </el-collapse-item>
        </el-collapse>
      </el-form>
    </el-card>

    <!-- 摘要与校验 -->
    <el-card shadow="never" class="summary-card">
      <template #header>
        <div class="card-header">
          <el-icon><DocumentChecked /></el-icon>
          <span>{{ t('playConfig.summary') }}</span>
          <div v-if="play && !loadingAll && !error" class="status-badge">
            <el-tag v-if="blocking.length === 0" type="success" size="small">
              {{ t('playConfig.valid') }}
            </el-tag>
            <el-tag v-else type="warning" size="small">
              {{ t('playConfig.blocked', { n: blocking.length }) }}
            </el-tag>
          </div>
        </div>
      </template>

      <div class="summary-content">
        <div class="summary-section">
          <h4>{{ t('playConfig.mappingSection') }}</h4>
          <ul class="mapping-list">
            <li v-for="d in requiredDevices" :key="d.id">
              {{ deviceRoleLabel(d) }} → {{ formatMapping(d) }}
            </li>
          </ul>
        </div>

        <div class="summary-section">
          <h4>{{ t('playConfig.paramsSection') }}</h4>
          <el-input
            type="textarea"
            :value="safeStringify(parameters)"
            readonly
            :rows="6"
            class="params-preview"
          />
        </div>
      </div>

      <div class="action-section">
        <div class="error-display">
          <el-alert
            v-if="startError"
            :title="startError"
            type="error"
            :closable="false"
            show-icon
          />
        </div>

        <div class="action-buttons">
          <el-button @click="cancel" :icon="ArrowLeft">
            {{ t('playConfig.cancelBack') }}
          </el-button>
          <el-button
            :disabled="!canStart"
            @click="start(true)"
          >
            {{ t('playConfig.forceStart') }}
          </el-button>
          <el-button
            type="primary"
            :icon="VideoPlay"
            :loading="startBusy && pendingStartMode === 'immediate'"
            :disabled="!canStart || blocking.length > 0"
            @click="startImmediate()"
          >
            {{ startBusy && pendingStartMode === 'immediate' ? t('playConfig.starting') : (carrierType === 'plugin' ? t('playConfig.startPlugin') : t('common.start')) }}
          </el-button>
          <el-button
            v-if="carrierType === 'game' && remoteHostDecision === 'local'"
            :loading="startBusy && pendingStartMode === 'button'"
            :disabled="!canStart || blocking.length > 0"
            @click="openButtonStartDialog"
          >
            {{ t('playConfig.buttonStart') }}
          </el-button>
          <el-button
            v-if="carrierType === 'game' && !remoteSession.isOperatorRemote.value"
            :loading="startBusy && pendingStartMode === 'voice'"
            :disabled="!canStart || blocking.length > 0"
            @click="openVoiceStartDialog"
          >
            {{ t('playConfig.voiceStart') }}
          </el-button>
        </div>
      </div>

      <div v-if="blocking.length > 0" class="blocking-section">
        <h4>{{ t('playConfig.blocking') }}</h4>
        <el-alert
          v-for="b in blocking"
          :key="b"
          :title="b"
          type="warning"
          :closable="false"
          show-icon
          style="margin-bottom: 8px"
        />
      </div>
    </el-card>

    <el-dialog
      v-model="carrierConfirm.visible"
      :title="carrierConfirm.title"
      width="520px"
      append-to-body
      @closed="onCarrierConfirmClosed"
    >
      <p class="carrier-confirm-message">{{ carrierConfirm.message }}</p>
      <template #footer>
        <el-button @click="resolveCarrierConfirm(false)">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" @click="resolveCarrierConfirm(true)">{{ t('common.continue') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="buttonStartDialog.visible"
      :title="t('playConfig.pickTrigger')"
      width="480px"
      append-to-body
      @closed="onButtonStartDialogClosed"
    >
      <p class="button-start-hint">{{ t('playConfig.pickTriggerHint') }}</p>
      <el-form label-width="88px">
        <el-form-item :label="t('playConfig.triggerDevice')">
          <el-select
            v-model="startTriggerDeviceId"
            :placeholder="t('playConfig.pickButtonDevice')"
            filterable
            style="width: 100%"
          >
            <el-option
              v-for="d in buttonInputDevices"
              :key="d.id"
              :label="d.label"
              :value="d.id"
            />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('playConfig.buttonTest')">
          <div class="start-trigger-row">
            <el-button
              :disabled="!startTriggerDeviceId || triggerTestStatus === 'waiting'"
              :loading="triggerTestStatus === 'waiting'"
              @click="testTriggerDevice"
            >{{ t('playConfig.testOnce') }}</el-button>
            <el-tag v-if="triggerTestStatus === 'ok'" type="success" size="small">{{ t('playConfig.gotPress') }}</el-tag>
            <el-tag v-else-if="triggerTestStatus === 'fail'" type="danger" size="small">{{ t('playConfig.noPress') }}</el-tag>
            <el-tag v-else-if="triggerTestStatus === 'waiting'" type="warning" size="small">{{ t('playConfig.waitingPress') }}</el-tag>
          </div>
        </el-form-item>
      </el-form>
      <el-alert
        v-if="buttonInputDevices.length === 0"
        :title="t('playConfig.noButtonDevice')"
        type="warning"
        :closable="false"
        show-icon
      />
      <el-alert v-if="startError" :title="startError" type="error" :closable="false" show-icon />
      <template #footer>
        <el-button @click="closeButtonStartDialog">{{ t('common.cancel') }}</el-button>
        <el-button
          type="primary"
          :loading="startBusy"
          :disabled="!canStart || !canConfirmButtonStart"
          @click="confirmButtonStart"
        >{{ t('common.confirm') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="voiceStartDialog.visible"
      :title="t('playConfig.pickVoiceTrigger')"
      width="480px"
      append-to-body
      @closed="onVoiceStartDialogClosed"
    >
      <p class="button-start-hint">{{ t('playConfig.pickVoiceTriggerHint') }}</p>
      <!-- 口令不用选：目录里的口令全都生效，说中哪条都开始 -->
      <p class="voice-phrase-list">{{ t('playConfig.voicePhrasesAny', { phrases: voicePhraseText }) }}</p>
      <el-form label-width="88px">
        <el-form-item :label="t('playConfig.voiceMic')">
          <!-- 挂到弹窗内：默认挂 body 时，弹层会被后加的 el-overlay 压住，
               虽然能点但看不见（真机第一次打开列表就是空白的）。 -->
          <el-select
            v-model="voiceMicId"
            :placeholder="t('playConfig.pickMic')"
            :loading="voiceMicLoading"
            :teleported="false"
            style="width: 100%"
          >
            <el-option
              v-for="m in voiceMicOptions"
              :key="m.id"
              :label="m.label"
              :value="m.id"
            />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('playConfig.voiceTest')">
          <div class="start-trigger-row">
            <el-button
              :disabled="voiceTestStatus === 'waiting'"
              :loading="voiceTestStatus === 'waiting'"
              @click="testVoicePhrase"
            >{{ t('playConfig.sayOnce') }}</el-button>
            <el-tag v-if="voiceTestStatus === 'ok'" type="success" size="small">{{ t('playConfig.voiceHeard') }}</el-tag>
            <el-tag v-else-if="voiceTestStatus === 'fail'" type="danger" size="small">{{ t('playConfig.voiceNotHeard') }}</el-tag>
            <el-tag v-else-if="voiceTestStatus === 'waiting'" type="warning" size="small">{{ t('playConfig.voiceListening') }}</el-tag>
          </div>
        </el-form-item>
        <el-form-item v-if="voiceTestStatus === 'waiting' || voiceLevel > 0" :label="t('playConfig.voiceLevel')">
          <div class="voice-level-track">
            <div class="voice-level-bar" :style="{ width: `${Math.round(voiceLevel * 100)}%` }"></div>
          </div>
        </el-form-item>
      </el-form>
      <el-alert
        v-if="voiceDialogError"
        :title="voiceDialogError"
        type="error"
        :closable="false"
        show-icon
      />
      <el-alert
        v-else-if="voiceMicOptions.length <= 1 && !voiceMicLoading"
        :title="t('playConfig.noMicDevice')"
        type="warning"
        :closable="false"
        show-icon
      />
      <el-alert v-if="startError" :title="startError" type="error" :closable="false" show-icon />
      <template #footer>
        <el-button @click="closeVoiceStartDialog">{{ t('common.cancel') }}</el-button>
        <el-button
          type="primary"
          :loading="startBusy"
          :disabled="!canStart || !canConfirmVoiceStart"
          @click="confirmVoiceStart"
        >{{ t('common.confirm') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { trackPlayStart } from '../playAnalytics';
import { mappedDeviceCount, mappedDeviceMacs, mappedDeviceTypes, mappedRoles } from '../playSession';
import { setActivePlay, useActivePlay } from '../composables/useActivePlay';
import { gameLaunchWarning, isHostRuntime, requestGameStart } from '../play/launchGame';
import { gameMetadataUrl, needsGamePreparation, releaseError, type GameMetadata, type GameRelease } from '../play/gameRelease';
import { assertLocalRelease, getGameSelection, isSkippedRelease, OFFICIAL_REGISTRY, parseRelease, pinnedGameUrl, releaseKey, skipRelease, type CatalogGame, type GameSelection, type ReleaseIdentity } from '../play/gameCatalog';
import { chooseGameRelease } from '../composables/chooseGameRelease';
import { refreshCatalog, useGameCatalog } from '../composables/useGameCatalog';
import { sameGameSource } from '../play/library';
import { compatibleParameters, type ParamSignature } from '../play/compatibleParameters';
import { listenDeviceButtonPress } from '../composables/useButtonStart';
import {
  DEFAULT_MIC_ID,
  fetchVoicePhrases,
  listenVoicePhrase,
  listMicrophones,
  type MicOption,
} from '../composables/useVoiceStart';
import { joinPhraseLabels, resolveMicId, voiceErrorKey } from '../play/voiceStart';
import { useRemoteSession } from '../composables/useRemoteSession';
import { friendlyMessage } from '../api/errorMessage';
import { getModels, type ModelEntry } from '../api/models';
import { needsFrontendOccupy } from '../remote/remotePlay';
import { decideRemoteHostLaunch, matchesRemoteRelease, remoteStartFields, type RemoteHostLaunchDecision, type RemoteRelease } from '../remote/remoteHostLaunch';
import { activeRemoteGameSessionId } from '../remote/remoteHostRun';
import { getRemoteGameStatus, sendRemoteGameCommand } from '../api/remoteGame';
import { listHostGames } from '../api/gameRuntime';
import { currentLocale } from '../i18n';
import { localeTag } from '../i18n/locale';
import { localizePlay, type PlayLike } from '../i18n/play';
import { isParamVisible, withHiddenDefaults } from '../utils/paramVisibility';
import { parseParamTest } from '../play/paramTest';
import { resumeLiveStreams, suspendLiveStreams } from '../play/paramTestRuntime';
import ParamTestControl from '../components/ParamTestControl.vue';
import ParamTestLive from '../components/ParamTestLive.vue';

import {
  Setting,
  Connection,
  Tools,
  QuestionFilled,
  DocumentChecked,
  VideoPlay,
  ArrowLeft,
  Loading,
  Refresh
} from '@element-plus/icons-vue';

interface PlayDevice {
  id: string;
  label?: string;
  capabilities?: string[];
  required?: boolean;
  maxDevices?: number;
}
interface PlayParam {
  key: string;
  type: string;
  default?: any;
  label?: string;
  description?: string;
  unit?: string;
  group?: string;
  recommended?: string;
  min?: number;
  max?: number;
  step?: number;
  enum?: any[];
  enumLabels?: Record<string, string> | Array<{ value: any; label: string }>;
  required?: boolean;
  device?: string;
  name?: string;
  placeholder?: string;
  multiline?: boolean;
  rows?: number;
  test?: unknown;
}

interface PlayDetail extends GameMetadata, CatalogGame {
  id: string;
  previous?: PlayDetail | null;
  official?: boolean;
  runtime?: { mode?: string } | string;
  name?: string;       // 游戏
  title?: string;      // 插件
  description?: string;
  howTo?: string;
  devices?: PlayDevice[];
  params?: PlayParam[];
  models?: Array<{ task: string; id: string; optional?: boolean }>;
  // 游戏专属
  external?: boolean;
  i18n?: PlayLike['i18n'];
  lastPlayed?: number | null;
  arguments?: string;
  // 插件专属
  homeUrl?: string;
  lastDeviceMap?: Record<string, string[]>;
  lastParams?: Record<string, any>;
}

interface DeviceItem { id: string; name?: string; nickname?: string; type?: string; connected: boolean; lastReport?: string | null; data?: Record<string, any>; connections?: Array<{ type?: string; connected?: boolean }>; controlConnection?: string | null; connectionType?: string | null }

const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();
const { activePlay } = useActivePlay();
const playRunning = computed(() => !!activePlay.value);
const unsafeConfirmed = ref(false);
const { catalog } = useGameCatalog();

// carrierType 来自路由参数：game | plugin
const carrierType = computed<'game' | 'plugin'>(() => {
  const type = String(route.params.type || 'game');
  return type === 'plugin' ? 'plugin' : 'game';
});
const playId = computed(() => String(route.params.id || ''));

const play = ref<PlayDetail | null>(null);
const modelCatalog = ref<ModelEntry[]>([]);
const localModelNotices = computed(() => (play.value?.models || []).map((entry) => {
  const model = modelCatalog.value.find((m) => m.id === entry.id);
  // 目录请求失败或还没回来时不能误报「未下载」。
  const state = model?.state || 'unknown';
  return {
    id: entry.id,
    title: model ? (locale.value === 'en' ? model.title.en : model.title.zh) : entry.id,
    state,
  };
}));
function modelStateText(state: string) {
  const key = `models.state${state.charAt(0).toUpperCase()}${state.slice(1)}`;
  return t(key);
}
async function loadModelCatalog() {
  if (!(play.value?.models || []).length) return;
  try {
    const snapshot = await getModels();
    modelCatalog.value = snapshot.models;
  } catch (_) {
    // 失败时保持 unknown，不显示成「未下载」。
  }
}
function goLocalModels() { router.push({ name: 'settings' }); }
const devices = ref<DeviceItem[]>([]);
const typeCapabilityMap = ref<Record<string, string[]>>({});
const loadingAll = ref(false);
const loadingDevices = ref(false);
const error = ref('');
const deviceError = ref('');

const deviceMapping = reactive<Record<string, string[]>>({});
const parameters = reactive<Record<string, any>>({});
const startTriggerDeviceId = ref('');
const triggerTestStatus = ref<'idle' | 'waiting' | 'ok' | 'fail'>('idle');
let triggerTestCloser: null | (() => void) = null;
const pendingStartMode = ref<'immediate' | 'button' | 'voice' | null>(null);
const buttonStartDialog = reactive({ visible: false });

// 语音开始：口令来自后端固定目录，麦克风来自 enumerateDevices，测试通过才能确认。
const voiceStartDialog = reactive({ visible: false });
const voicePhrases = ref<Array<{ id: string; label: string; default: boolean }>>([]);

const voiceMicId = ref(DEFAULT_MIC_ID);
const voiceMicOptions = ref<MicOption[]>([{ id: DEFAULT_MIC_ID, label: '' }]);
const voiceMicLoading = ref(false);
const voiceTestStatus = ref<'idle' | 'waiting' | 'ok' | 'fail'>('idle');
const voiceLevel = ref(0);
const voiceDialogError = ref('');
let voiceTestCloser: null | (() => void) = null;

const isMobile = ref(window.innerWidth <= 768);
function onResize() { isMobile.value = window.innerWidth <= 768; }

const title = computed(() => play.value?.title || play.value?.name || play.value?.id ||
  (loadingAll.value && carrierType.value === 'game' && catalog.value.games.find(g => g.id === playId.value)?.title) ||
  t(loadingAll.value ? 'common.loading' : 'playConfig.unknownPlay'));

const requiredDevices = computed(() => {
  const arr = (play.value?.devices || []).filter(Boolean);
  return Array.isArray(arr) ? arr : [];
});

function capabilityLabel(cap: string) {
  const key = `playConfig.caps.${cap}`;
  const translated = t(key);
  return translated === key ? cap : translated;
}

const GROUP_ORDER = ['core', 'difficulty', 'punish', 'reward', 'device', 'advanced', 'other'];
function groupTitle(key: string) {
  const i18nKey = `playConfig.groups.${key}`;
  const translated = t(i18nKey);
  return translated === i18nKey ? key : translated;
}

// 参数 schema：提取 label 括号说明为 tooltip，默认值回填。基础/高级按 required 切分。
// 若参数声明了 device，且对应角色未映射设备，则隐藏该参数。
const schemaEntries = computed(() => {
  const list = (play.value?.params || []).filter(p => p && typeof p.key === 'string');
  for (const p of list) {
    if (parameters[p.key] === undefined && p.default !== undefined) {
      parameters[p.key] = p.default;
    }
  }
  const mapped = list
    .filter((p: any) => {
      // hidden 参数不显示；visibleWhen 只看当前参数值，不修改被隐藏参数的值。
      if (!isParamVisible(p, parameters)) return false;
      const dep = p.device;
      if (!dep) return true;
      const role = requiredDevices.value.find(rd => String(rd.id) === String(dep));
      // 必需设备相关参数始终展示；可选设备未映射时隐藏对应参数，减少干扰
      if (!role || role.required !== false) return true;
      const ids = deviceMapping[String(dep)] || [];
      return Array.isArray(ids) && ids.length > 0;
    })
    .map((raw: any) => {
      const p = { ...raw };
      const nm = String(p.label ?? p.key ?? '');
      p.name = nm;
      const m = nm.match(/^(.*?)(?:（(.*?)）|\((.*?)\))$/);
      if (m) {
        p.name = (m[1] ?? '').trim() || nm;
        const extra = (m[2] ?? m[3] ?? '').trim();
        if (extra && !p.placeholder) p.placeholder = extra;
        if (extra && !p.unit && !p.description) {
          // 兼容旧 manifest：括号内容当单位/说明
          p.placeholder = extra;
        }
      }
      if (p.unit && !String(p.name).includes(p.unit)) {
        // name 保持纯标签，单位单独展示
      }
      return p;
    });
  return mapped as any[];
});

const paramDefs = computed<Array<Record<string, any>>>(() => (Array.isArray(play.value?.params) ? play.value!.params : []));
const basicSchemaEntries = computed(() => schemaEntries.value.filter(p => p.required !== false && p.group !== 'advanced'));
const advancedSchemaEntries = computed(() => schemaEntries.value.filter(p => p.required === false || p.group === 'advanced'));
const advancedCollapseActive = ref<string[]>([]);

function groupParams(list: any[]) {
  const buckets = new Map<string, any[]>();
  for (const p of list) {
    const g = String(p.group || 'other');
    if (!buckets.has(g)) buckets.set(g, []);
    buckets.get(g)!.push(p);
  }
  const keys = Array.from(buckets.keys()).sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a);
    const ib = GROUP_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  // 仅一组且无明确分组时不显示标题
  const onlyOther = keys.length === 1 && (keys[0] === 'other' || !list.some(x => x.group));
  return keys.map(k => ({
    key: k,
    title: onlyOther ? '' : groupTitle(k),
    items: buckets.get(k) || [],
  }));
}

const basicParamSections = computed(() => groupParams(basicSchemaEntries.value));
const advancedParamSections = computed(() => groupParams(advancedSchemaEntries.value));

const playHowTo = computed(() => {
  const raw = (play.value as any)?.howTo;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
});

const deviceMappings = computed(() => {
  return requiredDevices.value.map(rd => ({
    roleName: rd.id || t('playConfig.unknownRole'),
    roleLabel: deviceRoleLabel(rd),
    deviceIds: [...(deviceMapping[rdKey(rd)] || [])],
    logicalId: rd.id,
    required: rd.required,
    capabilities: rdCapabilities(rd),
    maxDevices: rd.maxDevices,
  }));
});

function deviceRoleLabel(rd: { id?: string; label?: string } | any): string {
  if (rd?.label) return String(rd.label);
  return String(rd?.id || t('playConfig.unknownRole'));
}

function formatCapabilities(caps: string[]): string {
  const sep = currentLocale() === 'en' ? ', ' : '、';
  return (caps || []).map(c => capabilityLabel(c)).join(sep);
}

function enumOptions(p: any): Array<{ value: any; label: string }> {
  const values = Array.isArray(p.enum) ? p.enum : [];
  const labels = p.enumLabels;
  return values.map((v: any) => {
    let label = String(v);
    if (labels && typeof labels === 'object' && !Array.isArray(labels) && labels[String(v)] != null) {
      label = String(labels[String(v)]);
    } else if (Array.isArray(labels)) {
      const hit = labels.find((x: any) => x && (x.value === v || String(x.value) === String(v)));
      if (hit?.label) label = String(hit.label);
    }
    return { value: v, label };
  });
}

function paramHelpText(p: any): string {
  const parts: string[] = [];
  if (p.description) parts.push(String(p.description));
  else if (p.placeholder) parts.push(String(p.placeholder));
  if (p.recommended) parts.push(t('playConfig.recommended', { value: p.recommended }));
  return parts.join('\n');
}

function formatDefault(v: any, p?: any): string {
  if (typeof v === 'boolean') return v ? t('playConfig.on') : t('playConfig.off');
  if (p?.type === 'enum') {
    const hit = enumOptions(p).find(o => String(o.value) === String(v));
    if (hit) return hit.label;
  }
  return String(v);
}

function formatRange(p: any): string {
  if (p.min !== undefined && p.max !== undefined) return `${p.min} ~ ${p.max}`;
  if (p.min !== undefined) return `≥ ${p.min}`;
  if (p.max !== undefined) return `≤ ${p.max}`;
  return '';
}

function hasLiveTest(p: any): boolean {
  return parseParamTest(p?.test)?.kind === 'live';
}

function applyTestFill(p: any, value: number) {
  parameters[p.key] = value;
}

function rdCapabilities(rd: any): string[] {
  if (Array.isArray(rd?.capabilities)) return rd.capabilities.filter((x: any) => typeof x === 'string' && x.length > 0);
  return [];
}

function typeSupportsCapabilities(type?: string, capabilities?: string[]) {
  const required = Array.isArray(capabilities) ? capabilities : [];
  if (!type) return false;
  const list = typeCapabilityMap.value[type] || [];
  return required.every(cap => list.includes(cap));
}

function getAvailableDevicesForRole(row: any) {
  const capabilities = Array.isArray(row.capabilities) ? row.capabilities : [];
  const filteredDevices = capabilities.length
    ? devices.value.filter(device => device.connected && typeSupportsCapabilities(device.type, capabilities))
    : devices.value.filter(device => device.connected);
  filteredDevices.sort((a, b) => Number(b.connected) - Number(a.connected));
  return filteredDevices.map(device => {
    const devAny = device as any;
    const shortId = String(device.id).slice(-4);
    const displayName = devAny.nickname ? `${devAny.nickname}-${shortId}` : (device.name || device.id);
    return { id: device.id, name: displayName };
  });
}

function formatLastPlayed(ts?: number | null) {
  if (!ts) return t('plays.neverPlayed');
  try { return new Date(ts).toLocaleString(currentLocale() === 'en' ? 'en-US' : 'zh-CN'); } catch { return String(ts); }
}

function safeStringify(obj: any) {
  try { return JSON.stringify(obj, null, 2); } catch { return String(obj); }
}

function apiErrorMessage(data: any, fallback: string) {
  return data?.error?.message || data?.message || fallback;
}

function getDevice(id?: string) { return devices.value.find(d => d.id === id) || null; }

function deviceDisplayName(device: DeviceItem): string {
  const shortId = String(device.id).slice(-4);
  const nick = (device as any).nickname;
  return nick ? `${nick}-${shortId}` : (device.name || device.id);
}

const buttonInputDevices = computed(() => {
  return devices.value
    .filter((d) => d.connected && typeSupportsCapabilities(d.type, ['buttonInput']))
    .map((d) => ({ id: d.id, label: deviceDisplayName(d) }));
});

function pickDefaultTriggerDeviceId(): string {
  const mappedLockIds = requiredDevices.value
    .filter((rd) => rdCapabilities(rd).includes('lock'))
    .flatMap((rd) => deviceMapping[rdKey(rd)] || []);
  const mapped = mappedLockIds.find((id) => buttonInputDevices.value.some((d) => d.id === id));
  if (mapped) return mapped;
  return buttonInputDevices.value[0]?.id || '';
}

function stopTriggerTest() {
  if (triggerTestCloser) {
    triggerTestCloser();
    triggerTestCloser = null;
  }
}

function testTriggerDevice() {
  const id = startTriggerDeviceId.value;
  if (!id) return;
  stopTriggerTest();
  triggerTestStatus.value = 'waiting';
  triggerTestCloser = listenDeviceButtonPress(id, () => {
    triggerTestStatus.value = 'ok';
    triggerTestCloser = null;
  }, {
    timeoutMs: 15000,
    onTimeout: () => { triggerTestStatus.value = 'fail'; triggerTestCloser = null; },
  });
}

const canConfirmButtonStart = computed(() => {
  return !!startTriggerDeviceId.value && triggerTestStatus.value === 'ok' && buttonInputDevices.value.length > 0 && !startBusy.value;
});

// ---------- 语音开始 ----------

// 弹窗里展示「说哪条都行」，进等待页时也用它提示
const voicePhraseText = computed(() => joinPhraseLabels(voicePhrases.value));

function stopVoiceTest() {
  if (voiceTestCloser) {
    voiceTestCloser();
    voiceTestCloser = null;
  }
}

function resetVoiceTest() {
  stopVoiceTest();
  voiceTestStatus.value = 'idle';
  voiceLevel.value = 0;
}

function voiceErrorMessage(error: any): string {
  return t(voiceErrorKey(error?.code || error?.name));
}

async function loadVoicePhrases() {
  if (voicePhrases.value.length > 0) return;
  try {
    voicePhrases.value = await fetchVoicePhrases();
  } catch (e: any) {
    voiceDialogError.value = voiceErrorMessage(e);
  }
}

async function loadVoiceMics() {
  voiceMicLoading.value = true;
  try {
    const list = await listMicrophones(t('playConfig.micDefault'));
    voiceMicOptions.value = list;
    voiceMicId.value = resolveMicId(voiceMicId.value, list);
    voiceDialogError.value = '';
  } catch (e: any) {
    voiceDialogError.value = voiceErrorMessage(e);
  } finally {
    voiceMicLoading.value = false;
  }
}

function testVoicePhrase() {
  resetVoiceTest();
  voiceDialogError.value = '';
  voiceTestStatus.value = 'waiting';
  voiceTestCloser = listenVoicePhrase({
    micDeviceId: voiceMicId.value,
    onDetected: () => {
      voiceTestStatus.value = 'ok';
      voiceTestCloser = null;
    },
    onLevel: (level) => { voiceLevel.value = level; },
    onError: (error) => {
      voiceTestStatus.value = 'fail';
      voiceDialogError.value = voiceErrorMessage(error);
      voiceTestCloser = null;
    },
    onTimeout: () => {
      voiceTestStatus.value = 'fail';
      voiceTestCloser = null;
    },
    timeoutMs: 15000,
  });
}

const canConfirmVoiceStart = computed(() => {
  return voiceTestStatus.value === 'ok' && !startBusy.value;
});

async function openVoiceStartDialog() {
  startError.value = '';
  if (loadingAll.value) {
    startError.value = t('playConfig.loadingPlay');
    return;
  }
  if (blocking.value.length > 0) {
    startError.value = t('playConfig.hasBlocking');
    return;
  }
  voiceDialogError.value = '';
  resetVoiceTest();
  voiceStartDialog.visible = true;
  await Promise.all([loadVoicePhrases(), loadVoiceMics()]);
}

function closeVoiceStartDialog() {
  voiceStartDialog.visible = false;
}

function onVoiceStartDialogClosed() {
  resetVoiceTest();
  voiceDialogError.value = '';
}

async function confirmVoiceStart() {
  if (!canConfirmVoiceStart.value) return;
  await start(false, 'voice');
  if (!startError.value) closeVoiceStartDialog();
}

function buildDefaultParameters(meta: any) {
  const defaults: Record<string, any> = {};
  if (Array.isArray(meta?.params)) {
    for (const item of meta.params) {
      if (item?.key && Object.prototype.hasOwnProperty.call(item, 'default')) {
        defaults[item.key] = item.default;
      }
    }
  }
  return defaults;
}

function clearReactive(obj: Record<string, any>) {
  for (const k of Object.keys(obj)) delete obj[k];
}

function updateMapping(row: any) {
  const key = String(row.logicalId ?? '');
  if (key) {
    const selected = Array.isArray(row.deviceIds) ? row.deviceIds.slice() : [];
    if (row.maxDevices === 1 && selected.length > 1) {
      const previous = deviceMapping[key] || [];
      const added = selected.find((id: string) => !previous.includes(id));
      deviceMapping[key] = added ? [added] : selected.slice(-1);
    } else {
      deviceMapping[key] = selected;
    }
  }
}

function rdKey(d: { id?: string }) {
  return String(d.id ?? '');
}

function formatMapping(d: { id?: string }): string {
  const arr = deviceMapping[rdKey(d)] ?? [];
  if (arr.length === 0) return t('playConfig.unmapped');
  return arr.map(id => {
    const dev = getDevice(id) as any;
    if (dev) {
      const shortId = String(dev.id).slice(-4);
      return dev.nickname ? `${dev.nickname}-${shortId}` : (dev.name || dev.id);
    }
    return id;
  }).join(', ');
}

function hostOf(url?: string) {
  try { return url ? new URL(url).hostname : ''; } catch { return ''; }
}

function storageKey(meta = play.value) {
  if (carrierType.value === 'plugin') return `pluginConfig:${playId.value}`;
  if (meta?.release) return `gameConfig:release:${JSON.stringify([meta.id, releaseKey(meta.release)])}`;
  // 远程仓库游戏：用稳定 id 命名，不随站点迁移丢失已存的设备映射/参数
  if (route.query.source === 'remote') return `gameConfig:remote:${playId.value}`;
  if (route.query.source === 'saved') return `gameConfig:saved:${playId.value}`;
  const ext = String(route.query.externalUrl || '');
  return ext ? `gameConfig:ext:${ext}` : `gameConfig:${playId.value}`;
}

function storageFamily(meta: PlayDetail) {
  const source = meta.official || meta.release?.kind === 'builtin' ? 'official' : meta.release?.registrySource || 'legacy';
  return `gameConfig:family:${JSON.stringify([meta.id, source])}`;
}

interface SavedConfig {
  deviceMap?: Record<string, string[]>;
  params?: Record<string, any>;
  schema?: ParamSignature[];
  startTriggerDeviceId?: string;
  voiceMicId?: string;
}

function loadSavedConfig(key: string): SavedConfig | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : null;
  } catch (_) { return null; }
}

function saveConfig() {
  try {
    const data = JSON.stringify({
      deviceMap: { ...deviceMapping },
      params: { ...parameters },
      schema: play.value?.params,
      startTriggerDeviceId: startTriggerDeviceId.value,
      voiceMicId: voiceMicId.value,
    });
    localStorage.setItem(storageKey(), data);
    if (play.value?.release) localStorage.setItem(storageFamily(play.value), data);
  } catch (_) {}
}

const preparingGame = ref(false);

async function savePlayedGame(meta: PlayDetail, release: GameRelease, launchParameters: Record<string, unknown>, mapping: Record<string, string[]>) {
  const { gamePath, version, cached, packageSha256 } = release;
  const externalUrl = meta.externalUrl || '';
  if (!gamePath && !externalUrl) return;

  await fetch('/api/games/played', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: meta.id,
      title: meta.title || meta.name || meta.id,
      description: meta.description || '',
      howTo: meta.howTo || '',
      version: version || '1.0.0',
      devices: meta.devices || [],
      params: meta.params || [],
      i18n: meta.i18n,
      gamePath,
      externalUrl,
      origin: cached ? 'remote' : meta.origin || (externalUrl ? 'external' : 'saved'),
      cached,
      localGamePath: cached ? gamePath : '',
      packageSha256,
      release: meta.release,
      deviceMap: mapping,
      parameters: launchParameters,
    }),
  }).catch(() => null);
}

// 浏览器打开的纯外链仍可走代理，只有同一地址的注册表条目才升级为安装包。
async function externalGameDetail(meta: PlayDetail, isCurrent: () => boolean): Promise<PlayDetail | null> {
  if (meta.id === 'external') return { ...meta, origin: 'external' };
  const status = await getGameSelection<PlayDetail>(meta.id).catch(() => null);
  if (status?.latest?.externalUrl && status.latest.externalUrl === meta.externalUrl) {
    return chooseGameRelease(isolateCandidate(status, true), t, choiceOptions(isCurrent));
  }
  return { ...meta, origin: 'external' };
}

function choiceOptions(isCurrent: () => boolean) {
  return {
    manual: route.query.update === '1', isCurrent, skip: isSkippedRelease,
    remember: (game: PlayDetail) => { if (game.release) skipRelease(game.id, game.release); },
    setInstalling: (value: boolean) => { if (isCurrent()) preparingGame.value = value; },
  };
}

async function fetchPinned(id: string, release: ReleaseIdentity) {
  if (release.kind === 'registry') throw releaseError('GAME_RELEASE_CHANGED');
  const res = await fetch(pinnedGameUrl(id, release));
  const game = await res.json().catch(() => null);
  if (!res.ok || !game || game.error) throw releaseError(game?.error?.code || 'GAME_CACHE_UNAVAILABLE');
  assertLocalRelease(id, release, game);
  return game as PlayDetail;
}

function isolateCandidate(status: GameSelection<PlayDetail>, fromSite = false): GameSelection<PlayDetail> {
  if (!status.current || !status.latest || sameGameSource(status.current, status.latest, status.latest.official === true)) return status;
  // 站点 ID 与其它来源同名时，也不借本机条目作为更新/旧版候选。
  if (fromSite) throw releaseError('GAME_RELEASE_CONFLICT');
  return { ...status, latest: null, hasUpdate: false };
}

async function catalogGame(id: string, isCurrent: () => boolean): Promise<PlayDetail | null> {
  const official = route.query.source === 'remote';
  const hint = parseRelease(route.query.localRelease);
  const exact = parseRelease(route.query.release);
  if (exact) return fetchPinned(id, exact);
  const localTask = fetch(`/api/games/${encodeURIComponent(id)}`).then(async (res) => {
    if (!res.ok) return null;
    const game = await res.json().catch(() => null);
    return game?.id === id ? game as PlayDetail : null;
  }).catch(() => null);
  const live = getGameSelection<PlayDetail>(id, { official, refresh: official }).catch(() => null);
  const local = await localTask;
  if (!official && local && !local.release && !needsGamePreparation(local)) return local;
  const knownLocal = !official || local?.release?.kind === 'builtin' || local?.release?.registrySource === OFFICIAL_REGISTRY ? local?.release || hint : undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  // 本机可玩时，网络慢/离线不挡开局；状态请求成功后仍严格按最新候选判断。
  const status = await (knownLocal ? Promise.race([live, new Promise<null>((resolve) => {
    timeout = setTimeout(resolve, 2500, null);
  })]) : live).finally(() => clearTimeout(timeout));
  if (!isCurrent()) return null;
  if (!status && knownLocal) {
    try { return await fetchPinned(id, knownLocal); }
    catch (error) {
      const prior = local?.previous?.release;
      if (!prior || (official && prior.kind !== 'builtin' && prior.registrySource !== OFFICIAL_REGISTRY)) throw error;
      const previous = await fetchPinned(id, prior);
      if (!isCurrent()) return null;
      return chooseGameRelease({ current: null, builtin: null, previous, latest: null, hasUpdate: false }, t, choiceOptions(isCurrent));
    }
  }
  if (!status) throw releaseError('GAME_CACHE_UNAVAILABLE');
  const usable = { ...status, current: status.current || status.builtin };
  const chosen = await chooseGameRelease(isolateCandidate(usable, official), t, choiceOptions(isCurrent));
  if (chosen?.release) assertLocalRelease(id, chosen.release, chosen);
  return chosen;
}

function readLegacyConfig(meta: PlayDetail) {
  if (!meta.release) return null;
  const id = meta.id;
  // 仅迁移已有内置/官方配置；自定义来源不得借用同 ID 的其他配置。
  if (meta.release.kind === 'builtin') return loadSavedConfig(`gameConfig:${id}`);
  if (!catalog.value.officialSource || !catalog.value.games.some((game) => game.id === id && game.release?.registrySource === meta.release?.registrySource)) return null;
  return loadSavedConfig(`gameConfig:saved:${id}`) || loadSavedConfig(`gameConfig:remote:${id}`);
}

function releaseFromMeta(meta: PlayDetail): GameRelease {
  if (meta.release) {
    assertLocalRelease(meta.id, meta.release, meta);
    return { gamePath: meta.gamePath!, version: meta.release.version, packageSha256: meta.release.packageSha256 || '', cached: meta.release.kind === 'cache' };
  }
  if (needsGamePreparation(meta)) throw releaseError('GAME_CACHE_UNAVAILABLE');
  return { gamePath: meta.gamePath || '', version: meta.version || '', packageSha256: '', cached: false };
}

let pinnedConfig: { path: string; game: PlayDetail } | null = null;
function localDetailWithRelease(meta: PlayDetail) {
  if (meta.release) return fetchPinned(meta.id, meta.release);
  if (needsGamePreparation(meta)) throw releaseError('GAME_CACHE_UNAVAILABLE');
  return meta;
}

async function readPlayDetail(id: string, isCurrent: () => boolean): Promise<PlayDetail | null> {
  const source = String(route.query.source || '');
  const url = String(route.query.externalUrl || '');
  const plugin = carrierType.value === 'plugin';
  if (!plugin && (route.query.catalog === '1' || route.query.release || source === 'remote' || (!source && !url))) {
    return catalogGame(id, isCurrent);
  }
  const metaUrl = plugin ? `/api/plugins/${encodeURIComponent(id)}` : gameMetadataUrl(id, source, url);
  const directLink = metaUrl.startsWith('/api/games/external/meta?');
  try {
    const res = await fetch(metaUrl);
    const meta = await res.json().catch(() => null);
    const fallback = t(plugin ? 'playConfig.loadPluginFailed' : 'playConfig.loadGameFailed');
    if (!res.ok || meta?.error || !meta?.id || (!directLink && meta.id !== id)) {
      throw releaseError(meta?.error?.code, plugin ? apiErrorMessage(meta, fallback) : fallback);
    }
    if (!isCurrent()) return null;
    if (plugin) return meta;
    if (directLink) return externalGameDetail(meta, isCurrent);
    return localDetailWithRelease(meta);
  } catch (error) {
    if (error instanceof TypeError) throw new Error(t(plugin ? 'playConfig.loadPluginFailed' : 'playConfig.loadGameFailed'));
    throw error;
  }
}

let loadSequence = 0;
async function loadAll() {
  const sequence = ++loadSequence;
  const path = route.fullPath;
  const isCurrent = () => sequence === loadSequence && route.fullPath === path;
  play.value = null;
  loadingAll.value = true;
  preparingGame.value = false;
  loadingDevices.value = true;
  error.value = '';
  startError.value = '';
  deviceError.value = '';
  try {
    const m = pinnedConfig?.path === path ? pinnedConfig.game : await readPlayDetail(playId.value, isCurrent);
    if (!isCurrent()) return;
    if (!m) {
      if (window.history.state?.back) router.back();
      else void router.replace({ name: 'play_library' });
      return;
    }
    if (m.release) pinnedConfig = { path, game: m };
    const [dRes, iRes] = await Promise.all([fetch('/api/devices'), fetch('/api/device-capabilities')]);

    const devs = await dRes.json();
    if (!dRes.ok) throw new Error(devs?.message || t('playConfig.loadDevicesFailed'));
    const capabilityData = await iRes.json();
    if (!iRes.ok) throw new Error(capabilityData?.message || t('playConfig.loadCapsFailed'));
    if (sequence !== loadSequence) return;
    play.value = localizePlay(m, currentLocale());
    devices.value = Array.isArray(devs) ? devs : [];
    typeCapabilityMap.value = (capabilityData?.typeCapabilityMap) || {};

    // 参数：优先 localStorage 回填，否则用 manifest 默认值
    const saved = loadSavedConfig(storageKey(m));
    const migration = m.release && !saved ? loadSavedConfig(storageFamily(m)) || readLegacyConfig(m) : null;
    const defaults = buildDefaultParameters(m);
    clearReactive(parameters);
    const savedParams = (saved?.params && typeof saved.params === 'object')
      ? saved.params
      : ((m as any).lastParams && typeof (m as any).lastParams === 'object' ? (m as any).lastParams : null);
    const previousParams = saved?.params ?? migration?.params ?? (m.release?.kind === 'builtin' ? m.lastParams : undefined);
    Object.assign(parameters, m.release
      ? compatibleParameters(m.params, previousParams, migration?.schema, !saved)
      : savedParams || defaults);
    // hidden 参数忽略保存值：配置页不显示，启动时一律回落到 manifest 默认值。
    Object.assign(parameters, withHiddenDefaults((m as any)?.params, parameters));

    // 设备映射：优先 localStorage 回填（校验在线），否则按能力默认选第一台在线设备
    clearReactive(deviceMapping);
    for (const rd of requiredDevices.value) {
      const key = rdKey(rd);
      if (!key) continue;
      const capabilities = rdCapabilities(rd);
      const detailMap = (!m.release || m.release.kind === 'builtin') ? m.lastDeviceMap || {} : {};
      const savedIds = Array.isArray(saved?.deviceMap?.[key])
        ? saved!.deviceMap![key]
        : (Array.isArray(detailMap[key]) ? detailMap[key] : null);
      if (savedIds) {
        const valid = savedIds.filter(id => {
          const dev = getDevice(id);
          return dev && dev.connected && typeSupportsCapabilities(dev.type, capabilities);
        });
        deviceMapping[key] = rd.maxDevices === 1 ? valid.slice(0, 1) : valid;
      } else {
        const candidate = devices.value.find(d => d.connected && typeSupportsCapabilities(d.type, capabilities));
        deviceMapping[key] = candidate ? [candidate.id] : [];
      }
    }

    const savedTrigger = String(saved?.startTriggerDeviceId || '');
    startTriggerDeviceId.value = buttonInputDevices.value.some((d) => d.id === savedTrigger)
      ? savedTrigger
      : pickDefaultTriggerDeviceId();

    // 口令不再需要保存/回填：目录里的口令全都生效
    const savedMic = String(saved?.voiceMicId || '');
    if (savedMic) voiceMicId.value = savedMic;
  } catch (e) {
    if (sequence !== loadSequence) return;
    play.value = null;
    error.value = friendlyMessage(e, t, t('playConfig.loadFailed'));
    if ((e as { code?: string })?.code === 'GAME_RELEASE_CHANGED') void refreshCatalog(true);
  } finally {
    if (sequence === loadSequence) {
      loadingAll.value = false;
      loadingDevices.value = false;
    }
  }
}

// 刷新设备列表：不重载整页，保留仍有效的映射，空位按能力自动补第一台在线设备
async function refreshDevices() {
  if (loadingDevices.value) return;
  loadingDevices.value = true;
  deviceError.value = '';
  try {
    const res = await fetch('/api/devices');
    const devs = await res.json();
    if (!res.ok) throw new Error(devs?.message || t('playConfig.loadDevicesFailed'));
    devices.value = Array.isArray(devs) ? devs : [];
    for (const rd of requiredDevices.value) {
      const key = rdKey(rd);
      if (!key) continue;
      const capabilities = rdCapabilities(rd);
      const current = Array.isArray(deviceMapping[key]) ? deviceMapping[key] : [];
      const valid = current.filter(id => {
        const dev = getDevice(id);
        return dev && dev.connected && typeSupportsCapabilities(dev.type, capabilities);
      });
      if (valid.length) {
        deviceMapping[key] = rd.maxDevices === 1 ? valid.slice(0, 1) : valid;
      } else {
        const candidate = devices.value.find(d => d.connected && typeSupportsCapabilities(d.type, capabilities));
        deviceMapping[key] = candidate ? [candidate.id] : [];
      }
    }
    saveConfig();
  } catch (e: any) {
    deviceError.value = e?.message || t('playConfig.loadDevicesFailed');
  } finally {
    loadingDevices.value = false;
  }
}

const blocking = ref<string[]>([]);
function recomputeBlocking() {
  const items: string[] = [];
  // 设备映射校验
  for (const rd of requiredDevices.value) {
    const key = rdKey(rd);
    if (!key) continue;
    const ids = deviceMapping[key] || [];
    if (rd.required && ids.length === 0) items.push(t('playConfig.requiredUnmapped', { role: deviceRoleLabel(rd) }));
    for (const id of ids) {
      const dev = getDevice(id);
      if (!dev || !dev.connected) items.push(t('playConfig.deviceOffline', { role: deviceRoleLabel(rd) }));
      const capabilities = rdCapabilities(rd);
      if (capabilities.length && dev && !typeSupportsCapabilities(dev.type, capabilities)) items.push(t('playConfig.capabilityMismatch', { role: deviceRoleLabel(rd), caps: formatCapabilities(capabilities) }));
    }
  }
  // 参数校验
  for (const p of schemaEntries.value) {
    const val = parameters[p.key];
    if (p.required && (val === undefined || val === null || val === '')) {
      items.push(t('playConfig.paramRequired', { name: p.name || p.label || p.key }));
      continue;
    }
    if (val !== undefined && val !== null) {
      switch (p.type) {
        case 'number': {
          const n = Number(val);
          if (Number.isNaN(n)) items.push(t('playConfig.paramTypeNumber', { key: p.key }));
          if (p.min !== undefined && n < p.min!) items.push(t('playConfig.paramTooSmall', { key: p.key, min: p.min }));
          if (p.max !== undefined && n > p.max!) items.push(t('playConfig.paramTooLarge', { key: p.key, max: p.max }));
          break;
        }
        case 'enum': {
          const ok = Array.isArray(p.enum) ? p.enum!.some((x: unknown) => x === val) : true;
          if (!ok) items.push(t('playConfig.paramNotInEnum', { key: p.key }));
          break;
        }
        case 'boolean': {
          if (typeof val !== 'boolean') items.push(t('playConfig.paramTypeBoolean', { key: p.key }));
          break;
        }
        case 'string': {
          if (typeof val !== 'string') items.push(t('playConfig.paramTypeString', { key: p.key }));
          break;
        }
      }
    }
  }
  blocking.value = Array.from(new Set(items));
}

watch([deviceMapping, parameters, requiredDevices, schemaEntries], () => { recomputeBlocking(); }, { deep: true });
watch(startTriggerDeviceId, () => {
  stopTriggerTest();
  triggerTestStatus.value = 'idle';
});

async function resetToDefault() {
  try { localStorage.removeItem(storageKey()); } catch (_) {}
  clearReactive(parameters);
  Object.assign(parameters, buildDefaultParameters(play.value));
  clearReactive(deviceMapping);
  for (const rd of requiredDevices.value) {
    const key = rdKey(rd);
    if (!key) continue;
    const capabilities = rdCapabilities(rd);
    const candidate = devices.value.find(d => d.connected && typeSupportsCapabilities(d.type, capabilities));
    deviceMapping[key] = candidate ? [candidate.id] : [];
  }
  startTriggerDeviceId.value = pickDefaultTriggerDeviceId();
  stopTriggerTest();
  triggerTestStatus.value = 'idle';
  recomputeBlocking();
}

/** 进入外部载体（插件 / 外部游戏）的统一确认框，文案按 type 微调 */
function carrierConfirmConfig(meta: PlayDetail): { title: string; message: string } | null {
  if (carrierType.value === 'plugin') {
    return {
      title: t('playConfig.pluginConfirmTitle'),
      message: t('playConfig.pluginConfirm', { site: meta.homeUrl ? `（${meta.homeUrl}）` : '' }),
    };
  }
  const warning = gameLaunchWarning(meta);
  if (!warning) return null;
  if (warning === 'package') {
    return {
      title: t('playConfig.externalPackageTitle'),
      message: t('playConfig.externalPackageConfirm', { name: title.value, source: meta.release?.registrySource || meta.externalUrl || '' }),
    };
  }
  return {
    title: t('playConfig.externalConfirmTitle'),
    message: t('playConfig.externalConfirm', { url: meta.externalUrl }),
  };
}

const carrierConfirm = reactive<{
  visible: boolean;
  title: string;
  message: string;
  resolve: null | ((confirmed: boolean) => void);
}>({
  visible: false,
  title: '',
  message: '',
  resolve: null,
});

function openCarrierConfirm(cfg: { title: string; message: string }): Promise<boolean> {
  carrierConfirm.title = cfg.title;
  carrierConfirm.message = cfg.message;
  carrierConfirm.visible = true;
  return new Promise((resolve) => {
    carrierConfirm.resolve = resolve;
  });
}

function resolveCarrierConfirm(confirmed: boolean) {
  const resolve = carrierConfirm.resolve;
  carrierConfirm.resolve = null;
  carrierConfirm.visible = false;
  resolve?.(confirmed);
}

function onCarrierConfirmClosed() {
  if (carrierConfirm.resolve) resolveCarrierConfirm(false);
}

const remoteSession = useRemoteSession();
const startBusy = ref(false);
const canStart = computed(() => !!play.value && !error.value && !loadingAll.value && !startBusy.value);
// 纯外链继续使用 external 占位 id；注册表包必须用真实 id 进行校验和启动。
const launchId = computed(() => play.value?.release ? play.value.id : playId.value);
// 主控端远程：该游戏是否改到被控端运行（加载后预判，用于隐藏按钮启动；启动时再权威判定一次）
const remoteHostDecision = ref<RemoteHostLaunchDecision>('local');

// 主控端远程模式下，分离式游戏的逻辑在被控端跑（§4.5）：被控端托管列表里有它且版本一致
// → 'remote'；被控端没有或版本不一致 → 明确报错，不静默退回本机跑（与手机端一致）。
async function resolveRemoteHostDecision(): Promise<{ decision: RemoteHostLaunchDecision; localVersion: string; remoteVersion: string; remoteSessionId: string | null; remoteRow?: RemoteRelease }> {
  const none = { decision: 'local' as RemoteHostLaunchDecision, localVersion: '', remoteVersion: '', remoteSessionId: null };
  if (!remoteSession.isOperatorRemote.value || carrierType.value !== 'game') return none;
  // 本机清单取不到时宁可报错，不能当成「不是分离式」去本机跑
  const localHost = await listHostGames();
  const pinned = play.value?.release;
  const localRow: any = localHost.find((game: any) => String(game?.id) === launchId.value && game?.runtimeMode === 'host' && (!pinned || game.version === pinned.version));
  const runtime = play.value?.runtime;
  const isHost = (typeof runtime === 'object' ? runtime.mode === 'host' : runtime === 'host') || !!localRow;
  const localVersion = String(play.value?.version || localRow?.version || '');
  let status: Awaited<ReturnType<typeof getRemoteGameStatus>>;
  try {
    status = await getRemoteGameStatus();
  } catch (error) {
    if (isHost) throw error;
    return none; // 页面式游戏不依赖被控端托管清单
  }
  const remoteGames = status?.games || [];
  const decision = decideRemoteHostLaunch({
    isOperatorRemote: true, gameId: launchId.value, localIsHost: isHost, localVersion, remoteGames,
  });
  const remoteRow = remoteGames.find((game) => game.id === launchId.value && game.runtimeMode === 'host');
  const remoteVersion = String(remoteRow?.version || remoteRow?.release?.version || '');
  const confirmed = decision !== 'remote' || (!!pinned && !!remoteRow && matchesRemoteRelease(pinned, remoteRow));
  return { decision: confirmed ? decision : 'version_mismatch', localVersion, remoteVersion, remoteRow, remoteSessionId: activeRemoteGameSessionId(status) };
}

function remoteHostBlockedError(result: { decision: RemoteHostLaunchDecision; localVersion: string; remoteVersion: string }): Error {
  if (result.decision === 'not_hosted') return new Error(t('remoteHostRun.notHosted'));
  if (result.localVersion === result.remoteVersion) return new Error(t('gameCatalog.remoteLocalMissing'));
  return new Error(t('remoteHostRun.versionMismatch', { local: result.localVersion || '-', remote: result.remoteVersion || '-' }));
}

async function refreshRemoteHostDecision() {
  try { remoteHostDecision.value = (await resolveRemoteHostDecision()).decision; } catch (_) { remoteHostDecision.value = 'local'; }
}

// 发 game.start 让被控端运行；设备映射直接用配置页的（投影设备 id 与被控端设备 id 相同）
async function startOnControlledSide(id: string, launchParameters: Record<string, unknown>, playTitle: string,
  mapping: Record<string, string[]>, identity: ReleaseIdentity, remote: RemoteRelease) {
  const started: any = await sendRemoteGameCommand('game.start', {
    gameId: id,
    gameName: playTitle || undefined,
    ...remoteStartFields(identity, remote),
    deviceMap: mapping,
    params: launchParameters,
  });
  const query: Record<string, string> = { id, locale: currentLocale(), localeTag: localeTag(currentLocale()) };
  query.release = JSON.stringify(identity);
  // 本局会话 id：运行页与游戏库的停止/改参只认这一局，被控端重开同一游戏也不会误操作新局
  const gameSessionId = String(started?.result?.sessionId || started?.sessionId || '');
  if (gameSessionId) query.gameSessionId = gameSessionId;
  setActivePlay({
    carrierType: 'game',
    id,
    title: playTitle,
    remoteHost: true,
    remoteSessionId: remoteSession.sessionId.value || null,
    resume: { name: 'game_remote_runtime', query },
  });
  router.push({ name: 'game_remote_runtime', query });
}
const startError = ref('');

// 主控端远程模式：玩法跑在本机，被控端要登记一次远程占用；被控端本地玩法运行中会被拒。
// 只对被控端「看不到载体」的玩法在这里登记（插件、外部代理游戏）；页面式游戏与
// HostRuntime 由后端的 /api/games/:id/start、/api/game-runtime/start 在启动前登记，
// 保证「被拒 ⇒ 一定没启动」（失败可见），不依赖前端先失败。
async function occupyRemotePlayIfNeeded(): Promise<boolean> {
  if (!remoteSession.isOperatorRemote.value) return true;
  if (!needsFrontendOccupy(carrierType.value)) return true;
  try {
    await remoteSession.occupyPlay(playId.value, title.value);
    return true;
  } catch (error: any) {
    startError.value = friendlyMessage(error, (key) => t(key), t('playConfig.startFailed'));
    return false;
  }
}

async function start(force: boolean, mode: 'immediate' | 'button' | 'voice' = 'immediate') {
  const meta = play.value;
  // 强行启动只跳过配置项校验，不跳过元数据和游戏包校验。
  if (!canStart.value || !meta) return;
  startError.value = '';
  pendingStartMode.value = mode;
  if (!force && blocking.value.length > 0) {
    startError.value = t('playConfig.hasBlocking');
    pendingStartMode.value = null;
    return;
  }
  if (mode === 'button') {
    if (!startTriggerDeviceId.value) {
      startError.value = t('playConfig.pickTriggerFirst');
      pendingStartMode.value = null;
      return;
    }
    if (triggerTestStatus.value !== 'ok') {
      startError.value = t('playConfig.testFirst');
      pendingStartMode.value = null;
      return;
    }
  }
  if (mode === 'voice') {
    if (voiceTestStatus.value !== 'ok') {
      startError.value = t('playConfig.testFirst');
      pendingStartMode.value = null;
      return;
    }
  }

  const id = launchId.value;
  const externalUrl = meta.externalUrl || '';
  startBusy.value = true;
  try {
    const cfg = carrierConfirmConfig(meta);
    if (cfg && (!(await openCarrierConfirm(cfg)) || play.value !== meta)) return;
    saveConfig();
    // 启动参数：hidden 参数一律用 manifest 默认值，忽略本地保存的旧值。
    const snapshot = () => JSON.stringify({ mapping: deviceMapping, values: withHiddenDefaults(meta.params, parameters) });
    const confirmed = snapshot();
    const { mapping, values: launchParameters } = JSON.parse(confirmed) as {
      mapping: Record<string, string[]>, values: Record<string, unknown>,
    };
    const checkConfig = () => {
      recomputeBlocking();
      if (snapshot() !== confirmed || (!force && blocking.value.length)) {
        throw new Error(t('playConfig.configChanged'));
      }
    };
    const release = carrierType.value === 'game' ? releaseFromMeta(meta) : null;
    if (play.value !== meta) return;
    if (!(await occupyRemotePlayIfNeeded())) return;
    const operatorRemoteSessionId = remoteSession.isOperatorRemote.value ? (remoteSession.sessionId.value || null) : null;
    const playTitle = title.value;
    const remoteHost = await resolveRemoteHostDecision().catch(() => { throw new Error(t('remoteHostRun.statusFailed')); });
    if (play.value !== meta) return;
    if (remoteHost.decision === 'not_hosted' || remoteHost.decision === 'version_mismatch') throw remoteHostBlockedError(remoteHost);
    if (remoteHost.decision === 'remote' && mode !== 'immediate') throw new Error(t('remoteHostRun.buttonStartUnsupported'));

    if (release) {
      checkConfig();
      const recordStart = (launched: GameRelease) => {
        void savePlayedGame(meta, launched, launchParameters, mapping);
        trackPlayStart({
          carrier: 'game',
          id,
          version: launched.version,
          source: String(meta.source || route.query.source || ''),
          device_types: mappedDeviceTypes(mapping, devices.value),
          device_macs: mappedDeviceMacs(mapping),
          roles: mappedRoles(mapping),
          device_count: mappedDeviceCount(mapping),
        });
      };
      if (remoteHost.decision === 'remote') {
        if (!meta.release || !remoteHost.remoteRow) throw new Error(t('gameCatalog.remoteLocalMissing'));
        await suspendLiveStreams();
        await startOnControlledSide(id, launchParameters, playTitle, mapping, meta.release, remoteHost.remoteRow);
        recordStart(release);
        return;
      }
      // 被控端还在跑上一局分离式游戏：先停掉，避免两局同时驱动同一批设备
      if (remoteHost.remoteSessionId) await sendRemoteGameCommand('game.stop', { gameSessionId: remoteHost.remoteSessionId }).catch(() => {});
      if (play.value !== meta) return;
      checkConfig();
      // 先关掉配置页的 live 订阅并等后端清理完，避免清理把游戏刚设的 report_delay 写回 5000ms。
      await suspendLiveStreams();
      const started = await requestGameStart(
        id,
        mapping,
        launchParameters,
        mode !== 'immediate',
        {
          gamePath: release.gamePath,
          version: release.version || undefined,
          packageSha256: release.packageSha256 || undefined,
          externalUrl: release.cached ? undefined : externalUrl,
          release: meta.release,
        },
      );
      recordStart({ ...release, gamePath: started.gamePath, version: started.version });
      if (isHostRuntime(started)) {
        const hostQuery: Record<string, string> = { id };
        if (started.gamePath) hostQuery.gamePath = started.gamePath;
        if (release.version) hostQuery.version = release.version;
        if (release.packageSha256) hostQuery.packageSha256 = release.packageSha256;
        if (meta.release) hostQuery.release = JSON.stringify(meta.release);
        hostQuery.locale = currentLocale();
        hostQuery.localeTag = localeTag(currentLocale());
        if (started.deferred) {
          hostQuery.startMode = mode;
          hostQuery.deviceMap = JSON.stringify(mapping);
          hostQuery.params = JSON.stringify(launchParameters);
          if (startTriggerDeviceId.value) hostQuery.startTriggerDeviceId = startTriggerDeviceId.value;
          if (mode === 'voice') {
            hostQuery.voicePhraseLabel = voicePhraseText.value;
            hostQuery.voiceMicId = voiceMicId.value;
          }
        }
        setActivePlay({
          carrierType: 'game',
          id,
          title: playTitle,
          ...(operatorRemoteSessionId ? { remoteSessionId: operatorRemoteSessionId } : {}),
          resume: { name: 'game_runtime', query: hostQuery },
        });
        router.push({ name: 'game_runtime', query: hostQuery });
        return;
      }
      const resumeQuery: Record<string, string> = {
        id,
        deviceMap: JSON.stringify(mapping),
        params: JSON.stringify(launchParameters),
        locale: currentLocale(),
        localeTag: localeTag(currentLocale()),
      };
      if (externalUrl && !release.cached) resumeQuery.externalUrl = externalUrl;
      if (started.gamePath) resumeQuery.gamePath = started.gamePath;
      // 宿主签发的一次性游戏令牌：云存档按它解析 gameId，页面自己不传游戏 id。
      const gameToken = String((started as any)?.runtime?.gameToken || '');
      if (gameToken) resumeQuery.gameToken = gameToken;
      if (mode === 'button' && startTriggerDeviceId.value) {
        resumeQuery.startMode = 'button';
        resumeQuery.startTriggerDeviceId = startTriggerDeviceId.value;
      } else if (mode === 'voice') {
        resumeQuery.startMode = 'voice';
        resumeQuery.voicePhraseLabel = voicePhraseText.value;
        resumeQuery.voiceMicId = voiceMicId.value;
      }
      setActivePlay({
        carrierType: 'game',
        id,
        title: playTitle,
        ...(operatorRemoteSessionId ? { remoteSessionId: operatorRemoteSessionId } : {}),
        resume: { name: 'game_current', query: resumeQuery },
      });
      router.push({ name: 'game_current', query: resumeQuery });
    } else {
      await suspendLiveStreams();
      const res = await fetch(`/api/plugins/${encodeURIComponent(playId.value)}/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceMap: { ...deviceMapping },
          params: launchParameters,
          locale: currentLocale(),
          localeTag: localeTag(currentLocale()),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        // 错误码透出：远程模式下被控端本地玩法在跑时会以 HOST_PLAY_ACTIVE 拒绝启动
        const error: any = new Error(apiErrorMessage(data, t('playConfig.pluginStartFailed')));
        error.code = data?.error?.code;
        throw error;
      }
      trackPlayStart({
        carrier: 'plugin',
        id: playId.value,
        version: String(play.value?.version || ''),
        source: String(play.value?.source || 'plugin'),
        device_types: mappedDeviceTypes(deviceMapping, devices.value),
        device_macs: mappedDeviceMacs(deviceMapping),
        roles: mappedRoles(deviceMapping),
        device_count: mappedDeviceCount(deviceMapping),
      });
      setActivePlay({
        carrierType: 'plugin',
        id: playId.value,
        title: playTitle,
        ...(operatorRemoteSessionId ? { remoteSessionId: operatorRemoteSessionId } : {}),
        resume: { name: 'plugin_run', params: { id: playId.value } },
      });
      router.push({ name: 'plugin_run', params: { id: playId.value } });
    }
  } catch (e: any) {
    resumeLiveStreams();
    startError.value = friendlyMessage(e, (key) => t(key), t('playConfig.startFailed'));
    // 插件启动失败：释放刚登记的占用，避免挂在被控端（页面式/HostRuntime 由后端启动接口负责）
    if (remoteSession.isOperatorRemote.value && needsFrontendOccupy(carrierType.value)) {
      await remoteSession.releasePlay(playId.value).catch(() => {});
    }
  } finally {
    startBusy.value = false;
    pendingStartMode.value = null;
  }
}

function startImmediate() {
  return start(false, 'immediate');
}

function openButtonStartDialog() {
  startError.value = '';
  if (loadingAll.value) {
    startError.value = t('playConfig.loadingPlay');
    return;
  }
  if (blocking.value.length > 0) {
    startError.value = t('playConfig.hasBlocking');
    return;
  }
  if (!startTriggerDeviceId.value) startTriggerDeviceId.value = pickDefaultTriggerDeviceId();
  triggerTestStatus.value = 'idle';
  buttonStartDialog.visible = true;
}

function closeButtonStartDialog() {
  buttonStartDialog.visible = false;
}

function onButtonStartDialogClosed() {
  stopTriggerTest();
  triggerTestStatus.value = 'idle';
}

async function confirmButtonStart() {
  if (!canConfirmButtonStart.value) return;
  await start(false, 'button');
  if (!startError.value) closeButtonStartDialog();
}

function cancel() { router.push({ name: 'play_library' }); }

async function reloadConfig() {
  if (carrierConfirm.visible) resolveCarrierConfirm(false);
  await loadAll();
  if (!play.value) return;
  recomputeBlocking();
  void loadModelCatalog();
  void refreshRemoteHostDecision();
}

onMounted(() => {
  onResize();
  window.addEventListener('resize', onResize);
  void reloadConfig();
});
watch(() => route.fullPath, () => {
  pinnedConfig = null;
  unsafeConfirmed.value = false;
  if (route.name === 'play_config') void reloadConfig();
});
watch(locale, () => {
  if (pinnedConfig && play.value) play.value = localizePlay(pinnedConfig.game, currentLocale());
});
onUnmounted(() => {
  loadSequence++;
  resumeLiveStreams();
  play.value = null;
  resolveCarrierConfirm(false);
  window.removeEventListener('resize', onResize);
  stopTriggerTest();
  stopVoiceTest();
});
</script>

<style scoped>
.play-config-page {
  padding: 16px;
  width: 100%;
  max-width: 1200px;
  margin: 0 auto;
  box-sizing: border-box;
}

/* 游戏配置沿用游戏运行页的窄容器、白色卡片和圆角节奏，避免配置和游玩像两个产品。 */
.game-config-surface {
  max-width: 900px;
  padding: 20px 16px 40px;
  background: var(--bg-app);
  color: var(--text-primary);
}

.game-config-surface .el-card {
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  box-shadow: var(--shadow-light);
  background: var(--bg-surface);
}

.game-config-surface .el-card__header {
  padding: 16px 20px;
  border-bottom-color: var(--border-subtle);
}

.game-config-surface .el-card__body {
  padding: 20px;
}

.game-config-surface .param-section-title {
  border-radius: 8px;
  background: var(--bg-elevated);
}

.game-config-surface .action-section {
  padding: 14px;
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  background: var(--bg-surface);
}

.config-header-card,
.device-mapping-card,
.params-config-card,
.summary-card {
  margin-bottom: 16px;
}

.card-header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
}

.mapping-refresh {
  margin-left: auto;
}

.carrier-type-tag,
.advanced-collapse {
  margin-left: 8px;
}

.advanced-collapse {
  margin-top: 8px;
}

.status-badge {
  margin-left: auto;
}

.play-overview {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 24px;
}

.play-basic-info {
  flex: 1;
}

.play-title {
  margin: 0 0 8px 0;
  font-size: 20px;
  color: var(--el-text-color-primary);
}

.play-description {
  margin: 0 0 12px 0;
  color: var(--el-text-color-regular);
}

.play-meta {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.loading-status {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
}

.loading-info {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--el-text-color-regular);
}

.loading-container {
  padding: 20px 0;
}

.role-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.role-description {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.params-form {
  margin-top: 16px;
}

.param-label {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: normal;
  word-break: break-word;
}

.param-warning {
  margin-top: 4px;
}

.howto-alert {
  margin-top: 12px;
}

.local-model-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.local-model-line + .local-model-line {
  margin-top: 4px;
}

.howto-body {
  white-space: pre-line;
  line-height: 1.6;
  font-size: 13px;
}

.role-id {
  display: inline-block;
  margin-right: 8px;
  color: var(--el-text-color-placeholder);
}

.param-section {
  margin-bottom: 8px;
}

.param-section-title {
  margin: 8px 0 12px;
  padding: 6px 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
  background: var(--el-fill-color-light);
  border-radius: 6px;
}

.param-control {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.param-control--wide,
.param-textarea {
  width: 100%;
}

.param-unit {
  color: var(--el-text-color-secondary);
  font-size: 13px;
  white-space: nowrap;
}

.param-hint {
  margin-top: 6px;
  width: 100%;
}

.param-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

.param-meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.summary-content {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.summary-section h4 {
  margin: 0 0 8px 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.mapping-list {
  margin: 0;
  padding-left: 20px;
  color: var(--el-text-color-regular);
}

.mapping-list li {
  margin-bottom: 4px;
}

.params-preview {
  font-family: 'Courier New', monospace;
}

.action-section {
  margin-top: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.start-trigger-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 语音测试的音量条：宽度按实时响度走，给用户「麦克风在工作」的反馈。 */
.voice-level-track {
  width: 100%;
  height: 8px;
  border-radius: 4px;
  background: #e2e8f0;
  overflow: hidden;
}

.voice-level-bar {
  height: 100%;
  border-radius: 4px;
  background: #409eff;
  transition: width .08s linear;
}

.action-buttons {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
  flex-wrap: wrap;
}

.blocking-section {
  margin-top: 16px;
}

.blocking-section h4 {
  margin: 0 0 12px 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-color-warning);
}

.carrier-confirm-message,
.button-start-hint {
  margin: 0 0 16px;
  line-height: 1.7;
  color: var(--el-text-color-regular);
  white-space: pre-line;
}

.voice-phrase-list {
  margin: 0 0 16px;
  padding: 10px 12px;
  line-height: 1.6;
  border-radius: 6px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
}

@media (max-width: 768px) {
  .play-overview {
    flex-direction: column;
    align-items: stretch;
  }

  .play-config-page {
    padding: 8px;
    min-height: 100vh;
    box-sizing: border-box;
    overflow-x: hidden;
    position: relative;
  }

  .config-header-card,
  .device-mapping-card,
  .params-config-card,
  .summary-card {
    margin-bottom: 12px;
  }

  .play-overview {
    flex-direction: column;
    gap: 12px;
  }

  .play-title {
    font-size: 18px;
  }

  .play-meta {
    flex-direction: column;
    align-items: flex-start;
  }

  /* 设备映射表格在移动端改为卡片式布局 */
  .el-table {
    display: none;
  }

  .device-mapping-mobile {
    display: block;
  }

  .device-card {
    border: 1px solid var(--el-border-color);
    border-radius: 8px;
    padding: 16px;
    margin-bottom: 12px;
    background: var(--el-bg-color);
  }

  .device-card-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 12px;
  }

  .device-card-title {
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .device-card-description {
    font-size: 12px;
    color: var(--el-text-color-secondary);
    margin-bottom: 12px;
  }

  .device-card-select {
    width: 100%;
    margin-bottom: 8px;
  }

  .params-form .el-form-item {
    margin-bottom: 16px;
  }

  .params-form .el-form-item__label {
    line-height: 1.4;
    margin-bottom: 8px;
  }

  .params-form .el-input-number,
  .params-form .el-select {
    width: 100% !important;
  }

  .summary-content {
    gap: 16px;
  }

  .mapping-list {
    font-size: 14px;
  }

  .action-section {
    margin-top: 20px;
    margin-bottom: 30px;
    padding: 20px 0;
    position: relative;
    z-index: 10;
    background: var(--el-bg-color);
  }

  .action-buttons {
    flex-direction: column;
    gap: 12px;
    width: 100%;
  }

  .action-buttons .el-button {
    width: 100%;
    height: 48px;
    font-size: 16px;
    border-radius: 8px;
    touch-action: manipulation;
  }

  .summary-card {
    margin-bottom: 20px;
    overflow: visible;
  }

  .summary-card .el-card__body {
    padding-bottom: 20px;
  }

  .blocking-section {
    margin-bottom: 20px;
  }

  .blocking-section .el-alert {
    margin-bottom: 8px;
    font-size: 14px;
  }

  .play-config-page::after {
    content: '';
    display: block;
    height: 40px;
  }

  .el-input__inner,
  .el-select .el-input__inner,
  .el-input-number .el-input__inner {
    min-height: 44px;
    font-size: 16px;
  }

  .el-select-dropdown__item {
    min-height: 44px;
    line-height: 44px;
    font-size: 16px;
  }

  .el-card {
    overflow: visible;
  }

  .el-card__body {
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
}

@media (min-width: 769px) {
  .device-mapping-mobile {
    display: none;
  }
}
</style>
