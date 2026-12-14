const BLE_UUIDS = Object.freeze({
  service: '000000ff-0000-1000-8000-00805f9b34fb',
  message: '0000ff01-0000-1000-8000-00805f9b34fb',
  mode: '0000ff02-0000-1000-8000-00805f9b34fb',
  command: '0000ff03-0000-1000-8000-00805f9b34fb',
  identity: '0000ff04-0000-1000-8000-00805f9b34fb',
  otaControl: '0000ff05-0000-1000-8000-00805f9b34fb',
  otaData: '0000ff06-0000-1000-8000-00805f9b34fb',
  userDescription: '00002901-0000-1000-8000-00805f9b34fb',
});

const UNDERSILICON_BLE_NAME_PREFIXES = Object.freeze([
  'TD01_', 'DIANJI_', 'QTZ_', 'ZIDONGSUO_', 'PJ01_', 'QIYA_',
  'DZC01_', 'CUNZHI01_', 'RT01_', 'DAN01_', 'HX01_', 'OSR6_', 'SK02_',
]);

const BLE_OTA_COMMANDS = Object.freeze({ START: 0x01, FINISH: 0x02, SYNC: 0x03, ABORT: 0x04, LINK_INFO: 0x05 });
const BLE_OTA_FLAGS = Object.freeze({ COMPRESSED: 0x01, SEQ_ERASE: 0x02, REQ_2M_PHY: 0x04, DEFAULT: 0x05 });
const BLE_OTA_EVENTS = Object.freeze({ READY: 0x81, ACK: 0x82, DONE: 0x83, LINK: 0x84 });
const BLE_OTA_READY_STATUS = Object.freeze({
  0x00: 'OK', 0x02: 'NO_MEM', 0x03: 'OTA_BEGIN_ERR', 0x04: 'BAD_PARAM', 0x05: 'BUSY',
});
const BLE_OTA_ACK_STATUS = Object.freeze({
  0x00: 'OK', 0x01: 'SYNC_RECOVERY', 0x12: 'INFLATE_ERR', 0x15: 'FLASH_WRITE_ERR', 0xFE: 'ABORTED',
});
const BLE_OTA_DONE_STATUS = Object.freeze({
  0x00: 'OK', 0x10: 'SHA256_MISMATCH', 0x11: 'SIZE_MISMATCH', 0x12: 'INFLATE_ERR',
  0x13: 'OTA_END_ERR', 0x14: 'SET_BOOT_ERR', 0x15: 'FLASH_WRITE_ERR', 0x16: 'DEVICE_MISMATCH',
});
const BLE_OTA_LIMITS = Object.freeze({
  MAX_ATT_CHAR_LEN: 512, MAX_ATT_WRITE: 512, DATA_HEADER_SIZE: 4, MAX_DATA_PAYLOAD: 508,
  DEFAULT_WINDOW_SIZE: 16384, MIN_WINDOW_SIZE: 1024, MAX_WINDOW_SIZE: 16384,
  CMD_START_SIZE: 44, EVT_READY_SIZE: 20, EVT_ACK_SIZE: 16, EVT_DONE_SIZE: 18, EVT_LINK_SIZE: 14,
});

function checkInteger(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`);
  }
}

function otaView(bytes) {
  if (!ArrayBuffer.isView(bytes)) throw new TypeError('BLE OTA frame must be a byte view');
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function packOtaStart({
  flags = BLE_OTA_FLAGS.DEFAULT, windowSize = BLE_OTA_LIMITS.DEFAULT_WINDOW_SIZE,
  rawSize, wireSize, expectedSha256,
}) {
  checkInteger('flags', flags, 0, 0xff);
  checkInteger('windowSize', windowSize, 1, 0xffff);
  checkInteger('rawSize', rawSize, 1, 0xffffffff);
  checkInteger('wireSize', wireSize, 1, 0xffffffff);
  const digest = typeof expectedSha256 === 'string' && /^[\da-f]{64}$/i.test(expectedSha256)
    ? Uint8Array.from(expectedSha256.match(/../g), (pair) => parseInt(pair, 16))
    : (ArrayBuffer.isView(expectedSha256)
      ? new Uint8Array(expectedSha256.buffer, expectedSha256.byteOffset, expectedSha256.byteLength)
      : expectedSha256);
  if (!(digest instanceof Uint8Array) || digest.byteLength !== 32) {
    throw new TypeError('expectedSha256 must be 32 bytes or a 64-character hex string');
  }
  const bytes = new Uint8Array(BLE_OTA_LIMITS.CMD_START_SIZE);
  const view = otaView(bytes);
  view.setUint8(0, BLE_OTA_COMMANDS.START);
  view.setUint8(1, flags);
  view.setUint16(2, windowSize, true);
  view.setUint32(4, rawSize, true);
  view.setUint32(8, wireSize, true);
  bytes.set(digest, 12);
  return bytes;
}

const packOtaFinish = () => Uint8Array.of(BLE_OTA_COMMANDS.FINISH);
const packOtaSync = () => Uint8Array.of(BLE_OTA_COMMANDS.SYNC);
const packOtaAbort = () => Uint8Array.of(BLE_OTA_COMMANDS.ABORT);
const packOtaLinkInfo = () => Uint8Array.of(BLE_OTA_COMMANDS.LINK_INFO);

function packOtaDataPacket(pktOffset, payload) {
  const { DATA_HEADER_SIZE, MAX_DATA_PAYLOAD } = BLE_OTA_LIMITS;
  checkInteger('pktOffset', pktOffset, 0, 0xffffffff);
  const view = otaView(payload);
  checkInteger('payload length', view.byteLength, 1, MAX_DATA_PAYLOAD);
  const bytes = new Uint8Array(DATA_HEADER_SIZE + view.byteLength);
  otaView(bytes).setUint32(0, pktOffset, true);
  bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), DATA_HEADER_SIZE);
  return bytes;
}

function unpackOtaDataPacket(bytes) {
  const { DATA_HEADER_SIZE, MAX_ATT_CHAR_LEN } = BLE_OTA_LIMITS;
  const view = otaView(bytes);
  checkInteger('data packet length', view.byteLength, DATA_HEADER_SIZE + 1, MAX_ATT_CHAR_LEN);
  return {
    pktOffset: view.getUint32(0, true),
    payload: new Uint8Array(view.buffer, view.byteOffset + DATA_HEADER_SIZE, view.byteLength - DATA_HEADER_SIZE),
  };
}

function eventView(bytes, name) {
  const view = otaView(bytes);
  const size = BLE_OTA_LIMITS[`EVT_${name}_SIZE`];
  if (view.byteLength !== size) throw new Error(`EVT_${name} must be ${size} bytes (got ${view.byteLength})`);
  if (view.getUint8(0) !== BLE_OTA_EVENTS[name]) throw new Error(`Incorrect EVT_${name} opcode`);
  return view;
}

function eventHeader(view, type, statuses) {
  const status = view.getUint8(1);
  return {
    type, opcode: view.getUint8(0), status,
    ...(statuses ? { statusName: statuses[status] || `UNKNOWN(0x${status.toString(16).padStart(2, '0').toUpperCase()})` } : {}),
  };
}

function unpackOtaReady(bytes) {
  const v = eventView(bytes, 'READY');
  return {
    ...eventHeader(v, 'ready', BLE_OTA_READY_STATUS),
    mtu: v.getUint16(2, true), windowSize: v.getUint16(4, true), txPhy: v.getUint8(6),
    rxPhy: v.getUint8(7), connInterval: v.getUint16(8, true), eraseMs: v.getUint32(10, true),
    freeHeap: v.getUint32(14, true), reserved: v.getUint16(18, true),
  };
}

function unpackOtaAck(bytes) {
  const v = eventView(bytes, 'ACK');
  return {
    ...eventHeader(v, 'ack', BLE_OTA_ACK_STATUS),
    wireOffset: v.getUint32(2, true), rawWritten: v.getUint32(6, true), flushMs: v.getUint16(10, true),
    dropCnt: v.getUint16(12, true), connInterval: v.getUint16(14, true),
  };
}

function unpackOtaDone(bytes) {
  const v = eventView(bytes, 'DONE');
  return {
    ...eventHeader(v, 'done', BLE_OTA_DONE_STATUS),
    totalDeviceMs: v.getUint32(2, true), flashWriteMs: v.getUint32(6, true),
    minFreeHeap: v.getUint32(10, true), dropCnt: v.getUint16(14, true),
    txPhy: v.getUint8(16), rxPhy: v.getUint8(17),
  };
}

function unpackOtaLink(bytes) {
  const v = eventView(bytes, 'LINK');
  return {
    ...eventHeader(v, 'link'),
    mtu: v.getUint16(2, true), txPhy: v.getUint8(4), rxPhy: v.getUint8(5),
    connInterval: v.getUint16(6, true), dleTxLen: v.getUint16(8, true), freeHeap: v.getUint32(10, true),
  };
}

function unpackOtaNotification(bytes) {
  const view = otaView(bytes);
  if (!view.byteLength) throw new Error('Empty BLE OTA notification');
  const opcode = view.getUint8(0);
  switch (opcode) {
    case BLE_OTA_EVENTS.READY: return unpackOtaReady(bytes);
    case BLE_OTA_EVENTS.ACK: return unpackOtaAck(bytes);
    case BLE_OTA_EVENTS.DONE: return unpackOtaDone(bytes);
    case BLE_OTA_EVENTS.LINK: return unpackOtaLink(bytes);
    default: throw new Error(`Unknown BLE OTA notification opcode 0x${opcode.toString(16)}`);
  }
}

function computeOtaMaxPayload(mtu, options) {
  const { clientMtu, maxWriteLen } = options || {};
  // Keep the legacy minimum-MTU fallback for callers passing only an MTU.
  const peerMtu = options === undefined ? Math.max(Number(mtu) || 23, 23) : Number(mtu);
  const effectiveMtu = Number.isInteger(clientMtu) && clientMtu >= 23 ? Math.min(peerMtu, clientMtu) : peerMtu;
  const { MAX_ATT_WRITE, DATA_HEADER_SIZE } = BLE_OTA_LIMITS;
  const writeCap = Number.isInteger(maxWriteLen) && maxWriteLen > 0 ? maxWriteLen : MAX_ATT_WRITE;
  const payload = Math.min(effectiveMtu - 3, writeCap, MAX_ATT_WRITE) - DATA_HEADER_SIZE;
  if (!(payload >= 1)) throw new RangeError('BLE OTA write limit is too small for a data packet');
  return payload;
}

const FLOAT_PROPERTIES = new Set([
  'pressure',
  'pressure1',
  'target_pressure',
  'min_pressure',
  'temperature',
  'distance',
  'height',
  'game_p1_thresh',
  'game_p2_thresh',
]);

const STRING_PROPERTIES = new Set([
  'device_type',
  'line1_text',
  'line2_text',
  'accel',
  'gyro',
  'mag',
  'quat',
]);

function asFourBytes(bytes) {
  const result = new Uint8Array(4);
  result.set(new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 4)));
  return result;
}

function propertyType(name) {
  if (STRING_PROPERTIES.has(name)) return 'string';
  if (FLOAT_PROPERTIES.has(name)) return 'float';
  return 'int';
}

function decodePropertyValue(name, bytes) {
  const type = propertyType(name);
  if (type === 'string') return new TextDecoder().decode(bytes).trim();

  const data = asFourBytes(bytes);
  const view = new DataView(data.buffer);
  if (type === 'float') return view.getFloat32(0, true);
  return view.getInt32(0, true);
}

function encodeInt32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, Math.trunc(Number(value)), true);
  return bytes;
}

function encodeFirmwareFloat(value) {
  let mantissa = Number(value);
  if (!Number.isFinite(mantissa)) throw new TypeError('BLE float must be finite');
  if (mantissa === 0) return Uint8Array.from([0, 0, 0, 0]);

  let exponent = 0;
  while (!Number.isInteger(mantissa) && exponent > -4) {
    mantissa *= 10;
    exponent -= 1;
  }
  while (Math.abs(mantissa) > 0x7fffff && exponent < 4) {
    mantissa /= 10;
    exponent += 1;
  }

  const rounded = Math.round(mantissa);
  if (rounded < -0x800000 || rounded > 0x7fffff) {
    throw new RangeError('BLE float mantissa exceeds signed 24-bit range');
  }

  return Uint8Array.from([
    rounded & 0xff,
    (rounded >> 8) & 0xff,
    (rounded >> 16) & 0xff,
    exponent & 0xff,
  ]);
}

function encodePropertyValue(name, value) {
  const type = propertyType(name);
  if (type === 'string') return new TextEncoder().encode(String(value));
  if (type === 'float') return encodeFirmwareFloat(value);
  return encodeInt32(value);
}

function encodeMessage(message) {
  const bytes = new TextEncoder().encode(JSON.stringify(message));
  if (bytes.byteLength >= 256) {
    throw new RangeError('BLE message must be smaller than 256 bytes');
  }
  return bytes;
}

function decodeMessage(bytes) {
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return null;
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new TypeError('BLE message must be a JSON object');
  }
  return value;
}

function decodeIdentity(bytes) {
  const identity = decodeMessage(bytes);
  const deviceId = identity?.device_id;
  const firmwareVersion = identity?.firmware_version;
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{12}$/.test(deviceId)) {
    throw new TypeError('BLE identity device_id must be 12 lowercase hexadecimal characters');
  }
  if (typeof firmwareVersion !== 'string' || !/^v[^\s]{1,30}$/.test(firmwareVersion)) {
    throw new TypeError('BLE identity firmware_version must be a non-empty version starting with v');
  }
  return { deviceId, firmwareVersion };
}

module.exports = {
  BLE_UUIDS,
  UNDERSILICON_BLE_NAME_PREFIXES,
  BLE_OTA_COMMANDS,
  BLE_OTA_FLAGS,
  BLE_OTA_EVENTS,
  BLE_OTA_READY_STATUS,
  BLE_OTA_ACK_STATUS,
  BLE_OTA_DONE_STATUS,
  BLE_OTA_LIMITS,
  packOtaStart,
  packOtaFinish,
  packOtaSync,
  packOtaAbort,
  packOtaLinkInfo,
  packOtaDataPacket,
  unpackOtaDataPacket,
  unpackOtaReady,
  unpackOtaAck,
  unpackOtaDone,
  unpackOtaLink,
  unpackOtaNotification,
  computeOtaMaxPayload,
  calcMaxDataPayload: computeOtaMaxPayload,
  FLOAT_PROPERTIES,
  STRING_PROPERTIES,
  propertyType,
  decodePropertyValue,
  encodePropertyValue,
  decodeMessage,
  encodeMessage,
  decodeIdentity,
};
