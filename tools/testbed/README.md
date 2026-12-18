# testbed — 本地真 DSH 测试台（健康回合 A/B + 网关故障剧本 + 续走与恢复验收）

真实 DSH（版本钉死，不符即明确失败）headless 跑固定工具回合：模型与网关替换为本目录的确定性假模型/
假网关（固定 seed、零抖动、只监听回环地址），插件从 `npm pack` 打包产物经 `dsh plugin add` 安装（真实
安装路径，不挂源码目录）。健康场景 DSH 直连假模型做 A/B；故障场景在 DSH 与假模型之间插入
`fake-gateway.mjs` 做确定性故障注入（两端留痕），插件装在启用臂上按实测记录基线。续走与恢复验收
（v3.3.0 残缺续走）同样在这套隔离现场完成：残缺收口 → 合成 `turn_continue` → DSH 执行 → 结果回模型 →
下一次请求 → 收口，含预算耗尽终止与含合成调用会话的重启/恢复/分叉。

## 运行

```bash
node tools/testbed/run.mjs --scenario healthy --json        # A/B 回归基线
node tools/testbed/run.mjs --scenario <场景名> --json        # 网关故障 / 续走剧本
```

- 唯一入口；场景名见下表。`--json` 把 summary 打到 stdout（人类日志走 stderr）。
- 退出码口径：healthy = 测试台自身运行成功 **且** 静默断言通过（两臂完成、健康回合零恢复调用、
  零 fallback 信号；版本通过、两臂安装、产物齐全）；故障/续走场景 = 基础设施完整且全部三证据断言
  与实测基线一致（断言失败 = 行为相对基线漂移的信号，非测试台故障）。
- `--arms enabled,disabled` 仅 healthy 有意义（`prefix` 为可选阳性对照臂，配合
  `--plugin-tgz <旧版打包产物>`）；故障场景固定单臂 `enabled`。
- `--out <dir>` 指定运行产物根目录；默认仓库 `.tmp/testbed/<时间戳>-<场景>/`，不进版本库。正式
  验证请把 `--out` 指到仓外目录（如共享 `.tmp/testbed/`）。
- `--dsh <dir>` 覆盖 DSH 安装位置；`--timeout-ms` 为单臂 headless 安全上限（卡死即 kill 并记录超时；
  场景自带更紧的默认值）。
- 单场景实测耗时约 10–27 秒（npm pack + 插件安装 + 一至多次 headless 回合；`transport-retry-exhausted`
  的 6×503 重试链当前最重，`healthy` 要跑两臂，`continue-budget-exhausted` 含 5 次 agent 请求）。命令
  目标 ≤5 秒的纪律对本测试台不适用——这是全链路真进程现场，已按最小请求轮数设计，无固定等待。

## 场景列表

| `--scenario` | 故障注入（全部确定性，只发生在网关/模型替身） | 断言口径（三证据各至少一条） |
|---|---|---|
| `healthy` | 无（DSH 直连假模型，插件启用/停用 A/B + `--session-id` 恢复 leg） | 两臂完成、会话闭环、隔离干净；**静默断言：业务 read 恰 1 次、零恢复调用、guard 日志零 fallback 行**；真实会话过重启/恢复/分叉三路径校验 |
| `swallow-tool-call` | `drop-tool-calls`：首个含工具调用帧的响应丢全部 tool_calls 帧，`finish=tool_calls` 保留 | 两端留痕（raw 有调用帧→delivered 无）；**续走全链路（来源 B）**：被吞 read 从未执行、恰一次 `turn_continue`（call id 序号 -1）执行、结果 `[tlg-continue-turn]` 回到下一请求、completed；会话三路径 + 恢复 leg |
| `swallow-content` | `drop-content`：首个「有正文且 finish=stop」的响应丢全部正文帧（含收尾的完成标记帧） | 两端留痕（正文含标记 208→0）；DSH 适配器内部静默重试一次恢复完整正文（重试在插件 seam 下游，会话零恢复调用），答复与模型正文（去完成标记）逐字节一致；进程零错误 |
| `truncate-content` | `truncate-content --truncate-chars 16`：正文只转发前 16 字符 | 交付正文是原始正文的无空隙前缀且严格更短；**续走**：截断步（17 字符原始正文+合成调用）原样保留在 assistant 消息、恰一次恢复注入、下一请求完整收尾，答复=恢复轮完整正文去标记 |
| `swallow-turn-end` | 假模型按协议以独立 SSE 帧发 `<<<TURN_END>>>`；`drop-turn-end` 丢含标记的帧 | raw 含标记→delivered 不含；**续走全链路（来源 A）**：无标记 stop 收口被判残缺、恰一次注入（序号 -1）、原始正文保留在同一条 assistant 消息、结果回模型、下一请求带标记健康收口；会话三路径 + 恢复 leg |
| `filter-history-tool-calls` | 首个含工具结果的请求，转发前删掉带 tool_calls 的 assistant 消息 | 转发请求 vs DSH 原始请求结构化 diff（调用被删、工具结果成孤儿）；DSH 会话调用真实闭环；进程零错误 + 模型答复 VIEW 自证 `assistantToolCalls=0` |
| `empty-tool-result-body` | 同上触发，转发前把 tool 消息正文清空 | diff（正文清空 N→0；N 随 `--out` 路径长度漂移，以 gw-diff 留痕为准）；会话结果真实非空；进程零错误 + 模型答复 VIEW 自证 `toolResultChars=0` |
| `transport-empty-stream` | `empty-stream`：仅首个 agent 请求交付零帧空流（上游照常留痕） | raw 9 帧→delivered 0 帧；DSH 适配器内部静默重试吸收（网关 3 次 agent 请求，插件零注入）；completed 零错误 |
| `transport-connection-drop` | `connection-drop`：仅首个 agent 请求，交付头+前 2 帧后 destroy socket | 交付恰 2 帧无 [DONE]；DSH 适配器内部静默重试吸收（插件零注入）；completed 零错误 |
| `transport-retry-exhausted` | `retry-exhausted`：每个 agent 请求一律 503，不上游 | ≥2 次尝试全被拒且模型侧零 agent 请求；会话零 tool/call；exit 1 + stderr 可见 503 错误 |
| `duplicate-tool-call` | `duplicate-tool-call --duplicate-times 2`：首个含工具调用帧的响应，同一业务调用复制为 2 份追加交付（index 0/1、id 加 `-dup1` 后缀、工具名与参数逐字节相同），`finish=tool_calls` 保留 | 网关两端留痕（raw 恰 1 份调用→delivered 2 份同名同参）；会话 2 次 tool/call + 2 个非空结果（复制=两次真实执行）；**零恢复调用**（重复业务调用不增加不清零 fallback 计数）；completed 零错误 |
| `failure-sequence` | `--fault-seq 'retry-503,retry-503,empty-stream,none,drop-content,none'`：按 agent 请求序数（含 DSH 重试）逐次施加，含连续重复同一故障 | 每序数决策留痕（1/2 拒 503、3 空流、4 透传调用、5 吞正文 finish=stop 保留、6 完整正文+`<<<TURN_END>>>`）；全部被 DSH 重试吸收，completed、会话 1 调用闭环、零错误 |
| `continue-budget-exhausted` | `drop-turn-end-every`：**每个**含完成标记的收尾响应都丢标记帧——每一步收口都残缺 | 恰 5 次 agent 请求（序数 2-5 逐次残缺）；会话恰 3 次恢复调用（call id 序号 -1/-2/-3）+ 1 次业务 read、4 个非空结果；**第 4 个残缺步不再注入**：exit 1 + `final reason=error` + turn/end error、stderr 可见 `turn ended by fallback budget`；guard 日志 3 条注入 + 1 条耗尽告警 |
| `duplicate-calls-not-counted` | `--fault-seq 'duplicate-tool-call,drop-turn-end,none'`：序数 1 复制业务调用为 2 份；序数 2 丢标记（残缺收口→恰一次注入）；序数 3 透传完整收尾 | 恰 3 次 agent 请求（复制/吞标记/透传逐序数留痕）；会话 2 次 read 执行 + 恰 1 次恢复调用，**call id 序号 -1 证明业务调用未计入预算**；回合 completed、guard 日志恰 1 条注入、零耗尽告警 |

## 新能力口径与边界

- **重复调用（`duplicate-tool-call`）**：复制由网关改写**交付流**产生——模型原始流只有一份调用，`gw-resp-NNN-model-raw.txt` 与 `gw-resp-NNN-dsh-out.txt` 的差集即复制证据；DSH 会话里出现 N 次真实执行。假模型不参与复制（协议保持干净）。份数由 `--duplicate-times`（≥2）控制；单独 `--fault` 模式下仍按「首个含工具调用帧的响应」首现闩触发。
- **可编排失败序列（`--fault-seq`）**：动作按 **agent 请求序数**（第 1 个 agent POST 起计，DSH 的每次重试单独占一个序数；标题等旁路请求不占号）逐次施加，格式为逗号分隔的动作列表，超出列表长度后一律透明透传。动作集：`none`、`retry-503`（别名 `503`）、`drop-tool-calls`、`drop-content`、`truncate-content`、`drop-turn-end`、`drop-turn-end-every`、`empty-stream`、`connection-drop`、`duplicate-tool-call`、`filter-history-tool-calls`、`empty-tool-result-body`。同一动作可连续重复；确定性来自「只按请求序数」，同一配置两次重放逐序数一致（零随机、零抖动）。`--fault` 与 `--fault-seq` 互斥；序列模式下单故障的「首现闩」不生效，改写只绑定当前序数。序数与 DSH 重试行为耦合：DSH 侧重试策略变化会移动序数落点，gw-requests.jsonl 的 `seqOrdinal/seqAction/applied` 逐序数留痕即为核对面。
- **无闩标记吞除（`drop-turn-end-every`）**：单故障与序列动作同名的差别只在闩——`drop-turn-end` 首现一次后透传，`drop-turn-end-every` 对每个含标记的 agent 响应都丢标记帧（无闩）。它是 `continue-budget-exhausted` 的驱动器：连续残缺收口逼出回合计数上限，也在 `duplicate-calls-not-counted` 的序列里按序数出现。
- **干净模型完成协议基线**：fake-model 在**所有 agent 正常收尾路径**（三种 VIEW 分支，`finish=stop`）默认以独立 SSE 帧发送 `<<<TURN_END>>>`；工具调用轮（`finish=tool_calls`）不发。标题生成请求是非 agent 的旁路元数据轮，不受完成协议管辖、不发标记。实测 DSH 0.3.0-rc.3 会**吸收**到达的标记——操作者可见答复不含标记字面量；「正常收尾带完成标记」以网关两端字节（raw 与 delivered 均含标记）为准。

## 续走验收的记录语义（v3.3.0 实测，2026-12-18）

- **全链路两条来源**：`swallow-turn-end`（收口无调用无 END）与 `swallow-tool-call`（finish 声称调用但
  装配无调用）各自完成「残缺 → 合成 `turn_continue` → DSH 执行 → 结果回模型 → 下一次请求 → 带标记
  健康收口」。合成调用接在原始输出之后：`swallow-turn-end` 的 assistant 消息同时含原始 195 字符正文与
  合成调用；`swallow-tool-call` 的原始输出为空正文，保留形态即「空文本+合成调用」。
- **可识别性（四件套全观测）**：工具名 `turn_continue`、call id 前缀 `tlg-continue-`（序号后缀 = 本回合
  第 N 次注入）、结果短标记 `[tlg-continue-turn]`（role=tool 消息正文开头，进下一请求）、guard 审计日志
  `fallback: injected …`。**宿主 logger 无 exporter 的 headless 里文件是唯一落盘通道**，runner 从隔离
  home 采集 `tool-ledger-guard.log` 进 out/。
- **预算耗尽**：`continue-budget-exhausted` 实测 5 次 agent 请求、3 次注入（-1/-2/-3）、第 4 个残缺步以
  DSH 错误收场（headless exit 1、NDJSON final reason=error、turn/end reason=error、stderr 可见
  `dsh: UNKNOWN: [tool-ledger-guard] turn ended by fallback budget…`），无第 4 次注入。
- **不计数**：`duplicate-calls-not-counted` 实测重复业务调用执行两次后，首次恢复注入的 call id 序号仍为
  -1（计数未被业务调用抬高）；随后带标记健康收口零再注入。
- **适配器内部重试的边界（实测）**：空流、断流、吞正文三类传输故障由 DSH 的 llm 适配器**内部**重试吸收
  （网关留痕 3 次 agent 请求），发生在插件 `llm/stream` seam 下游——插件不可见、不判断、不注入。测试台
  不为此类故障期待插件反应。
- **会话恢复与分叉**：每臂采集的会话 JSONL 都过真实 vendored `@deepseek-ai/dsh-session`（与被测 DSH 同
  版本）三路径：完整日志 `checkSessionLog`（重启/装载校验）、在最后一个 tool/result 后截断套
  `interruptedTurnClosers` 再校验（恢复闭合）、同一截点 `buildForkSeed` + isSeeded 子会话头校验（分叉）。
  另记 `poisonedUserChannel`：user/message 通道里 role ≠ user 的事件数必须为 0（插件不向用户输入通道
  注入工具消息，此通道恒为纯 user）。`healthy`/`swallow-tool-call`/`swallow-turn-end`（enabled 臂）另有
  **真实恢复 leg**：同一隔离 home/profile 以 `dsh headless --session-id <id>` 重新装载会话并完成轻任务
  ——completed、恢复请求携带先前全部已结算工具结果、恢复段零新增恢复调用、guard 日志零新增 fallback
  行。错误收场的会话（`continue-budget-exhausted`）不跑恢复 leg，但仍过三路径校验。

## 三面证据与留痕文件

每场景每臂的产物在 `--out` 根下 `arm-<臂名>/`（故障场景固定单臂，即 `arm-enabled/`）：

- **模型可见请求/响应（网关两端留痕）** `out/gateway/`：
  `gw-req-NNN-dsh-sent.json`（DSH 原始请求）、`gw-req-NNN-forwarded.json`（实际转发给模型的请求）、
  `gw-diff-NNN.json`（两者结构化差异）、`gw-resp-NNN-model-raw.txt`（模型产出的原始 SSE）、
  `gw-resp-NNN-dsh-out.txt`（实际交付给 DSH 的字节）、`gw-requests.jsonl`（每请求一行索引/故障决策）。
  假模型侧 `out/model/req-NNN-request.json` 是模型实际收到的第二印证。
- **DSH 会话记录**：`out/session-*.jsonl`（从隔离 home 解码的会话 JSONL；summary `sessionFacts` 给出
  tool/call、tool/result 计数、按名计数、恢复调用 id 清单与 assistant 消息形状；`sessionLegal` 给出三
  路径校验与毒痕检查读数）。
- **操作者可见信号**：`out/headless-events.jsonl`（NDJSON：session/status/tool_call/tool_result/text/
  final；summary 记录 tool_call 清单与 turn/end、final reason）、`out/headless-stderr.log`、headless 退
  出码与 `final.reason`；`out/tool-ledger-guard.log`（guard 操作者审计 JSONL，注入/预算行计数在 summary
  `operator.guardLog`）；恢复 leg 的 `out/resume-{cmd,events,stderr}.*`；summary `assertions[]` 逐条给出
  pass/observed。
- 汇总 `summary.json`：`scenarioMeta`（触发方式/DSH 可见性/边界声明）、每臂 `gatewayStats`、
  `sessionFacts`、`sessionLegal`、`resume`、`streamClasses`、`assertions`、`isolation`、耗时。断言以模
  型可见内容、DSH 会话记录与操作者信号为准，不拿测试台自身日志当模型可见证据。

序列模式的证据口径与上同构；`gw-requests.jsonl` 索引行额外携带 `fault: "fault-seq"`、`seqAction`、
`seqOrdinal`，`gw-diff-NNN.json` 与 `decision` 同步带序数字段——逐序数核对两次重放一致性的依据就在这里。

## DSH 看不见的边界（`filter-history-tool-calls` / `empty-tool-result-body`）

请求路径故障只改写**转发给模型的那份副本**；DSH 发出的请求在网关处原样存档、没有任何回程信号，DSH
内部既无法判定也无法恢复。测试台如实记录这一边界（summary `scenarioMeta.boundary`），不为它添加模型
侧协议、不伪装成插件可检测。

## 每臂发生什么（healthy）

1. 起假模型（端口 0 = 回环随机口，`--json` 汇总里报实际端口）。
2. 生成隔离目录：独立 `DSH_HOME`、独立 profile `testbed`（克隆随版 headless 模板包结构，patch 层只指
   向 127.0.0.1 假模型）、独立 headless 工作目录、独立 `USERPROFILE`/`HOME` 重定向；pnpm store 不落真
   实用户 profile。
3. `dsh plugin --profile testbed add <tgz>` 安装插件，并断言依赖、bundle 列表与 patch insert 行都真的写
   进了 profile（防假通过）。
4. `dsh --profile testbed --json "<task>"` 跑健康回合：step 0 假模型发一次 `read` 调用（file 参数钉死臂
   内 fixture 白名单），step 1 收到工具结果后收尾；随后 enabled 臂跑 `--session-id` 恢复 leg。
5. 采集：DSH 发出的每个模型请求体、最终模型可见请求、headless NDJSON 事件与 stderr、DSH 会话记录
   JSONL、guard 操作者日志、退出码；随后分析注入差异、会话证据与三路径校验。

故障场景同构，仅第 1 步多起一个假网关并把 profile 的唯一 provider 路由指向网关端口；A/B 臂除 env
`TLG_DISABLE=1`（插件自带总开关）外逐字节一致。恢复 leg 在网关场景于主回合后、假网关仍在位时运行。

## 隔离核查

对真实用户 home 的高危落点（真实 profile 文件、插件 stream 日志与 guard 操作者日志）运行前后各记
exists/size/mtimeMs 快照，任何变化即报 `isolation breaches`。probe 清单：
`settings.yaml`、各 profile 的 `cordis.patch.yml`/`package.json`、
`logs/tool-ledger-guard-stream.log`、`logs/tool-ledger-guard.log`。

## 当前插件基线（实测，DSH 0.3.0-rc.3 + 插件 3.3.0，2026-12-18）

- 健康回合 A/B：两臂正常完成、会话闭环、隔离干净；启用臂零恢复调用、guard 日志零 fallback 行；真实
  会话过重启/恢复/分叉三路径，`--session-id` 恢复 leg completed。
- 续走来源 B（吞调用）：恰一次 `turn_continue`（tlg-continue-1-1-1）执行、结果回模型、下一请求健康收
  口；被吞的业务 read 从未执行；completed 零错误。
- 续走来源 A（吞标记）：恰一次注入接在原始正文后、结果回模型、下一请求带标记健康收口；completed。
- 截断正文：16 字符截断步原样保留（17 字符含换行的 assistant 消息 + 合成调用）、恢复后完整收尾（194
  字符答复 = 模型正文去标记）。
- 吞正文/空流/断流：全部由 DSH 适配器内部重试吸收（网关留痕 3 次 agent 请求），插件零注入、零反应，
  进程级不可见（机制口径实测记录在案）。
- 请求历史缺调用/结果为空：DSH 全程零错误完成，模型 VIEW 答复自证收到被削历史；不可判定、不可恢复。
- 重试耗尽：6 次 503 后 headless exit 1、`final.reason=error`，stderr 可见
  `dsh: SERVER: 503: …fake_gateway_retry_exhausted…`——唯一进程级可见故障（传输层）。
- 重复调用：DSH 把两份同名同参调用各执行一次（会话 2 call/2 非空结果），零恢复调用——重复业务调用
  不触发续走，也不计入 fallback 预算（`duplicate-calls-not-counted` 的序号 -1 实测）。
- 失败序列：503×2 → 空流 → 吞正文全部被 DSH 静默重试吸收（网关留痕 6 次 agent 请求），最终完整正文
  +标记收尾，completed、零错误。
- 预算耗尽：连续残缺收口下恰 3 次注入后第 4 步以 DSH 错误收场（exit 1、final/turn_end reason=error、
  stderr 可见预算告警），无第 4 次注入——操作者可见的终止，无无限循环。
