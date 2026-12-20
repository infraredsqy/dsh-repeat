# 历史复盘：从网关抖动到单一模式收敛

本文记录 **2026-12-01 至 `v3.7.0`** 的关键故障原因与方案演进，供后续维护者排查类似问题时参考。

## 摘要

上游中转网关确实存在重投、断流和丢块问题，但 **2026-12-07 的会话长时间卡死** 以及后续一系列“全量工具结果丢失”的误报，均由早期插件自身的实现错误引发。最终仓库移除了回执注入、DSH 本体热补丁、`createGuard` 启发式去重和多档模式开关，收敛为单一模式。

## 时间线

### 1. 网关异常与早期回执方案（2026-12-01，DSH `0.2.2`）

- 某内部中转网关（`anthropic-messages` / `openai-completions` 路由）出现以下症状：同一 assistant completion 在 2–10 秒后重投、流中途断开、工具调用或结果正文丢失、偶发 503/限流。
- 早期方案 `tool-ledger-guard`（`v2.0` → `v2.1.1`）在每轮消息中注入 `user` 角色的结算回执，提示模型核对上次工具调用状态。

### 2. 回执注入引发会话卡死（2026-12-07）

- 会话出现约 70 分钟无法继续的阻塞。`04b9e5e` 历史中的 `docs/WEDGE-CASE-20261207.md` 记录了对照结论：移除插件回执注入后阻塞消失。
- 直接原因：`v2.1.1` 将独立的 `user` 回执消息插在了 `assistant(tool_use)` 与 `tool(result)` 之间，触发了 `dsh-llm-deepseek` 的配对校验异常（`throw LlmError('DeepSeek Messages tool calls need immediate results', 'INVALID_REQUEST')`）。
- 核验说明：早期注释中反复提到的“DSH 失败路径会剥离历史工具结果”在 DSH `0.3.0-rc.3` 中并不存在；实际行为是直接以 `turn/end { kind: 'error' }` 结束本回合。

### 3. 本地热补丁绕路（2026-12-07）

- 为缓解上述配对报错，早期工作流直接修改了 `npx` 缓存中的 `dsh-llm-deepseek/lib/index.js`（将两处 `throw LlmError` 改为写入占位 `tool_result`），并引入了 `skill/dsh-pairing-hotfix/` 与 `apply-hotfix.mjs` 维护该热补丁。
- 该热补丁方案后续已在 `b648e40` 移除，改为保持 DSH 本体不被修改。

### 4. `decision.messages` 口径误判与冗余护栏（2026-12-08 ~ 12-09）

1. 在 `v2.1.0` 中，回执对账基准被切换为 `agent/pre-step` 的 `decision.messages`，被误认为是即将发出的完整历史数组。
2. 实际上在 DSH `0.3.0` 中，`decision.messages` 仅包含本轮 inbox 增量。拿完整会话事件流与之做差集，导致所有历史工具结果都被误判为“缺失”。
3. 基于这一错误观测，后续又规划了“账本回捞桥”（`globalThis.__dshWireResultRecovery`、`hotfix-probe.js`、`coveredByHotfix`），但仓库中的 `apply-hotfix.mjs` 停留在 `v1.1`，并未真正接入该接口。
4. 同期加入的 `createGuard`（基于字符 bigram 相似度拦截 `create_goal` 等工具）在日志复核中也被证实冗余：DSH 原生已通过 `already-exists` 与 `stale-revision` 拦截了重复状态变更。

### 5. 收敛至单一模式（2026-12-17 起）

- 上游 `d962b4c`（`v3.1.0`）修复了 `decision.messages` 增量误报。
- 当前分支进一步简化实现：
  - **`v3.2.0`**：移除向 `decision.messages` 写入 `tool`-role 修复消息的非法注入，看门狗改为纯操作者侧日志。
  - **`v3.6.1`**：将看门狗对照基准移至最终请求的 `llm/stream` `options.messages`。
  - **`b648e40` / `92d575f`**：移除 `skill/dsh-pairing-hotfix/`、`hotfix-probe.js`、`__dshWireResultRecovery`、`coveredByHotfix`。
  - **`v3.7.0`**：移除 `v3Mode` 多档开关、废弃环境变量、宣告尾检查、流沉默采样器、`createGuard*`、旧回执拼接代码及对应的过时测试，收敛为单一模式。

## 关键经验

1. **先做对照隔离**：遇到大面积缺失或阻塞时，优先使用 `DGS_DISABLE=1` 做启停 A/B，确认问题来自上游网关还是插件自身，再决定是否加护栏。
2. **使用正确的观测面**：`agent/pre-step` 的 `decision.messages` 是 inbox 增量，不是完整历史；判定模型实际看到的上下文必须以 `llm/stream` 的 `options.messages` 为准。
3. **保持模型视角干净**：插件只保留两项职责——静默滤嘴与操作者侧看门狗、`<<<TURN_END>>>` 协议与 `turn_continue` 兜底；避免向模型上下文注入回执复读或故障诊断指令。

> 历史代码与旧案卷可在 Git 历史中查阅（例如 `04b9e5e`、`d962b4c`、`35e2088`）。按仓库规范，不建 `archive/` 目录。
