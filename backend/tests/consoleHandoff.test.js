const handoff = require('../services/consoleHandoff');

afterEach(() => handoff.bind(null));

test('handoff awaits the last stop before a new owner can start', async () => {
  let busy = true;
  let complete;
  handoff.bind({
    ownsOutputs: () => busy,
    prepareTakeover: () => new Promise(resolve => {
      complete = () => { busy = false; resolve(); };
    }),
  });
  const start = handoff.prepare();
  expect(() => handoff.assertReleased()).toThrow();
  complete();
  await start;
  expect(() => handoff.assertReleased()).not.toThrow();
});

test('unconfirmed output prevents games but cannot veto firmware priority', async () => {
  const prepareTakeover = jest.fn().mockResolvedValue([]);
  handoff.bind({ ownsOutputs: () => true, prepareTakeover });
  await expect(handoff.prepare()).rejects.toMatchObject({ code: 'FREE_CONSOLE_BUSY' });
  await expect(handoff.prepare({ firmware: true })).resolves.toBeUndefined();
  expect(prepareTakeover).toHaveBeenCalledTimes(2);
});
