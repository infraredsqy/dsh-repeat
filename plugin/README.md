# tool-ledger-guard（@local/tool-ledger-guard）

DSH（DeepSeek Harness）profile 级插件：按 agent 记录每一次工具调用及其结果去向，让不可靠上游链路对模型不可见——先核对、再行动。版本以 `package.json` 为准。不修改 DSH 本体，装在 profile 里，DSH 升级不触碰它。

## 能力

- **结算回执（receipt）**：工具调用结算后，若结果体未进入模型上下文，随下一条消息附回执清单——先核对，再行动；缺失在首次回执后仍未愈合时，以有界正文预览升级重报一次。
- **同签名重放**：对缺失结果体重发「参数完全一致」的调用时返回缓存结果（`replayed: NOT re-executed` + freshness verified），副作用绝不二次执行；读类工具另有窗口路径（A-B-A 形态也回放，写类/变更类硬排除）。
- **宣告尾检查**：assistant 消息以「宣告」收尾却无 tool_use 发射时，turn-stopping 检出并可 steer 提醒补发（限频）。
- **TURN_END 回合收尾协议**：系统提示常驻协议段教模型「计划收手才发 `<<<TURN_END>>>`，计划动手不发」；llm/stream waterfall 剥除标记，shadow 模式只记遵从率，active 模式发有界续走 steer。
- **其他护栏**：变更指纹、卡片幂等、已答卡片变体回放（选项标签模糊映射）、破坏性近重复拦截、create 近重复、re-anchor 升级、stale-write 回读提示。

## 回执行动协议（模型侧）

1. 回执列出已结算但缺结果体的调用 → 先与回执核对。
2. 缺内容：原样重发该调用（每轮一个）→ 缓存结果随 `replayed` 横幅内联返回。
3. 要最新盘面：改用实质不同的调用；以结果标志判断成败，勿以「无结果 = 失败」推断。

## 配置与开关

全部配置键与默认值以 `index.js` 的 `apply()` 末尾汇总日志为准。两个环境开关：

- `TLG_DISABLE=1` — 整体禁用（零监听、零回执、零 steer、零 observe），用于 A/B 对比；unset 恢复。
- `TLG_V3=off|shadow|active` — TURN_END 档位，env 优先于 config `v3Mode`（默认 `shadow`）。

## 部署 / 升级 / 验证

安装、升级循环与运行态探针见 `../docs/DEPLOY.md`；测试入口见仓库根 `../REPRODUCE.md`；当前设计方向见 `../docs/CLEAN-VIEW-WATCHDOG.md`。
