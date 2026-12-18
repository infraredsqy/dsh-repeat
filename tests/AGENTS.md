# tests/ — 离线回归与对抗性测试

> 本文件是路牌，≤15 行（硬上限）。

- `regression.mjs`、`pairing-safety.test.mjs`、`c41-pairing-safety.mjs`、`hotfix-verify.test.mjs`、`session-legality.test.mjs`、`fallback-continue.test.mjs` — 六套常规回归（运行方式见根 REPRODUCE.md）
- `regression/` — regression.mjs 按场景拆出的套件子模块（共享测试基建 + 场景组），由 regression.mjs 按序加载
- `declaration-lint.test.mjs` — 宣告尾检查用例
- `suite-home.mjs` — 套件级 home 隔离：导入即把 USERPROFILE/HOME 重定向到一次性临时 home，杜绝离线套件把 guard 审计写进真实 `~/.dsh`
- `repro_demo.mjs` — 病灶 A/B 演示；`calibration_check.mjs` — 相似度标定
- `debug-*.mjs` — 一次性调试探针，不属常规回归
