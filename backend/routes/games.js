const express = require('express');
const router = express.Router();
const { sendError } = require('../utils/http');
const gameService = require('../services/gameService');
const gameCacheService = require('../services/gameCacheService');
const gameLaunchService = require('../services/gameLaunchService');
const gameHost = require('../game-runtime/gameHostService');
const gameCoreResolver = require('../game-runtime/gameCoreResolver');
const releases = require('../services/gameReleaseService');

// 抓取第三方游戏网页，解析内联 game-manifest，返回与本地游戏一致的结构
// 必须在 /:id 之前注册，避免被参数路由捕获
router.get('/external/meta', async (req, res) => {
  const url = String(req.query.url || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return sendError(res, 'INVALID_URL', '需提供合法的 http(s) URL', 400);
  }
  try {
    const resp = await fetch(url, { redirect: 'follow' });
    if (!resp.ok) {
      return sendError(res, 'EXTERNAL_FETCH_FAILED', `抓取失败: HTTP ${resp.status}`, 502);
    }
    const html = await resp.text();
    const manifest = gameService.extractManifestFromHtml(html);
    if (!manifest) {
      return sendError(res, 'NO_MANIFEST', '该网页未包含 game-manifest 元数据', 422);
    }
    const u = new URL(resp.url || url);
    res.json({
      id: manifest.id || u.hostname,
      name: manifest.title || u.hostname,
      description: manifest.description || '',
      howTo: typeof manifest.howTo === 'string' ? manifest.howTo : '',
      version: manifest.version || '1.0.0',
      devices: manifest.devices || [],
      params: manifest.params || [],
      models: manifest.models || [],
      // 前缀式代理路径，前端据此拼 iframe src（同源化）。
      // 含协议段 <http|https>，使本机/局域网 http 游戏站也能被代理。
      gamePath: `/games/proxy/${u.protocol.replace(':', '')}/${u.host}${u.pathname}${u.search}`,
      externalUrl: resp.url || url,
      external: true,
    });
  } catch (e) {
    sendError(res, 'EXTERNAL_META_FAILED', e?.message || String(e), 502);
  }
});

router.get('/', (req, res) => {
  try {
    res.json(gameService.listGames());
  } catch (e) {
    sendError(res, 'GAMES_LIST_FAILED', e?.message || String(e), 500);
  }
});

router.get('/status', (req, res) => {
  const status = gameHost.getStatus();
  res.json({
    active: !!status.active,
    running: !!status.running,
    runtimeMode: status.runtimeMode || null,
    sessionId: status.sessionId || null,
    gameId: status.gameId || null,
    deviceMap: status.deviceMap || null,
    snapshot: status.snapshot || null,
    source: status.source || null,
    ended: !!status.ended,
  });
});

router.post('/played', (req, res) => {
  try {
    const body = req.body || {};
    const saved = body.release != null ? releases.savePlayed(body.id, body) : gameService.savePlayedGame(body);
    res.json(saved);
  } catch (e) {
    const status = e?.code === 'INVALID_PLAYED_GAME' ? 400 : 500;
    sendError(res, e?.code || 'GAME_PLAYED_SAVE_FAILED', e?.message || String(e), e.status || status);
  }
});

function getDetail(req) {
  return req.query.release == null ? gameService.getGameById(req.params.id)
    : releases.resolveLocal(req.params.id, req.query.release);
}

router.get('/:id', (req, res) => {
  try {
    const g = getDetail(req);
    if (!g) return sendError(res, 'GAME_NOT_FOUND', '游戏不存在', 404);
    res.json(g);
  } catch (e) {
    sendError(res, e.code || 'GAME_DETAIL_FAILED', e?.message || String(e), e.status || 500);
  }
});

router.get('/:id/meta', (req, res) => {
  try {
    const g = getDetail(req);
    if (!g) return sendError(res, 'GAME_NOT_FOUND', '游戏不存在', 404);
    res.json({ devices: g.devices || [], params: g.params || [] });
  } catch (e) {
    sendError(res, e.code || 'GAME_META_FAILED', e?.message || String(e), e.status || 500);
  }
});

router.post('/:id/start', async (req, res) => {
  try {
    const { deviceMapping = {}, parameters = {}, source = 'local', defer = false } = req.body || {};
    const result = await gameLaunchService.startGame({
      gameId: req.params.id,
      deviceMapping,
      parameters,
      source,
      defer,
      release: req.body?.release,
      gamePath: req.body?.gamePath || null,
      version: req.body?.version || null,
      packageSha256: req.body?.packageSha256 || null,
      externalUrl: req.body?.externalUrl || null,
      agentClientId: req.agentClientId || null,
    });
    res.json(result);
  } catch (e) {
    // 被控端本地玩法运行中（HOST_PLAY_ACTIVE）：409 让主控端界面把「启动被拒」显示清楚
    const status = (e?.code === 'HOST_PLAY_ACTIVE' || e?.code === 'REMOTE_HOST_GAME') ? 409 : (e?.code === 'GAME_NOT_FOUND' ? 404 : (e?.code === 'AGENT_GAME_NOT_REGISTERED' ? 403 : 500));
    sendError(res, e?.code || 'GAME_START_FAILED', e?.message || String(e), e.status || status);
  }
});

router.post('/stop-current', async (req, res) => {
  try {
    const result = await gameLaunchService.stopCurrentPlay({
      gameId: req.body?.gameId,
      reason: 'explicit-exit',
    });
    res.json(result);
  } catch (e) {
    sendError(res, 'GAME_STOP_FAILED', e?.message || String(e), 500);
  }
});

router.post('/reload', (req, res) => {
  try {
    // 用户主动重扫：分离式游戏的宿主清单缓存必须一起失效，否则列表要等 TTL 才更新
    gameCoreResolver.clearCache();
    res.json(gameService.reloadGames());
  } catch (e) {
    sendError(res, 'GAMES_RELOAD_FAILED', e?.message || String(e), 500);
  }
});

router.delete('/:id', (req, res) => {
  try {
    const removeFile = ['1', 'true'].includes(String(req.query.removeFile || '').toLowerCase());
    const game = gameService.getGameById(req.params.id);
    if (!game) return sendError(res, 'GAME_NOT_FOUND', '游戏不存在', 404);
    if (removeFile && releases.isGameRunning(req.params.id)) {
      return sendError(res, 'GAME_RELEASE_BUSY', '请先停止当前游戏再删除', 409);
    }
    if (removeFile && (
      game.cached === true
      || String(game.gamePath || '').startsWith('/games/cache/')
      || String(game.localGamePath || '').startsWith('/games/cache/')
    )) {
      gameCacheService.deleteGameCaches(game.id);
    }
    gameService.deleteGameById(req.params.id, { removeFile });
    // 删除/换包后宿主清单缓存同步失效（同 id 换版本要重新编译核心）
    gameCoreResolver.clearCache();
    res.json({ ok: true });
  } catch (e) {
    sendError(res, 'GAME_DELETE_FAILED', e?.message || String(e), 500);
  }
});

module.exports = router;
