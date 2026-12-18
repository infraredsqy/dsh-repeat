# tests/ — 离线回归与对抗性测试

> 本文件是路牌，≤15 行（硬上限）。

- `regression.mjs`、`pairing-safety.test.mjs`、`c41-pairing-safety.mjs`、`hotfix-verify.test.mjs`、`session-legality.test.mjs` — 五套常规回归（运行方式见根 REPRODUCE.md）
- `declaration-lint.test.mjs` — 宣告尾检查用例
- `repro_demo.mjs` — 病灶 A/B 演示；`calibration_check.mjs` — 相似度标定
- `debug-*.mjs` — 一次性调试探针，不属常规回归
