# 干净视角续走路线

> 状态：第三解已按兼容 hack 落地（插件 v3.3.0，离线不变量全绿），且真实 rc.3 端到端已由隔离测试台验收（`tools/testbed/`：两条残缺来源全链路、第 3 次 fallback 耗尽错误终止、正常收口/重复业务调用零注入、含合成调用会话的重启/恢复/分叉）。本页记录续走机制、关键实现面、已知缺口和下一步；细节口径见 [设计正本](CLEAN-VIEW-WATCHDOG.md) 的「残缺续走」节。

## 已拍板

- DSH 0.3.0-rc.3 与 rc.4 都没有公开的“宿主发起工具调用”或“clean stop 后非 user 消息续走”接口；官方唯一支持的停手后续走是注入 UserMessage。clean stop 也没有官方重试入口。
- 采用第三解：模型输出明确残缺时，插件在模型输出流收口前合成一次模型工具调用；DSH 按模型真实输出执行它，工具结果回来后继续下一步。
- 合成调用只能指向专用、无副作用、不触发审批的恢复工具，不借用业务工具。工具结果采用诚实、批量友好的协议提示：上一轮没有以 END 收尾；已经完成就单独一行打印 END；还需要调用工具就直接发出所需的工具调用（可批量）。
- 这是兼容 hack：原输出保留，合成调用接在后面；它不等同于真重试。真重试要等 DSH 提供 step 级重试或宿主续走接口。
- 已有缺失结果的补回不写入：缺口处理止于操作者侧遥测（日志、去重、老化告警），模型上下文与落盘会话零注入。「按合法工具结果挂回原调用」的写入形状已留档（`plugin/lib/settlement.js` 头注释），保持不启用（测试台实测缺口触发集不可达）。
- 每回合只累计插件自己的 fallback；普通业务工具调用不加计数，也不清零。同一回合累计 3 次 fallback 仍没有有效收口，就以 error 结束本回合。老化计数保留为操作者遥测，不承担恢复。

## 关键实现面

- **模型输出流**：已实现并实测——`llm/stream` waterfall 最内层包装器（`plugin/lib/fallback-continue.js` 的 `wrapStreamForFallback`，注册在 v3 剥除器之后，判定读到含标记的原始文本，合成块经剥除器流入 DSH 的落盘记录）；步位置由 `agent/pre-step` 记录。测试台实测语义：合成调用被 DSH 记成真实模型工具调用，commit 的 assistant 消息同时含原始正文与合成调用；headless 的 finish/usage/replay 只能从 NDJSON 事件、会话记录与网关两端字节观测，UI 观感不在口径内。
- **恢复工具**：已实现——`turn_continue` 经 `ctx.tools.register` 注册进每个请求的工具声明；无副作用、无审批面；注入以声明在请求里为门。结果只做固定三层协议提示。
- **残缺判定**：已实现三类——收口后没有工具调用也没有 END（含纯 thinking / 空收尾 / 无 finish 块的异常尾巴）；结束原因声称有工具调用但装配结果里没有；max-tokens 截断且无工具调用增量。正常工具调用、带 END、用户取消、error/aborted 收口（DSH 重试路径）不触发；带工具调用增量的截断步不注入（补 stop 收口会复活 DSH 出于安全丢弃的截断调用），整步原样放行。测试台实测：适配器内部重试（空流、断流、吞正文）发生在插件 seam 下游，插件不可见、不触发。
- **恢复预算与审计**：已实现——按回合计插件注入（`fallbackMaxPerTurn`，默认 3，`fallbackContinue` 总开关）；每次注入有专用工具名、`tlg-continue-` call id 前缀、`[tlg-continue-turn]` 结果短标记和一条操作者日志；第 3 次后包装器抛错，回合以 DSH error 收场（测试台实测 exit 1 + `final reason=error` + stderr 可见预算告警），原始输出保留在 assistant/attempt 记录里。guard 操作者行同时落盘 `~/.dsh/logs/tool-ledger-guard.log`（headless 宿主 logger 无 exporter，文件是唯一可靠通道）。
- **测试台**：假模型保持真实、干净；脏逻辑全部在假网关。假网关具备九种单故障、同一调用重复多次（`duplicate-tool-call`）、无闩标记吞除（`drop-turn-end-every`）与按请求序数编排的失败序列（`--fault-seq`）；续走、执行、下一次请求、重启/恢复/分叉校验已由 `swallow-tool-call`、`swallow-turn-end`、`continue-budget-exhausted`、`duplicate-calls-not-counted`、`healthy` 场景覆盖。

## 已知缺口与风险

- **合法挂回回路未验证**：「按合法工具结果挂回原调用」的写入形状已留档（`plugin/lib/settlement.js` 头注释）；测试台实测确认缺口触发集在真实 rc.3 上同样不可达（请求路径故障对 DSH 不可判定），保持不启用；启用需插件侧 mid-turn 会话写入这一无先例集成，其 loop 内部状态、持久化、UI、续走回路届时单独验证。
- **身份不可消除**：合成调用会被 DSH 记成真实模型输出，模型、导出和遥测都会把它当成模型动作；我们的标记只能服务插件侧计数和事后审计。
- **END 数据不足**：真实环境里 TURN_END 的遵从率、误报率还没有，直接影响 fallback 的触发频率和误触发风险。
- **真重试仍缺**：clean stop 没有官方重试入口；如果以后还要“丢弃坏输出再生成”，需要 DSH 增加接口，或在后续单独验证流错误伪装方案。

## 下一步

1. ~~固化协议~~（已落地为 `plugin/lib/fallback-continue.js` 的判定/文案/预算/错误终端 + `tests/fallback-continue.test.mjs` 不变量）。
2. ~~实现续走~~（离线完成）。
3. ~~真实 DSH 场景~~（隔离测试台已验收：续走全链路、3 次耗尽、重启/恢复/分叉）。
4. 「合法挂回」留档形状保持留档；缺口触发集实测不可达，除非真实部署出现可达缺口，否则不动。
5. 向 DSH 提官方接口需求（宿主续走或 step 级重试）；到位后替换 hack。
