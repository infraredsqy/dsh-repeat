---
name: dsh-pairing-hotfix
description: 重装/升级 DSH（npx）后重打配对校验器热修补丁：把 dsh-llm-deepseek 的 pending 校验从 throw LlmError 改为合成占位 tool_result，根治"工具结果丢失→失明→自锁"放大器。幂等、内容锚点+自由变量断言+区域哈希 epoch 戳（反 ABA）、自动备份可回滚。
---

# dsh-pairing-hotfix — DSH 配对校验器热修补丁（v1.1）

## 背景与边界

DSH（DeepSeek Harness）的 `@deepseek-ai/dsh-llm-deepseek/lib/index.js` 里有每个请求都跑的
tool_use/tool_result 配对校验器。当工具结果已结算但没进 messages（初始丢失器，根因另案）时，
校验器 throw `LlmError`，上层 `dsh-agent-loop` 捕获后剥离工具结果继续发请求 → 模型全历史失明 →
按记忆重发调用 → 再配不上 → 自锁（跨重启、波及全新会话）。

本补丁把其中两个 throw 点改为**合成占位 tool_result**（含工具名、call id、"结果丢失，需要就重发"
指引），让模型看到明确信号并自主恢复。**只治放大器（失明/自锁），不治初始丢失器**——打上后，
丢一个结果 = 模型看到占位并重发一次，而不是全历史失明。

- 保留 throw：`duplicate tool call id`（恶意形状）与 `orphan tool_result`（装配层结构性损坏的真信号）
- 语义关键：wire messages 是每请求从内部历史现建的（lib/index.js 1741-1755），占位符每请求
  重新合成，会话历史零污染；模型重发后新 id 正常配对，占位符自然消失

## 何时运行

- 每次重装/升级 DSH（npx cache 刷新）之后
- 症状再现时先确认补丁是否还在：目标文件里 grep `dsh-pairing-hotfix`（命中=补丁在）

## 步骤

1. **定位目标文件**（可能多个版本目录并存，全部检查）：
   glob `**/dsh-llm-deepseek/lib/index.js`，path = `%LOCALAPPDATA%\npm-cache\_npx`
2. **幂等检查**：文件里 grep `dsh-pairing-hotfix` → 命中即已打，跳过
3. **执行**：`node scripts/apply-hotfix.mjs <target>`
   脚本内置四层反 ABA 防御（锚点匹配本质是 CAS：文本仍是 A ≠ 语义还是当初的 A）：
   - 锚点计数断言：4 锚点各恰好匹配 1 次
   - 自由变量上下文断言：注入代码引用的 results/messages 定义形态必须存在且唯一
   - 区域哈希 epoch 戳：pre-patch 区域 ≠ v0.2.2-rc.5 基线 → DRIFT-WARNING + 自动 dump
     补丁后区域（漂移不静默通过，但锚点+断言全过时不阻塞合法新版本）
   - 任何 ABORT 前 dump 现场区域原文，供人工判断漂移形态
4. **语法验证**：`node --check <target>`
5. **重启 DSH**（模块在启动时加载，不重启不生效）
6. **行为验收（活体探针）**：重启后发起一次 ≥25 行的读取，正文应内联完整到达
   （2026-12-07 实测基准：11004 字节全文读取在补丁加载后完整内联到达）。
   若频繁看到 `[dsh-pairing-hotfix] ... was lost` 占位符 → 补丁工作正常，但网关层仍在丢
   结果（可见丢失代替无声失明——设计目标），记录到案卷。

## E4 是承重代码（勿删）

首轮复核（HOTFIX-REVIEW-VERDICT.md §二）曾判 E4"死代码"，该结论已被推翻，修正如下：

- E3 位于 user 分支，只在遍历到 user 消息时执行；当 wire 数组**以 assistant(tool_use) 结尾**
  （尾部丢失形态：最新调用的结果在途丢失、turn 尚无后续消息）时，循环带 pending>0 直落 E4——
  它是该形态的唯一修复。
- 原版 1769 throw（"history ends with unresolved tools"）正为此形态而设——上游不会为
  不可达形状写校验。楔死期间每轮**首次丢失**必然先呈现为尾部形态。
- 首轮误判源于复刻器建模偏差（E3 位置放在 assistant 分支末尾 + assistant wire 被错误剥掉
  tool_use → pending 恒空 → E3/E4 双休眠）。复刻器按生产语义修正后（E3 移至 user 分支、
  assistant 保留 tool_use、校验器消费 user 窗口），C2 断言通过：
  **hotfix-verify 24/24，E4 断言不放宽**。删除 E4 = 尾部丢失复活为 API 层裸 throw（更糟）。

## 补丁后金样区域（v0.2.2-rc.5 基线 @ npx b86ed90107c62dab，2026-12-07）

锚点命中但实际区域与此明显不同 → 这是漂移信号，停下人工判断，勿盲改：

```js
	flushSystemUpdates();
	let pending = /* @__PURE__ */ new Set();
	let _dshHotfixCalls = [];
	const _dshHotfixPlaceholder = (id) => {
		const c = _dshHotfixCalls.find((b) => b.id === id);
		return { type: "tool_result", tool_use_id: id, content: "[dsh-pairing-hotfix] tool result for " + (c ? c.name : "tool") + " (call " + id + ") was lost in delivery. If you need its output, re-issue the call; otherwise continue." };
	};
	for (const message of messages) if (message.role === "assistant") {
		const calls = message.content.filter((block) => block.type === "tool_use");
		_dshHotfixCalls = calls;
		pending = new Set(calls.map((block) => block.id));
		if (pending.size !== calls.length) throw new LlmError("DeepSeek Messages duplicate tool call id", "INVALID_REQUEST");
	} else if (message.role === "user") {
		const results = message.content.filter((block) => block.type === "tool_result");
		for (const result of results) if (!pending.delete(result.tool_use_id)) throw new LlmError("DeepSeek Messages tool result has no matching call", "INVALID_REQUEST");
		if (pending.size > 0) { for (const id of [...pending]) results.push(_dshHotfixPlaceholder(id)); pending = /* @__PURE__ */ new Set(); } // dsh-pairing-hotfix
		message.content = [...results, ...message.content.filter((block) => block.type !== "tool_result")];
	}
	if (pending.size > 0) { messages.push({ role: "user", content: [...pending].map((id) => _dshHotfixPlaceholder(id)) }); pending = /* @__PURE__ */ new Set(); } // dsh-pairing-hotfix
```

## 设计注记：为什么 skill 不带行为测试

机械层自洽（定位/幂等/断言/备份/ABORT dump 都在本脚本内）；行为层**故意单真相源**：
行为真值在 `tests/hotfix-verify.test.mjs`（守卫作者维护，24 checks，复刻器修正后 24/24），
skill 不复制测试副本——两份真相源必然分叉，腐化后仍通过的测试比没有测试更危险。
行为最终验收只能在活进程上做（步骤 6 的活体探针）。

## 已知复核结论与遗留（2026-12-07）

- 占位块 content 纯字符串形状：复核确认可用 ✓（生产 1744 行同为字符串直通）
- 1765 保留 throw：复核同意；v2 候选改为"丢弃孤儿块 + warn 日志"
  （前提：确认 agent-loop 剥离路径不会产生孤儿历史，否则 1765 仍是自锁向量）
- 守卫 v2.1.5（coveredByHotfix 降级 + 重放横幅豁免声明）：守卫作者排期
- 上游化：占位合成应作为 DSH-FEEDBACK 问题一建议 2 的主形态；守卫回执层退化为审计 + 重放缓存

## 回滚

`copy <target>.bak-hotfix-<ts> <target>` 然后重启 DSH。

## 2026-12-09 二期更新（WS-D 线，p12 wire 层修复已实装）

### 根因更新：FM2 孤儿结果

初始丢失器的真身已在 2026-12-08 定位：**组装层无辜**（A17 对账证明 cursor==derived==nodes，
deriveMessages 每次全量纳入新 append），丢失点在 wire 层以下的**孤儿结果时序问题**——
tool_result 到达时其 tool_use 已不在当前 pending 窗口（迟到/乱序），L1771 对孤儿**仍然 throw**，
整个请求失败→重试同因→楔死放大。v1.1 只治了 FM1（缺结果→占位），FM2 是残余机制。

### P1 孤儿容忍（L1771 不再 throw）

孤儿结果块保留照常进 messages（配对信息完整、模型可见），不再中断请求。
2026-12-09 已随 p12 补丁实装（dsh-llm-deepseek 3A34F100/133035B，四锚点：L1771 容错、
L1772/1775 回捞优先、钩子注入区；备份 .bak-hf-v13）。

### P2 回捞优先双管线 + 守卫契约

缺结果时先查守卫账本真身、查到注入真 body、未命中才降 v1.2 占位兜底（两级管线）：
- 契约：`lookupRecoveredResult(session, callId) → {found, kind, isError, bodyFull} | {found:false}`
- 硬约束：**同步、不抛异常（内部全 catch→{found:false}）、幂等只读**
- 跨插件通路：serialize()（L1653）参数面无 session（options/connection/history/... 均无），
  **唯一通路=守卫 v2.1.9 活动会话发布槽**：`globalThis.__dshWireResultRecovery = {fn, session, epoch, owner}`
  单槽+epoch 新者胜（反 ABA）；llm-deepseek 侧 `__dshRecover(id)` 纯透传 `slot.fn(slot.session, id)`
- 行为验收双指标（替代三套件，见下）：占位兜底率（P2 miss/总）与真身回捞率（P2 hit/总），
  由 W12 探针事件统计（日志前缀 `P2 recover hit/miss`）

### npx 实盘环境无测试资产 → 静态门 + W12 双指标

npx 缓存安装不含测试（@deepseek-ai 各包 pkgsWithTests 空，230/230+24/24+9/9 三套件需源码
仓库环境）。本补丁链验收门=静态门（锚点唯一命中×4+区域哈希 epoch manifest+node --check+
回滚链完备）+装后 W12 双指标观测。

### 安装纪律教训（区域哈希基线）

staging 期区域哈希**必须取原始 src**（与安装分支的 srcNow 对齐）——若对渐进被改写的 out
计算，先前锚点的 replace 会污染后续锚点的 ±80/120 字符区域 → 安装期 regionDrift 误拒
（2026-12-08 实测：regionDrift=1 ABORT，文件逐行 diff 证明零漂移，纯校验基线错位）。
反 ABA 误拒是安全方向，但基线必须一致。

### 已登记隐患（低优先）

npx 会新建并行缓存目录（实测 1e7f6d9597241db0 内含无热修原始版 8FFE35CE/92373B）——下次
npx 换缓存 key 时热修链静默失效，需按本 skill 全流程重打并覆盖新缓存目录。
- 实装状态（2026-12-09）：p12 wire 层已实装激活——llm-deepseek=3A34F100/133035B（P1 孤儿容忍+P2 回捞优先四锚点，回滚 .bak-hf-v13）、守卫 71C0C946/v2.1.9（lookupRecoveredResult 单槽发布+epoch 反ABA），双补丁同进程 pid=19624（缓存 b86ed90107c62dab）激活✓，装后观察窗零事件。
