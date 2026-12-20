// 联机游戏房间线上协议（docs/guides/ROOM_PROTOCOL.md 第 2 节）。
// 纯逻辑：信封校验、主题判定、序号与去重、发送前检查。不碰 MQTT 连接，便于用共用测试数据驱动。
const PROTOCOL_VERSION = 1;
// ISO 8601 日期时间（两端统一严格校验，避免 PC 收、手机丢）
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_ENVELOPE_BYTES = 64 * 1024;
const DEDUPE_LIMIT = 256;
const TYPE_RE = /^[A-Za-z0-9._-]{1,64}$/;

function roomError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

const nonEmpty = (value) => typeof value === 'string' && value.length > 0;

function isEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return value.protocolVersion === PROTOCOL_VERSION
    && nonEmpty(value.roomSessionId)
    && nonEmpty(value.messageId)
    && nonEmpty(value.type)
    && nonEmpty(value.senderConnectionEpoch)
    && Number.isSafeInteger(value.sequence) && value.sequence >= 0
    && nonEmpty(value.timestamp) && ISO_TIMESTAMP.test(value.timestamp) && !Number.isNaN(Date.parse(value.timestamp))
    && Object.prototype.hasOwnProperty.call(value, 'payload');
}

/** 规则 1：大小、JSON、字段。不合格返回 null。 */
function parseEnvelope(raw) {
  const text = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
  if (text.byteLength > MAX_ENVELOPE_BYTES) return null;
  try {
    const value = JSON.parse(text.toString('utf8'));
    return isEnvelope(value) ? value : null;
  } catch (_) {
    return null;
  }
}

/** 主题段只能是字面量：非空、不含 / + #。 */
function isTopicSegment(value) {
  return nonEmpty(value) && !/[/+#]/.test(value);
}

function isValidType(type) {
  return typeof type === 'string' && TYPE_RE.test(type);
}

/** 按插入顺序淘汰最早的条目。 */
class BoundedSet {
  constructor(limit = DEDUPE_LIMIT) { this.limit = limit; this.items = new Set(); }
  has(key) { return this.items.has(key); }
  add(key) {
    this.items.add(key);
    if (this.items.size > this.limit) this.items.delete(this.items.values().next().value);
  }
}

/** events 序号：首条任意起点；小于等于已收最大值为重复；跳号返回期望值。 */
class SequenceTracker {
  constructor() { this.last = undefined; }
  accept(sequence) {
    if (this.last === undefined) { this.last = sequence; return { kind: 'accepted' }; }
    if (sequence <= this.last) return { kind: 'duplicate' };
    const expected = this.last + 1;
    this.last = sequence;
    return sequence === expected ? { kind: 'accepted' } : { kind: 'gap', expected };
  }
}

/** commands 按「发送用户 + senderConnectionEpoch」分组判重，最多 256 组，淘汰最久未用。 */
class SequenceTrackerGroup {
  constructor(limit = DEDUPE_LIMIT) { this.limit = limit; this.trackers = new Map(); }
  accept(key, sequence) {
    const tracker = this.trackers.get(key) || new SequenceTracker();
    this.trackers.delete(key);
    this.trackers.set(key, tracker);
    if (this.trackers.size > this.limit) this.trackers.delete(this.trackers.keys().next().value);
    return tracker.accept(sequence);
  }
}

const PUBLISH_KINDS = new Set(['event', 'private', 'command']);

function serializePayload(envelope) {
  let text;
  try { text = JSON.stringify(envelope); } catch (_) {
    throw roomError('ROOM_INVALID_ARGUMENT', 'payload 不能序列化为 JSON');
  }
  if (typeof text !== 'string') throw roomError('ROOM_INVALID_ARGUMENT', 'payload 不能序列化为 JSON');
  if (Buffer.byteLength(text, 'utf8') > MAX_ENVELOPE_BYTES) {
    throw roomError('ROOM_PAYLOAD_TOO_LARGE', '消息超过 64 KiB');
  }
  return text;
}

/**
 * 一个房间会话的收发状态（ROOM_PROTOCOL.md 2.2–2.3）。
 * context: { roomId, hostEpoch, userId, role: 'host'|'player' }
 */
class RoomMessenger {
  constructor(context, { randomId, now = () => Date.now() } = {}) {
    this.roomId = String(context.roomId);
    this.userId = String(context.userId);
    this.role = context.role === 'host' ? 'host' : 'player';
    this.roomSessionId = `${this.roomId}:${Number(context.hostEpoch) || 0}`;
    this.randomId = randomId || (() => require('crypto').randomUUID());
    this.now = now;
    this.senderConnectionEpoch = this.randomId();
    this.sequences = new Map();
    this.events = new SequenceTracker();
    this.commands = new SequenceTrackerGroup();
    this.seen = new BoundedSet();
  }

  /** 每次建立 MQTT 连接换一个发送方连接代次；序号按主题继续递增。 */
  newConnectionEpoch() {
    this.senderConnectionEpoch = this.randomId();
    return this.senderConnectionEpoch;
  }

  topic(suffix) { return `rooms/${this.roomId}/${suffix}`; }

  subscriptions() {
    const topics = [this.topic('events'), this.topic(`private/${this.userId}`)];
    if (this.role === 'host') topics.push(this.topic('commands/+'));
    return topics;
  }

  presenceTopic() { return this.topic(`presence/${this.userId}`); }

  /**
   * 处理一条收到的消息。返回 { deliver: 'event'|'private'|'command'|null, received?, syncRequest? }。
   * received 即交给游戏页的 ReceivedEnvelope。
   */
  receive(topic, raw) {
    const drop = { deliver: null };
    const envelope = parseEnvelope(raw);
    if (!envelope || envelope.roomSessionId !== this.roomSessionId) return drop;
    const prefix = `rooms/${this.roomId}/`;
    const name = String(topic || '');
    if (!name.startsWith(prefix)) return drop;
    const suffix = name.slice(prefix.length);
    let deliver = null;
    let topicUserId;
    let syncRequest;
    if (suffix === 'events') {
      deliver = 'event';
      const result = this.events.accept(envelope.sequence);
      if (result.kind === 'duplicate') return drop;
      if (result.kind === 'gap') syncRequest = result.expected - 1;
    } else if (suffix === `private/${this.userId}`) {
      deliver = 'private';
    } else if (this.role === 'host' && suffix.startsWith('commands/')) {
      topicUserId = suffix.slice('commands/'.length);
      if (!topicUserId || topicUserId.includes('/')) return drop;
      deliver = 'command';
      const key = JSON.stringify([topicUserId, envelope.senderConnectionEpoch]);
      if (this.commands.accept(key, envelope.sequence).kind === 'duplicate') return drop;
    } else {
      return drop;
    }
    const dedupeKey = `${name}\u0000${envelope.messageId}`;
    if (this.seen.has(dedupeKey)) return { deliver: null, syncRequest };
    this.seen.add(dedupeKey);
    const received = { topic: name, envelope };
    if (topicUserId !== undefined) received.topicUserId = topicUserId;
    return { deliver, received, syncRequest };
  }

  /**
   * 校验并编好一条要发的消息；成功才占用序号。
   * 返回 { topic, payload: string, options: { qos: 1, retain: false }, messageId, envelope }。
   * assertConnected 在占用序号前调用，未连接时由调用方抛 ROOM_NOT_CONNECTED。
   */
  prepare({ kind, to, type, payload } = {}, assertConnected = () => {}) {
    if (!PUBLISH_KINDS.has(kind)) throw roomError('ROOM_INVALID_ARGUMENT', '未知的消息类别');
    if (kind !== 'command' && this.role !== 'host') throw roomError('ROOM_NOT_HOST', '只有房主能发这类消息');
    if (!isValidType(type)) throw roomError('ROOM_INVALID_ARGUMENT', 'type 须为 1–64 个 [A-Za-z0-9._-] 字符');
    let suffix = 'events';
    if (kind === 'private') {
      if (!isTopicSegment(to)) throw roomError('ROOM_INVALID_ARGUMENT', 'userId 格式不对');
      suffix = `private/${to}`;
    } else if (kind === 'command') {
      suffix = `commands/${this.userId}`;
    }
    const messageId = this.randomId();
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      roomSessionId: this.roomSessionId,
      messageId,
      type,
      senderConnectionEpoch: this.senderConnectionEpoch,
      sequence: (this.sequences.get(suffix) || 0) + 1,
      timestamp: new Date(this.now()).toISOString(),
      payload: payload === undefined ? null : payload,
    };
    const text = serializePayload(envelope);
    assertConnected();
    this.sequences.set(suffix, envelope.sequence);
    return { topic: this.topic(suffix), payload: text, options: { qos: 1, retain: false }, messageId, envelope };
  }
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_ENVELOPE_BYTES,
  roomError,
  parseEnvelope,
  isTopicSegment,
  isValidType,
  BoundedSet,
  SequenceTracker,
  SequenceTrackerGroup,
  RoomMessenger,
};
