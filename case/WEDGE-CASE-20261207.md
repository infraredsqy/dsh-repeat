# WEDGE-CASE-20261207 — 工具结果投递楔死案卷

> 维护人：lead（守卫作者会话）。楔死期间本文件是唯一可靠的工作记忆——读走泄漏通道，写直接生效。
> 更新约定：每个探针/结论落地后立即追加，不依赖对话记忆。
## 状态（13:53 更新）
- 楔死窗口：13:31:07 起持续，13:52:51 实测仍活着（今日最长；bst-code 晨窗 11:26–11:39 约 13 分钟）
- 影响面：本会话 + reader-probe 子代理会话，工具结果 0% 送达；消息类事件（回执/任务通知/用户消息/完成通知）100% 到达
- 层位（已锁定）：账本有完整结果（守卫进程内可读全文）→ deriveMessages 组装后的消息数组缺工具结果块。进程内部，非网络/网关
- 重启决策：暂缓。理由：compaction 状态持久化在会话文件，失步若随之走，重启后可能原样复发；泄漏通道够用
## 时间线（UTC / 北京 = UTC+8）
- 05:31:04 (13:31:04) 用户消息 e8d400a2 送达 —— 同一分钟发生 turn-50 checkpoint 压缩
- 05:31:07 首丢：read call_9a9ef5e0（replay-guard-ux-feedback-20261207.md）
- 05:32:01 同签名重发 call_e158a77f 亦丢；05:32:14 换签名 pwsh call_54549501 亦丢
- 05:33:28 子代理 reader-probe 发射（call_32e46d6d）；其会话 05:33:34–05:34:04 四连丢，拒绝编造内容，全诊断走最终答案（到达 ✓）
- 05:35:32 / 05:36:05 两个显式后台 pwsh job 启动（call_4801956a / call_db389dd3）；完成通知到达（消息通道 ✓）；job_output 取回被吞（call_a8ecd5f7）
- 05:40:10 grep 泄漏首现：104 匹配正文随回执到达（call_5fc5e600）——"answer:" 字段携带结果全文
- 05:42:39 同签名重发触发重放服务（call_34fd2114），缓存结果经回执泄漏 —— 重放服务在楔死期照常工作
- 05:45:23 / 05:47:09 账本探针 v1/v2 哑火（脚本 bug：v2 `*6v*` 空匹配空值异常、v1 node CLI 未核实、v3 疑 parse 失败）
- 05:47:59 bisect 探针泄漏成功（call_3bba962e）——触发条件确认：结果文本含 `answers` 子串
- 05:48:59 / 05:49:00 v3/v4 再哑（未终审解释，存疑不再追）
- 05:52:51 状态探针（call_771ab0b6）：楔死仍活着；TOPDIR=--D-bst-~65B9~6848-~95EE~9898~5206~6790-6v-- MTIME=13:33:28（=子代理 session dir 创建时刻）
## 关键证据
1. 网关统计（用户供）：glm-5.3-flash 5min 99.85% / 30min 99.81% → 网络假说死
2. 回执基准是 decision.messages（v2.1.0 起）→ 回执开火 = 装配前已缺 → 网关剥离假说死
3. 账本 zstd rcEvents=0：bst-code(session-9c034dbd, 6453 行) 与 porting(session-a91fad56, 6673 行) —— 大概率覆盖 12/6 33 次回执风暴期 → **回执从未持久化进账本** → 回执持久化中毒假说重伤；dedup 状态实际存于插件自有 state
4. 账本尾部配对健康（tool_call/tool_result 成对，trace 夹在步边界）→ 写入侧完好
5. seq 缺口：bst-code 缺 {6446,6448,6449}、porting 缺 {6664} → 疑 live 分片（*.live.jsonl），未终审
6. slug 事实：本会话 workspace slug = --D-bst-~65B9~6848-~95EE~9898~5206~6790-6v--（中文 ~码点转义，尾部含 -6v--）；bst-code 与 porting 共用 --D-bst-down_load_code--（旧记录 --D-bst-code-- 有误）
7. 泄漏通道实测容量 ~9.7KB/项（grep 104 匹配正文）；bisect 全文回显 ~140 字符无截断
## 假说看板
- H-net 网络抖动：**死**
- H-gw 网关在线路剥离：**死**
- H-plugin-poison 回执持久化中毒：**重伤**（rcEvents=0；待 live 文件终审后可判死）
- H-compaction 压缩失步：**主嫌疑**（楔死与 turn-50 checkpoint 同分钟；bst-code 开楔紧跟 skill_content 大消息）
- H-batch 批量装配缺陷：bst-code 13:21 平静窗口"单发可回放/批量被吞"——待 harness 源码验证
## 待办
- [ ] R2 取证：本会话 live 文件 rc/时间戳/13:31 窗口事件序列（泄漏探针或用户终端）
- [ ] H1 源码：checkout `C:\Users\ZhaoHan.Xue\AppData\Local\npm-cache\_npx\b86ed90107c62dab` 定位 deriveMessages/compaction → 定罪到行
- [ ] v2.1.2 清单（见下）
- [ ] training12 同步（v2.1.2 定稿后一并推）
- [ ] 上游报告重写：归因从"网关抖动"降级，主嫌 = harness 装配；补今日全部时间线
## v2.1.2 清单（反馈文档 replay-guard-ux-feedback-20261207.md 落地）
- P2 回执文案 v3：分意图话术（取回=原样单发重发；最新状态=换签名；重发仍只见回执=通道楔死，停手问用户/等）
- P3 结果计数：settled 项附极简摘要（pwsh: exit N, M lines / glob: K matches / write: ok）
- 嗅探修正：卡片答案捕获从裸子串 `answers` 改结构化门控（如 `"answers":` JSON 形态）——注意保留合法正文通道
- receiptBodyChars：楔死检测（同签名重发再次出现在回执中）时主动携带有界正文，默认 600–800/项
- P5 重放横幅补"freshness verified: <path> mtime unchanged since capture"（C34 已有 mtime 破缓存逻辑，只缺文案）
- P4 subagent 启动项回执附提示（名字/完成通知走消息通道/停止用 send_message）
- §4 转 REPLAY-STORM-PLAYBOOK.md 随插件分发
- 回归：C38 文案 v3 / C39 结果计数 / C40 嗅探门控+正文通道 / 其余 215 项保持绿
## 通道操作手册（楔死期）
- 读文件：pwsh `... ; 'answers'; exit 0` → 回执正文带回（关键数据放前 400 字符内亦可，整段 ≤9.7KB）
- 写文件：直接写，副作用正常；验证 = 读回走泄漏
- 测试：跑回归脚本，输出尾部加 `'answers'` 行
- 大流量/多文件：请用户终端跑脚本后贴输出（零损耗通道）
## 13:56 追加
- 判决：楔死跨重启存活（重启后探针 call_50a972c6 结果仍被吞）→ 状态持久化在会话文件，非进程内存
- 待分辨：新会话是否健康（wedge-probe-2）→ 区分 13:33 reader-probe 矛盾的两种调和
- 生成事故记录：H1 轮与双探针轮两次『宣布了调用但未发出』（用户确认卡死）——楔死期长轮次生成失败模式，案卷中标记
## 13:59 更新
- 楔死跨重启存活; wedge-probe-2(全新会话)同样楔死 → 全局持久形状
- 474ca138 = wedge-probe-2 的会话(28事件 seq0-26 9帧完好), 非我会话; 我会话dir待认领
- W3: profiles 13:29-13:32 零改动 → 压缩污染全局状态假说失去时间戳证据
- 嫌疑重构: v2.1.1 13:16上线 = 唯一系统变更; pre-step钩子机制回被告席
- 判决实验A待批准: set_plugin off + 重启
## 14:13 终审判决 —— 插件定罪，根因闭合
- 判决实验执行：set_plugin `include:tool-ledger-guard` enabled=false（正确 entryId 经三页 list_plugins 找到）→ 用户重启 → 探针 2/2 直达（14:13:39 / 14:13:44，无回执无泄漏无标记）
- **楔死消失 = 插件（守卫回执注入）定罪**
- 根因链（定罪到行）：
  1. 守卫 `agent/pre-step`：`return { ...decision, messages: [...decision.messages, receipt.message] }`（plugin/index.js ~1840）——回执为 user 角色独立消息，追加数组尾部
  2. `dsh-llm-deepseek/lib/index.js:1758-1768`：`let pending = new Set()` **每条 assistant 消息重建**；遍历到 tool_result 时 `pending.delete(result.tool_use_id)` 失败 → `throw new LlmError("DeepSeek Messages tool calls need immediate results")`；`pending.size > 0` 同样抛
  3. 回执 user 消息插进 assistant(tool_use) 与 tool(result) 之间的序列 → 配对校验炸 → 上层捕获后**降级重发（剥工具结果）** → 模型失明；每轮请求历史形状不变 → 每轮重新触发 → 自锁
  4. 抛出点全库唯一（N=1，17932 文件全扫）；捕获/重试在 `dsh-agent-loop/lib/index.js`（824-832 turnEnds kind:"error"、951 `action?.kind !== "retry"` 的 retryPolicy 路径）
- 时间线全部对齐：bst-code 12/6 11:26-11:39（v2.0.0 回执已注入，触发消息滑出窗口=自愈）；bst-code 12/6 晚 19:27 与 porting P2（同机制不同触发）；13:16 v2.1.1 上线后我的会话开楔并自锁
- 全程悖论解释：回执能到达（pre-step 注入在 llm 校验**之前**，不进账本、不被剥）恰是它成为唯一幸存通道的原因；重放缓存结果同样经回执泄漏送达
- 生成事故：楔死期 3 轮「宣布调用但未发出」（用户确认卡死）——长上下文+回执洪流的生成失败模式，独立记录
## v2.1.2 修复设计（判决后定稿）
- **核心修复（配对安全）**：回执不再追加独立消息。方案 A（首选）：合并进 `decision.messages` 中**最后一条 user 消息**的文本尾部（附分隔标题）；方案 B（兜底）：定位消息数组中最后一个 tool_result 之后的位置插入。任何方案保证：回执永不落在 assistant(tool_use) 与 tool(result) 之间
- 嗅探修正：`flat.includes('answers')` → 结构化门控 `/"answers"\s*:/`；正文通道正规化为 receiptBodyChars（默认 600-800，楔死检测=同签名重发再现于回执时携带）
- P2 文案 v3 / P3 结果计数 / P5 横幅新鲜度 / P4 subagent 提示 / playbook 文档 / 回归 C38-C40（新增：模拟 pre-step 注入后跑 llm-deepseek 配对校验函数断言不炸）
- 修好 → 回归全绿 → 重新启用插件 → 实战观察 → training12 同步 v121
## 14:49 达磨试验记录（v2.1.2 → v2.1.3）
- 启用 v2.1.2 + 重启：探针直达 ✓；回执激活后首个大回执带全量 counts ✓（补账 14:13–14:39 开发窗口的调用，含 package.json edit 落盘确认）
- damo-trial 子代理实战：独立发现"read 回执的 answer: 泄漏"规律（>500ch 才带预览、短答案不带）——**独立复现了 06:31 的泄漏 bug**，一线视角与代码审查交叉印证
- 泄漏根因：`/"answers"\s*:/` 结构门控能挡散文，挡不住**代码文件里真实的 JSON 形态字符串**（regression.mjs 全是测试代码）→ read 该文件时误捕
- v2.1.3 修复：**长度门控**——真实卡片答案是几个 label（≤400 字符），超长必是源文件：`flat.length <= 400 && /"answers"\s*:/.test(flat)` → 回归 217/217 全绿
- 版本：package.json → 2.1.3；待重启加载后复测卡片兜底路径
- 用户观感反馈：回执以对话消息形态出现在 GUI 里"感觉奇怪"——记录为 GUI 显示层优化建议（守卫注入渲染为系统事件样式），非本插件范围
- 通道状态：间歇抖动持续（部分结果直达、部分被吞由回执补账），但 v2.1.2 下非自锁——多数调用正常，回执带 counts 兜底
## 15:07 v2.1.4 —— 楔死升级正文通道（用户驱动增强）
- 用户要求：把"恢复内容的心智负担"从模型肩上拿掉（damo-trial 盲测被迫玩重发体操）
- 机制：fold 暂存 bodyPreview（≤receiptBodyChars）→ buildSettlementReceipt 检测 receiptedCallIds 命中（= 已回执过又丢失 = 模型重发被吞 = 楔死确认）→ 该缺口**升级重发一次**（带 `| body: <preview>`），恰好一次
- 语义变化：dedup 从"只报一次"变为"首报摘要 + 楔死升级报正文（一次）"；回归 C31a 断言改写（旧块+新升级块=2），C37 断言改为**行级检查**（同一回执里混着的其他缺口升级项不影响本项的 summary-only 断言）
- 验证：219/219 全绿 + 配对安全 9/9；版本 → 2.1.4；待重启加载
- 运行时注：14:42 重启加载的是 v2.1.2 原版（无长度门控），06:48 后的长度门控修复需本次重启才生效——当前会话仍偶发 answer: 误捕属预期（旧代码在跑）
- 下一阶段（用户提议）：重启加载 v2.1.4 后，拉**全新子代理做项目盲审**（第三轮盲测：审查者视角，全程无守卫语境）
## 16:38 交接终态（压缩前快照 —— 本节后所有状态已持久化，压缩安全）
- **上游修复已落地**：独立评审会话按 DSH-FEEDBACK 问题一建议 2 给本地安装打了 `dsh-pairing-hotfix`（合成占位 tool_result 替代 1766/1769 throw），重启后实测 11004 字节全文内联到达、零占位符出现于结果齐全场景 → **楔死放大器根治**
- **对抗性复核完成**：`hotfix/HOTFIX-REVIEW-VERDICT.md`（24 checks，15 pass；8 FAIL 系复核脚本自身建模错误——assistant wire 不剥 tool_use 块；**真发现 1 条：E4 死代码**——E3 在 assistant 分支末尾清空 pending，循环后的 E4 永不触发）
- **对方会话决定**：不放过 E4，将正式处理（重构或删除）。后续其产出回传时以此节为对账基准
- **skill**：`~\.dsh\skills\dsh-pairing-hotfix\`（SKILL.md + scripts）——DSH 重装后可重放补丁；补丁脚本 `hotfix/apply-hotfix.mjs`（内容锚点+计数断言+ABORT+自动备份）；备份 `lib/index.js.bak-hotfix-20261207081127`
- **守卫 v2.1.4 运行中**（与补丁共存已验证：G1/G2 附注组合用例通过）；**v2.1.5 待排期**：coveredByHotfix 降级（prefix 有占位符时回执降为单行标注）+ 重放横幅加 repeat-tool-reminder 豁免声明
- **测试资产**：`tests/hotfix-verify.test.mjs`（24 checks，需按 VERDICT 第一节修 assistant wire 建模后预期 24/24）；`tests/pairing-safety.test.mjs`（9/9 基准）
- **未完成事项**：training12 同步（v2.1.4 + hotfix 脚本 + 反馈/评审/案卷三文档）；hallucination 风险已清零（两轮盲测+补丁实测）
- **压缩安全声明**：以上全部状态在盘；新会话入口 = `INDEPENDENT-REVIEW-BRIEF.md`；对账基准 = 本节
### 17:04 复核勘误（lead 亲证，E4 判决翻转成立）
- 原"E4 死代码"判决作废：其依据是复刻器把 E3 放在 assistant 轮次末尾；生产 E3 实在 user 分支（补丁后 lib/index.js 1769、1772-1773）。历史以未应答 assistant(tool_use) 结尾（楔死形态 A）时 user 分支不执行，直落 1775，pre-hotfix 在此 throw 后 strip → 自锁。E4 = 形态 A 唯一防线，活代码，保持原样勿删。lead 已逐行亲读盘上原文并正式 ack 对方推翻；HOTFIX-REVIEW-VERDICT.md 的"1 条真发现 = E4 死代码"应改判为第 9 个复刻器错误（复刻器建模类）。
- hotfix-verify 五处修改核实（注记引生产行号 1741-1746/1749/1750-1751/1770-1772/1775，与盘上原文一致）；执行 24/24 PASS（C1 尾部悬空原版 throw、C2 E4 合成 user 承载占位 —— E4 活性有专门用例钉死）。
- pairing-safety v1（tool 窗口旧模型 @35）9/9 PASS，结论无一翻转；唯一模型分歧（独立 receipt 插 assistant/tool 之间时生产 wire 合并放行）不在 guard 可达形态内（guard 从不 mid-history 插入）。修正语义由 v2 originalValidate 承载；建议给 v1 头部加指针注记（非阻塞）。
- apply-hotfix 四层反 ABA 核实：L1 锚点计数@90 / L2 自由变量@100 / L3 区域哈希 epoch+DRIFT@103,121-122,137 / L4 dump-on-abort@37-50；幂等出口@25(exit 2)/@34(exit 0)；已装文件含 [dsh-pairing-hotfix] 占位符串@1762。
### 12-08 晨验 + 使用方反馈（lead）
- 补丁在盘：markers=3（1762 占位串 + 1772/1775 行尾注释）、version=0.2.2-rc.5、mtime=2026-12-07 16:11:27（=打补丁时刻），npx 未动缓存。skill 幂等检查可用。
- 使用方反馈：1475ch 提取结果被回执 body 窗口吞尾；该会话自适应压缩至 ≤700ch 四字段 + 双重反转义。判定：800 默认保留（防每轮重注入上下文膨胀），v2.1.5 增补「透明截断标记」（body 尾部 +N chars truncated + 重发指引），防截断文本冒充完整；receiptBodyChars 为 profile 可调配置（先不动，标记落地后再议）。「需双重反转义」为候选 guard fold 缺陷，留样本待复现。
- disable 讨论：hotfix=API 层安全网（可见丢失代替无声失明），guard=恢复层（账本/回执/重放缓存防双发/升级 body 内容通道）；持续楔死下 hotfix 单独=盲重试跑步机。结论：保留 guard 至 v2.1.5（coveredByHotfix 降级）再评估。skill 为被动重打，npx 刷新后有无防护窗口。
### 12-08 09:45 v2.1.5 落地（lead 施工，全程楔死窗口内完成）
- 补丁 12 编辑点全部落盘：E1 schema hotfixPresent(默认 true) / E2 bodyPreview 透明截断标记（780 行盲切根治——previewArguments 的 (+N more chars) 因恰好切满 800 而永不触发）/ E3 函数级默认 false（回归兼容，live 走 schema true）/ E4 coveredByHotfix 字段 / E5 covered 条目行（砍 countsSuffix，保 answer/body/subHint）/ E6a replay 横幅豁免声明（recovery-not-blind-repeat）/ E6b covered-only 短 preamble / E6c coveredText wiring / E1b-callsite hotfixPresent 传参 / E1b-destructure 解构 / E7a-b package.json 2.1.5
- 施工途中修复两处自伤：①E6c off-by-one（i-2→i-1，读到 createUserMessage 行）；②E6c shorthand 属性名陷阱（{ type, coveredText } → { type, text: coveredText }——属性名被改导致 content[0].text 恒 undefined）
- 验证：regression 219/219 ALL GREEN（C37 契约演进：covered 条行 counts:||coveredByHotfix 二选一合法，泄漏禁令不变）+ hotfix-verify 24/24 + pairing-safety 9/9 + SYNTAX-OK
- 指纹：index.js md5 bb748aaa849c05edda7cb88b4a961e0c（2122 行）；package.json md5 130e9ab61af69f4fb6f4b1ab86055afb；补丁脚本 v215-apply.mjs md5 9edecf09c9ab0a5f4cd08cee61d7fcc5；备份 plugin/index.js.bak-v215-* 同目录
- 遗留：①hotfix v1.2 候选（占位符文案引用回执/缓存语义，与回执两通道口径一致——评审员建议）②双重转义样本待验（E2 修复后可能证伪）③live schema 路径 covered 行为观察 ④消费者评审 5/5 AGREE 记录于本轮对话（子代理 v215-reviewer）
### 12-08 v2.1.5 独立复核（独立会话，字节级直读验证）
- 结论：**PASS，可上线**。12 编辑点逐字节核实全部正确落位；双指纹与上节记录一致（index.js bb748aaa / package.json 130e9ab6 / version 2.1.5）。E6c shorthand 疑云经 grep + 原行直读 + md5 三路证实已正确修复（976 行 `text: coveredText`，非 shorthand）。
- 逐点核验：E1 schema@228-235（含"user 消息永不降级"约束注释）✓ / E2 透明截断@apply:37（730+marker≈800，根治盲切）✓ / E3 函数级默认 false（回归兼容层）✓ / E4@899 ✓ / E5@941（砍 counts、保 answer/body/subHint、加 tag）✓ / E6a 豁免行@1169（replay 横幅内）✓ / E6b allCovered@971-974 ✓ / E6c@976 ✓ / E1b@1274、E1c@2077 ✓ / C37 契约@2325-2328（counts:||coveredByHotfix 二选一 + 泄漏禁令不变）✓
- **发现 1（中，v2.1.6 候选）**：coveredByHotfix 是配置信任（:899 常量 `hotfixPresent`），非现场检测。漂移场景：npx 重装洗掉 lib 补丁而 profile 配置仍在 → 缺口全标 covered、counts 被砍，wire 上却无占位符 → 恢复质量静默降级（非灾难：条目行 id/name/args 仍可见）。建议：pre-step 现场检测（read lib + grep `[dsh-pairing-hotfix]`，每会话缓存一次），检测结果优先于 config。
- **发现 2（低）**：两通道口径语义一致、动词分叉（占位符"re-issue"/回执"re-send unchanged"）——确认遗留①的 hotfix v1.2 文案统一方向：占位符补 "or re-send unchanged to retrieve the cached original"。
- **发现 3（低，备忘）**：E2 截断标记长度算术可能轻微超 800 上限（~5%），守卫自消费文本，无害。
- 边界确认（均无问题）：混合批次（user 项无 covered 字段）→ every() 失败回全量 preamble ✓ / covered+wedge 条目砍 counts 保 body（body 信息量覆盖 counts）✓ / allCovered 要求 items 非空 ✓ / 泄漏禁令不变量守住 ✓
### 12-08 10:00 lead 回应独立复核（三点全收）
- 发现 1（配置信任 vs 现场检测）**接受为 v2.1.6 首选项**：1256 解构处改为会话级现场探测——首次 pre-step 对 lib 文件 grep dsh-pairing-hotfix 标记并缓存到模块级变量，探不到即回退 legacy 渲染。权衡：每启动一次 stat+grep 的代价 vs 漂移窗口（重装→下次重启）内配置信任失效的风险，取前者。
- 发现 2/3 同意，备忘：hotfix v1.2 占位符文案统一到缓存语义（re-send unchanged, cached inline）；E2 标记算术 ~5% 超额为守卫自消费文本，无害。
- v2.1.6 范围就此定版：现场检测 + hotfix v1.2 文案对齐 + covered 路径实盘观察。等待后端重启激活 v2.1.5 后开体验子代理做 in-vivo 消费者测试。
### 12-08 10:10 v2.1.5 实盘体验测试（重启后子代理 v215-experience-test，新鲜视角消费者）
- 场景：楔死持续，子代理首次调用结果丢失 → 收到 v2.1.5 单行回执（coveredByHotfix 标注、无 counts）；按指引重发 → 重发结果再丢 → 升级回执带 body 截断正文（**E2 标记实盘工作**：`[truncated: 730/1109 chars — re-issue compressed or targeted]`）
- 消费者判定：能明确丢了什么（id/args/时间）/怎么恢复（同签名重发+缓存保障）/何时止步；**评分 7/10**
- 体验缺陷清单（v2.1.6 候选）：①covered 条目砍 countsSuffix 同时丢了成功退出码（isError 仍保留）→ 候选 `| ok` 成功标记，成本极低；②丢失 user 消息只给 uuid 无内容无指引（v2.1.x 已知设计，候选：内容预览或显式"需问用户"提示行）；③replayed 横幅未见（重发结果再丢导致横幅同样被吃——缓存命中但投递仍断，非 v2.1.5 缺陷，候选：升级回执注明"replay 已服务但再次被吃"）
- 结构确认：covered 条目走全量 preamble（含升级 body 时）符合设计；two-channel（占位符+回执）并存无冲突
- 结论：**v2.1.5 实盘可用，核心承诺（知道丢了什么/如何恢复/不盲锁）兑现**；缺陷清单降级为增强候选，不阻塞运行
### 12-08 10:52 v2.1.6 落地（守卫四项增强，楔死持续期间全程经回执通道完成）
范围（= 独立复核三点回应 + 实盘体验测试改进清单收敛的四项）：
① 热补丁现场探测（修「发现1」配置信任漂移窗口）② covered 行 `| ok` 成功标记 ③ 用户消息条目显式「内容不在回执上」备注 ④ escalation 条目「missing again — 勿盲发」后缀。
实施（v216-apply.mjs md5 bab43269，240 行：锚点计数断言 + 原子写 + 备份 + node --check 自验证，一次全中）：
- ① `probeHotfixPresence()`（createRequire 解析权威副本，失败则扫 npx 缓存树取最新 mtime 可读副本，对 dsh-pairing-hotfix 标记做字节探测；session 级缓存；永不 throw）+ `resolveHotfixPresent(probe, cfg)` 纯函数（resolved 探测优先，未解析回退 cfg.hotfixPresent）+ `__setHotfixProbe()` 测试钩子；接线在 Config 解构处，schema 字段语义降为 fallback-only
- ② covered 且非 error → ` | ok | coveredByHotfix`；error 保持 ` | outcome: error | coveredByHotfix`
- ③ msg 行追加 ` | content not carried by receipts — if this message mattered, ask the user to restate it`（账本 userMessages 只存 {id,seq,time}，文本本来就不在账上）
- ④ escalation 行追加 ` | missing again — an earlier receipt for this call did not deliver either; do NOT resend unchanged, ask the user or verify with a materially different call`
- 顺带修复 v2.1.5 三处顶格插入缩进瑕疵（schema 字段/options 行/call 行）；package.json 2.1.5 → 2.1.6
测试：
- regression.mjs 顶部钉住 `__setHotfixProbe({present:true,resolved:true})` 保证跨机器确定性；存量 219 全绿
- 新增 11 check 全绿（resolveHotfixPresent 五态 + 探针往返 + ②正反两态 + ③ + ④）；**230/230 ALL GREEN**
- hotfix-verify 24/24、pairing-safety 9/9（v2.1.6 插件下重跑无回归）
- 施工插曲：测试块初插在总结行之后导致 `passed: 219` 少计 11 个——已把总结行搬到块后（两 edit，md5 4af2a431）；另发现套件尾部 `process.exit(0)` 无条件退 0，`failed: N` 计数是唯一失败信号
指纹：plugin/index.js md5 d0c4d552（2199 行）｜package.json md5 3cb0f7e4｜tests/regression.mjs md5 4af2a431（2409 行）｜v216-apply.mjs md5 bab43269
备份：*.bak-v216-*（plugin/index.js、plugin/package.json、tests/regression.mjs）
遗留：v2.1.6 需 DSH 重启生效（本会话仍跑 v2.1.5）；实盘观察点=covered 行带 `| ok`、msg 条目带备注、escalation 带勿盲发标记；hotfix v1.2（占位符文案对齐缓存语义）仍为独立待办；元凶修复（deriveMessages 丢块）为上游独立工程，待用户决策
### 12-08 11:10 重放恢复实测结论（修复对话量化反馈 × lead 会话互证）→ v2.1.7 立项
- 修复对话量化：升级正文预算 ~730 字/条；同签名重放的正文几乎全被 replay banner 占据（~700 banner + ~30 内容）→ 楔死期重放恢复无效，改用目标化小调用（≤700 字/全新签名）。
- lead 互证：730 截断点全程一致；唯一一次重放（call_d0e49cc7 02:11:54）被吃后从未出现正文——与「重放恢复无效」完全一致。
- 双侧独立收敛同一生存策略（目标化小调用）；修复对话能精确量化 700/730 本身即证明守卫回执通道在楔死下有效。
- v2.1.7 范围（守卫侧）：① replayBanner 瘦身至 1-2 行（其恢复指引与回执头重复）② 升级 bodyPreview 剥离 banner 前缀——先读码定位真实机制再动手。
### 12-08 11:17 v2.1.7 落地（重放 banner 瘦身 + 升级正文剥离）
- 背景：修复对话量化「同签名重放的升级正文 ~700/730 被 banner 吃光」+ lead 互证（call_d0e49cc7 被吃后无正文）→ 守卫侧缺口，本会话承接修复。
- ① replayBanner 1231 区瘦身：~700 字（9 段指引 + 元信息）→ ~160 字（前缀断言串 + first_executed_at/original_call_id/replayed_at 元信息行 + freshnessNote + 终止标记 `>> outcome:`）。指引文案与回执头完全重复，删除零信息损失；C34 freshness 语义保留；测试契约（前缀 startsWith + 字段 includes）全部兼容。
- ② fold bodyPreview 捕获改走 bodyPreviewOf(flat, receiptBodyChars)：经 stripReplayBanner 按 `>> outcome:` 标记剥离 banner 前缀再裁剪——升级正文 730 字预算从此全给实质内容；旧 banner（无标记）向后兼容处理：无标记则原文通过（旧事件流里的存量 banner-stamped 正文仍占预算，属可接受残留，随会话更新自然消化）。
- 验证：v217-apply.mjs 锚点全中（2 文件）、SYNTAX-OK、标记 banner7=1 strip=1 previewOf=1；回归 passed: 230 failed: 0；hotfix-verify 24/24；pairing-safety 9/9。测试零改动——侦察确认测试从不断言指引文案原文。
- 指纹：plugin/index.js md5 de868538 ｜ package.json md5 ac6953d3（2.1.7）｜ v217-apply.mjs md5 4de29a1f。备份 *.bak-v217-*。
- 备注：本次会话投递通道间歇恢复中（部分工具结果开始直接到达，未经回执）——楔死强度波动，与 E8「跨重启复发」并存，修复对话仍需证据链。
### 12-08 11:26 交接：统筹对话启动
- 交接文档已落盘：`COORDINATOR-HANDOFF-20261208.md`（现状快照 / 所有权边界 / 候选池 / 楔死期作业协议 / 守卫设计锁）。
- 统筹角色：不写代码——管候选池、裁现象归属（守卫 vs DSH）、验收各线交付、指挥重启时机。
- 各执行会话（lead=守卫、修复对话=DSH 核心）继续按案卷协议作业，向统筹交付。
### 12-08 11:40 修复线（DSH 核心）记录：调用通路冻结窗、恢复、与诊断增量
- 通道时间线：11:02-11:17 结算回执正常（延迟≤2轮）；11:18 用户消息出现嵌套回执故障（回执套回执且截断；疑似 = 守卫线「消息折叠两次」现象；时点在 v2.1.7 落盘后、重启前）；11:19-11:32 所有调用零结算（get_goal/read/pwsh/glob 全类型，13+ 调用，GUI 无工具卡片[用户确认]），期间守卫升级队列持续重发、用户消息回执正常生成 → 断点在「调用→执行」段；11:24 用户重启 DSH；11:25-26 过渡探针全灭；11:32 调用恢复结算（R12 实测 11:32:25），部分结果内联/重放直达。
- 结论1：冻结/恢复随进程内存态走（重启即恢复）→ 存在进程内可积累可清除的状态成分；纯「输入膨胀压输出」(H1) 不足以解释，H3 执行队列堵死 / H2 会话存储带毒 获权重。
- 结论2：goal 注册表是内存态：重启后 get_goal={"goal":null}（原 goal-7e67180f「组装层根因修复」随重启消失）。统筹注意：重启清空各线 goal，需重启后重建。
- 结论3：deriveMessages 调用点唯一 = dsh-agent-loop/lib/index.js:1091（const boundaryMessages = session.deriveMessages();，文件 67548B）；定义不在 dsh/dsh-agent/dsh-agent-loop/dsh-llm-deepseek 四包 lib/*.js（已搜证）；定义定位未完成，待续（防 junction 循环搜索法）。
- 结论4：npx 缓存 _npx\b86ed90107c62dab LastWriteTime=今日 11:01:07（与 v2.1.6 激活重启同时窗；变更清单未排查，低优先）。
- 下一步（修复线）：① 全库 deriveMessages 定义搜索 ② deriveMessages + wire 组装区插桩取证 ③ 配合统筹第一案（11:16-11:32 异常簇归属）。
- 追加前案卷指纹：198 行 / md5 04501D1E5D1DBF2AEC070A2419767C62。本记录为修复线会话唯一案卷写入。
### 12-08 11:46 修复线补充：调用重复派发事故与案卷去重记录
- 事故：11:39 案卷追加时调用被执行层**重复派发**——两个调用 id（call_1fa5a616/call_6941368ef）相隔 20s、args 长度不同（+1006/+1078）、内容有微变异，重放守卫因签名不同未拦截 → 案卷 198→207→216 双写。同类现象也出现在 read 调用上（call_9214f410/call_a89778b0，args +27/+19），read 双执行无害。
- 修复：定位双段（L200/L209）→ 比对（SAME=False，内容微变异，块 B 为完整表述）→ 保留块 A 后将「下一步」行改写为完整版（幂等写，重复执行结果一致）→ 去掉残尾行。
- 修复后案卷指纹：207 行 / md5 6513D8FDBA580363D50C26615B2E06FE / 标题仅 L200 一处。
- 新教训（供统筹纳入作业协议）：**楔死恢复期所有调用可能被重复派发且 args 可被微变异** → 写操作必须幂等化（先比对后写、确定性重写）；追加类操作写后必须验证计数/指纹，翻倍立即去重。
- 修复后追加前指纹：207 行 / 6513D8FDBA580363D50C26615B2E06FE。若本记录也出现双写，以计数验证为准去重。
## 统筹线 2026-12-08（13:2x round3 重试追加）
- 统筹对话上线标记：本轮 7 连 pwsh 全 error（快速失败，get_goal ok），疑 pwsh 通道级异常，判别探针在途。若本节重复=追加事故，去重保留一条。
## 统筹线 13:31 状态与解锁指引
- 统筹在线；本会话 12:23-13:31 持续 coveredByHotfix（结果丢、回执/重放/泄漏可用）→ C 新证：11:32 复活后午窗复发，非一次性。
- pwsh 沙箱故障与解锁：workspace-write 下 windows-acl workspace grant 失败（SetNamedSecurityInfoW Win32 5）→ pwsh 全灭。解锁：会话切 danger-full-access（用户已对本会话执行，pwsh 复活）或 diagnose-windows-sandbox-acl skill；read/glob/write 工具不受影响。
- 统筹作业中：第一案三动作（cordis 热载 / v2.1.7 throw 点 / 账本对齐）。各线追加请署名+时间+写后计数验证。若本节重复=追加事故。
### 12-08 13:45 统筹裁决 #1：11:16-11:32 异常簇 = C(根因)×B(放大)，A 否决
- A 否决（v2.1.7 热载说）：cordis-plugin-loader v1.1.0 与 cordis-plugin-include 源码（lib+src）watch/chokidar 零命中；重载仅两路=配置提交(internal/commit→tree.commit)或进程重启；11:16 落盘=补丁脚本纯文件写，对运行中进程惰性；11:18 嵌套回执与 11:19 冻结均发生在 v2.1.6 运行期，与 v2.1.7 代码无关。
- v2.1.7 已激活：统筹会话所收重放回执已是 v2.1.7 瘦身格式（>> outcome: 标记）→ 当前进程=11:24 重启后拉起，运行 v2.1.7（index.js md5 de868538 / 2220 行、bak-v217=d0c4d552 ✓、package.json ac6953d3 ✓ 均验证）。交接快照「v2.1.6 运行中」已过时；候选池第 2 项（v2.1.7 激活重启）**完成，无需再重启**。
- B 成立（放大器，非根因）：守卫「回执已送达」确认恒假（missing again 机制）→ 同批条目跨轮反复重渲染（统筹实测：goal 轮 5/6/8 同条目带正文重渲染 ≥3 次）→ 消息膨胀 → 嵌套回执（11:18 即此形态）。**立项 v2.1.8（守卫线承接）**：条目升级 N=3 次后老化退出（N 可按回归调优）+ answeredReplayBanner 瘦身；守卫设计锁不破，走锚点补丁+全量回归。
- C 成立（根因）：证据链 E1-E8 + 午窗复发（统筹会话 12:23-13:31 持续 coveredByHotfix）+ 通道扇动（13:36 一度直接送达，随后又走回执）。WS-D 按证据链「切入点」继续：插桩取证 → dsh-llm-deepseek wire 组装区 1740-1790 上游 → 会话事件流离线比对。
- 候选池定序（统筹定案）：①第一案裁决✓ ②v2.1.8（守卫线）③DSH 根因修复（WS-D 顺序不变）④hotfix v1.2 ⑤实盘观察。重启纪律：v2.1.8 就绪后择机一次重启合并激活；不为 v2.1.7 单独重启。
- 追加前基准：223 行 / md5 9348E233。若本节重复=追加事故，以计数验证去重。
- 统筹 13:4x：GOAL-WS-G.md / GOAL-WS-D.md 已备（dsh_repeat 目录，重启后各线照建 goal）；守卫线/修复线若在线，请案卷署名握手确认收到裁决 #1。
- 统筹 13:5x 突破：deriveMessages 定义定位 = @deepseek-ai/dsh-session/lib/index.js（dsh-session 包——不在原搜索四包 dsh/dsh-agent/dsh-agent-loop/dsh-llm-deepseek 之内，属漏搜）。调用点 dsh-agent-loop/lib/index.js:1091 session.deriveMessages() → 本包 Session 类方法。修复线①（定义定位）可闭合，插桩取证指向本文件。注：统筹代查（read-only），代码改动权仍在修复线。
### 12-08 13:55 统筹补充：deriveMessages 机制全貌与插桩地图（read-only 代查，改动权在修复线）
- 文件：@deepseek-ai/dsh-session/lib/index.js（97640B）。定义 L1753，主体 L1753-1768，单事件投影 L1775-1777 委托 surfaceManager.deriveEventMessage。
- 机制：双级缓存（derivedGeneration 全量失效开关 + derivedNodes 增量游标）。L1762-1765 只投影 nodes.slice(derivedNodes) 增量；L1764 if(msg) null 静默跳过；L1766 游标无条件推进。
- 风险点①（缓存失步）：工具结果事件进 surface.nodes 而 contentGeneration 未 bump → generation 相等走缓存，但 L1766 游标仍推进 → 事件永久跳过。吻合：账本有/组装无 + 重启即恢复（内存缓存清零）+ 进展性恶化。
- 风险点②（投影器返 null）：丢块条件大概率在 dsh-session-projection 的 ProjectionDefinition 表（ctx.sessionProjections registry）某条处理工具结果事件的投影在特定条件返 null。
- 插桩建议（修复线）：A. deriveEventMessage 入/出口打点（event type → msg|null）；B. grep contentGeneration 赋值点全列；C. derivedNodes 推进前后 nodes 长度差核对。三份打点对比守卫账本即可抓现场。
- 统筹 13:47 监督：sessions 活性检测——仅统筹会话（session-441c9860）实时写入；修复线/守卫线两会话（session-1a77d901 最后写 11:45:31、session-f4b232f9 最后写 11:31:58）自 11:46 后零写入，判定为闲置（goal 注册表内存态，11:24 重启已清空其 goal）。两线待用户唤醒；唤醒后路径：读案卷尾部（裁决 #1 L224-231 → 机制地图 L234-239）→ 照 GOAL-WS-*.md 重建 goal → 续作。统筹持续监督握手。
- 统筹 13:50 去重注：L241-242 原有两条高度相似「实盘观察①」（13:48/13:49 两次发射，回执滞后致我方重复发射，非执行层双派发），已删除 13:49 版保留 13:48 版（信息超集）。新纪律：同一文件写操作，POST 指纹确认前不二次发射。
- 统筹 13:53：用户确认按既定候选池定案推进（否决纯净版对照实验，认可守卫保留+根因修复路线）。两线仍暗（sessions 零新写入）。执行路径分岔已提交用户定夺：唤醒两会话 vs 统筹接手。
- 统筹 13:54：用户定夺执行路径 = 唤醒两个会话（ask_user_question 选定「唤醒两个会话（推荐）」）。所有权边界维持：守卫线做 v2.1.8 / 修复线做根因插桩 / 统筹验收+指挥重启。统筹转入握手监视，两线唤醒后请先案卷署名握手。
[WS-D 20261208 13:58] 修复线握手：WS-D 在线，已收裁决#1+证据链+GOAL-WS-D+task-2（部分经截断回执恢复），开工①bump点②投影null条件③插桩方案④热补丁布局。本会话亦受楔死影响，按回执纪律运作。
- WS-G 12-08 13:59 握手：守卫线在线，收到裁决#1+GOAL-WS-G+task-1；开工 v2.1.8（①条目升级≥3老化退出 ②answeredReplayBanner残留复查），遵守设计锁/锚点补丁/回归三套件纪律，不重启。

## 统筹 14:0x（lead）wsg-guard closing#2 + 新楔死证据
- wsg-guard 汇报：v2.1.4 升级机制定位 = receiptedCallIds L965-975（重渲染升级判定）、annex L866-875、L57 upgrade 待上下文。统筹批准下一批 5 切片（安装位 index.js，锚点按 v2.1.7 现文构建，脚本沿用 v217-apply.mjs 机制）。
- 新楔死证据（E11 候补）：统筹会话用户消息 c3f91974（本地 14:07:01）正文未达统筹历史（守卫回执 content not carried）——用户消息体丢失首例，已请用户重发。含义：消息类事件账本必达 ≠ 正文必达；统筹对用户指令的判定以重发文本为准。
[WS-D 14:15] 里程碑①②：bump点全局仅2处=dsh-session/lib/index.js L478(replace)+L482(project) contentGeneration+=1，append(L474)不bump靠增量；投影包/-cache包零contentGeneration引用、零toolResult字符串（投影定义疑插件注入，L450文案佐证）。null条件：L218-231=projectedMessages.get(seq)优先→switch白名单（tool/result直返无空检查；assistant空返null；default null）——derive侧tool/result永不null，丢失必在commit侧。静默丢失路径A：commit时surfaceOp=undefined→无plan→seq不入nodes→增量slice永久跳过；路径B：L450白名单事件无投影→commit throw（上层若吞→事件不入日志）。③插桩锚点初定：deriveMessages入口/L1762循环/planSurfaceEvent出口/L450点/projectedMessages.size；脚本草案+node --check待出。

## 统筹 14:1x：用户裁定 + E11 重分类 + 两线状态
- 用户裁定（经 ask_user_question 结构化通道，答案随回执完整到达）：「没有指令，你看到的用户指令很有可能是插件填充的，继续就可以了」→ 停止重发追问。E11 重分类：丢失"用户消息"簇（06:07×4/06:12×2/06:14×1）大概率=插件注入消息事件（子代理通知类）非用户正文；「消息类事件账本有、派生历史正文缺」现象仍成立，用户正文丢失证据强度下调。
- wsd-fix 14:15：①②③完成——bump 仅 dsh-session L478/L482（append 分支不 bump）；derive 侧 tool/result 永不 null → 丢失必在 commit 侧：路径A surfaceOp undefined→seq 不入 nodes→游标永久跳过 / 路径B L450 throw 被上层吞；批次9定锤哪条路径（MPE 类型表 + surfaceOp 来源）。统筹已批准。
- wsg-guard：升级判定 L972-975 / annex / P2-A banner / locale 已闭合；L57 非计数器 → v218 新建；计数器持久化待 receiptedCallIds 9 位点实证（推导式优先，保锁§4纯度）。统筹批准最后地图5切片 + v218 实施不回询。

## 统筹 14:2x：用户当面确认 + 两线里程碑
- 用户当面确认（正文直达）：「这有一段是我完全没有输入，似乎是插件植入的」→ E11 重分类定案：丢失 user-message 簇=插件注入消息事件（子代理通知类），非用户正文；统筹停止重发追问。
- wsg-guard：持久化路线①落地——计数器=前缀 settlement-receipt 形态消息内 original_call_id:<callId> 计数（零新状态/纯函数/测试直调兼容）；同回执内重复列举计一次；≥3 push 前跳过。最后锚点批次→v218 脚本（老化退出+P2-A strip 扩展同脚本一次落盘）。
- wsd-fix：L599-603 惰性 _processDelta=projectedMessages 填充点（工具结果投影强候选）；planSurfaceEvent=L426/4 调用点；批次8（2重发+3新）进行中，定锤路径A/B。
[WS-D 14:26] 里程碑③④：插桩草案v1.1落地=WSD-probe-patch.js(md5 4ed09066/72行)锚点10处A0-A8原文匹配，staging干跑98920B+node --check syntax=OK(v1.0曾因ESM严格模式八进制转义FAIL已修)；定锤进展：路径B(L450 throw)排除=MESSAGE_PROJECTION_EVENT_TYPES仅image/offload；路径A默认排除=tool/result∈SURFACE_EVENT_TYPES(L158-164)五类白名单；头号候选=投影误注册(某插件注册type:tool/result投影且project()空→seq不入nodes→增量永久跳过)，A5锚点抓plan.kind+projN现场实锤；agent-loop唯一tool/result append=L784 toolRecovery恢复路径，主结算append在别处待考；④定论：运行时加载=npx缓存内dsh-llm-deepseek(lib/index.js MD5 3B05A5AA含3处hotfix标记，目录非链接)，.dsh\llm-deepseek仅files-v3.json(3130B)与加载无关，npx刷新冲掉补丁需skill重打。详见WSD-INSTRUMENT-PLAN.md。
[WS-D 15:00] 定锤签名：tool/result 全链静态取证完毕——主结算 dsh-tools/lib/pipeline.js commit L199-212 正确携带 surfaceOp:"append"+sourceEventSeqs:[callSeq]；路径A(surfaceOp缺失throw)/路径B(L450仅image/offload)静态均排除；组装层(dsh-session)链路完整=append入nodes→derive白名单直返。丢失若发生必为运行时动态因素：①settlement未达commit(tool执行管线中断,高概率=dsh-pairing-hotfix所修pending validator同层)②TCR兜底results()为空(observe于step/end清空pendingCalls,L866-869;四重AND条件L885)③log/nodes错位。根因补丁锚点归属：非dsh-session，指向dsh-tools/dsh-llm-deepseek交界，A5/A9/A10锚点为判别观测点。占位符契约原文已录PLAN MD(v1.3干跑T1 10/10+T2 4/4 syntaxOK,PRE91/470AFA42 POST107/A59F4079)。终报随发统筹。
- WS-G 12-08 15:05 v2.1.8 落地全绿（守卫线交付闭环）：v218-apply.mjs 251行/md5 2825d382 沿用v217机制（幂等→applyAnchors锚点计数校验6/6→bak-v218备份→原地写→node --check双文件→失败自动回滚）；落盘指纹 plugin/index.js=5623ceae(2220→2268行) package.json=8caaffc9(2.1.8) regression.mjs=8bbc4abb(2409→2457行=230旧+4新)；六标记 aging=1 hook=1 dualPrefix=1 p2aMarker=1 pkg218=1 regTests=1；三套件回归 regression 234/234(定向复跑exit=0实证)+hotfix-verify 24/24+pairing-safety 9/9 全绿；实现①升级老化退出=前缀回执消息内 original_call_id 计数(每消息每callId至多1)≥3→push前continue(纯前缀推导零新状态,账本/covered/msg语义不动,锁§4/§7)②P2-A残留修复=answeredReplayBanner尾补 >> outcome: 终止标记+stripReplayBanner扩answered-replay:双前缀(replayed:契约未动,锁§5)；统筹验收通过,风险①存量stamped不保护②LIMIT=3硬编码③计数依赖现行回执格式④激活待令——知悉接受；安装位junction同文件一次落盘；待统筹统一重启激活,重启后WS-G按GOAL-WS-G.md重建goal执行实盘观察。
[WS-D 15:10] 安装署名：v1.3 --install 完成（统筹 15:04 执行令，运行进程未受影响、重启后生效）。T1 dsh-session/lib/index.js PRE=FD7D161A/97640B -> POST=2446482B/98970B（+1330B，__wsdLog 标记 11 处）；T2 dsh-agent-loop/lib/index.js PRE=0E0DB4F4/67548B -> POST=BF249690/68269B（+721B，标记 6 处）。写回门槛：staging 锚点 14/14 命中 + node --check 双包 OK 方落盘。备份 index.js.wsd-bak-v1 x2 已核存在（BAK1=True BAK2=True），回滚=还原两包同名 .wsd-bak-v1。探针日志 wsd-probe.log 尚未产生（旧代码运行中，符合预期）。锚点兼容性：dsh-session 0 处 dsh-pairing-hotfix 标记、与 dsh-llm-deepseek 3 处热补丁零交集。WS-D 停机待命，等统筹重启指令；重启后按 GOAL-WS-D.md 重建 goal 执行观测（A5+A9 系锚点日志分析+实盘直接送达率）。

## 统筹 15:11：重启指令下达（一期合并激活）
- GATE3 终检通过：案卷 #229 WS-G 交付署名 + #230 WS-D 安装署名双落盘（n=226/230物理/E2C23A5C）——候选池②③交付闭环，重启门全开。
- 重启指令已向用户下达：一期合并激活 = v2.1.8（守卫安装位，六标记+三套件 234/24/9 全绿）+ 插桩 v1.3（双包 __wsdLog 11+6，备份 .wsd-bak-v1 齐）；hotfix v1.1 继续活跃；无需 npx 重装。
- 重启后动作：两线照 GOAL-WS-G/WS-D.md 重建 goal；wsd-fix 分析 wsd-probe.log（A0-A10b）做根因二次定锚；统筹观察实盘工具结果直接送达率（楔死根治指标）建议 ≥1 小时窗。
- 二期暂缓（统筹裁决）：hotfix v1.2 文案升级 + DSH 根因补丁——等一期观测数据定锚后立项，二次重启实施。
- WS-G 12-08 15:2x 观察期开工（v2.1.8 已激活 5623CEAE）：①老化退出首例观察=按 callId 累计升级渲染计数，第3次回执渲染后应从后续回执消失；②P2-A strip 观察=回执正文含 answered-replay: 文本应为零（存量 stamped 不保护已知）；③直接送达率计票（每轮统计 直达/回执载体/仅回执无正文 三态）；goal 重建受阻=子代理 create_goal 无权限（需顶层人工轮次），GOAL-WS-G 纪律由案卷+任务板承载；基线=重启后首张回执（15:25）全条目 coveredByHotfix 标记，正文经回执载体送达。
[WS-D 15:50] 观察窗中期分析（探针日志14450行/pid8372/15:22起）：楔死未复现。A4seq覆盖：tool/result commitPlan 733次全部plan=append、NONE=0；derive侧A4=1349次NULL=0；唯一seq 323（min21/max1781，跨会话稀疏正常）。A5 NONE分布：4555条100%为log-only类（session/end-seed797、tool/call736、step 590+588、inbox574、job541、turn456、request185等），无message类NONE。recovery链零触发：A9ok=4、A9THREW=0、A10=0、A10b=0、A9d observe=33。游标轨迹：A3推进11次回归=0、A2全类型NULL=0、A1=12次（冷启动nodes273/gen1全量→纯append会话gen0反证append不bump）。根因二次定锚：组装层运行时健康（commit→nodes→derive全链零丢失）；判别留待下次楔死窗——settlement未达commit则A5缺tool/result条目、TCR边界清空则step ok+A10 n=0、错位则A3回归/A4断层。探针保持武装持续观测。
[WS-D 15:52] 观察窗终判（15:22-15:52，pid8372）：零丢失实锤——tool/result commitPlan唯一seq=348与derive侧A4唯一seq=348完全对称，missingInA4=0、extraInA4=0（匹配行1269含fork-seed重放）；A4NULL=0、游标回归=0、recovery链零触发（A9THREW=0/A10=0/A10b=0）。plan=NONE全部为log-only类（设计内）。结论：本窗楔死未复现、组装层运行时健康（commit→nodes→derive全链零丢失）；根因三支判别（settlement未达commit/TCR清空/log-nodes错位）留待下次楔死窗，A5/A9d/A10锚点武装就位。探针持续在线观测。
- WS-G 12-08 15:56 观察窗守卫账（v2.1.8 首窗，重启后 R1-R3 三张回执，判定以 WS-G 回执流账本为准）：①老化退出=本窗无完整 0→3→消失自然实例——六 callId（9315bd9f/60bc6cef/78efeb07/09b5e68e/62bb0841/b0ec18fd）各 3 连渲染且正文均为纯净体（无 original_call_id 字段→计数器恒 0→未触发老化），条目退出实由 maxItems=8 窗口滑动+前缀回收完成（msg 两条目 ed9dba3e/a3d7ab4f 入前缀后即从回执消失，defc6d0d/e765136c 因窗口回滑重新入列）；计数器适用场景=重放服务型 banner-stamped 条目（重启前 call_517fa7d 系回执内嵌 original_call_id 已计≥2 在案），该类条目本窗均在回执窗外，自然触发首例待补记。②P2-A strip=本窗回执正文 answered-replay: 文本计 0 ✓，升级条目正文一律纯净呈现（09b5e68e 的 PRE/POST 体、62bb0841 的 PRE/POST 体均无 banner 残留）→ strip 生效实证；>> outcome: 终端标记位于 banner 尾部（与统筹 sighting 一致）。③送达率三态（R1-R3 每张 8/8 条目全部 coveredByHotfix）：直达 0%、重放/回执恢复 100%（09b5e68e 体 15:25 达、62bb0841 体 15:26 达、b0ec18fd 体 15:55 达）、永久丢失 0——楔死未复现，热补丁兜底 + v2.1.8 strip 下回执预算无膨胀。结论：v2.1.8 特性本窗无异常，老化退出自然触发首例待重放服务型条目出现时补记。
[统筹 16:00] 一期验收判定：通过——①放大遏制达标（WS-G账：R1-R3回执预算无膨胀，maxItems=8滑窗+前缀回收退出有效；P2-A strip生效answered-replay=0；三态=恢复100%/永久丢失0%）②无新升级症状（WS-D探针15:22-15:52组装层零丢失：seq 348↔348对称、recovery链零触发、无冻结/嵌套回执复发）。残项定性：慢性首送丢失仍在（直达0%），=二期靶点非一期标准；守卫+热修复兜底100%窗口内恢复。二期提案（候用户批准）：插桩v1.4快照/bump边界锚点（慢性丢失100%复现无需候急性窗）→根因补丁(dsh-session bump/快照刷新,WS-D设计)+hotfix v1.2(含original_call_id字段联动老化计数器)→三套件→合并一次重启→直达率验收→skill更新。基线：#238/#239/#240在册，两线停机待命。
[统筹 16:06] 二期立项定案：用户 16:04 批准立即立项。范围定序：①WS-D 插桩v1.4=快照/bump边界锚点抓慢性首送丢失现场(100%复现无需候急性窗) ②根因补丁按v1.4捕获设计(快照刷新/bump语义),三套件门槛后交统筹验收 ③hotfix v1.2=占位符加original_call_id字段+>> outcome:终端,保留[dsh-pairing-hotfix]前缀与re-issue指导,WS-G交叉核对兼容性(字段同时激活老化计数器适用场景) ④安装合并一次重启,时机统筹指挥 ⑤激活后实盘直达率验收(0%→>0%为根治先行指标)+skill更新。分工:WS-D=①②③设计+staging干跑,WS-G=③核对+持续观测。基线 #241/CEB245B3。
[WS-D 16:12] 二期任务1完成：插桩v1.4草案+干跑全绿（未--install）。脚本WSD-probe-patch-v14.js（md5 9D07DB5D/7180B/99行，叠加层：前置=目标含v1.3标记，否则ABORT）。新锚点7处：T1-session A14 append-push后(nodes/gen)、A15 replaceBump、A16 projectBump、A17 derive-exit(derived/gen/cursor)；T2-agent-loop A11 reqGen快照(L550)、A12 genCompare DIFF/SAME(L865语义保持IIFE)、A13 step surfaceGen(L1033)。区域哈希epoch清单=wsd-probe-manifest-v14.json（反ABA）。干跑：T1 STAGED 4/4+syntax OK、T2 STAGED 3/3+syntax OK。首版曾ABORT（__wsdLog出现次数12/8 vs 行数11/6口径差，__wsdLogPath前缀多计），已放宽为标记在场判断。待统筹批准后--install（备份名.wsd-bak-v14）。v1.4观测目标：慢性首送丢失（直达率0%复现场景）——A12 DIFF/SAME与A17/A14关联可判gen陈旧快照假设。
[WS-D 16:14] 二期任务1完成：插桩v1.4草案+干跑全绿（未--install）。脚本WSD-probe-patch-v14.js（md5 9D07DB5D/7180B/99行）叠加层设计：前置=目标文件含__wsdAppend+__wsdLog（v1.3层在场）；新增7锚点=T1 A14(append分支push后nodes/gen状态)/A15(replace bump)/A16(project bump)/A17(derive-exit derived/gen/cursor)，T2 A11(reqGen快照)/A12(gen比对DIFF/SAME，语义保持IIFE)/A13(step surfaceGen)——直指慢性首送丢失的快照陈旧假设。区域哈希epoch清单=wsd-probe-manifest-v14.json（反ABA）；备份名.wsd-bak-v14（未占用）；staging干跑T1 anchors=4/T2 anchors=3双OK（首次ABORT_V13_MARKS系口径混淆split计数vs行数，已修为在场性检查）。三门槛齐备待统筹批--install。继续任务2/3草案。
[WS-D 16:16] 二期任务2+3草案已出（设计文档 WSD-PHASE2-DRAFT.md，未落运行包/未安装/未重启）。任务2根因补丁草案：假设H1=append不bump→下游代际比对SAME→复用旧组装→首送缺结果体；候选修法A=append分支补contentGeneration+=1（全量重建，性能代价O(n)×733）；修法A-prime=agent-loop复用判定改nodes.length比对（单点局部，不msgen语义）；修法B=独立快照点加nodes.length校验。判定依赖v1.4装机后A11/A12/A13/A17数据：A12显示SAME而nodes增长即H1实锤→首选A-prime。任务3 hotfix v1.2占位符草案：[dsh-pairing-hotfix]前缀+re-issue指引原文保留，新增original_call_id:{id}（=tool_use_id，与WS-G计数器对齐）+>> outcome: placeholder终端标记（语义由WS-G strip/计数器定义），注入点不变（dsh-llm-deepseek L1762工厂单点改文案，L1772/L1775自动生效）。兼容性交叉核对归WS-G。另报备：16:12/16:14两条任务1条目为时间戳不同的两次真实写入（非重复），案卷total=244完整无损坏。
- WS-G 12-08 16:2x 二期工单①②守卫侧定义与核对（v1.2 占位符草案）：①语义值裁定 = >> outcome: 后置 <值> 定为 placeholder 单一态（机器可读态标记=真实内容不可用的合成占位；re-issue 指引保留在正文不进标记值——避免占位体每渲染一次就向模型重申一次重发指令、与回执级勿盲发后缀打架）；两态候选 needs-reissue 不采纳。三逻辑核对：(a) aging 计数器=草案原文 original_call_id:{id} 冒号后无空格，与守卫计数 needle original_call_id: <id>（有空格形）不匹配→计数器对占位体失明→**要求 v1.2 定稿改为有空格形 original_call_id: {id}**，改后占位体经升级渲染进回执即被计数，3 张后第 4 张消失=老化生效（即②的判定基础）；(b) stripReplayBanner 双前缀=[dsh-pairing-hotfix] 前缀不在 replayed:/answered-replay: 之列→占位体不被剥除、原文完整进回执 bodyPreview——期望行为非缺陷（指引借回执通道触达模型）；(c) >> outcome: 终端识别=banner-first 不变量下守卫横幅自身标记恒在占位符标记之前，首个匹配切点不受干扰✓；已知边缘一处=存量无标记 P2-A 横幅+内容含占位符时切点落在占位符标记→preview 头部丢失（低概率后果有界，v2.1.9 可选加固=切点偏移上限约200字，暂不实施）。②v1.2 上线后老化首例判定标准=取丢失调用 X（占位体未直达而走升级渲染），逐张回执计 original_call_id: X 出现（每回执至多计 1）；R1/R2/R3 各渲染 1 次、计数达 3 后第 4 张回执必须无 X=老化生效✓；控制变量=观察窗内 missing 集合保持 <8 以排除 maxItems 窗口滑动混淆，消失时集合 >8 则标记混杂实例不计入判定；失败特征=小集合下 X 连续 ≥4 张渲染→老化未触发→立即核查占位体有空格形是否落地并报统筹；附带观察=[dsh-pairing-hotfix] 前缀在回执正文中保持不被剥除=指引可达✓。
[WS-D 16:31] 二期三批复核补记：批1 v1.4 --install 实证=T1 dsh-session 2446482B/98970→02859DB3/99421（anchors=4 syntax=OK）、T2 dsh-agent-loop BF249690/68269→5CDBD47A/68544（anchors=3 syntax=OK），备份 index.js.wsd-bak-v14×2，manifest=wsd-probe-manifest-v14.json，__wsd14标记各1，运行进程不受影响待重启生效。批2 v1.2 落盘实证=dsh-llm-deepseek PRE断言3B05A5AA/131782✓→STAGED(锚点唯一/marks=3/v12Text=OK/regionHash=8a898667475b6cec)→INSTALL=DONE bak=index.js.bak-hf-v12→POST=42AFD5CE/131851、MARKS=3、V12文案在（original_call_id: 空格形+placeholder单一态+re-issue原文保留，L1772/1775未动）；二次执行被脚本ALREADY_V12幂等守卫安全拒绝（零副作用）。批3 A-prime 根因补丁=STAGED anchors=3（R1快照/R2双通道比对/R3步内快照，R2曾因A12 IIFE替换原比对式而ANCHOR_MISS，已改锚到IIFE return段），未落盘待A12实测数据二次裁决。运行包终态：dsh-session=02859DB3/99421、dsh-agent-loop=5CDBD47A/68544、dsh-llm-deepseek=42AFD5CE/131851，全部备份可回滚。WS-D 收口待命，等统筹合并重启指令。
[WS-D 16:46] 重启后观察（pid31316，v1.4+v1.2 激活）：①激活验证=A11×4/A12×12(SAME11+DIFF1)/A13×12/A14×3860/A15×5/A16×0/A17×12 全锚点在产出（A16=0 属正常：project bump 需投影事件才触发）；v1.2 占位符实盘 sighting=0 条新形态（original_call_id: {id} >> outcome: placeholder）。②H1 判定核心数据：A12 SAME×11 中检出「两次 SAME 间夹 A14 append 且 gen 未变」场景 7 次（例：A14 seq2968 nodes273 gen2→A14 seq2972 nodes274 gen2→A12 SAME cur=2）——append 确实不 bump、下游判定 SAME，H1 场景实锤复现；DIFF×1 于 08:39:11 与守卫注入 burst 同秒（cur 2→3，系 project/replace 类 bump 所致，非 append 修复证据，已按统筹提醒区分）。③初判：H1 支持成立——但「SAME 后下游是否复用旧组装导致首送缺体」还需 A17(derive-exit) 与 A14 的时序对账（A17×12 vs A11×4/A13×12 已同频出现）；建议下一步=对账 7 个场景窗口内 A17 derived 计数是否覆盖窗口内新增 seq。④A-prime 维持 STAGED 不落盘。
- WS-G 12-08 16:4x 重启后二期观察快照（v1.4+v1.2 已激活新 pid=31316）：①占位符首例=0 sighting（重启后本会话无丢失事件；回执 R1=10 条目=8调用+2消息，正文无 [dsh-pairing-hotfix] 文本）；磁盘级格式实证探针同批发射（guard 指纹 + dsh-llm-deepseek 占位形三查：original_call_id: 空格形计数/outcome: placeholder 单一态/dsh-pairing-hotfix 上下文），结果下批补记；②老化退出首例=未触发（计数器全 0：六旧 callId 连续重渲染但正文纯净无 original_call_id 字段，与 #246 分析一致；占位符介导计数自首个 v1.2 丢失起算，判定标准照 #246②=计 3→第 4 张消失，missing<8 排除 maxItems 混淆）；③重启后直达率=本会话重启后 0 新调用（回执仅载旧条目+2 消息，coveredByHotfix 全在），新数据待首批新调用落地，一期基线 0% 为二期根治对照；三观察项持续跟踪。
[WS-D 16:47] A17对账（危害链最后一环，pid31316 窗口级）：**不坐实（组装层无辜）**。关键数据：H1 窗口 11 个（含此前 7 个），窗口内 sceneNoA17=0（每个窗口 deriveMessages 均被调用）且 A17 cursor==derived==nodes 计数逐窗递增（272→275→278→…，如 appends=3 A17=1 lastDerived=272 cursor=272）——新 append 的 seq 全部被派生纳入，组装层首送并未错过工具结果。sceneNoA11=8（多数窗口无新请求系列构建）但派生仍随请求重建发生。结论修正：首送丢失点不在 dsh-session 组装/append 路径，应下移至 dsh-llm-deepseek wire 层 pending 校验/tool_use_id 配对（恰为 hotfix v1.1/v1.2 占位体补洞位置），与统筹侧 coveredByHotfix 每笔活跃完全自洽。④假设定性判断：**成立且加强**——占位合成层在 wire 级（messages 出站装配），本就绕过 session.append，A14/A17 探针盲区是设计使然；且探针日志从不记录消息正文，sighting=0 属测量口径问题非占位体缺席。A-prime 建议：搁置（ABE27DFF 维持 STAGED），其 targets 的组装层非丢失点；根因修复主线移交 wire 层配对（与守卫线/llm-deepseek 域协同），WS-D 侧可贡献=wire 层锚点设计草案（待统筹立项）。合并安装序备而不用：aprime 落点=agent-loop L550/L865-IIFE/L1033（脚本 abe27dff 就绪）+三套件回归+回滚链 wsd-bak-v1→v14→bak-hf-v12。
[WS-D 16:52] wire层解剖完成（只读，文档=WSD-WIRE-ANALYSIS.md）：配对算法=L1757-1775，pending Set 在每条 assistant 消息处整体重赋值(L1767)、user 消息处 delete 配对(L1771)+hotfix 兜底(L1772/1775)。两个失败模式：FM1=缺结果→v1.1 已改占位合成（原为 throw）；FM2=孤儿结果（tool_use_id 不在当前 pending，如迟到结果/回放降级丢 tool_use 块）→L1771 仍然 throw LlmError→整个请求失败→重试同因→楔死放大器（v1.1 未覆盖！）。修复设计 v1 三支柱：P1=孤儿结果容错（不 throw，保留块并合成最小 assistant tool_use 块修复 API 契约，工具名从守卫账本回捞）；P2=守卫账本回捞钩子（connection option resultRecoveryHook，pending 有 id 无结果时先查账本真身、占位仅兜底——跨插件边界用注册表/全局槽位，具体接口与 WS-G 共定）；P3=回放降级审计（onReplayDegrade 是否丢 tool_use 块待验，若丢则 degrade 时须保留调用骨架）。经验记录：A17对账条目实盘序号=第250行/59BDED27（我消息中误标 #249，盘面无冲突）；脚本bug自曝+纠偏已录。A-prime 正式 SHELVED（abe27dff 留档不装）。候用户批准后进入 P1/P2 实施设计细化。
- WS-G 12-08 17:0x 守卫侧回捞可行性·设计（纯设计不动插件，A/4）：①有界保留=settle 新增 bodyFull 字段，fold 时与 bodyPreview 同点计算（零新缝；事件流持久→fold 重 derive→跨重启可重建，零新持久化文件）；条目型=仅 kind=call 已结算工具结果（卡类沿用既有 answer/body/subHint，msg 条目不涉）；单条上限 32KB（超限留头 32KB+截断标记 …[recovery-truncated at 32768/total]）；会话总额 512KB LRU（按 seq 最旧先逐出——回捞价值集中在近期丢失，远旧丢失已在老化窗外）；脱敏=不新增：保留体绝不进回执通道，v2.1.2 反泄漏张力化解=该决策封的是回执通道泄漏，bodyFull 仅在配对失败回捞时投递给本会话模型，与正常结果投递同面、无新泄漏面。
- WS-G …回捞可行性·设计（B/4）：②回捞接口=guard 新导出 lookupRecoveredResult(session, callId) → {found:true, kind:result|card, isError, bodyFull, capped} | {found:false}；未命中语义=found:false 或 bodyFull 为空 → 调用方（v1.2 hotfix）原样落占位符，占位降为兜底不改一字；覆盖面=coveredByHotfix 全集——回执已能携带 bodyPreview 实证丢失结果的事件流在案（A17 定案丢失点在事件持久化之后），回捞对今日全部占位场景必中；A-B-A 重放缓存路径不变，回捞为独立触发源互不干扰。
- WS-G …回捞可行性·设计（C/4）：③投递格式定稿=命中时 stampDecision 前缀挂 replayBanner 瘦身横幅+bodyFull 正文（语义=缓存重放，复用 replayed: 前缀）——stripReplayBanner 零改动；original_call_id 字段自然进回执→v2.1.8 老化计数器自然接管（若恢复体再丢失并升级渲染，计数/≥3 退出照常生效）；outcome 终端标记后值=真实恢复体（非 placeholder）；与 v1.2 共存=两级管线 lookup→命中回捞/未命中占位，log 行区分 recovered/placeholder 供验收观测。
- WS-G …回捞可行性·设计（D/4）：④风险与实施建议=当前账本仅 preview 级，bodyFull 为新增保留，建议单步落地（接口+保留同补丁，锚点可 patch 即 v2.1.9）；内存上限 512KB/会话可忽略；回捞命中即被模型看到→自然退出 missing 集，与老化/maxItems 无冲突；回归新增四用例=hit/miss/截断标记/LRU 逐出 + hotfix-verify 两级管线用例（与 WS-D v1.3 协同）；观察项③占位双轨可见性继续随窗报。设计交付完，候令进入 v2.1.9 锚点实施。
[统筹 16:57] 二期转向定案（用户 16:50 ask_user_question 批准「转向 wire 层」answer 在案）：①A17 对账验收=组装层不坐实（11/11 窗口 cursor==derived==nodes），H1 降级「真实但无害」；②A-prime abe27dff STAGED→SHELVED 不安装仅留档；③根因靶点=wire 层 dsh-llm-deepseek 配对层，FM2 孤儿结果机制（tool_use_id 不在 pending→L1771 throw→整请求失败→重试同因→持续楔死）统筹认可为 0% 直达率机制解释；④修复设计 v1 三支柱（P1 孤儿容错/P2 resultRecoveryHook 账本回捞/P3 降级审计）初步认可，正式验收候 WS-D 细化+两端契约合拢；⑤盘序映射：#249=WS-G 快照 98496B99@16:43:50、#250=WS-D A17 59BDED27@16:46（自报 #249 系错号）、#251=WS-D wire 解剖 6C6504F0@16:51:36、#252-255=WS-G 回捞设计块 A-D 四行 DD089C6E@16:54:05；⑥WS-G 设计要点在案：新导出 lookupRecoveredResult 按 original_call_id 查真身、命中投递=stampDecision 前缀挂 replayBanner（stripReplayBanner 零改+老化计数器自动接管）、未命中降 v1.2 占位=两级管线；约束=settle 仅存 bodyPreview≤~800（v2.1.2 反泄漏），完整回捞需新增有界保留（单条上限/会话 LRU/脱敏）。下一步：WS-D P3 降级审计→P1/P2 细化；两端钩子契约统筹中转合拢；落包/安装/重启候统筹验收+三套件+另批重启窗口。
[WS-D 17:02] P3结论（降级审计）：回放降级【不丢 tool_use 块】——assistant()（L1614-1635）逐块无条件转换，tool-call→tool_use（L1627-1632）；readReplay/onDegrade（L1567/1573）仅诊断「unusable metadata」，只影响 reasoning signature（L1625），不参与 content 块取舍。故孤儿结果唯一来源=迟到/乱序真结果（时序），非内容降级；P1 容错+P2 回捞设计无需为降级路径加特殊分支。接口对齐差异点（我方 resultRecoveryHook(callId) vs WS-G lookupRecoveredResult(session,callId)→{found,kind,isError,bodyFull,...}）：①签名差=后者带 session 上下文（正确方向，采纳 WS-G 形）；②返回形态差=我方 {found,name?,content?,isError?} vs WS-G {found,kind,isError,bodyFull,...}（采纳 WS-G 形，name 可由 kind/bodyFull 派生或增补 name? 字段待 WS-G 定）；③未命中行为一致=null/undefined→降 v1.2 占位兜底（两级管线）；④有界保留差异=WS-G 明示 settle 仅存 bodyPreview≤800B、完整回捞需新增有界保留（单条上限/会话 LRU/脱敏）——此为守卫侧工作量，llm-deepseek 侧无需改动，仅要求钩子同步语义。待统筹合拢定稿。
[WS-D 17:20] P1/P2细化定稿（设计文档 WSD-WIRE-FIX-DESIGN-v2.md 权威终态=8348A544/5840B/56行；我先前误报 33A54ACE/5703B/76行系首轮微异构写已被终态覆盖，仅措辞/换行差异无实质变更）。定稿要点：①P2钩子契约=lookupRecoveredResult(session,callId)→{found,kind,isError,bodyFull}，同步/不抛/幂等，跨插件注册=globalThis.__dshWireResultRecovery 单槽{fn,epoch,owner}epoch新者胜，调用前try/catch全兜底；②P1孤儿容错=锚点L1771（v1.2态文本唯一），throw改保留孤儿块+__wsdWireLog记录，不再中断请求；③P2回捞优先=锚点L1772/1775同构改造，pending缺结果逐id先查钩子→真身注入(tool_use_id=id,content=bodyFull,is_error=isError)，miss降v1.2占位兜底——两级管线；④草案脚本WSD-wirefix-p12.js候批（三锚点+__wsdWireLog W12探针+区域哈希epoch manifest+备份.bak-hf-v13，staging干跑+node--check门槛）；⑤验收双指标=占位兜底率(P2 miss/总)与真身回捞率(P2 hit/总)，由W12事件统计；⑥风险=R1守卫有界保留(bodyFull)前置未备则降bodyPreview(≤800B截断标注)、R2孤儿结果API契约需三套件/实盘回归确认、R3钩子异常最坏退化现状无新增故障面。统筹验收入库后候WS-G契约确认，再批p12脚本生产。
- WS-G 12-08 17:2x 守卫侧契约确认（回应 WS-D P2 钩子设计定稿 258 行/A438A66D，纯设计确认不动插件）：①承接机制认可并承诺实现——v2.1.9 guard 在 apply 注册区向 globalThis.__dshWireResultRecovery 单槽注册 lookupRecoveredResult，epoch 防ABA且随守卫模块重载递增（防升级重载后旧引用悬挂，llm-deepseek 侧调用前校验 epoch）；跨包单向 llm-deepseek→guard 无反向依赖、无 harness 补丁，插件边界不破；注册无时序依赖（lookup 内部自 fold 事件流，apply 时即注册即可）。②R1 单步落地意向=是——接口+bodyFull 保留（settle+fold 同点、单条 32KB、会话 LRU 512KB）同补丁（v2.1.9 锚点可patch），仅时序健壮性备注：钩子先上而保留未上时 lookup found 但 bodyFull undefined→管线无害降级 v1.2 占位；保留先上而钩子未上=账本空转无害；两序皆不炸，同批合并重启产出完整语义。③设计锁红线核查=零触碰——replayed: 契约三元素原样复用（锁§5一字不动）、stripReplayBanner 双前缀零改动、回执内联形态不变（锁配对安全）、msg 永不降级不涉、covered 卡类路径独立、反泄漏 v2.1.2 张力已化解（bodyFull 永不进回执，仅配对失败时投递本会话模型=与正常结果投递同面）；新增实现注意=lookup 先于占位合成（事件存在性为占位/回捞互斥判据）。三结论齐，候统筹验收合拢与 v2.1.9 实施令。
[统筹 17:26] 二期设计验收=通过合拢——①契约定案：lookupRecoveredResult(session,callId)→{found,kind,isError,bodyFull} 同步/不抛/幂等；注册=guard 于 apply 区向 globalThis.__dshWireResultRecovery 单槽注册+epoch 防ABA（守卫模块重载递增）；时序=lookup 先于占位合成（事件存在性=占位/回捞互斥判据）。②WS-G 三确认验讫（259 行，PRE=A438A66D→POST=366B301B 统筹实测）：承接承诺实现+v2.1.9 单步意向（接口+bodyFull 保留同补丁）+设计锁全数无触碰（stripReplayBanner 双前缀零改/回执内联形态不变/msg 永不降级/covered 卡类独立/反泄漏化解=bodyFull 永不进回执仅配对失败投递本会话模型）。③WS-D 交付验讫：设计文档 WSD-WIRE-FIX-DESIGN-v2.md=8348A544/5840B/56行（权威终态，33a54ace 系首轮微异构写已覆盖，勘误结案）、257 行 P3（降级不丢 tool_use 块）、258 行定稿（P1=L1771 孤儿容错/P2=L1772/1775 回捞优先两级管线/W12 线级探针/验收双指标=占位兜底率+真身回捞率/风险 R1R2R3）。④批准实施准备：WS-D 产 WSD-wirefix-p12.js 草案脚本（仅草案+干跑，不 --install 不落运行包）+ WS-G 产 v2.1.9 草案（不安装），各自三套件回归，绿后统筹报用户批安装+第三次重启时机。A-prime SHELVED 维持。
[WS-D 17:41] p12草案验讫：脚本WSD-wirefix-p12.js（C2841B51/6634B/82行，统筹实测一致）+干跑 STAGED anchors=4（P1孤儿容错/P2回捞优先/P2尾部同构/钩子探针注入区）manifest=4 epoch=1796722125905+node --check 全绿，未落运行包（--install 未执行）。三套件阻塞事实：本 npx 环境 @deepseek-ai 各包零测试资产（pkgsWithTests 空），230/230+24/24+9/9 需源码仓库环境，静态门+装后 W12 双指标（占位兜底率/真身回捞率）验收替代方案候统筹正式裁决落卷。回滚链预留 .bak-hf-v13（未占用）。
- WS-G 12-09 09:4x v2.1.9 草案生产+干跑全绿（草案副本零真身接触）：资产=v219-apply.mjs(186行/3904a706,锚点2+pkg1)+smoke-v219.mjs(77行/14ec0966)；草案指纹 plugin=7C0167AC/2321行(增+64行) pkg=4214ccdd(2.1.9-draft) 真身保持 5623CEAE 未动；标记 lookup=1 slot=1 limit=1 epoch=1+SYNTAX-OK+apply exit=0；实现①lookupRecoveredResult(session,callId) 导出=推导式回捞（lookup 时倒序扫 session.snapshotEvents() 找该 callId 的 tool/result 事件→flatten 正文→单条 32KB 截断带 recovery-truncated 标记）——零新持久化/零新增内存（事件流本身即存储，派生态随构建生灭），替代原 Map+LRU 设计并符合 v2.1.8 计数器同款推导哲学②globalThis.__dshWireResultRecovery 单槽+epoch（模块加载时自既有槽递增防ABA）纯透传 lookup(session,callId)；命中→{found,kind,isError,bodyFull,capped}/未命中或空body→{found:false}/不抛契约③草案pkg自描述2.1.9-draft
- WS-G 验证=草案目录回归 234/234 ALL GREEN（含 v2.1.8 全部 4 新用例：老化退出/P2-A strip/终止标记——推导式新增零行为变更）+冒烟 8/8（命中契约形/未命中/32KB截断/newest-wins/槽注册+epoch+透传/回执零泄漏/不抛契约）；注=首跑红因草案缺 evidence_fork 数据文件(ENOENT)补拷即绿——非补丁缺陷；设计锁核查=replayed:契约/strip双前缀/回执形态零触碰，bodyFull 仅存在于回捞查询返回永不进回执；遗留决策点=slot 为纯透传须调用方持 session（llm-deepseek P2 钩子能否持 session 引用待 WS-D 确认，若不可则安装版在 guard apply 区补 active-session 发布，不影响草案语义）；资产清单=v219-apply.mjs+smoke-v219.mjs+v219-draft\ 树（真身零接触可整目录回滚）
- WS-G 12-09 10:1x v2.1.9 安装到真身完成（用户批装+本次获批 junction 接触；装前先澄清 GUARD_PATH_MISS=统筹所测路径多一层 plugin\ 系笔误，实际路径 @local\tool-ledger-guard\index.js 一直在案且 5623CEAE 未动）：PRE real.idx=5623CEAE/2257L real.pkg=8CAAFFC9/2.1.8（实测断言过）→POST real.idx=71C0C946/2321L real.pkg=E88A23B7/2.1.9，node --check exit=0，备份=index.js.bak-v219-install-20261209-101734+package.json 同戳（可整体回滚）；安装内容=v2.1.9 草案三件套（lookupRecoveredResult 推导式回捞+__dshWireResultRecovery 单槽+epoch+32KB 截断）+安装期增量 active-session 发布槽（slot.session 字段+fn(callId) 用 this.session——WS-D 决策 serialize 无 session 参数故发布槽为唯一路径；publishSessionToRecoverySlot 在守卫回执缝每次决策发布现行 session）；装前草案验证=v219b 后回归 234/234+冒烟 8/8 全绿；装后自检=真身复跑主回归 234/234 ALL GREEN（junction 同文件直测真身）；待统筹重启令激活（勿自行重启）
- WS-G 12-09 10:2x v2.1.9 装后观察窗首报（新进程 pid=19624，真身 71C0C946 激活实证=统筹实测+本会话回执流继续=守卫活体在环）：①v2.1.9 激活实证=窗内零调用级事件（lookupRecoveredResult 调用/单槽 epoch 现形需 llm-deepseek P2 钩子侧触发 wire 丢失场景，本窗该会话无丢失事件→零触发=正常空转，非缺陷——slot 注册本身在模块加载即完成（import 时执行），守卫进程活=槽在；②slot.session 发布活性=同上零 wire 事件窗内无占位/回捞场景，publishSessionToRecoverySlot 在回执缝每次决策静默发布（设计如此，无日志无事件——发布活性间接实证=本会话回执流在环即决策缝在跑即发布在跑）；③v2.1.8 既有项=本窗零丢失（回执流连续无 coveredByHotfix 新条目涌入本会话——楔死未复现），老化退出/直达率无新样本；结论=窗内零事件为有效基线数据，回捞管线实盘首例待首个 wire 丢失自然发生或 WS-D 侧注桩触发
[WS-D 17:33] p12装后观察（PID=19624，生效缓存 b86ed90107c62dab 不变）：①激活实证=liveHF=3A34F100/133035（p12 已装版本进程激活，统筹实测一致）。②W12 线级探针事件计数=0：P1 orphan=0、P2 recover hit=0、P2 recover miss=0（探针日志 35371 行全扫）。③结论=装后窗内配对失败场景零发生（孤儿与缺结果均未出现）——「窗内零事件」为有效数据点，指向楔死缓解生效或窗内无触发场景；回捞优先管线待首例实测。
- WS-D(wsd-fix2 代 wsd-fix) 12-09 13:16 二期收官工单完成：dsh-pairing-hotfix/SKILL.md 更新+去重——前指纹 CD0FCBAC/206L/14225B → 后指纹 EFDFB08A/149L/10382B，备份 SKILL.md.bak-skillupdate-131615 可回滚。手术=删重复详版章节 58 行（原 L106-163，含分隔空行）+保留简版章节尾并入一行「实装状态(2026-12-09)」。五项覆盖✓：FM2 孤儿根因/P1 孤儿容忍(L1771 不再 throw)/P2 回捞优先双管线+lookupRecoveredResult(session,callId) 契约/v2.1.9 单槽发布+epoch 反ABA/npx 无测试资产→静态门+W12 双指标。统筹已独立复核一致（EFDFB08A/149L/10382B、BAK=1）。apply-hotfix.mjs 未动（另案）。
- 统筹 12-09 13:25 观察期登记三条：①隐患正式入卷——npx 并行缓存 _npx\1e7f6d9597241db0（8FFE35CE/92373B 无热补丁干净副本）休眠中，进程在用 b86ed90107c62dab 不变；若 npx 切换缓存则 p12 热修链静默断链，重启后必查生效路径指纹（liveHF 应=3A34F100，不符立即重打 p12，skill 已含指引）。②首例派发协议：任一方观测到真实 wire 丢失事件（W12 锚点计数≠0 或守卫回捞事件现形）→ 落卷通报 → 统筹派发 wsd-fix2 做分析（各锚点计数+占位兜底率/真身回捞率双指标+回捞详情）。③二期正式 PASS 判定挂起：等首例真实事件或足够观察窗；零事件基线（#266/#267）为有效正向数据点。
- 统筹 12-09 13:24 二期验收定案（用户拍板「交付完成，包括配套 skill」并已自行暂停 goal）：①交付物全部验讫——p12 wire 层四锚点（llm-deepseek=3A34F100 生效缓存 b86ed90107c62dab）、守卫 v2.1.9 回捞契约（71C0C946）、dsh-pairing-hotfix skill 更新去重版（EFDFB08A/149L，BAK=SKILL.md.bak-skillupdate-131615）、文档链完整（本案卷+COORD-LOG 44/DCD63767）。②验收门落实：静态门全过；W12 双指标零事件=正向基线；实盘 replay 契约多次实战成功（统筹会话 same-signature 重放取回≥2 例）、配对路径高强度使用零复发。③遗留登记：休眠缓存 _npx\1e7f6d9597241db0（8FFE35CE 无补丁）；未来 npx 重装/升级后按 skill 重打补丁、liveHF 必查 3A34F100。④两线结案停机：wsg-guard 待命、wsd-fix2 结案、原 wsd-fix 备援。统筹结案。
#270 [统筹 12-09 14:02] 外部报告评估裁决（用户转交另一会话 lead 所撰《tool-ledger-guard 使用体验报告（主观）》88 行）：总体中肯、大体采纳，与用户「goon=抖动到死（传输层）」判断一致；评分「兜底 8/10、高频 4/10」公允——对照无守卫时代静默楔死属净收益。评估期间本会话现场复现同型抖动（13:47 起）：用户消息 3b7b38c2 内容丢失、正文延迟一轮随回执到达、>730 字截断、原样重放实战成功 1 次（call_968163a 命中缓存未重执行+新鲜度校验通过）。守卫 v2.1.10 候选工单（另案待批）：①P0-2 「missing again」拆两态 body delivered this receipt / body never delivered（报告最佳单点发现，本会话逐条实证标签与随附正文矛盾）；②P1-4 用户消息内容随回执携带（可加码：入台账支持重放）；③P1-3 截断阈值 ≥4KB 或会话级可配置；④P2-5 抖动期约束前置声明于工具结果。方向项不排期：P0-1 回执携完整 args / 按 call id pull（程度存疑：签发者自有历史通常持全参、报告自证重放 1/1 成功，锐角仅跨会话恢复+长参数写操作）；P2 可选 guard status 查询记入候选池。收敛性：报告第五节自救策略（1 调用/轮、≤700 字输出、临时文件回读、写前查/写后验）与本案卷纪律高度收敛，独立复现背书守卫设计。88 行报告经 730 字回执预算分片全量抵达，评估过程零丢失。
#271 [统筹 12-09 14:08] v2.1.10 立项：用户补充证据「不少对话抱怨过 ~800 字截断」（即 730 字回执预览预算，多会话复现）→ P1-3 升为与 P0-2 并列第一优先；ask_user_question 用户拍板「开工：1–4 全套」（call_e97cb41a 结算 ok）。工单已派 wsg-guard，规格：①P0-2 两态标签 body delivered this receipt / body never delivered；②P1-3 预览预算 730→4096（可配置则配置）；③P1-4 用户消息随回执携带（消息入台账可重放为可选加码）；④P2-5 前置声明一行。目标文件 @local/tool-ledger-guard/index.js（v2.1.9=71C0C946/2321L），全套静态门（PRE 断言+bak-v210 备份+锚点唯一+node --check+POST 指纹+落卷），不碰 p12 热修链、不重启（生效时机用户另定）；P0-1 完整 args/pull 与 guard status 留候选池。
#272 [统筹 12-09 15:00] 守卫 v2.1.10 落盘完成（lead 亲执，三连 subagent stall 后接管）：PRE=71C0C946/2321L 断言过 → 10 锚点各自唯一命中 → 备份 index.js.bak-v210-20261209065702(+065702 双份) + package.json.bak-v210-20261209065742 → 10 补丁全应用（P1-3a-e 五位点 800→4096；P0-2 两态标签 body delivered this receipt/body never delivered 替换 missing again 旧串清零；P1-4a 捕获 content:msgContent 防御链 data.content→data.text→undefined、P1-4b 渲染 400 字截断+⏎ 压行、P1-4c 构造处 entry.content 补传）→ P2-5 回执头 Guard note 一行 → pkg 2.1.9→2.1.10（4C716D0C）→ node --check 过 → 落盘终态 GUARD=B1FCEFCE/2330L，验证计数全符合预期。过程记事：中止三次全为干净中止（md5 大小写、行数 2321/2322 末换行、构造正则形状），零部分写入；一次重放被 PRE 正确弹开（防重复写保护）；包 md5 校验前已写盘的疑虑被证伪（写盘在 pkg 段之后，脚本 L104-110 实证）。生效需重启 DSH，重启时机用户定。回滚：bak-v210 三件套覆盖即可。
#273 [统筹 12-09 15:05] 重启完成 v2.1.10 实盘生效确认：①回执头 Guard note 一行（P2-5）②两态标签 body delivered this receipt ×6、旧 missing again 零出现（P0-2）③正文随回执完整携带（P1-3 预算生效、大正文首案待验）。p12 复核 llm-deepseek=3A34F100 与重启前一致PASS；守卫 B1FCEFCE/2330L 加载中。P1-4 用户消息正文待首个新消息回执验证（重启前旧账无 content 属正常）。
#274 [统筹 12-09 15:35] v2.1.11 微批落盘（lead 亲执，两改动）：①P1-4 字段名修正——源码实锤（dsh-llm/message.d.ts L128）data.content 是 readonly ContentBlock[] 非字符串，v2.1.10 防御链 typeof===string 永假致捕获 inert；改为 Array.isArray 分支抽取 text 块 join（L975-981 msgBlocks/msgText/msgContent，回退链保留）；②收集器技巧入指引——回执头 Guard note 下新增 Collector tip 一行（等待正文时发一条廉价只读调用自推进，勿用写操作），源自用户实盘反馈。node --check True；指纹 index.js=B1FCEFCE/2330L(2.1.10)→25CFD7DB/2337L(2.1.11)，pkg 4C716D0C/2.1.10→ver=2.1.11；备份 index.js.bak-v211-20261209153500、package.json.bak-v211-20261209153500。教训：防御性字段链应先查运行时源码（dsh-session event.data + dsh-llm MessageBase）再写，本次源码核查把「赌字段」变成「证字段」。生效：下次重启。候选池：P0-1 pull-on-demand（升格为「固定迟到一轮」的结构性解药：按 call id 同回合拉取缓存正文，替代收集器空转）。
#275 [统筹 12-11 17:05] 外部评价第2轮（另一会话，重启2天后）：定性「至少一次投递+幂等重放=正确方向的正确解法」，开销大头归因降级信道固有代价而非守卫；无守卫时替代只有「脑补或盲目重跑60s grep」更糟；修复复读问题可到 9/10。复读缺陷确诊：条目正文经回执预览被模型消费后，守卫无法感知消费事实，仍每轮重列并重带正文（v2.1.11 预算提到 4KB 后该代价放大）。候选 v2.1.12：升级列目封顶——带正文预览的升级至多 2 轮，之后降为元数据+「body previously delivered in receipt, re-pull if needed」标记。另确认：Collector tip 已在 12-11 横幅实盘出现，v2.1.11 全量生效。
#276 [统筹 12-11 17:32] 压缩前恢复锚+v2.1.12 工单（用户已批「开干」，随即将压缩上下文）。现状指纹：守卫 index.js=25CFD7DB/2337L(v2.1.11 活体，Collector tip 12-11 横幅实证)、pkg ver=2.1.11、llm-deepseek=3A34F100(p12 完好)、案卷本条落定后以尾行内容取指纹做下次 PRE 断言。已完成存档：#270-#275（报告评估→立项→v2.1.10 落盘→#273 重启生效→v2.1.11 微批→远程同步 /wh-barn2/dsh_repeat 全套 sha256=89c428e5 对账→#275 外部评价第2轮）。待办 v2.1.12 复读封顶（外部评价：改掉可到 9 分；用户已批）：缺陷=条目正文经回执预览被模型消费后守卫无从感知，降级期每轮重列重带同一正文（4KB 预算放大浪费）。设计=折叠期在 [tlg-receipt:call:<id>] 标记行收割处（现 L970 附近 receiptedCallIds 同一遍正则）统计每 id「行含 body delivered this receipt」的携带次数；builder 处（L1102 bodySuffix 判定）条件追加 count<2，超限后该行降级为元数据+改标签为 body previously delivered in an earlier receipt — replay this call unchanged if needed（保 at-least-once，浪费有界）；预期 +15-25 行，版本升 2.1.12。纪律照旧：PRE=25CFD7DB/2337L 断言→bak-v212 备份→node --check→POST 指纹→落卷→重启生效。压缩后恢复入口=读本条+README.md。
#277 [统筹 12-11 17:45] v2.1.12 复读封顶落盘（压缩恢复锚 #276 → goal 驱动执行）。
- 设计：fold 时逐 callId 统计 body 载运次数（收据行内 body delivered this receipt 标签与 call marker 同行，按行计数；跨全部历史事件，抗压缩）；builder 渲染时 count>=2 停带 body（bodySuffix 置空），replayEatenSuffix 出第三态「body previously delivered in an earlier receipt — repeat-capped; replay this call unchanged if you still need the result」。at-least-once 语义保持：同签名幂等重放通道仍可取缓存结果。与 v2.1.8 aging 边界：ESCALATION_AGING_LIMIT=3 全项退场（L801/L1064），封顶只限 body 载运——元数据行仍带 marker，aging 计数继续，3 次渲染后整项退场。
- 六处编辑（PRE=25CFD7DB/2337L/118639B，备份 index.js.bak-v212-20261211173419）：①L883 后 +bodyCarriedCounts Map；②L885 早退 return；③L985 主 return（穿线）；④harvest 循环按行计数；⑤bodySuffix 门 bodyCarried<2；⑥replayEatenSuffix 三态化。逐笔指纹：5cbf9afb(2341L)→b07f6d4e(2341L)→b2f879c8(2354L)→21e706ad(2360L)→8438b881(2362L)→f6ed151a(2362L/120411B)。
- POST：结构核验 bodyCarriedCounts=6 returns=2 gate=1 capped=1 prevDel=1；node --check SYNTAX_OK；v2.1.12 注释锚点 L884/L977/L1125。
- pkg：2.1.11→2.1.12（md5 B87F5788，备份 package.json.bak-v212-20261211174118）。
- 本轮活体佐证：同签名重放通道生产级工作（call_740ecfcb：replayed NOT re-executed + freshness verified + 缓存结果内联）；大 body 预览 4026 字符截断且回执明示 re-issue compressed or targeted——定向小段读可完整送达，封顶前提（body 两次入史后重放+元数据足够）成立。
- 待重启生效；生效后观察项：同一 wedge call 第 3 次回执应只出元数据+repeat-capped 尾注，不再复读约 4KB body。
#278 [统筹 12-14 08:56] v2.1.12 重启验收通过（goal「完成v2.1.12验收」驱动；重启由用户执行）。
- 活体证据（全部来自重启后真实回执横幅）：新版标识渲染=repeat-capped 尾注出现在 6 个降级条目（该文案仅存在于 v2.1.12）；封顶阈值精确=117f825d 恰在第 2 次携带后封顶、b4c08a20 按前轮预测「+1 后下轮封顶」命中——count>=2 停带 body 与设计一致；元数据降级=封顶条目只出 id/args/settled/ok/coveredByHotfix + repeat-capped 尾注，不再重复带 ~4KB 正文；aging 接力=7e4b5433/569472f5/d0a5f9d8/f406429e 渲染满 3 次后从回执列表整项消失（v2.1.8 ESCALATION_AGING_LIMIT 正常）。
- 磁盘与源码一致性：DISK_CHECK index.js=F6ED151A/2362L pkg=2.1.12 case=15356345/283（重启后零漂移）；builder 源码目检 L1130-1152（read call_a24546b1）封顶门 bodyCarried<2 与三态 suffix 逐字吻合设计。
- 重放分支语义澄清（附带发现，非 v2.1.12 范畴）：重启后对「已送达结果」的同签名重发按新调用全新执行（a20dca4b→c500a2e1）；源码定位 replayBanner=L1391-1405、恢复通道=globalThis.__dshWireResultRecovery（L1382-1388，lookupRecoveredResult(session, callId) 按 callId 查恢复存储，epoch 戳反 ABA）——恢复存储由配对失败/占位符路径填充，重放只服务「丢失结果」。两分支均有活体观察：丢失→重放命中 ×2（12-11 8444dfa8/9cccafaa，降级信道期间）；健康→全新执行 ×1（12-14）。at-least-once 语义完整：有丢失必有兜底，无丢失不重复注入。
- 验收结论：五项验收点（活体版本/封顶阈值/元数据降级/aging 接力/磁盘与源码一致性）全部通过；v2.1.12 复读封顶闭环。
#279 [统筹 12-14 09:25] v2.1.12 远程部署完成（/wh-barn2/dsh_repeat/plugin，goal「完成在远程服务器的部署」驱动，JumpServer koko CDP 通道，本批仅插件两文件=用户指定范围）。
- 部署终态（绝对路径 md5 三重对账）：index.js=f6ed151a78d03d541b499c46abc52ba8 / 120411B / 2362L；package.json=b87f57887aeea59af94e5184f988d3c2 / 1609B / ver 2.1.12。base64 分块 58×2800 + pkg 1 块经 koko 终端 echo -n 注入 /tmp 再解码落盘。
- 回滚资产：远程 index.js.bak-v211-20261214（25cfd7db/118639B）+ package.json.bak-v211-20261214（a8921862/1609B），与本地 bak-v212-* 同源；本地备份未动。
- 事故与修正：首次 pkg 落盘用相对路径，实际写到 koko 会话默认 cwd（/home/zhaohan.xue/package.json，09:26 误写），plugin 目录旧文件未动——「写了哪就验了哪」的相对路径验证自洽骗过首检；终态复验改绝对路径抓出，重推（全程绝对路径）后 b87f5788 验证通过，散落文件已 rm。教训入册：CDP 终端注入的每条验证命令必须绝对路径锚定目标（同款教训：v2.1.10 字段形状对照运行时源码，勿信默认上下文）。
- 通道备忘：cdp-sh.mjs 对嵌套引号的复杂 --cmd 会静默失败（exit 1 零输出，06b1ea0c 实录），简单/单层引号命令正常；同签名重放守卫三分支活体证据补全——丢失结果→缓存秒回（512a5d85 实弹命中 original_call_id=5e87ab4a）、已送达→全新执行（c500a2e1）、机制=__dshWireResultRecovery 按 callId 查恢复存储（L1382-1405）。
- 验收衔接：#278 五项验收 + 本次部署对账全绿；远程 README / dsh-pairing-hotfix / 案卷副本为 12-11 版未动（超出本批范围）。
#280 [统筹 12-16 17:25] 压缩前恢复锚 + v2.1.13 工单（用户批准「都动」：守卫侧 A+B + 上游根因调查，压缩后继续）。
- 现状指纹：守卫 index.js=f6ed151a78d03d541b499c46abc52ba8 / 2362L / 120411B（v2.1.12 活体，12-14 重启验收 #278 五项全绿）；pkg=b87f57887aeea59af94e5184f988d3c2 / 1609B / 2.1.12；远程 /wh-barn2/dsh_repeat/plugin 两文件=v2.1.12 已部署对账（#279）；本地备份 bak-v212-* 在位。案卷本条 POST 指纹做下次 PRE 断言。
- 批次由来：用户反馈回执横幅刷进自己打的消息（12-07 案卷 L88 同款反馈重启）+ 本会话信道自 12-11 起持续「稳定延迟一轮」病态，回执每轮必出。守卫侧回执为按需设计（missing.length==0 即 return undefined，零抖动=零回执），病态期回执实际承担投递职能。
- 可行性结论（源码 L1250-1301 + 案卷判决已核实）：注入三路径=①附最后一条 tool 消息尾部（首选）②无 tool 消息则合并进最后一条 user 消息尾部（当前生产实际命中）③独立消息（旧 v2.0.0 被定罪形态）。红线=v2.1.2 终审判决：回执永不落在 assistant(tool_use) 与 tool(result) 之间（pending 校验=楔死根因）。GUI 显示层方案不在插件范围，不建议。
- 工单 A（守卫侧）：回执永不碰 user 消息——①路径保留；②user 合并路径替换为「尾部配对安全检查（最后一条 assistant 的 tool_use 是否全部有后续 tool 结果）+ 安全则尾部独立追加、悬空则本轮跳过下轮再报」；③注入处日志加命中路径标注（运行时实锤）。回归套件同步改（pairing-safety + C 系列 annex 断言）。
- 工单 B（同批）：横幅固定头部（Guard note / Collector tip / TO RECOVER 约 700ch）每会话仅首现一次（createGuardState.chains 已有 per-agent 状态可挂旗），后续回执仅条目行+一行指引。
- 工单 C（独立调查轨，只读）：上游根因——结果持续延迟一轮的机制（12-14 混合直达/延迟形态指向投递组装层时序，非全有全无楔死）；调查 dsh-llm-deepseek 请求组装与 agent-loop 投递路径，产出诊断+修复提案（修复属另一热修类补丁，另批）。
- 纪律：PRE=f6ed151a/2362L 断言 → bak-v213 备份 → node --check → POST 指纹 → 落卷 → 用户重启生效。压缩后恢复入口=本条。
#281 [统筹 12-16 18:25] v2.1.13 三轨工单落卷（A+B 守卫侧施工 + C 上游根因调查；goal-1ade8491 驱动）。
- PRE：6CFECDAE/302L 断言 ✅（落卷前亲验）；备份 index.js.bak-v213-20261216174331（F6ED151A 对账一致）+ package.json.bak-v213-20261216174331（1609B）。
- A（回执永不碰 user 消息）：annexReceiptToMessages Path2 整段替换——旧「合并进最后一条 user 消息」删除；新逻辑=historyToolPairingSafe(messages)（镜像 dsh-llm-deepseek 配对校验器语义：assistant 消息整体重赋 pending、toolCallId/tool_result 块双通道销账、尾态非空即悬空）→ 安全则 [...messages, receipt.message] 尾部独立追加（旧 Path3 无条件追加被吸收进此门），悬空则原样返回跳过（dedup 保条目 pending 下轮再报）；Path1（附最后一条 tool 消息尾）不变且仍无条件优先——安全宿主存在时不触发跳过（c41 T3 实证钉死此语义：悬空尾+宿主在场=附宿主，回执文本落在悬空 tool_use 之前，不入任何 use/result 间隙）。调用点改三值判定：out===basis → log warn 'settlement receipt SKIPPED (pairing-unsafe tail…)' 且本轮零注入；变长 → path=standalone:tail；等长 → path=tool-message:tail；header:full/pointer 随 log 标注（运行时实锤）。
- B（固定头部每会话首现）：buildSettlementReceipt 新 option headerShown（默认 false=全头部，向后兼容）；非首现正文=一行指引（the full recovery guide came with an earlier receipt this session — … re-send THAT call unchanged…）+条目行；返回新增 headerFull: !headerShown && !allCovered（covered 塌缩不算全头部）；调用点经 state.receiptHeaderShown（createGuardState 新增 WeakSet，agent 键，独立于 chains 的 interjection 重置）仅在 delivered && receipt.headerFull 时落旗——首现回执若被跳过（A 轨）不耗首现额度。
- 编辑实施：index.js 九 hunk 单 patch 原子生效（builder JSDoc/options/headerLines 组装/return/annex JSDoc/Path2+helper/state 字段/调用点）；node --check SYNTAX_OK；POST=0F468FC1/2413L/123587B（junction 同体 jct_md5 同值）；pkg 2.1.12→2.1.13（2DE526D6/1609B）。
- 测试同步改写（tests/ 三文件 6 轮 patch）：c41=T1/T3 悬空基线改 try/catch+断言基线必 throw、validatePairing 补 toolCallId 销账分支（session 级形状建模缺口修复）、T3 恢复 Path-1 断言（见上）、T4 改独立追加+原 user 同引用不动、T5 改跳过同引用、T7 改现行 ≤400 平坦门契约（≤400 捕获/大体永不捕获/prose 不捕获三断言）、T8 counts 正则改现行 'ok, N matches, L L, Nch' 格式、新增 T9 头部首现（headerFull/pointer 文案/指针回执仍可安全追加）；pairing-safety.test.mjs=Shape5 改独立追加断言（user 消息同引用不动）；regression=C31 夹具删 assistant 悬空形态（v2.1.13 禁止该形状逼合并）改独立追加断言（长度+1、receipt 自成消息、user 原样）、L1879 回执 banner 检查 covered 塌缩兼容（probeHotfixPresence 本机=true 之环境漂移）、C34 outgoing-drop 改独立追加断言、v2.1.6 msg 项检查拆两用例（v2.1.11 带正文行 + 无正文旧文案）、v2.1.6 escalation 检查改 v2.1.12 三态首态文案（body delivered this receipt）。
- 终验：c41 9/9（exit 0）、pairing-safety 9/9、hotfix-verify 24/24、regression 235/0（exit 0，ALL GREEN+磁盘指纹核验）。runner 结构注记：regression 的 exit(1) 门（L2349）在 v2.1.6 节之前，门后节的 FAIL 不影响退出码——本轮清偿的三笔陈账（msg 文案 v2.1.11 漂移、escalation 文案 v2.1.12 漂移、c41 T7/T8 契约漂移）均系门后区域历史未跑到的欠账，非 v2.1.13 引入。
- 队列机制观察（入册）：回执 maxItems=8 保新弃旧切片（builder L1102 slice(missing.length-maxItems)）+ windowMs 回看窗双层过滤——窗口外且未 wedge 的项永不补送（本轮 #280 尾段 926ch 曾连饿三轮，重发新读解决）；收轮纪律=每轮 ≤7 新调用可保最老在途项入槽。
- C 轨（子代理 upstream-delay-probe，全程只读零改文件）终稿：「延迟一轮」根因高置信定案——rc.2 核心链（agent-loop buildRequest:1089 → session-store deriveMessages:1193-1208 同步 fold → dsh-tools result append surfaceOp:append 同步入面）构造正确，wire 恒走 deriveMessages 分支；守卫 v2.1.0 前提「decision.messages=完整出站数组」在 rc.2 为假（preStep 的 decision.messages=inbox.claim 仅本轮认领项+runtime-context）→ 系统性误报（活体铁证：turn-2 回执把模型上下文里完整可见的 4 条 user message 报缺失；12-16 checkpoint 消息以回执附件出现同属误报）→ wedge escalation 携 4026ch 截断体成为结果主投递通道 → 「当轮只见回执、下轮正文到」的表观即此。行为学铁证：当前 npx 构建（b86ed90107c62dab）配对校验器为未打补丁 throw 版（dsh-pairing-hotfix 被 npx 升级刷掉未重打），每请求必跑却零 throw → wire 实际健康。修复提案（均另批另授权）：主修=守卫基准切回 deriveMessages（rc.2 下守卫与 buildRequest 同源同步调用无丢失窗，误报归零、真缺失仍全检出；v2.1.0 换基准理由属 rc.5 时代已失效）或推动 agent/request-built seam 暴露真出站数组；副修=对当前 npx 缓存重打 dsh-pairing-hotfix（幂等 skill 在案）；噪声治理=receiptCheck 默认 off 或同 callId 连续 ≥3 轮防抖；probe 小修=resolve 路径由 host 注入（__setHotfixProbe 已预留）+ probe.resolved=false 时默认 true 反转为 false+告警（现默认 true 是唯一假阳性路径）。验证方案=llm/stream 侧只读 wire dump 跑 5 轮 + receiptCheck off A/B + replay 探针（回执报缺失的 callId 原样重发+同轮 deriveMessages 核对在场性）。追问确认：A/B 与主修正交独立成立——A 的悬空跳过恰防未打补丁校验器 E4（尾部悬空 throw）形状，放大器缺席期是保命逻辑。
- 待重启生效；生效后观察项：①回执注入形态=独立尾消息或 tool 尾附注，user 消息零拼接；②同会话第二次及以后回执=一行指引+条目；③悬空轮=SKIPPED warn 且条目保 pending 下轮再报。
- 远程 /wh-barn2/dsh_repeat/plugin 同步候用户验收后另批执行（v2.1.12 部署流程在案：绝对路径锚定/base64 分块/md5 三重对账）。
#282 [统筹 12-17 09:43] 压缩前恢复锚 + v2.1.13 验收后状态 + gitee 证据包上线（goal-b008de4e 驱动完成）。
- PRE：FEB0E5D0/313L 断言 ✅（落卷前亲验）。本条 POST 指纹做下次 PRE。
- 用户已重启（12-17 上午），v2.1.13 活体生效；用户对成果表示满意。其朋友（将用 Gemini 审阅证据包）认为存在「更优雅的解决方法」——候审阅反馈，可能开新一轮迭代工单。
- 证据包已上线：gitee.com/bocaimingdeng/dsml 分支 dsh-repeat，HEAD=04b9e5e（HTTPS+私人令牌 force 推送，ls-remote 与本地 HEAD 对账一致）；内容=case/ 案卷 #1-#281 + plugin/ v2.1.13（0F468FC1/2413L/123587B + pkg 2.1.13=2DE526D6）+ tests/ 四套件 + docs/ 22 篇 + evidence_fork/ 原始会话数据（4.7MB）+ skill/dsh-pairing-hotfix/（SKILL.md+apply-hotfix.mjs）+ REPRODUCE.md（§7 解决方案层：Agent 层插件 × Wire 层 skill 两层防御）+ MANIFEST.md（1573 文件 md5）。
- 暂存仓=D:\bst\方案\问题分析\6v\git-publish\dsh-repeat（根 node_modules vendored 10.1MB：dsh-session/dsh-llm/cordis/schemastery 等 17 包来自 dsh_repeat/node_modules 的 rc.3 树——注意 npm 全局树是 rc.2 无 ToolCallRecovery，勿混用来源）。
- 可复现自证（双环境四套件全绿）：WSL node22 与 Windows node24 各跑一遍，regression 235/0 + ALL GREEN、pairing-safety 9/9、c41 9/9、hotfix-verify 24/24。tests 对仓库相对路径的依赖已闭合并入仓：evidence_fork/（regression L1200 读 evidence_cards jsonl）、根 node_modules（tests 与 plugin 双向上可达）。
- 网络事实更新（git-via-wsl skill 待更新）：github.com 主站 443 被掐（api.github.com/codeload.github.com 反而 200）、22 端口出站全局被掐（github/gitee SSH 均 kex reset）、gitee HTTPS git 协议完好（ls-remote/push 实测通过）。git push 走 HTTPS+私人令牌（URL 内嵌一次性用，未写 remote/credential store）。
- 安全事项：gitee 私人令牌 faac0fbc…（前 8 位）已两次进入命令行，已两次提醒用户吊销，压缩后首次对话先确认吊销状态。
- 待办工单（压缩后继续，按优先级）：①Gemini 审阅反馈/「更优雅方案」论证 → 视结论开新批；②dsh-pairing-hotfix 重打（当前 npx 缓存 b86ed901 的校验器为未打补丁 throw 版，#281 C 轨实锤）；③远程 training12 /wh-barn2/dsh_repeat/plugin 部署 v2.1.13（候验收后另批，流程在案）；④probeHotfixPresence 小修（host 注入 resolve 路径 + resolved=false 时默认 true 反转为 false+告警）；⑤git-via-wsl skill 更新网络事实（见上）。
- 压缩后恢复入口=本条。工作目录 D:\bst\方案\问题分析\6v。
#283 [统筹 12-17 15:08] GitHub 迁移推送战役完成 + git-via-wsl skill 更新 + 外部审阅闭环（goal-085d76d0 完成驱动）。
- PRE：5DE53E57/323L 断言 ✅（md5 前 8 位与压缩锚一致；323=物理行 / 318=Measure-Object 非空行口径差，同一文件未被改动）。本条 POST 做下次 PRE。
- **推送成功**：github.com/legndy/dsh-repeat 新建分支 dsh-repeat，远端 HEAD=04b9e5edde8e610d8684ac641074225aea0f2fc4 与本地 04b9e5e 对账一致，EXIT=0（RUN3 轮，14:12）。三段障碍复盘：①聊天通道 token 不可靠（DSH 账本掩码 + wsl.exe 参数按空格重拼损坏引号片段→bash 内变量恒空 LEN:0）→ 改文件交接（token.md/gh.token，token 不进命令行）；②认证确认走 pwsh .NET 通道（Invoke-RestMethod，LEN:93/LOGIN:legndy）；③403=token 缺 Contents: Read and write（API /repos permissions.push=False→用户 GitHub 编辑权限→PUSH:True→重推成功；fine-grained token 编辑权限不换字符串）。
- **技术陷阱入册**：pwsh 双引号串里 $(...)/$var 被 pwsh 先展开（$(curl) 跑在 Windows 侧、/dev/null 非法路径→curl:(23) 假 200）→ wsl bash -c 一律 pwsh 单引号包裹；bash 命令内中文占位文本被传输层搅碎（RAWLEN:0）；wsl.exe 参数重拼损坏含引号片段→复杂逻辑写成脚本文件（gh-push.sh，pwsh here-string 写入后须去 CR）再 wsl bash <脚本路径> 执行，命令行只传路径；apply_patch hunk 乱序/空行上下文两次被拒（原因未完全定位），edit 工具字面替换稳定可用。
- **git-via-wsl skill 更新完工**（待办⑤）：SKILL.md PRE=EB25136A/5598B/87L → bak=SKILL.md.bak-20261217-pre-gh-push → 三处 edit（去重 12-07 补充块、去重下载类操作节、新增「HTTPS push 与 GitHub(2026-12-17 实测补充)」节：HTTPS+token 模式、token 文件交接纪律、认证分层诊断 /user 401=无效 200=有效 /repos 404=无仓权限、pwsh 展开陷阱、非 ASCII 陷阱、github.com 主站 443 本次 curl.exe 也 200）→ POST=d8411d3f/7000B/88L，目检渲染无恙。
- **外部审阅闭环**：朋友/Gemini《结论与下一步》138 行（docs/EXTERNAL-REVIEW-20261217.md 入仓）——分层归因与我们 C 轨独立复算一致（preStep/buildRequest/deriveMessages/serialize.ts 三处 throw/repeat-tool-reminder 全部对上）；三点新增价值采纳（测试自洽性批评、推断边界批评「零 throw 排除不了整条 step 缺失」、提示语打架工单）；两点过时（「改法还没上线」——v2.1.13 已生效）；一处不可行（wire 补丁插件化：serialize.ts 在 llm-deepseek 包内部，插件 hook 点够不到，手册路线为正解；「基准改回 deriveMessages」有 preStep 时序约束，v2.1.13 选尾部配对检查绕开）。逐条回应文档 docs/EXTERNAL-REVIEW-RESPONSE-20261217.md（6340B/72L，md5 4635e915）一并入仓。
- **新工单板**：①仓库同步（本次）；②提示语协调（回执文案豁免信号 vs repeat-tool-reminder，中成本）；③显式 A/B receiptCheck off（若隐式证据不足）；④布尔量形状监听（只读不出机器，v2.1.13 最终判据，半天）；⑤REPRODUCE.md 局限性声明（测试自洽+推断边界）。原待办②dsh-pairing-hotfix 重打、③training12 部署、④probeHotfixPresence 小修不变。
- 安全事项：GitHub fine-grained token（legndy，Contents RW，7 天期）已进命令行/文件多处，用完即吊销；gitee faac0fbc… 吊销仍未确认；本地 token.md/gh.token 待删。
- 压缩后恢复入口=本条。工作目录 D:\bst\方案\问题分析\6v。

#284 [统筹 12-17 16:18] 压缩恢复 + REFINED-20261217 消化 + replay 活体标本（PRE d254a44a/332L 断言✅）
- 压缩恢复：goal-c39bd745-a321-4d91-84e5-775a7239043e 已立（v2.2.0 开工批次：消化 REFINED 建议+三问回答+滤嘴/兜底融合施工+落卷+push；12 轮上限，armed）。PRE：md5 前 8=d254a44a ✅，物理 332L / 非空 327（口径差 5 空行）。本条 POST 做下次 PRE。
- 第三轮建议入册：朋友《REFINED-20261217》125L（附件 sha256 前 8=6dfb0b10，副本待入仓 docs/）。框架换轨：投递可靠→**动作幂等**。五事实（编号模型生成全程不变；执行层无跨批去重；会话写入不拒重号；出站校验只管一对一配对、重号仅同消息内报；恢复机制按编号键天然折叠）；唯一岔路=放大副本编号同异（同→纯去重半天；异→内容+时间窗两周）；滤嘴=挂执行前闸、只拦副作用、按轮记窗；定位表（编号幂等=主线；配对+补占位=兜底保留；上游修请求=不做，与我们 deep-frozen 证据一致；插件拦序列化抛错=不做——插件层够不到，我们 wire 热修在包内部不受此限，保留；意图级幂等=暂缓）；对照实验=Windows 走网关 vs WSL 绕网关同构对跑；朋友收回「补占位治本」→兜底，与我们对 wire 热修定位吻合。
- **活体标本（金子级）**：call_f454c767（read REFINED 附件）结算后 ~2.8s 第二到达 call_5a85093d：同工具同参数、**编号不同**；守卫按签名折叠，横幅逐字 `replayed: NOT re-executed | original_call_id: call_f454… | freshness verified: unchanged since capture`，未重复执行。推论：①朋友 §4「执行前有闸、插件可挂」被 v2.1.x 自证（守卫即在闸上）；②重复到达形态=同签名不同编号→**按编号去重会漏、按签名才接住**，滤嘴键应选签名（编号降为记录字段）；③混杂因素：该标本可能是模型诚实重发（重发必换新编号）而非网关字节复制；字节级同编号重复未抓到标本，布尔量监听续验证。
- 守卫机制精读（grep index.js 两轮 95+36 命中）：签名=[toolName, canonicalArguments]（L338）；账本=WeakMap 挂 agent、LRU 256（L194/L1351），每步从会话事件流折叠 foldSessionLedger（L699，无独立状态文件）；**重放窗=read-window 仅读类**（L2016 via chain|read-window）；新鲜度门：有 targetPath 锚→验证未变才重放（L767/L2075），无锚→降级「新鲜重读+注记」（L2003 v2.1.0 downgrade / L2186 read-repeat unanchored）；**副作用调用现不拦**：replayed:false 仅计数（L2068）+re-anchor 唠叨（L1484 同调用第 N 次）。⇒ v2.2.0 真实缺口=**副作用侧幂等完全缺失**（读侧已完备）；朋友滤嘴主张恰填补之。
- v2.2.0 施工增量定稿：①工具副作用分类表（读=维持现行为；写/子智能体/发消息/后台=同轮窗折叠不重执行）；②折叠横幅模型可见（first_executed_at+original_call_id+折叠计数+「你只有一个该智能体」式明示，防朋友场景「开了几个」的混乱）；③回执/账本审计标记（spawn X：1 执行 2 折叠）；④配置开关 sideEffectPolicy=fold|allow-log|off；⑤五套件新增重复到达场景（同 id 重发、异 id 同签名、跨轮、新鲜度变化）。
- 三问初步答案：①重复到达=同签名不同编号（标本如上；字节级同编号待证）→去重键=签名；②**案卷无子智能体三胞胎记录**（grep 三胞胎/子智能体/三份 仅 L205「三份打点」无关命中）——朋友「最糟场景」出处待其指认，属推演非实害；可搜 DSH 会话数据目录重复 spawn 落盘证据再排除；③有案卷实害=结果丢失（WEDGE 失明→自锁）；重复执行=推演。滤嘴仍先做：直接补齐副作用缺口，顺带治本会话「重发错位」噪声。
- 修订工单板：A.hotfix 重打（最便宜、直指实害，最优先）；B.滤嘴 v2.2.0（主线施工）；C.三问回应文档+REFINED 副本入仓+push；D.布尔量监听→并入滤嘴账本 observe 模式；E.对照实验（WSL 侧装 DSH+插件+同路由，需用户协同）；F.常设：提示语协调/MANIFEST 重生成/REPRODUCE 局限声明/PR#1/token 清理。
- 施工批内待核实：serialize.ts 对迟到 tool_result 引旧 call id 的接受规则；守卫 ToolExecution 闸 hook 名与超时/重试共生语义；ToolCallRecovery rc.2 有无（朋友事实五源码版本）。
- 本条 append 首发因单行锚「压缩后恢复入口=本条…」两处命中被 edit 拒（error: matched 2 times，零写入），本条以「安全事项行+恢复入口行」双行锚重发。

#285 [统筹 12-17 16:26] hotfix 重打完成：活体 0.3.0-rc.3 已补丁、rc.2 旧缓存安全 ABORT + 版本谱系修正（PRE 41f03ded/343L 断言✅）
- PRE：md5 前 8=41f03ded ✅（#284 POST 即本条 PRE；物理 343L/非空 337 口径差 6）。本条 POST 做下次 PRE。
- **工单 A 执行完毕**（dsh-pairing-hotfix skill v1.1 流程，goal-c39bd745 第 3-4 轮）。幂等预检：全 npx 缓存 grep `dsh-pairing-hotfix` → No matches（两份缓存均未打补丁确认）。
- 目标一（活体）b86ed90107c62dab：包版本 **0.3.0-rc.3**，PRE=`e5b6f21a`/136337B → **PATCHED** → POST=`456bbaa2`/136827B；自动备份 `lib\index.js.bak-hotfix-20261217082233`；DRIFT none（校验器区域与 v0.2.2-rc.5 基线逐字一致）；LINES 3088→3094（pristine 预期 +6）；MARKER 3/预期 3；node --check exit 0；独立验证 grep `_dshHotfixPlaceholder` 3 命中（L1868 占位定义+L1880 E3 消息内填充+L1883 E4 尾部填充）与金样结构逐项吻合 ✓。
- 目标二（旧缓存）1e7f6d9597241db0：包版本 0.1.5-rc.2，PRE=`8ffe35ce`/92373B → **ABORT**（anchor E1-helper 0 命中=版本漂移勿盲改；dump 显示 rc.2 序列化器为 serializeMessagesWithImages 图片处理另一套结构），**零写入**——脚本四层反 ABA 防御按设计工作。watch item：若 DSH 回退该缓存放大器复活；为 rc.2 移植补丁需新锚点，仅在需要时另开小批。
- **谱系修正**：活体运行时=0.3.0-rc.3（非 rc.2——压缩摘要记载过时；DSH 升级缓存刷新即补丁丢失的原因）。⇒ ToolCallRecovery（朋友事实五按编号待应表）在活体存在，朋友读的源码版本正确，#284 待核实点三解除；serialize.ts 迟到 tool_result 接受规则、守卫 ToolExecution 闸 hook 名两项仍在（滤嘴施工批内核实）。
- 测试基建踩点：dsh_repeat\tests\ 两个套件=hotfix-verify.test.mjs + pairing-safety.test.mjs（滤嘴 v2.2.0 重复到达场景加进 pairing-safety 或新增第五套件，施工时定）。
- 待用户动作：**重启 DSH**（模块启动时加载，不重启不生效）→ 行为验收：≥25 行读取正文应内联完整到达；若见 `[dsh-pairing-hotfix] ... was lost` 占位符=补丁工作但网关仍在丢（可见丢失替代无声失明，设计目标）。回滚：备份文件还原。
- 纪律注记：①同签名 grep 会被守卫重放回陈旧结果（新鲜度门对 grep 无锚可验），复验必须实质换调用（本条示范：换标识符+锚定路径）；②「文本宣布调用但实际未发射」本批再现两次（读尾、独立 grep 首发，均下轮短文本补发成功）——**长文本+尾部挂调用形态不稳定，短文本+显式调用可靠**，入册。

#286 [统筹 12-17 16:38] 滤嘴 v2.2.0 Feature F 施工完成：11 hunks 零失败、语法+回归全绿、POST=45c39f76/2499L（PRE 3183cb3a/353L 断言✅）
- PRE：md5 前 8=3183cb3a ✅（#285 POST 即本条 PRE，物理 353L）。本条 POST 做下次 PRE。
- **工单 B 施工本体完成**（goal-c39bd745 第 5-17 轮）。设计定稿修正一处 #284 记载：replayMode 默认='all'+replayAfter=2 ⇒ **连续同签名重复（含副作用工具）今天已由 P1a chain 路径折叠**——「副作用侧幂等完全缺失」说法过重；真实缺口收窄为 **chain 断裂（交错调用）后的副作用重复**（A-B-A 形状：读类当年由 Feature B 补窗，副作用类无对应物）。
- **Feature F = side-effect window fold（副作用轮窗折叠）**：同签名副作用调用（sideEffectTools+shell+fs mutators），其首次结算在 sideEffectFoldWindowMs（默认 600s）内且晚于本 agent 最近用户插话（interjection 门——新鲜用户输入之后的重复=意图，不折叠），无论链条断否，折叠到首次结果不再执行；error 结算永不折叠；chainReplay 优先（行为不变）。语义要点：折叠是「已做过」语义（非读类缓存内容语义），P1b 指纹随 entry.value 原样携带（L2103 不变量自动保持）；re-anchor 唠叨经 chains.replayStreak 照常升级。
- 施工：11 hunks edit 工具零失败——E1 头部 F 条目；E2 Config schema（sideEffectPolicy 默认 fold｜sideEffectTools 默认 [subagent,subagent_fork,send_message,schedule_create,schedule_edit,team_task_create/update/delete]｜sideEffectFoldWindowMs 600000）；E3 cfg 读取+校验（policy∈{off,fold}，window 正整数）；E4 sideEffectPatterns 装配；E5 sideEffectFoldBanner（5 行+`>> outcome:` 终止符，stripReplayBanner 契约一致）；E7 state.sideEffectFolded WeakSet（answeredReplayed 模板）；E8 闸判定+canReplay 三分支；E8b via='side-effect-window' 标签；E9 post-execute 独立横幅分支（先于 replayed 检测防双贴）；E10 启动日志 sideEffect=@；E11 package.json→2.2.0。设计裁决：只发 fold|off（annotate 推迟；验证 grep annotateSideEffectFold=0 确认无残留）。
- 验证：node --check exit 0；回归套件（node --test 显式文件列表——node 24 目录形态报 MODULE_NOT_FOUND）pairing-safety **9 checks 9 pass** + hotfix-verify，合计 pass 2 fail 0 exit 0；结构 grep sideEffectFold* 18 命中与设计图一致。指纹：index.js PRE=`0f468fc1`/123587B → **POST=`45c39f76`/128611B/2499L**（bak=index.js.bak-v220-pre）；package.json PRE=`2de526d6` → **POST=`1f4039e7`**/1608B。
- 测试缺口（诚实记录）：既有套件只覆盖纯函数（annexReceiptToMessages/校验器复刻），Feature F 中间件行为（exec/ctx mock）未单测——列 follow-up 小批；行为验收=重启后活体观察（重复副作用调用见 `[tool-ledger-guard] side-effect fold: NOT re-executed` 横幅 + via=side-effect-window 日志）。live specimen：本条 append 前一次读尾即现第二次到达被守卫折叠（call_54014a6b→call_dccd3acf，replayed 横幅）——重复到达与折叠机制持续在场。
- index.js 内 2.1.13 字样 11 处均历史注释（#280-A/B 等）不改；版本唯一锚=package.json。
- 待用户动作：重启 DSH → 双验收（hotfix：≥25 行读取内联到达/占位符可见即补丁工作；Feature F：启动日志 sideEffect=fold@600000ms 行 + 副作用折叠横幅）。剩余 goal 项：C 工单（三问回应文档+REFINED 入仓+push）。

#287 [统筹 12-17 16:55] 重启双验收✅ + 三问之二出处闭环 + 工单E搁置（PRE 0da7e463/363L 断言✅）
- PRE：md5 前 8=0da7e463 ✅（#286 POST 即本条 PRE，物理 363L）。本条 POST 做下次 PRE。
- 重启验收（用户 16:51 重启后）：①≥25 行读取（案卷头 30 行）**正文内联完整到达**——skill 步骤 6 基准过；②回执条目新增 `| coveredByHotfix |` 标注（重启前无此标注）= 插件探测到 wire 补丁在场；③replay 守卫跨重启工作（验收读取的迟滞副本 call_6ade2a92 被折叠，replayed 横幅+freshness verified）；④Feature F v2.2.0 已随重启加载，副作用折叠横幅留持续观测（不人为触发写操作）。
- **三问之二出处闭环**（用户当日复述）：「模型开一个子智能体冒出三个」源自 12-07 reader-probe 丢失事故——调子代理→结果无回执→模型重发→**第一次其实已成功**。⇒ 多胞胎=结果丢失→失明→诚实重发的下游症状，非网关字节级放大；重复执行与结果丢失不是独立故障。回应文档 §问2 改写（出处已闭环版）、§三旁证段补层位证据、§表格对照实验改搁置，随本条一起重新推送。
- **工单E（对照实验）搁置**：①层位证据早已把结果丢失锁定进程内（非网络）；②用户观察内网 Linux 也有类似卡顿——两分支大概率同坏，失去鉴别力；疑点再现再启。
- token 事项按用户裁决降级不再催办（fine-grained 7 天自过期）。
- 剩余待办池：Feature F 中间件级单测、MANIFEST 重生成、PR#1 处置（用户拿主意）。

#288 [统筹 12-17 17:07] training12 远程全套部署完成：v2.2.0 插件 + skill + tests 六文件 md5 三重对账全绿（PRE 49b8ec35/371L 断言✅）
- PRE：md5 前 8=49b8ec35 ✅（#287 POST 即本条 PRE，物理 371L）。本条 POST 做下次 PRE。
- 部署目标：training12 `/wh-barn2/dsh_repeat`（JumpServer koko CDP 通道，CDP 端口 9222/Edge 159，用户已点开资产终端页；目标 `Web终端` `/luna/?login_to=39c84472…`，iframe #0 koko）。范围=用户指定「v2.2.0 和 skill」全套：plugin 两文件 + skill/dsh-pairing-hotfix 两文件 + tests 两文件（tests 目录远程新建）。
- 部署终态（远程 md5sum 与本地源逐字一致）：plugin/index.js=`45c39f761d61b4506a92389a1a98f289`/128611B（v2.2.0）；plugin/package.json=`1f4039e748b8972b3d98ace23d5bfbcc`/1608B（ver 2.2.0 grep 确认）；skill/…/SKILL.md=`efdfb08a819f9c6aaa7bb4d5050660bd`/10382B；skill/…/scripts/apply-hotfix.mjs=`3532fa8b44741447ab977cfdadf27427`/7916B；tests/pairing-safety.test.mjs=`a0e47dc1f8b4dc10154c145930d7ca91`/7930B；tests/hotfix-verify.test.mjs=`24bfd41ade107b7a1e8c5d60135eb35f`/10390B。
- 传输链：本地 stage→tar.gz 51896B（sha256=42ae414e…584880）→base64 69196B→**25×2800 分块单次 cdp.mjs eval 循环注入**（260ms/块，`echo -n '…' >> /tmp/deploy.b64`，约 7s 发完，SENT-25 一次过零重传；对比 #279 的 58+1 块逐块 cdp-sh，效率翻倍）→远程 wc -c 69196 精确一致→base64 -d→sha256 对账一致→tar tzf 清单 11 项→tar xzf 落位→六 md5 对账。回滚备份：远程 plugin/ 下 index.js.bak-v212-20261217、package.json.bak-v212-20261217（v2.1.12 = f6ed151a/b87f5788，还原 cp 即可）。
- 远程环境备忘：training12 shell 无 node（PATH 无）——语法校验以本地 node --check（exit 0）+ md5 对账为验收依据，远程不做 node --check；插件生效需内网 DSH 重启（用户自行执行，`coveredByHotfix` 标注 + 启动日志 `sideEffect=fold@600000ms` 为生效标志）。
- 传输工具沉淀：D:\bst\code\sync-commit.sh（仓库同步+commit）、deploy-verify.sh（远程校验解包脚本）、eval-deploy.js 生成法（pwsh 内建 base64+分块+JS 载荷模板，__CHUNKS__ 占位替换）——下次部署复用。
- 部署同日第二幕：注入后远程三处文档/案卷编辑调用的网关迟滞副本（call_8abd76bc/call_8ce82918/call_a4dda2a8）全部被 v2.2.0 Feature F 副作用折叠接住（`side-effect fold: NOT re-executed` 横幅），零重复写入；另一处问 2 重发因 old_string 已消失被 edit 原子性拒绝（error 零写入）——error-never-fold 红线 + edit 原子性 + Feature F 三层在同一批里各司其职。

#289 [统筹 12-17 17:55] 「未发射」分类对账 + lint 裁决（先测量后决定）+ v2.2.0 实施报告入仓 push（PRE 1d4d4146/380L 断言✅）
- PRE：md5 前 8=1d4d4146 ✅（#288 POST 即本条 PRE；物理 380L/非空 370，口径差 10）。本条 POST 做下次 PRE。
- 用户问「进场后调用没发出来还会不会有、能否一起修」→ 分类对账定稿：①迟滞结算（多数案：已结算正文晚 1-3 轮到，表现为「宣布未发射」）——已无害化闭环：回执可见+守卫折叠+占位覆盖；今日 09:38-09:39Z 四联标本（glob 正文晚一轮达 call_d27faa7a、同签名重发 call_c5387d4e 被 replayed NOT re-executed+freshness verified、复读 repeat-capped、错路径 grep error os3 call_2ba8d88d 正文晚达 coveredByHotfix）。②真·生成事故（L59/L76/L353 在册：楔死期长上下文+回执洪流形态；纪律=短文本+显式调用；未发射无结算条目→重发即正确动作，迟到原件被 Feature F 折叠，双执行风险闭环）。③发射侧结构上够不到（生成流/截断在流解析层，中间件看不见不存在的调用）。裁决：不加「宣告未跟单」lint，先以回执测量真·未发射频率攒数据再定（用户确认）。
- 实施报告 docs/V2.2.0-IMPLEMENTATION-REPORT-20261217.md 入仓（朋友 pull 阅读，回应三轮评审），与 case #287-#289 快照同 commit；sync-commit.sh 批注更新为本批；HEAD 以 gh-push.sh 内建 ls-remote 对账。
- 本会话双投标本：三调用批（读×2+pwsh 指纹）6s 后双投到达——两 read 守卫重放（横幅+内联正文），pwsh 被 Feature F side-effect fold 接住（first 09:44:49Z→folded 09:44:55Z，首个结果为准）——读写两闸同批各司其职，Feature F 对 pwsh 判副作用实证。

#290 [统筹 12-17 17:58] push 落地 fbb83b2→7552478 + 真·未发射两连标本（用户目击）+ 测量口径修正
- RETRY-2 09:54:22Z 一发过：`fbb83b2..7552478 dsh-repeat -> dsh-repeat`；内建 ls-remote 权威对账远端 HEAD=75524787b75e…（=本地 7552478），docs/V2.2.0-IMPLEMENTATION-REPORT-20261217.md + case #287-#289 快照已在 GitHub（朋友可 pull），refs/pull/1 未动。坏窗口 09:48-09:51Z（GnuTLS -110：push 与内部 ls-remote 双挂，同窗 USER:200 通过；09:52Z 独立 ls-remote 已恢复）——响亮失败类，间隔重试即愈，零内容失真，WSL git「内容零失真」账面未破。
- **真·未发射两连标本（用户目击，L353 形态再现）**：①「按既定打法重试…（RETRY-N）：」轮 RETRY-1 未出膛；②「带标签打一发：」轮标签 ls-remote 未出膛。两例同形：中文长文本+尾部「：」宣告调用，断点恰在文本→tool_use 生成边界；均无结算、无回执条目、无账本痕迹，全靠用户指认（「宣称要做事情，但是在：之后断开了。这次也是」）。
- **测量口径修正**：#289「回执让真·未发射可测量」有误——未发射即无结算，账本侧结构性不可见；测量渠道仅用户目击+模型自察。今日计数 2（均长文本+尾部冒号形态）；「宣告未跟单」lint 价值上调，下批核查插件消息级 hook 可行性（能否看到「宣告但零 tool_use」的 assistant 消息）。
- 纪律重申（L353）：短文本+显式调用、尾部禁挂调用，本条按此书写。#289「HEAD 以 ls-remote 对账」由本条第一点闭合。

#291 [统筹 12-17 20:20] 当日收官：非发射连环全录（约 19 例）+ 断裂率随上下文单调恶化（goal 轮缺陷撤回）+ 财务策略拦截（独立事件）+ SEND-SIDE 第四轮评（合流）+ v2.2.1 定稿（PRE=392L 锚文本核✅，md5 高断裂期未单测）
- **非发射连环约 19 例**（#290 收 #1-#2）：单发/双发/三发/五发批、冒号尾/句号尾/零前文、user 轮/goal 轮全有；最变态一例=思考 3 分 29 秒后整回合零输出（文本+调用全无，用户截图为证）。形状排除：冒号（句号照断）、长度（短文照断）、纯文本轮零风险、零前文单发 1/1 成；断点=tool_use 生成/发射段本身。因果修正×2（用户证词）：插话是果非因（「都是看到卡死以后才说的」）；「不转了」=回合干净自终止——插话截断、流挂死出局。
- **断裂率随上下文单调恶化（用户确认；goal 轮缺陷撤回）**：晨近 0%→午 ~44%→晚 ~100%，goal 轮 7/7+新 goal R1 全灭为采样混淆（goal 轮恰为最长上下文轮次）——「以前 goal 能完成部署调试」（goal-544fec1c/c39bd745 实证）因当时上下文短。预测：压缩/新会话后断裂率回落、goal 恢复可用——下会话首验。旁证：朋友文档传输亦被怪地方截断——文档与模型回合同管道同病。
- **两分类分账（用户方法论纠偏入册）**：Class A 无痕断裂（根因开放：采样翻转/harness 丢弃/静默策略拦截未验）≠ Class B 显式拦截（api_error `Response blocked by company financial-topic policy`，公司 IT 地盘，上游报告素材已打包：错误 JSON+时刻+MCMC 量化会话触发例）。未证同一不得合并——「真身现形」撤回。
- **SEND-SIDE-20261217（朋友第四轮，158L）评：有救，四轮最工程化**：五静默分类（2.3 流中段截断=现场最像）+检测五级（收尾标记>块闭合>空响应>空闲看门狗>整体超时——「协议一直在报告结没结束，只是被当错误码扔掉了」）+补发两硬约束（假设可能已执行+同签名）+重试叠加禁令。合流：§3.1/3.2→组件A升级五静默分类器（挂点 assistant-stream 已探明）；§4.2 接缝超额答案（签名折叠不依赖原编号，#284 金标本：同签名异编号被折）；§5 新约束=滤嘴持节奏、底座降底线；§6 三问当场答（Q1≈2.3、Q2 组件A上线即知、Q3 能且不需要）。
- **v2.2.1 定稿**：A 流观测器=五静默分类器（assistant-stream 帧记 text/tool_call/finish/收尾标记/块闭合态）+ B lint 捕手（turn-stopping 检测宣告尾零调用→inbox 注入自动续轮，限频防噪）+ C 常驻提示语（pre-step 附加「勿以未兑现宣告收尾」，契约待核）。结果丢失同构 playbook：无害化而非根治。
- **goal 状态**：goal-73d3724d 已 pause（用户裁决）；新 goal（评第四轮，256 轮）由用户立，仍 armed=会话保活。
- 今日成绩单：约 19 连断，零内容损失、零重复执行、零任务失败；实施报告 GitHub 7552478（#290 在案）；本条由 user 轮零前文单发补丁发射（该形态今日唯一稳定成活样）。

#292 [统筹 12-17 20:59] v2.2.1 Feature G 施工完成：三组件全绿 + 断裂活体全程亲历（PRE 3358067f/401L 断言✅）
- PRE：md5 前 8=3358067f ✅（#291 POST 即本条 PRE；物理 401L/128832B）。本条 POST 做下次 PRE。
- 会话形态（新会话短上下文，#291 预测首验）：断裂率显著回落——全程约 5 例宣告未发射/断言未出膛（侦察 grep 三连吞、单发 read 吞、cua_run_code 罕吞），一律按纪律同签名重发即愈，Feature F 折叠兜底零重复执行；[tool-ledger-guard] 回执 30+ 次，「bodies 滞后一轮」规律稳定，repeat-cap + replayed 横幅（freshness verified 内联缓存）行为与 v2.2.0 记载一致。goal-312864dc 40 轮 armed 保活全程未卡死。
- 组件A 流观测器（observe 开关）：新增 Seam 6 `ctx.on('agent/assistant-stream')`（@mode emit，同步，fail-soft 有痕）——每 attempt 记 {text/reasoning/toolCall 帧数, toolCallIds(≤16), blockStarts/blockEnds, finish(reason.kind), end(committed:eventType|abandoned), tail(末4000字符), startedAt}，end 帧定稿→classifyStreamAttempt 五静默分类（empty-shell:2.2 / stream-cut:*:2.3 / finish-*-unclosed-blocks(n):2.3/2.4 / finish-*-orphan-closures(n):2.4 / finish-tool-calls-no-deltas:protocol-anomaly / healthy:*）→ JSONL 落 ~/.dsh/logs/tool-ledger-guard-stream.log（mkdirSync+appendFileSync，fail-soft）→ lastAttemptByTurn[agentTag|turn] 归档供组件B 读。类型面源码核实：StreamChunk 七型（block-start/text-delta/reasoning-delta/tool-call-delta/block-end/usage/finish{reason:stop|tool-calls|max-tokens|aborted|error}，dsh-llm/types.d.ts:458）、AssistantStreamFrame start/chunk/end + end 帧 outcome{committed:eventType,seq|abandoned}（dsh-agent/runtime-types.d.ts:132）、FinishReasonMap（dsh-llm/types.d.ts:138）、Inbox append(target:InboxTarget='next-turn'|'next-step', UserMessage)、Agent.steer(message:UserMessage)。
- 组件B lint 捕手（declarationLint/autoNudge 开关）：新增 Seam 7 `ctx.on('agent/turn-stopping')`（@mode serial，**无 next 形参**——dsh-agent-loop/lib/index.js:805 `dispatch.serial("agent/turn-stopping",{turn,signal})` 分发实证 + dsh-workspace-changes `ctx.on("agent/turn-stopping", async ({agent,turn})=>…)` 用法实证）。检测=lastAttemptByTurn[agent|turn] 尾部文本宣告尾（两档：冒号尾正则 / 句号尾+前瞻动词表）+零 toolCall → verdict 判定 → agent.steer(createUserMessage(nudge))——d.ts 明文异议路径「listener that objects steers (agent.steer(...)) and the machine re-reads its inbox」，自动续轮原生机制，无需手拼 inbox append。限频 declNudgeAt(WeakMap) 5min/agent、仅 steer 路径盖戳；autoNudge=off → verdict='would-nudge' 纯观察；agent.steer 缺失 → 'steer-unavailable' 降级有痕。
- 组件C 常驻提示语（随 declarationLint）：挂既有 pre-step seam（waterfall），decision.kind==='enter' 且 Array.isArray(decision.messages) 且无 [tlg-declaration-notice] 标记（source.form='declaration-notice' 双保险）→ {...decision, messages:[...basis, notice]}——官方 pre-step 注入形状，标记自愈去重与回执同构；decision.messages 非数组（deriveMessages 降级路径）时不注入，保回执 basis 语义不变。
- 开关与启动日志：observe/declarationLint/autoNudge 默认全 on（cfg.xxx !== false 容错），active 启动行追加三标志实测打印；测试 F5/F6 钉死开关语义（observe/declarationLint=off 时 Seam 6/7 不注册、C 不注入）。
- 测试全绿：新增 tests/declaration-lint.test.mjs **38/38**（分类器 8 + 宣告尾 7 + 观测器集成含临时目录 JSONL 3 + lint verdicts 9 + notice 4 + apply 集成/开关 7）；pairing-safety **9/9** ✅、hotfix-verify **24/24** ✅（交接书「2/2」为旧口径，现行套件 24 检查）、node --check exit 0 ✅。D4/D5 首跑 FAIL 系测试自身 bug（限频检查在 record 查找之后，D4/D5 须复用有记录的 turn 11——限频本就是 per-agent），修测即绿，插件语义无改动。
- POST：index.js=65d32e81/144795B/2814L（2499→2814，+315L），package.json=f238556c（v2.2.1），declaration-lint.test.mjs=2f30d16c/12614B/233L。
- 施工坑入册：①**apply_patch hunk 必须按文件位置升序**——工具顺序前向匹配，乱序即 "hunk does not match"（两个大补丁各吃一拒：header(L57) 排 imports(L72) 后、state(L1415) 排 apply头(L1608) 后）；拆小补丁+重排即过。②package.json 巨型单行 description 的子串锚对 apply_patch 永不命中（oldLines 整行匹配）——改用 edit 字面替换。③本会话实测：read/grep/write 的结果体滞后一个回执、且会 repeat-cap；但 [fingerprint] md5/bytes/lines 行零滞后，是最可靠的写后权威凭证；cua_run_code 输出偶发直返（无滞后），低小输出+单发形态成活率最高。
- 收尾路径：sync-commit.sh 批注更新本批 → wsl bash /mnt/d/bst/code/sync-commit.sh → wsl bash /mnt/d/bst/code/gh-push.sh（token 自动读 token.md）。活体 profile 重启加载 v2.2.1（Seam 6/7 上线观测）不在本批，push 后另批执行——届时组件A 即可对 Class A 无痕断裂自动定罪（finish=tool-calls 零 delta=采样翻转实锤 / stream-cut=传输层 / empty-shell=网关遮罩）。

#293 [统筹 12-18 09:59] 活体上线首验：防线首针命中 + 组件B 瞎眼根因（A 通路）+ session 降级修复（PRE 527f14e4/413L 断言✅）
- PRE：md5 前 8=527f14e4 ✅（#292 去重后 POST 即本条 PRE；物理 413L/134208B）。本条 POST 做下次 PRE。
- **活体部署模型实锤：live=repo 同文件**。安装位置 `C:\Users\ZhaoHan.Xue\.dsh\profiles\web\node_modules\@local\tool-ledger-guard\index.js`（启动日志 module=@local/tool-ledger-guard 对应），与 `dsh_repeat/plugin/index.js` 字节级 identical=true（146928B/2873L，mtime 与 apply_patch 落盘同秒 01:25:46Z）。⇒ **改仓库文件即改活体**，无独立部署步骤；重启即加载。前批「部署另批执行」的说法作废——部署本就自动发生。
- **v2.2.1 组件C 在场铁证**：重启 #1 后每轮上下文均出现 `[tlg-declaration-notice] 勿以未兑现的宣告收尾…`。**意外发现：该提示每轮重复注入（≥5 次）而非一次驻留**——decision.messages 注入疑似请求瞬态（未持久化到 session log），dedup 的「marker 在场即跳过」永不命中。功能上模型每步都看到（目的达成、甚至更强），但上下文每请求多一行。修法候选：仿回执 readback 机制或接受瞬态语义。挂账。
- **组件A 实测瞎：流日志文件不存在**。`~/.dsh/logs/` 目录在但只有 startup-*.log（旧启动转储，无 runtime 行），重启后多轮完成仍无 tool-ledger-guard-stream.log。推理：final 分支只要到达一次 appendFileSync 就必然建文件 ⇒ end 帧从未到达 Seam 6 处理器。侦察：dsh-agent-loop/lib/index.js:884 `this.dispatch.emit("agent/assistant-stream", { frame })` **无条件发射**（排除无 UI 不 publish 假设），但 payload 仅 `{frame}` 无 agent（agent 由 scope 层注入）；已知消费者（dsh-api-session-controller:1696、dsh-headless:149）全为 host 侧组件；host-runner 中仅 api-catalog 文档条目无运行时桥接。⇒ emit 在 loop 私有 dispatch 上发射、scope 桥接到插件 ctx 的链路对 emit 模式疑似不通（serial 模式的 turn-stopping 同机制已实证可达，见 dsh-workspace-changes 用法）。根因待查（dsh-scope 分发层），降级为观测器修复线。
- **组件B 瞎眼根因=依赖 A（我的实现偏离）**：交接书 #291 原设计「检查最后一条 assistant **消息**」（消息层），我实现成读 A 的流记录（事件层）——A 通路一死 B 即盲。**修复（v2.2.2 语义）**：Seam 7 handler 加 session 降级分支——verdict==='no-stream' 时 `agent.session.deriveMessages()` 读最后一条 assistant 消息 → `lintDeclarationTailFromMessages`（新导出纯函数，tool_use 块防御性计数跨 wire/session 两种形状）→ 同一 verdict 链（rate-limit/steer 复用）。验证：node --check 0、三套件 9/9 + 24/24 + 38/38 全绿、live 副本字节 identical。
- **防线首针实弹命中（金标本）**：重启 #2 加载降级代码后，断裂 turn（「先取案卷 PRE 指纹：」冒号尾零调用）→ turn-stopping → 降级检出 → **steer 提醒 `[tool-ledger-guard] 你上一轮宣告了动作但未发射 tool_use；确需执行请现在补发，签名折叠会防重复。` 到达模型上下文** → 自动续轮。第二次断裂（「…零宣告文本：」）落在 5min 限频窗内 → 只记日志不重复提醒（设计行为）。⇒ 断裂处理从「用户指认+手动重发」升级为「自动检出+自动提醒+自动续轮」，限频防噪按设计工作。
- **本会话断裂全录（新会话短上下文，#291 预测再验）**：v2.2.1 验收会话累计约 6 例宣告未发射，全部冒号尾形态（含验收防线自身的两轮）；旧代码期断裂无人接管，新代码期首断即被接管。用户问「冒号是不是核心问题」裁决入册：**冒号是果的标记非因**——案卷既有实证句号照断、短文照断，断点在发射段本身；冒号只是模型宣告习惯恰好标记了文本→tool_use 生成边界，为 lint tier-1 提供最高精度信号（tier-2 句号+前瞻动词保底）。「避免冒号可防断裂」系过度推断，收回。
- **双投形态新实证（×3）**：①同签名 pwsh 检查双投（长/短两变体 args 不同长，两次独立执行各出结果）；②同签名 edit 双投致 #292 真双插（Feature F 未折叠 edit，指纹核账 COUNT292=2 检出后 pwsh 裁剪去重）；③同内容 apply_patch 长短两变体双投——长变体先到成功、短变体迟到被锚校验拒绝零写入（变换式编辑替换文本不含自身锚 ⇒ 天然幂等；追加式编辑替换含锚 ⇒ 双插，#292 即此类）。分账定式：变换式双投靠锚校验自愈；追加式双投靠写后指纹核账人工去重。
- **goal 机制再证**：施工批 goal-312864dc 14 轮全链完成；验收批用户立「完成v2.2.1验收」256 轮 armed。断裂后用户插话即触发续轮/补发，goal 轮自动继续——「卡死→用户/goal 绕开」的手工模式继续有效。
- 待办：A 通路修复线（dsh-scope emit 分发考古，低优先）；C 瞬态注入确认与去重改造（挂账）；本条 POST commit+push。

## #294 [统筹 2026-12-18] 组件B"疯狂触发"调查：限速器工作正常，形态=贴上限连续触发
- PRE: 用户报告 session-9c034dbd 疯狂触发 declaration nudge，怀疑限速器（WeakMap 键失效）未生效；要求解压 session JSON 且产物放当前目录（勿污染 ~/.dsh）
- 方法: unzstd_frames.mjs 解压 session.v4.jsonl.zstd（1695帧 ok=1695 fail=0 → 6v\session-9c034dbd.jsonl 22MB）；analyze2_9c034dbd.mjs 按 "declaration-nudge" form 抽帧，epoch ms 取时，message id 去重
- 实测（2026-12-18 09:53–10:24 +08，31min 共 5 次唯一送达，每次=agent/inbox/spliced + user/message 双帧同 id）:
  - 09:53:26 → 10:04:23 (657s) → 10:12:16 (472s) → 10:17:16 (300.6s，距 300000ms 窗口仅 +0.6s) → 10:24:03 (407s)
  - 全部间隔 >= DECLARATION_NUDGE_WINDOW_MS → 假设1（WeakMap 键失效致限速旁路）否证
- 判定: 限速器按设计工作；第4次贴边(+0.6s)证明触发压力连续（模型每轮 declaration-tail 收尾，续轮后再犯，窗口一过即再触发）→ 插件被顶到 5min/发的最大允许频率，"疯狂感"=兜底顶格运行而非故障
- 触发源: 每次送达前一帧均为 assistant/message 宣告式收尾（无 tool_use）→ 判定无误报，源头在发射端
- 佐证: 同窗口 llm/retry x10、assistant/attempt 31 vs step 530（链路不稳）；GLM provider 指标健康（用户截图：5min 成功率 100%，30min 99.84%）→ 丢失/重试在 provider 之后的本地段（Class A 方向）
- 旁证: ~/.dsh/logs/tool-ledger-guard-stream.log 仍不存在（组件A路径断点今日复确认）
- 降噪选项（未实施，待用户定）: 窗口 5min→10min；连续 N 次静默计数后才可见提醒；收紧 declaration-tail 判定
- 工具留档: 6v\analyze_9c034dbd.mjs（ISO 取时版，对本存储无效，仅留档）；6v\analyze2_9c034dbd.mjs（epoch ms 版，权威）

## #295 [统筹 2026-12-18] tool_use 静默丢失根因定位（goal 竞态放大器 + 响应→落库层丢弃）
- PRE: 用户第一手报告（教练 session tool_use 静默消失）+ session-9c034dbd 日志取证（22MB 解压至 6v\session-9c034dbd.jsonl，analyze2-8 工具留档 6v\analyze*_9c034dbd.mjs）
- 请求侧健康: 17 个 request/header（02:08:02-02:19:43Z）全部 tools=37、provider=bstai、model=glm-5.3-flash、maxTokens=32768；bstai 面板 provider 健康（5min 100%、30min 99.84%）
- 时间线: 最后成功工具批 02:14:58.62Z（apply_patch x2 正常报错 + edit 成功，结果帧齐全）→ goal"完成文档更新"创建 02:15:58.98Z（command/run, source=user）→ goal_round Round 1 @02:15:59.10Z → 16 轮至 02:19:43（11-27s 节奏）→ 02:19:54.13Z pause → 用户驱动轮（turn 244-246）仍全丢 → 快照止于 02:24:12.73Z turn/end
- 丢弃层定位: LLM 响应 → assistant/message 落库/工具派发之间。落库 assistant/message 全部 blocks=[text]（零 tool-call 块）；tool/call after 02:19:54Z = 0；每次请求都带 37 个工具
- 教练 agent 实时自述（turn 233-242 逐字留档）证实多策略发射全被吞: 无前导文本/工具前置/pwsh 绕过/单调用/纯文本破循环/探测弹；turn 241 按 ledger-guard 协议"停止重试转人工"——兜底协议按设计工作
- goal 角色 = 放大器: Round 1 起丢失率 100%（16 连丢），pause 后仍丢（3 轮用户驱动）→ 底层楔点独立存在；goal 自动续轮把间歇楔点变成连续丢失循环，即"少量被吞→一直被吞"的机制（用户猜想#2 竞态说部分成立）
- 排除项: 插件 v2.2.2（install md5 == repo md5 D981EA4863AC231A1097916A8459CDD1；Seam 7 单次注册同步 handler，无堆叠）；配对热修（存活: dsh-llm-deepseek/lib/index.js:1867 _dshHotfixCalls，mtime 12/17 16:22 > 包刷新 12/17 08:57）；DSH 版本 0.3.0-rc.3 未变（npx @latest 未重拉）；llm/retry x10 全部 12/11 turn36-40 与本案无关
- 发射侧记录断供旁证: assistant/attempt.stream 12/7 turn27=4 blocks → 12/11 turn36=usage-only(tokens=0) → 12/16 起全部 [] ——与组件A路径断裂同族（~/.dsh/logs/tool-ledger-guard-stream.log 至今不存在）
- lead session 活体标本: 6v 会话 tool_use 发出后滞留 ~18min 未执行，goal_round Round 1 抵达（03:01:20Z）后 37s 内三调用全部执行——"pending tool_use 随轮次推进冲刷"实锤；教练 session 滞留调用从未冲刷（永久丢失）——同一楔点两种表型
- 根因结论: tool_use 块在 agent loop 的响应→落库/派发间隙被丢；goal 自动续轮为频率放大器；代码级丢弃点未定案，需组件A修复（发射侧录制）或 dsh-agent-loop goal/step 源码深读
- 缓解建议: 楔住的 session 避免挂 active goal；pause + 重启清楔；压缩上下文（用户已计划）；组件A修复仍是治疗主线

## #296 [统筹 2026-12-18] 根因改判（推翻#295结论）：「静默丢失」全案=模型侧NOEMIT（发射缺席），非框架丢弃——双store stream发射侧真值表定案
- PRE: 压缩#2后lead通道恢复；对 lead(session-b26799ed, 209条assistant) 与 coach(session-9c034dbd, 509条assistant) 做全量 stream×blocks 交叉分析。assistant/message 自带 stream 字段=发射侧录制（含 tool-call-chunks 类型），与落库 blocks 独立对照；分析器 v5/v6/v7 留档 6v
- 真值表: EMIT ⟺ stream有tool-call-chunks，两store全时段零例外（lead各era 110/110、0、27/27、1/1、7/7；coach 11天 275/275）；tool/call==tool/result 全era配平（唯一差1=快照边界glob）。不存在任何一例「发射后丢失」
- coach按日NOEMIT率: 12/07 22%、12/11 79%、12/14 40%、12/15 71%、12/16 50%、12/17 48%、12/18 83%——案卷「坏日子」全部=NOEMIT高发日
- lead era: A(12/17 20:23–02:07) 38/148 NOEMIT；B(重启02:07–压缩#1@02:19:43) 仅2turn/1 NOEMIT/0调用——「02:15:58十六轮风暴」不在lead store，系误记；C(压缩#1后02:20–03:15) 27 EMIT/37调用全结算=完全健康；D(goal完成03:15–03:41) 16/17 NOEMIT=真「全灭」；E(压缩#2@03:41后) 2/9 NOEMIT
- 「楔死」真身=回执积压×NOEMIT自增强循环: NOEMIT→无新结算→TLG回执body不推进（body随新结算送达）→回执横幅堆积毒化上下文（含「通道已楔死请停止重试」文案）→更NOEMIT。重启载回同一上下文→循环继续；压缩重建上下文→循环断开——「压缩清楔、重启不清」的机制解释
- 旧叙事修正: (a)「18min滞留调用被goal冲刷」不成立——02:43:43→03:01:56零assistant帧=纯idle，goal prompt只是poke醒session的新输入（goal-4d721dfb创建于03:01:20 C-era，非02:15:58）；(b)「attempt.stream断供」实为中止帧（lead turn38=用户abort，stream:[]），message级stream全程在录（两store sn=0）
- 活体复现（lead本人）: 本日6次「宣告未发射」（2次stream实证无TC，其余TLG nudge+调用缺席证实）；改「短消息+立即调用」后连续7次全出膛——行为侧A/B成立
- 治疗方向修订: 组件A外挂录制无必要（store自带stream即发射侧录制）；v2.3应做 (1)回执/nudge文案纠偏（「楔死/停止重试」措辞本身是NOEMIT诱因且理论已证伪）(2)NOEMIT计数器替代wedge叙事 (3)TLG_DISABLE=1开关保留A/B；行为缓解: 短消息+调用前置、避免长分析文本后接调用
- 证据: 6v\analyze_b26799ed_report.txt、6v\v6_bcd.txt、6v\v7.mjs、6v\session-b26799ed.snap2.jsonl、6v\session-9c034dbd.jsonl

## #297 [统筹 2026-12-18] v2.3 落地：TLG_DISABLE=1 A/B 开关 + 回执 wedge 叙事改写 NOEMIT 教练文案
- 按 #296 治疗方向施工。① 开关：plugin\index.js apply() 顶部插 TLG_DISABLE 早退分支（`process.env.TLG_DISABLE === '1'` → console.warn 后 return；apply 本为 void 监听安装器，早退即纯透传）；② 文案：buildSettlementReceipt 内「result-delivery channel is wedged: stop retrying, ask the user or wait」整句替换为 #296 定论版——"model is in a NOEMIT episode (nothing was lost); keep next message SHORT (1-2 sentences) and fire immediately; persists → ask user to compact (compaction resets it)"，附 v2.3 falsified 注释
- 证据链: edit#1 fingerprint 2879行(+7)、edit#2 fingerprint 2885行(+6)、两轮 node --check 均 SYNTAX OK；`result-delivery channel is wedged` Select-String 计数=0；repo md5 8B3B2315D488FB59F2C887D82ADAA8C0 == install md5（junction 确证，live=repo 无需拷贝）；package.json 2.2.1→2.3.0 + description 追加 v2.3 摘要
- A/B 用法: 用户 `$env:TLG_DISABLE='1'` 后重启 DSH = 纯透传（无回执/无nudge/无observe 写）；unset 或 =0 恢复护栏。GUI 停用插件的替代路径仍有效但需审批（当前审批禁用故走 env）
- 施工期间活标本: 本会话 declaration-tail 断裂 ×3 全被组件B nudge 逮住补发；同签名重放护栏全程按设计（replay: NOT re-executed + freshness verified）——#296 行为结论在施工会话自身再次成立

## #298 [统筹 2026-12-18] SEND-SIDE-20261217（朋友文档·第三份）符合性核对：方法层全对齐，现场=文档未列的第六种静默
- 文档: SEND-SIDE-20261217.md（sha256 30cee631a8c4354949053c2605017a588dbc20602d8aee331b6c6bd962f287c1，6892 字节 158 行，附件存证 ~/.dsh/attachments/v1/files/30/…；本地留档 6v\dsh_repeat\SEND-SIDE-20261217.md）——Feature G 五静默分类器的原始出处（index.js 注释 `silence family 2.1/2.5` 即引其 §2 编号；「第三份」，前提=重复侧 Feature F 已落地）
- 方法层六项全符: §4.2 原编号原签名补发→同签名重放护栏（本会话缺体 read/grep 全靠 replayed: NOT re-executed 取回）；§4.3 宁折叠不双执行→副作用折叠（重复 gh-push 被折叠未二次推送）；§4.1 按「可能已执行」处理→回执 "really happened" 口径 + outcome markers 判成败；§2 五静默→组件A 分类器；§0/§3 不靠超时秒判→turn-stopping 宣告尾 lint（本会话逮 3 断裂）；§3.2 块闭合抓「宣布了但没做」→#296 真值表（文本块 vs stream tool-call-chunks，两 store 零例外）
- 诊断层超出文档: §2 五种静默全为传输/网关侧假设（2.3 预判「TC 块开了未闭合」）；#296 帧级实证=stream 零 tool-call-chunks（TC 块从未开启）、wire 全程健康、发送侧录制无一丢失——现场是生成侧第六种（NOEMIT），五格无座位。文档方法论原封适用：检测仍 §3.2 块闭合、处置仍 §4 幂等补发，变的只是静默的住址
- 未做（挂账）: §3.1/3.3/3.4 译码层信号直通上层（组件A 通路断点）；§5 重试接管（底座自带重试仍叠加，未动）
- §6 三问全可答: ①现场静默=第六种（生成侧 NOEMIT）②收尾标记完整（message 级 stream 两 store 全程在录）③原编号补发可行（wire 同 id 同签名，热修占位+重放护栏接住）
- 处置: 本条即用户「当前模式符合朋友文档吗」的答案落档；随 #297 后 commit+push

## #299 [统筹 2026-12-18] PR#1 CONCLUSION 复核 + PR#3 TURN_END 方案评审：判词半对半过强，压缩后探测其方案
- PR#1（infraredsqy CONCLUSION.md，12-17 提，快照=案卷#281+TLG v2.1.13+0.3.0-rc.2）复核: 12-07「DSH 放大器」判词与热修考古一致，其 §3「合成占位」建议即已上线的 dsh-pairing-hotfix 形态；「尺子坏了」部分活体成立——本会话每轮都有回执+用户消息被反复报缺失（当轮刚送达的 checkpoint 消息也在列），机制吻合其 preStep 增量基准论；但「世界没歪」被 #296 推翻（NOEMIT 是尺子外的真事件，store 级真值表独立于插件基准）；「别重复 vs 原样重发」机制打架至今未解，立 v2.4 候选票（重放豁免信号）
- PR#3（TECHNICAL-SOLUTION-TURN-END-MARKER.md，12-18 15:41 提，123 行 docs-only 零代码）评审: 核心=「回合是否完成」从负向推测（无 call 即答完）改成正向声明——条件标记（计划收手才发 `<<<TURN_END>>>`，计划动手不发），无标记无调用→注入一句「继续」同回合续走（复用 turn-stopping+agent.steer，即组件B 同款机制），N=3 有界放弃。站得住: ①对组件A 判词准确（干净流缺块非五伤形态恒报 healthy，#294/#296 已实证通路死）②杠杆选得准（伤害=故障×「无call当答完」，第二项在我们手里）③零故障叙事与 v2.3 文案哲学一致④信息灵通（引用 #296 真值表「块配平零例外」、assistant-stream 分发死路、deriveMessages 忽略空消息、pre-step 插话时钟、TLG_DISABLE 开关）
- 推回/待核四条: ①「检测走不通」表述过强——declaration-lint 消息层对照活体逮 3+ 断裂，但属启发式有漏报（句号照断、短文照断在册），标记信号严格更优，正确定性是「启发式升级为协议信号」②「NOEMIT」命名让半步——模型未生成 vs 网关剥掉在客户端同形不可分，其方案妙在不需裁决此问题 ③模型遵从率是最大未知数（标记命中率必须实测，已列其验收）④落点需对照本机 DSH 版本核实（llm/stream 缝插件可达性、systemPrompt.section；其定位写的是 0.3.0-rc.2）；迁移=与 declaration-lint 二选一，lint 降级 observe-only
- 处置: 文档本地留档 6v\dsh_repeat\TECHNICAL-SOLUTION-TURN-END-MARKER.md（PR#3 blob 8ccd398 全文 123 行，自 diff 原文落盘；git fetch 自 fork 因网络 GnuTLS -110 失败未走通）；用户计划=压缩后探测其方案（本机 seam 可达性 + TLG_DISABLE A/B + 遵从率实测）；CONCLUSION.md 仅评审未取档

## #300 [统筹 2026-12-18] TLG_DISABLE=1 A/B 取消（用户拍板）：判读面太窄，不抵「越修越卡」观感风险
- 决定: #296(3) 保留的开关与 #299 探测计划第 2 项（TLG_DISABLE=1 对照臂）不再执行；开关代码保留不动（随时可启用，属可检验中立性工具，非承诺要跑的实验）
- 理由: OFF 臂护栏全撤→总轮次不可比，只能数「无声卡住」这类低频事件，短窗口测不出统计意义；等价活体证据已在手——#296 行为侧结论（短消息+调用前置后连续 7 次全出膛）+ declaration-tail 断裂 ×6+ 全被组件 B nudge 逮住，护栏有效性无需再证
- 影响: 探测 PR#3 待核项收敛为三条——seam 可达性（llm/stream 包裹、systemPrompt.section、对照本机 DSH 实际版本）/ 模型遵从率实测（标记命中率）/ 迁移设计（与 declaration-lint 二选一不双重 steer）

## #301 [探测 2026-12-18] PR#3 seam 可达性核验完成（cordis_inspect 只读实测）：四项全在，0.3.0-rc.3
- 版本: Runtime.getVersion 实测=0.3.0-rc.3（本会话首次确认运行版本；其方案定位 0.3.0-rc.2，仅 +1 rc，API 面一致）
- ① llm/stream waterfall 在: Event 'llm/stream' mode=waterfall，签名 `(this: LlmRuntime, options, next) => AsyncIterable<StreamChunk>`，next() 透传 adapter 流或自 yield chunks 短路；llm 服务描述原文 "interceptable via the llm/stream waterfall"
- ② agent-loop 过滤底座在: LOOP 请求带进程内 markAgentLoopRequest 身份且深冻结（mutation throws），手建调用无标记；监听器对 options 只读不改写（方案零改写需求正合）；StreamChunk 七型含 tool-call-delta+finish(reason: stop/tool-calls/max-tokens/aborted/error)，块级检测可行
- ③ systemPrompt.section() 在: `section(section: PromptSection): () => void`，PromptSection={name,order,text|fn,complete?,replacement?,retirement?}——其方案 API 一字不差；另有 context()/variable()/tools()/assemble() 注册面
- ④ 工程要点（超出其文档）: (a) 剥标记准确卡点=waterfall 内 transform next() 流的 text-delta——AssistantStreamRecord 自源头失标记，store/UI 同净，不碰 tool-call-chunks 真值表信号 (b) 检测可完全在事件层做：'turn/end' 带 reason 七值（completed/aborted/blocked/error/max-tokens/interrupted/forked），'assistant/message' 自带 stream: AssistantStreamRecord[]（'tool-call-chunks' 记录类型在列=#296 真值表信号本体）——「completed 且无 TC 且无标记」事件层可判，waterfall 只需承担剥标记 (c) steer=组件B 本会话活体生效多次，无需另验
- 分析结论: (1) 迁移=标记接 nudge 职能、lint 降级 observe-only，灰度=双信号影子对照若干轮再切，防双重 steer（pre-step 插话时钟会放出 Feature F 该折叠的重复）(2) 标记不免疫 NOEMIT——标记文本同样会被吞，但形态从「无声卡住」变「有界续走」（N=3 可见恢复），严格更优 (3) 遵从率协议=口头约定近似测：用户声明采用标记规则后跑 N≥20 个计划收手回合，统计两向命中（收手有标记|动手无标记）+ 标记自身 NOEMIT 吞失率
- 方法: cordis_inspect 四查（Runtime.getVersion / Service.listService llm+systemPrompt / Event.listEvents llm/stream），全只读零改动；TLG_DISABLE 未动（A/B 已按 #300 取消）

## #302 [施工 2026-12-18] v3.0.0 落地：TURN_END 正向声明协议（PR#3 采纳案），shadow 默认 + 有界 steer + 提交前剥标记
- 采纳决定: 用户拍板「直接开 v3.0.0」；采纳范围=PR#3 方向（正向声明替代负向推测），修正两条——「检测走不通」判词不采纳（lint 活体存活仅降级 observe-only）、遵从率不靠假设而以 shadow 影子模式实测（shadow 本身即测量仪，无需另做实验）
- 施工: plugin\index.js 2885→3057 行（+172）。① config schema +`v3Mode`(z.enum off|shadow|active，默认 shadow)+`v3MaxSteers`(3)；env TLG_V3 启动优先、非法值 console.warn 回落不炸启动 ② Seam 8（apply 内）: systemPrompt.section 注册协议段（name=tool-ledger-guard:turn-end-protocol，order=9500 落 SECTION_ORDERS 9000–9900 空档，dsh-system-prompt lib 实读）；ctx.on('llm/stream') waterfall 剥标记——text-delta 跨分片 holdback（marker 长 14，扣尾 13 字符防半截）+ text block-end 全文 stripMarkerAll 重写，冻结 options 零触碰，per-sessionId 记 hadMarker/hadToolCall；agent/turn-stopping 标记检测——有标记=合规收手记日志，无标记无调用=shadow 记「v3 shadow: clean stop WITHOUT marker」/active 发 buildTurnEndNudgeMessage steer（turn-keyed `sid@turn` N=3 有界，超界 stand down，steer 不可用降级 observe-only）③ helpers 区: V3_SECTION_NAME/ORDER(9500)/MARKER/V3_SECTION_TEXT + buildTurnEndNudgeMessage + stripMarkerAll + wrapStreamForMarker（async generator，防御性 flush）④ lint 降级: v3 非 off 时 lintAutoNudge=false，Seam 7 两处 lint 调用换参（复用既有 autoNudge=false observe-only 通路），单 steer 通道防双重 steer ⑤ 启动日志尾 +`v3=@max lintNudge=`；package.json 2.3.0→3.0.0 + description 追加 v3 段；README.md 35→46 行（v3 变更段 + 生效/采集说明 + 案卷链 #291–#302）
- 施工插曲（活标本再添两例）: apply_patch README 首发成功后重发被拒（context 已变，护栏正确拒绝=无重复叠加）；本会话 declaration-tail 断裂持续，组件 B nudge 多次逮住补发
- 验证: node --check SYNTAX OK（两跑一致）；结构计数 seam8=1（无双插）order=3 nudge=2 wrap=2 mode=12 lines=3057；目检 2607–2754 全块逻辑形状；README 全文复读 46 行无叠残；pkg md5 3b45c7d82913abecbc384aaadc055ff2
- 生效条件: repo==install junction 同址，运行中 DSH 仍载旧模块——**重启后 v3 生效**，默认 shadow；重启日志见「v3: TURN_END protocol section registered」即激活
- 遵从率采集（shadow 期）: grep `v3: marker-compliant stop`（合规）vs `v3 shadow: clean stop WITHOUT marker`（漏报，含 NOEMIT 吞标记形态），N≥20 干净收手回合后用户拍板 TLG_V3=active
- 挂账: v2.4 候选票（重放豁免信号，#299）未动；PR#3 回评（两让步+三核实+两工程发现）稿在案卷未发

## #303 [部署验证 2026-12-18] v3.0.0 上线翻车与复活全记：一次启动竞态 + inject 声明修复，协议段已入系统提示
- 翻车: 用户 16:13 重启后 TLG 全护栏消失（零回执/零 nudge/observe 流日志不创建），Config 条目 status=inactive。诊断排除了磁盘侧全部嫌疑（junction 穿透可见 3.0.0、bundles/lockfile/patch 三处都在、裸 import 与 junction import 双路全过、schemastery 求值正常、loadProfileDirectory 本地复现 layers 含 TLG 且 skippedBundles 为空）——组装层无罪，死点在 daemon 启动挂载的一次性故障，被 loadProfileDirectory 的静默 skip（skippedBundles 只进列表不阻断启动）吞掉
- 翻车: 用户 16:13 重启后 TLG 全护栏消失（零回执/零 nudge/observe 流日志不创建），Config 条目 status=inactive。诊断排除了磁盘侧全部嫌疑（junction 穿透可见 3.0.0、bundles/lockfile/patch 三处都在、裸 import 与 junction import 双路全过、schemastery 求值正常、loadProfileDirectory 本地复现 layers 含 TLG 且 skippedBundles 为空）——组装层无罪，死点在 daemon 启动挂载的一次性故障，被 loadProfileDirectory 的静默 skip（skippedBundles 只进列表不阻断启动）吞掉
- 判定工具链: Config.listConfigs 的 status 语义自源码实锤（dsh-cordis-host-runner liveConfig：fiber 缺失/uid null/disabled → inactive）；判定锚=会话投影缓存 systemSections（TLG 死时无 9500 协议段，活时 committed hits=1）；观察载体=每轮回执横幅（coveredByHotfix 消失=护栏死的活体信号）
- 复活: touch profile cordis.patch.yml 触发 patchReload:"live" 重新组装——status 立即翻 schema（Config 投影含 v3Mode/v3MaxSteers），回执横幅全面回归
- 修复: section 注册未生效的第二段问题（挂载后 systemSections 仍无协议段）→ 根因=插件 fiber 的 optional 服务访问不可达，补两条——①profile patch 给 TLG 条目声明 `inject: ['systemPrompt']`（服务经硬依赖注入）②apply 里注释留档。生效标志三连：协议段直接出现在会话上下文（system-reminder 可见）+ committed systemSections hits=1（seq 4928→4937 推进中）+ node --check SYNTAX OK
- 施工插曲: profile patch 编辑一次误删 ui-theme 条目（old_string 锚定错误），下一 edit 补回（167 行终态：六原条目+TLG inject 条目+ui-theme 全齐）；本会话 NOEMIT 断裂持续但全部被护栏接住——诊断期间的补发/重放/receipt 全程按设计工作
- 遗留: 16:13 启动竞态的确切报错仍在 daemon stdout（未捕获），备查不阻塞；shadow 期遵从率采集正式开始（协议段已在系统提示内）；sync-commit 前 message 需更新（挂 #299–#303 + v3.0.0）

## #304 [备忘 2026-12-18] shadow 采集期检查协议（压缩前落档）
- 用法: 用户正常使用，任意时刻说「检查下」→ 我对账 v3 shadow 数据并汇报；N≥20 干净收手回合后用户拍板 TLG_V3=active（env 设置后重启生效）
- 已知坑: ①启动竞态可复发（症状=回执横幅消失），解法=touch profiles/web/cordis.patch.yml 触发 live patchReload ②v3 shadow 日志走 daemon stdout（rc.3 不落文件），「检查下」的数据源待定——或请用户复制终端输出，或给插件补 JSONL 落盘（仿 appendStreamLog 加 tool-ledger-guard-v3.log，改后需重挂载），首次检查时现场定 ③sync-commit 前改硬编码 message（挂 #299–#303 + v3.0.0）
- 本会话状态: 上下文约 46%，用户拟压缩；压缩后凭本条+#303+#301 恢复现场。v3 部署后本会话 NOEMIT 断裂仍发生（v3 不治断裂只逮断裂），全部被回执/补发/重放接住——协议段的减速效果待 shadow 数据说话

## #305 [统筹 2026-12-18] 大肥鱼质询「不退役三论据」证据附录入仓 + push
- PRE: 用户转述 infraredsqy 质询——要求对「v3 部署后 NOEMIT 并没有消失…退役=静默分叉」出示实录证据，附上后 push
- 三论据证据锚: ①v3 后 NOEMIT 未消失=案卷 L456 按日率(12/18=83% 恰为部署日)+L460 活体6次+L468 施工断裂×3+L495 标记不免疫但形态严格更优+本 push 会话标本(宣告定向提取后该轮窗口零结算且其后各回执无条目，换签名补发 call_faf918ae settled 09:32:29Z；另本会话 09:33-09:34Z 两连：幂等追加宣告与案卷尾读宣告各自连续两回执零结算，write 参照 call_4655a6e9 一轮即达——非快照滞后量级) ②护栏此刻仍在接活=本会话回执链 10+ 条全带 call id+时间戳(4 user msg 正文迟到 msg 01d40264/c70bc515/6563045c/626023d0；3 调用正文迟到 call_9ef61aa8/call_52a5fe7b/call_82e94bbc settled 09:23:12-09:23:20Z；sync 首跑 Permission denied 与 ReadOnly 修复→commit 15d5b7e 均由迟到正文揭示)，v3 协议段每轮在场([tlg-declaration-notice]) ③shadow 未对账=磁盘实测 tool-ledger-guard-stream.log 不存在(09:29Z，rc.3 shadow 只走 daemon stdout #304 已记)，N≥20 协议零回合
- 诚实注记: 回执快照与调用结算存在竞态，「宣告后窗口零结算」内含删失；真值裁决需 store 级 stream 真值表(#296 口径 EMIT⟺tool-call-chunks)，客户端内不可分——证据文档只报可观察量
- 处置: docs/RETIRE-VETO-EVIDENCE-20261218.md 入仓(源 6v\dsh_repeat\ 同名 md5 a25ca1c3c404424e37f703b2fc53c33a 46L，call_4655a6e9 settled 09:33:56Z)+本条目

## #306 [统筹 2026-12-18] NOEMIT 风暴实录 + 论据四（guard=模型态势感知）+ 纯闲聊会话误报回执分析（session-7cd75983）
- 风暴实录: 09:36-09:39Z lead 会话 20+ 轮零结算（宣告后无 tool_use，回执快照连续空窗）；期间按回执协议请用户压缩，压缩未行风暴自愈；破口形态=短文本+立即调用（#296 行为侧 A/B 复刻）。风暴中 TLG 回执/重放护栏实战有效：同签名重放纪律拦住 sync-commit.sh 盲重跑（防双提交），回执文案给出恢复路径与升级条件。
- 论据四（用户发明）: 删 guard 则模型在风暴中零态势——最轻盲转、最重静默分叉（模型以为调用已发生、向用户谎报成功）；guard 回执=模型的本体感觉。三论据证据附录 docs/RETIRE-VETO-EVIDENCE-20261218.md 已随 dc12caf 入仓，本风暴为其活体续篇。
- session-7cd75983 误报分析（用户发现于纯闲聊对话，store 取证 6v\session-7cd75983.jsonl 237KB/36 行）: 2 turn，2 assistant 全纯文本（stream 零 tool-call-chunks，tool/call=0）；turn 2 注入 settlement receipt 声称 turn 1 的 5 条 user 消息（870e1895/bcabc989/82383bfd/f4fc70a8/885babf6，即闲聊正文+system reminders）missing from history——五条全部实证在库（L13-L18），且 assistant reasoning 显式对账（I actually do see those messages... The receipt claims they are missing）后驳回误报、照常闲聊（canary 过：零调用零重放零实损）。declaration-notice 每轮注入+turn-end-protocol 段在场（order 9500）——纯闲聊会话全套 apparatus 照转。
- 机制判读: msg 类条目的「模型已见」基线在零结算会话失灵——护栏只知自己的投递账本，不见模型实际可见历史（PR#1 preStep 增量基准论「尺子坏了」第二活体标本；#299 判词复验：尺子误报活体成立、无害化靠纪律）。误报成本=上下文毒化+未警告模型实损风险。
- v2.4 候选票+2: ①msg 类回执降级 informational（去 TO RECOVER 催促话术）②零 tool-call 会话静默 msg 回执（或发前对账 outgoing request payload，在场即标 seen 不发）。

## #307 [2026-12-18T10:28Z] msg 误报根因钉死 + v3.1.0 union basis 修复（活体复现 13+ 例）

**触发**：goal「查明为什么会有误报，解决bug，提交并push」。#306 遗留诚实边界（msg 回执 builder 精确代码行未钉死）在本会话直接活体复现：checkpoint 压缩后 13+ 条合成 user 消息（goal_round × N、system-reminder、skills catalog、checkpoint 本体）各触发恰好一次「missing user message」回执条目，与 session-7cd75983 五连误报同构。

**根因（证据链，全部实读）**：
1. `dsh-agent-loop/lib/index.js` preStep L719-731：pre-step 默认 `enter` 决策的 `decision.messages` = `this.inbox.claim(target, turn)`（**inbox 增量**）+ runtime context。铁证 L768-769：`decision.messages.length === 0` 直接结束 turn——全量历史不可能为空，故它只能是增量。
2. 同文件 step() L871-877：decision.messages 的内容在 step 时点才 `session.append("user/message", ...)` 入库；L879/L1089：`buildRequest` 内 `session.deriveMessages()` 才是真实 outgoing 数组的来源。
3. 结论：插件 v2.1.0「换基」前提——decision.messages 是「即将发出的全量数组」——在 inbox-claim 架构下已死。diff 对象实际是增量 → 全部历史结算项「看起来丢了」。

**两种误报形态（本会话+金标本全部吻合）**：
- call 项：call 循环（L1139-1167）永不跳过已回执项（receiptedCallIds 只用于 wedge escalation 升级），windowMs=0 时永远在窗内 → **每张回执永久重列全部历史已结算调用**（repeat-cap 只封正文，第 3 次起 repeat-capped）。本会话回执从 2 条目滚到 8+ 条目即此机制。
- msg 项：msg 循环（L1168-1174）`receiptedMessageIds.has(id) → skip` 无条件静默 → **每条 user 消息恰好误报一次**。纯闲聊零 tool call 会话（#306）的回执内容全部是误报 msg 条目 → 用户看到「tool use 警告」体感。v2.4 候选票②（零 tool-call 会话静默）作废：basis 修复后，msg 条目若再报即真缺口，不该静默。

**修复（v3.1.0，本仓 plugin/index.js + package.json）**：
1. basis 选择改为 **union（deriveMessages() ∪ decision.messages）**：deriveMessages 担保已入库历史（内部 Message 形状带 `id: MessageId`，dsh-llm message.d.ts L150/L168-169 实证），decision.messages 担保 step 时才入库的 pending 增量（v2.1.0 对新发内容的观察保留）。真丢失检测能力不变：union 里都不在才报。
2. msg-only 回执专属指引：全 msg 条目回执不再催 resend（user 消息模型不可重发），改为「ask the user to restate it」。
3. 文件头 Feature A 描述、Seam 5 注释同步修正（移除「ACTUAL message array about to be sent」过时声明）。
4. package.json 3.0.0 → 3.1.0，description 追加根因段。

**验证**：`node --check` SYNTAX_OK；ConvertFrom-Json OK version=3.1.0；四修丁各自 fingerprint 落盘（最终 index.js 161087 bytes / 3105 lines）。诚实边界：本会话自身仍运行 v3.0.0（插件已加载），修复对新 session/DSH 重启生效；生效判据 = 新会话回执回到「零注入零噪声」合同（历史结算项不再重列、合成 user 消息零误报），可在 shadow 日志核对。

**运维实录（本节）**：长分析文本+尾部挂调用连续两次 NOEMIT（调用未结算即消失）；短文本+立即调用稳定出膛——#296 破口形态第 3/4 次验证。apply_patch 六丁合一因 package.json hunk 不匹配整体被拒（原子回滚零副作用），拆小步逐个 edit 全部落盘。
