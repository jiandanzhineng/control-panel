const { ipcRenderer } = require('electron');
const { BleDeviceClient } = require('./ble/deviceClient');
const { BLE_UUIDS, UNDERSILICON_BLE_NAME_PREFIXES } = require('./ble/protocol');
const { BlufiProvisionClient } = require('./blufi/provisionClient');
const { BrandBleClient, V2_UUIDS, DGLAB_V2_NAMES } = require('./ble/brandDeviceClient');
const { YcyBleClient } = require('./ble/ycyDeviceClient');
const { SosexyBleClient } = require('./ble/sosexyDeviceClient');
const { GxpBleClient } = require('./ble/gxpDeviceClient');
const { resolveAppLocale } = require('./locale');

const BACKEND_URL = process.env.BACKEND_URL || 'http://127.0.0.1:3000';
const bleClients = new Map();

function emitBleClientEvent(event, payload) {
  if (event === 'property') {
    ipcRenderer.send('ble:property', payload);
  } else if (event === 'message') {
    ipcRenderer.send('ble:message', payload);
  } else if (event === 'disconnected') {
    bleClients.delete(payload.id);
    ipcRenderer.send('ble:disconnected', payload);
  } else if (event === 'error') {
    ipcRenderer.send('ble:command-error', payload);
  }
}

async function disconnectAllBleClients() {
  await Promise.allSettled([...bleClients.values()].map((client) => client.disconnect()));
  bleClients.clear();
  return { ok: true };
}

ipcRenderer.on('ble:command', async (_event, request) => {
  const client = bleClients.get(request?.id);
  if (!client) {
    ipcRenderer.send('ble:command-result', {
      id: request?.id,
      requestId: request?.requestId,
      ok: false,
      code: 'BLE_DEVICE_NOT_CONNECTED',
      error: 'BLE device is not connected',
    });
    return;
  }
  try {
    await client.send(request.message);
    ipcRenderer.send('ble:command-result', {
      id: request.id,
      requestId: request.requestId,
      ok: true,
    });
  } catch (error) {
    ipcRenderer.send('ble:command-result', {
      id: request.id,
      requestId: request.requestId,
      ok: false,
      code: error?.code || 'BLE_COMMAND_FAILED',
      error: error?.message || String(error),
      message: request.message,
    });
  }
});

ipcRenderer.on('ble:ota-start', async (_event, request) => {
  const { id, requestId, payload } = request || {};
  const client = bleClients.get(id);
  if (!client) {
    ipcRenderer.send('ble:ota-result', {
      id, requestId, ok: false, code: 'BLE_DEVICE_NOT_CONNECTED', error: 'BLE device is not connected',
    });
    return;
  }
  try {
    ipcRenderer.send('ble:ota-progress', {
      id, requestId, progress: { stage: 'starting', progress: 0, msg: '正在准备设备蓝牙升级...' },
    });
    const result = await client.runBleOta(payload, {
      requestId,
      onProgress: (progress) => ipcRenderer.send('ble:ota-progress', { id, requestId, progress }),
    });
    ipcRenderer.send('ble:ota-result', { id, requestId, ok: true, result });
  } catch (error) {
    ipcRenderer.send('ble:ota-result', {
      id, requestId, ok: false, code: error?.code || 'BLE_OTA_FAILED', error: error?.message || String(error),
    });
  }
});

ipcRenderer.on('ble:ota-abort', async (_event, request) => {
  const { id, requestId, abortRequestId } = request || {};
  const client = bleClients.get(id);
  let result;
  try {
    result = await client?.abortBleOta(requestId) ?? { ok: true, aborted: false };
  } catch (error) {
    result = { ok: false, aborted: false, code: error.code, message: error.message };
  }
  if (abortRequestId) ipcRenderer.send('ble:ota-abort-result', { id, requestId, abortRequestId, ...result });
});

ipcRenderer.on('ble:disconnect-all', async (_event, request) => {
  let ok = false;
  try {
    const result = await disconnectAllBleClients();
    ok = result.ok;
  } finally {
    ipcRenderer.send('ble:disconnect-all-complete', {
      requestId: request?.requestId,
      ok,
    });
  }
});

async function requestBleDevice(purpose, options) {
  const scan = await ipcRenderer.invoke('ble:begin-scan', purpose);
  try {
    return { device: await navigator.bluetooth.requestDevice(options), generation: scan?.generation };
  } finally {
    await Promise.resolve(ipcRenderer.invoke('ble:end-scan', scan?.scanId)).catch(() => {});
  }
}

window.bleApi = {
  isSupported: () => !!navigator.bluetooth?.requestDevice,
  connect: async () => {
    if (!navigator.bluetooth?.requestDevice) {
      const error = new Error('This PC does not support Web Bluetooth');
      error.code = 'BLE_NOT_SUPPORTED';
      throw error;
    }
    const { device, generation } = await requestBleDevice('device', {
      filters: [
        { namePrefix: 'BLUFI' },
        { services: [BLE_UUIDS.service] },
        ...UNDERSILICON_BLE_NAME_PREFIXES.map((namePrefix) => ({ namePrefix })),
      ],
      optionalServices: [BLE_UUIDS.service],
    });
    const client = new BleDeviceClient(device, {
      onEvent: (event, payload) => emitBleClientEvent(event, { ...payload, generation }),
    });
    try {
      const metadata = await client.connect();
      bleClients.set(metadata.id, client);
      await ipcRenderer.invoke('ble:connected', metadata, generation);
      return metadata;
    } catch (error) {
      bleClients.delete(client.id);
      try { await client.disconnect(); } catch (_) {}
      throw error;
    }
  },
  disconnect: async (id) => {
    const client = bleClients.get(id);
    if (!client) return { ok: true, alreadyDisconnected: true };
    await client.disconnect();
    bleClients.delete(id);
    return { ok: true };
  },
  disconnectAll: disconnectAllBleClients,
  connectedDeviceIds: () => [...bleClients.keys()],
  selectDevice: (deviceId) => ipcRenderer.invoke('ble:select-device', deviceId),
  cancelSelection: () => ipcRenderer.invoke('ble:cancel-selection'),
  onScanResults: (callback) => {
    const listener = (_event, devices) => {
      try { callback(devices); } catch (_) {}
    };
    ipcRenderer.on('ble:scan-results', listener);
    return () => ipcRenderer.removeListener('ble:scan-results', listener);
  },
};

// ============ DG-LAB 原版 V2（Web Bluetooth 直连）============
const brandClients = new Map();

function emitBrandBleClientEvent(event, payload) {
  if (event === 'property') {
    ipcRenderer.send('brandBle:property', payload);
  } else if (event === 'message') {
    ipcRenderer.send('brandBle:message', payload);
  } else if (event === 'disconnected') {
    brandClients.delete(payload.id);
    ipcRenderer.send('brandBle:disconnected', payload);
  } else if (event === 'error') {
    ipcRenderer.send('brandBle:command-error', payload);
  }
}

async function disconnectAllBrandClients() {
  await Promise.allSettled([...brandClients.values()].map((client) => client.disconnect()));
  brandClients.clear();
  return { ok: true };
}

ipcRenderer.on('brandBle:command', async (_event, request) => {
  const client = brandClients.get(request?.id);
  if (!client) {
    ipcRenderer.send('brandBle:command-result', {
      id: request?.id,
      requestId: request?.requestId,
      ok: false,
      code: 'BRAND_BLE_DEVICE_NOT_CONNECTED',
      error: 'Brand BLE device is not connected',
    });
    return;
  }
  try {
    const result = await client.send(request.message);
    ipcRenderer.send('brandBle:command-result', {
      id: request.id,
      requestId: request.requestId,
      ok: true,
      result,
    });
  } catch (error) {
    ipcRenderer.send('brandBle:command-result', {
      id: request.id,
      requestId: request.requestId,
      ok: false,
      code: error?.code || 'BRAND_BLE_COMMAND_FAILED',
      error: error?.message || String(error),
      message: request.message,
    });
  }
});

ipcRenderer.on('brandBle:disconnect-all', async (_event, request) => {
  let ok = false;
  try {
    const result = await disconnectAllBrandClients();
    ok = result.ok;
  } finally {
    ipcRenderer.send('brandBle:disconnect-all-complete', {
      requestId: request?.requestId,
      ok,
    });
  }
});

const BRAND_OPTIONAL_SERVICES = [
  V2_UUIDS.service,
  '0000ff30-0000-1000-8000-00805f9b34fb',
  '0000ff40-0000-1000-8000-00805f9b34fb',
  '0000ff70-0000-1000-8000-00805f9b34fb',
  '0000ae00-0000-1000-8000-00805f9b34fb',
  '98a9cd00-ca0a-4cf8-9f85-e93949467558',
  '0000180f-0000-1000-8000-00805f9b34fb',
  '0000ee01-0000-1000-8000-00805f9b34fb',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000fff0-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
];

// 郊狼判据复用后端权威名单（含 YSKJ 固件前缀），另加 preload 侧实测的 47L。
// 缺 YSKJ 会让 YSKJ* 广播的郊狼设备落到 YcyBleClient，用役次元 0x35 帧写郊狼 GATT：
// 设备连上却不响应或行为异常。
const DGLAB_NAME_KEYS = [...DGLAB_V2_NAMES, '47L'];

async function attachBrandBluetoothDevice(device) {
  const n = String(device.name || '').toUpperCase();
  const dglab = DGLAB_NAME_KEYS.some((k) => n.includes(String(k).toUpperCase()));
  const client = n.includes('SOSEXY')
    ? new SosexyBleClient(device, { onEvent: emitBrandBleClientEvent })
    : (n.includes('XA9935') || n.includes('GXP'))
    ? new GxpBleClient(device, { onEvent: emitBrandBleClientEvent })
    : dglab
    ? new BrandBleClient(device, { onEvent: emitBrandBleClientEvent })
    : new YcyBleClient(device, { onEvent: emitBrandBleClientEvent });
  try {
    const metadata = await client.connect();
    const attached = await ipcRenderer.invoke('brandBle:connected', metadata);
    const id = attached?.device?.id || metadata.id;
    client.id = id;
    brandClients.set(id, client);
    return { ...metadata, id };
  } catch (error) {
    brandClients.delete(client.id);
    try { await client.disconnect(); } catch (_) {}
    throw error;
  }
}

window.brandBleApi = {
  isSupported: () => !!navigator.bluetooth?.requestDevice,
  connect: async () => {
    if (!navigator.bluetooth?.requestDevice) {
      const error = new Error('This PC does not support Web Bluetooth');
      error.code = 'BLE_NOT_SUPPORTED';
      throw error;
    }
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: BRAND_OPTIONAL_SERVICES,
    });
    return attachBrandBluetoothDevice(device);
  },
  disconnect: async (id) => {
    const client = brandClients.get(id);
    if (!client) return { ok: true, alreadyDisconnected: true };
    await client.disconnect();
    brandClients.delete(id);
    return { ok: true };
  },
  disconnectAll: disconnectAllBrandClients,
  connectedDeviceIds: () => [...brandClients.keys()],
  selectDevice: (deviceId) => ipcRenderer.invoke('brandBle:select-device', deviceId),
  cancelSelection: () => ipcRenderer.invoke('brandBle:cancel-selection'),
  getKnownDevices: async () => {
    if (!navigator.bluetooth?.getDevices) return [];
    const devices = await navigator.bluetooth.getDevices();
    return devices.map((d) => ({ id: d.id, name: d.name || '' }));
  },
  connectKnown: async (browserDeviceId, name) => {
    if (!navigator.bluetooth?.getDevices) throw new Error('当前环境不支持已授权设备列表');
    const existing = [...brandClients.values()].find((c) => (
      c.browserDeviceId === browserDeviceId
      || (name && String(c.device?.name || '').toUpperCase() === String(name).toUpperCase())
    ));
    if (existing) return { id: existing.id, alreadyConnected: true };
    const devices = await navigator.bluetooth.getDevices();
    const want = String(name || '').trim().toUpperCase();
    const device = devices.find((d) => d.id === browserDeviceId)
      || (want ? devices.find((d) => String(d.name || '').trim().toUpperCase() === want) : null);
    if (!device) {
      const error = new Error('已保存设备当前不可见');
      error.code = 'BRAND_BLE_DEVICE_NOT_AVAILABLE';
      throw error;
    }
    return attachBrandBluetoothDevice(device);
  },
  autoConnectScan: async () => {
    await ipcRenderer.invoke('brandBle:begin-auto-select');
    const timer = setTimeout(() => { ipcRenderer.invoke('brandBle:cancel-selection'); }, 8000);
    try {
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: BRAND_OPTIONAL_SERVICES,
      });
      return attachBrandBluetoothDevice(device);
    } finally {
      clearTimeout(timer);
    }
  },
  onScanResults: (callback) => {
    const listener = (_event, devices) => {
      try { callback(devices); } catch (_) {}
    };
    ipcRenderer.on('brandBle:scan-results', listener);
    return () => ipcRenderer.removeListener('brandBle:scan-results', listener);
  },
};

window.ycyBleApi = {
  isSupported: () => !!navigator.bluetooth?.requestDevice,
  connect: async () => {
    if (!navigator.bluetooth?.requestDevice) {
      const error = new Error('This PC does not support Web Bluetooth');
      error.code = 'BLE_NOT_SUPPORTED';
      throw error;
    }
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        '0000ff30-0000-1000-8000-00805f9b34fb',
        '0000ff40-0000-1000-8000-00805f9b34fb',
        '0000ff70-0000-1000-8000-00805f9b34fb',
        '0000ae00-0000-1000-8000-00805f9b34fb',
        '98a9cd00-ca0a-4cf8-9f85-e93949467558',
        '0000180f-0000-1000-8000-00805f9b34fb',
        '0000ee01-0000-1000-8000-00805f9b34fb',
      ],
    });
    const client = /SOSEXY/i.test(device.name || '')
      ? new SosexyBleClient(device, { onEvent: emitBrandBleClientEvent })
      : /XA9935|GXP/i.test(device.name || '')
      ? new GxpBleClient(device, { onEvent: emitBrandBleClientEvent })
      : new YcyBleClient(device, { onEvent: emitBrandBleClientEvent });
    try {
      const metadata = await client.connect();
      const attached = await ipcRenderer.invoke('brandBle:connected', metadata);
      const id = attached?.device?.id || metadata.id;
      client.id = id;
      brandClients.set(id, client);
      return { ...metadata, id };
    } catch (error) {
      brandClients.delete(client.id);
      try { await client.disconnect(); } catch (_) {}
      throw error;
    }
  },
  disconnect: async (id) => {
    const client = brandClients.get(id);
    if (!client) return { ok: true, alreadyDisconnected: true };
    await client.disconnect();
    brandClients.delete(id);
    return { ok: true };
  },
  selectDevice: (deviceId) => ipcRenderer.invoke('brandBle:select-device', deviceId),
  cancelSelection: () => ipcRenderer.invoke('brandBle:cancel-selection'),
  onScanResults: (callback) => window.brandBleApi.onScanResults(callback),
};

window.provisionApi = {
  isSupported: () => !!navigator.bluetooth?.requestDevice,
  provision: (credentials, onStatus) => {
    const client = new BlufiProvisionClient({
      bluetooth: navigator.bluetooth && {
        requestDevice: async (options) => (await requestBleDevice('blufi', options)).device,
      },
      onStatus,
      locale: resolveAppLocale(
        window.localStorage && window.localStorage.getItem('app-locale'),
        navigator.language,
      ),
    });
    return client.provision(credentials);
  },
  selectDevice: (deviceId) => ipcRenderer.invoke('ble:select-device', deviceId),
  cancelSelection: () => ipcRenderer.invoke('ble:cancel-selection'),
  onScanResults: (callback) => {
    const listener = (_event, devices) => {
      try { callback(devices); } catch (_) {}
    };
    ipcRenderer.on('ble:scan-results', listener);
    return () => ipcRenderer.removeListener('ble:scan-results', listener);
  },
};

window.windowApi = {
  // Windows 下窗口使用自绘标题栏（原生系统按钮保留），前端据此预留右上角空间
  customTitleBar: process.platform === 'win32',
  getSettings: () => ipcRenderer.invoke('window:get-settings'),
  setSettings: (settings) => ipcRenderer.invoke('window:set-settings', settings),
  setTitleBarTheme: (payload) => ipcRenderer.invoke('window:set-titlebar-theme', payload),
};

window.updateApi = {
  getSettings: () => ipcRenderer.invoke('update:get-settings'),
  setSettings: (settings) => ipcRenderer.invoke('update:set-settings', settings),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
};

window.pluginApi = {
  getRuntimeInfo: (pluginId) => ipcRenderer.invoke('plugin:get-runtime-info', pluginId),
  stopCurrent: () => ipcRenderer.invoke('plugin:stop-current'),
};

window.localAppWindowApi = {
  open: (payload) => ipcRenderer.invoke('local-app:open-window', payload),
  close: () => ipcRenderer.invoke('local-app:close-window'),
  focus: () => ipcRenderer.invoke('local-app:focus-window'),
  onClosed: (cb) => {
    const listener = (_event, data) => {
      try { cb(data); } catch (_) {}
    };
    ipcRenderer.on('local-app:window-closed', listener);
    return () => ipcRenderer.removeListener('local-app:window-closed', listener);
  },
};

window.browserDeviceApi = {
  getGrantStatus: () => ipcRenderer.invoke('browser-device:get-grant-status'),
  getGrantStatusForWebview: (webContentsId) => ipcRenderer.invoke('browser-device:get-grant-status-for-webview', webContentsId),
  revokeAccess: () => ipcRenderer.invoke('browser-device:revoke-access'),
  revokeAccessForWebview: (webContentsId) => ipcRenderer.invoke('browser-device:revoke-access-for-webview', webContentsId),
  stopOrigin: () => ipcRenderer.invoke('browser-device:stop-origin'),
  stopOriginForWebview: (webContentsId) => ipcRenderer.invoke('browser-device:stop-origin-for-webview', webContentsId),
};

// GameHost 启动导航：主进程在 launch 时 send('game-host:navigate', { path })，
// 前端（App.vue）监听后 router.push 到原生配置页。
window.gameHostNav = {
  onNavigate: (cb) => {
    const listener = (_event, data) => {
      try { cb(data); } catch (_) {}
    };
    ipcRenderer.on('game-host:navigate', listener);
    return () => ipcRenderer.removeListener('game-host:navigate', listener);
  },
};

// 客户端控制：前端把当前路由上报给主进程（/api/client/state 与 client.route 事件用）。
window.clientApi = {
  reportRoute: (path) => ipcRenderer.send('client:route-changed', path),
};

// 重写 fetch，将相对路径 /api/* 指向本机后端
const origFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  if (typeof input === 'string' && input.startsWith('/api/')) {
    return origFetch(`${BACKEND_URL}${input}`, init);
  }
  return origFetch(input, init);
};

// 重写 EventSource（SSE）到本机后端
const OrigEventSource = window.EventSource;
window.EventSource = function(url, config) {
  const full = (typeof url === 'string' && url.startsWith('/api/'))
    ? `${BACKEND_URL}${url}`
    : url;
  return new OrigEventSource(full, config);
};
