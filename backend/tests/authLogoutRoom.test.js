// 退出登录前先离开联机房间（账号 token 撤销后就离不开了）。
const calls = [];
jest.mock('../services/accountService', () => ({
  UpstreamError: class extends Error {},
  logout: jest.fn(async () => { calls.push('logout'); return { status: 204, data: null }; }),
  getBaseUrl: () => 'http://account.test',
}));
jest.mock('../services/roomGameService', () => ({
  leaveAll: jest.fn(async (reason) => { calls.push(`leave:${reason}`); }),
}));

const express = require('express');
const request = require('supertest');
const roomGameService = require('../services/roomGameService');

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/auth', require('../routes/auth'));
  return server;
}

test('POST /api/auth/logout 先离开房间再撤销账号 token', async () => {
  const res = await request(app()).post('/api/auth/logout').set('Authorization', 'Bearer t');
  expect(res.status).toBe(204);
  expect(calls).toEqual(['leave:logout', 'logout']);
});

test('离开房间卡住也不挡退出登录（最多等 3 秒）', async () => {
  calls.length = 0;
  roomGameService.leaveAll.mockImplementationOnce(() => new Promise(() => {}));
  const res = await request(app()).post('/api/auth/logout').set('Authorization', 'Bearer t');
  expect(res.status).toBe(204);
  expect(calls).toEqual(['logout']);
}, 10000);
