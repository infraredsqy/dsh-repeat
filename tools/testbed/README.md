# testbed — 本地真 DSH 隔离测试台

用真实 DSH（版本钉死，不符即失败）headless 跑固定工具回合：模型与网关替换为本地确定性假模型/假网关（固定 seed、零抖动、只连回环地址），插件从 `npm pack` 产物经 `dsh plugin add` 安装（真实安装路径，不挂源码目录）。每次运行使用独立 DSH home、profile、用户目录与工作目录。故障只发生在网关/模型替身，假模型保持干净协议；健康场景直连假模型做 A/B。

入口与运行命令见 `../../REPRODUCE.md`，其余参数（A/B 臂、插件 tgz、DSH 目录、超时）见 `run.mjs` 头部注释。`--json` 把 summary 打到 stdout，人类日志走 stderr；默认产物落仓库 `.tmp/testbed/<时间戳>-<场景>/`，正式验证请用 `--out` 指到仓外目录。

## 场景

| 场景 | 注入 | 覆盖 |
|---|---|---|
| `healthy` | 无（A/B + 真实恢复 leg） | 健康回合静默、会话三路径校验、恢复 |
| `swallow-tool-call` | 首个含调用帧响应丢全部 tool_calls（finish 仍称 tool_calls） | 残缺续走来源 B 全链路 |
| `swallow-content` | 首个带正文 stop 响应丢全部正文 | 适配器内部重试吸收，插件零注入 |
| `truncate-content` | 正文只转发前 16 字符 | 截断步续走，原始输出保留 |
| `swallow-turn-end` | 丢含 `<<<TURN_END>>>` 的帧 | 残缺续走来源 A 全链路 |
| `filter-history-tool-calls` | 转发前删除带 tool_calls 的历史 assistant 消息 | 请求路径缺口，DSH 不可见 |
| `empty-tool-result-body` | 转发前清空 tool 消息正文 | 同上 |
| `transport-empty-stream` | 首个 agent 请求交付空流 | 适配器内部重试吸收 |
| `transport-connection-drop` | 交付 2 帧后断 socket | 适配器内部重试吸收 |
| `transport-retry-exhausted` | 每个 agent 请求 503 | 重试耗尽错误终止 |
| `duplicate-tool-call` | 同一调用复制多份追加交付 | 重复业务调用各执行一次、零恢复调用 |
| `failure-sequence` | 按请求序数编排多种故障 | 逐序数留痕与确定性重放 |
| `continue-budget-exhausted` | 每个含标记的收尾响应都丢标记帧 | 3 次 fallback 后错误终止、无第 4 次注入 |
| `duplicate-calls-not-counted` | 复制业务调用 + 丢标记 | 业务调用不计入 fallback 预算 |

详细剧本与断言以 `lib/scenarios.mjs` 为准。

## 输出与边界

`--out` 下每臂 `arm-<臂名>/`：`gateway/`（DSH 原始请求、实际转发请求、结构化 diff、模型原始/交付 SSE、`gw-requests.jsonl`）、`model/`、`session-*.jsonl`、`headless-events.jsonl`、`headless-stderr.log`、`tool-ledger-guard.log`（操作者审计）、`resume-*`（恢复 leg）、`summary.json`（断言逐条给出 pass/observed）。

- 请求路径故障只改写转发给模型的副本，DSH 无回程信号、不可判定。
- 适配器内部重试（空流、断流、吞正文）发生在插件 seam 下游，插件不可见。
- 隔离核查：对真实用户 home 的高危落点运行前后快照比对，任何变化即报 `isolation breach`。
