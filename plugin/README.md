# tool-ledger-guard（@local/tool-ledger-guard）

DSH（DeepSeek Harness）profile 级插件：按 agent 记录工具调用及其结果去向，让不可靠上游链路对模型不可见——故障与缺口留在模型之外；插件写入的会话消息全部为合法 UserMessage，不破坏 DSH 的重启、恢复与分叉校验。版本以 `package.json` 为准。装在 profile 里，不修改 DSH 本体。

## 能力

- **缺口看门狗（干净视角）**：以模型本轮实际看到的完整可见序列为对照面判定已结算结果是否可见；缺口处理零写入，只产生操作者侧遥测；健康回合保持安静。
- **同签名重放**：对缺失结果体重发参数完全一致的调用时返回真实缓存结果（`replayed: NOT re-executed`），副作用不二次执行；读类工具另有窗口路径。
- **宣告尾检查**：assistant 以“宣告”收尾却无 tool_use 发射时，turn-stopping 检出并可 steer 提醒补发（限频）。
- **TURN_END 回合收尾协议**：系统提示常驻协议段；`llm/stream` 剥除标记，shadow 只记遵从率，active 发有界续走 steer。
- **残缺续走**：步收口明确残缺时，在模型输出流尾合成一次专用恢复工具 `turn_continue` 调用；结果以固定三层中性协议提示回到下一请求，原输出原样保留；按回合计注入（默认上限 3），耗尽后回合以 DSH 错误收场交操作者。恢复工具是插件自身协议通道，不进入同签名重放、读类窗口回放、副作用折叠、指纹等按工具名筛选的护栏（用户名单覆盖亦不生效），同回合第二次恢复调用照常执行并返回同一固定文案。预算与步位置按会话分片存于一张有界会话表（512 个会话，LRU 淘汰；新回合立即清旧回合预算），无定时器、无整表清空。设计见 `../docs/CLEAN-VIEW-WATCHDOG.md`。
- **其他护栏**：变更指纹、卡片幂等、已答卡片变体回放、破坏性近重复拦截、create 近重复、re-anchor 升级、stale-write 回读提示。

## 操作者侧信号

全部基础设施信号只进操作者日志（同时留档 `~/.dsh/logs/tool-ledger-guard.log`），模型上下文没有对应的核对、重发或补偿协议：

1. 缺口日志：完整视图确缺已结算结果时记一条 `settlement gap detected`（每缺口一次）。
2. 老化告警：同一缺口连续 `ESCALATION_AGING_LIMIT`（默认 3）步未愈合升级 `operator alert`。
3. re-anchor 信号：同签名重放连续超过 `reanchorAfter`（默认 4）次仍重复时记一条 `re-anchor signal`。
4. fallback 日志：每次注入记一条 `fallback: injected`，预算耗尽记 `fallback budget exhausted` 并以 DSH 错误收场。

## 残缺续走开关与前提

- `fallbackContinue`（默认 `true`）— 关闭即整体停用：不注册恢复工具、不注入合成调用，记一条 info 日志。
- `fallbackMaxPerTurn`（默认 `3`）— 每回合注入上限；耗尽后下一残缺步以 DSH error 收场。
- 前提联动：续走只在 TURN_END 协议完整生效时运行（`v3Mode` 非 `off` + 协议段注册成功 + 完成标记剥除器安装成功）。任一前提不满足即整体停用并记一条 warn 说明缺失前提；协议 `off` 时正常无工具收尾不再判残缺，答复不残留完成标记（剥除器各档位常驻）。

## 配置与开关

配置键与默认值以 `index.js` 的 `apply()` 末尾汇总日志为准。环境开关：

- `TLG_DISABLE=1` — 整体禁用（零监听、零回执、零 steer、零 observe），用于 A/B；unset 恢复。
- `TLG_V3=off|shadow|active` — TURN_END 档位，env 优先于 config `v3Mode`（默认 `shadow`）。

安装、升级与验证见 `../docs/DEPLOY.md`；测试入口见 `../REPRODUCE.md`；设计正本见 `../docs/CLEAN-VIEW-WATCHDOG.md`。
