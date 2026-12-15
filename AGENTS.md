如需更新版本号 请参考 docs/agent/update.md
临时文件 放到 tmp 文件夹中（各项目统一用 tmp，不用 .tmp）

# 项目架构

主要是PC客户端
play-registry 是游戏网站
查游戏站投稿、取包、审核或发布时，先读 `docs/guides/GAME_REVIEW.md`。已授权运维机用 `python game-platform/tools/review.py pending`，不需要浏览器管理员会话；写操作必须有用户明确授权。

# 调试必读
1. docs\guides\ELECTRON_DEBUG.md 

# 其他
记忆（ADR / user-config / note）规则见 E:\smart\AGENTS.md。
开发完要测试
测试完成后要进行commit
回复用户用中文 要简洁明了 如果用户没问 不要说太多代码细节
如果游戏有修改 要改版本号
