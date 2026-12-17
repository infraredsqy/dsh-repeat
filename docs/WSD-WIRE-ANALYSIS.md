# WSD-WIRE-ANALYSIS — dsh-llm-deepseek wire 层配对解剖 + 「守卫账本回捞」修复设计（v1）
> WS-D 线 2026-12-08 16:52。批准：统筹 16:48 裁决③（只读解剖，不动运行包）。
> 依据文件：dsh-llm-deepseek/lib/index.js（v1.2 态，42AFD5CE/131851B，2987 行）。全部行号为 v1.2 现行行号。

## 一、配对算法解剖（L1757-1775）

```js
let pending = new Set();                    // L1758 当前未配对的 tool_use id 集合
let _dshHotfixCalls = [];                   // L1759 最近一个 assistant 消息的 tool_use 块（供占位符查名字）
for (const message of messages)             // L1764 顺序扫描全量 wire 消息（每次请求从 session 历史重建）
  if (assistant) {
    calls = content.filter(type==="tool_use");       // L1765
    _dshHotfixCalls = calls;                         // L1766
    pending = new Set(calls.map(id));                // L1767 【重_assign_，非合并】
    if (pending.size !== calls.length) throw LlmError("duplicate tool call id");   // L1768
  } else if (user) {
    results = content.filter(type==="tool_result");  // L1770
    for (r of results) if (!pending.delete(r.tool_use_id))
      throw LlmError("tool result has no matching call");                            // L1771 【孤儿结果=硬失败，未修】
    if (pending.size > 0) { results.push(...placeholder(每个未配对 id)); pending.clear(); }  // L1772 【hotfix：缺结果→占位兜底】
    message.content = [results, ...其余块];          // L1773
  }
if (pending.size > 0) messages.push({role:"user", content: 占位...});  // L1775 【hotfix：尾部未闭合调用→占位】
```

## 二、两种失效模式（楔死机制收敛）

**模式 1（缺结果）**：assistant 声明调用 A,B → user 只带 A 的结果 → L1771 正常 delete(A)，pending={B} → L1772 hotfix 注入 placeholder(B)。
→ v1.1 已兜底：模型至少看到「A 真结果 + B 占位」，不再 throw。**非当前楔死主因**。

**模式 2（孤儿结果）**：user 消息携带 tool_result，其 id 不在当前 pending 中 → **L1771 直接 throw LlmError → 整个请求硬失败**。
孤儿成因（候选，按可能性排序）：
- (a) **重放降级丢 tool_use 块**：L1741 `assistant(message, options.model, onReplayDegrade)` —— 历史重建时若 assistant 消息被降级（如流式重放不可用），tool_use 块可能被丢弃/变形 → pending 里根本没有该 id → 其结果成孤儿。**每次请求重建 history 时重复触发 = 每调用复现 = 与守卫实测「直达率 0%、每次调用复现」吻合**。
- (b) 跨轮迟到结果：结果 A 迟到时 pending 已被新 assistant 的调用重_assign → A 成孤儿 → throw（同 L1771）。
- (c) 顺序异常（user 结果先于 assistant 调用进入 wire 数组）——上游组装正常时不应发生（A17 对账已证 session 层顺序健康）。

**楔死放大器**：模式 2 的 throw 使请求整体失败 → 循环重试 → 历史重建仍降级丢块 → 再 throw → 模型持续收不到任何内容（盲转）。守卫账本里有真结果但请求根本没发出去/被拒——这就是「结算 ok 但模型失明」的全链路。

## 三、修复设计：「配对失败→守卫账本回捞真结果（占位仅兜底）」

### 3.1 修复点 R-W1（L1771 孤儿结果容错 + 回捞）
把孤儿 throw 改为三段式：
1. **回捞**：`toolLedger.lookup(tool_use_id)` → 若账本有真结果体 → 注入该真结果（不 throw、不占位）；
2. **配对修复**：若账本无该 id 的调用元数据（name），合成**最小 assistant tool_use 块**（id + name="recovered"）插入该 user 消息之前，使 API 配对契约成立，原结果照发；
3. **兜底**：两者皆失败才保留现行为（throw 或占位），但 throw 前必须先走 1/2。

### 3.2 修复点 R-W2（L1764-1768 降级保块）
`assistant()` 重放降级时**永不丢弃 tool_use 块**（降级可丢文本/思考块，tool_use 块必须原样保留 id+name+arguments）——从源头消灭孤儿。
（此点属 llm-deepseek 域核心修复，优先级高于 R-W1。）

### 3.3 守卫账本接口（跨插件契约，归 WS-G 定义）
- 提议：`connection.options.toolLedgerBridge = { lookup(id) → {name, content, isError} | null }`
- dsh-llm-deepseek 仅声明可选依赖（无 bridge 时退化为现 v1.2 行为=占位兜底，向后兼容）；
- bridge 实现由 tool-ledger-guard 注入（其进程内账本已有全部真结果——证据链既定结论）。

### 3.4 验收口径（替代直达率）
- 正向：楔死窗内，模型实际收到真结果体（守卫账本发出计数 vs 模型上下文含该 id 结果）≥1 次/场景；
- 占位体仅允许在「账本亦无该 id」时出现；
- 三套件回归（230/230+24/24+9/9）在补丁落盘门槛不变。

## 四、边界与归属
- 本文件为**设计草案**（v1），未落运行包、未安装；实施须用户批准。
- R-W2 属 dsh-llm-deepseek 核心域（WS-D 主责）；R-W1 的 bridge 契约归 WS-G 定义；三方法可分期：先 R-W2（消灭孤儿源头）→ 观察 → 需要时 R-W1（回捞）。
- A-prime（abe27dff）维持 SHELVED，仅留档。
