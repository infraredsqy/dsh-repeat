# WSD-INSTRUMENT-PLAN — deriveMessages/commit 派发层插桩方案（WS-D 线 v1.1）

> 日期 2026-12-08 14:26。目标包：`%LOCALAPPDATA%\npm-cache\_npx\b86ed90107c62dab\node_modules\@deepseek-ai\dsh-session\lib\index.js`（97640B，ESM）。
> 交付物：本方案 + `WSD-probe-patch.js` v1.1（md5 4ed09066，5909B，72 行，工作区 dsh_repeat 下）+ staging 副本 `wsd-staging\dsh-session.index.patched.mjs`（98920B，node --check OK）。
> 纪律：默认只读运行包（staging 干跑）；仅 `--install` 才写回，且须统筹授权；幂等（源含 `__wsdLog` 即跳过）。

## ① contentGeneration bump 点清单（结论）

全局唯一两处，均在 dsh-session/lib/index.js（applySurfacePlan 内）：
- **L478**：`state.contentGeneration += 1;` —— replace 分支（同分支 L476 `nodes.splice(startIdx, endIdx-startIdx+1, seq)`、L477 `replaceGeneration += 1`）
- **L482**：`state.contentGeneration += 1;` —— project 分支（L480 `projectedMessages.set(seq, message)`、L481 `projections.add`）
- append 分支（L474 `state.nodes.push(plan.seq)`）**不 bump**，靠增量游标消化（设计如此）
- L284 初始化 0；L589-592 getter 只读；L1756 derive 侧仅读取
- 其余包零赋值：dsh-agent(0)、dsh-agent-loop(仅 3 读：L550/865/1033)、dsh-session-projection(0)、dsh-session-projection-cache(0)、dsh 主包 lib 无 index.js（入口 bin*.js / plugin-*.js / profile-boot.js）

## ② 投影表与 null 条件（结论）

**derive 侧**（模块级 `deriveEventMessage` L218-231，原文）：
```js
function deriveEventMessage(event, projectedMessages) {
	const projected = projectedMessages?.get(event.seq);
	if (projected !== void 0) return projected;
	switch (event.type) {
		case "user/message": return event.data;
		case "system/message":
		case "developer/message":
		case "assistant/message":
			if (event.data.message.content.length === 0) return null;
			return event.data.message;
		case "tool/result": return event.data.message;   // ← 无空内容校验
		default: return null;
	}
}
```
→ **tool/result 在 derive 侧永不返回 null**。丢失必在更上游（commit 侧）。

**commit 侧**（planSurfaceEvent L426-466，事件→plan 的裁判）：
1. L427 seq 不连续 → throw（与楔死无关）
2. L434 `projections.find((item) => item.type === event.type)` **精确类型匹配投影**；命中 → `kind:"project"`（L437-448）——**seq 不入 nodes，只写 projectedMessages**（投影=「改写已入列节点」机制）
3. L450 `MESSAGE_PROJECTION_EVENT_TYPES = new Set(["image/offload"])`（L145）——仅 image/offload 无投影才 throw；**tool/result 不在其中 → 路径 B（throw 被吞）排除**
4. L451 surfaceOp undefined → 返回 undefined plan → 事件入 log 不入 nodes（log-only 通道）
5. L452-455 surfaceOp "append" → `kind:"append"` 入 nodes
6. L456-466 replace 路径（含 L458 assertToolResultRewrite：tool/result 改写必须恰好重写一个现存 tool/result 节点）

**surfaceOp 来源**：validateSurfaceMetadata(L358) → `surfaceOpOf(event)`(L299)。`SURFACE_EVENT_TYPES`（L158-164）= {system/developer/user/assistant message, **tool/result**} 五类消息事件 → 默认应判 append。

**丢失路径定锤状态**：
- 路径 B（L450 throw 吞点）：**排除**（白名单不含 tool/result）
- 路径 A（surfaceOp undefined 隐形）：默认排除（tool/result ∈ SURFACE_EVENT_TYPES），除非 surfaceOpOf 有例外分支（本体正文待最后核验，已探 L299）
- **剩余头号候选：投影误注册**——若某插件向 ctx.sessionProjections 注册了 `type:"tool/result"` 的投影且其 project() 返回空/异常，seq 走 project 路径不入 nodes → deriveMessages 增量 slice 永久跳过 → 工具结果静默消失。运行时注册表内容（this.projections，构造注入 L531；sessionProjections 注册点散布：dsh-action-cards×2、dsh-agent×2(L439/479)、dsh-agent-loop×3(L1318/1355/1356)、dsh-agent-preset-registry×1）——**插桩 A5 锚点现场抓 plan.kind 与 projN 即可实锤**
- 次候选：_processDelta 的 _pendingPlan 边界（L616-619）

## ③ 插桩方案（本文件核心交付）

**锚点清单**（10 处，行号=补丁前；匹配串均为单行唯一原文摘录）：

| id | 行 | 原文摘录 | 打点内容 |
|----|----|----------|----------|
| A0 | 218 | `function deriveEventMessage(event, projectedMessages) {` | （前插）import fs + __wsdLog 助手 |
| A1 | 1756 | `const generation = surface.contentGeneration;` | derive 入口：nodes/gen/cursor/derived/log 长度 |
| A2 | 1763 | `const msg = this.deriveEventMessage(this.log[seq]);` | 每节点：seq/type/msg ok:role或NULL |
| A3 | 1766 | `this.derivedNodes = nodes.length;` | 游标推进前后差 |
| A4 | 228 | `case "tool/result": return event.data.message;` | tool/result 投影出口 → ok/NULL |
| A4b | 220 | `if (projected !== void 0) return projected;` | projectedMessages 命中 |
| A5 | 545 | `plan: planSurfaceEvent(this._state, event, ...)` | **commit 侧：event.type→plan.kind(NONE/append/replace/project)+projN** |
| A6 | 474 | `if (plan?.kind === "append") state.nodes.push(plan.seq);` | applySurfacePlan：planKind/bump 标记 |
| A7 | 480 | `for (const [seq, message] of plan.messages) state.projectedMessages.set(seq, message);` | project 写入条数 |
| A8 | 450 | `if (MESSAGE_PROJECTION_EVENT_TYPES.has(event.type)) throw ...` | 无投影 throw 候选类型 |

**判读要点**（楔死复现窗内）：
- A5 `plan=NONE type=tool/result` → 路径 A 实锤（surfaceOp 被谁判 undefined）
- A5 `plan=project projN≥1` 且无对应 A2 迭代 → 投影误注册路径实锤（seq 不入 nodes）
- A4 `->NULL` → derive 侧数据缺陷（event.data.message 缺失）
- A1 `cursor>nodes.length`（游标超配）→ 历史游标错位证据

**脚本用法**：`node WSD-probe-patch.js`（staging 干跑+语法验证）；`node WSD-probe-patch.js --install`（备份为 index.js.wsd-bak-v1 后写回，须统筹授权）。探针输出 → `dsh_repeat\wsd-probe.log`（行首时间戳+pid；globalThis.WSD_PROBE_LOG 可改道）。日志无轮转，超限手动清理。

**验证结果**：v1.0 干跑 anchors=10/10 命中但 syntax=FAIL@helper（ESM 严格模式下路径单反斜杠 `\6` 成非法八进制转义）；v1.1 修复（发射前双反斜杠）后 **STAGED 98920B + node --check syntax=OK（node v24.18.0）**。

## ④ 热补丁布局（结论）

- **运行时实际加载 = npx 缓存内副本**：`@deepseek-ai/dsh-llm-deepseek/lib/index.js` MD5 **3B05A5AA**，含 **3 处 dsh-pairing-hotfix 标记**；该目录为真实目录（非 junction/symlink）
- `C:\Users\ZhaoHan.Xue\.dsh\llm-deepseek` 仅含 `files-v3.json`（3130B，运行态数据）——**与热补丁加载无关**
- npx 刷新（缓存换 key/清缓存）会冲掉 lib 内补丁 → 需 dsh-pairing-hotfix skill 重打（幂等、锚点+区域哈希反 ABA，机制已备）

## 重启窗口条件建议（供统筹裁决）

1. **单次重启合并激活**（裁决#1 纪律）：守卫线 v2.1.8 就绪 + 本插桩获 `--install` 授权后，同一次重启完成（守卫升级 + 派发层探针一次上线）。
2. **不必等扇动窗结束**：探针写文件日志（wsd-probe.log），楔死现场数据落盘即可离线分析；重启反而会清内存态，落盘优先。
3. **--install 前置**：wsg-guard 对守卫插件安装位的并行写完成（文件域隔离：本线只写 dsh_repeat 与（授权后）dsh-session/lib）。
4. 探针观察期建议：重启后 ≥1 个楔死窗（含至少一次 coveredByHotfix 触发）再评估拆除/转正式修复。

## v1.3 双目标干跑（14:36 验收）
- WSD-probe-patch.js v1.3（md5 27BF84E7/7861B/84行）：T1=dsh-session/lib/index.js 锚A0-A8(10) + T2=dsh-agent-loop/lib/index.js 锚A9/A9d/A10/A10b(4)；各包独立helper注入+独立staging+独立node --check。
- 干跑：T1=STAGED anchors=10 syntax=OK；T2=STAGED anchors=4 syntax=OK（14/14命中）。v1.2 MISS根因=单目标脚本，A9系锚点在agent-loop包。
- 新锚点：A9 step ok/THREW；A9d observe事件流；A10 recoveryResults n；A10b AggregateError兜底也败。

## 热补丁占位符契约（运行中实测，供hotfix v1.2与守卫§5核对）
- 原文（dsh-llm-deepseek/lib/index.js L1762 _dshHotfixPlaceholder）：
  [dsh-pairing-hotfix] tool result for {toolName} (call {id}) was lost in delivery. If you need its output, re-issue the call; otherwise continue.
- 注入点L1772（pending清空逐id注入tool_result）+L1775（user消息尾批量）。结构：type=tool_result+tool_use_id+content；含[dsh-pairing-hotfix]前缀+call id+工具名；无original_call_id/时间/终止标记。
- 统筹裁决（hotfix v1.2采用）：保留前缀；增original_call_id结构化字段与>> outcome:终止标记；re-issue指引保留。

## 锚点兼容性（统筹②问）
- 干跑即兼容证明：锚点逐字匹配当前磁盘运行文件；dsh-session 0处dsh-pairing-hotfix标记（与dsh-llm-deepseek 3处零交集），插桩与热补丁无冲突。
- ToolCallRecovery本体=dsh-session L848（pendingCalls Map+observe+results；哨兵TOOL_NOT_STARTED/TOOL_OUTCOME_UNKNOWN）。
- tool/result append全景3处：dsh-tools/lib/pipeline.js:199(主结算)、dsh-agent-loop:784(recovery兜底)、dsh-compaction-tool-result-pruner:167(压缩重写)。
