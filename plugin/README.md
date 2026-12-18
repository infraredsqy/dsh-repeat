# tool-ledger-guard（@local/tool-ledger-guard）

DSH（DeepSeek Harness）插件：按 agent 维护 tool-call 台账——结算回执 + 同签名重放护栏 + 宣告尾检查。当前版本 **v2.3.0**。

## 核心能力

- **结算回执（receipt）**：工具调用结算后，若结果体未进入模型上下文，随下一条消息附回执清单——先对账，再行动。
- **同签名重放**：对缺失结果体重发「参数完全一致」的调用，护栏返回缓存结果（`replayed: NOT re-executed` + freshness verified），副作用绝不二次执行。
- **宣告尾检查（declaration lint）**：assistant 消息以「宣告」收尾却无 tool_use 发射时，turn-stopping 检出并（可配置）steer 提醒补发，5min 限频。
- **其他护栏**：变更指纹、卡片幂等、破坏性近重复拦截、create 近重复、re-anchor 升级、coveredByHotfix 短前导。

## v2.3.0 变更

1. **`TLG_DISABLE=1` 环境开关**：启动 DSH 前设置该环境变量，`apply()` 直接透传（零监听、零回执、零 nudge、零 observe 写），用于用户侧 A/B 对比。unset 或 `=0` 恢复护栏。
2. **回执文案纠偏（案卷 #296/#297）**：移除已证伪的「result-delivery channel is wedged: stop retrying」判词，替换为 NOEMIT 教练文案——重放仍只回执 = 模型侧发射缺席（nothing was lost），正确动作是「下一条消息短句（1-2 句）+ 立即调用」；持续则请用户压缩会话（压缩可证复位循环）。

## 回执行动协议（模型侧）

1. 回执列出已结算但缺结果体的调用 → 先与回执对账。
2. 缺内容：原样重发该调用（每轮一个）→ 缓存结果随 `replayed` 横幅内联返回。
3. 要最新盘面：改用实质不同的调用；以结果标志判断成败，勿以「无结果 = 失败」推断。

## 配置

`replayMode` / `receiptCheck` / `declarationLint` / `autoNudge` / `observe` / `createGuard` / `destructiveGuard` 等，默认值见 `index.js` 的 `apply()`，设计细节见 `docs/DETAIL.md`。

## 案卷

[WEDGE-CASE-20261207](../../case/WEDGE-CASE-20261207.md)（#291–#297）：「楔死案」全史——从「tool_use 丢失」误判到 NOEMIT 发射侧定论，以及 v2.3 治理落地。

## 测试

```bash
node --test tests/
```
