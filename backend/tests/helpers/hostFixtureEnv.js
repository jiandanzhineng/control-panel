// 宿主契约测试：游戏目录指向 tests/fixtures/games 下的最小假游戏包，存储放临时目录。
// 必须在 require 任何 services / game-runtime 模块之前调用。
const fs = require('fs');
const os = require('os');
const path = require('path');

const FIXTURE_GAMES_DIR = path.join(__dirname, '..', 'fixtures', 'games');
const HOST_FIXTURE_ID = 'host-fixture';

function useHostFixtureGames() {
  process.env.BACKEND_GAMES_DIR = FIXTURE_GAMES_DIR;
  if (!process.env.BACKEND_DATA_DIR) {
    process.env.BACKEND_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'host-fixture-data-'));
  }
}

module.exports = { FIXTURE_GAMES_DIR, HOST_FIXTURE_ID, useHostFixtureGames };
