<template>
  <!-- 远程游戏运行层顶部的细状态栏：游戏、角色、连接、授权 + 设备抽屉 / 授权 / 离开 -->
  <div class="remote-run-bar">
    <div class="info">
      <strong class="game-name" :title="gameName">{{ gameName }}</strong>
      <el-tag size="small" effect="plain">{{ role === 'owner' ? t('remoteGame.roleOwner') : t('remoteGame.roleOperator') }}</el-tag>
      <span class="link" :class="{ warn: reconnecting || peerOffline }">
        <!-- 主机端：本机连着服务器但控制端掉线时，游戏照常运行，要能看出对方离线 -->
        <i class="dot"></i>{{ reconnecting ? t('remoteGame.reconnecting') : peerOffline ? t('remoteGame.peerOffline') : t('remoteGame.online') }}
      </span>
      <el-tag size="small" :type="authorized ? 'success' : 'warning'">
        <!-- 主机端未授权是「还没授权给对方」，控制端是「等主机授权」 -->
        {{ authorized ? t('remoteGame.authorized') : role === 'owner' ? t('remoteGame.waiting') : t('remoteGame.waitAuth') }}
      </el-tag>
    </div>
    <div class="actions">
      <el-button size="small" @click="drawer = true">{{ t('remoteGame.devices') }} · {{ deviceCount }}</el-button>
      <el-button v-if="role === 'owner'" size="small" :loading="busy" @click="emit('toggleAuth')">
        {{ authorized ? t('remoteGame.revoke') : t('remoteGame.authorize') }}
      </el-button>
      <el-button size="small" type="danger" plain :disabled="busy" @click="emit('leave')">{{ t('remoteGame.leave') }}</el-button>
    </div>
    <!-- 运行层是 z-index:2000 的 fixed 层、停止按钮 2100：抽屉挂到 body 并固定 3000 才能盖住两者 -->
    <el-drawer v-model="drawer" :title="t('remoteGame.devices')" direction="rtl" size="min(440px, 92vw)" append-to-body :z-index="3000">
      <slot name="devices" />
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

defineProps<{
  gameName: string
  role: 'owner' | 'operator' | string
  reconnecting: boolean
  peerOffline?: boolean
  authorized: boolean
  deviceCount: number
  busy: boolean
}>()
// 离开确认由父级（RemoteGamePanel）负责：局结束、本组件卸载后父级仍在，确认流程能走完
const emit = defineEmits<{ toggleAuth: []; leave: [] }>()
const { t } = useI18n()
const drawer = ref(false)

</script>

<style scoped>
.remote-run-bar { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 44px; padding: 0 12px 0 16px; box-sizing: border-box; border-bottom: 1px solid var(--el-border-color-lighter); background: var(--el-bg-color); }
.info, .actions { display: flex; align-items: center; gap: 10px; min-width: 0; }
.actions { flex: 0 0 auto; gap: 0; }
.game-name { overflow: hidden; color: var(--el-text-color-primary); font-size: 14px; white-space: nowrap; text-overflow: ellipsis; }
.link { display: inline-flex; align-items: center; gap: 6px; color: var(--el-text-color-regular); font-size: 12px; white-space: nowrap; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--el-color-success); }
.link.warn { color: var(--el-color-warning-dark-2); }
.link.warn .dot { background: var(--el-color-warning); }
.actions .el-button + .el-button { margin-left: 8px; }
@media (max-width: 640px) { .info .el-tag { display: none; } }
</style>
