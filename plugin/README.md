# tool-ledger-guard（@local/tool-ledger-guard）

DSH（DeepSeek Harness）profile 级插件：按 agent 记录每一次工具调用及其结果去向，让不可靠上游链路对模型不可见——故障与缺口留在模型之外；插件产出的会话消息全部为合法 UserMessage，不破坏 DSH 的重启、恢复与分叉校验。版本以 `package.json` 为准。不修改 DSH 本体，装在 profile 里，DSH 升级不触碰它。

## 能力

- **缺口看门狗（干净视角）**：以模型本轮实际看到的完整可见序列（完整会话历史 + 本步新准入；有最终请求时以最终请求为准）为对照面，判定已结算结果是否可见；缺口处理零写入——只产生操作者侧遥测（日志、去重、老化），模型上下文零叙事，健康回合保持安静。合法挂回形状保持留档不启用（测试台实测缺口触发集不可达）。
- **同签名重放**：对缺失结果体重发「参数完全一致」的调用时返回缓存结果（`replayed: NOT re-executed` + freshness verified），副作用绝不二次执行；读类工具另有窗口路径（A-B-A 形态也回放，写类/变更类硬排除）。
- **宣告尾检查**：assistant 消息以「宣告」收尾却无 tool_use 发射时，turn-stopping 检出并可 steer 提醒补发（限频）。
- **TURN_END 回合收尾协议**：系统提示常驻协议段教模型「计划收手才发 `<<<TURN_END>>>`，计划动手不发」；llm/stream waterfall 剥除标记，shadow 模式只记遵从率，active 模式发有界续走 steer。
- **残缺续走（第三解，兼容 hack）**：步收口明确残缺（无调用无 END／声称调用但装配无调用／max-tokens 截断且无调用增量）时，向模型输出流尾合成一次专用恢复工具 `turn_continue` 的调用——DSH 按真实模型动作执行它，固定的三层协议文案（未以 END 收尾／完成就单独一行打印 END／还需工具就直接发出、可批量）随下一请求回到模型；原输出原样保留，注入凭工具名、`tlg-continue-` call id 前缀、`[tlg-continue-turn]` 结果短标记与操作者日志识别；按回合计注入（默认上限 3），耗尽后回合以 DSH 错误收场交操作者。端到端回路（两条残缺来源、3 次预算耗尽、正常收口零触发、含合成调用会话的重启/恢复/分叉）已在隔离测试台用真实 DSH 0.3.0-rc.3 实测验收（`tools/testbed/`）。
- **其他护栏**：变更指纹、卡片幂等、已答卡片变体回放（选项标签模糊映射）、破坏性近重复拦截、create 近重复、re-anchor 升级、stale-write 回读提示。

## 操作者侧信号（模型上下文零叙事）

看门狗的全部基础设施信号只进操作者日志；模型侧没有对应的核对、重发或补偿协议：

1. **缺口日志**：完整可见视图确缺已结算结果时，记一条 `settlement gap detected` warn（每个缺口只记一次）。
2. **老化告警**：同一缺口连续 `ESCALATION_AGING_LIMIT`（默认 3）步未愈合时，升级一条 `operator alert`，仍只在操作者侧。
3. **re-anchor 信号**：同签名重放连续超过 `reanchorAfter`（默认 4）次仍重复时，记一条 `re-anchor signal` 提示操作者；模型继续经 `replayed` 横幅拿到真实结果，上下文不动。
4. **fallback 日志**：残缺续走每次注入记一条 `fallback: injected …` warn（含工具名、call id、步位置与本回合计数）；预算耗尽记一条 `fallback budget exhausted` warn，并把回合以 DSH 错误收场（`agent/error` + `turn/end` error 原因），对操作者可见。全部 guard 操作者行同时留档 `~/.dsh/logs/tool-ledger-guard.log`（JSONL）——宿主 logger 没有 exporter 的形态（headless 实测如此）里它是唯一落盘通道。

回执数据结构仅存于操作者侧（日志与监控之用），不进模型上下文。

## 配置与开关

全部配置键与默认值以 `index.js` 的 `apply()` 末尾汇总日志为准。两个环境开关：

- `TLG_DISABLE=1` — 整体禁用（零监听、零回执、零 steer、零 observe），用于 A/B 对比；unset 恢复。
- `TLG_V3=off|shadow|active` — TURN_END 档位，env 优先于 config `v3Mode`（默认 `shadow`）。

## 部署 / 升级 / 验证

安装、升级循环与运行态探针见 `../docs/DEPLOY.md`；测试入口见仓库根 `../REPRODUCE.md`；当前设计方向见 `../docs/CLEAN-VIEW-WATCHDOG.md`。
