# dsh 通用防抖：v2.0.0 落地交接书（无 DAG 污染版）

> 写给：一个**全新的、未被 DAG/superworker 管线污染的对话**。
> 交付物：`@local/tool-ledger-guard` 插件 v2.0.0（通用结算回执 + 读类窗口回放），直接改代码、
> 跑回归、装 bundle。**不建 DAG、不派 conductor、不开 cycle**——就是普通的一次开发会话。
> 写作人：lead（sw-route 会话），2026-12-03。写作时 DSH 版本 0.2.2-rc.5，插件最新已装版 v1.3.0
>（md5 `b2c1bc3bc202b432ea0f3c1059619c8b`，工作区与两个 profile 同轨——profile 是 `link:` 依赖）。

## 0. 为什么由你来做（前因，1 分钟）

上游 LLM 链路抖动（UND_ERR_SOCKET，网关侧问题，无解）导致回合生成丢失/截断。已有插件
`tool-ledger-guard`（本目录 `plugin/`，profile 级 bundle）做了逐工具减震：同签名回放（P1a）、
变更指纹（P1b）、卡片挂起抑制（P3）、bash 破坏性近重复注记、卡片答案模糊映射回放（v1.3.0）。
全部是**按工具逐个补**——每出新形态就漏。现在做**机制级通用层**，不再逐工具打补丁。

DAG 管线（superworker + sw-conduct）曾试图派执行者做前置研究节点，三次派发三次死于抖动
（interrupted / UND_ERR_SOCKET / 无响应），节点判死。所以你拿到的是**绕过管线的直接交接**。
下面所有研究事实都是已完成的，不需要你再研究源码——直接照做。

## 1. 做什么（两个功能，版本号 v2.0.0）

### 功能 A：通用结算回执（机制级，本版本主菜）

在插件已注册的 `agent/pre-step` 缝上追加核验逻辑：

1. 每次模型生成前（pre-step waterfall），读取**模型可见前缀**：
   `payload.agent.session.deriveMessages()`——它与 buildRequest 用的完全同源
   （dsh-agent-loop/src/agent.ts:734；研究报告已核），即"模型将看到的历史"。
2. 对照会话事件流（`payload.agent.session` 的 `snapshotEvents()` / `eventAt()`，或正规路径
   `ctx.sessionProjections`——研究报告确认两条都通），找：
   - `tool/call` 在事件流里**已结算**（有对应 `tool/result`，同 turn/step 或后续），
     但**前缀消息里没有它的 tool_result**；
   - 卡片答案 / steer 消息已落盘但前缀缺失（机制不认识 ask 工具本身也要覆盖——通用性的验收点）。
3. 有缺失 → 返回 `{kind:'enter', messages:[...decision.messages, 回执消息]}`；
   回执消息构造同构现有 reanchor 注入（plugin/index.js:587-597）：
   `createUserMessage({content:[{type:'text',text}], source:{kind:'tool-ledger-guard', form:'notice', summary:'<≤120字符'}})`
   正文：每条缺失结算的 callId、工具名、参数摘要、结算时刻 + "这些已真实发生，先对账再行动"。
   **只带摘要不携带完整结果**（防上下文膨胀）。
4. 无缺失 → 原样 `next()`，零注入零噪声。
5. 去重是机制自愈的：注入的消息以持久 `user/message` 落盘（agent.ts:469-483），下一步起它
   已在前缀里，天然不再"缺失"——**不要手工记账**。
6. 配置 Schema 新增（fail-loud，风格对齐既有键）：`receiptCheck`（`off|annotate`，默认 annotate）
   + 核验回溯窗口键 + 单次注入条数上限键。

官方注入先例（照抄形状）：dsh-plan-mode/src/index.ts:211-234
（`{...decision, messages:[...decision.messages, narration]}`）；
PreStepDecision 类型：dsh-agent/src/runtime-types.ts:139-146。
持久性证据：step() 逐条 append（agent.ts:469-483），此后每请求可见（surface.ts:129-134）。

### 功能 B：读类工具同签名窗口化回放

- P1a 现在只回放"连续"同签名调用（中间插了别的调用链就断，A-B-A 不回放）。
  12-03 09:37 现场（session-45448af1）：`cat skills.json` → `find` → 同参 `cat` 第二次真实
  执行无横幅——读类工具重复执行零副作用纯烧 token。
- 新增：读类名单（默认 `read`/`grep`/`glob`，WildcardArray 风格对齐 fingerprintTools）+
  窗口（默认 5 分钟量级）内的同签名调用，**不论连续与否**直接回放缓存结果 + 既有横幅。
- 红线：写类/变更类不进窗口路径（误杀合法重跑，已拍板不冒险）；
  **replayExclude 排除名单优先级最高**（wait_agent/job_list/ask_user_question 等
  轮询控制类不得被窗口路径覆盖）；freshness 门保留（目标文件窗口内被外部改过 → 放行新鲜执行）。
- 配置：名单键 + 窗口毫秒键 + 总开关（`off|annotate|replay`，默认 replay），fail-loud。

### 收尾（两个功能共用）

- `tests/regression.mjs` 新增断言（各功能至少 6 条，见两份 spec 的完成判定清单，
  路径 `.superworker/nodes/6f325b0c.../spec.md` 与 `5037d2de.../spec.md`——**spec 内容照用**，
  只是不走管线验收而已）；既有 131 断言零回归（不许改期望值变绿）。
- `FIX_RUNBOOK.md`：§3 新增两小节 + §7 历史行（版本 v2.0.0、新 md5、断言总数）。
- `plugin/package.json` version → 2.0.0；`md5_manifest.v120.txt` 重算。
- **不装 profile、不重启**——装与重启由用户做。

## 2. 怎么验收（全绿标准）

```sh
cd /wh-barn2/zhaohan.xue/data/dsh_repeat
node tests/regression.mjs          # 期待: 全绿, 总数 > 131 + 新增
node evidence_fork/calibration_check.mjs   # 期待: CALIBRATION GREEN（不受影响）
md5sum -c md5_manifest.v120.txt    # 收尾重算后期待全 OK
node --check plugin/index.js       # 语法自检
```

活体验收（装完 + 重启后，由用户配合）：
1. 连发两次同参数 `read` → 第二次带 `[replayed]` 横幅（回归 P1a）。
2. **变体重问已答过的卡** → 直接收回缓存答案 + `[answered-replay]`（回归 v1.3.0）。
3. `cat` 同一文件 → 干点别的 → 再同参 `cat` → 第二次带横幅**未重执行**（功能 B 新行为）。
4. 通用回执：这个只能等真实抖动发生时看横幅（`[tool-ledger-guard] 回执`）——事件流里
   已结算但前缀缺失的场景无法人为制造，回归测试的迷你管线断言已覆盖逻辑正确性。

## 3. 已知边界（诚实清单，别越界）

- 通用回执治"模型知道"，不治"丢失不发生"——那是网关的活（用户已确认分工）。
- 回执是提示层：模型收到后若仍重发同参变更类调用，既有连续链回放接住；读类由功能 B 接住。
- 台账/核验按进程内存存活：**服务重启清零**（回执核验走事件流不受影响——它读的是
  session 持久层，不是内存台账，这是它比台账强的地方）。
- `agent/pre-step` payload.messages 只是本步 inbox 认领批次，**不含前缀**——前缀必须走
  `payload.agent.session.deriveMessages()`（研究报告 §3 的关键结论，别用错）。

## 4. 交付后动作（给用户）

1. `plugin_manager install_bundle`（target = 本目录 plugin/，重装让 cordis.patch.yml 生效）
   ——或确认 link 依赖已自动生效则只需重启。
2. 重启 DSH 服务本体（web + TUI）。
3. 按 §2 活体验收四连。

## 5. 文件地图

- 插件本体：`plugin/index.js`（v1.3.0，约 1100 行；纯函数导出段在前 400 行，
  apply/胶水在后；两条缝已注册：tools/*×4 + agent/pre-step）
- 回归：`tests/regression.mjs`（131 断言，Tier A 纯函数 / B 原生 / C 迷你管线 / D 配置）
- 文档：`FIX_RUNBOOK.md`（§5 符号重定位、§7 升级核对清单、§8 源码补丁备用）
- 冻结基线：`evidence_fork/`（正样本卡样本 + 标定脚本 + v1.0.0 冻结件）
- 上游报告：`PHENOMENON.md`、`PHENOMENON_2_ASK_ANSWER_LOST.md`（机制与历史事故）
