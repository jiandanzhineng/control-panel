# 远程游戏（HostRuntime）测试环境与要点

## 双隔离 Electron 回归环境

- 被控端前端/后端/CDP `5303/5301/9224`（2026-10-07 起用 `9234`），主控端 `5304/5302/9225`。
- 测试房间服务 `8787`、本机 MQTT `1883`。
- 虚拟设备 `electron_qiya/electron_td01/electron_dianji/electron_lock` 在被控端 `POST /api/virtual-devices/batch` 创建。
- 隔离后端 `/api/dev-access` 设 `enabled=true` 仅供本机手测；它的状态会持久化到后端数据目录，开着跑后端测试会让 `bridgeAccessGuards`/`browserApiAccess` 两个套件失败，手测完务必 `{"enabled":false}` 关回。

## 虚拟设备下的检查路径

- TD01 `power`、电脉冲 `voltage/shock`、自动锁 `open` 的投影写入会收到 `projection.write-result`。
- 远程游戏房间 `gameId=remote-game`、容量 2，与设备投影房间分开。
- 停止快照应为 `ENDED/remote-stop`，设备均安全复位；结束后 `remote-game.active=false`、`game-runtime.active=false`。
- 撤销授权后主控命令返回 `CONTROL_NOT_AUTHORIZED`。

## 无头验证

- 无头 Chrome 需请求头 `x-control-panel-bridge-internal: 1` 才能加载桥脚本。
- 游戏页面可用 `--headless=new --virtual-time-budget=6000 --dump-dom` 实测渲染；`/api/game-runtime/sensor` 可注入气压触发边缘期。
- 隔离后端可用 `PORT=5391 BACKEND_DATA_DIR=.tmp/...` 启动。
- CDP 调游戏 iframe 时按 iframe 自己的 target（url 含 `5173/games/<id>`）连；Electron 内嵌游戏站 webview 的 CDP target type 是 `webview` 而非 `page`。
- 虚拟设备测压感类游戏（如 `surge-edging`）：属性值不变不触发 update 事件，注入压力须每步微变（如 10.0/10.1 交替、间隔约 110ms），双窗口检测（τ=500ms）需先铺 ≥10 个低位采样；命令记录接口 `GET/DELETE /api/virtual-devices/{id}/commands`。
- `GameCurrentView`（iframe 玩法运行页）只在挂载时构建一次 `iframeSrc` 且不监听后续 `route.query` 变化：仅改父页 query 不会重开游戏（单独刷新 iframe 仍加载旧地址），换参数需重新进入运行页或显式更新 iframe `src`。配置页 localStorage 键名在带 `meta.release` 时优先用 `gameConfig:release:["<id>","<releaseKey>"]`，仅无 `release` 且 `source=remote` 时才用 `gameConfig:remote:<id>`。

## 已知边界

- 所有上述验证都只用虚拟设备，不代表真实硬件输出。
- 手机锁屏后台能力未验证；PC HostRuntime 的时钟与生命周期接口可被移动端复用，但移动端前台服务另行实现。
