jest.mock('../services/gameService', () => ({ getGameById: jest.fn(() => ({ id: 'maid-punishment' })) }));
jest.mock('../services/localAppProcessService', () => ({ stopAll: jest.fn(async () => {}) }));
jest.mock('../services/remoteSessionService', () => ({ isOperatorRemoteMode: jest.fn(() => true), occupyPlay: jest.fn() }));
jest.mock('../game-runtime/gameHostService', () => ({ isHostGame: () => true, start: jest.fn(() => ({ deviceMap: {}, snapshot: {} })), stop: jest.fn() }));

const remoteSession = require('../services/remoteSessionService');
const gameHost = require('../game-runtime/gameHostService');
const gameLaunchService = require('../services/gameLaunchService');

describe('host-runtime games in operator remote mode', () => {
  it('refuses to start HostRuntime locally on the operator side', async () => {
    await expect(gameLaunchService.startGame({ gameId: 'maid-punishment' })).rejects.toMatchObject({ code: 'REMOTE_HOST_GAME' });
    expect(gameHost.start).not.toHaveBeenCalled();
    expect(remoteSession.occupyPlay).not.toHaveBeenCalled();
  });

  it('still starts HostRuntime locally outside remote mode', async () => {
    remoteSession.isOperatorRemoteMode.mockReturnValue(false);
    const result = await gameLaunchService.startGame({ gameId: 'maid-punishment' });
    expect(result.ok).toBe(true);
    expect(gameHost.start).toHaveBeenCalled();
  });
});
