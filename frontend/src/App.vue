<template>
  <el-config-provider :locale="elementLocale">
  <div id="app" :class="{ 'has-remote-bar': hasRemoteBar }">
    <div class="app-container">
      <AppTitleBar :collapsed="isCollapsed" @toggle-sidebar="toggleSidebar" />
      <!-- 远程会话条：两端共用，挂在标题栏之下，全屏运行层也可见 -->
      <RemoteSessionBar />

      <!-- 左侧导航栏 -->
      <div
        class="sidebar"
        :class="{ 'sidebar-collapsed': isCollapsed }"
        :style="{ width: isCollapsed ? '64px' : '200px' }"
      >
        <el-menu
          :default-active="menuActive"
          class="sidebar-menu"
          :collapse="isCollapsed"
          :collapse-transition="false"
          router
        >
          <el-menu-item index="/home">
            <el-icon><HomeFilled /></el-icon>
            <template #title>{{ t('nav.home') }}</template>
          </el-menu-item>

          <el-menu-item index="/devices">
            <el-icon><Monitor /></el-icon>
            <template #title>{{ t('nav.devices') }}</template>
          </el-menu-item>

          <el-menu-item index="/free-console">
            <el-icon><Operation /></el-icon>
            <template #title>{{ t('nav.freeConsole') }}</template>
          </el-menu-item>

          <el-menu-item index="/plays">
            <el-icon><VideoPlay /></el-icon>
            <template #title>{{ t('nav.plays') }}</template>
          </el-menu-item>

          <el-menu-item index="/remote">
            <el-icon><Link /></el-icon>
            <template #title>{{ t('nav.remote') }}</template>
          </el-menu-item>

          <div v-if="!isCollapsed" class="menu-group-label">{{ t('nav.groupSystem') }}</div>
          <div v-else class="menu-group-divider" role="separator" />

          <el-tooltip
            :disabled="!isMenuLocked('/network')"
            :content="t('remoteSession.lock.menu')"
            placement="right"
          >
            <el-menu-item index="/network" :disabled="isMenuLocked('/network')" :class="{ 'menu-locked': isMenuLocked('/network') }">
              <el-icon><Connection /></el-icon>
              <template #title>{{ t('nav.network') }}</template>
            </el-menu-item>
          </el-tooltip>

          <el-tooltip
            :disabled="!isMenuLocked('/account')"
            :content="t('remoteSession.lock.menu')"
            placement="right"
          >
            <el-menu-item index="/account" :disabled="isMenuLocked('/account')" :class="{ 'menu-locked': isMenuLocked('/account') }">
              <el-icon><User /></el-icon>
              <template #title>{{ t('nav.account') }}</template>
            </el-menu-item>
          </el-tooltip>

          <el-tooltip
            :disabled="!isMenuLocked('/settings')"
            :content="t('remoteSession.lock.menu')"
            placement="right"
          >
            <el-menu-item index="/settings" :disabled="isMenuLocked('/settings')" :class="{ 'menu-locked': isMenuLocked('/settings') }">
              <el-icon><Setting /></el-icon>
              <template #title>{{ t('nav.settings') }}</template>
            </el-menu-item>
          </el-tooltip>

          <el-tooltip
            :disabled="!isMenuLocked('/logs')"
            :content="t('remoteSession.lock.menu')"
            placement="right"
          >
            <el-menu-item index="/logs" :disabled="isMenuLocked('/logs')" :class="{ 'menu-locked': isMenuLocked('/logs') }">
              <el-icon><Document /></el-icon>
              <template #title>{{ t('nav.logs') }}</template>
            </el-menu-item>
          </el-tooltip>
        </el-menu>

        <!-- 左下角：客服入口 + 主题切换 -->
        <div class="sidebar-footer" :class="{ 'is-collapsed': isCollapsed }">
          <div class="support-entry" @click="router.push('/support')">
            <el-icon><Service /></el-icon>
            <span v-if="!isCollapsed" class="support-entry__label">{{ t('nav.support') }}</span>
          </div>
          <ThemeSwitch :compact="isCollapsed" />
        </div>
      </div>

      <!-- 主内容区域 -->
      <div class="main-container" :style="isMobile ? { marginLeft: 0 } : { marginLeft: isCollapsed ? '64px' : '200px', width: 'calc(100% - ' + (isCollapsed ? '64px' : '200px') + ')' }">
        <!-- 主要内容 -->
        <div class="main-content">
          <router-view />
        </div>
      </div>
    </div>

    <!-- 移动端遮罩层 -->
    <div 
      v-if="isMobile && !isCollapsed" 
      class="mobile-overlay"
      @click="toggleSidebar"
    ></div>
  </div>
  </el-config-provider>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { Monitor, Operation, VideoPlay, Connection, HomeFilled, Document, User, Service, Setting, Link } from '@element-plus/icons-vue'
import { useAuth } from './composables/useAuth'
import { useTheme } from './composables/useTheme'
import { clearActivePlay, useActivePlay } from './composables/useActivePlay'
import { refreshCatalog, runGameAutoUpdates, useGameCatalog } from './composables/useGameCatalog'
import { router } from './router'
import AppTitleBar from './components/AppTitleBar.vue'
import ThemeSwitch from './components/ThemeSwitch.vue'
import RemoteSessionBar from './components/RemoteSessionBar.vue'
import { useLocale } from './i18n/useLocale'
import { useRemoteSession } from './composables/useRemoteSession'
import { isMenuItemLocked } from './remote/remoteLock'
import { barVisible } from './remote/remoteSessionState'

const { t } = useI18n()
const { checkSession } = useAuth()
const { init: initTheme, dispose: disposeTheme } = useTheme()
const { elementLocale, initFromDesktop } = useLocale()
const remoteSession = useRemoteSession()

// 主控端远程模式下：网络/账号/设置/日志置灰（客服入口保持可用）
const isMenuLocked = (path: string) => isMenuItemLocked(path, remoteSession.isOperatorRemote.value)
const hasRemoteBar = computed(() => barVisible(remoteSession.ui.value))

const route = useRoute()
const { automatic } = useGameCatalog()
const { activePlay } = useActivePlay()
let catalogTimer: number | undefined
let foregroundSyncAt = 0

function canAutoUpdate(id?: string) {
  return document.visibilityState === 'visible' && !remoteSession.isOperatorRemote.value &&
    route.name !== 'play_config' && route.name !== 'game_runtime' && (!id || activePlay.value?.id !== id)
}

async function syncGames() {
  if (document.visibilityState !== 'visible') return
  await refreshCatalog(true)
  if (automatic.value) void runGameAutoUpdates(canAutoUpdate)
}

function syncGamesOnForeground() {
  if (document.visibilityState !== 'visible' || Date.now() - foregroundSyncAt < 500) return
  foregroundSyncAt = Date.now()
  void syncGames()
}

watch(() => route.name, (name) => { if (name === 'play_library') syncGamesOnForeground() })
watch(automatic, (value) => { if (value) void syncGames() })
const isCollapsed = ref(false)
const isMobile = ref(false)

// GameHost 启动导航：Electron 主进程在 window.GameHost.launch 时通过 IPC 通知，
// 前端跳转到原生配置页（source=remote）。非 Electron 环境下 gameHostNav 不存在。
let disposeGameHostNav: (() => void) | null = null
let disposeLocalAppWindow: (() => void) | null = null

// 游戏库相关页面（游戏站/配置/运行）统一高亮「游戏库」入口
const menuActive = computed(() => {
  if (route.path === '/browser' || route.path.startsWith('/plays')) return '/plays'
  return route.path
})

const checkMobile = () => {
  isMobile.value = window.innerWidth <= 768
  if (isMobile.value) {
    isCollapsed.value = true
  }
}

const toggleSidebar = () => {
  isCollapsed.value = !isCollapsed.value
}

onMounted(() => {
  checkMobile()
  window.addEventListener('resize', checkMobile)
  // 主题：读取持久化选择 + 监听系统深浅色
  initTheme()
  void initFromDesktop()
  // 启动时校验一次账号登录态（fire-and-forget，不阻塞页面）
  checkSession()
  syncGamesOnForeground()
  window.addEventListener('focus', syncGamesOnForeground)
  document.addEventListener('visibilitychange', syncGamesOnForeground)
  catalogTimer = window.setInterval(() => {
    if (route.name === 'play_library' || automatic.value) void syncGames()
  }, 60_000)
  // 监听 GameHost 启动导航（仅 Electron 壳注入）
  const nav = (window as any).gameHostNav
  if (nav && typeof nav.onNavigate === 'function') {
    disposeGameHostNav = nav.onNavigate((data: { path?: string }) => {
      if (data && typeof data.path === 'string' && data.path) {
        router.push(data.path)
      }
    })
  }
  if (window.localAppWindowApi) {
    disposeLocalAppWindow = window.localAppWindowApi.onClosed(() => {
      clearActivePlay()
    })
  }
})

onUnmounted(() => {
  window.removeEventListener('resize', checkMobile)
  window.removeEventListener('focus', syncGamesOnForeground)
  document.removeEventListener('visibilitychange', syncGamesOnForeground)
  window.clearInterval(catalogTimer)
  disposeTheme()
  if (disposeGameHostNav) {
    disposeGameHostNav()
    disposeGameHostNav = null
  }
  if (disposeLocalAppWindow) {
    disposeLocalAppWindow()
    disposeLocalAppWindow = null
  }
})
</script>

<style>
/* 全局样式重置 */
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

html, body {
  height: 100%;
  margin: 0;
  padding: 0;
  overflow: hidden;
}

#app {
  height: 100vh;
  margin: 0;
  padding: 0;
}
</style>

<style scoped>
#app {
  --shell-top: 40px;
}

#app.has-remote-bar {
  --shell-top: 76px;
}

.app-container {
  height: 100vh;
  position: relative;
  margin: 0;
  padding: 0;
}

.sidebar {
  background-color: var(--bg-app);
  border-right: 1px solid var(--border-subtle);
  transition: width 0.3s ease;
  height: calc(100vh - var(--shell-top, 40px));
  overflow-y: auto;
  position: fixed;
  top: var(--shell-top, 40px);
  left: 0;
  z-index: 1000;
}

.sidebar-collapsed {
  width: 64px !important;
}

.sidebar-menu {
  border: none;
  background-color: transparent;
  padding-top: 8px;
  --el-menu-bg-color: transparent;
  --el-menu-text-color: var(--text-muted);
  --el-menu-hover-bg-color: var(--hover-overlay);
  --el-menu-hover-text-color: var(--text-primary);
  --el-menu-active-color: var(--accent);
}

.sidebar-menu .el-menu-item {
  height: 40px;
  line-height: 40px;
  font-size: 13.5px;
  color: var(--text-muted);
  margin: 2px 10px;
  border-radius: 8px;
  position: relative;
}

.sidebar-menu .el-menu-item .el-icon {
  font-size: 17px;
}

.sidebar-menu .el-menu-item:hover {
  background-color: var(--hover-overlay);
  color: var(--text-primary);
}

/* 激活态：青色高亮 + 左侧点缀条 */
.sidebar-menu .el-menu-item.is-active {
  background-color: var(--accent-glow);
  color: var(--accent);
}

.sidebar-menu .el-menu-item.is-active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 18px;
  border-radius: 2px;
  background-color: var(--accent);
}

/* 远程模式下置灰的菜单项：整行半透明 + 禁用光标（覆盖 EP 默认 .25） */
.sidebar-menu .el-menu-item.menu-locked,
.sidebar-menu .el-menu-item.menu-locked:hover {
  opacity: 0.38;
  cursor: not-allowed;
  background: none;
}
.sidebar-menu .el-menu-item.menu-locked::before { display: none; }

/* 折叠时菜单项去掉水平边距，保持图标居中 */
.sidebar-collapsed .sidebar-menu .el-menu-item {
  margin: 2px 4px;
}

/* 菜单分组标题（展开） / 分隔线（折叠） */
.menu-group-label {
  padding: 16px 20px 6px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: var(--tracking-label);
  text-transform: uppercase;
  color: var(--text-faint);
  white-space: nowrap;
  user-select: none;
}

.menu-group-divider {
  height: 1px;
  margin: 10px 14px;
  background: var(--border-subtle);
}

/* 侧边栏吸底：菜单滚它的，底部固定主题切换 */
.sidebar {
  display: flex;
  flex-direction: column;
}
.sidebar-menu {
  flex: 1;
}

.sidebar-footer {
  padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.support-entry {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  color: var(--text-muted);
  font-size: 13px;
  cursor: pointer;
  transition: color 0.2s ease, background-color 0.2s ease;
}

.support-entry:hover {
  color: var(--accent);
  background-color: var(--accent-glow);
}

.support-entry__label {
  white-space: nowrap;
}

.sidebar-footer.is-collapsed .support-entry {
  padding: 8px 0;
}

.sidebar-footer.is-collapsed :deep(.theme-switch__label) {
  display: none;
}

.main-container {
  width: 100%;
  height: 100vh;
  padding-top: var(--shell-top, 40px);
  background-color: var(--bg-app);
  transition: margin-left 0.3s ease;
  display: flex;
  flex-direction: column;
}

.main-content {
  padding: 16px;
  background-color: var(--bg-app);
  flex: 1;
  overflow-y: auto;
  margin: 0;
  /* 作为绝对定位子元素（如 PlayCarrierShell 的 browser 壳 inset:0）的定位基准，
     使其相对内容区铺满而非盖到左侧 fixed 侧边栏下方 */
  position: relative;
}

.mobile-overlay {
  position: fixed;
  top: var(--shell-top, 40px);
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(0, 0, 0, 0.5);
  z-index: 999;
}

/* 移动端适配 */
@media (max-width: 768px) {
  .sidebar {
    transition: transform 0.3s ease, width 0.3s ease;
    box-shadow: 2px 0 8px rgba(0, 0, 0, 0.15);
    width: 240px !important;
  }
  
  .sidebar.sidebar-collapsed {
    transform: translateX(-100%);
  }
  
  .sidebar:not(.sidebar-collapsed) {
    transform: translateX(0);
  }
  
  .main-container {
    margin-left: 0 !important;
  }

  .main-content {
    padding: 0;
    margin: 0;
  }
}

@media (max-width: 480px) {
  .main-content {
    padding: 0;
    margin: 0;
  }

  .sidebar:not(.sidebar-collapsed) {
    width: 220px !important;
  }

  .sidebar-menu .el-menu-item {
    padding-left: 16px !important;
  }
}
</style>
