const express = require('express');
const { requireFreeConsoleAccess } = require('../middleware/freeConsoleAccess');
const { sendError } = require('../utils/http');

function freeConsoleRoutes(service) {
  const router = express.Router({ caseSensitive: true, strict: true });
  router.use(requireFreeConsoleAccess, (req, res, next) => {
    if (!req.is('application/json')) return sendError(res, 'FREE_CONSOLE_JSON_REQUIRED', '只接受 JSON', 415);
    next();
  }, express.json({ limit: '4kb', inflate: false }));
  for (const method of ['open', 'sync', 'send', 'close']) {
    router.post(`/${method}`, async (req, res) => res.json(await service[method](req.body)));
  }
  router.use((req, res) => sendError(res, 'FREE_CONSOLE_NOT_FOUND', '接口不存在', 404));
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code?.startsWith('FREE_CONSOLE_')) return sendError(res, error.code, error.message, error.status);
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    return sendError(res, 'FREE_CONSOLE_REQUEST_FAILED', '自由控制台请求失败', status);
  });
  return router;
}

module.exports = freeConsoleRoutes;
