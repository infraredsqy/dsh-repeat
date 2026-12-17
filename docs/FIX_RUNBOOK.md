# FIX_RUNBOOK — DSH"工具已执行但模型不知道"修复手册

> 维护对象：`@deepseek-ai/dsh` 安装（首次实施锚定 **0.2.2-rc.5**，npm 布局，
> `DSH_INSTALL_DIR=/usr/local/lib/node_modules/@deepseek-ai/dsh`）。
> 目标读者：任何新开的对话 / 任何人，在**任意新版本**的 DSH 上照着本文重做一遍。
> 配套文档：`PHENOMENON.md`（现象报告）、`evidence_repair_session.md`（修复会话自身
> 的活的再证，含上游 `UND_ERR_SOCKET` 断连的传输层实证）。
>
> **每次 DSH 升级后：跑一遍 §6 的回归脚本（约 1 分钟）。绿 = 无需动作；红 = 按 §5 定位
> 新版本的集成点，按 §7 核对差异，需要时按 §8 重贴。全程 ≈10 分钟。**

---

## 0. 修复是什么（一句话版）

| 报告条目 | 交付形式 | 状态 |
|---|---|---|
| §5 P0 tool_use/tool_result 配对保障 | **DSH 原生已有**：`dsh-session` 的 repair 模块（§2.1）；本交付不再重复造 | 原生，测试锚定 |
| §5 P1a 同签名去重 + 回放 | **profile 级插件 `tool-ledger-guard`**（不碰 DSH 源码） | 已实施并实时验证 |
| §5 P1b 变更型工具结果带指纹 | 同上插件（`[fingerprint]` 行） | 已实施并实时验证 |
| §5 P2 fork/resume 状态摘要 | **DSH 原生已有**：fork 种子完整继承父会话前缀历史 + `forked` 文案合成闭包（§2.2） | 原生，测试锚定 |
| §5 P3 用户可见动作幂等 | 同上插件（`CARD_ALREADY_PENDING` 抑制） | 已实施 |
| PHENOMENON_2 P2-A ask 答案台账 + 意图级回放 | 同上插件（`answered-replay`，§3.7） | 已实施，回归 + 标定 GREEN |
| §6 变体重放破坏性操作 | 同上插件（近重复破坏性命令守卫，默认注记模式） | 已实施，`deny` 可选 |
| §6 回归测试一键重跑 | `tests/regression.mjs`（**131 断言**，~18 秒） | 全绿 |
| §8 升级适配性 | 插件 = 升级不冲掉；§5 给出新版本的符号级重定位方法 | 见下 |

**为什么是插件而不是补丁**：DSH 的工具执行管线暴露了完整的瀑布缝
（`tools/pre-execute` / `tools/execute` around / `tools/post-execute` /
`tools/result`），官方自带的 `repeat-tool-reminder` 和超时策略插件就挂在同一条链上。
插件装在 profile（`$DSH_PROFILE_DIR`），随 profile 存活，**DSH 升级不触碰它**——
比改源码 + 每次升级重贴的方案更满足 PHENOMENON.md §8 的硬性要求。

---

## 1. 首次实施记录（版本锚定）

- 实施日期：2026-12-01（UTC）
- 首次实施版本：`@deepseek-ai/dsh` **0.2.2-rc.5**（npm 全局安装，profile `dsh-tui`）
- 已验证兼容版本：0.2.2-rc.5（本会话实时验证，插件 `fiberPhase: active`）
- 交付物清单（全部在本目录）：

| 文件 | md5 | 说明 |
|---|---|---|
| `plugin/`（整个目录） | 见 §6 清单 | bundle：`@local/tool-ledger-guard` |
| `plugin/index.js` | **v1.3.0 = `b2c1bc3bc202b432ea0f3c1059619c8b`** | 自包含模块（实现 + 胶水一体）。历史版本：v1.2.0 = `75fa3d5123b10a6d80bcb8863f7710c7`、v1.1.0 = `ec3fc987d391096a19c5d1ccff3f0339`、v1.0.0 = `df0009023f91021af6cd52ba9558410d`（冻结副本：`evidence_fork/plugin_index_v1_freeze.js`） |
| `plugin/cordis.patch.yml` | — | 挂载行（id + config） |
| `tests/regression.mjs` | `8efc8e40d5442b19c48fd74bde5b38aa` | 一键回归（131 断言） |
| `tests/node_modules` → 安装树符号链接 | — | 让测试能在工作区解析 `@deepseek-ai/*` |
| `evidence_repair_session.md` | — | 修复会话自身遭遇的现场证据 |

---

## 2. 原生已保证的部分（升级后只需验证，不需重做）

### 2.1 P0：每个 tool_use 必有 tool_result（真实或合成）

DSH 原生的配对保障在 **`@deepseek-ai/dsh-session`**：

- **符号重定位方法**（任意新版本通用）：
  - `grep -rn "ToolCallRecovery" "$DSH_INSTALL_DIR/node_modules/@deepseek-ai/dsh-session/src/"`；
  - `grep -rn "interruptedTurnClosers\|openTurnClosers\|buildForkSeed" 同上`；
  - 在包根 `lib/index.js` 里确认 `interruptedTurnClosers` / `ToolCallRecovery`
    仍被重导出（回归测试直接 import 它们，升级若改名测试立即红）。
- **调用链**：`agent-loop`（`ReactLoopAgent.step`）在 step 失败时用
  `ToolCallRecovery.results()` 把已执行未记录的工具结果补录成 `tool/result` 事件；
  崩溃恢复走 `interruptedTurnClosers(events)`；fork 种子走 `buildForkSeed`
  （`dsh-session/src/fork.ts`）。合成结果的文案即报告 P0 要求的
  "结果丢失 + 先核实外部状态再重试"语义（`dsh-session/src/repair.ts` 的 `CLOSER_TEXT`）。
- **回归锚**：`tests/regression.mjs` Tier B（6 断言）直接对真实包断言：
  悬空调用 → 合成 `TOOL_OUTCOME_UNKNOWN` 结果 + step/end + turn/end(interrupted)；
  平衡日志 → 零合成；fork 语义 → `TOOL_NOT_STARTED` + "inherited by this branch"。

> 报告 §1 的 read×5 场景中，日志里结果并未缺失（harness 每轮都投递了），
> 丢失发生在 harness 边界之外（上游服务回放/丢轮；修复会话目击到
> `other side closed (UND_ERR_SOCKET)` 的传输层断连，见 evidence E4）。
> harness 侧能做的正解是让重复无害 + 让模型知情——即 §3 的插件。

### 2.2 P2：fork 后的状态未知

- **符号重定位**：`grep -rn "buildForkSeed" "$DSH_INSTALL_DIR/node_modules/@deepseek-ai/dsh-session/src/fork.ts"`。
- fork 种子 = 父会话事件前缀（到 boundary 为止，**含全部工具调用与结果**）
  + `session/end-seed` + 必要时 `forked` 文案的合成闭包。
  报告 P2 的"最近 N 条摘要"因此**原生冗余**——子会话拿到的是全量前缀而非摘要。
- 若未来某版本改为"摘要继承"，再考虑在 `agent/pre-step`（对 fork 出的首步）
  注入摘要——插件的 `agent/pre-step` 缝（§3.5）即可承载，无需改源码。

---

## 3. 插件 `tool-ledger-guard`：结构、缝、行为

### 3.1 文件布局

```
plugin/
├── package.json          # dsh.bundle.patch 指向 cordis.patch.yml；exports ./index.js
├── cordis.patch.yml      # - insert: [- id: tool-ledger-guard, name: '@local/tool-ledger-guard', config: …]
├── index.js              # 全部实现：纯函数导出（测试用）+ apply(ctx, config)（胶水）
├── locale/en.json zh.json# meta.title / meta.description / meta.detail
├── icon.svg              # 64×64 清单图标
└── docs/DETAIL.md        # 插件详情页文档
```

`index.js` 的 apply() 里只有 **5 处 `ctx.on` 注册**（全部是公开瀑布缝）：

| 缝 | 触发点（dsh-tools/src/pipeline.ts 符号） | 做什么 |
|---|---|---|
| `tools/pre-execute` | `prepare()` 的 pre-execute 瀑布 | 先 `next()` 再折叠：待决卡片抑制（P3）、破坏性近重复守卫（§6） |
| `tools/execute` | `dispatch()` 的 **around 包装器** | 台账记账；`canReplay` 时**不调 `next()`** 直接回缓存值（P1a） |
| `tools/post-execute` | `postExecute()` 瀑布 | 记录最终结果；回放盖横幅 + 补指纹；新鲜执行盖指纹（P1b）；reanchor 升级（P0*） |
| `tools/result` | `notifyResult()` 的 emit | 卡片调用落定 → 清 pending（P3） |
| `agent/pre-step` | `ReactLoopAgent.preStep()` 瀑布 | 用户插入 → 清链（与 repeat-tool-reminder 同语义） |

### 3.2 回放判据（P1a）

- 签名 = `[工具名, 深度键排序规范化参数]`（与 repeat-tool-reminder 同一规范化）。
- **连续**同签名第 N 次（`replayAfter`，默认 2）且台账有缓存且目标文件指纹未变
  （`freshnessOk`）→ 回放。被用户插入打断即重置链——"隔了用户输入的重复是意图，不是丢结果循环"。
- **v2.0.0 补充**：读类工具另有一条不要求连续的**窗口路径**（`readReplayMode`/`readReplayTools`/
  `readReplayWindowMs`，红线与语义见 §3.10）；本节语义在写类/未分类工具上原样保留。
- 回放路径：包装器返回 `{ isError:false, value: 缓存规范值 }` → 管线
  `normalizeDispatchResult` 用**工具自己的 `output.render`** 重渲染 → 内容保真；
  失败缓存则原样回 `{isError, error, content}`。工具本体不执行，侧效计数不增长。
- 回放结果首块固定横幅：`[tool-ledger-guard] replayed: NOT re-executed. …
  first_executed_at: … | original_call_id: … | replayed_at: …`——报告要求
  的 `replayed:true` 可见性，模型可据此"知情重锚定"。
- 排除表（默认）：`wait_agent` / `job_output` / `job_list` / `job_kill` /
  `terminal_*` / `user_terminal_read` / `ask_user_question`——轮询与控制类工具的
  重复是合法等待，回放会冻结循环。
- **v2.0.0 增补**：读类工具另有**窗口路径**（不要求连续，A-B-A 也回放；读类子集专属，
  四条红线见 §3.10）——本节的连续链语义对写类/未分类工具一字未动（C4 已改为写类 A-B-A
  锚定该承诺）。

### 3.3 指纹（P1b）

- `write` / `edit` / `str_replace_editor` / `apply_patch` 成功结果末尾追加
  `[fingerprint] <path> | md5: … | bytes: … | lines: …`（>8MiB 文件降级为 bytes-only）。
- **回放结果同样补当前指纹**（freshness 刚通过，值必然与原次一致——但模型不必信）。
- 路径解析：绝对路径直用；相对路径按 agent 会话工作目录
  （`ctx.workingDirectory.get(session)`）解析，缺服务回退 `process.cwd()`。
- 指纹同时进台账 → 下次同签名调用先比对：文件变了 = 缓存失效 = 允许新鲜执行
  （这正是"模型想重读被外部改过的文件"的合法出口）。

### 3.4 卡片幂等（P3）

- `ask_user_question` 派发时记 pending（callId + 签名 + 时间）；未落定前再来一张
  （同签名或任意，`cardPendingPolicy: any`）→ pre-execute 直接 deny，理由含
  `CARD_ALREADY_PENDING` 与原卡时间/callId，提示"卡片已发出，正在等待"。
- 落定（回答/取消/超时）→ `tools/result` 清 pending。回答之后的新提问正常执行
  （P3 只守"未获回应前"，与报告原文一致）。

### 3.5 破坏性近重复守卫（§6 变体重放）

- 命中破坏性正则（默认 rm -r / mv→/ dev / git push --force / git reset --hard /
  dd / mkfs / chmod -R 777 / / shred / diskutil / DROP / TRUNCATE / shutdown 族）
  且与窗口内（默认 5 分钟）已执行命令的 token-bigram Dice 相似度 ≥0.82：
  - `annotate`（默认）：放行，但结果里盖 `[destructive-near-duplicate] …`
    ——模型可见、日志可查，不误伤清理循环类合法批操作；
  - `deny`：直接拒，`DESTRUCTIVE_NEAR_DUPLICATE`，理由教模型如何表达"确实是故意的"
    （换不同目标/加验证步骤）；
  - `off`：关闭。
- 精确同签名重复本就被 P1a 回放拦截——本守卫只补"变体文案"这一层。
  **诚实声明**：变体重放与"故意相似的合法命令"在文本层面不可完全区分，
  因此默认只注记不拦截；报告 §6 "rm/mv 不产生第二次执行"的强断言在 `deny` 模式下
  近似成立（相似度阈值可调）。

### 3.6 re-anchor 升级（P0*）

- **只有回放**才推进 `replayStreak`（新鲜执行清零——外部进程持续改文件时模型的
  合法重复重读不会被误伤）。连续回放 ≥ `reanchorAfter`（默认 4）→ 注入
  `[re-anchor]` UserMessage（source kind `tool-ledger-guard`，form notice）：
  "结果可能在 harness→模型 之间丢失；停止重复；换别的工具核实状态。"
- 与自带 repeat-tool-reminder（阈值 [3,5,8]，只提醒不回放）**共存不冲突**：
  回放生效时模型拿到结果，链自然终止；若模型拿到回放结果仍重复，两边提示叠加，
  语义一致。


### 3.7 P2-A — answered-card variant replay（PHENOMENON_2，v1.1.0 新增）

- **病灶**：卡片已回答（答案在台账里），但答案没送进模型上下文；模型以**变体文案**重发同一意图
  的卡片 → 用户被迫再答一遍（2026-12-01 晚实测 5 张）。P3 只守"未回应前"窗口，回放又把 ask
  排除在外——三层防线对本模式全部不适用（PHENOMENON_2 §2 的代码级核对）。
- **实现**（复用既有 ledger，无新存储）：
  - `tools/result`/`recordOutcome`：卡片结算时记录 `settleOrder`（进程级单调序号）。
  - `tools/execute` fresh 路径：每个新鲜派发记入 `dispatchTimes` 环（存序号，非墙钟——
    **同一毫秒不会翻转判定**）。
  - `tools/execute` 卡片分支（`findAnsweredMatch`）：命中**全部四道门**才回放——
    ① 结算成功且在 `cardAnswerWindowMs`（默认 10 分钟）内；
    ② **落定后无中间派发**（丢失答案循环的签名：模型 straight 从答案走到重问；
       中间有干活 = 模型见过答案，重问是故意的）；
    ③ 意图相似度 ≥ `cardAnswerSimilarity`（`cardIntentText` 字符二元 Dice，默认 0.35——
       按当晚 5 张真卡标定：正样本对 0.440–0.724 / 负样本对 0.069–0.146）；
    ④ **旧答案所选标签必须能落到新卡选项上**（答案回放的正确性门；v1.3.0 语义见下）。
    命中 → 不调 `next()`，直接返回 `{isError:false, value: 原答案}`，post-execute 盖
    `[tool-ledger-guard] answered-replay: NOT re-asked.` 横幅（含 first_answered_at /
    original_call_id / replayed_at）。`annotate` 模式：卡照发，结果盖
    `[card-answer-near-duplicate]` 警告。`off`：完全关闭。
  - **门④的 v1.3.0 升级（模糊标签映射）**：12·1 夜双会话真卡证明抖动会把**选项标签连同问题
    一起重写**（「先真实使用验证 v1.2.0（推荐）」→「先在真实会话冒烟验收（推荐）」，意图相似度
    0.707 过门③、精确标签门被穿透——设计假设「变体只改问题措辞」不成立，用户被迫答两次）。
    v1.3.0 起门④改为：逐字命中直用；否则按字符二元 Dice 把每个已选标签映射到新卡选项，
    仅当**唯一且明显最优**（高于第二名超过歧义间隔 `LABEL_MAP_AMBIGUITY_MARGIN`=0.08，
    且 ≥ `cardLabelMapSimilarity` 默认 0.2——真卡正确映射读数 0.267/0.500、其余选项全 0.000，
    孤立性是主判据，阈值只是地板）才映射；回放答案的 `selected` 改写为新卡真实标签，横幅追加
    `label_mapping:` 段（含 旧标签 → 新标签 (NN%) 映射说明）。映射不出或歧义 → **不回放**（卡照发，
    宁可多问不可代答）。配置 `cardLabelMapping: fuzzy`（默认）| `off`（恢复 v1.2.0 精确门，
    行为与 v1.2.0 完全一致）。问题配对按排序后 id 位置（与 `cardIntentText` 同一排序），
    两卡问题数不等或有未知答案 id → 不回放。
- **标定/回归**：`evidence_fork/calibration_check.mjs`（自动优先用插件自身导出的
  `cardIntentText`/`textSimilarity` 重算 10 组对照；另复核 12·1 夜双会话五张自然同意图
  变体真卡——冻结于 `evidence_fork/evidence_cards_20261201_night.jsonl`（md5 锚定），
  四对同意图读数 0.479–0.707 过门③ 0.35，两组问题内标签孤立性对照均为唯一最高分
  （0.500/0.267）、其余归零）；`tests/regression.mjs` 新增 32 条
  断言（C12 命中回放、C13 窗口过期、C14 异意图不回放、C15 选项不匹配不回放、
  C16 中间派发门、C17 annotate、C18 off、Tier A 7 条、Tier D 3 条）；
  v1.3.0 门④升级再增 26 条（Tier A 10：mapSelectedLabel/mapAnsweredCard 全路径；
  C21 夜双卡端到端 8：不派发第二卡 + selected 改写 + 横幅 first_answered_at/
  original_call_id/label_mapping；C22 歧义不回放 + 真新问题放行 3；C23 `off`=v1.2.0 双向 2；
  Tier D fail-loud 3），共 **131/131**。
- **符号重定位**（升级后）：缝同 §5 ①；新增纯函数锚 `cardIntentText` / `textSimilarity` /
  `optionLabelsOf` / `parseAnsweredCard`（v1.3.0 增：`mapSelectedLabel` / `mapAnsweredCard` /
  `LABEL_MAP_AMBIGUITY_MARGIN`）；状态锚 `answeredReplayed` / `dispatchTimes` /
  `settleOrder` / `order`。
- **生效条件**：模块按进程加载一次——重装/重启 DSH 服务后的新会话生效。

### 3.8 P2-A' — stale-write hint（v1.2.0 新增，PHENOMENON_2 的 old_string 痛点）

- **病灶**：丢失的轮次片段**成功写入了**文件（盘上生效），结果没送回模型；模型随后对该文件
  发起 edit → `old_string not found`，且**不知道文件是被自己改的**——与记忆打架（现象 B 的
  活体形态）。台账里**本来就存着那次写入的记录**，v1.1.0 之前只在"同签名回放"时才用它。
- **实现**（零新存储）：`tools/post-execute` 观察到**失败**的指纹类调用（write/edit/
  str_replace_editor/apply_patch 的 isError 结果）→ 按解析后的 targetPath 扫台账，找到窗口内
  **成功的先前写入**（排除自身 callId）→ 在错误结果上盖
  `[tool-ledger-guard] stale-write-suspected: … (call <prior_call_id>) — … Read the file back …`
  附**当前盘上指纹**与 `prior_write_at / prior_call_id`。`staleWriteHint: off | annotate`
  （默认 annotate）；`staleWriteWindowMs` 默认 10 分钟。
- **回归**：C19（写入→edit 失败→提示含 prior_call_id 与当前指纹；未写过文件的失败无提示）、
  C20（off 惰性）、Tier D 2 条；共 **131/131**。
- **符号锚**：配置 `staleWriteHint` / `staleWriteWindowMs`；实现位于 post-execute fresh 路径
  尾部的 `stale-write-suspected` 分支。
- **生效条件**：同 §3.7。

### 3.9 Feature A — 通用结算回执（v2.0.0 新增，机制级主菜）

- **病灶**：此前所有防线都是**按工具逐个补**（P1a 回放、P1b 指纹、P3 卡片、P2-A 答案回放、
  §6 破坏性、P2-A' stale-write）——每出新形态就漏。v2.0.0 把防线抬到**机制级**：不再认识任何
  具体工具，直接对账"模型将看到的历史"vs"会话里真实发生的事"。
- **核验语义**（每次模型生成前，`agent/pre-step` 瀑布内）：
  1. 读**模型可见前缀** `payload.agent.session.deriveMessages()`——与 buildRequest 完全同源
     （dsh-agent-loop/src/agent.ts:734，研究报告已核）。注意 `payload.messages` 只是本步
     inbox 认领批次，**不含前缀**，别用错。
  2. 读**已提交事件流** `session.snapshotEvents()`，折叠出四张表：settled 调用对
     （`tool/call` × `tool/result`，按结果消息的 `toolCallId` 配对——result 事件自身不带
     callId）、持久 user steer 消息、**既有回执的 `[tlg-receipt:*]` 标记**（去重台账，见下）、
     被 compaction `surfaceOp replace` 阴影的 seq 集。
  3. 找「事件流里已结算、前缀里没有」的条目：settled tool call（卡片答案是普通 tool result，
     **无任何工具名硬编码**——通用性验收点）与漏入前缀的 user steer。被 compaction 阴影的
     结算**永不上报**（那是刻意的史管，不是丢失）；lookback 窗口 `receiptWindowMs`
     （默认 0 = 整个会话）滤旧。
  4. 有缺失 → `await next()` 后折叠
     `{...decision, messages:[...decision.messages, 回执]}`（官方注入形状：
     dsh-plan-mode/src/index.ts:211-234 / dsh-session-reference/src/index.ts:128-175 同构；
     PreStepDecision：dsh-agent/src/runtime-types.ts:139-146）。回执消息
     `createUserMessage`（source kind `tool-ledger-guard`、form `notice`、summary ≤120），
     正文逐条列 callId / 工具名 / 参数摘要 / 结算时刻 + "这些已真实发生，先对账再行动"，
     **只带摘要不携带完整结果**（防上下文膨胀）；每条带 `[tlg-receipt:call:<id>]` /
     `[tlg-receipt:msg:<id>]` 标记。
  5. 无缺失 → 原样返回，零注入零噪声。
- **去重是机制自愈的**：回执以持久 `user/message` 落盘（agent.ts:469-483），下一步折叠事件流
  时把其中的 `[tlg-receipt:*]` 标记读回来——**同一缺失只报一次，重启安全，零内存记账**。
  不要手工记账；标记本身就是台账。
- **诚实偏差**：spec 写"正规读取路径优先 `ctx.sessionProjections`"。实现走 `snapshotEvents()`
  备用路径（handoff 确认两条都通）：注册投影单元需要 zod `stateSchema`，纯 JS 插件引入该
  依赖会在加载期冒险；且现有投影无"settled 调用"视图可读，自注册是唯一投影路径。升级后若
  session API 迁移，改 pre-step 内 `session.snapshotEvents()` 一处即可。
- **边界**：核验只读，不追写事件流；注入只经 pre-step 决策消息这一条持久通道；失败
  fail-soft（warn 后放行未核验的步，守卫绝不弄死它守的步）。`receiptCheck: off | annotate`
  （默认 annotate）；`receiptMaxItems`（默认 8）单次注入条数上限，取最近的 N 条。
- **回归**：Tier A 纯函数 12 条（配对/标记回读/零噪声/上限/窗口/阴影/steer）+ C31 端到端
  13 条（注入、字段、标记、去重、通用性、compaction、off、reject 透传）+ Tier D 3 条。
- **符号锚**：`foldSessionLedger` / `buildSettlementReceipt`（纯函数导出段）、pre-step 缝
  `settlement receipt injected` 日志、状态 `interjections`（Feature B 共用缝）。

### 3.10 Feature B — 读类工具窗口化同签名回放（v2.0.0 新增）

- **病灶**：P1a 只回放**连续**同签名链（中间插了别的调用链就断）。12-03 09:37 现场
  （session-45448af1）：`cat skills.json` → `find` → 同参 `cat` 第二次**真实执行**无横幅——
  读类工具重复执行零副作用，纯烧 token。
- **实现**：`tools/execute` 回放判定新增**窗口路径**——同签名调用在
  `readReplayWindowMs`（默认 5 分钟，从**首次**结算起算，回放不续窗；无目标路径的读调用
  陈旧度因此有上界）内有成功结算 → 不论连续与否直接回放缓存值 + 既有横幅
  （first_executed_at / original_call_id / replayed_at），不重执行。命中窗口但
  `annotate` 档 → 照常新鲜执行，结果盖 `[tool-ledger-guard] read-repeat:` 注记（含原 callId）。
- **四条红线**（按序全过才进窗口路径）：
  1. **`replayExclude` 优先级最高**——`tracked()`（include+exclude）先于一切；wait_agent /
     job_list / ask_user_question 等轮询控制类永不被窗口路径覆盖；
  2. **写类/变更类硬排除**——shell（bash/pwsh）与指纹类（write/edit/str_replace_editor/
     apply_patch）即使被显式列进 `readReplayTools` 也进不了窗口路径（误杀合法重跑的代价
     高于节省，12-02 拍板）；
  3. **freshness 门保留**——目标文件窗口内被外部改过 → 放行新鲜执行；
  4. **用户插话门**——结算早于本 agent 最近一次用户插话的同签名读调用不回放
     （隔了用户输入的重复是意图，不是丢结果循环；与 P1a 链重置同一哲学，pre-step 缝同时
     记 `interjections` 时钟）。仅成功结算可窗口回放（失败结算不回放）。
- **配置**：`readReplayMode: off | annotate | replay`（默认 replay）、`readReplayTools`
  （WildcardArray，默认 `read`/`grep`/`glob`）、`readReplayWindowMs`（默认 300000，≥1000）。
  P1a 连续链语义一字未动（`replayMode`/`replayAfter` 只管链路径）。
- **回归**：C24（A-B-A 回放，09:37 主场景）+ C25（窗口过期新鲜执行）+ C26（窗口内
  freshness 放行）+ C27（硬排除 + replayExclude 优先）+ C28（off = 链语义）+ C29（annotate
  注记）+ C30（插话门）+ Tier D 3 条；C4 改写为**写类** A-B-A（原断言语义在写类子集上
  原样保留——spec B 明文授权对读类子集做定向修改）。
- **符号锚**：`tools/execute` 内 `read-window` 活动标记与 `readReplayMode` 校验；
  post-execute fresh 路径尾部 `[tool-ledger-guard] read-repeat:` 分支；状态
  `interjections` / `annotateReadReplay`。

---

## 4. 安装 / 卸载 / 配置

```text
安装：plugin_manager → install_bundle，target = 本目录 plugin/ 的绝对路径
      （本会话已装：08:05:12Z，fiberPhase active；无构建脚本，无需 approvedBuilds）
查看：plugin_manager → list_plugins（找 include:tool-ledger-guard 行）
停用：set_plugin target=include:tool-ledger-guard enabled=false（不必卸载）
卸载：remove_bundle target=@local/tool-ledger-guard
改配置：编辑 cordis.patch.yml 的 config 段后 remove_bundle + install_bundle
        （或经 UI/Config 接口保存；改行内 config 需重装生效）
```

无 UI 依赖、无 Client 模块、无构建步骤——升级后若行仍在且 enabled，即为生效。

---

## 5. 新版本符号级重定位方法（升级后 red 时照此找）

在**任意版本**的 DSH 安装里重新定位 5 条缝（全部是稳定公共 API；若某条改名，
它的调用方语义不会变，用下面的锚文本搜）：

```sh
NM="$DSH_INSTALL_DIR/node_modules/@deepseek-ai"   # npm 布局；源码 checkout 则指到 packages 下同名包

# ① 工具管线与四条瀑布缝（事件名字符串是稳定锚）
grep -rn "'tools/pre-execute'"   "$NM/dsh-tools/src/"   # prepare()
grep -rn "'tools/execute'"       "$NM/dsh-tools/src/"   # dispatch() around 包装器
grep -rn "'tools/post-execute'"  "$NM/dsh-tools/src/"   # postExecute()
grep -rn "'tools/result'"        "$NM/dsh-tools/src/"   # notifyResult() emit
# 决策类型契约（回放返回形状的依据）：
grep -rn "PreToolDecision\|PostToolDecision\|normalizeDispatchResult" "$NM/dsh-tools/src/"

# ② 官方同缝插件范例（包装器写法的黄金参照）
sed -n '1,80p' "$NM/dsh-tool-call-timeout-policy/src/index.ts"   # ctx.on('tools/execute', async (exec, next)=>…)

# ③ 重复检测器（共存对象；阈值/文案锚）
grep -rn "Repeated tool call detected" "$NM/dsh-repeat-tool-reminder/src/index.ts"

# ④ 原生 P0 配对修复（Tier B 断言对象）
grep -rn "TOOL_OUTCOME_UNKNOWN\|TOOL_NOT_STARTED" "$NM/dsh-session/src/repair.ts"
grep -rn "buildForkSeed" "$NM/dsh-session/src/fork.ts"

# ⑤ agent/pre-step（链重置缝）
grep -rn "'agent/pre-step'" "$NM/dsh-agent-loop/src/agent.ts" "$NM/dsh-repeat-tool-reminder/src/index.ts"
```

判读：
- 5 条缝的**事件名**都没变 → 插件无需任何改动，装上即可（跑 §6 确认）。
- `tools/execute` 包装器签名仍是 `(exec, next) => ToolExecutionResult` 且
  `normalizeDispatchResult` 仍接受 `{isError:false, value}` 的作者结果 → 回放路径不变。
- `PostToolDecision` 仍支持 `{kind:'accept', content?, additionalContexts?}` → 盖章路径不变。
- 若 `dsh-tools` 内部重构了（比如瀑布换名）：搜 `ctx.waterfall(` 的调用点、
  `PreToolDecision`/`PostToolDecision` 类型名——决策契约是工具作者的公共面，
  变更会连带所有官方插件，通常只改插件里的两处字面量事件名即可。

---

## 6. 回归测试（一键，约 18 秒）

```sh
cd /wh-barn2/zhaohan.xue/data/dsh_repeat
node tests/regression.mjs        # 退出码 0 = 全绿；非 0 = 红
```

**复现演示（看效果用）**：`node tests/repro_demo.mjs`——同一 write 连发两次的
A/B 对比：无守卫时本体执行 2 次（病灶 = 双重执行），有守卫时 1 次 + 回放横幅 + 指纹。
它复现的是**重复调用的行为模式**；上游 socket 抖动本身不可本地重放（见 §2.1）。
升级后在位验证只认 `regression.mjs` 的 131 断言，本演示仅作直观展示。

- 前置：`node_modules/@deepseek-ai` 符号链接指向安装树
  （`ln -sfn /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai node_modules/@deepseek-ai`，
  源码 checkout 部署则指向 checkout 的 `packages/` 下同名 scope 目录）。
- 断言分层：
  - **Tier A**（10）：纯函数——签名规范化/顺序无关、通配符、相似度、指纹（真实 tmp 文件 md5）；
  - **Tier B**（7）：**真实 import `@deepseek-ai/dsh-session`**，锚定原生 P0——
    悬空调用合成 `TOOL_OUTCOME_UNKNOWN` 结果、平衡日志零合成、fork 文案 `TOOL_NOT_STARTED`；
  - **Tier C**（36）：插件集成——在忠实于 `pipeline.ts` 决策折叠的迷你管线上驱动
    **磁盘上的** `plugin/index.js`：回放不重执行（体计数不增长）、横幅含
    first_executed_at/original_call_id、freshness 逃逸、write 指纹（含回放补指纹）、
    A-B-A 非连续不回放、轮询工具排除、卡片 pending 抑制 + 落定后放行、
    破坏性注记/deny 双模式、reanchor 第 5 次注入、用户插入重置、无 agent 调用不受影响、变体参数不命中台账；
  - **Tier D**（5）：配置 fail-loud。
- **对磁盘状态负责**：测试 import 的是磁盘上的 `plugin/index.js`——模型记忆与磁盘
  分歧时（本会话实测发生 3 次，见 evidence E3），**测试绿灯是唯一仲裁**。

当前基线：**131/131 全绿**（2026-12-01，DSH 0.2.2-rc.5 + 插件 v1.3.0；P2-A 新增 32 断言 + P2-A撇 新增 15 断言 + v1.3.0 模糊标签映射新增 26 断言：Tier A 10 条、C21 夜卡端到端 8 条、C22 歧义+真新问题 3 条、C23 off 档 2 条、Tier D 3 条）。

另附**复现演示**（看病灶与修复的 A/B 对比）：

```sh
node tests/repro_demo.mjs    # 无守卫：同签名重复 → 本体执行 2 次（病灶）
                             # 有守卫：本体执行 1 次 + 回放横幅 + 指纹（修复）
```

层级说明：回归/演示脚本复现的是问题的**结构场景**（悬空结果、连续重复调用、
双重执行）并对修复行为断言；上游 socket 抖动本身（`UND_ERR_SOCKET`）不可本地
重放——活体复现只能等真实会话再遇抖动，届时插件横幅会当场标记（见
evidence_repair_session.md E5/E6 的三次实时拦截）。

---

## 7. 升级后人工核对清单（每条 ≈1 分钟，共 ≈10 分钟）

1. `dsh --version` 记录新版本号到 §1 的"已验证兼容版本"。
2. `plugin_manager list_plugins`：`include:tool-ledger-guard` 行仍在且 `enabled:true`，
   `fiberPhase` 为 `active`（否则 `set_plugin` 启用；若显示 restart-required，重启 profile）。
3. `node tests/regression.mjs` → 期待 **181/181**（v2.0.0 起；Tier A/B/C/D 全部，含
   Feature A 纯函数 + C31 端到端 + C24-C30 窗口路径 + v2.0.0 fail-loud）。
   - Tier B 红 → 原生 P0 被冲/改：按 §2.1 的符号重定位确认新实现，
     测试期望若只是文案/字段名变化则同步更新断言（行为语义不可降级）。
   - Tier C 红 → 缝或决策契约变了：按 §5 重定位，改 `index.js` 对应缝的
     事件名/返回形状（改动量预期 ≤10 行），重跑至绿。
4. 实时冒烟（可选但推荐）：在任意会话里对同一文件连发两次同参数 `read`，
   第二次结果应带 `[tool-ledger-guard] replayed:` 横幅且未重复执行（本会话已实证）。
5. 把新版本号 + 日期追加到 §1 的"已验证兼容版本"表。
6. **运行态验证（每次重装/重启后必做，≈30 秒）**：盘上有新版 ≠ 进程在跑新版（模块按进程加载一次）。
   在任一活跃会话里：write 一个 `.tmp/` 探针文件 → 对它故意发一个必失败的 edit（old_string 写一个
   不存在的哨兵串）→ 错误带 `[tool-ledger-guard] stale-write-suspected`（含 prior_call_id）=
   运行进程加载的是 **v1.2.0+**；只看到 `[replayed]` 回放横幅说明插件在场但可能 <v1.2.0，
   此时先完成服务重启再排查其他原因。**v2.0.0 探针**：`cat`（或 read）同一文件 → 干点别的 →
   再同参 `cat` → 第二次带横幅**未重执行** = 窗口路径在场（§3.10）；回执横幅
   （`[tool-ledger-guard] settlement receipt (回执)`）只能等真实抖动发生时观察（§2.4）。

历史核对记录：

| 日期 | DSH 版本 | 结果 |
|---|---|---|
| 2026-12-01 | 0.2.2-rc.5 | 首次实施；58/58 绿；插件 active；实时拦截 3 次（见 evidence E5/E6） |
| 2026-12-01 | 0.2.2-rc.5 | v1.1.0（P2-A answered-replay，PHENOMENON_2）；90/90 绿 + 标定 GREEN；当晚 5 张重复卡的直接解 |
| 2026-12-01 | 0.2.2-rc.5 | v1.2.0（P2-A撇 stale-write hint，old_string 痛点）；105/105 绿 |
| 2026-12-01 | 0.2.2-rc.5 | **服务重启 + 运行态验证**：两个 profile 副本（dsh-tui/web）md5 复核均为 v1.2.0（`75fa3d51…`）；web 会话活体探针三连（同签名 read 回放 / write 指纹戳 / 必失败 edit 带 `stale-write-suspected`）——运行进程确认加载 v1.2.0。教训：v1.1.0/v1.2.0 落盘后进程未重启，内存一直跑旧模块，用户侧症状未消；**装完必须按 §7 第 6 条验证运行态** |
| 2026-12-01 | 0.2.2-rc.5 | v1.3.0（P2-A 门④模糊标签映射：双变体卡「问题+选项标签都重写」的穿透修复，`cardLabelMapping: fuzzy` 默认、`off` 恢复 v1.2.0；映射歧义默认不回放，宁可多问不可代答）；**131/131 绿** + 标定 GREEN；12·1 夜双卡 call_a219b2f37e8c4bb793e96db2 → call_fa93c351e59b4294a5b4ec24（冻结件 `evidence_fork/evidence_cards_20261201_night.jsonl`）为端到端断言样本（C21，答案语义「先在真实会话冒烟验收（推荐）」）。实施期间遭遇本会话丢失轮次竞写盘上交付物（stale-write hint 当场盖章、按 md5+回归绿灯仲裁合并），详见 PHENOMENON_2 §10 |
| 2026-12-03 | 0.2.2-rc.5 | v2.0.0（机制级双件套：**A 通用结算回执**——pre-step 对账 `deriveMessages()` 前缀 vs `snapshotEvents()` 事件流，已结算但模型将缺失的调用/steer 以持久回执点名，`[tlg-receipt:*]` 标记即去重台账、重启安全零记账；**B 读类窗口化回放**——A-B-A 同签名读调用窗口内直接回放，四条红线：exclude 优先/写类硬排除/freshness 保留/插话门；`receiptCheck: annotate`、`readReplayMode: replay` 均默认开，配置与语义见 §3.9/§3.10）；**181/181 绿** + 标定 GREEN；C4 改写为写类 A-B-A（spec B 授权的读类定向修改，写类语义原样保留）。实施期间再次遭遇丢失回合竞写（本会话 08:31-09:06Z 多轮：P1a 同签名回放三次当场拦住重复 edit、stale-write hint 两次盖章，均按盘上 md5+回归绿灯仲裁合并——插件防的病在装它的会话里反复活体现身） |
| 2026-12-03 | 0.2.2-rc.5 | **v2.0.0（机制级双防线，按 V2_HANDOFF.md 直交接管落地）**：§3.9 通用结算回执（pre-step 对账事件流 vs `deriveMessages()` 前缀，卡片答案通用覆盖、`[tlg-receipt:*]` 标记自愈去重、零内存记账）+ §3.10 读类窗口化同签名回放（A-B-A 场景回放；replayExclude/写类硬排除/freshness/用户插话四条红线；窗口从首次结算起算不续窗）。P1a/P1b/P3/P2-A/§6/P2-A' 语义零回归（C4 改写为写类 A-B-A 属 spec B 授权的读类定向修改）。**181/181 绿** + 标定 GREEN + `node --check` OK；`readReplayMode: replay` / `receiptCheck: annotate` 默认开启。本次实施再次遭遇丢失轮次竞写（同一批编辑以同签名撞车，P1a 当场回放拦截并合并：头注释/Config 键/state/pre-step/回归 C4/文档 §3.9-3.10 均按 md5+回归绿灯仲裁，重复块已删），详见 PHENOMENON_2 §10 同型事故 |

---

## 8. 最坏情况：未来版本废掉瀑布缝（备用源码补丁）

只有在 §5 判读确认公开缝消失时才需要。原则：**自包含逻辑已在 `plugin/index.js`
写好，源码补丁只是把它粘回去**——每处胶水 ≤10 行，before/after 如下。

### 8.1 胶水 A：`tools/post-execute` 盖章（文件：dsh-tools/src/pipeline.ts，`postExecute()`）

定位：`grep -n "tools/post-execute" src/pipeline.ts` → `this.ctx.waterfall(... 'tools/post-execute' ...)`。

```ts
// BEFORE（现有代码，原样保留为缺省分支）
const decision = await this.ctx.waterfall(
  scopeTarget(this.tools, exec.agent), 'tools/post-execute', exec, result,
  () => Promise.resolve<PostToolDecision>({ kind: 'accept' }),
)

// AFTER（仅在外层加一次台账折叠调用；ledgerGuard 来自下方 8.3 的导入）
const decision0 = await this.ctx.waterfall(
  scopeTarget(this.tools, exec.agent), 'tools/post-execute', exec, result,
  () => Promise.resolve<PostToolDecision>({ kind: 'accept' }),
)
const decision = ledgerGuard.foldPostExecute(exec, result, decision0)
```

### 8.2 胶水 B：`tools/execute` 回放（同文件，`dispatch()`）

```ts
// BEFORE
const result = await this.ctx.waterfall(
  carrier, 'tools/execute', mutableExec,
  () => this.dispatchToolBody(mutableExec),
)

// AFTER
const result = await this.ctx.waterfall(
  carrier, 'tools/execute', mutableExec,
  () => this.dispatchToolBody(mutableExec),
  // 台账回放作为最外层包装器注入（不调 next 即不执行工具本体）
)
```
（如框架支持在调用点插包装器：`ctx.tools.registerExecuteWrapper(ledgerGuard.wrapExecute)`；
不支持则改为在 `dispatchToolBody` 入口处先查台账：
```ts
private async dispatchToolBody(exec: MutableToolRunContext): Promise<ToolExecutionResult> {
  const replayed = ledgerGuard.replayOrRecord(exec)     // ← 仅新增此行
  if (replayed !== undefined) return replayed           // ← 仅新增此行
  …原有函数体…
}
```
）

### 8.3 胶水 C：模块接线（dsh-tools/src/index.ts 或宿主组合根）

```ts
// BEFORE
import { executeToolBatch } from './batch.ts'

// AFTER
import { executeToolBatch } from './batch.ts'
import { createLedgerGuard } from '@local/tool-ledger-guard/inline'   // 从 plugin/index.js 提炼
export const ledgerGuard = createLedgerGuard()                         // 纯逻辑，无 ctx 依赖
```

> 注：`@local/tool-ledger-guard/inline` 路径是把 `plugin/index.js` 的纯函数段
> （sortJsonValue…previewArguments、createGuardState）原样复制到安装树的适配文件。
> 纯函数与决策折叠逻辑**不要重写**，复制 + 只改 import；回归测试照常对行为断言。
> 升级核对时 diff 这三处胶水：行数不变 = 未被冲掉。

---

## 9. 已知边界（诚实清单）

- `read` 类工具的台账指纹依赖"结果里带指纹"仅对变更型工具成立；纯读的缓存失效
  靠 freshness 比对（目标文件 md5 变了才放行新鲜执行）——对**无文件目标**的缓存
  （如 glob/grep）无失效信号，靠"连续才回放 + 横幅告知"兜底。
- >8MiB 文件指纹降级为 bytes-only（不读全文，防内存放大）。
- 破坏性守卫的相似度阈值在批量清理类合法场景可能偏严（默认仅注记，可调/可关）。
- 多 agent 并发下台账按 Agent 对象隔离（WeakMap）——同一逻辑动作由不同 agent
  发起不会被互相回放（这是有意保守：跨 agent 回放可能引用过期 cwd/上下文）。
- 进程重启后台账清零（内存态）。回放的语义本就是"近期重复的防抖"，
  跨重启的重复属新链，由横幅 + reanchor 语义重新兜底。

## 10. 一句话总结

**P0/P2 原生已有（测试锚定防回退）；P1/P3/变体防护做成了不碰源码的 profile 插件
（升级冲不掉）；红绿由一键回归仲裁（对磁盘状态，不对任何人的记忆）。**
