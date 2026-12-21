const { installStdioErrorGuards } = require('./stdioErrorGuard.js');

installStdioErrorGuards();

const path = require('path');
const { app, BrowserWindow, dialog, ipcMain, shell, webContents } = require('electron');

const userDataArg = process.argv.find((arg) => arg.startsWith('--user-data-dir='));
if (userDataArg) {
  app.setPath('userData', userDataArg.slice('--user-data-dir='.length));
}
const { autoUpdater } = require('electron-updater');
const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const fs = require('fs');
const { spawn } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');
const { BRIDGE_INTERNAL_HEADER } = require('../backend/constants/bridgeAccess.js');
const externalGameAccessService = require('../backend/services/externalGameAccessService.js');
const gameHost = require('./gameHost.js');
const { createLocalAppWindowController, attachGameMediaPermissions } = require('./localAppWindow.js');
const { createBleMainIntegration } = require('./ble/mainIntegration.js');
const { createBrandBleMainIntegration } = require('./ble/brandMainIntegration.js');
const { createQuitCoordinator } = require('./shutdownCoordinator.js');
const { createAppTray, getTrayIconPath } = require('./tray.js');
const {
  UPDATE_FEEDS,
  parseLatestYmlVersion,
  pickUpdateFeed,
  isNewerVersion,
} = require('./updateFeed.js');
const {
  formatElectronText,
  normalizeLocalePref,
  resolveAppLocale,
} = require('./locale.js');

let server;
let frontendServer;
let backendApp;
let mainWindow;
let updateInitialized = false;
let browserDevicePreloadPath = '';
const browserWebviewOrigins = new Map();
let bleMainIntegration = null;
let brandBleMainIntegration = null;
let appTray = null;
let closeAskInFlight = false;
let localAppWindow = null;

function quitAndInstallUpdate() {
  void quitCoordinator.quitAfterShutdown(() => {
    autoUpdater.quitAndInstall(true, true);
  });
}

function getUpdateSettingsPath() {
  return path.join(app.getPath('userData'), 'update-settings.json');
}

function getDefaultUpdateSettings() {
  let receiveTestUpdates = false;
  try {
    receiveTestUpdates = app.getVersion().includes('-');
  } catch {}
  return { receiveTestUpdates };
}

function normalizeUpdateSettings(settings = {}, defaults = getDefaultUpdateSettings()) {
  return {
    receiveTestUpdates:
      settings.receiveTestUpdates == null
        ? !!defaults.receiveTestUpdates
        : !!settings.receiveTestUpdates,
  };
}

function readUpdateSettings() {
  try {
    const raw = fs.readFileSync(getUpdateSettingsPath(), 'utf-8');
    return normalizeUpdateSettings(JSON.parse(raw));
  } catch {
    return getDefaultUpdateSettings();
  }
}

function writeUpdateSettings(settings) {
  const normalized = normalizeUpdateSettings(settings);
  fs.mkdirSync(path.dirname(getUpdateSettingsPath()), { recursive: true });
  fs.writeFileSync(
    getUpdateSettingsPath(),
    JSON.stringify(normalized, null, 2) + '\n',
    'utf-8',
  );
  return normalized;
}

function getWindowSettingsPath() {
  return path.join(app.getPath('userData'), 'window-settings.json');
}

function normalizeWindowSettings(settings = {}) {
  let closeToTray = null;
  if (settings.closeToTray === true) closeToTray = true;
  else if (settings.closeToTray === false) closeToTray = false;
  return {
    closeToTray,
    locale: normalizeLocalePref(settings.locale),
  };
}

function defaultWindowSettings() {
  return { closeToTray: null, locale: 'system' };
}

function readWindowSettings() {
  try {
    return normalizeWindowSettings(JSON.parse(fs.readFileSync(getWindowSettingsPath(), 'utf-8')));
  } catch {
    return defaultWindowSettings();
  }
}

function writeWindowSettings(settings) {
  const normalized = normalizeWindowSettings({ ...readWindowSettings(), ...settings });
  fs.mkdirSync(path.dirname(getWindowSettingsPath()), { recursive: true });
  fs.writeFileSync(
    getWindowSettingsPath(),
    JSON.stringify(normalized, null, 2) + '\n',
    'utf-8',
  );
  return normalized;
}

// 自绘标题栏原生按钮配色：记住上次主题，避免浅色用户启动时右上角先闪一下深色
const DEFAULT_TITLEBAR_THEME = { color: '#141417', symbolColor: '#a1a1aa' };

function getTitleBarThemePath() {
  return path.join(path.dirname(getWindowSettingsPath()), 'titlebar-theme.json');
}

function readTitleBarTheme() {
  try {
    const saved = JSON.parse(fs.readFileSync(getTitleBarThemePath(), 'utf-8'));
    if (typeof saved?.color === 'string' && typeof saved?.symbolColor === 'string') {
      return { color: saved.color, symbolColor: saved.symbolColor };
    }
  } catch {}
  return { ...DEFAULT_TITLEBAR_THEME };
}

function writeTitleBarTheme(theme) {
  try {
    const prev = readTitleBarTheme();
    if (prev.color === theme.color && prev.symbolColor === theme.symbolColor) return;
    fs.mkdirSync(path.dirname(getTitleBarThemePath()), { recursive: true });
    fs.writeFileSync(getTitleBarThemePath(), JSON.stringify(theme), 'utf-8');
  } catch {}
}

function currentAppLocale() {
  return resolveAppLocale(readWindowSettings().locale, app.getLocale());
}

function getUpdateChannel(settings = readUpdateSettings()) {
  return settings.receiveTestUpdates ? 'test' : 'stable';
}

function getUpdateStatus(settings = readUpdateSettings()) {
  const channel = getUpdateChannel(settings);
  return {
    settings,
    channel,
    feedUrl: UPDATE_FEEDS[channel],
  };
}

async function fetchFeedVersion(feedUrl) {
  try {
    const res = await fetch(new URL('latest.yml', feedUrl).toString(), {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return parseLatestYmlVersion(await res.text());
  } catch {
    return null;
  }
}

async function resolveUpdateStatus(settings = readUpdateSettings()) {
  const base = getUpdateStatus(settings);
  if (base.channel !== 'test') {
    return { ...base, recommendedChannel: 'stable' };
  }
  const [testVersion, stableVersion] = await Promise.all([
    fetchFeedVersion(UPDATE_FEEDS.test),
    fetchFeedVersion(UPDATE_FEEDS.stable),
  ]);
  const picked = pickUpdateFeed({ channel: 'test', testVersion, stableVersion });
  return {
    ...base,
    feedUrl: picked.feedUrl,
    recommendedChannel: picked.channel,
    testVersion,
    stableVersion,
    latestVersion: picked.version,
  };
}

async function configureAutoUpdate(settings = readUpdateSettings()) {
  if (!app.isPackaged) return getUpdateStatus(settings);
  const status = await resolveUpdateStatus(settings);

  autoUpdater.allowPrerelease = status.recommendedChannel === 'test';
  try {
    autoUpdater.setFeedURL({ provider: 'generic', url: status.feedUrl });
  } catch (error) {
    console.error('[electron] Failed to set update feed URL:', error);
  }
  return status;
}

function registerUpdateIpcHandlers() {
  ipcMain.handle('update:get-settings', () => getUpdateStatus());

  ipcMain.handle('update:set-settings', (_event, settings = {}) => {
    const saved = writeUpdateSettings(settings);
    return configureAutoUpdate(saved);
  });

  ipcMain.handle('update:check', async () => {
    const currentVersion = app.getVersion();
    if (!app.isPackaged) {
      return { skipped: true, reason: 'not-packaged', currentVersion, ...getUpdateStatus() };
    }

    const status = await configureAutoUpdate();
    try {
      const result = await autoUpdater.checkForUpdates();
      const latestVersion = result?.updateInfo?.version || status.latestVersion || null;
      return {
        ...status,
        skipped: false,
        available: isNewerVersion(latestVersion, currentVersion),
        currentVersion,
        latestVersion,
      };
    } catch (error) {
      return {
        ...status,
        skipped: false,
        available: false,
        currentVersion,
        error: error?.message || String(error),
      };
    }
  });
}

function registerPluginIpcHandlers() {
  ipcMain.handle('plugin:get-runtime-info', (_event, pluginId) => {
    const pluginService = getPluginService();
    const plugin = pluginService.getPluginById(pluginId);
    if (!plugin) {
      const error = new Error('插件不存在');
      error.code = 'PLUGIN_NOT_FOUND';
      throw error;
    }
    return {
      id: plugin.id,
      homeUrl: plugin.homeUrl,
      matchUrls: plugin.matchUrls || [],
      detectorPath: plugin.detectorPath,
      detectorUrl: pathToFileURL(plugin.detectorPath).toString(),
      activePluginPath: pluginService.getActivePluginPath(),
      bridgeUrl: pluginService.getBridgeUrl(),
    };
  });

  ipcMain.handle('plugin:stop-current', () => stopActiveBridgeSession());
}

// 判断两个 URL 是否同源（用于区分应用内导航与外部链接）
function isSameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

// 获取资源路径，兼容开发和打包环境
function getResourcePath(relativePath) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, relativePath);
  }
  return path.join(__dirname, '..', relativePath);
}

function getAppRoot() {
  return app.isPackaged ? app.getAppPath() : path.join(__dirname, '..');
}

// 监管原生桥进程：macOS 启动时拉起 ycy_bridge / dglab_bridge，崩溃后 1s 自动重启。
// Windows 产品路径是 noble，不拉桥，避免和 WinRT 扫描抢适配器。
// 二进制由跨平台 Rust 桥(bridge/)构建：macOS 为 tools/ycy_bridge。
// 路径解析复用 getResourcePath：开发环境走项目 tools/，打包后走 resources/tools/。
function superviseBridge(name, binaryRelBase) {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  const ext = process.platform === 'win32' ? '.exe' : '';
  const binaryRelPath = binaryRelBase + ext;
  const binPath = getResourcePath(binaryRelPath);
  if (!fs.existsSync(binPath)) {
    console.warn(`[bridge] ${name} 二进制缺失，跳过监管: ${binPath}`);
    return;
  }
  try { fs.chmodSync(binPath, 0o755); } catch (_) { /* 已可执行则忽略 */ }
  const cwd = getResourcePath('tools');
  let child = null;
  let stopping = false;
  const launch = () => {
    if (stopping) return;
    try {
      child = spawn(binPath, [], { cwd, stdio: 'ignore', detached: false });
    } catch (err) {
      console.error(`[bridge] 启动 ${name} 失败:`, err);
      return;
    }
    child.on('exit', (code, signal) => {
      console.warn(`[bridge] ${name} 退出 (code=${code}, signal=${signal})，1s 后重启`);
      child = null;
      if (!stopping) setTimeout(launch, 1000);
    });
    child.on('error', (err) => {
      console.error(`[bridge] ${name} 错误:`, err);
      child = null;
      if (!stopping) setTimeout(launch, 1000);
    });
  };
  launch();
  // app 退出时一并结束桥进程
  app.on('before-quit', () => {
    stopping = true;
    if (child) { try { child.kill(); } catch (_) {} }
  });
}

function superviseBridges() {
  // Windows 品牌蓝牙走 noble。Rust 桥会另开 WinRT 扫描，面板就收不到 47L 等广播。
  if (process.platform === 'win32') return;
  superviseBridge('ycy_bridge', 'tools/ycy_bridge');
  superviseBridge('dglab_bridge', 'tools/dglab_bridge');
}

function getBackendModule(modulePath) {
  return require(path.join(getAppRoot(), 'backend', modulePath));
}

function getDeviceService() {
  return getBackendModule(path.join('services', 'deviceService.js'));
}

function normalizePreloadPath(value) {
  if (!value || typeof value !== 'string') return '';
  try {
    if (value.startsWith('file:')) return path.resolve(fileURLToPath(value));
  } catch {}
  return path.resolve(value);
}

function urlMatchesPattern(url, pattern) {
  if (!url || !pattern) return false;
  const escaped = String(pattern)
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(url);
}

function pluginMatchesUrl(plugin, url) {
  const patterns = Array.isArray(plugin?.matchUrls) ? plugin.matchUrls : [];
  if (patterns.some((pattern) => urlMatchesPattern(url, pattern))) return true;
  return !!plugin?.homeUrl && urlMatchesPattern(url, plugin.homeUrl);
}

function getPluginService() {
  return getBackendModule(path.join('services', 'pluginService.js'));
}

function getBridgeService() {
  return getBackendModule(path.join('services', 'bridgeService.js'));
}

function getBrowserDeviceGrantService() {
  return getBackendModule(path.join('services', 'browserDeviceGrantService.js'));
}

function stopActiveBridgeSession() {
  try {
    return getBridgeService().exitCurrent();
  } catch (error) {
    console.error('[electron] Failed to stop active bridge session:', error);
    return { ok: false, error: error?.message || String(error) };
  }
}

function getWebviewOrigin(webContents) {
  try {
    return getBrowserDeviceGrantService().normalizeOrigin(webContents.getURL());
  } catch (error) {
    error.code = error.code || 'INVALID_ORIGIN';
    throw error;
  }
}

function ensureBrowserDeviceGrant(webContents) {
  const origin = getWebviewOrigin(webContents);
  const grantService = getBrowserDeviceGrantService();
  if (!grantService.isGranted(origin)) {
    const error = new Error('当前网站未获得设备控制授权');
    error.code = 'BROWSER_DEVICE_NOT_GRANTED';
    error.origin = origin;
    throw error;
  }
  return origin;
}

function getTargetWebviewContents(webContentsId) {
  const id = Number(webContentsId);
  const target = Number.isFinite(id) ? webContents.fromId(id) : null;
  if (!target || (target.getType && target.getType() !== 'webview')) {
    const error = new Error('目标 webview 不存在');
    error.code = 'WEBVIEW_NOT_FOUND';
    throw error;
  }
  return target;
}

async function browserDeviceResult(handler) {
  try {
    return await handler();
  } catch (error) {
    return {
      ok: false,
      error: error?.message || String(error),
      code: error?.code || 'BROWSER_DEVICE_ERROR',
      origin: error?.origin,
    };
  }
}

function registerBrowserDeviceIpcHandlers() {
  ipcMain.handle('browser-device:get-grant-status', (event) => browserDeviceResult(() => {
    const origin = getWebviewOrigin(event.sender);
    return { ok: true, ...getBrowserDeviceGrantService().getStatus(origin) };
  }));

  ipcMain.handle('browser-device:get-grant-status-for-webview', (_event, webContentsId) => browserDeviceResult(() => {
    const target = getTargetWebviewContents(webContentsId);
    const origin = getWebviewOrigin(target);
    return { ok: true, ...getBrowserDeviceGrantService().getStatus(origin) };
  }));

  ipcMain.handle('browser-device:request-access', async (event) => browserDeviceResult(async () => {
    const origin = getWebviewOrigin(event.sender);
    const grantService = getBrowserDeviceGrantService();
    const existing = grantService.getGrant(origin);
    if (existing) return { ok: true, granted: true, origin, expiresAt: existing.expiresAt };

    const locale = currentAppLocale();
    const result = await dialog.showMessageBox(mainWindow || BrowserWindow.fromWebContents(event.sender) || undefined, {
      type: 'warning',
      title: formatElectronText(locale, 'grantTitle'),
      message: formatElectronText(locale, 'grantMessage', { origin }),
      detail: formatElectronText(locale, 'grantDetail'),
      buttons: [formatElectronText(locale, 'allowToday'), formatElectronText(locale, 'deny')],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });

    if (result.response !== 0) {
      const error = new Error('用户拒绝设备控制授权');
      error.code = 'BROWSER_DEVICE_DENIED';
      error.origin = origin;
      throw error;
    }

    const grant = grantService.grantToday(origin);
    return { ok: true, granted: true, origin, expiresAt: grant.expiresAt };
  }));

  ipcMain.handle('browser-device:revoke-access', (event) => browserDeviceResult(() => {
    const origin = getWebviewOrigin(event.sender);
    getBrowserDeviceGrantService().revoke(origin);
    getBridgeService().exitBrowserOrigin(origin);
    return { ok: true, origin, granted: false };
  }));

  ipcMain.handle('browser-device:revoke-access-for-webview', (_event, webContentsId) => browserDeviceResult(() => {
    const target = getTargetWebviewContents(webContentsId);
    const origin = getWebviewOrigin(target);
    getBrowserDeviceGrantService().revoke(origin);
    getBridgeService().exitBrowserOrigin(origin);
    return { ok: true, origin, granted: false };
  }));

  ipcMain.handle('browser-device:stop-origin', (event) => browserDeviceResult(() => {
    const origin = getWebviewOrigin(event.sender);
    getBridgeService().exitBrowserOrigin(origin);
    return { ok: true, origin };
  }));

  ipcMain.handle('browser-device:stop-origin-for-webview', (_event, webContentsId) => browserDeviceResult(() => {
    const target = getTargetWebviewContents(webContentsId);
    const origin = getWebviewOrigin(target);
    getBridgeService().exitBrowserOrigin(origin);
    return { ok: true, origin };
  }));

  ipcMain.handle('browser-device:command', (event, action, payload = {}) => browserDeviceResult(() => {
    const origin = ensureBrowserDeviceGrant(event.sender);
    const result = getBridgeService().runBrowserCommand(origin, action, payload || {});
    return { ok: true, result };
  }));
}

function getBackendBaseUrl() {
  return process.env.BACKEND_URL || 'http://127.0.0.1:5278';
}

// ---------- 客户端控制（/api/client/* → 主进程 → 渲染进程） ----------
let clientCurrentRoute = null;
let clientControlRegistered = false;

function getClientControlService() {
  try {
    return getBackendModule(path.join('services', 'clientControlService.js'));
  } catch (_) {
    return null;
  }
}

function currentClientWindowState() {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  return {
    visible: !!win?.isVisible(),
    focused: !!win?.isFocused(),
    minimized: !!win?.isMinimized(),
    maximized: !!win?.isMaximized(),
  };
}

function reportClientWindow() {
  const service = getClientControlService();
  if (service) service.reportWindow(currentClientWindowState());
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureClientScreenshot({ format = 'png', maxWidth = 1280 } = {}) {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!win) {
    const error = new Error('客户端窗口不可用');
    error.code = 'CLIENT_UNAVAILABLE';
    throw error;
  }
  let image = await win.webContents.capturePage();
  let size = image.getSize();
  // 隐藏窗口在部分平台会截到 0x0：临时显示后重试一次（不抢焦点）。
  if (!size.width || !size.height) {
    try { win.showInactive(); } catch (_) {}
    await delay(150);
    image = await win.webContents.capturePage();
    size = image.getSize();
  }
  if (!size.width || !size.height) {
    const error = new Error('截图失败：窗口没有可捕获的画面');
    error.code = 'SCREENSHOT_FAILED';
    throw error;
  }
  if (maxWidth > 0 && size.width > maxWidth) {
    image = image.resize({ width: maxWidth });
    size = image.getSize();
  }
  const buffer = format === 'jpeg' ? image.toJPEG(85) : image.toPNG();
  return {
    mime: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    data: buffer.toString('base64'),
    width: size.width,
    height: size.height,
  };
}

function applyClientWindowAction(action) {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!win) {
    const error = new Error('客户端窗口不可用');
    error.code = 'CLIENT_UNAVAILABLE';
    throw error;
  }
  switch (action) {
    case 'show':
      showMainWindow();
      break;
    case 'hide':
      hideMainWindow();
      break;
    case 'focus':
      showMainWindow();
      win.focus();
      break;
    case 'minimize':
      win.minimize();
      break;
    case 'maximize':
      win.maximize();
      break;
    case 'restore':
      if (win.isMinimized()) win.restore();
      if (win.isMaximized()) win.unmaximize();
      break;
    default: {
      const error = new Error(`不支持的窗口操作: ${action || '(空)'}`);
      error.code = 'INVALID_WINDOW_ACTION';
      throw error;
    }
  }
}

function clientAppVersion() {
  try {
    const pkg = require(path.join(getAppRoot(), 'package.json'));
    if (pkg && pkg.version) return String(pkg.version);
  } catch (_) {}
  return app.getVersion();
}

async function handleClientControlCommand(command = {}) {
  const base = { window: currentClientWindowState(), route: clientCurrentRoute, version: clientAppVersion(), locale: currentAppLocale() };
  switch (command.type) {
    case 'state':
      return base;
    case 'window':
      applyClientWindowAction(String(command.action || ''));
      return { ...base, window: currentClientWindowState() };
    case 'navigate': {
      const routePath = String(command.path || '');
      if (!routePath) {
        const error = new Error('缺少跳转路径');
        error.code = 'INVALID_REQUEST';
        throw error;
      }
      if (command.show !== false) showMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        // 复用 GameHost 既有通道：App.vue 收到后 router.push(path)
        mainWindow.webContents.send('game-host:navigate', { path: routePath });
      }
      return { ...base, window: currentClientWindowState() };
    }
    case 'screenshot':
      return captureClientScreenshot({ format: command.format, maxWidth: command.maxWidth });
    default: {
      const error = new Error(`未知的客户端控制命令: ${command.type || '(空)'}`);
      error.code = 'INVALID_REQUEST';
      throw error;
    }
  }
}

function registerClientControlHost() {
  if (clientControlRegistered) return;
  const service = getClientControlService();
  if (!service) {
    console.warn('[electron] clientControlService not found; /api/client/* will return 503');
    return;
  }
  service.registerHost(handleClientControlCommand);
  ipcMain.on('client:route-changed', (_event, routePath) => {
    if (typeof routePath !== 'string' || !routePath) return;
    clientCurrentRoute = routePath;
    service.reportRoute(routePath);
  });
  clientControlRegistered = true;
}

function parseAuthorizedGameHostRequest(event, req) {
  const origin = getWebviewOrigin(event.sender);
  const { enabled: developerModeEnabled } = externalGameAccessService.getStatus();
  const locale = currentAppLocale();
  gameHost.assertAllowedOrigin(origin, { developerModeEnabled, locale });
  const { gameId } = gameHost.parseGameHostRequest(req, locale);
  return { origin, gameId };
}

// GameHost 契约：官方网站在内置浏览器 <webview> 里通过 window.GameHost
// 调 cache/launch。origin 用宿主侧记录的 event.sender URL 校验，不信任消息内容。
function registerGameHostIpcHandlers() {
  ipcMain.handle('game-host:cache', (event, req) => browserDeviceResult(async () => {
    const { origin, gameId } = parseAuthorizedGameHostRequest(event, req);

    const url = gameHost.buildInstallUrl(getBackendBaseUrl(), gameId);
    const response = await fetch(url, { method: 'POST' });
    let body = null;
    try { body = await response.json(); } catch (_) {}
    if (!response.ok) {
      const error = new Error(body?.error?.message || body?.message || formatElectronText(currentAppLocale(), 'gameHostCacheFailed', { status: response.status }));
      error.code = body?.error?.code || body?.code || 'GAME_HOST_CACHE_FAILED';
      error.origin = origin;
      throw error;
    }
    return { ok: true, gameId, origin, status: body };
  }));

  ipcMain.handle('game-host:launch', (event, req) => browserDeviceResult(async () => {
    const { origin, gameId } = parseAuthorizedGameHostRequest(event, req);

    // 启动前停掉当前浏览器 origin 的设备会话，避免与原生配置页/运行态串扰。
    try { getBridgeService().exitBrowserOrigin(origin); } catch (_) {}

    const path = gameHost.buildLaunchPath(gameId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('game-host:navigate', { path });
      try { mainWindow.show(); mainWindow.focus(); } catch (_) {}
    }
    return { ok: true, gameId, origin, path };
  }));
}

function stopLocalAppProcess(id) {
  const base = process.env.BACKEND_URL || 'http://127.0.0.1:5278';
  if (!id) return;
  fetch(`${base}/api/local-apps/${encodeURIComponent(id)}/stop`, { method: 'POST' }).catch(() => {});
}

function registerLocalAppWindowHandlers() {
  localAppWindow = createLocalAppWindowController({
    BrowserWindow,
    ipcMain,
    getMainWindow: () => mainWindow,
    onClosed: (payload) => stopLocalAppProcess(payload && payload.id),
  });
  localAppWindow.registerHandlers();
}

function stopBrowserDeviceSessionForContents(webviewContents) {
  try {
    const origin = browserWebviewOrigins.get(webviewContents.id)
      || getBrowserDeviceGrantService().normalizeOrigin(webviewContents.getURL());
    getBridgeService().exitBrowserOrigin(origin);
    browserWebviewOrigins.delete(webviewContents.id);
  } catch (_) {}
}

function updateBrowserWebviewOrigin(webviewContents) {
  try {
    const origin = getBrowserDeviceGrantService().normalizeOrigin(webviewContents.getURL());
    browserWebviewOrigins.set(webviewContents.id, origin);
    return origin;
  } catch (_) {
    browserWebviewOrigins.delete(webviewContents.id);
    return '';
  }
}

function stopIfWebviewLeavesOrigin(webviewContents, nextUrl) {
  try {
    const currentOrigin = browserWebviewOrigins.get(webviewContents.id)
      || getBrowserDeviceGrantService().normalizeOrigin(webviewContents.getURL());
    const nextOrigin = getBrowserDeviceGrantService().normalizeOrigin(nextUrl);
    if (currentOrigin && nextOrigin && currentOrigin !== nextOrigin) {
      getBridgeService().exitBrowserOrigin(currentOrigin);
    }
  } catch (_) {
    stopBrowserDeviceSessionForContents(webviewContents);
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function hideMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
}

function destroyAppTray() {
  if (!appTray) return;
  appTray.destroy();
  appTray = null;
}

function rebuildAppTray() {
  if (!appTray) return;
  appTray.setLabels({
    showWindow: formatElectronText(currentAppLocale(), 'showWindow'),
    quit: formatElectronText(currentAppLocale(), 'quit'),
  });
}

function ensureAppTray() {
  if (appTray) {
    rebuildAppTray();
    return;
  }
  appTray = createAppTray({
    onShow: showMainWindow,
    onQuit: () => app.quit(),
    labels: {
      showWindow: formatElectronText(currentAppLocale(), 'showWindow'),
      quit: formatElectronText(currentAppLocale(), 'quit'),
    },
  });
}

function applyWindowSettings(settings = readWindowSettings()) {
  if (settings.closeToTray === true) ensureAppTray();
  else destroyAppTray();
  rebuildAppTray();
  return settings;
}

function registerWindowIpcHandlers() {
  ipcMain.handle('window:get-settings', () => readWindowSettings());
  ipcMain.handle('window:set-settings', (_event, settings = {}) => {
    return applyWindowSettings(writeWindowSettings(settings));
  });
  // Windows 自绘标题栏：前端主题切换时同步原生按钮区的背景/符号颜色。
  ipcMain.handle('window:set-titlebar-theme', (_event, payload = {}) => {
    if (process.platform !== 'win32') return false;
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const color = typeof payload.color === 'string' && payload.color ? payload.color : '#141417';
    const symbolColor =
      typeof payload.symbolColor === 'string' && payload.symbolColor ? payload.symbolColor : '#a1a1aa';
    try {
      mainWindow.setTitleBarOverlay({ color, symbolColor, height: 39 });
      writeTitleBarTheme({ color, symbolColor });
      return true;
    } catch {
      return false;
    }
  });
}

async function askCloseBehavior() {
  if (closeAskInFlight) return;
  closeAskInFlight = true;
  try {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const locale = currentAppLocale();
    const { response } = await dialog.showMessageBox(parent, {
      type: 'question',
      title: formatElectronText(locale, 'closeTitle'),
      message: formatElectronText(locale, 'closeMessage'),
      detail: formatElectronText(locale, 'closeDetail'),
      buttons: [
        formatElectronText(locale, 'minimizeTray'),
        formatElectronText(locale, 'quitNow'),
        formatElectronText(locale, 'cancel'),
      ],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response === 0) {
      applyWindowSettings(writeWindowSettings({ closeToTray: true }));
      hideMainWindow();
    } else if (response === 1) {
      applyWindowSettings(writeWindowSettings({ closeToTray: false }));
      app.quit();
    }
  } finally {
    closeAskInFlight = false;
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    // 默认收起原生菜单栏（File/Edit/View/...），按 Alt 可临时唤出；
    // 菜单本身保留，故 Ctrl+Shift+I 等默认快捷键仍可用
    autoHideMenuBar: true,
    // 窗口/任务栏图标：开发态默认是 Electron 图标，显式指定为应用图标
    icon: getTrayIconPath(),
    // Windows 使用自绘标题栏：隐藏原生标题栏，保留右上角系统按钮（WCO）。
    // 高度 39 = 标题栏 40px 减底部 1px 分隔线，避免按钮区盖住分隔线。
    // 其余平台保持系统默认外观。
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: { ...readTitleBarTheme(), height: 39 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      sandbox: false,
      webviewTag: true,
    },
  });
  mainWindow = win;
  require('./game-studio/register').guardNavigation(win.webContents);
  // 窗口状态变化上报给 /api/client/state 与事件流（client.window）
  for (const eventName of ['show', 'hide', 'focus', 'blur', 'minimize', 'maximize', 'restore', 'enter-full-screen', 'leave-full-screen']) {
    win.on(eventName, reportClientWindow);
  }
  win.webContents.on('did-finish-load', reportClientWindow);
  // 游戏页 iframe 与面板的麦克风：只放行本机来源，其余权限保持默认。
  attachGameMediaPermissions(win.webContents.session);
  bleMainIntegration.attachWindow(win);
  brandBleMainIntegration?.attachWindow(win, { hasDeviceScan: bleMainIntegration.hasActiveScan });
  win.on('close', (event) => quitCoordinator.handleWindowClose(event));

  // 外部链接（target="_blank" 或 window.open）使用系统默认浏览器打开，而非 Electron 新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  // 拦截当前页面内导航到外部地址的情况，改用系统浏览器
  win.webContents.on('will-navigate', (event, url) => {
    const currentUrl = win.webContents.getURL();
    if (/^https?:\/\//i.test(url) && !isSameOrigin(url, currentUrl)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const frontendUrl = process.env.FRONTEND_URL;
  
  if (devUrl) {
    win.loadURL(devUrl);
  } else if (frontendUrl) {
    win.loadURL(frontendUrl);
  } else {
    const appPath = app.isPackaged ? app.getAppPath() : path.join(__dirname, '..');
    const indexPath = path.join(appPath, 'frontend', 'dist', 'index.html');
    
    console.log(`[electron] Loading index.html from: ${indexPath}`);
    if (fs.existsSync(indexPath)) {
      win.loadFile(indexPath);
    } else {
      console.error(`[electron] Index file not found: ${indexPath}`);
      win.loadURL('data:text/html,<h1>Frontend files not found</h1>');
    }
  }

  applyWindowSettings();
}

// 内置浏览器 <webview> 的导航与安全处理。
// - webview 内部浏览全部放行（不像顶层窗口那样把外链踢到系统浏览器）。
// - 收紧 webview 安全：去掉 preload、关 nodeIntegration、开 contextIsolation，
//   避免被浏览的任意外站获得壳的能力。
function setupWebviewHandling() {
  browserDevicePreloadPath = path.resolve(path.join(__dirname, 'browser-device-preload.js'));
  app.on('web-contents-created', (_e, contents) => {
    const pendingPluginWebviews = new Map();

    if (contents.getType && contents.getType() === 'webview') {
      contents.on('will-navigate', (_event, url) => {
        stopIfWebviewLeavesOrigin(contents, url);
      });
      contents.on('did-navigate', () => {
        updateBrowserWebviewOrigin(contents);
      });
      contents.on('did-navigate-in-page', () => {
        updateBrowserWebviewOrigin(contents);
      });
      contents.on('destroyed', () => {
        stopBrowserDeviceSessionForContents(contents);
      });
      // webview 内的弹窗/新窗口：留在 webview 内导航，不踢系统浏览器。
      contents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) {
          try { contents.loadURL(url); } catch {}
        }
        return { action: 'deny' };
      });
      // webview 内浏览全部放行（这才是"内置浏览器"该有的行为）。
    }

    // 附加 webview 前收紧其 webPreferences。
    contents.on('will-attach-webview', (_evt, webPreferences, params) => {
      const requestedPreload = normalizePreloadPath(webPreferences.preload || webPreferences.preloadURL || params?.preload || '');
      const src = String(params?.src || '');
      let pluginForWebview = null;
      const isBrowserDevicePreload = requestedPreload && requestedPreload === browserDevicePreloadPath;

      if (requestedPreload) {
        try {
          pluginForWebview = getPluginService()
            .listPlugins()
            .find((plugin) => path.resolve(plugin.detectorPath) === requestedPreload && pluginMatchesUrl(plugin, src));
        } catch (error) {
          console.error('[electron] Plugin preload validation failed:', error);
        }
      }

      delete webPreferences.preload;
      delete webPreferences.preloadURL;
      webPreferences.nodeIntegration = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;

      if (pluginForWebview) {
        webPreferences.preload = pluginForWebview.detectorPath;
        webPreferences.sandbox = false;
        pendingPluginWebviews.set(contents.id, pluginForWebview.id);
      } else if (isBrowserDevicePreload || !requestedPreload) {
        webPreferences.preload = browserDevicePreloadPath;
      }
    });

    contents.on('did-attach-webview', (_evt, webviewContents) => {
      const pluginId = pendingPluginWebviews.get(contents.id);
      pendingPluginWebviews.delete(contents.id);
      if (!pluginId || !webviewContents) return;
      webviewContents.once('destroyed', () => {
        stopActiveBridgeSession();
      });
    });
  });
}

async function initAutoUpdate() {
  if (!app.isPackaged) return;

  if (updateInitialized) {
    await configureAutoUpdate();
    return;
  }
  updateInitialized = true;

  await configureAutoUpdate();

  autoUpdater.on('update-available', () => {});

  autoUpdater.on('update-downloaded', () => {
    // 下载完成，询问是否重启安装
    try {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        showMainWindow();
      }
      const locale = currentAppLocale();
      dialog
        .showMessageBox(mainWindow || undefined, {
          type: 'question',
          title: formatElectronText(locale, 'updateReadyTitle'),
          message: formatElectronText(locale, 'updateReadyMessage'),
          buttons: [formatElectronText(locale, 'installNow'), formatElectronText(locale, 'later')],
          defaultId: 0,
        })
        .then(({ response }) => {
          if (response === 0) quitAndInstallUpdate();
        });
    } catch {
      quitAndInstallUpdate();
    }
  });

  try { autoUpdater.checkForUpdates(); } catch {}
}

function startFrontendServer(callback) {
  const frontendApp = express();
  const appPath = app.isPackaged ? app.getAppPath() : path.join(__dirname, '..');
  const distPath = path.join(appPath, 'frontend', 'dist');
  
  console.log(`[electron] Frontend dist path: ${distPath}`);
  
  if (!fs.existsSync(distPath)) {
    console.error(`[electron] Frontend dist directory not found: ${distPath}`);
    callback();
    return;
  }
  
  // API转发中间件：将/api/*请求转发到后端
  frontendApp.use('/api', createProxyMiddleware({
    target: process.env.BACKEND_URL || 'http://127.0.0.1:5278',
    changeOrigin: true,
    logLevel: 'debug',
    pathRewrite: {
      '^/': '/api/'  // 将剩余路径重新添加/api前缀
    }
  }));

  // 游戏静态/第三方代理/Bridge 脚本 转发到后端（保持原路径），使游戏 iframe 与控制台同源。
  // 注意：http-proxy-middleware v3 在 app.use('/前缀', ...) 时会被 Express 剥掉挂载前缀，
  // 转发到后端的 req.url 不含该前缀，因此必须用 pathRewrite 把前缀补回，否则后端 404。
  const backendTarget = process.env.BACKEND_URL || 'http://127.0.0.1:5278';
  frontendApp.use('/games', createProxyMiddleware({
    target: backendTarget,
    changeOrigin: true,
    pathRewrite: { '^/': '/games/' },
  }));
  frontendApp.use('/bridge-api', createProxyMiddleware({
    target: backendTarget,
    changeOrigin: true,
    pathRewrite: { '^/': '/bridge-api/' },
    on: {
      proxyReq(proxyReq) {
        proxyReq.setHeader(BRIDGE_INTERNAL_HEADER, '1');
      },
    },
  }));
  // Bridge WebSocket 转发。
  // WS 升级请求走下方 frontendServer.on('upgrade') 直接调用 .upgrade()，
  // 此时 req.url 是未被 Express 剥离的完整 /bridge/... 路径，故不能加 pathRewrite，
  // 否则会变成 /bridge/bridge/...。
  const bridgeWsProxy = createProxyMiddleware({
    target: backendTarget,
    changeOrigin: true,
    ws: true,
    on: {
      proxyReqWs(proxyReq) {
        proxyReq.setHeader(BRIDGE_INTERNAL_HEADER, '1');
      },
    },
  });
  frontendApp.use('/bridge', bridgeWsProxy);

  // 语音开始 WS 转发：与 /bridge 同规则（upgrade 里直接 .upgrade()，不加 pathRewrite）。
  const voiceTriggerWsProxy = createProxyMiddleware({
    target: backendTarget,
    changeOrigin: true,
    ws: true,
    on: {
      proxyReqWs(proxyReq) {
        proxyReq.setHeader(BRIDGE_INTERNAL_HEADER, '1');
      },
    },
  });
  frontendApp.use('/voice-trigger', voiceTriggerWsProxy);
  
  frontendApp.use(express.static(distPath));
  frontendApp.get('/*path', (req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
  
  // 端口可用环境变量覆盖：便于在用户已运行安装版时启动一套完全隔离的实例。
  const FRONTEND_PORT = Number(process.env.CONTROL_PANEL_FRONTEND_PORT) || 5277;
  // 只绑回环：本机面板/后端不对外提供任何服务（审查报告 §2.4）。
  frontendServer = frontendApp.listen(FRONTEND_PORT, '127.0.0.1', () => {
    process.env.FRONTEND_URL = `http://127.0.0.1:${FRONTEND_PORT}`;
    console.log(`[electron] frontend server started: ${process.env.FRONTEND_URL}`);
    callback();
  });
  // 将 /bridge 与 /voice-trigger 的 WebSocket 升级请求转发到后端
  frontendServer.on('upgrade', (req, socket, head) => {
    if (req.url && req.url.startsWith('/bridge')) {
      bridgeWsProxy.upgrade(req, socket, head);
      return;
    }
    if (req.url && req.url.startsWith('/voice-trigger')) {
      voiceTriggerWsProxy.upgrade(req, socket, head);
    }
  });
}

function startBackendThenWindow() {
  try {
    const appPath = app.isPackaged ? app.getAppPath() : path.join(__dirname, '..');
    const backendPath = path.join(appPath, 'backend', 'index.js');
    const userDataDir = app.getPath('userData');
    process.env.BACKEND_DATA_DIR = path.join(userDataDir, 'data');
    process.env.ACTIVE_PLUGIN_PATH = path.join(process.env.BACKEND_DATA_DIR, 'active-plugin.json');
    
    console.log(`[electron] Backend path: ${backendPath}`);
    
    if (!fs.existsSync(backendPath)) {
      console.error(`[electron] Backend file not found: ${backendPath}`);
      createWindow(); // 即使后端启动失败也创建窗口
      return;
    }
    
    const logService = require(path.join(appPath, 'backend', 'services', 'logService.js'));
    logService.cleanOldLogs();
    backendApp = require(backendPath);
    require('./game-studio/register')({
      electron: require('electron'), getWindow: () => mainWindow,
      hardware: backendApp.freeConsole, directory: path.join(userDataDir, 'game-studio'),
      subscribe: getDeviceService().onDeviceRawMessage,
    });
    // 后端与主进程同进程：注册 /api/client/* 的宿主（窗口/路由/截图/navigate）。
    registerClientControlHost();
    const BACKEND_PORT = Number(process.env.CONTROL_PANEL_BACKEND_PORT) || 5278;
    // 必须 listen 后端导出的 server（已挂 /bridge WS），不能对 app 重新 listen——
    // 否则会新建一个不带 WS 的 server，插件 bridge 握手 404。回退到 app 仅为兼容旧导出。
    const backendServer = backendApp.server || backendApp;
    // 只绑回环：局域网不能直达未鉴权的 /api（审查报告 §2.4）。
    server = backendServer.listen(BACKEND_PORT, '127.0.0.1', () => {
      process.env.BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;
      console.log(`[electron] backend started: ${process.env.BACKEND_URL}`);
      
      // 如果不是开发模式，启动前端服务器
      console.log(`[electron] VITE_DEV_SERVER_URL: ${process.env.VITE_DEV_SERVER_URL}`);
      if (!process.env.VITE_DEV_SERVER_URL) {
        console.log('[electron] starting frontend server...');
        startFrontendServer(createWindow);
      } else {
        console.log('[electron] using dev server, skipping frontend server');
        createWindow();
      }
    });
    
    server.on('error', (err) => {
      console.error('[electron] Backend server error:', err);
      createWindow(); // 后端启动失败时仍然创建窗口
    });
  } catch (error) {
    console.error('[electron] Error starting backend:', error);
    createWindow(); // 出现异常时仍然创建窗口
  }
}

// 允许完全隔离的测试实例：用户数据（单实例锁、后端数据、日志）也一起隔离。
if (process.env.CONTROL_PANEL_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.CONTROL_PANEL_USER_DATA_DIR));
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

// 启用 Web Bluetooth：使打包后的 Electron 内 navigator.bluetooth 可用。
// 非 Mac 品牌设备（役次元/郊狼）的"网页蓝牙直连"依赖此开关；
// macOS 仍走原生桥(ycy_bridge/dglab_bridge)，不触发 Web BLE，故不受影响。
// 必须在 app ready 之前设置。
app.commandLine.appendSwitch('enable-features', 'WebBluetooth');
// 允许页面在无用户点击手势时自动播放音频（被控端自动打开远程游戏画面播报语音）。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  superviseBridges();
  bleMainIntegration = createBleMainIntegration({
    ipcMain,
    getDeviceService,
    logger: console,
  });
  bleMainIntegration.registerHandlers();
  brandBleMainIntegration = createBrandBleMainIntegration({
    ipcMain,
    getDeviceService,
    getBrandService: () => getBackendModule(path.join('brands', 'brandService.js')),
    logger: console,
  });
  brandBleMainIntegration.registerHandlers();
  registerUpdateIpcHandlers();
  registerWindowIpcHandlers();
  registerPluginIpcHandlers();
  registerBrowserDeviceIpcHandlers();
  registerGameHostIpcHandlers();
  require('./game-lab').register(() => mainWindow);
  registerLocalAppWindowHandlers();
  setupWebviewHandling();
  startBackendThenWindow();
  initAutoUpdate().catch((error) => {
    console.error('[electron] Auto update init failed:', error);
  });
});

function closeServer(target) {
  if (!target || !target.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    target.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

const quitCoordinator = createQuitCoordinator({
  app,
  timeoutMs: 5000,
  shouldHideToTray: () => {
    if (closeAskInFlight) return true;
    const closeToTray = readWindowSettings().closeToTray;
    return closeToTray === true || closeToTray == null;
  },
  onHideToTray: () => {
    if (closeAskInFlight) return;
    if (readWindowSettings().closeToTray === true) {
      hideMainWindow();
      return;
    }
    askCloseBehavior();
  },
  shutdown: async () => {
    const warnIfUnconfirmed = (result) => {
      if (result && (
        result.safeStopConfirmed === false
        || result.linkClosed === false
        || result.timedOut
        || result.ok === false
      )) {
        console.warn('[electron] BLE disconnect before quit did not confirm safe stop or link close:', result);
      }
    };
    if (typeof backendApp?.shutdownBackend === 'function') {
      await backendApp.shutdownBackend('electron-before-quit', {
        beforeTransportShutdown: async () => {
          const [bleResult] = await Promise.all([
            bleMainIntegration?.requestDisconnectAll(mainWindow, { timeoutMs: 3000 }),
            brandBleMainIntegration?.requestDisconnectAll(mainWindow, { timeoutMs: 3000 }),
          ]);
          warnIfUnconfirmed(bleResult);
        },
      });
    } else {
      warnIfUnconfirmed(await bleMainIntegration?.requestDisconnectAll(mainWindow, { timeoutMs: 3000 }));
      await brandBleMainIntegration?.requestDisconnectAll(mainWindow, { timeoutMs: 3000 });
      await closeServer(server);
    }
    localAppWindow?.destroyForQuit();
    await closeServer(frontendServer);
    destroyAppTray();
  },
  onError: (error) => {
    console.error('[electron] shutdown failed:', error?.message || error);
  },
});

app.on('before-quit', quitCoordinator.handleBeforeQuit);
app.on('window-all-closed', () => {
  if (appTray) return;
  app.quit();
});
