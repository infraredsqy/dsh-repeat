# testbed — 本地真 DSH 测试台（健康回合 A/B + 网关故障剧本）

真实 DSH（版本钉死，不符即明确失败）headless 跑一个固定工具回合：模型与网关
替换为本目录的确定性假模型/假网关（固定 seed、零抖动、只监听回环地址），插件从
`npm pack` 打包产物经 `dsh plugin add` 安装（真实安装路径，不挂源码目录）。
健康场景 DSH 直连假模型做 A/B；故障场景在 DSH 与假模型之间插入 `fake-gateway.mjs`
做确定性故障注入（两端留痕），插件装在启用臂上按实测记录基线。

## 运行

```bash
node tools/testbed/run.mjs --scenario healthy --json        # A/B 回归基线
node tools/testbed/run.mjs --scenario <场景名> --json        # 网关故障剧本
```

- 唯一入口；场景名见下表。`--json` 把 summary 打到 stdout（人类日志走 stderr）。
- 退出码口径：healthy = 测试台自身运行成功（版本通过、两臂安装与回合完成、
  产物齐全），A/B 观察差异是数据不影响退出码；故障场景 = 基础设施完整且全部
  三证据断言与实测基线一致（断言失败 = 行为相对基线漂移的信号，非测试台故障）。
- `--arms enabled,disabled` 仅 healthy 有意义（`prefix` 为可选阳性对照臂，配合
  `--plugin-tgz <旧版打包产物>`）；故障场景固定单臂 `enabled`。
- `--out <dir>` 指定运行产物根目录；默认仓库 `.tmp/testbed/<时间戳>-<场景>/`，
  不进版本库。正式验证请把 `--out` 指到节点 `temp/`。
- `--dsh <dir>` 覆盖 DSH 安装位置；`--timeout-ms` 为单臂 headless 安全上限
  （卡死即 kill 并记录超时；场景自带更紧的默认值）。

## 场景列表

| `--scenario` | 故障注入（全部确定性，只发生在网关/模型替身） | 断言口径（三证据各至少一条） |
|---|---|---|
| `healthy` | 无（DSH 直连假模型，插件启用/停用 A/B） | 两臂完成、会话闭环、隔离干净；回执/差异是数据 |
| `swallow-tool-call` | `drop-tool-calls`：首个含工具调用帧的响应丢全部 tool_calls 帧，`finish=tool_calls` 保留 | 网关两端留痕（raw 有调用帧→delivered 无）；会话零 tool/call；进程零错误零重试、completed、答复为空 |
| `swallow-content` | `drop-content`：首个「有正文且 finish=stop」的响应丢全部正文帧 | 两端留痕（正文 194→0）；DSH 静默重试一次恢复完整正文；进程零错误 |
| `truncate-content` | `truncate-content --truncate-chars 16`：正文只转发前 16 字符 | 交付正文是原始正文的无空隙前缀且严格更短；DSH 答复恰等于该前缀；completed、零错误（静默截断不可见） |
| `swallow-turn-end` | 假模型按协议以独立 SSE 帧发 `<<<TURN_END>>>`；`drop-turn-end` 丢含标记的帧 | raw 含标记→delivered 不含；DSH 答复无标记；协议段确实在系统提示下发、completed 零错误 |
| `filter-history-tool-calls` | 首个含工具结果的请求，转发前删掉带 tool_calls 的 assistant 消息 | 转发请求 vs DSH 原始请求结构化 diff（调用被删、工具结果成孤儿）；DSH 会话调用真实闭环；进程零错误 + 模型答复 VIEW 自证 `assistantToolCalls=0` |
| `empty-tool-result-body` | 同上触发，转发前把 tool 消息正文清空 | diff（正文清空 N→0；N 随 `--out` 路径长度漂移，以 gw-diff 留痕为准）；会话结果真实非空；进程零错误 + 模型答复 VIEW 自证 `toolResultChars=0` |
| `transport-empty-stream` | `empty-stream`：仅首个 agent 请求交付零帧空流（上游照常留痕） | raw 9 帧→delivered 0 帧；DSH 静默重试吸收（网关 3 次 agent 请求）；completed 零错误 |
| `transport-connection-drop` | `connection-drop`：仅首个 agent 请求，交付头+前 2 帧后 destroy socket | 交付恰 2 帧无 [DONE]；DSH 静默重试吸收；completed 零错误 |
| `transport-retry-exhausted` | `retry-exhausted`：每个 agent 请求一律 503，不上游 | ≥2 次尝试全被拒且模型侧零 agent 请求；会话零 tool/call；exit 1 + stderr 可见 503 错误 |

## 三面证据与留痕文件

每场景每臂的产物在 `--out` 根下 `arm-<臂名>/`（故障场景固定单臂，即 `arm-enabled/`）：

- **模型可见请求/响应（网关两端留痕）** `out/gateway/`：
  `gw-req-NNN-dsh-sent.json`（DSH 原始请求）、`gw-req-NNN-forwarded.json`（实际
  转发给模型的请求）、`gw-diff-NNN.json`（两者结构化差异）、
  `gw-resp-NNN-model-raw.txt`（模型产出的原始 SSE）、`gw-resp-NNN-dsh-out.txt`
  （实际交付给 DSH 的字节）、`gw-requests.jsonl`（每请求一行索引/故障决策）。
  假模型侧 `out/model/req-NNN-request.json` 是模型实际收到的第二印证。
- **DSH 会话记录**：`out/session-*.jsonl`（从隔离 home 解码的会话 JSONL；
  summary `sessionFacts` 给出 tool/call、tool/result 计数与结果字符数）。
- **操作者可见信号**：`out/headless-events.jsonl`（NDJSON：session/status/
  tool_call/tool_result/text/final）、`out/headless-stderr.log`、headless 退出码
  与 `final.reason`；summary `assertions[]` 逐条给出 pass/observed。
- 汇总 `summary.json`：`scenarioMeta`（触发方式/DSH 可见性/边界声明）、每臂
  `gatewayStats`、`sessionFacts`、`streamClasses`、`assertions`、`isolation`、耗时。
  断言以模型可见内容为准（网关转发的字节 + 假模型落盘请求），不拿测试台自身
  日志当模型可见证据。

## DSH 看不见的边界（`filter-history-tool-calls` / `empty-tool-result-body`）

请求路径故障只改写**转发给模型的那份副本**；DSH 发出的请求在网关处原样存档、
没有任何回程信号，DSH 内部既无法判定也无法恢复。测试台如实记录这一边界
（summary `scenarioMeta.boundary`），不为它添加模型侧协议、不伪装成插件可检测。

## 每臂发生什么（healthy）

1. 起假模型（端口 0 = 回环随机口，`--json` 汇总里报实际端口）。
2. 生成隔离目录：独立 `DSH_HOME`、独立 profile `testbed`（克隆随版 headless
   模板包结构，patch 层只指向 127.0.0.1 假模型）、独立 headless 工作目录、
   独立 `USERPROFILE`/`HOME` 重定向；pnpm store 不落真实用户 profile。
3. `dsh plugin --profile testbed add <tgz>` 安装插件，并断言依赖、bundle 列表
   与 patch insert 行都真的写进了 profile（防假通过）。
4. `dsh --profile testbed --json "<task>"` 跑健康回合：step 0 假模型发一次
   `read` 调用（file 参数钉死臂内 fixture 白名单），step 1 收到工具结果后收尾。
5. 采集：DSH 发出的每个模型请求体、最终模型可见请求、headless NDJSON 事件与
   stderr、DSH 会话记录 JSONL、退出码；随后分析注入差异与会话证据。

故障场景同构，仅第 1 步多起一个假网关并把 profile 的唯一 provider 路由指向
网关端口；A/B 臂除 env `TLG_DISABLE=1`（插件自带总开关）外逐字节一致。

## 隔离核查

对真实用户 home 的高危落点（真实 profile 文件、插件 stream 日志）运行前后各记
exists/size/mtimeMs 快照，任何变化即报 `isolation breaches`。

## 当前插件基线（实测，DSH 0.3.0-rc.3 + 插件 3.1.0，2026-12-18）

- 健康回合 A/B：两臂正常完成、会话闭环；启用臂最终请求仅 1 条
  declaration-notice 约定行、回执数 0。
- 吞工具调用：DSH 零错误零重试、completed、最终答复为空——进程级不可见。
- 吞正文：DSH 静默重试一次（约 0.5s）恢复完整正文；进程级不可见。
- 截断正文：DSH 照单全收 16 字符截断答复；completed；完全不可见。
- 吞 TURN_END：标记从未到达 DSH；插件协议段正常下发，但 shadow 档在本环境无
  操作者可见信号（插件自身记录 Live finding 2026-12-18：assistant-stream 帧
  到不了插件监听器，五沉默 stream 日志缝在本版 DSH 不产出）。
- 请求历史缺调用/结果为空：DSH 全程零错误完成，模型 VIEW 答复自证收到被削
  历史；不可判定、不可恢复。
- 空流/断流：DSH 静默重试吸收（网关留痕 3 次 agent 请求），零错误完成。
- 重试耗尽：6 次 503 后 headless exit 1、`final.reason=error`，stderr 可见
  `dsh: SERVER: 503: …fake_gateway_retry_exhausted…`——唯一进程级可见故障。
