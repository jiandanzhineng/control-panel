# 游戏源码与双端内置

2026-12-20 起，所有游戏只在游戏仓 `jiandanzhineng/undersilicon-games`（本机 `E:\smart\project\undersilicon-games`）维护，经游戏站 https://game.undersilicon.cn/ 审核发布。PC（本仓）和手机（control_panel_mobile）仓库不再存放任何游戏源码、游戏核心或游戏逻辑测试。游戏不分平台，每款都要 PC 与手机都能玩。

## 客户端仓库里还剩什么

- `backend/games/` 只留 `.gitkeep`，`.gitignore` 忽略其余内容。发版 CI 在干净检出里跑 `python -B scripts/bundle_official_games.py --bundle`，从游戏站拉官方非测试稳定包（加社区白名单 `surge-edging`，作者 DK）填进这个目录，作为离线基线打进安装包和源码包。目录不存在时脚本会自动创建。
- 宿主不内置任何游戏核心。托管游戏（manifest `runtime: "host"`）必须在包里带 `game-core.js` 并引用 `/bridge-api/game-runtime-bridge.js`。
- 宿主契约测试只用 `backend/tests/fixtures/games/` 下的最小假游戏包（`host-fixture`、`breath-fixture`）。游戏玩法逻辑测试在游戏仓 `tests/`。

## 改游戏

1. 在游戏仓改代码并递增版本号，跑游戏仓测试；需要用真实 PC 宿主联调时：
   `PC_BACKEND_DIR=E:/smart/project/control-panel/backend npx jest`（在游戏仓根目录执行）。
2. 按 `docs/guides/GAME_REVIEW.md` 在游戏站发布。发游戏不触发客户端发版。
3. 客户端下次发版时 CI 自动带上新包；已装客户端从游戏库在线更新。

游戏需要新的原生设备协议、桥接 API、宿主能力或系统权限时，仍要先升级客户端，并在清单里填最低客户端版本。

## 最低客户端版本

清单（或站点条目）可以写 `minClientVersions: {"desktop": "x", "mobile": "y"}`。新客户端只要看到这个对象就按本端键判断，缺键视为不限，忽略旧的 `minClientVersion`；旧客户端只认 `minClientVersion`。需要同时拦住旧 PC 和旧手机时两个字段都填。

## 本地调试内置游戏

本地开发时 `backend/games/` 为空，游戏库会从游戏站目录显示并按需下载。需要离线基线时，可以把游戏仓 `games/<id>/` 复制到 `backend/games/<id>/`，或设 `BACKEND_GAMES_DIR` 指向游戏仓的 `games/`。这些文件不要提交。
