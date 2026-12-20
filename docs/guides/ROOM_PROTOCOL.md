# 联机游戏房间协议（PC 与手机共用）

本文是 PC 与手机两端各自实现 Room SDK 时必须共同遵守的约定。方案背景见 `docs/plans/room-games.md`。手机仓保留一份同内容副本，修改时两边一起改。

## 1. 游戏页接口 `window.UnderSiliconRoom`

只有 manifest `permissions` 含 `room`、且来自内置或 `game.undersilicon.cn` 的游戏能拿到这个对象。游戏页引用：

```html
<script src="/bridge-api/room-sdk.js"></script>
```

所有方法返回 Promise；失败时 reject 一个 `Error`，带 `code`（见第 4 节）。

### 1.1 房间

| 方法 | 返回 | 说明 |
|---|---|---|
| `create({ capacity })` | `RoomInfo` | 建房并以房主身份连上 MQTT。`gameId`、`gameVersion` 由客户端取当前游戏 manifest，页面传了也忽略。`capacity` 为 1–8 的整数 |
| `join(joinCode)` | `RoomInfo` | 凭房间码加入并连上 MQTT |
| `current()` | `RoomInfo \| null` | 当前房间（不发网络请求） |
| `refresh()` | `RoomInfo` | 立即向服务端查询一次 |
| `activate()` | `RoomInfo` | 仅房主。开局，客户端随后每 10 秒自动发心跳（服务端租约 30 秒） |
| `kick(userId)` | `RoomInfo` | 仅房主 |
| `leave()` | `void` | 离开；房主调用即关房。之后 `current()` 为 `null` |
| `onRoomChange(cb)` | 取消函数 | `cb(RoomInfo \| null)`。客户端每 3 秒查询一次房间，内容变化或房间结束时回调 |
| `onConnectionChange(cb)` | 取消函数 | `cb(state)`，`state` 为 `connecting`、`connected`、`reconnecting`、`closed` |

同一时间一个游戏页只能在一个房间里；已在房间时再调 `create` / `join` 报 `ROOM_BUSY`。

补充约定：

- 不在房间时调 `leave()` 是无操作，不报错。
- 主动 `leave()` 后同样推送 `onRoomChange(null)` 和 `onConnectionChange("closed")`。
- `join` 到的房间 `gameId` 不是当前游戏时报 `ROOM_CONFLICT`，且不调用服务端离开接口（服务端对已在房间里的人会直接返回原房间，调离开可能关掉用户在别处的房间）。
- 服务端对 `activate`、`kick` 返回空内容时，客户端再查一次房间，保证返回 `RoomInfo`。
- 页面所在游戏不满足信任规则时，任何调用都报 `ROOM_FORBIDDEN`。

`RoomInfo`：

```ts
{
  id: string, joinCode: string, gameId: string, gameVersion: string,
  capacity: number, status: "waiting" | "active" | "paused" | "closed",
  hostUserId: string, hostEpoch: number, expiresAt: string,
  members: { userId: string, role: "host" | "player",
             status: "joined" | "left" | "kicked", joinedAt: string }[],
  self: { userId: string, role: "host" | "player" },
  roomSessionId: string   // `${id}:${hostEpoch}`
}
```

字段与服务端 `GET /rooms/:id` 相同，另加 `self` 和 `roomSessionId`。

### 1.2 消息

| 方法 | 谁能用 | 说明 |
|---|---|---|
| `publishEvent(type, payload)` | 房主 | 广播给全房间，返回 `messageId` |
| `publishPrivate(userId, type, payload)` | 房主 | 只发给某个成员，返回 `messageId` |
| `publishCommand(type, payload)` | 所有人 | 发给房主，返回 `messageId` |
| `requestSync(lastEventSeq)` | 所有人 | 等于 `publishCommand("sync.request", { lastEventSeq })` |
| `onEvent(cb)` / `onPrivate(cb)` | 所有人 | 收广播 / 收发给自己的私信 |
| `onCommand(cb)` | 房主 | 收玩家指令 |

回调参数 `ReceivedEnvelope`：

```ts
{ topic: string, topicUserId?: string, envelope: RoomEnvelope }
```

`topicUserId` 只在 `onCommand` 里出现，是发指令的成员（取自主题，不取自消息内容）。`RoomEnvelope` 见第 2.2 节。

- `type` 为 1–64 个字符的 `[A-Za-z0-9._-]`。
- `payload` 是可 JSON 序列化的值；整条消息序列化后超过 64 KiB 报 `ROOM_PAYLOAD_TOO_LARGE`。
- 未连接时发消息报 `ROOM_NOT_CONNECTED`，不排队。
- 非房主调用房主方法报 `ROOM_NOT_HOST`。
- 参数错误、未连接等**发送前**就报错的，不占用序号。消息已交给 MQTT 后才失败的（如等不到确认）仍占用序号：对方最多看到一个缺号并自动补发，不会因序号重复丢消息。

### 1.3 生命周期（客户端负责）

- 页面关闭、游戏退出、账号退出登录、客户端退出：客户端自动 `leave()`（房主即关房），停心跳，断开 MQTT。
- 断网：客户端自动重连 MQTT，凭据快过期（剩 2 分钟）时自动换新；状态经 `onConnectionChange` 通知页面。
- 被踢或房间关闭：`onRoomChange(null)`，随后 `onConnectionChange("closed")`。
- 设备输出不归房间管。游戏自己在 `onConnectionChange` 不为 `connected` 时停止输出；客户端退出游戏时照单机规则让设备归零。

## 2. 线上协议（两端实现必须一字不差）

### 2.1 连接

- 服务端：`api.undersilicon.cn` 的 `/rooms` 系列接口，带当前账号 Bearer token；MQTT 凭据由 `POST /rooms/:id/mqtt-token` 签发，`brokerUrl` 必须是 `wss:`，否则拒绝连接。
- MQTT 5 或 3.1.1（手机端 Dart `mqtt_client` 只支持 3.1.1，远程会话也一直用它连同一 broker；消息内容两端一致），`clean: true`，`clientId` / `username` / `password` 取自凭据。
- 遗嘱：`rooms/<房间>/presence/<自己>`，内容 `{"status":"offline"}`，QoS 1，retain。
- 连上后立即发 `{"status":"online"}` 到同一主题（QoS 1，retain）；正常关闭前发 `offline`。
- 订阅（QoS 1）：所有人 `rooms/<房间>/events`、`rooms/<房间>/private/<自己>`；房主另加 `rooms/<房间>/commands/+`。
- 凭据到期前 2 分钟用同一 `clientId` 申请新凭据并重连；失败按 5 秒、10 秒、30 秒重试。
- 只有 presence 主题允许 retain；其他消息一律 QoS 1、不 retain。

### 2.2 消息信封

每条 `events` / `private` / `commands` 消息的内容是一个 JSON 对象：

| 字段 | 类型 | 说明 |
|---|---|---|
| `protocolVersion` | `1` | 固定 |
| `roomSessionId` | 非空字符串 | `${房间ID}:${hostEpoch}` |
| `messageId` | 非空字符串 | 发送方生成的 UUID |
| `type` | 非空字符串 | 游戏自定义 |
| `senderConnectionEpoch` | 非空字符串 | 发送方的 UUID。每次 `create` / `join` 生成；MQTT 重连时可以沿用也可以换新 |
| `sequence` | 非负安全整数 | 按发送主题各自从 1 递增，在整个房间会话内连续，重连不归零 |
| `timestamp` | ISO 8601 字符串 | 发送时间。接收方按 `YYYY-MM-DDTHH:MM[:SS[.fff]]` 加 `Z` 或 `±HH:MM` 的格式校验，不接受其他写法 |
| `payload` | 任意 JSON | 必须存在（可为 `null`） |

### 2.3 接收规则（按顺序判断，任一不满足即丢弃）

1. 原始内容不超过 64 KiB，是合法 JSON，且符合 2.2 的字段要求。
2. `roomSessionId` 等于当前房间的 `roomSessionId`。
3. 主题属于当前房间，且是以下之一：`events`；`private/<自己>`；房主收到的 `commands/<某用户>`（用户段不含 `/`）。
4. `events`：按 `sequence` 判重，小于等于已收到的最大值即丢弃；比期望值大（中间缺号）时照常交付，同时自动发一次 `sync.request`，`lastEventSeq` 取期望值减 1。
5. `commands`：按「发送用户 + `senderConnectionEpoch`」分别判重，规则同上，但不发 `sync.request`。最多跟踪 256 个分组，超出时丢掉最久未用的。
6. 按「主题 + `messageId`」去重，最多记 256 条，超出时丢掉最早的。

通过后交给对应回调。`private` 不判序号。

## 3. 错误码

| code | 场景 |
|---|---|
| `ROOM_NOT_LOGGED_IN` | 客户端未登录账号 |
| `ROOM_UNAVAILABLE` | 房间服务连不上或超时 |
| `ROOM_NOT_FOUND` | 服务端 404 |
| `ROOM_FORBIDDEN` | 服务端 403（非成员、被踢后重进、非房主等） |
| `ROOM_CONFLICT` | 服务端 409（房间已关、已满、不能踢房主等） |
| `ROOM_BUSY` | 已在房间里又调 `create` / `join` |
| `ROOM_NOT_IN_ROOM` | 不在房间里调用需要房间的方法 |
| `ROOM_NOT_HOST` | 非房主调用房主方法 |
| `ROOM_NOT_CONNECTED` | MQTT 未连接时发消息 |
| `ROOM_INVALID_ARGUMENT` | 参数类型或格式不对 |
| `ROOM_PAYLOAD_TOO_LARGE` | 消息超过 64 KiB |

`Error.message` 带服务端原文或中文说明，只供显示，游戏逻辑只看 `code`。

## 4. 共用测试数据

`docs/guides/room-protocol-vectors.json` 是两端都要通过的用例，手机仓 `test/fixtures/room_protocol_vectors.json` 保留同内容副本。格式：

```json
{ "cases": [ {
  "name": "…",
  "self": { "roomId": "r1", "hostEpoch": 0, "userId": "u1", "role": "host" },
  "steps": [
    { "receive": { "topic": "rooms/r1/events", "payload": "<原始字符串>" },
      "expect": { "deliver": "event" | "private" | "command" | null,
                  "topicUserId": "u2", "syncRequest": 3 } },
    { "publish": { "kind": "event" | "private" | "command", "to": "u2",
                   "type": "x", "payload": {} },
      "expect": { "topic": "rooms/r1/events", "sequence": 1,
                  "qos": 1, "retain": false, "error": "ROOM_NOT_HOST" } }
  ] } ] }
```

`deliver: null` 表示应丢弃；`syncRequest` 表示应自动发出的 `lastEventSeq`，没有则不应发。测试用假 MQTT 连接驱动各自实现，逐步核对。
