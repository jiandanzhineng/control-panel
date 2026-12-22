const { createStore } = require('./store');
const { createDevices, deviceContext, deviceName, studioCapabilities } = require('./devices');
const { createDiagnostics } = require('./diagnostics');
const { AUTHOR_PAGE, createClient } = require('./publish');
const path = require('node:path');
const fs = require('node:fs/promises');
const { getDeviceTypeName, getTypeCapabilityMap } = require('../../backend/devices/registry');

function trusted(event, win, method) {
  const frame = event.senderFrame;
  if (!win || win.isDestroyed() || event.sender !== win.webContents || !frame || frame !== win.webContents.mainFrame) return false;
  const expected = new URL(process.env.VITE_DEV_SERVER_URL || process.env.FRONTEND_URL);
  const actual = new URL(frame.url);
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname) return false;
  if (method === 'devices.close' || method === 'cancel') return true;
  return /^#\/plays\/studio(?:[?]|$)/.test(actual.hash) &&
    (!method.startsWith('devices.') || (win.isVisible() && !win.isMinimized()));
}

// Progress goes only to the frame that started the chat, and only as two counts.
function sendProgress(sender, { thinking, lines }) {
  if (sender.isDestroyed() || !Number.isSafeInteger(thinking) || !Number.isSafeInteger(lines)) return;
  sender.send('game-studio:progress', { thinking, lines });
}

module.exports = function register({ electron, getWindow, hardware, directory, subscribe }) {
  const { record, recent } = createDiagnostics(directory);
  // Local saved devices only: the console list already drops virtual, remote and projected devices.
  const localDevices = () => hardware.list?.() || [];
  const store = createStore(directory, electron.safeStorage, undefined, record, createClient,
    () => deviceContext(localDevices()));
  const devices = createDevices(hardware, undefined, subscribe);
  // The package is built and saved by the main process; the renderer only learns whether it was saved.
  async function exportZip(data) {
    const { project, name, zip } = await store('export', data);
    const win = getWindow();
    const selected = await electron.dialog.showSaveDialog(win, {
      defaultPath: path.join(electron.app.getPath('downloads'), name),
      filters: [{ name: '游戏包', extensions: ['zip'] }],
    });
    if (selected.canceled || !selected.filePath) return { project, saved: false };
    await fs.writeFile(selected.filePath, zip);
    return { project, saved: true };
  }
  electron.ipcMain.handle('game-studio', async (event, method, data) => {
    try {
      if (!trusted(event, getWindow(), method)) throw new Error('请在本机游戏工坊操作');
      if (method === 'diagnostics') return { value: await recent() };
      if (method === 'models') return { value: Object.entries(getTypeCapabilityMap())
        .map(([type, capabilities]) => ({ type, name: getDeviceTypeName(type), capabilities })) };
      if (method === 'trace') {
        if (/^(game\.(ready|error)|device\.)/.test(data.event)) record(data.event, data);
        return {};
      }
      // Names for the chat hint, studio capabilities for the welcome ideas.
      if (method === 'userDevices') return { value: localDevices().map(d => ({ name: deviceName(d), capabilities: studioCapabilities(d), connected: !!d.connected })) };
      if (method === 'authorPage') return { value: await electron.shell.openExternal(AUTHOR_PAGE) };
      if (method === 'export') return { value: await exportZip(data) };
      if (method === 'chat') return { value: await store(method, data, progress => sendProgress(event.sender, progress)) };
      if (!method.startsWith('devices.')) return { value: await store(method, data) };
      try {
        const value = await devices(method, data);
        if (['devices.open', 'devices.start', 'devices.close'].includes(method))
          record(method, { project: data?.project, version: data?.version, count: data?.roles?.length });
        return { value };
      } catch (error) {
        record('devices.error', { project: data?.project, version: data?.version, reason: 'device' });
        throw error;
      }
    } catch (error) {
      return { error: error.path ? '本地文件读写失败' : error.message || '操作失败',
        ...(typeof error.code === 'string' && /^[A-Z_]{1,40}$/.test(error.code) && { code: error.code }) };
    }
  });
};

module.exports.guardNavigation = function guardNavigation(contents) {
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && /#\/plays\/studio(?:[?]|$)/.test(contents.getURL()) &&
      event.url !== 'about:srcdoc' && event.url !== 'about:blank') event.preventDefault();
  });
};
