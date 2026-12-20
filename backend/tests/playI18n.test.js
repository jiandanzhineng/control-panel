const { cloneI18n, withPlayI18n } = require('../utils/playI18n');

describe('play i18n passthrough', () => {
  it('keeps optional i18n.en packs and ignores junk', () => {
    const play = withPlayI18n({
      id: 'demo',
      title: '中文标题',
      devices: [{ id: 'shock', label: '电击' }],
      params: [{ key: 'voltage', label: '电压' }],
    }, {
      i18n: {
        en: {
          title: 'English title',
          description: 'English desc',
          howTo: 'How to play',
          devices: { shock: 'Shock' },
          params: { voltage: 'Voltage' },
          enumLabels: { mode: { drink: 'Drink' } },
        },
        xx: 'nope',
      },
    });
    expect(play.title).toBe('中文标题');
    expect(play.i18n.en).toMatchObject({
      title: 'English title',
      devices: { shock: 'Shock' },
      params: { voltage: 'Voltage' },
      enumLabels: { mode: { drink: 'Drink' } },
    });
    expect(play.i18n.xx).toBeUndefined();
    expect(cloneI18n({})).toBeUndefined();
  });

  it('keeps i18n packs, paramDescriptions and paramUnits of installed game packages', () => {
    require('./helpers/hostFixtureEnv').useHostFixtureGames();
    const gameService = require('../services/gameService');
    const game = gameService.getGameById('host-fixture');
    expect(game.i18n.en.title).toBe('Host fixture');
    expect(game.i18n.en.paramDescriptions.duration).toBe('Session length');
    expect(game.i18n.en.paramUnits.duration).toBe('min');
  });
});
