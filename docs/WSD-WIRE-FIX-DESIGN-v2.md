# WSD-WIRE-FIX-DESIGN-v2 — P1/P2 实施细化（设计+草案脚本，不落运行包）
> WS-D 线 2026-12-08 17:06。批准链：用户 16:50 批准转向 wire 层 → 统筹 16:55 续办令。
> 上游文档：WSD-WIRE-ANALYSIS.md（d75ebb55，配对解剖与三支柱）。
> 契约对齐：WS-G lookupRecoveredResult（案卷 252-255 行设计块）× 我方 resultRecoveryHook 草案，差异点已列案卷 #257。

## 一、P2 钩子契约（定稿建议形，采纳 WS-G 形态）

### 1.1 接口签名（对齐后）
```js
// llm-deepseek 侧消费（serialize 内，L1758 后可取）
// 形态：lookupRecoveredResult(session, callId) →
//   { found: true,  kind: "result"|"error", isError: boolean, bodyFull: string, name?: string }
//   | { found: false }
// 约定：同步、不得抛异常（内部 try/catch 全吞→{found:false}）、≤数毫秒、幂等只读。
```
- **跨插件注册形态**：守卫插件激活时向 `globalThis.__dshWireResultRecovery` 写入闭包（单槽+版本戳 `{fn, epoch, owner:"tool-ledger-guard@2.1.x"}`）；llm-deepseek 侧调用前校验 `owner` 与 `fn` 存在性，try/catch 包裹。单槽多写以 epoch 新者胜（当前仅一个守卫，无竞争实况）。
- **session 参数**：供守卫按会话隔离账本查询（守卫自身持有 session 标识映射）；llm-deepseek 传入当前会话可用的标识（connection/sessionId，具体可传 serialize 可得的任何 session 指纹，由守卫忽略或使用）。

### 1.2 与我方原草案差异点（均已按 WS-G 形收敛，详见案卷 #257）
①签名带 session 上下文（采纳）；②返回形态 {found,kind,isError,bodyFull}（采纳，name? 增补字段待 WS-G 确认是否需要——占位文案工厂 _dshHotfixPlaceholder 需要 name，若无则回退 "tool"）；③未命中行为一致（→v1.2 占位兜底）；④有界保留（bodyPreview≤800B 是现状，bodyFull 完整回捞需守卫侧新增有界保留：单条上限/会话 LRU/脱敏——守卫侧工作量，llm-deepseek 无改动）。

### 1.3 注入点与调用时机（两处）
- **调用点 A（L1771 孤儿容错，P1）**：`pending.delete(id)` 失败时不再 throw——先调 lookupRecoveredResult(session,id) 补全元数据（name），保留该孤儿结果块照常进 messages；若 WS-G 后续要求强契约，可退化为「合成同名占位 assistant 骨架」修复 API 形（默认建议：直接保留，DeepSeek 线格式按 assistant+user 交替即可，孤儿结果块本身是合法 user content）。
- **调用点 B（L1772 缺结果回捞，P2 主用例）**：`pending.size>0` 时逐 id 先查 lookupRecoveredResult——found→注入真身（tool_use_id=id, content=bodyFull, is_error=isError）；未 found→现有 _dshHotfixPlaceholder(id) 兜底。L1775 尾部同理。

## 二、P1 孤儿容错（修改规格）

### 2.1 锚点（v1.2 态现行文本，唯一）
- find: `for (const result of results) if (!pending.delete(result.tool_use_id)) throw new LlmError("DeepSeek Messages tool result has no matching call", "INVALID_REQUEST");`
- replace:
```js
for (const result of results) if (!pending.delete(result.tool_use_id)) { try{__wsdWireLog('P1 orphan result kept id='+result.tool_use_id)}catch{} }
```
- 语义：孤儿结果不再中断请求；保留原块（配对信息完整保留在 user content 内，模型可见）。原 LlmError 语义由守卫回执/老化计数器另行跟踪（守卫已有）。

### 2.2 探针（同步加一枚 wire 级锚点）
- `__wsdWireLog`：与 A 系探针同款 appendFileSync 机制，日志复用 wsd-probe.log（前缀 W12 区分）；记录 P1 触发与 P2 命中/未命中事件（`P2 recover id=X hit=true/false`）——这是「占位兜底率→真身回捞率」验收的度量基础。

## 三、P2 缺结果回捞（修改规格）

### 3.1 L1772 锚点改造
- find（现文本）: `if (pending.size > 0) { for (const id of [...pending]) results.push(_dshHotfixPlaceholder(id)); pending = /* @__PURE__ */ new Set(); } // dsh-pairing-hotfix`
- replace（设计形）:
```js
if (pending.size > 0) { for (const id of [...pending]) { const r = __dshRecover(id); if (r) results.push({ type: "tool_result", tool_use_id: id, content: r.bodyFull, ...(r.isError?{is_error:true}:{}) }); else results.push(_dshHotfixPlaceholder(id)); } pending = new Set(); } // dsh-pairing-hotfix v1.3
```
- `__dshRecover(id)`：脚本注入的小包装——取 `globalThis.__dshWireResultRecovery?.fn`，try/catch 调 `fn(session,id)`，返回 `{bodyFull,isError}` 或 null；L1775 同构处理（尾部新 user 消息场景）。

## 四、草案脚本清单（待统筹批后产出，全部 staging 干跑+node --check，不落包）
- WSD-wirefix-p12.js：三锚点（P1 L1771 容错 / P2 L1772 回捞优先 / P2' L1775 同构）+ __wsdWireLog 探针注入 + __dshRecover 包装注入（L1758 区域）+ 区域哈希 epoch manifest（沿用 v1.4 机制）+ 备份名 .bak-hf-v13。
- 回归门槛：三套件（230/230+24/24+9/9，命令定位待实施时进行）+ 行为验收两指标：占位兜底率（P2 miss/总）与真身回捞率（P2 hit/总），由 __wsdWireLog 的 P2 事件统计。

## 五、风险与开放项
- R1 bodyFull 泄漏面：守卫侧有界保留（单条上限/LRU/脱敏）是 P2 前置，未就绪则 P2 降级为只回捞 bodyPreview（≤800B，标注 truncated）。
- R2 API 契约：孤儿结果保留后，DeepSeek 端是否接受无前置 assistant tool_use 的 tool_result？线格式上 user 消息含 tool_result 块为此前既有形态（L1770 已从 user content 过滤而来），风险低但需三套件/实盘回归确认。
- R3 钩子异常面：守卫 fn 抛错/挂起（同步调用无超时）→ __dshRecover 全 catch 兜底为 null，最坏退化为 v1.2 现状，无新增故障面。
