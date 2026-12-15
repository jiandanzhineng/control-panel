const { randomBytes, timingSafeEqual } = require('node:crypto');
const { isLoopbackRequest } = require('./loopbackOnly');
const { sendError } = require('../utils/http');

const HEADER = 'x-control-panel-free-console';
const credential = randomBytes(32).toString('hex');
const PATH = /^\/api\/free-console\/(open|sync|send|close)$/;

function localHttpUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password) return url;
  } catch (_) {}
  return null;
}

function frontendUrl(env) {
  return localHttpUrl(env.VITE_DEV_SERVER_URL || env.FRONTEND_URL);
}

function isTrustedRenderer(details, env) {
  const appUrl = frontendUrl(env);
  const target = localHttpUrl(details.url);
  const source = localHttpUrl(details.frame?.url);
  const expectedPath = appUrl?.pathname;
  return Boolean(appUrl && target && source
    && source.origin === appUrl.origin && source.pathname === expectedPath
    && target.origin === appUrl.origin && PATH.test(target.pathname) && !target.search
    && (target.pathname.endsWith('/close') || /^#\/free-console(?:[/?#]|$)/.test(source.hash))
    && details.method === 'POST' && details.resourceType === 'xhr'
    && details.webContents?.getType() === 'window'
    && details.frame?.parent === null && details.frame === details.webContents.mainFrame);
}

// A module-private proof, attached by the Electron main process (not by Vue).
// A loopback socket, browser Origin, or a renderer-supplied header alone isn't authentication.
function installElectronFreeConsoleAccess(electron, env = process.env) {
  // Cover redirects as well so the private header cannot follow a request off origin.
  electron.session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, done) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const name of Object.keys(requestHeaders)) {
      if (name.toLowerCase() === HEADER) delete requestHeaders[name];
    }
    try {
      if (isTrustedRenderer(details, env)) requestHeaders[HEADER] = credential;
    } catch (_) { /* destroyed frame: fail closed */ }
    done({ requestHeaders });
  });
}

function requireFreeConsoleAccess(req, res, next) {
  const proof = req.get(HEADER);
  const origin = req.get('Origin');
  const site = req.get('Sec-Fetch-Site');
  const host = localHttpUrl(`http://${req.get('Host') || ''}`);
  if (!isLoopbackRequest(req) || !host || req.get('X-Agent-Client') !== undefined || req.agentClientId
    || (origin !== undefined && origin !== frontendUrl(process.env)?.origin)
    || (site !== undefined && site !== 'same-origin')
    || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)
    || !timingSafeEqual(Buffer.from(proof), Buffer.from(credential))) {
    return sendError(res, 'FREE_CONSOLE_FORBIDDEN', '仅受信任的本机桌面页面可以访问自由控制台', 403);
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
}

module.exports = { installElectronFreeConsoleAccess, requireFreeConsoleAccess };
