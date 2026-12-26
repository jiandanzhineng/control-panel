# 配置页参数「试一下」与实时读数（PC + 手机）

用户反馈：设好「TD01最大强度」后不知道实际多强，希望开局前能点一下试试。扩展到电击强度和传感器阈值。

## manifest 字段 `test`（参数级，可选，由 undersilicon-games 声明）

| kind | 格式 | 客户端行为 |
|---|---|---|
| hold | `{kind:'hold', device}` | 按住按钮：对角色 `device` 映射的所有设备 `strength.set {value: 当前输入值}`；松手、3 秒超时、离开页面、页面隐藏时 `strength.set {value:0}`（或 `strength.stop`） |
| pulse | `{kind:'pulse', device, durationKey, durationUnit:'s'\|'ms', unsafeKey?}` | 点一下：`shock.start {voltage: 当前值}`，`min(时长参数当前值, 2 秒)` 后 `shock.stop`；离开页面立即 stop |
| live | `{kind:'live', device, value, unit, fill, compare}` | 参数下方显示「当前 X unit」；compare=true 且当前值 ≥ 输入值时变色；fill=true 时显示「用当前值」按钮，把当前读数按 min/max/step 规整后填入 |

`value` 是 DeviceAPI 值名，客户端映射到设备属性：sphincterPressure→pressure(kPa)、tiptoePressure→pressure1、heartRate→heart_rate(bpm)、weight→weight(g)、distance→按各端现有能力映射。映射不到就不显示。可选 `scale`：显示值 = 原始读数 × scale（如 QTZ distance 原始 mm，`scale:0.1` 显示 cm），比较和「用当前值」都用换算后的值。

## 共用规则

- 控件只在：参数有 `test`、角色已映射且至少一台已连接的本地设备时可用；否则置灰并提示「请先连接设备」。
- 不对远程会话中别人的设备开放（远程设备/远程模式下不显示 hold、pulse；live 也不显示）。
- 游戏运行中不可用。
- pulse 安全：
  - 两次测试间隔 ≥1 秒（冷却期间按钮置灰）。
  - 电压 > 30V：若 `unsafeKey` 存在且其当前值为 false，拦截并提示「需先开启允许超过30V」；否则本页面首次弹一次确认，之后不再弹。
  - 设备处于保护档（手机端 `safe==1` 等现有保护逻辑）时，按开局时同样的保护规则限幅，不绕过。
- 下发失败给出简短提示，不抛异常。
- live 订阅只在页面可见期间进行，离开页面取消订阅。
- 文案走 i18n（中英）：试一下 / 按住试 / 放一次 / 用当前值 / 当前 / 请先连接设备 / 超过 30V 确认。

## 分工

- 游戏仓库：给各游戏参数加 `test`，递增版本号。
- PC：`frontend/src/views/PlayConfigView.vue`（基础、高级两处模板），逻辑抽到 `src/utils` 或 `src/play` 纯函数并写 node:test；设备走 `api/devices.ts` 的 `invokeCapability`，读数走 `/api/devices/:id/monitor-stream`。
- 手机：`game_config_page.dart` `_buildParam` 下方加控件，`GameParamDef` 解析 `test`（fromJson/toJson/copyWith）；控制走 `gameDeviceResolverProvider` + `DeviceTypeRegistry.invokeCapability`（覆盖 Mock 设备），读数走 `deviceManagerProvider` 的 `reportedValues` 或 handle 的 `propChanges`。
