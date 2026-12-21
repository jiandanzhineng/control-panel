const express = require('express');
const request = require('supertest');

jest.mock('../services/bridgeService', () => ({
  exitCurrent: jest.fn(() => ({ ok: true })),
  getActiveSessions: jest.fn(() => []),
}));
jest.mock('../services/localAppProcessService', () => ({
  stopAll: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../game-runtime/gameHostService', () => ({
  isHostGame: (id) => id === 'surge-edging',
  start: jest.fn(() => ({
    sessionId: 'session-1',
    gameId: 'surge-edging',
    deviceMap: { sensor: ['s1'] },
    snapshot: { running: true, phase: 'INITIAL_CALM' },
    runtimeMode: 'host',
  })),
  stop: jest.fn(() => ({ running: false })),
  getStatus: jest.fn(() => ({
    active: true,
    running: true,
    runtimeMode: 'host',
    gameId: 'surge-edging',
    snapshot: { phase: 'INITIAL_CALM', running: true },
  })),
}));

const bridgeService = require('../services/bridgeService');
const gameHost = require('../game-runtime/gameHostService');
const gamesRouter = require('../routes/games');

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/games', gamesRouter);
  server.use('/api/game-runtime', require('../routes/gameRuntime'));
  return server;
}

describe('games reload/delete invalidates the host-game cache', () => {
  test('POST /reload and DELETE /:id clear the core resolver cache', async () => {
    const resolver = require('../game-runtime/gameCoreResolver');
    const spy = jest.spyOn(resolver, 'clearCache');
    await request(app()).post('/api/games/reload').expect(200);
    expect(spy).toHaveBeenCalled();
    spy.mockClear();
    // 删除不存在的游戏会 404，但仍要在成功路径上失效缓存；这里用存在的 id 走通
    const gameService = require('../services/gameService');
    const lookup = jest.spyOn(gameService, 'getGameById').mockReturnValue({
      id: 'surge-edging', folder: 'surge-edging', gamePath: '/games/surge-edging/index.html',
    });
    const remove = jest.spyOn(gameService, 'deleteGameById').mockReturnValue({ ok: true });
    await request(app()).delete('/api/games/surge-edging').expect(200);
    expect(spy).toHaveBeenCalled();
    lookup.mockRestore();
    remove.mockRestore();
    spy.mockRestore();
  });
});

describe('host game routes', () => {
  test('status exposes the host runtime instead of a permanent idle stub', async () => {
    const res = await request(app()).get('/api/games/status');
    expect(res.status).toBe(200);
    expect(res.body.running).toBe(true);
    expect(res.body.runtimeMode).toBe('host');
    expect(res.body.snapshot.phase).toBe('INITIAL_CALM');
  });

  test('games status exposes session ownership independently of the core timer', async () => {
    gameHost.getStatus.mockReturnValueOnce({ active: true, sessionId: 'ready', running: false, runtimeMode: 'host' });
    const res = await request(app()).get('/api/games/status').expect(200);
    expect(res.body).toMatchObject({ active: true, running: false, sessionId: 'ready' });
  });

  test('surge-edging start is delegated to the host runtime', async () => {
    const res = await request(app())
      .post('/api/games/surge-edging/start')
      .send({ deviceMapping: { sensor: 's1' }, parameters: { duration: 5 } });
    expect(res.status).toBe(200);
    expect(res.body.runtime.mode).toBe('host');
    expect(res.body.runtime.sessionId).toBe('session-1');
    expect(gameHost.start).toHaveBeenCalledWith(expect.objectContaining({
      gameId: 'surge-edging',
      deviceMap: { sensor: ['s1'] },
    }));
    expect(bridgeService.exitCurrent).toHaveBeenCalled();
  });

  test('deferred start does not launch the host and unknown games stay iframe-compatible', async () => {
    gameHost.start.mockClear();
    const deferred = await request(app())
      .post('/api/games/surge-edging/start')
      .send({ defer: true, deviceMapping: {}, parameters: {} });
    expect(deferred.body.runtime.mode).toBe('host');
    expect(deferred.body.deferred).toBe(true);
    expect(gameHost.start).not.toHaveBeenCalled();

    const missing = await request(app()).post('/api/games/not-a-game/start').send({});
    expect(missing.status).toBe(404);
  });

  test('stop-current stops both the host runtime and the bridge session', async () => {
    const res = await request(app()).post('/api/games/stop-current').send({});
    expect(res.status).toBe(200);
    expect(gameHost.stop).toHaveBeenCalled();
    expect(bridgeService.exitCurrent).toHaveBeenCalled();
  });

  test.each([
    ['waiting for input', { active: true, sessionId: 'idle', running: false }, 'host-renderer', true],
    ['already stopped', { active: false, running: false }, 'host-renderer', false],
    ['page game', { active: true, sessionId: 'idle', running: false }, 'play', false],
    ['browser', { active: true, sessionId: 'idle', running: false }, 'browser', false],
    ['running', { active: true, sessionId: 'live', running: true }, 'play', true],
  ])('runtime stop handles renderer ownership: %s', async (_, status, kind, release) => {
    bridgeService.exitCurrent.mockClear();
    bridgeService.getActiveSessions.mockReturnValue([{ kind }]);
    gameHost.getStatus.mockReturnValueOnce(status);
    await request(app()).post('/api/game-runtime/stop').send({ reason: 'user_stop' }).expect(200);
    expect(bridgeService.exitCurrent).toHaveBeenCalledTimes(release ? 1 : 0);
  });
});
