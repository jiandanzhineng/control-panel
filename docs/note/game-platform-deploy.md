# 游戏平台生产部署

## 服务

- API `https://game-api.undersilicon.cn`，服务器 `47.242.37.88`。
- systemd 服务 `game-platform` 仅监听 `127.0.0.1:8787`；程序 `/opt/game-platform/current/game-platform`；配置 `/etc/game-platform/game-platform.env`；SQLite `/var/lib/game-platform/game-platform.db`；Nginx `/etc/nginx/conf.d/game-api.undersilicon.cn.conf`。日志 `journalctl -u game-platform`。
- 查投稿/待审（只读，不用登录审核后台）：`ssh -i ~/.ssh/id_rsa root@47.242.37.88` 后
  `sqlite3 -header -column /var/lib/game-platform/game-platform.db "SELECT id,author_name,title,status,datetime(created_at,'unixepoch','localtime') FROM submissions ORDER BY created_at DESC LIMIT 20;"`。
  审核后台「投稿审核」只列 `status='pending'`；`POST /api/submissions` 一落库就有行，所以没行=没人开始投稿。真实投稿尝试也可在 `/var/log/nginx/access.log` 里 grep `POST /api/submissions`。

## 发版与回滚

- Linux 构建：`CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath`，scp 到 `/opt/game-platform/releases/<时间戳>`，`ln -sfn` 切 current，`systemctl restart game-platform`。
- 2026-10-06 发版：`releases/20261006-155439`；回滚点 `releases/20260917-164315`（新表/新列向后兼容，旧程序不读）；发版前备份 `game-platform.db.bak.20261006-155439-pre-creator-payout`。
- 2026-12-20 发版：`releases/20261220-new-official-f5287b2`（PR #41，本机审核 `stage --new-official`）；回滚点 `releases/20261215-catalog-4a31dea`；备份 `game-platform.db.bak.20261220-new-official-f5287b2`。同日用它首发官方 `reading-game` 1.1.10、`vocab-game` 1.3.1。
- 2026-12-21 发版：`releases/20261221-community-update-108109b`（PR #47，`stage --community-update` 管理员代更社区游戏）；回滚点 `releases/20261220-new-official-f5287b2`；备份 `game-platform.db.bak.20261221-community-update-108109b`。同日用它代发 DK 的 `surge-edging` 1.4.6（署名与归属仍为 DK），并首发官方 `breath-tide` 1.2.1，更新 `reading-game` 1.1.11、`device-control` 1.0.6、`doudizhu-room` 1.1.1。
- 生产程序不带 `--help`，直接执行会以默认配置在 cwd 建 `data/` 并尝试监听 8787，别在服务器上裸跑。
- 首次投产必须在发布新游戏前调用一次 `/api/admin/registry/import`。生产 `GAME_PLATFORM_EXISTING_REGISTRY_URL` 用 `https://game.undersilicon.com/registry.json`；2026-09-05 已完成导入并在 QA 下架后恢复原 8 个游戏，备份后缀 `.bak.20260905-registry-restore`。
- 重建 registry：`game-platform rebuild-registry`（加载 `/etc/game-platform/game-platform.env`）。

## OSS 与缓存

- 公开 bucket `ezs-games`；待审 bucket `ezs-game-submissions` 为 private，只允许 `https://game.undersilicon.cn` POST，`submissions/` 180 天清理（2026-10-06 由 7 天改为 180 天，曾因此丢掉 2 条待审投稿源包）。
- ESA 站点 `undersilicon.cn` 的既有 API/admin 缓存规则已补 `no_cache`，全局 CORS 规则排除 `game-api.undersilicon.cn`。
- ESA 缓存规则 `506125495674880` 只匹配 `game.undersilicon.cn/registry.json`，浏览器与边缘均 `no_cache`、`bypass_all`；玩法页面和不可变资源用自动缓存。默认 registry 已验证为 `DYNAMIC`。
- 公开 `registry.json` 的社区游戏带 `authorName`（投稿署名）；介绍页读该字段，缺署名且非 builtin 才显示未知作者。
- 待审源包会过期：`ezs-game-submissions` 里的 `submissions/<id>/source.zip` 会被生命周期清掉（2026-09-21 的 pending 稿即如此，2026-10-25 查为 NoSuchKey，无法再审核）。查源包是否存在：对 `ezs-game-submissions` 做 HEAD `submissions/<id>/source.zip`。
- 2026-11-08 清理：作者 `01KX3D9EPHFZPKSJ4P1KBJY66S`（1604908432@qq.com，未绑手机）的 1 条 pending + 8 条 draft 已从 DB 删除；这批源包早已被生命周期清掉，OSS 只剩已发布的 `sub_1a1b94c341415fc3ece8000ffba712aa`。同账号 9-20 的投稿即 10-14 上线的 `pressure-edging-v2-calib` 2.3.9。删除前备份 `/var/lib/game-platform/game-platform.db.bak.20261108-submission-cleanup`。

## 工具链

- 项目最低 Go 版本由 `game-platform/go.mod` 固定为 `1.27.5`，Docker 构建镜像同步固定补丁版本。Windows 的 `C:\Program Files\Go\bin\go.exe` 允许 `GOTOOLCHAIN=auto`，在模块目录运行时自动选择满足要求的工具链；用 `go version` / `go env GOROOT` 核对，不能只检查仓库根目录的全局版本。
- Go 检查在 `.github/workflows/check-game-platform.yml`：按 go.mod 安装工具链，执行模块校验、测试、vet、govulncheck 和 Linux 静态构建。部署前用相同工具链运行这些检查，再以 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=true -ldflags="-s -w"` 生成二进制。
- 原生 systemd 部署同样需要使用上述补丁工具链，不能只改 Dockerfile。切换后检查 `/proc/<MainPID>/exe` 的 Go build info、构建提交与上传文件 SHA256；保留旧 release 和 SQLite `.backup`，健康检查失败立即切回旧 release。
- BrowserOS neo 走系统代理 `127.0.0.1:7990` 时，Windows `ProxyOverride` 需含 `*.undersilicon.cn`，否则 game API 请求可能断连。

## 已知坑

- 审核权限以 `/api/auth/me` 的 role 为准，导航昵称 admin 不表示管理员。
- 2026-10-14 qi 投稿 `sub_1a1b94c341415fc3ece8000ffba712aa` 上线 `pressure-edging-v2-calib` 2.3.9，资源目录 `games/pressure-edging-v2-calib/2.3.9-edf56292/`，正式包 SHA256 `edf562923213d13d481d82e3c1dbafbf1f7dfd4b8a06c024df27dd2124b5969e`（未做真机测试）。
