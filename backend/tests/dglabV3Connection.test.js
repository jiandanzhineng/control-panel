const { DGLabV3Connection } = require('../brands/dglabV3Connection');

function fixture() {
  const send = jest.fn().mockResolvedValue({ ok: true });
  const timers = {
    setInterval: jest.fn(fn => { timers.tick = fn; return 1; }),
    clearInterval: jest.fn(),
  };
  const status = jest.fn();
  const connection = new DGLabV3Connection({ deviceId: 'fake', send, timers }).onStatus(status);
  return { connection, timers, send, status };
}

test('send waits for its own transport write even when the next periodic write settles first', async () => {
  const { connection, timers, send } = fixture();
  await connection.start();
  let finish;
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const completed = jest.fn();
  const stop = connection.send({ cmd: 'stopPattern' }).then(completed);
  timers.tick();
  await Promise.resolve();
  await Promise.resolve();
  expect(completed).not.toHaveBeenCalled();
  expect(timers.setInterval).toHaveBeenCalledTimes(1);
  expect(timers.clearInterval).toHaveBeenCalledTimes(1);
  finish({ ok: true });
  await stop;
  expect(completed).toHaveBeenCalledTimes(1);
  await connection.send({ cmd: 'stopPattern' });
  expect(timers.setInterval).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(5);
  connection.disconnect();
});

test('send propagates synchronous, asynchronous and negative acknowledgements', async () => {
  const { connection, send } = fixture();
  const failed = new Error('transport failed');
  send.mockImplementationOnce(() => { throw failed; }).mockRejectedValueOnce(failed).mockResolvedValueOnce({ ok: false });
  await expect(connection.send({ cmd: 'stopPattern' })).rejects.toBe(failed);
  await expect(connection.send({ cmd: 'stopPattern' })).rejects.toBe(failed);
  await expect(connection.send({ cmd: 'stopPattern' })).rejects.toThrow();
  connection.disconnect();
});

test('periodic write failures report status without rejecting a different send', async () => {
  const { connection, send, timers, status } = fixture();
  await connection.start();
  send.mockRejectedValueOnce(new Error('periodic write failed'));
  timers.tick();
  await expect(connection.send({ cmd: 'stopPattern' })).resolves.toBeUndefined();
  expect(status).toHaveBeenCalledWith('error', { error: 'periodic write failed' });
  connection.disconnect();
});

test('initial frame failure stops the timer and rejects startup', async () => {
  const { connection, timers, send } = fixture();
  send.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('initial frame failed'));
  await expect(connection.start()).rejects.toThrow('initial frame failed');
  expect(timers.clearInterval).toHaveBeenCalledTimes(1);
});
