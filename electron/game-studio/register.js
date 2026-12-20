const { createStore } = require('./store');
const { createDevices } = require('./devices');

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

module.exports = function register({ electron, getWindow, hardware, directory, subscribe }) {
  const store = createStore(directory, electron.safeStorage);
  const devices = createDevices(hardware, undefined, subscribe);
  electron.ipcMain.handle('game-studio', async (event, method, data) => {
    try {
      if (!trusted(event, getWindow(), method)) throw new Error('请在本机游戏工坊操作');
      const value = method.startsWith('devices.') ? await devices(method, data) : await store(method, data);
      return { value };
    } catch (error) {
      return { error: error.path ? '本地文件读写失败' : error.message || '操作失败' };
    }
  });
};

module.exports.guardNavigation = function guardNavigation(contents) {
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && /#\/plays\/studio(?:[?]|$)/.test(contents.getURL()) &&
      event.url !== 'about:srcdoc' && event.url !== 'about:blank') event.preventDefault();
  });
};
