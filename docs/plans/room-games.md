# 联机游戏房间接口（双端）方案

状态：草案，待用户确认（2026-12-20）

## 目标

让联机游戏（第一个是斗地主 `doudizhu-room`）在 PC 和手机上用同一个游戏包运行，从游戏站发布、两端打包时自动内置，不按平台区分。

## 原则

1. **房间只是通信渠道。** 房间负责建房、加入和收发消息，不碰任何人的设备。
2. **设备只由本机游戏控制。** 惩罚和单机游戏一样，用本地配置的参数调用普通 `DeviceAPI`，不需要「对方授权」这一层。
3. **两端接口一致。** 游戏页看到的对象、方法和返回值在 PC 与手机上完全相同，差异只在客户端内部实现。

## 现状

| 部分 | 现状 | 结论 |
|---|---|---|
| 服务端房间 API（undersilicon-server `routes/rooms.ts`） | 建房、加入、查询、激活、心跳、MQTT 凭据、离开、踢人、关房，已上线 | 不改 |
| EMQX broker | WSS 8084，JWT 鉴权，ACL 默认拒绝，已投产 | 不改 |
| Room SDK 协议（手机仓 `packages/room-sdk`） | 房主权威：房主发 `events` 和 `private/<用户>`，玩家发 `commands/<用户>`；带序号、去重、补发 | 协议不改；SDK 改为两端各自实现 |
| 手机 `room_bridge.dart` | 把 `window.RoomAPI` 的 9 个方法转发到服务端，管心跳和离开；MQTT 连接在网页里由 SDK 建立 | 改为承接新接口，MQTT 连接移到原生层 |
| 手机 `room_action_*`（约 1600 行） | 跨端动作授权：开局确认、15 分钟有效、档位表；正式版档位表为空，调试版只有 0V | 删除 |
| PC `roomApiService.js` / `remoteGameService.js` | 远程会话已在用同一套房间服务和 MQTT | 复用请求层 |
| 斗地主惩罚（`punishment.ts`） | 依赖 `requestActionGrant` / `executeGrantedAction` | 改为本地执行 |

## 游戏页接口约定

### 1. 声明

游戏 manifest 的 `permissions` 含 `room` 即为联机游戏，不再需要 `device:room-action`。设备照常写在 `devices` 里，惩罚参数照常写在 `params` 里，由本地配置页设置。

### 2. 加载与实现

游戏页统一这样引用，两端客户端都提供这两个脚本：

```html
<script src="/bridge-api/device-api-bridge.js"></script>
<script src="/bridge-api/room-sdk.js"></script>
```

- Room SDK 随客户端内置，PC 和手机**各自维护一份实现**，只保证游戏页看到的接口一致：PC 可用后端现有 Node MQTT（`remoteGameService` 已在用），手机可用 Dart 原生 MQTT（`room_mqtt_connection.dart`）。`room-sdk.js` 只是把调用转给本端实现的薄桥接。
- 连接、凭据、心跳都在客户端内部完成，MQTT 用户名和密码不进入游戏页。
- 游戏包只含自己的代码，不再用 `../_shared/` 相对路径，可以单独上站。
- 客户端只给内置游戏和来自 `game.undersilicon.cn` 的游戏注入房间接口（沿用手机 `GameTrustPolicy` 的规则）。本地开发模式放行的外部页面不注入。

### 3. 房间管理 `UnderSiliconRoom`

| 方法 | 说明 |
|---|---|
| `createRoom({ capacity })` | 建房并以房主身份连接。`gameId` 和 `gameVersion` 由客户端按当前游戏 manifest 填写，页面不能指定 |
| `joinRoom(joinCode)` | 凭房间码加入并连接 |
| `getRoom()` | 当前房间的成员和状态 |
| `activate()` | 房主开局 |
| `kick(userId)` | 房主踢人 |
| `leave()` | 离开；房主调用即关房 |
| `onRoomChange(cb)` | 成员进出、房间关闭、被踢、连接状态变化 |

### 4. 消息收发

| 方法 | 谁能用 | 说明 |
|---|---|---|
| `publishEvent(type, payload)` | 房主 | 广播给全房间 |
| `publishPrivate(userId, type, payload)` | 房主 | 只发给某个玩家（如手牌） |
| `publishCommand(type, payload)` | 所有人 | 发给房主 |
| `onEvent` / `onPrivate` / `onCommand(cb)` | 按角色 | 收消息，回调参数与现有 SDK 的 `ReceivedEnvelope` 相同 |
| `requestSync(lastEventSeq)` | 所有人 | 断线后请求房主补发 |

方法名和语义沿用现有 SDK 的 `RoomClient`，斗地主改动很小。

### 4.1 两端必须一致的协议

各自实现的前提是线上协议一字不差，写成单独的协议说明 `docs/guides/ROOM_PROTOCOL.md`：

- 主题：`rooms/<房间>/events`、`private/<用户>`、`commands/<用户>`、`presence/<用户>`。
- 消息信封：`protocolVersion`、`roomSessionId`、`messageId`、`type`、`senderConnectionEpoch`、`sequence`、`timestamp`、`payload`。
- 序号、去重、缺号补发、QoS 1、只有 presence 可 retain。
- 接口返回值和错误码。

配一组共用测试数据（JSON：输入消息序列 → 期望交给游戏的消息），两端各自跑；另加 PC 与手机混合联调。

### 5. 生命周期（两端必须一致）

- 页面关闭、切走游戏或客户端退出：客户端调用 `leaveRoom`（房主调用 `closeRoom`），停心跳，再按单机游戏的规则让设备输出归零。
- 账号退出登录：同上。
- 断网：SDK 自己重连；客户端不额外处理房间，设备由游戏按下一节的规则停止输出。

## 本地惩罚规则

房主判定胜负，结果经房间传给每个玩家。每个玩家的游戏在本机决定是否惩罚、怎么惩罚：

1. **参数来自本地配置。** 电压、时长等是游戏 `params`，在本机配置页设置，房间消息里的任何数值都不用于设备输出。
2. **只认与自己有关的结果。** 结果里输家是自己，才执行。
3. **本地核对。** 游戏用本机收到的公开出牌记录核对结果是否成立；核对不过就不执行，并在页面提示。
4. **频率兜底。** 每局最多执行一次（按局 ID 去重）；两次惩罚之间有最短间隔（默认 10 秒，作为游戏参数可调）。
5. **掉线即停。** 与房间断开、离开房间、页面关闭时，立即让输出归零，不补执行断线期间的结果。
6. **其余限幅照旧。** 客户端已有的单机输出保护（如遥控和 agent 的限幅）对联机游戏同样生效。

这些规则写在游戏代码里（斗地主 `punishment.ts` 改写），以后的联机游戏照同样规则实现。客户端不再提供 `requestActionGrant` / `executeGrantedAction`。

## 实施步骤

| 步骤 | 仓库 | 内容 |
|---|---|---|
| 1 | 手机 | 按新接口提供 `/bridge-api/room-sdk.js`（连接和凭据放到原生层）；`createRoom` 改为客户端填 `gameId`；写协议说明和共用测试数据 |
| 2 | 手机 | 斗地主惩罚改为本地执行（上面 6 条）；manifest 新增电压、时长、最短间隔参数（现在 `params` 为空），去掉 `device:room-action`，版本升到 1.1.0 |
| 3 | 手机 | 删除 `room_action_*` 授权代码和对应页面、测试 |
| 4 | PC | 按同一接口自己实现 `/bridge-api/room-sdk.js`：后端复用 `roomApiService.js` 和 Node MQTT，带当前账号凭据；按上面的信任规则注入；跑共用测试数据 |
| 5 | PC | 生命周期：退出游戏、退出登录、关闭客户端时离开房间并停心跳 |
| 6 | 双端 | 联调：PC+手机+手机、PC+PC+手机 三人局，覆盖断线、后台、重进、踢人、关房 |
| 7 | 游戏站 | 斗地主作为官方游戏首发（`stage --new-official`），两端打包自动内置；手机仓删掉内置副本 |

步骤 1–3 与步骤 4–5 可以并行；步骤 6 之后才做 7。

## 共用测试

- 新增一份「房间接口契约测试」：用假服务端和共用测试数据，逐条调用 `UnderSiliconRoom` 的方法，断言返回值、错误码、收到的消息和生命周期行为。两端都跑这份用例（PC 用 Node，手机用 Flutter）。
- 斗地主自带的规则、惩罚测试改写后两端共用。

## 待确认

1. 惩罚最短间隔默认 10 秒是否合适，或者改成「每局一次」就够了。
2. 本地核对结果（规则 3）对斗地主可行；以后的联机游戏未必都能核对，是否作为「尽量做」而不是硬性要求。
3. Room SDK 已定为两端各自实现、接口统一（见「加载与实现」）。
