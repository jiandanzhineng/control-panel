# 被控端自动打开远程游戏画面（语音修复）方案

> 2026-12-21 · 来源：遥控车远程测试报告 `docs/test/rc-car-remote-2026-12-21.md`

## 问题

分离式游戏（遥控车等 `runtime: host`）远程玩时，逻辑跑在被控端后台，语音只在 `?runtime=host` 的页面里播。

- PC 被控端：远程连接页、远程条都没有看画面入口 → 没有 host 页面 → **语音完全不播**。
- 手机被控端：远程会话页有「查看画面」（attach + host 模式，能自动播音），但**开局后不会自动打开**，用户不点就没声。
- 主控端是 remote 模式页面，按设计不播语音（声音应在戴设备的人那边），不改。

## 目标

被控端在对方开局后**自动进入游戏画面**（只附着、不新开局），语音即可播放；中途退出后可从远程条/远程页再点「查看画面」回来；游戏结束自动退出。

## PC 改动（project/control-panel/frontend）

1. **触发源**：被控端（`role === 'owner'`）在会话 live 时，跟踪 `/api/game-runtime/status`（已有 stream/轮询，复用 `GameRuntimeView` 现有取法），条件 `active && source === 'remote'`。
   - 新建 `src/remote/remoteOwnerGame.ts`：纯函数 `shouldOpenOwnerGame(prev, next, handledKey)`，按「会话 id + 游戏 sessionId」只自动跳一次（用户手动退出后不反复拉回）。
2. **自动跳转**：在 `RemoteSessionBar.vue` 加 watch：满足条件且当前不在 `/plays/game/runtime` → `router.push('/plays/game/runtime')`。该页 `source="local"` 已是 host 模式，并用 status 的 `gamePath/release` 解析页面，不会新开局。
3. **手动入口**：
   - `RemoteSessionView.vue` 被控端卡片：游戏在跑时显示「查看画面」按钮。
   - `RemoteSessionBar.vue` 被控端占用文案旁加「查看画面」小按钮。
4. **结束处理**：远程游戏结束（status 变 inactive）且在 runtime 页 → 回 `/remote`；`GameRuntimeView` 在 attach 远程局时不写本地 activePlay 恢复记录（避免下次启动误“继续上局”）。
5. **不能误伤**：已有的主控端 preempt watch（`session.localPlay` → 跳 `/plays`）只对 operator 生效，确认 owner 不会被踢出。
6. **自动播放**：`electron/main.js` 加 `app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')`，确保无点击也能出声。
7. i18n：`remoteSession.viewGame` 等文案（zh/en 都加）。
8. 单测：`remoteOwnerGame.spec.ts` 覆盖首次跳转、只跳一次、新局再跳、operator 不触发、游戏结束。

## 手机改动（project/control_panel_mobile）

1. **自动打开**：在全局可见的位置（`remote_session_bar.dart` 或会话服务监听处）监听 `ownerRunningGame` 由 null→非 null（或 gameId 变化），自动执行现有 `_viewOwnerRunningGame` 逻辑（`/games/run` + `attachHosted: true`）。把该逻辑从 `remote_session_page.dart` 抽成共享函数（如 `openOwnerRunningGame(context, ref, occupancy)`），会话页按钮与自动打开共用。
   - 同一局只自动开一次；已在运行页不重复 push。
   - 本地缺该游戏时仍提示 `gamesRemoteNeedUpdate`，不崩。
2. **手动入口**：远程条被控端「对方正在运行《X》」旁加「查看画面」按钮。
3. **结束**：`ownerRunningGame` 变 null 时，attach 运行页自动退出（若现有逻辑已处理则确认即可）。
4. 测试：`flutter analyze` + 为「只开一次」判定加单测。

## 不改的

- 游戏包（rc-car 等）不动，无需升版本。
- 主控端行为、远程电压限幅、急停逻辑不动。

## 分工与验收

- 实现：命令行 claude + `deepseek-v4.1-flash`，PC、手机各一个任务，按上面清单逐条做，每次编辑 ≤50 行。
- 验收（我来）：
  1. 读 diff；PC `npm --prefix frontend test`、`vue-tsc`、`build`；手机 `flutter analyze`、`flutter test`。
  2. PC 双实例实测：A 开局 → B 自动进游戏页、语音有播放（检查 audio 元素/播放日志）；B 手动退出再点「查看画面」能回；游戏结束 B 自动退回。
  3. 手机被控端真机（adb `8KE0219322002549`）：PC 主控开局 → 手机自动进画面并出声。
  4. 出带截图的测试报告，Codex 审一轮，提交；PC 进 develop，手机走 PR。
