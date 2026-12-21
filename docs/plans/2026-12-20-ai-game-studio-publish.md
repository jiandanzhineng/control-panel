# AI 游戏工坊：改用正式接口、导出与发布到游戏站（PC + 手机）

日期：2026-12-20。用户决定：
- 工坊生成的游戏直接使用游戏站正式 DeviceAPI 写法，不再用工坊私有接口。
- 增加导出和「发布到游戏站」。
- 手机端做与 PC 同等的完整工坊。
- 两端完成后都发测试版。

## 1. 工坊游戏格式 v2（两端共用的约定）

单个 HTML 文件，满足游戏站投稿规则（`game-platform/archive.go`），打包时放在 ZIP 根目录的 `index.html`。

- `<head>` 内引入正式桥：`<script src="/bridge-api/device-api-bridge.js"></script>`。这是唯一允许的外部脚本，路径必须完全一致。
- 内联清单 `<script id="game-manifest" type="application/json">`，字段如下：
  - `title`（必填）
  - `description`（一句话玩法）
  - `howTo`（可选，玩法步骤）
  - `devices[]`：`{ "id", "label", "capabilities": ["<能力>"], "required": true|false }`
  - `params[]`（可选，遵循正式 schema：number/string/boolean/enum，带 default）
  - `id` 和 `version` 由模型省略，导出或发布时由工坊填写（见第 3 节）。
- 设备能力只用以下几种：
  - 输入：`buttonInput`、`heartRate`、`sphincterPressure`、`tiptoePressure`、`distance`、`weight`
  - 输出：`strength`、`shock`
  - 型号与能力的对应关系以设备注册表为准，可以加 `model` 字段，沿用现有的型号映射逻辑。
- 游戏代码只能使用正式 DeviceAPI 的以下子集：
  - `await DeviceAPI.ready`
  - `const d = DeviceAPI.device(id)`
  - `d.invoke('strength','set',{value:0~255})`、`d.invoke('strength','stop')`
  - `d.invoke('shock','start',{voltage:0~100})`、`d.invoke('shock','stop')`
  - `d.onValue(cap, value => {})`；`await d.readValue(cap)`，返回数组（与正式运行时一致，取 `[0]`）
  - `d.isMapped()`（`required:false` 的设备先判断再用）
  - `DeviceAPI.params`、`DeviceAPI.log(level,msg)`
- strength 输出保持到调用 stop 为止。shock 与正式运行时一致：每次 start 后最多持续 10 秒（以最后一次 start 计时）自动停止，要持续电击须在 10 秒内再次 start。游戏需要定时停止时自己用 setTimeout。宿主在游戏结束、停止、离开页面、断连时强制停止全部输出。

### 1.1 与正式运行时逐条对齐（2026-12-20 审核后补充）

- 按键 `buttonInput` 没有数值，只有事件：`d.on('buttonInput','pushDown',cb)`（按下）、`'pushUp'`（松开）、`'pressed'`（单击）。不要对按键使用 onValue/readValue。工坊的模拟和真机都按这三个事件派发。
- 连续数值（heartRate、压力、distance、weight）用 onValue/readValue，按 capability 区分订阅；onValue 回调 `(value, oldValue, physicalId)`，readValue 返回数组。
- 未映射的可选设备调用 invoke 时不抛错，返回 null（与正式运行时一致）。
- shock 的 start 要显式传 voltage（缺省按 24 处理）。工坊真机走自由控制台的保护档，实际电压上限为 36，界面显示实际下发的电压。
- 正式桥标签必须是可执行的 `<script src="/bridge-api/device-api-bridge.js"></script>`，且放在 game-manifest 之后。注释和 template 里的标签不算。
- 发布弹窗里改的标题和简介写进上传包的 manifest。
- 同一版本的投稿失败后重试：沿用上次的投稿记录续传，不重复建投稿；该版本已在审核中时提示，不再重复提交。
- 仍然禁止：其他外部资源、联网、跳转、存储、弹窗、访问父页面、动态执行代码。
- 需求澄清环节（questions 代码块）保持不变。

## 2. 工坊内试玩

- 试玩时宿主先去掉 `/bridge-api/device-api-bridge.js` 这一行，再注入自己实现的同名接口：
  - 模拟模式：输出显示在模拟设备面板上（strength 显示为百分比 = value/255，shock 显示电压）。
  - 真实设备模式：映射到已选的真实设备。
- 「强度上限」按百分比作用于两种输出：strength 的上限是 255×上限%，shock 的上限是 100×上限%。
- 真机输出持续到 stop。底层通道有时长限制时，宿主在会话存活期间自动续期，保证游戏感受不到这个限制。
- 旧版本（没有引入正式桥的工坊游戏）照旧用旧接口试玩，但不能导出游戏包或发布，界面提示「这版用的是旧接口，请让 AI 更新到新接口后再发布」。

## 3. 导出

「作品操作」里有两项：
- 「导出游戏包（ZIP）」：生成可投稿的正式包，ZIP 根目录只有 `index.html`。清单在原有基础上补全：
  - `id = 作品的 gameId`。gameId 在首次导出或发布时生成，格式为 `studio-` 加 8 位小写 hex，存进作品后不再变化。
  - `version = 1.0.<工坊版本号>`
  - `devices[].required` 缺省时补 `true`
  - `description` 缺省时用标题
- 「导出工坊存档（.usgame）」：保留现有格式，用于再导入。

## 4. 发布到游戏站

- 入口：试玩区标题栏的「发布」按钮，没有选中版本时禁用。
- 需要账号中心登录，令牌取自 `undersilicon_api_token`（PC 存在 localStorage，手机存在 TokenStore）。未登录时提示并跳转登录。
- 弹窗字段：标题、简介、作者名，都可修改。提示文字：「提交后由游戏站人工审核，通过后上线」。
- 接口（不带 Origin 头，从 PC 主进程或手机原生 HTTP 发出）：
  1. `POST {api}/api/submissions`，`Authorization: Bearer <token>`，body 为 `{authorName,title,description,kind:"zip",gitUrl:""}`，返回 `{submission, upload}`。
  2. 上传：`upload.mode === "oss-form"` 时，向 `upload.action` multipart POST，先放 `upload.fields`，再放 `file`。`mode === "local"` 时，POST `{api}/api/submissions/{id}/local-upload`，multipart 的 file 字段带令牌。
  3. `POST {api}/api/submissions/{id}/complete`，body 为 `{}`。
- `api` 默认 `https://game-api.undersilicon.cn`，可以用环境变量或调试配置覆盖为本地 `http://127.0.0.1:8787`。
- 成功后在作品上记录 `publishes[] = {version, gameVersion, submissionId, status, at}`，提示「已提交审核」，并给出「查看投稿进度」链接：`https://game.undersilicon.cn/author.html`。
- 服务端的中文或英文错误原样展示。常见错误：版本号不大于已发布版本、id 被他人占用、未登录或令牌失效。

## 5. 分端实现位置

- PC：`E:\smart\project\worktrees\control-panel-pc-ai-game-studio`，分支 `feat/pc-ai-game-studio`。
- 手机：`E:\smart\project\worktrees\control_panel_mobile-ai-game-studio`，分支 `feat/ai-game-studio`，从 `upstream/master` 拉出。
- 手机端的提示词文本与 PC 的 `electron/game-studio/game.js` 保持一致。改动时两边同步。
- 「用户的设备」段（2026-12-21）：发给模型时，系统提示 = 主提示词 + 空行 + 设备段，主提示词正文不变。两端文案逐字一致：PC 在 `electron/game-studio/devices.js` 的 `deviceContext`，手机在 `studio_prompt.dart` 的 `studioDeviceContext`。
  - 每台一行：`- 「名称」：型号 X（中文型号名），已连接/未连接，功能：压力 sphincterPressure、电机 strength`，没有工坊能力时写「工坊暂不支持它的功能」；没有设备时写「用户的设备：用户还没有添加设备，可以做纯屏幕游戏，或按上面的型号表设计。」
  - 名称清洗相同：控制字符、反引号、引号、「」{}<>[] 换成空格，合并空白，超过 24 个字符截断加 …；名称为空用型号中文名（PC 上名称只是型号或 id 时也算空）。
  - 只列工坊能力：输入看设备上报能力，strength/shock 看能否驱动对应输出通道（与试玩选设备同一逻辑）。
  - PC 数据来源：自由控制台的本机设备列表（`freeConsole.list()`，含已保存未连接的），已排除虚拟设备、远程/投影来的设备和非本机连接。取列表失败时不加设备段，不影响对话。
  - 对话输入框上方提示「AI 会参考你的设备：A、B」，无设备时「还没添加设备」。

## 6. 模型服务与免费额度（2026-12-21）

- 与手机端 `c61d596`、`137c8a9` 同步。「用 AI 做游戏」提供免费、Tako、DeepSeek、自定义四个选项。首次使用或清除配置后默认免费；配置损坏或读取失败时需重新选择，不自动转发对话。
- 免费模式固定请求 `https://mqtt.undersilicon.cn:8790/v1/game-studio/chat/completions`，模型为 `deepseek-v4.1-flash`（旧客户端发 `deepseek-v4-flash` 由中转兼容转发）；免费、Tako、DeepSeek 预设默认模型均为 `deepseek-v4.1-flash`。渲染进程在发送时从账号登录状态读取令牌，仅随本次请求传入主进程，工坊不写入配置、作品或诊断日志。
- 账号令牌不与个人 API 地址混用。切回免费时保留原地址、模型和加密密钥；切换服务或修改自定义地址时清空临时输入的密钥。发送前检查全部消息（含历史对话和当前源码），发现登录令牌或已保存的个人密钥就拦截。
- 免费服务返回 401 时引导重新登录（`AUTH_REQUIRED`）；429 且 `x-studio-limit: global` 时提示额度用完、改用个人 API（`FREE_QUOTA`），其他 429 提示稍后再试（`BUSY`）；5xx 提示服务暂不可用（`FREE_UNAVAILABLE`）。
