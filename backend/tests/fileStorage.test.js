const fs = require('fs');
const os = require('os');
const path = require('path');

describe('atomic asynchronous file storage', () => {
  let directory;
  let previousDataDir;
  let storage;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-storage-'));
    previousDataDir = process.env.BACKEND_DATA_DIR;
    process.env.BACKEND_DATA_DIR = directory;
    jest.resetModules();
    storage = require('../utils/fileStorage');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (previousDataDir === undefined) delete process.env.BACKEND_DATA_DIR;
    else process.env.BACKEND_DATA_DIR = previousDataDir;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('replaces an existing record and leaves no temporary files', async () => {
    storage.setItem('devices', 'old');
    await storage.setItemAsync('devices', [{ id: 'demo' }]);
    expect(JSON.parse(storage.getItem('devices'))).toEqual([{ id: 'demo' }]);
    expect(fs.readdirSync(directory)).toEqual(['devices.json']);
  });

  it('preserves the previous record if replacement fails', async () => {
    storage.setItem('devices', 'old');
    const rename = fs.promises.rename;
    jest.spyOn(fs.promises, 'rename').mockImplementation((from, to) => {
      if (to === path.join(directory, 'devices.json')) return Promise.reject(new Error('access denied'));
      return rename(from, to);
    });
    await expect(storage.setItemAsync('devices', 'new')).rejects.toThrow('access denied');
    expect(storage.getItem('devices')).toBe('old');
    expect(fs.readdirSync(directory)).toEqual(['devices.json']);
  });

  it('does not advance the selected release when atomic replacement fails', () => {
    storage.setItemAtomic('game-release', { version: '1.0.0' });
    const rename = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path.join(directory, 'game-release.json')) throw new Error('access denied');
      return rename(from, to);
    });
    expect(() => storage.setItemAtomic('game-release', { version: '2.0.0' })).toThrow('access denied');
    expect(JSON.parse(storage.getItem('game-release'))).toEqual({ version: '1.0.0' });
    expect(fs.readdirSync(directory)).toEqual(['game-release.json']);
  });
});
