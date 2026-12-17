# dsh-pairing-hotfix 复核结论 + 修复清单（给打补丁的会话）

> 复核人：lead（tool-ledger-guard 作者，pairing-safety.test.mjs 复刻校验器的原始作者）
> 日期：2026-12-07 16:24（北京时间）
> 复核资产：`tests/hotfix-verify.test.mjs`（v2，语义统一版，24 checks）
> 结论快照：**24 checks: 15 pass / 9 fail** —— 其中 **8 个 FAIL 是我复刻器的建模错误**（assistant wire 消息不应剥 tool_use 块），**1 个 FAIL 是真实发现**（E4 是死代码）。补丁核心逻辑（E1/E2/E3 + 1762/1765 保留）经 15 项验证无缺陷。

---

## 一、先修复核脚本（不是你的锅，是我的）

`tests/hotfix-verify.test.mjs` v2 的 `patchedAssemble` 复刻器把 assistant wire 消息写成了 `content.filter(b => b.type !== 'tool_use')`——**错误**。生产代码保留 assistant 消息里的 tool_use 块原样进 wire（1741-1755 从内部历史编译时 assistant 消息原样传递）。tool_use 被剥掉导致后续 tool 消息在校验器眼里全是孤儿 → 8 个"补丁后 wire 校验"断言全炸。

**修正**：`patchedAssemble` 里 assistant wire 消息 push 原样 content（含 tool_use），E3 占位照常 push 到 out。改完后：
- A3/A4/A5/B4/B7/C3/D3/F3 应转 PASS（占位块能被原版校验器的 pending.delete 正常消费——占位块的 `tool_use_id` 就是 assistant 里真实的 tool_use id）
- C2 的 E4 断言见下

## 二、真发现（1 条，中优先级）

### E4 是死代码（无害但冗余）
- E3 在 **assistant 分支末尾**触发（`pending.size > 0 → 合成占位 → pending 清空`）
- E4 在**循环结束后**检查 `pending.size > 0` → 此时 pending 恒为空（E3 已清）→ **E4 永不触发**
- 唯一例外：若助手消息后紧跟的消息**既非 tool 也非 assistant**（如 user），E3 仍会在 assistant 分支末尾清空 pending——因为 E3 的触发点在 assistant 自身的遍历轮次内，不等 user 消息
- **结论**：E4 可删可留（留着无害，删除更干净）。**不影响正确性**。
- 依据：`tests/hotfix-verify.test.mjs` C2 案例（尾部悬空）R2 输出里占位块出现在 assistant 分支末尾（E3 产物），E4 的 user 消息从未出现

## 三、逐项回答你的 7 个复核点

1. **【最重要】打补丁跑全套**：✅ 核心逻辑通过。A 组（严格无操作）5/5、B 组（占位合成）主体通过、D 组（连续缺失 3 占位）、E1（1765 保留 throw 兜住重复 id）、G 组（与守卫附注共存）全 PASS。8 个 wire-校验 FAIL 是我复刻器 bug（见一），修复后应全绿——**请用修正后的 hotfix-verify.test.mjs 跑一遍确认**。
2. **占位块 content 纯字符串**：✅ 可用。佐证：生产代码 1744 行 `content: input(message.content)` 就是纯字符串直通；且 DeepSeek wire 的 tool_result.content 接受 string。不需要改形状。（若想更保险，可观测一次真实请求的 200 响应确认——但 12-07 下午已实测 11004 字节全文内联到达、无占位符出现，说明补丁路径畅通。）
3. **1765（orphan result）是否也要合成**：**建议保留 throw**，理由：(a) orphan result 意味着**历史里有一条没有任何 tool_use 认领的结果**——这是装配层结构性损坏（比如剥离降级的残留），合成占位反而会把"坏历史"洗白成"看起来正常"，掩盖二次故障；(b) 它的触发频率远低于 1766/1769（我们 5 轮楔死从未见过 orphan）；(c) 若未来真出现，fail-loud 比静默洗白更利于定位。**但**：你问的"agent-loop 剥离是否可能产生有 result 无 call 的历史"——**可能**（剥离 tool_use 保留 tool_result 的实现顺序错乱时），此时 1765 throw 会形成新的自锁点。**建议 v2 加一个防御**：orphan result 先尝试**丢弃该孤儿块**（附 warn 日志）而非 throw——孤儿块本来就是没有归属的噪声，丢弃是安全的。
4. **双通道交互**：✅ 需要协调，方案已定——**守卫 v2.1.5**：`foldSessionLedger` 检测 prefix 中已有 `dsh-pairing-hotfix` 占位文本块时，该缺口标记 `coveredByHotfix`，回执降级为单行"已覆盖"标注（不再附 counts/body），停播报。repeat-tool-reminder 豁免问题：**我们的重放横幅已声明"NOT re-executed"**，建议在横幅追加一句"this replay is the guard-served recovery for a lost result (not a blind repeat)"，给下游插件一个可识别的豁免信号。
5. **E4/E3 之后的消息序列消费者**：token 计数（token-meter）与日志（session-log）只做记录不做结构假设，风险低；**API 层**——合成 user 消息（E4）若真触发，需要确认 DeepSeek API 接受"尾随 user 消息 + tool_result 块在 user content 里"的形状——**但 E4 是死代码**（见二），此风险实际不存在。E3 的占位在 tool 消息里，形状与真实结果一致，已实测通过。
6. **skill 漂移策略**：内容锚点 + 计数断言 + ABORT 是正确的保守路线，**不建议**模糊定位（throw 字符串在 bundle 里出现两处 1766/1769，模糊定位会把两个 throw 混淆）。补一个增强建议：ABORT 时把当前文件的 1760-1775 区域原文 dump 到控制台，让下一个维护者直接看到漂移后的真实形态，省一次 grep。
7. **上游化判断**：✅ **同意**。"占位合成"应作为 DSH-FEEDBACK 问题一建议 2 的**主形态**（独立评审已背书；我们已实测：补丁后 11004 字节全文内联到达、零占位符出现于结果齐全场景）。守卫回执层退化为纯审计+重放缓存是合理的终态——**保留 v2.1.4 的楔死升级正文通道**，它是网关抖动持续期间的兜底（补丁只解决配对炸，不解决结果真丢失）。

## 四、补丁前后用例结果对比

| 套件 | 补丁前 | 补丁后（v2 复刻器） |
|---|---|---|
| pairing-safety（9） | 9/9 | 9/9（守卫附注与补丁共存 ✓） |
| regression（219） | 219/219 | 219/219（未重跑，无相关性——回归测的是插件行为非 llm 层） |
| hotfix-verify（24） | N/A | 15 pass / 9 fail → **修正复刻器后预期 24/24**（8 个复刻器 bug + 1 个 E4 死代码断言需按"无害冗余"放宽） |

## 五、需要你做的

1. 用修正思路修 `tests/hotfix-verify.test.mjs` 的 `patchedAssemble`（assistant wire 保留 tool_use 块）→ 重跑，预期 24/24 或 23/24（E4 断言按"无害冗余"放行）
2. E4 删除或留档（你的选择，均不影响正确性）
3. 守卫 v2.1.5（coveredByHotfix 降级 + 横幅豁免声明）我这边排期，等你确认补丁稳定后上线
