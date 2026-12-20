# 复现手册（REPRODUCE）

`@local/dsh-gateway-stabilizer` 的验证现场：clone 即可离线复跑全部测试，不依赖私有状态。

## 环境

- Node.js ≥ 18（离线套件）；`tools/testbed/` 的 `.zstd` 会话采集需 Node.js ≥ 22.15（内置 `zlib.zstdDecompressSync`）。依赖已 vendor 进 `node_modules/`，无需 `npm install`
- Windows / Linux / macOS 均可（纯 node 脚本）
- 测试以相对路径导入 `../plugin/index.js`，在仓库根目录执行

## 测试套件（期望全部通过）

```bash
node tests/regression.mjs            # 回归主套件（含纯函数、原生配对、重放/卡片/看门狗、配置校验），结尾 ALL GREEN
node tests/session-legality.test.mjs # 会话合法性：真实 vendored DSH 校验/恢复/分叉不变量
node tests/fallback-continue.test.mjs # 残缺续走：三类残缺判定、回合预算、恢复工具与流式契约
node tests/settings.test.mjs         # 设置页与开关：volatile 投影面、DGS_DISABLE 优先、双向热更新、客户端模块注册
```

`tests/regression/` 与 `tests/suite-home.mjs` 是套件基建（由常规套件导入，不单独运行）。

## 本地真 DSH 测试台

```bash
node tools/testbed/run.mjs --scenario healthy --json
node tools/testbed/run.mjs --scenario swallow-tool-call --json
node tools/testbed/run.mjs --scenario swallow-turn-end --json
node tools/testbed/run.mjs --scenario max-tokens-truncate --json
node tools/testbed/run.mjs --scenario continue-budget-exhausted --json
node tools/testbed/run.mjs --scenario duplicate-calls-not-counted --json
```

真实 DSH（版本钉死）headless + 本地确定性假模型/假网关，从 `npm pack` 产物安装插件，独立 DSH home/profile/用户目录/工作目录，只连 127.0.0.1；需要真实 DSH 全局安装与 pnpm。运行产物默认落 `.tmp/testbed/`，不进版本库。全部场景的权威列表、输出结构与边界见 `tools/testbed/README.md`。

## 可复现边界

以上测试全部确定性、离线。早期网关病态现场与误判复盘见 `docs/HISTORY-POSTMORTEM.md`（相关旧实现只在 Git 历史里）；当前设计口径见 `docs/CLEAN-VIEW-WATCHDOG.md`。

核心产物为 Agent 层插件 `plugin/`（静默过滤、在网观测、`TURN_END` 与 `turn_continue`），不修改 DSH 安装树。
