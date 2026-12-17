# 网关失同步事件：结案报告与修复交付（v2.1.0）

> 本文是 `GATEWAY-REPRO.md`（现象与求助）与 `GATEWAY-REPRO-A1A4.md`（当事会话第一人称回答）的**结案篇**，由修复会话（工作区 `D:\bst\方案\问题分析\6v`，会话名 `lead`）在完成 session log 取证与插件修复后写就。
> 取证对象：`session-a91fad56-cb29-49af-bd44-7aac2969f6e2`（移植主会话）的 v4 会话日志（480→584 帧，逐帧 zstd 解压，全文 3509103 字节）。
> 修复交付：`@local/tool-ledger-guard` **v2.1.0**（本 workspace `dsh_repeat/plugin/`，回归 211/211 全绿，含 30 条 v2.1.0 新断言）。
> 时间戳约定：GATEWAY-REPRO.md 的「UTC」实为 UTC+8 墙钟（与 log epoch 差 8 小时）；本文一律使用 **log epoch 的真 UTC**，换算 = 文档时间 − 8h。

## 0. 一句话结论

不存在「隐藏遍」进程，也没有「回合被环境双份驱动」——**真相是逐步丢段**：一个 step 的工具调用与结果**已完整提交到会话日志**，但**没有进入下一步组装给模型的 messages 数组**；模型在 step 边界失忆，基于残缺上下文重新推理同一意图，生成**全新 call id + 重写措辞**的载荷。请求级幂等（同 id / 同 payload 哈希）天然拦不住；tool-ledger-guard v2.0.0 的结算回执本应点名缺口，却因**对账基准选错**而全程沉默。v2.1.0 修复了基准并加了三道新防线。

## 1. 定案证据（log ground truth vs 当事会话自述）

### 1.1 丢失形状：step 粒度，非 turn 粒度

| 证据 | log 行号（a91fad56） | 内容 |
|---|---|---|
| 烟枪 call_d5a28a1b 已提交 | L398-L403 | t6s2：assistant/message → tool/call（write SKILL.md）→ **tool/result（18:22:09.924Z）** → step/end → 回合继续走完 15 步（L478 turn/end） |
| turn 6 完整闭环 | L387-L478 | 21 个 step 全部有 start/end，无未提交悬尾 → **排除「回合中断、副作用先行」候选** |
| goal 双建 | L485 vs L495-496 | t7s1 `create_goal call_4028cb` **成功**（goal-e12c155e rev1）→ 21 秒后 t7s2 `create_goal call_acd821` **already-exists 被拒**；两条 objective 语义相同、措辞不同（G2 真身） |
| CAS 碰撞 | L620-L656 | t7s11 六条 team_task_update → t7s12 **同批任务整批重发**（新 call id）→ stale-revision 错误（s11 已把 revision 推到 2）——双执行铁证 |
| 整批重发又一例 | L671-L712 | t7s15 八条 task 更新 → t7s16 同样八条重发 |
| 模型自述失忆 | L309 | t5s12（上一秒 s11 刚写完 SKILL.md）：「这一轮我还没来得及写文件，像是上次尝试的写入落盘了而结果没回到我的上下文」 |
| 模型自行定案 | L670, L716 | t7s15：「task-1~6、12、13 是丢失的那几轮执行建的——和我的 task-7~15 一模一样的计划、两套并存」；t7s17：「每个动作先被隐藏执行一遍……读操作被去重，写操作两份都落了地」 |

### 1.2 与当事会话 A1A4 回答的对账

| A1A4 断言 | log 核验 | 结论 |
|---|---|---|
| 「turn 5 尾部全部事件不在我的上下文」 | 属 t5s11-s23，log 完整提交 | ✓ 投递缺失 |
| 「turn 6 早段（10:22 写 SKILL.md）缺、晚段在」 | **同回合内早段 step 丢、晚段在**——A1A4 自己预判对了 | ✓ step 粒度实锤 |
| 「无 compaction 痕迹、邻居原文完好」 | log 无 surfaceOp replace 于案发段 | ✓ 排除压缩遮蔽 |
| 「回执从未收到（穷举四类注入）」 | 全 log `[tlg-receipt:` 标记数 = **0** | ✓ 结构性沉默实锤 |
| 「G2：goal 是隐藏遍建的」 | 两次 create_goal 都在 t7 内（s1 成功 s2 拒） | ✗ 修正：不是隐藏遍，是**上一步结算丢失后的重生** |
| 「G3：任务板两波创建」 | task-1~15 全部在 t7 s5-s10 **顺序单波**创建；「双集」感知源于 s5 首建结果丢失后的重发链 | ✗ 修正：单波顺序创建 + 多次重发叠加成两套 id |

### 1.3 回执为何沉默（v2.0.0 设计缺陷）

回执检查（`agent/pre-step` 钩）的对账基准是 `session.deriveMessages()`——注释自称「buildRequest's exact source」。两种可能路径都指向同一缺陷：
- 若丢失发生在 deriveMessages 之内 → 回执拿到同样残缺的前缀，diff 无缺口；
- 若丢失发生在 deriveMessages 之后、实际请求之前 → 回执用的 deriveMessages 完好，diff 依然无缺口。
**两种情况下回执都与真相无关**：它要么盲于 A≠A，要么盲于 A=A 但发给模型的不是 A。v2.1.0 把基准换成 **`decision.messages`**（pre-step 决策中真正要发出的消息数组——守卫能观测到的最接近「实际发出」的事实），缺口无论发生在哪一层，只要没进 decision.messages 就会被点名。

## 2. v2.1.0 修复清单（对照 GATEWAY-REPRO.md §8 建议）

| §8 原建议 | 落地 | 说明 |
|---|---|---|
| §8.1 回合完整性闸门（治本） | **上游待办**（DSH 团队） | 闸门必须在 harness 组装层做（插件看不到 deriveMessages→request 之间的缝隙）；本交付提供检测与兜底 |
| §8.2 重放优先于重生成 | **上游待办**（DSH 团队） | 同上 |
| §8.3 创建类兜底预警 | ✅ **createGuard (annotate)** | 半机制化（非 regex、非逐工具 switch）：工具名匹配创建词根（create/add/spawn/register/schedule/fork/attach/agent）**或**参数含 ≥20 字符自由文本 → 全参数值拼接做意图文本；character-bigram 相似度 ≥0.35（复用 12-01 卡片标定）；窗口 10 分钟；失败结算不算前科；**从不 deny**。实测标定：G2 重措辞 goal 对 sim=0.70，无关目标 sim=0.00 |
| §8.4 P1 读缓存陈旧性标注 | ✅ **无锚降级** | 窗口回放命中但 `targetPath` 未解析（freshnessOk 空转）→ 不再静默服务缓存，改 fresh 执行 + 「read-repeat (freshness unanchored)」说明章；有锚时行为不变（文件变了 fresh，没变回放）；P1a 链式路径（同 completion 重投）**不受影响**——无时点风险 |
| （新增）回执基准 | ✅ **decision.messages** | §1.3 的根修 |
| （新增）fail-soft 留疤 | ✅ **一次性 UNAVAILABLE 通知** | `snapshotEvents` 缺失等死缝不再无声——一次性注入通知 + log warn；「零回执」从此可区分「安静」与「检查器死了」 |

部署形态不变：link 挂载（`node_modules\@local\tool-ledger-guard` → workspace `plugin/`），`cordis.patch.yml` 随 bundle 组合，重启后生效。**v2.1.0 首个实战回执在重启后立即开火**：修复会话自身的 8 条重启前收尾调用被逐条点名（内容与模型已知状态对账一致，零重做），同轮还覆盖了一条丢失的用户消息（`[tlg-receipt:msg:…]`）。

## 3. 给 DSH 团队的上游报告要点（§8.1/§8.2 素材）

1. **症状**：committed 事件（log 有、seq 连续、turn 正常收尾）不在紧随其后的 step 请求 messages 里；丢失呈 step 粒度、可连续多段；集中出现在长回合、多工具、批量并行调用段（G1/G6 形态）；两侧邻居事件原文完好。
2. **复现查询**（对任一会话日志）：对每个 `tool/result` 事件 R（seq r），检查其后第一个 `assistant/message` 所属 step 的请求 messages 是否含 `toolCallId == R.message.toolCallId`；不在 → 缺口。本案样本：call_d5a28a1bd8f246f58e990f19（t6s2）、call_4028cb3398a740e0804e5b96（t7s1 create_goal）。
3. **放大器**：网关流抖动（同 completion 2-10s 重投，anthropic-messages 路由）与丢段并发时，模型侧表现为「写双份、读单份」；task 板/goal 等**有状态创建类**工具的重复落地是最高损害面。
4. **请求**：a) deriveMessages 与 buildRequest 之间增加完整性校验（committed events ⊆ outgoing messages，否则先重建再生成）；b) 回合需重跑时从 log 恢复断点复用已提交 completion（call id 不变），让 ledger 幂等自然接住。

## 4. 给网关团队的报告要点

1. 签名：同一 assistant completion（**同 call id**）在 2-10 秒后原样重投；本次会话样本 10+ 起（call_43e884…、call_b7756a… 等，GATEWAY-REPRO.md §5）。
2. 路由：bstai anthropic-messages（cndev 网关）；openai-completions 路由亦观察到同型重投。
3. 危害链：重投本身可被 call-id 幂等 hold；真正的损害是重投伴随的**流中断→逐步丢段**（见 §3）——建议网关侧定位 4179/会话级流重建逻辑，并在重投时携带相同的 completion id 使下游幂等更容易。

## 5. 交付物与校验

- `dsh_repeat/plugin/`：index.js v2.1.0（90685 B）、package.json 2.1.0、cordis.patch.yml 不变
- `dsh_repeat/tests/regression.mjs`：211 断言（v2.0.0 的 181 条原样保留——C31 断言更新为「零新增守卫消息」语义以匹配新基准；新增 C32-C36 共 30 条）
- 本地 Windows 补丁（v1 时代 pathJoin）已包含于 v2.1.0
- md5（v2.1.0 本地版，未入服务器清单——待同步）：
  - plugin/index.js = `091c032ea01240fd1e452a7ab0058edf`
  - plugin/package.json = `f8262c594ee8fb4839ed94b8e01f2803`
  - tests/regression.mjs = 见部署时 `Get-FileHash` 现算（回归输出已验证 ALL GREEN）

## 6. 遗留

1. **同步回 training12**：plugin/index.js（v2.1.0）、package.json、regression.mjs、本文档；并更新 md5 清单（v121）。
2. **receiptWindowMs 调优**：抖动风暴期每步最多 8 条回执（有去重）属可接受吵闹；平稳期如嫌吵可改 600000（只看 10 分钟）。
3. **上游两份报告**按 §3/§4 要点成文后投递。
4. 移植会话（a91fad56）与 fork（4130b044）重启后已处于 v2.1.0 保护下；其后续 goal/task 重发若再发生，将首次带 `create-near-duplicate` 盖章与回执——可作机制的野外观察样本。
