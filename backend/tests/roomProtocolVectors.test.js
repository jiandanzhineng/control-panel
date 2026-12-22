// 共用测试数据（docs/guides/room-protocol-vectors.json，ROOM_PROTOCOL.md 第 4 节）：
// 用假 MQTT 连接驱动完整的房间会话（roomGameService），逐步核对交付、自动补发和发送结果。
const path = require('path');
const vectors = require(path.join(__dirname, '..', '..', 'docs', 'guides', 'room-protocol-vectors.json'));
const { setup, enter, flush } = require('./helpers/roomFakes');

async function runReceive(ctx, step) {
  const before = ctx.messages().length;
  const sentBefore = ctx.fake.gameplay().length;
  ctx.fake.last.emit('message', step.receive.topic, Buffer.from(step.receive.payload, 'utf8'));
  await flush();
  const delivered = ctx.messages().slice(before);
  const { deliver, topicUserId, syncRequest } = step.expect;
  if (deliver === null) {
    expect(delivered).toEqual([]);
  } else {
    expect(delivered).toHaveLength(1);
    expect(delivered[0].kind).toBe(deliver);
    expect(delivered[0].message.topic).toBe(step.receive.topic);
    expect(delivered[0].message.envelope).toEqual(JSON.parse(step.receive.payload));
    if (topicUserId !== undefined) expect(delivered[0].message.topicUserId).toBe(topicUserId);
    else expect(delivered[0].message).not.toHaveProperty('topicUserId');
  }
  const sent = ctx.fake.gameplay().slice(sentBefore);
  if (syncRequest === undefined) {
    expect(sent).toEqual([]);
  } else {
    expect(sent).toHaveLength(1);
    const envelope = JSON.parse(sent[0].payload);
    expect(sent[0].topic).toBe(`rooms/${ctx.self.roomId}/commands/${ctx.self.userId}`);
    expect(envelope.type).toBe('sync.request');
    expect(envelope.payload).toEqual({ lastEventSeq: syncRequest });
  }
}

async function runPublish(ctx, step) {
  const { kind, to, type, payload } = step.publish;
  const sentBefore = ctx.fake.gameplay().length;
  let result;
  let error;
  try { result = await ctx.page.publish(kind, to, type, payload); } catch (e) { error = e; }
  const sent = ctx.fake.gameplay().slice(sentBefore);
  if (step.expect.error) {
    expect(error?.code).toBe(step.expect.error);
    expect(sent).toEqual([]);
    return;
  }
  expect(error).toBeUndefined();
  expect(sent).toHaveLength(1);
  const envelope = JSON.parse(sent[0].payload);
  expect(sent[0].topic).toBe(step.expect.topic);
  expect(sent[0].options).toEqual({ qos: step.expect.qos, retain: step.expect.retain });
  expect(envelope).toMatchObject({
    protocolVersion: 1,
    roomSessionId: `${ctx.self.roomId}:${ctx.self.hostEpoch}`,
    messageId: result,
    type,
    sequence: step.expect.sequence,
    payload: payload === undefined ? null : payload,
  });
  expect(typeof envelope.senderConnectionEpoch).toBe('string');
  expect(Number.isNaN(Date.parse(envelope.timestamp))).toBe(false);
}

describe('room protocol shared vectors', () => {
  for (const testCase of vectors.cases) {
    test(testCase.name, async () => {
      const ctx = setup({ self: testCase.self });
      ctx.self = testCase.self;
      await enter(ctx, testCase.self);
      expect(ctx.states()).toEqual(['connecting', 'connected']);
      for (const step of testCase.steps) {
        if (step.receive) await runReceive(ctx, step);
        else await runPublish(ctx, step);
      }
      await ctx.page.close();
    });
  }
});
