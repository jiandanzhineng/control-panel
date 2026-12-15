const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { BleOtaClient } = require('../../electron/ble/bleOtaClient');
const { BLE_OTA_COMMANDS: CMD, unpackOtaDataPacket } = require('../../electron/ble/protocol');

function makeGatt({ control, data, ...options } = {}) {
  const listeners = new Set();
  const writes = [];
  let connected = true;
  const emit = (bytes) => {
    const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const handler of listeners) handler({ target: { value } });
  };
  const stopNotifications = jest.fn(async () => {});
  const gatt = {
    listeners, writes, emit, stopNotifications,
    link(mtu = 517) {
      const bytes = Buffer.alloc(14);
      bytes[0] = 0x84;
      bytes.writeUInt16LE(mtu, 2);
      emit(bytes);
    },
    ready(mtu = 517, windowSize = 4096, status = 0) {
      const bytes = Buffer.alloc(20);
      bytes.set([0x81, status]);
      bytes.writeUInt16LE(mtu, 2);
      bytes.writeUInt16LE(windowSize, 4);
      emit(bytes);
    },
    ack(wireOffset, status = 0) {
      const bytes = Buffer.alloc(16);
      bytes.set([0x82, status]);
      bytes.writeUInt32LE(wireOffset, 2);
      emit(bytes);
    },
    done(status = 0) {
      const bytes = Buffer.alloc(18);
      bytes.set([0x83, status]);
      bytes.writeUInt32LE(1234, 2);
      bytes.set([2, 1], 16);
      emit(bytes);
    },
    disconnect() {
      connected = false;
      gatt.client.notifyDisconnected();
    },
  };
  gatt.client = new BleOtaClient({
    controlCharacteristic: {
      addEventListener: (_, handler) => listeners.add(handler),
      removeEventListener: (_, handler) => listeners.delete(handler),
      startNotifications: async () => {},
      stopNotifications,
      writeValueWithResponse: async (bytes) => {
        writes.push(bytes[0]);
        if (bytes[0] === CMD.ABORT) { gatt.ack(0, 0xfe); return; }
        if (control) return control(Buffer.from(bytes), gatt);
        if (bytes[0] === CMD.LINK_INFO) gatt.link();
        if (bytes[0] === CMD.START) gatt.ready();
        if (bytes[0] === CMD.FINISH) gatt.done();
      },
    },
    dataCharacteristic: {
      writeValueWithoutResponse: async (bytes) => data?.(unpackOtaDataPacket(bytes), gatt),
    },
    isConnected: () => connected,
    ackTimeoutMs: 12, syncTimeoutMs: 30, linkInfoTimeoutMs: 5,
    ...options,
  });
  return gatt;
}

const payload = (size = 4099) => ({ wireData: Buffer.alloc(size), rawSize: size, expectedSha256: Buffer.alloc(32) });

describe('BLE OTA client', () => {
  it.each([[517, 508], [23, 16]])('streams compressed windows with MTU %s', async (mtu, maxPayload) => {
    const raw = Buffer.concat(Array.from({ length: 500 }, (_, index) => (
      crypto.createHash('sha256').update(String(index)).digest()
    )));
    const wire = zlib.deflateSync(Buffer.concat([raw, raw]), { level: 6 });
    const expected = Buffer.concat([raw, raw]);
    const received = Buffer.alloc(wire.length);
    const stages = [];
    const ends = [];
    let startFrame;
    let offset = 0;
    let windowEnd = 4096;
    const { client, writes, listeners } = makeGatt({
      control(bytes, gatt) {
        if (bytes[0] === CMD.LINK_INFO) gatt.link(mtu);
        if (bytes[0] === CMD.START) {
          startFrame = bytes;
          gatt.ready(mtu, 4096);
        }
        if (bytes[0] === CMD.FINISH) {
          const image = zlib.inflateSync(received);
          expect(image).toEqual(expected);
          expect(startFrame.readUInt32LE(4)).toBe(image.length);
          expect(startFrame.readUInt32LE(8)).toBe(wire.length);
          expect(crypto.createHash('sha256').update(image).digest()).toEqual(startFrame.subarray(12));
          gatt.done();
          gatt.disconnect();
          throw new Error('GATT disconnected before FINISH write resolved');
        }
      },
      data(packet, gatt) {
        expect(packet.pktOffset).toBe(offset);
        expect(packet.payload.length).toBe(Math.min(maxPayload, windowEnd - offset));
        received.set(packet.payload, offset);
        offset += packet.payload.length;
        if (offset === windowEnd) {
          ends.push(offset);
          gatt.ack(offset);
          windowEnd = Math.min(wire.length, windowEnd + 4096);
        }
      },
    });
    const result = await client.run({
      wireData: wire, rawSize: expected.length, expectedSha256: crypto.createHash('sha256').update(expected).digest(),
      onProgress: (value) => stages.push(value.stage),
    });
    expect(startFrame.readUInt16LE(2)).toBe(16384);
    expect(stages).toEqual(['start', ...ends.map(() => 'downloading'), 'verifying', 'awaiting_reboot']);
    expect(ends).toEqual([4096, 8192, 12288, wire.length]);
    expect(result).toMatchObject({
      ok: true, committed: true, awaitingReboot: true, doneConfirmed: true,
      retries: 0, mtu, windowSize: 4096, txPhy: 2, rxPhy: 1, totalDeviceMs: 1234,
    });
    expect(writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.FINISH]);
    expect(client.completed).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it('restarts from the exact partial flush offset and recalculates the strict window end', async () => {
    let synced = false;
    const resent = [];
    const progress = jest.fn();
    const gatt = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.SYNC) { synced = true; device.ack(1016, 1); }
        if (bytes[0] === CMD.FINISH) device.done();
      },
      data({ pktOffset, payload: chunk }, device) {
        if (!synced) return;
        resent.push(pktOffset);
        if (pktOffset === 1016) device.ack(0); // stale previous-window ACK
        const end = pktOffset + chunk.length;
        expect(end).toBeLessThanOrEqual(1016 + 4096);
        if (end === 5000) device.ack(end);
      },
    });
    await expect(gatt.client.run({ ...payload(5000), onProgress: progress })).resolves.toMatchObject({ retries: 1 });
    expect(resent[0]).toBe(1016);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ wireOffset: 1016, retries: 1 }));
    expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.SYNC, CMD.FINISH]);
  });

  it.each([true, false])('requires SYNC_RECOVERY regardless of a late OK (SYNC replies: %s)', async (syncReplies) => {
    jest.useFakeTimers();
    try {
      let replySent = false;
      const gatt = makeGatt({
        control(bytes, device) {
          if (bytes[0] === CMD.START) device.ready();
          if (bytes[0] === CMD.SYNC) {
            device.ack(4096);
            if (syncReplies) setTimeout(() => { replySent = true; device.ack(4096, 1); }, 5);
          }
          if (bytes[0] === CMD.FINISH) device.done();
        },
        data({ pktOffset, payload: chunk }, device) {
          if (pktOffset === 0) { device.ack(100); device.ack(4096, 1); }
          if (pktOffset === 4096) {
            expect(replySent).toBe(true);
            expect(completedWindow).toBe(true);
            device.ack(pktOffset + chunk.length);
          }
        },
      });
      let completedWindow = false;
      const run = gatt.client.run({ ...payload(), onProgress: (event) => {
        if (event.wireOffset === 4096) completedWindow = true;
      } });
      const assertion = syncReplies
        ? expect(run).resolves.toMatchObject({ retries: 1 })
        : expect(run).rejects.toMatchObject({ code: 'BLE_OTA_SYNC_TIMEOUT' });
      await jest.runAllTimersAsync();
      await assertion;
      expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.SYNC, syncReplies ? CMD.FINISH : CMD.ABORT]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('limits repeated no-progress recoveries and backs off packet pacing', async () => {
    const sleep = jest.fn(async () => {});
    const onProgress = jest.fn();
    const gatt = makeGatt({
      maxRetriesPerWindow: 2, sleep,
      control(bytes, device) {
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.SYNC) device.ack(0, 1);
      },
    });
    await expect(gatt.client.run({ ...payload(), onProgress })).rejects.toMatchObject({ code: 'BLE_OTA_MAX_RETRIES' });
    expect(sleep).toHaveBeenCalledWith(0.5);
    expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.SYNC, CMD.SYNC, CMD.ABORT]);
    expect(onProgress.mock.calls.map(([p]) => p).filter((p) => p.retrying)).toEqual([1, 2].map((retries) => (
      expect.objectContaining({ stage: 'downloading', retrying: true, retries, wireOffset: 0, wireSize: 4099, progress: 0, speedKBs: 0 })
    )));
    expect(gatt.listeners.size).toBe(0);
  });

  it('aborts cleanup if SYNC itself receives no reply', async () => {
    const gatt = makeGatt();
    await expect(gatt.client.run(payload())).rejects.toMatchObject({ code: 'BLE_OTA_SYNC_TIMEOUT' });
    expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.SYNC, CMD.ABORT]);
  });

  it.each([
    ['abort', 'BLE_OTA_ABORTED', [CMD.START, CMD.ABORT]],
    ['disconnect', 'BLE_OTA_DISCONNECTED', [CMD.START]],
  ])('interrupts an in-flight packet on %s', async (operation, code, writes) => {
    let wrote;
    const started = new Promise((resolve) => { wrote = resolve; });
    const gatt = makeGatt({ data: () => { wrote(); return new Promise(() => {}); } });
    const run = gatt.client.run(payload());
    const assertion = expect(run).rejects.toMatchObject({ code });
    await started;
    if (operation === 'abort') await gatt.client.abort();
    else gatt.disconnect();
    await assertion;
    expect(gatt.writes).toEqual([CMD.LINK_INFO, ...writes]);
    expect(gatt.listeners.size).toBe(0);
  });

  it.each([
    [2, 0, 0, 'BLE_OTA_READY_FAILED', 'NO_MEM'],
    [0, 0x12, 0, 'BLE_OTA_DEVICE_ERROR', 'INFLATE_ERR'],
    [0, 0x15, 0, 'BLE_OTA_DEVICE_ERROR', 'FLASH_WRITE_ERR'],
    [0, 0xfe, 0, 'BLE_OTA_DEVICE_ERROR', 'ABORTED'],
    [0, 0, 0x10, 'BLE_OTA_VERIFY_FAILED', 'SHA256_MISMATCH'],
  ])('reports fatal device status %#', async (ready, ack, done, code, message) => {
    const gatt = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.START) device.ready(517, 4096, ready);
        if (bytes[0] === CMD.FINISH) device.done(done);
      },
      data({ payload: chunk, pktOffset }, device) { device.ack(pktOffset + chunk.length, ack); },
    });
    await expect(gatt.client.run(payload(10))).rejects.toMatchObject({ code, message: expect.stringContaining(message) });
    expect(gatt.writes.at(-1)).toBe(done ? CMD.FINISH : CMD.ABORT);
    expect(gatt.listeners.size).toBe(0);
  });

  it('rejects an ACK that advances beyond the transmitted window', async () => {
    const gatt = makeGatt({ data: (_, device) => device.ack(11) });
    await expect(gatt.client.run(payload(10))).rejects.toMatchObject({ code: 'BLE_OTA_PROTOCOL_ERROR' });
  });

  it('diagnoses a rejected 44-byte START after probing MTU 23', async () => {
    const gatt = makeGatt({ control(bytes, device) {
      if (bytes[0] === CMD.LINK_INFO) device.link(23);
      if (bytes[0] === CMD.START) throw new Error('write too long');
    } });
    await expect(gatt.client.run(payload(10))).rejects.toMatchObject({ code: 'BLE_OTA_MTU_TOO_SMALL' });
    expect(gatt.writes.slice(0, 2)).toEqual([CMD.LINK_INFO, CMD.START]);
  });

  it('falls back when LINK_INFO is unsupported and applies both platform write caps', async () => {
    const totals = [];
    const gatt = makeGatt({
      clientMtu: 70,
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) throw new Error('unsupported');
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) device.done();
      },
      data(packet, device) {
        totals.push(packet.payload.length + 4);
        if (packet.pktOffset + packet.payload.length === 113) device.ack(113);
      },
    });
    await expect(gatt.client.run({ ...payload(113), maxWriteLen: 50 })).resolves.toMatchObject({ ok: true });
    expect(totals).toEqual([50, 50, 25]);
    const capped = makeGatt();
    await expect(capped.client.run({ ...payload(10), maxWriteLen: 43 })).rejects.toMatchObject({ code: 'BLE_OTA_MTU_TOO_SMALL' });
    expect(capped.writes).toEqual([CMD.LINK_INFO]);
  });

  it.each(['abort', 'disconnect'])('interrupts a blocked LINK_INFO probe on %s', async (action) => {
    let probing;
    const started = new Promise((resolve) => { probing = resolve; });
    const gatt = makeGatt({ linkInfoTimeoutMs: 2000, control() { probing(); return new Promise(() => {}); } });
    const run = gatt.client.run(payload(1));
    const assertion = expect(run).rejects.toMatchObject({ code: action === 'abort' ? 'BLE_OTA_ABORTED' : 'BLE_OTA_DISCONNECTED' });
    await started;
    if (action === 'abort') await gatt.client.abort();
    else gatt.disconnect();
    await assertion;
    expect(gatt.writes).toEqual([CMD.LINK_INFO]);
  });

  it.each(['ack', 'disconnect', 'timeout'])('keeps the listener until abort settles by %s', async (outcome) => {
    jest.useFakeTimers();
    try {
      let onStart;
      const started = new Promise((resolve) => { onStart = resolve; });
      const gatt = makeGatt({ control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) onStart();
      } });
      const send = gatt.client.controlCharacteristic.writeValueWithResponse;
      gatt.client.controlCharacteristic.writeValueWithResponse = (bytes) => bytes[0] === CMD.ABORT
        ? gatt.writes.push(CMD.ABORT) : send(bytes);
      const run = gatt.client.run(payload(1));
      const assertion = expect(run).rejects.toMatchObject({
        code: outcome === 'ack' ? 'BLE_OTA_ABORTED' : 'BLE_OTA_ABORT_UNCONFIRMED',
      });
      await started;
      const abort = gatt.client.abort({ timeoutMs: 30 });
      await jest.advanceTimersByTimeAsync(29);
      expect(gatt.listeners.size).toBe(1);
      expect(gatt.writes.at(-1)).toBe(CMD.ABORT);
      if (outcome === 'ack') gatt.ack(0, 0xfe);
      else if (outcome === 'disconnect') gatt.disconnect();
      else await jest.advanceTimersByTimeAsync(1);
      await expect(abort).resolves.toMatchObject(outcome === 'ack'
        ? { aborted: true }
        : { aborted: false, code: 'BLE_OTA_ABORT_UNCONFIRMED' });
      await assertion;
      expect(gatt.listeners.size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses cancellation during FINISH and still processes DONE', async () => {
    let onFinish;
    const finishing = new Promise((resolve) => { onFinish = resolve; });
    const gatt = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) onFinish();
      },
      data(_, device) { device.ack(1); },
    });
    const run = gatt.client.run(payload(1));
    await finishing;
    await expect(gatt.client.abort()).resolves.toMatchObject({ aborted: false, committed: false, code: 'BLE_OTA_CANNOT_ABORT_FINISHING' });
    expect(gatt.client.aborted).toBe(false);
    expect(gatt.listeners.size).toBe(1);
    gatt.done();
    await expect(run).resolves.toMatchObject({ ok: true, awaitingReboot: true, doneConfirmed: true });
    expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.FINISH]);
  });

  it('resolves as awaiting_reboot with doneConfirmed=false when the device disconnects during FINISH without DONE', async () => {
    const progress = [];
    const gatt = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) {
          device.disconnect();
          throw new Error('GATT disconnected during reboot');
        }
      },
      data(_, device) { device.ack(1); },
    });

    const result = await gatt.client.run({
      ...payload(1),
      onProgress: (p) => progress.push(p),
    });

    expect(result).toMatchObject({
      ok: true,
      committed: false,
      commitUncertain: true,
      awaitingReboot: true,
      doneConfirmed: false,
      disconnectReason: 'gatt_disconnected_during_finish',
    });
    expect(progress.at(-1)).toMatchObject({
      stage: 'awaiting_reboot',
      progress: 99,
      awaitingReboot: true,
      committed: false,
      commitUncertain: true,
      doneConfirmed: false,
    });
  });

  it('emits packet-level progress heartbeats during slow low-MTU transfers', async () => {
    let clock = 1000;
    const progress = [];
    const gatt = makeGatt({
      now: () => clock,
      heartbeatIntervalMs: 5000,
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link(23);
        if (bytes[0] === CMD.START) device.ready(23, 1024);
        if (bytes[0] === CMD.FINISH) device.done();
      },
      data({ pktOffset, payload: chunk }, device) {
        clock += 2000;
        if (pktOffset + chunk.length === 80) device.ack(80);
      },
    });

    const result = await gatt.client.run({
      ...payload(80),
      onProgress: (p) => progress.push(p),
    });

    expect(result).toMatchObject({ ok: true, awaitingReboot: true });
    const heartbeats = progress.filter((p) => p.heartbeat === true);
    expect(heartbeats.length).toBeGreaterThanOrEqual(1);
    expect(heartbeats[0]).toMatchObject({
      stage: 'downloading',
      heartbeat: true,
      sentOffset: expect.any(Number),
    });
  });

  it('unsubscribes FF05 notifications on finish/abort, bounds stopNotifications hangs, and ignores late frames', async () => {
    const completed = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) device.done();
      },
      data(_, device) { device.ack(1); },
    });
    await completed.client.run(payload(1));
    expect(completed.stopNotifications).toHaveBeenCalledTimes(1);
    expect(completed.listeners.size).toBe(0);
    // Late stale notification after session end must be ignored without throwing or mutating failure.
    completed.client.onNotification({ target: { value: new DataView(Uint8Array.of(0x82, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0).buffer) } });
    expect(completed.client.failure).toBeNull();

    const hungStop = makeGatt({
      stopNotificationsTimeoutMs: 20,
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) device.done();
      },
      data(_, device) { device.ack(1); },
    });
    hungStop.stopNotifications.mockImplementation(() => new Promise(() => {}));
    await expect(hungStop.client.run(payload(1))).resolves.toMatchObject({ ok: true, committed: true, doneConfirmed: true });
    expect(hungStop.stopNotifications).toHaveBeenCalledTimes(1);
    // Device is already entering expected reboot after EVT_DONE(0x00), so stopNotifications timeout must not mark wedged.
    expect(hungStop.client.gattWedged).toBe(false);
  });

  it('fails with BLE_OTA_DISCONNECTED when link drops during verifying callback before FINISH is sent', async () => {
    const gatt = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
      },
      data(_, device) { device.ack(1); },
    });

    await expect(gatt.client.run({
      ...payload(1),
      onProgress: (p) => {
        if (p.stage === 'verifying') gatt.disconnect();
      },
    })).rejects.toMatchObject({ code: 'BLE_OTA_DISCONNECTED' });
    expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START]);
    expect(gatt.client.finishDispatched).toBe(false);
    expect(gatt.client.awaitingReboot).toBe(false);
  });

  it('rejects locally when FINISH write fails on a live link or times out, and fails on forced disconnect', async () => {
    const rejected = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) throw new Error('GATT write rejected');
      },
      data(_, device) { device.ack(1); },
    });
    await expect(rejected.client.run(payload(1))).rejects.toThrow('GATT write rejected');
    expect(rejected.client.finishWriteRejected).toBe(true);
    expect(rejected.client.awaitingReboot).toBe(false);

    const hungFinish = makeGatt({
      finishTimeoutMs: 25,
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) return new Promise(() => {});
      },
      data(_, device) { device.ack(1); },
    });
    await expect(hungFinish.client.run(payload(1))).rejects.toMatchObject({ code: 'BLE_OTA_FINISH_TIMEOUT' });
    expect(hungFinish.client.failure?.code).toBe('BLE_OTA_FINISH_TIMEOUT');
    expect(hungFinish.client.gattWedged).toBe(true);

    let onFinish;
    const finishStarted = new Promise((resolve) => { onFinish = resolve; });
    const forced = makeGatt({
      finishTimeoutMs: 5000,
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) {
          onFinish();
          return new Promise(() => {});
        }
      },
      data(_, device) { device.ack(1); },
    });
    const running = forced.client.run(payload(1));
    await finishStarted;
    forced.client.failOnForcedDisconnect(Object.assign(new Error('forced'), { code: 'BLE_OTA_FINISH_TIMEOUT' }));
    forced.disconnect();
    await expect(running).rejects.toMatchObject({ code: 'BLE_OTA_FINISH_TIMEOUT' });
    expect(forced.client.awaitingReboot).toBe(false);
  });

  it('does not mark gattWedged on stopNotifications rejection after EVT_DONE(0x00), but marks wedged on non-reboot failure', async () => {
    const okReboot = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) device.done();
      },
      data(_, device) { device.ack(1); },
    });
    okReboot.stopNotifications.mockRejectedValueOnce(new Error('CCCD write rejected during reboot'));
    await expect(okReboot.client.run(payload(1))).resolves.toMatchObject({ ok: true, committed: true, doneConfirmed: true });
    expect(okReboot.client.stopNotificationsFailed).toBe(false);
    expect(okReboot.client.gattWedged).toBe(false);

    const mismatch = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) device.done(0x16);
      },
      data(_, device) { device.ack(1); },
    });
    mismatch.stopNotifications.mockRejectedValueOnce(new Error('CCCD write rejected'));
    await expect(mismatch.client.run(payload(1))).rejects.toMatchObject({ code: 'BLE_OTA_DEVICE_MISMATCH' });
    expect(mismatch.client.stopNotificationsFailed).toBe(true);
    expect(mismatch.client.gattWedged).toBe(true);
  });

  it('maps EVT_DONE status 0x16 (STATUS_DEVICE_MISMATCH) to BLE_OTA_DEVICE_MISMATCH', async () => {
    const { unpackOtaNotification } = require('../../electron/ble/protocol');
    const doneFrame = Buffer.alloc(18);
    doneFrame.set([0x83, 0x16]);
    expect(unpackOtaNotification(doneFrame)).toMatchObject({
      type: 'done',
      status: 0x16,
      statusName: 'DEVICE_MISMATCH',
    });

    const gatt = makeGatt({
      control(bytes, device) {
        if (bytes[0] === CMD.LINK_INFO) device.link();
        if (bytes[0] === CMD.START) device.ready();
        if (bytes[0] === CMD.FINISH) device.done(0x16);
      },
      data(_, device) { device.ack(1); },
    });
    await expect(gatt.client.run(payload(1))).rejects.toMatchObject({
      code: 'BLE_OTA_DEVICE_MISMATCH',
      message: expect.stringContaining('不匹配'),
    });
    expect(gatt.writes).toEqual([CMD.LINK_INFO, CMD.START, CMD.FINISH]);
  });
});
