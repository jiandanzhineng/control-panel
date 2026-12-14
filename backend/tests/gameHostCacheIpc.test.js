const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Run the actual IPC registration and result wrapper without booting Electron.
const main = fs.readFileSync(path.join(__dirname, '../../electron/main.js'), 'utf8');
const wrapper = main.match(/^async function browserDeviceResult\([\s\S]*?^}/m)[0];
const register = main.match(/^function registerGameHostIpcHandlers\([\s\S]*?^}/m)[0];
const origin = 'https://game.example.test';

function invokeCache(body, ok = false) {
  const handlers = new Map();
  vm.runInNewContext(`${wrapper}\n${register}\nregisterGameHostIpcHandlers();`, {
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    parseAuthorizedGameHostRequest: () => ({ origin, gameId: 'demo' }),
    getBackendBaseUrl: () => 'http://localhost',
    gameHost: { buildInstallUrl: (base, id) => `${base}/${id}` },
    fetch: async () => ({ ok, status: ok ? 200 : 409, json: async () => body }),
    currentAppLocale: () => 'en',
    formatElectronText: (_, key, { status }) => `${key}: ${status}`,
  });
  return handlers.get('game-host:cache')({}, {});
}

describe('game-host:cache', () => {
  it.each([
    [{ error: { code: 'CONFLICT', message: 'Changed' }, code: 'OTHER', message: 'Other' }, 'CONFLICT', 'Changed'],
    [{ code: 'LEGACY', message: 'Legacy' }, 'LEGACY', 'Legacy'],
    [{ error: { code: 'PARTIAL' }, message: 'Detail' }, 'PARTIAL', 'Detail'],
    [null, 'GAME_HOST_CACHE_FAILED', 'gameHostCacheFailed: 409'],
  ])('maps a failed install response: %j', async (body, code, error) => {
    expect(await invokeCache(body)).toEqual({ ok: false, code, error, origin });
  });

  it('preserves the success envelope', async () => {
    const status = { installed: true, version: '1.0.0' };
    expect(await invokeCache(status, true)).toEqual({ ok: true, gameId: 'demo', origin, status });
  });
});
