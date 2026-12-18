---
name: dsh-pairing-hotfix
description: 重装/升级 DSH（npx）后重打配对校验器热修补丁：把 dsh-llm-deepseek 的 pending 校验从 throw LlmError 改为合成占位 tool_result，根治"工具结果丢失→失明→自锁"放大器。幂等、内容锚点+自由变量断言+区域哈希 epoch 戳（反 ABA）、自动备份可回滚。
---

# dsh-pairing-hotfix — DSH 配对校验器热修补丁

## 背景与边界

DSH 的 `@deepseek-ai/dsh-llm-deepseek/lib/index.js` 里有每个请求都跑的 tool_use/tool_result 配对校验器。当工具结果已结算但没进 messages 时，校验器 throw `LlmError`，上层 `dsh-agent-loop` 捕获后剥离工具结果继续发请求 → 模型全历史失明 → 按记忆重发调用 → 再配不上 → 自锁（跨重启、波及全新会话）。

本补丁把其中两个 throw 点改为**合成占位 tool_result**（含工具名、call id、"结果丢失，需要就重发"指引），让模型看到明确信号并自主恢复。**只治放大器（失明/自锁），不治初始丢失器**——打上后，丢一个结果 = 模型看到占位并重发一次，而不是全历史失明。缺失结果的守卫侧回捞契约（`lookupRecoveredResult`）已实装于 `plugin/index.js`；本 skill 只负责 wire 占位补丁。

- 保留 throw：`duplicate tool call id`（恶意形状）与 `orphan tool_result`（装配层结构性损坏的真信号）
- 语义关键：wire messages 每请求从内部历史现建，占位符每请求重新合成，会话历史零污染；模型重发后新 id 正常配对，占位符自然消失

## 何时运行

- 每次重装/升级 DSH（npx cache 刷新）之后
- 症状再现时先确认补丁是否还在：目标文件里 grep `dsh-pairing-hotfix`（命中=补丁在）
- 注意：npx 可能新建并行缓存目录，旧缓存里的补丁不会自动跟随——新目录按本 skill 全流程重打

## 步骤

1. **定位目标文件**（可能多个版本目录并存，全部检查）：glob `**/dsh-llm-deepseek/lib/index.js`，path = `%LOCALAPPDATA%\npm-cache\_npx`
2. **幂等检查**：文件里 grep `dsh-pairing-hotfix` → 命中即已打，跳过
3. **执行**：`node scripts/apply-hotfix.mjs <target>`——脚本内置四层反 ABA 防御（锚点匹配本质是 CAS：文本仍是 A ≠ 语义还是当初的 A）：四锚点各恰好命中 1 次；自由变量上下文断言；区域哈希 epoch 戳（漂移不静默通过，锚点+断言全过时只告警）；任何 ABORT 前 dump 现场区域原文
4. **语法验证**：`node --check <target>`
5. **重启 DSH**（模块在启动时加载，不重启不生效）
6. **行为验收（活体探针）**：重启后发起一次 ≥25 行的读取，正文应内联完整到达。若频繁看到 `[dsh-pairing-hotfix] ... was lost` 占位符 → 补丁工作正常，但链路仍在丢结果（可见丢失代替无声失明——设计目标）

## E4 是承重代码（勿删）

wire 数组以 assistant(tool_use) 结尾（尾部丢失形态：最新调用的结果在途丢失、turn 尚无后续消息）时，校验循环带 pending>0 直落 E4，由它注入占位——这是该形态的唯一修复，删除 E4 = 首次丢失复活为 API 层裸 throw（更糟）。脚本锚点已覆盖它，勿以"不可达"为由移除。

## 补丁后金样区域（v0.2.2-rc.5 基线）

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

机械层自洽（定位/幂等/断言/备份/ABORT dump 都在本脚本内）；行为层**故意单真相源**：行为真值在 `../../tests/hotfix-verify.test.mjs`，skill 不复制测试副本——两份真相源必然分叉，腐化后仍通过的测试比没有测试更危险。行为最终验收只能在活进程上做（步骤 6 的活体探针）。

## 回滚

`copy <target>.bak-hotfix-<ts> <target>` 然后重启 DSH。
