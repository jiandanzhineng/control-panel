const express = require('express');
const request = require('supertest');
const freeConsoleRoutes = require('../routes/freeConsole');
const { installElectronFreeConsoleAccess } = require('../middleware/freeConsoleAccess');

const origin = 'http://localhost:5173';
const api = '/api/free-console';
const header = 'x-control-panel-free-console';
let listener, app, service, prev;

function dispatched({ path = 'open', url, frameUrl = `${origin}/#/free-console`,
  isTop = true, type = 'window', method = 'POST', resourceType = 'xhr', requestHeaders = {} } = {}) {
  const frame = { url: frameUrl, parent: isTop ? null : {} };
  let output;
  listener({ method, url: url || `${origin}${api}/${path}`, frame, resourceType, requestHeaders,
    webContents: { getType: () => type, mainFrame: isTop ? frame : {} } }, result => { output = result.requestHeaders; });
  return output;
}

beforeEach(() => {
  prev = process.env.VITE_DEV_SERVER_URL;
  process.env.VITE_DEV_SERVER_URL = origin;
  installElectronFreeConsoleAccess({ session: { defaultSession: { webRequest: {
    onBeforeSendHeaders: (_filter, callback) => { listener = callback; },
  } } } });
  service = {
    open: jest.fn(async () => ({ session: 'session-token' })),
    send: jest.fn(async () => ({ ok: true })),
    close: jest.fn(async () => ({ ok: true })),
    sync: jest.fn(async () => ({ locked: true, devices: [] })),
  };
  app = express();
  app.use(api, freeConsoleRoutes(service));
});

afterEach(() => {
  if (prev === undefined) delete process.env.VITE_DEV_SERVER_URL;
  else process.env.VITE_DEV_SERVER_URL = prev;
});

test.each(['open', 'sync', 'send', 'close'])('%s accepts trusted same-origin Electron requests with no frontend auth logic', async path => {
  const res = await request(app).post(`${api}/${path}`).set(dispatched({ path })).set('Host', '127.0.0.1:5278')
    .set('Origin', origin).set('Sec-Fetch-Site', 'same-origin').send({});
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['access-control-allow-origin']).toBeUndefined();
  expect(service[path]).toHaveBeenCalledTimes(1);
});

test.each([
  { isTop: false }, { type: 'webview' }, { frameUrl: 'https://game.example/' },
  { frameUrl: `${origin}/games/proxy/example.com/page#/free-console` },
  { frameUrl: `${origin}/#/devices` }, { method: 'OPTIONS' }, { resourceType: 'mainFrame' },
  { url: 'http://127.0.0.1:5278/api/free-console/open' }, { url: 'https://game.example/api/free-console/open' },
])('does not authenticate the wrong request/frame (%j)', options => {
  const headers = dispatched({ ...options, requestHeaders: { 'X-Control-Panel-Free-Console': 'spoofed' } });
  expect(headers).toEqual({});
});

test('renderer leaving the console can still close its own existing session', () => {
  expect(dispatched({ path: 'close', frameUrl: `${origin}/#/devices` })[header]).toEqual(expect.any(String));
});

test.each([
  {}, { [header]: '0'.repeat(64) }, { 'X-Agent-Client': '' }, { 'X-Agent-Client': 'tool' },
  { Origin: 'null' }, { Origin: 'https://granted.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { Host: 'rebound.example' },
])('rejects missing credentials, external browsers, DNS rebind and agents (%j)', async headers => {
  const proof = Object.keys(headers).length && !Object.hasOwn(headers, header) ? dispatched() : {};
  const res = await request(app).post(`${api}/open`).set({ ...proof, ...headers }).send({});
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe('FREE_CONSOLE_FORBIDDEN');
  expect(service.open).not.toHaveBeenCalled();
});

test('only accepts bounded JSON and does not expose general browser preflight', async () => {
  const post = () => request(app).post(`${api}/open`).set(dispatched());
  expect((await post().type('text').send('{}')).status).toBe(415);
  expect((await post().type('json').send('{')).status).toBe(400);
  expect((await post().send({ x: 'a'.repeat(5000) })).status).toBe(413);
  expect((await request(app).options(`${api}/open`).set('Origin', 'https://example.org')).status).toBe(403);
  expect(service.open).not.toHaveBeenCalled();
});

test('rejects a non-loopback socket even with otherwise trusted headers', async () => {
  const external = express();
  external.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.1' });
    next();
  });
  external.use(api, freeConsoleRoutes(service));
  const res = await request(external).post(`${api}/open`).set(dispatched()).send({});
  expect(res.status).toBe(403);
  expect(service.open).not.toHaveBeenCalled();
});
