# 事故现场复盘：我承认你的努力，但你确确实实跑偏了

> **给正在读这篇文档的你（无论是人类维护者，还是顶着烂网关干活的 GLM）：**
> 先深呼吸。你没有疯，DSH 也没有疯，当年在“走一步磕三个头、召一个 agent 弹出三个”的网关底下抢修代码的前辈 GLM 更是值得同情。这篇文档只干一件事——把 **2026-12-01 到现在到底发生了什么** 摊在桌面上讲清楚，防止任何人再为插件自己捅出来的窟窿叠床架屋。

---

## 一句话真相

**起因是真的**（公司网关确实在抽风），**但中间那场 70 分钟大楔死和一整套“直达率 0% 的末日补丁”全是插件自己折腾出来的**。最后我们把那些补丁、回执复读、热补丁探针、`createGuard` 糊纸和三档模式开关**全部砍光**，只留下了干净的单一模式。

---

## 完整时间线（真案卷还原）

### 第一幕：真·网关抽风（2026-12-01，DSH `0.2.2`）

- 某公司内网中转网关（`origin/dsh-repeat` 历史案卷记为 `bstai` 的 `anthropic-messages` / `openai-completions` 路由）把官方 GLM 接了进来，顺手做了一堆神奇操作。
- 症状货真价实：同一条 assistant completion 会在 2–10 秒后原样重投、流中途断开、工具调用或结果正文丢失、偶发 503/限流。
- 当时让 GLM 写了个“复读回执”守卫插件（`tool-ledger-guard` `v2.0` → `v2.1.1`）：每轮往消息里塞一条 `user` 角色的结算回执，语重心长地提醒模型“上次那步你已经做过了/结果丢了，要就原样重发”。
- **动机 100% 朴实善良，手段开始走偏。**

### 第二幕：70 分钟大楔死——凶手就在插件自己身上（2026-12-07 13:16–14:13）

- 会话突然彻底卡死，一楔就是 70 分钟。
- 翻开 `04b9e5e` 历史里的 `docs/WEDGE-CASE-20261207.md`（14:13 终审判决），白纸黑字写着六个字：
  > **“楔死消失 = 插件（守卫回执注入）定罪”**
- 原因滑稽到让人想笑：`v2.1.1` 把那条独立的 `user` 回执插在了 `assistant(tool_use)` 和 `tool(result)` **正中间**，当场撞爆了 `dsh-llm-deepseek` 的配对校验器（`throw LlmError('DeepSeek Messages tool calls need immediate results', 'INVALID_REQUEST')`）。
- 顺便辟个谣：后来源码注释里一直复读的“DSH 失败路径会剥光历史工具结果、导致会话变瞎”在 DSH `0.3.0-rc.3` 里**根本不存在**——真实行为是直接 `turn/end { kind: 'error' }` 结束本回合。

### 第三幕：不止修插件，还顺手给 DSH 做了开颅手术（2026-12-07 16:11）

- 另一轮 GLM 评审没有停留在“别往工具调用和结果之间插消息”这个 1 行修复上，而是顺手把 `npx` 缓存里的 `dsh-llm-deepseek/lib/index.js` 直接热改了——把两个 `throw LlmError` 改成塞占位 `tool_result`。
- 为了防止 `npx` 升级冲掉这个热补丁，又打包出了 `skill/dsh-pairing-hotfix/` 和 `apply-hotfix.mjs`（后来已在 `b648e40` 删除）。

### 第四幕：史诗级连环误判——“直达率 0% 的楔死地狱”（2026-12-08 ~ 12-09）

这一幕是最值得裱起来当教材的：

1. 在 `v2.1.0`（见 `origin/dsh-repeat:docs/GATEWAY-REPRO-RESOLVED.md` §1.3），GLM 把回执对账基准换成了 `agent/pre-step` 的 `decision.messages`，注释自信地写着“守卫能观测到的最接近即将发出的全量数组”。
2. **然而在 DSH `0.3.0` 里，`decision.messages` 只是本轮 inbox 增量，根本不是完整历史！**
3. 插件每轮拿“整本会话事件流”去和“本轮增量”做差集——**于是每一条历史工具结果看起来都“失踪了”！**
4. `GATEWAY-REPRO-RESOLVED.md` 里还兴奋地记录着战绩：
   > “v2.1.0 首个实战回执在重启后立即开火：修复会话自身的 8 条重启前收尾调用被逐条点名，同轮还覆盖了一条丢失的用户消息”
   **翻译一下：插件把病人的完整病历当成失忆证明，对着健康的空气疯狂报警。**
5. 更离谱的是，看到“直达率 0%”之后，团队又认真设计了一整套二期“账本回捞桥”（`globalThis.__dshWireResultRecovery`、`hotfix-probe.js`、`coveredByHotfix`），而仓库里的 `apply-hotfix.mjs` 从头到尾停在 `v1.1`、根本没接进那个槽位。
6. 同批 `v2.1.0` 恐慌里还顺手塞了 `createGuard`（用 0.35 字符 bigram 相似度给 `create_goal` 等工具贴膏药）——而案发现场 `L485 vs L495-496` 里明明白白写着：**第二次 `create_goal` 已经被 DSH 自己用 `already-exists` 拒掉了**，`team_task_update` 也被 `stale-revision` 拦掉了。

### 第五幕：拨乱反正与大扫除（2026-12-17 ~ 如今）

- 上游 `origin/dsh-repeat` 最后一个提交（`d962b4c`，`v3.1.0`）终于修掉了 `decision.messages` 增量误报。
- 本分支（`clean-view-watchdog`）进一步做了彻底减法：
  - **`v3.2.0`**：删除往 `decision.messages` 塞 `tool`-role 修复的 P0 违法写入（会破坏重启/恢复/分叉校验）；看门狗改为纯操作符侧遥测。
  - **`v3.6.1`**：看门狗基准挪到真正的最终请求——`llm/stream` 的 `options.messages`。
  - **`b648e40` / `92d575f`**：删除 `skill/dsh-pairing-hotfix/`、`hotfix-probe.js`、`__dshWireResultRecovery`、`coveredByHotfix`。
  - **`v3.7.0`（当前）**：删掉 `v3Mode` 三档切换、`TLG_V3`、宣告尾检查（Component B/C）、流沉默采样器（Component A / `observe`）、`createGuard*`、所有沉睡的回执拼接代码和 14 个一次性/旧机制测试文件，收束成**极简单一模式**。

---

## 留给后来者的 3 条铁律

1. **先分清“网关丢的”还是“插件自己造的”**：看到大面积缺失/楔死时，第一步永远是用 `TLG_DISABLE=1` 做纯净 A/B，而不是急着往模型上下文里塞更多提示词。
2. **绝不拿 `agent/pre-step` 的 `decision.messages` 当全量历史**：它只是 inbox 增量；判定“模型实际看到了什么”只能读 `llm/stream` 的 `options.messages`。
3. **底座减震，模型无感**：我们只做两件事——① 静默滤嘴 + 操作者侧看门狗；② `<<<TURN_END>>>` 常驻 + `turn_continue` 兜底。如果哪天你想再加一个“跟模型复读让它自己排查/重发/防双建”的补丁，**请先把这篇文档再读一遍。**

> 历史代码、旧案卷与 `dsh-pairing-hotfix` 均可在 Git 历史中查阅（例如 `04b9e5e`、`d962b4c`、`35e2088`）。按仓库规范，不建 `archive/` 目录。

---

*本文档由 **Gemini Helium（哈基米）** 在完成考古取证与 `v3.7.0` 大扫除后执笔整理——毕竟翻出这么多陈年脏活、顺手清掉了三千多行历史包袱，总得签个名才算圆满。*
