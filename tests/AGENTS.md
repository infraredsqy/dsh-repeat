# tests/ — 离线回归与对抗性测试

> 本文件是路牌，≤15 行（硬上限）。

- `regression.mjs` — 回归主套件（纯函数、原生配对、重放/待决卡片/看门狗、配置校验、审计加固）
- `session-legality.test.mjs` — 会话合法性：真实 vendored DSH 校验/恢复/分叉不变量
- `fallback-continue.test.mjs` — 残缺续走：三类残缺判定、回合预算、恢复工具与流式契约
- `settings.test.mjs` — 设置页与开关：volatile 投影面、`DGS_DISABLE` 优先、热更新、客户端模块
- `regression/` — `regression.mjs` 按场景拆出的子模块与共享基建
- `suite-home.mjs` — 套件级 home 隔离：防止离线测试把审计日志写进真实 `~/.dsh`
