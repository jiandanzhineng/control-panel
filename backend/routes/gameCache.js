const express = require('express');
const router = express.Router();
const { sendError } = require('../utils/http');
const gameCacheService = require('../services/gameCacheService');
const releases = require('../services/gameReleaseService');

function sendServiceError(res, error, fallbackCode) {
  if (error?.details) return res.status(error.status || 500).json({
    error: { code: error.code || fallbackCode, message: error.message, details: error.details },
  });
  sendError(
    res,
    error?.code || fallbackCode,
    error?.message || String(error),
    error?.status || 500,
  );
}

router.get('/status/:id', async (req, res) => {
  try {
    const force = ['1', 'true'].includes(req.query.refresh);
    const officialOnly = ['1', 'true'].includes(req.query.official);
    res.json(await releases.getStatus(req.params.id, { force, officialOnly }));
  } catch (error) {
    sendServiceError(res, error, 'GAME_CACHE_STATUS_FAILED');
  }
});

router.post(['/install/:id', '/prepare/:id'], async (req, res) => {
  try {
    const { release, version, packageSha256, acceptPermissions, acceptedPermissions, automatic, gamePath } = req.body || {};
    // The website IPC currently calls POST /install without JSON or a version.
    const websiteInstall = req.path.startsWith('/install/') && !release && !version && !packageSha256;
    res.json(await releases.prepare(req.params.id, { release, version, packageSha256, acceptPermissions, acceptedPermissions,
      automatic: automatic === true, gamePath, ...(websiteInstall && { websiteInstall }) }));
  } catch (error) {
    sendServiceError(res, error, 'GAME_CACHE_INSTALL_FAILED');
  }
});

router.post('/select/:id', (req, res) => {
  try { res.json(releases.select(req.params.id, req.body)); }
  catch (error) { sendServiceError(res, error, 'GAME_RELEASE_SELECT_FAILED'); }
});

router.delete('/:id/:version', (req, res) => {
  try {
    if (releases.isGameRunning(req.params.id)) {
      return sendError(res, 'GAME_RELEASE_BUSY', '请先停止当前游戏再删除缓存', 409);
    }
    const result = gameCacheService.deleteCache(req.params.id, req.params.version);
    if (result.notFound) {
      return sendError(res, 'GAME_CACHE_NOT_FOUND', '缓存不存在', 404);
    }
    releases.forgetCache(req.params.id, req.params.version);
    require('../game-runtime/gameCoreResolver').clearCache();
    res.json({ ok: true });
  } catch (error) {
    sendServiceError(res, error, 'GAME_CACHE_DELETE_FAILED');
  }
});

module.exports = router;
