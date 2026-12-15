const zlib = require('node:zlib');
const crypto = require('node:crypto');
const {
  BLE_UUIDS,
  BLE_OTA_COMMANDS, BLE_OTA_FLAGS, BLE_OTA_EVENTS, BLE_OTA_LIMITS,
  packOtaStart, packOtaFinish, packOtaSync, packOtaAbort, packOtaLinkInfo,
  packOtaDataPacket, unpackOtaDataPacket, unpackOtaNotification,
  unpackOtaReady, unpackOtaAck, unpackOtaDone, unpackOtaLink, computeOtaMaxPayload, calcMaxDataPayload,
  decodePropertyValue,
  encodePropertyValue,
  decodeMessage,
  encodeMessage,
  decodeIdentity,
} = require('../../electron/ble/protocol');

describe('BLE hardware protocol', () => {
  it('uses the firmware service and channel UUIDs', () => {
    expect(BLE_UUIDS).toEqual({
      service: '000000ff-0000-1000-8000-00805f9b34fb',
      message: '0000ff01-0000-1000-8000-00805f9b34fb',
      mode: '0000ff02-0000-1000-8000-00805f9b34fb',
      command: '0000ff03-0000-1000-8000-00805f9b34fb',
      identity: '0000ff04-0000-1000-8000-00805f9b34fb',
      otaControl: '0000ff05-0000-1000-8000-00805f9b34fb',
      otaData: '0000ff06-0000-1000-8000-00805f9b34fb',
      userDescription: '00002901-0000-1000-8000-00805f9b34fb',
    });
  });

  it('encodes and decodes signed little-endian integer properties', () => {
    expect([...encodePropertyValue('power', -2)]).toEqual([254, 255, 255, 255]);
    expect(decodePropertyValue('power', Uint8Array.from([254, 255, 255, 255]))).toBe(-2);
  });

  it('decodes float notifications and writes firmware mantissa/exponent floats', () => {
    expect(decodePropertyValue('pressure', Uint8Array.from([0, 0, 192, 63]))).toBe(1.5);
    expect([...encodePropertyValue('pressure', 12.34)]).toEqual([210, 4, 0, 254]);
    expect([...encodePropertyValue('pressure', -12.5)]).toEqual([131, 255, 255, 255]);
    for (const key of ['target_pressure', 'min_pressure']) {
      expect(decodePropertyValue(key, Uint8Array.from([0, 0, 72, 193]))).toBe(-12.5);
      expect([...encodePropertyValue(key, -12.5)]).toEqual([131, 255, 255, 255]);
      expect([...encodePropertyValue(key, 0)]).toEqual([0, 0, 0, 0]);
    }
  });

  it('handles string properties and JSON message channels', () => {
    expect(decodePropertyValue('device_type', new TextEncoder().encode('TD01'))).toBe('TD01');
    expect(new TextDecoder().decode(encodePropertyValue('line1_text', 'ready'))).toBe('ready');
    expect(decodePropertyValue('quat', new TextEncoder().encode('ff7f000000000000')))
      .toBe('ff7f000000000000');
    expect(decodePropertyValue('height', Uint8Array.from([0, 0, 72, 65]))).toBe(12.5);

    const message = { method: 'action', action: 'blink' };
    expect(decodeMessage(encodeMessage(message))).toEqual(message);
  });

  it('rejects messages larger than the firmware 256-byte buffer', () => {
    expect(() => encodeMessage({ method: 'action', value: 'x'.repeat(240) }))
      .toThrow(/256 bytes/);
  });

  it('decodes the shared physical-device identity contract', () => {
    const bytes = new TextEncoder().encode(JSON.stringify({
      device_id: 'aabbccddeeff',
      firmware_version: 'v1.1.38',
    }));
    expect(decodeIdentity(bytes)).toEqual({
      deviceId: 'aabbccddeeff',
      firmwareVersion: 'v1.1.38',
    });
    expect(() => decodeIdentity(new TextEncoder().encode(JSON.stringify({
      device_id: 'AA:BB:CC:DD:EE:FF',
      firmware_version: '1.1.38',
    })))).toThrow(/device_id/);
  });
});

describe('BLE OTA framing', () => {
  it('serializes START fields and zlib payload independently of Node Buffer', () => {
    const raw = Buffer.from('firmware'.repeat(300));
    const wire = zlib.deflateSync(raw, { level: 6 });
    const digest = crypto.createHash('sha256').update(raw).digest();
    const start = packOtaStart({ rawSize: raw.length, wireSize: wire.length, expectedSha256: digest });
    const bytes = Buffer.from(start);
    expect(bytes.length).toBe(44);
    expect([...bytes.subarray(0, 4)]).toEqual([BLE_OTA_COMMANDS.START, BLE_OTA_FLAGS.DEFAULT, 0, 64]);
    expect(bytes.readUInt32LE(4)).toBe(raw.length);
    expect(bytes.readUInt32LE(8)).toBe(wire.length);
    expect(bytes.subarray(12)).toEqual(digest);
    expect(packOtaStart({ rawSize: raw.length, wireSize: wire.length, expectedSha256: digest.toString('hex') })).toEqual(start);

    const frame = packOtaDataPacket(0xfedcba98, wire);
    expect([...frame.subarray(0, 4)]).toEqual([0x98, 0xba, 0xdc, 0xfe]);
    const packet = unpackOtaDataPacket(frame);
    expect(packet.pktOffset).toBe(0xfedcba98);
    expect(zlib.inflateSync(packet.payload)).toEqual(raw);
  });

  it('packs all single-byte commands', () => {
    expect([packOtaFinish, packOtaSync, packOtaAbort, packOtaLinkInfo].map((pack) => [...pack()]))
      .toEqual([[2], [3], [4], [5]]);
  });

  it.each([
    ['81020502001002010c0078563412ffffffffefbe', unpackOtaReady, {
      type: 'ready', opcode: 0x81, status: 2, statusName: 'NO_MEM', mtu: 517, windowSize: 4096,
      txPhy: 2, rxPhy: 1, connInterval: 12, eraseMs: 0x12345678, freeHeap: 0xffffffff, reserved: 0xbeef,
    }],
    ['82017856341211223344020104030605', unpackOtaAck, {
      type: 'ack', opcode: 0x82, status: 1, statusName: 'SYNC_RECOVERY', wireOffset: 0x12345678,
      rawWritten: 0x44332211, flushMs: 0x0102, dropCnt: 0x0304, connInterval: 0x0506,
    }],
    ['83100102030405060708090a0b0c0d0e0201', unpackOtaDone, {
      type: 'done', opcode: 0x83, status: 0x10, statusName: 'SHA256_MISMATCH', totalDeviceMs: 0x04030201,
      flashWriteMs: 0x08070605, minFreeHeap: 0x0c0b0a09, dropCnt: 0x0e0d, txPhy: 2, rxPhy: 1,
    }],
    ['8400050202010c00fb0078563412', unpackOtaLink, {
      type: 'link', opcode: 0x84, status: 0, mtu: 517, txPhy: 2, rxPhy: 1,
      connInterval: 12, dleTxLen: 251, freeHeap: 0x12345678,
    }],
  ])('decodes notification %s with an offset view', (hex, unpack, expected) => {
    const bytes = Uint8Array.from(Buffer.from(`00${hex}00`, 'hex'));
    const frame = new DataView(bytes.buffer, 1, bytes.byteLength - 2);
    expect(unpack(frame)).toEqual(expected);
    expect(unpackOtaNotification(frame)).toEqual(expected);
  });

  it.each([[undefined, 16], [1, 16], [23, 16], [247, 240], [515, 508], [517, 508], [9999, 508]])(
    'clamps MTU %s to %s data bytes', (mtu, max) => expect(computeOtaMaxPayload(mtu)).toBe(max),
  );

  it('caps payload by peer MTU, client MTU and the maximum supported write length', () => {
    expect(calcMaxDataPayload).toBe(computeOtaMaxPayload);
    expect(calcMaxDataPayload(517, { clientMtu: 247 })).toBe(240);
    expect(calcMaxDataPayload(517, { clientMtu: 247, maxWriteLen: 100 })).toBe(96);
    expect(calcMaxDataPayload(23, { clientMtu: 247, maxWriteLen: 100 })).toBe(16);
    expect(calcMaxDataPayload(517, { clientMtu: 9, maxWriteLen: 1024 })).toBe(508);
    expect(() => calcMaxDataPayload(23, { maxWriteLen: 4 })).toThrow(RangeError);
  });

  it('validates wire lengths, integer ranges, digest and event opcodes', () => {
    const start = { expectedSha256: new Uint8Array(32), rawSize: 1, wireSize: 1 };
    for (const [key, value] of [['flags', 256], ['flags', -1], ['windowSize', 0], ['windowSize', 65536],
      ['rawSize', 0], ['wireSize', 1.2], ['wireSize', 2 ** 32], ['expectedSha256', 'g'.repeat(64)],
      ['expectedSha256', new Uint8Array(31)]]) {
      expect(() => packOtaStart({ ...start, [key]: value })).toThrow(key);
    }
    expect(packOtaDataPacket(0xffffffff, new Uint8Array(BLE_OTA_LIMITS.MAX_DATA_PAYLOAD))).toHaveLength(512);
    expect(() => packOtaDataPacket(-1, Uint8Array.of(1))).toThrow('pktOffset');
    expect(() => packOtaDataPacket(0, new Uint8Array(0))).toThrow('payload length');
    expect(() => packOtaDataPacket(0, new Uint8Array(509))).toThrow('payload length');
    expect(() => unpackOtaDataPacket(new Uint8Array(4))).toThrow('data packet length');
    expect(() => unpackOtaNotification(new Uint8Array(0))).toThrow('Empty');
    expect(() => unpackOtaNotification(Uint8Array.of(0x99))).toThrow('Unknown');
    expect(() => unpackOtaNotification(Uint8Array.of(BLE_OTA_EVENTS.READY))).toThrow('20 bytes');
    expect(() => unpackOtaAck(new Uint8Array(16))).toThrow('opcode');
  });
});
