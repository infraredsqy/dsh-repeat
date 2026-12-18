# tool-ledger-guard（@local/tool-ledger-guard）

DSH（DeepSeek Harness）插件：按 agent 维护 tool-call 台账——结算回执 + 同签名重放护栏 + 宣告尾检查 + TURN_END 回合收尾协议。当前版本 **v3.0.0**。

## 核心能力

- **结算回执（receipt）**：工具调用结算后，若结果体未进入模型上下文，随下一条消息附回执清单——先对账，再行动。
- **同签名重放**：对缺失结果体重发「参数完全一致」的调用，护栏返回缓存结果（`replayed: NOT re-executed` + freshness verified），副作用绝不二次执行。
- **宣告尾检查（declaration lint）**：assistant 消息以「宣告」收尾却无 tool_use 发射时，turn-stopping 检出并（可配置）steer 提醒补发，5min 限频。
- **TURN_END 回合收尾协议（v3.0.0，Seam 8）**：正向声明替代负向推测——系统提示常驻协议段教模型「计划收手才发 `<<<TURN_END>>>`，计划动手不发」；llm/stream waterfall 把标记从提交历史中剥除（跨分片安全），同时记录标记/工具调用在场性；回合以 completed 收尾且无调用无标记时，shadow 模式只记（遵从率测量仪），active 模式发有界续走 steer（每回合至多 v3MaxSteers=3 次）。
- **其他护栏**：变更指纹、卡片幂等、破坏性近重复拦截、create 近重复、re-anchor 升级、coveredByHotfix 短前导。

## v2.3.0 变更

1. **`TLG_DISABLE=1` 环境开关**：启动 DSH 前设置该环境变量，`apply()` 直接透传（零监听、零回执、零 nudge、零 observe 写），用于用户侧 A/B 对比。unset 或 `=0` 恢复护栏。
2. **回执文案纠偏（案卷 #296/#297）**：移除已证伪的「result-delivery channel is wedged: stop retrying」判词，替换为 NOEMIT 教练文案——重放仍只回执 = 模型侧发射缺席（nothing was lost），正确动作是「下一条消息短句（1-2 句）+ 立即调用」；持续则请用户压缩会话（压缩可证复位循环）。

## v3.0.0 变更（PR#3 TURN_END 采纳案，案卷 #301/#302）

1. **协议段注册**：`systemPrompt.section()` 注册常驻协议段（order=9500，落 SECTION_ORDERS 9000–9900 空档），教模型条件标记规则。
2. **waterfall 剥标记**：`llm/stream` waterfall 只包 chunk 迭代器、不碰深冻结的请求——text-delta 跨分片 holdback + text block-end 全文重写，store/UI 从源头失标记；标记在场性与 tool-call 在场性按 sessionId 记录。
3. **有界检测处置**：`agent/turn-stopping` 检测「completed 且无调用且无标记」——shadow 只记（`v3 shadow: clean stop WITHOUT marker`），active steer（`buildTurnEndNudgeMessage`，N=3/回合有界，超界 stand down）。
4. **lint 降级防双 steer**：v3 非 off 时 declaration lint 强制 observe-only（复用既有 `autoNudge=false` 通路）——每回合单一 steer 通道。
5. **开关**：`TLG_V3=off|shadow|active`（env 优先，非法值告警回落），config `v3Mode` 默认 `shadow`；`TLG_DISABLE=1` 仍然全胜（v3 一并不装）。

**生效**：repo==install junction 同址，改完重启 DSH 即生效。**遵从率采集**：shadow 期 grep 日志 `v3: marker-compliant stop`（合规收手）vs `v3 shadow: clean stop WITHOUT marker`（漏报），N≥20 后拍板 `TLG_V3=active`。

## 回执行动协议（模型侧）

1. 回执列出已结算但缺结果体的调用 → 先与回执对账。
2. 缺内容：原样重发该调用（每轮一个）→ 缓存结果随 `replayed` 横幅内联返回。
3. 要最新盘面：改用实质不同的调用；以结果标志判断成败，勿以「无结果 = 失败」推断。

## 配置

`replayMode` / `receiptCheck` / `declarationLint` / `autoNudge` / `observe` / `createGuard` / `destructiveGuard` / `v3Mode` / `v3MaxSteers` 等，默认值见 `index.js` 的 `apply()`，设计细节见 `docs/DETAIL.md`。

## 案卷

[WEDGE-CASE-20261207](../../case/WEDGE-CASE-20261207.md)（#291–#302）：「楔死案」全史——从「tool_use 丢失」误判到 NOEMIT 发射侧定论、v2.3 治理落地、PR#3 TURN_END 方案探测（#299–#301）与 v3.0.0 采纳施工（#302）。

## 测试

```bash
node --test tests/
```
