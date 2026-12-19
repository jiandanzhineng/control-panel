const fs = require('fs');
const os = require('os');
const path = require('path');
const { HOST_CORES, sourceFiles, sync, syncSelected } = require('../../scripts/sync-mobile-games');

const ROOT = path.resolve(__dirname, '../..');
const lf = file => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

// 手机原生宿主与 PC 一样按 CommonJS 加载 game-core.js，同步时核心必须原样复制、不再包壳。
describe('mobile shared host cores are copied unmodified', () => {
  const files = sourceFiles();

  test.each(Object.entries(HOST_CORES))('%s', (id, [corePath, dependency]) => {
    const packaged = files.get(`${id}/game-core.js`);
    if (dependency) {
      // 旧页面没有包内核心，手机与 PC 一样用内置兜底核心（assets/games/cores/）。
      expect(packaged).toBeUndefined();
      expect(files.get(`cores/${path.basename(corePath)}`).toString()).toBe(lf(corePath));
      const manifest = path.join(path.dirname(corePath), `${dependency}.js`);
      expect(files.get(`cores/${path.basename(manifest)}`).toString()).toBe(lf(manifest));
      return;
    }
    expect(packaged.toString()).toBe(lf(corePath));
    expect(packaged.toString()).not.toMatch(/__MobileSharedCore|globalThis\.GameCore\s*=/);
    const exports = require(path.join(ROOT, corePath));
    const names = Object.keys(exports).filter(key => /Core$/.test(key) && typeof exports[key] === 'function');
    expect(names).toHaveLength(1);
  });
});

// --only=<id> 也要管该游戏的内置兜底核心：同步 assets/games/cores/*，--check 能查出核心漂移，
// 不能只删掉旧壳文件却不同步核心。
describe('sync-mobile-games --only syncs fallback cores', () => {
  let mobileRoot;
  const gamesRoot = () => path.join(mobileRoot, 'assets/games');
  const write = (relative, text) => fs.writeFileSync(path.join(gamesRoot(), relative), text);
  const read = relative => fs.readFileSync(path.join(gamesRoot(), relative), 'utf8');

  beforeEach(() => {
    mobileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-games-'));
    sync(mobileRoot);
  });

  afterEach(() => fs.rmSync(mobileRoot, { recursive: true, force: true }));

  test.each([
    ['pressure-edging-v2', 'cores/pressure-edging-v2-core.js', 'cores/pressure-edging-v2-manifest.js'],
    ['surge-edging', 'cores/surge-edging-core.js', 'cores/surge-edging-manifest.js'],
  ])('%s', (id, core, manifest) => {
    const expected = sourceFiles();
    write(core, '// drifted core\n');
    write(manifest, '// drifted manifest\n');
    write(`${id}/game-core.js`, '// stale generated wrapper\n');

    expect(() => syncSelected(mobileRoot, [id], true)).toThrow(new RegExp(`${core}[\\s\\S]*${manifest}`));
    expect(() => syncSelected(mobileRoot, [id], true)).toThrow(`${id}/game-core.js`);

    const changed = syncSelected(mobileRoot, [id]);
    expect(changed).toEqual(expect.arrayContaining([core, manifest, `${id}/game-core.js`]));
    expect(read(core)).toBe(expected.get(core).toString());
    expect(read(manifest)).toBe(expected.get(manifest).toString());
    expect(fs.existsSync(path.join(gamesRoot(), `${id}/game-core.js`))).toBe(false);
    expect(() => syncSelected(mobileRoot, [id], true)).not.toThrow();
    // --only 写出的结果与全量同步一致（含 shared-game-sources.json 里 cores/* 的校验和）。
    expect(() => sync(mobileRoot, true)).not.toThrow();
  });

  test('other games do not touch fallback cores', () => {
    write('cores/surge-edging-core.js', '// drifted core\n');
    expect(() => syncSelected(mobileRoot, ['maid-punishment'], true)).not.toThrow();
    expect(() => syncSelected(mobileRoot, ['surge-edging'], true)).toThrow('cores/surge-edging-core.js');
  });
});
