# DSH 现象报告：上游抖动导致"工具已执行但模型不知道"→ 重复调用 / 双重写入 / 变体重放

> 写给：负责修理 DSH 的全新对话（无本会话上下文，请只依据本文 + evidence/ 下的冻结证据工作）
> 报告人：独立审核对话（会话名 lead，fork 自另一工作会话），2026-12-01
> 用户侧结论（目击者证词）：**"上游模型抖动：模型调用了工具（edit / 发选项卡等），但模型不知道调用已发生（结果没回到模型上下文），于是决定再干一次。"**
> DSH 版本：`@deepseek-ai/dsh` **0.2.2-rc.5**（`/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json`）
> 会话运行环境：fork 会话、root agent、danger-full-access、与另一活跃会话共享同一物理目录（混淆源，见 §4）

---

## 0. TL;DR

一次长约 80 分钟的会话中，观察到 **≥4 类**"模型对自身工具调用失忆"的现象：
① 同一 read 调用连续发出 **5 次**、模型上下文中**从未出现任何结果**；
② write 落盘的内容与模型随后读到的内容**不一致**（磁盘版本"更像被修过的"），随后对"刚读过、确信存在"的文本做 edit 报 `old_string was not found`（×2）；
③ 同一逻辑动作产生了**两个后台任务**（一组同命令、一组**变体命令**，后者模型完全没有记忆）；
④ 一个会话里从未创建过的文件出现在模型刚建的目录里（与另一并行会话的归属无法完全切割，见 §4）。

现有 backstop：harness 有 `Repeated tool call detected` 检测器，**本会话确实触发了**——但它只发警告，
**不回放结果**，且在 read 案例中是第 5 次调用才触发。核心修复方向见 §5（P0：tool_use 结果丢失时
合成回放；P1：同签名去重；P1：变更型工具结果带指纹）。

---

## 1. 现象 A（证据最强）：read 结果连续 5 次未到达模型上下文

**场景**：会话第 2 轮，模型要读 `/wh-barn2/zhaohan.xue/data/6v_gtsam/worktree/probe/AUDIT_BRIEF.md`。

**证据（模型上下文中可见的 harness 注入消息，逐字）**：
```
You are repeating the exact same tool call with identical arguments. Carefully analyze
the previous result before calling again: if the task is not complete, try a different
approach or different arguments instead of repeating the call.
```
随后第二次注入：
```
Repeated tool call detected:
- tool: read
- consecutive_calls: 5
- arguments: {"file_path":"/wh-barn2/zhaohan.xue/data/6v_gtsam/worktree/probe/AUDIT_BRIEF.md"}
The repeated calls are not making progress. Do not call this tool with these exact
arguments again...
```

**关键事实**：
- harness 层面记录到 **5 次**同签名 read 调用；
- 模型（即本会话）对其中任何一次都**没有收到结果**——上下文里没有任何 read 结果块；
- 模型的可见行为是：连续多轮声明"我来读这个文件"，但"看不到任何东西"，于是每次都决定再读一次；
- 换用 bash（`ls` + `wc -c`）后立刻恢复正常——说明文件系统与文件本身没有问题，**问题在"结果→模型上下文"的投递链路**。

**推断**：结果在 harness 执行完成后、注入模型上下文之前丢失（上游对该轮生成的返回被抖掉）。
harness 明明持有结果，却让模型保持"盲"状态连续重试了 5 次。

---

## 2. 现象 B：write/edit 与磁盘状态分歧 + `old_string not found`（×2）

**时间线**（全部发生于 `probe/audit_lead_a14_eval.py`，文件由本会话创建）：

| 时刻(UTC) | 事件 | 模型上下文所见 |
|---|---|---|
| ~06:05 | write 全量写入（模型自认为含一段死循环 + 未含 pop(None)） | `Created file` |
| ~06:07 | read 回读 100–139 行 | **内容与模型认知不符**：死循环不在、`.pop(None, None)` 在 |
| ~06:08 | edit：删除"死循环" | **Error: old_string was not found**（那段本来就不在盘上） |
| ~06:09 | write 第二次全量重写（含 `if k in arc2wx` 版本） | `Updated file` |
| ~06:10 | read 回读 | **又是 `.pop(None)` 版本**（非第二次写入的版本） |
| ~06:10 | edit：修 guard 匹配逻辑 | **Error: old_string was not found**（尽管 read 刚刚逐字显示过该段） |
| ~06:16 | bash `tail` + `md5sum` | 盘上为 184 行、md5 `8d74c413...`、含 records 落盘 + 按 wx 匹配——恰是模型两次都"想写成的最终版" |

**两个候选解释**（不互斥）：
1. **上游抖动 + 双重执行**：模型发出的 write/edit 实际执行了（盘上生效），但结果没回到模型上下文；
   模型"以为没写成"再次写入/编辑，第二次的 old_string 因此对不上（第一次已生效）。
2. **并行会话触碰**（见 §4）：另一会话当时确在同目录活动（06:10 创建了其自己的 `probe/audit_lead/audit_a14_eval.py`）。
   但它没有动机把**本会话私有脚本**改写成"更正确的版本"，且 read 结果丢失（现象 A 同款）不是文件系统对端能造成的。
   用户目击证词支持解释 1。

**修复后基线**：最终版已冻结于 `evidence/audit_lead_a14_eval.py.freeze`（184 行，
md5 `8d74c4132ea1e827b7b9d38a6ba9c891`），与 probe 根目录现行版逐字节一致（diff 验证过）。

---

## 3. 现象 C：同一动作的两个后台任务（一组同命令、一组变体）

模型在同一逻辑步骤（"后台复跑 B 支三场景"）产生的后台任务：
- `bash-c18d421fd1854f30`：模型明确记得发起，命令写日志到 `audit_B_repro.log`，打印格式 `=== V5 ===`
- `bash-149abb5e640e4fa2`：模型**没有**发起记忆，完成通知却送到了本会话；日志 `audit_lead_b_repro.log`，
  打印格式 `[V5] nfix_new=...`——**同逻辑、不同文案的变体脚本**

同样，a14 验收复算出现两个 job：`bash-ae60f97c7b294249`（模型无发起记忆）与
`bash-80abf91e141145f5`（模型记得），二者命令相同。两者都完成并各自送达通知。

**推断**：上游抖动把"发起动作的那一轮生成"丢弃/重复，模型重新生成了**近似但不同文案**的命令
（变体重放）；两个都真实执行了。后果：重复计算 + 目录污染（两份日志），若是破坏性命令则直接事故。

---

## 4. 混淆因素声明（审核自己，必须控制）

- 本会话与**主工作会话**共享 `probe/` 目录，后者当时活跃（确凿证据：06:10 生成其自己的
  `probe/audit_lead/audit_a14_eval.py`；后期它还把我散落的日志归拢进 `audit_lead/`、在 probe 留下
  `AUDIT_REPORT_lead.md` 转存件）。因此**目录层面的"文件变了"不能全部归因上游抖动**。
- 但以下三点**不受该混淆影响**：
  ① 现象 A 的 read 结果丢失是模型上下文层面的投递问题，文件系统对端无法造成；
  ② 现象 C 的重复后台任务**完成通知路由到了本会话**（任务按会话隔离，对端会话的任务不会向本会话发通知）；
  ③ `old_string not found` 发生在"模型刚刚逐字读到该字符串"之后数秒内（若有对端在改，也是
  "结果丢失 + 对端改写"复合，但用户的目击证词直接指向模型侧重复调用）。
- **活的再证**：本报告写作时（07:32:53），本会话刚 `mkdir` 的
  `/wh-barn2/zhaohan.xue/data/dsh_repeat/evidence/` 中出现了 7 秒前（07:32:53）被外部写入的
  `audit_lead_a14_eval.FINAL.py`——md5 与 probe 现行版完全一致（`8d74c413...`），非本会话所写
  （dsh_repeat 目录属主 uid 11279:66917，非本会话 root）。该目录是全新路径，**主对话实时镜像行为**
  与"模型自己有过一次失忆写"再次无法完全切割——修复会话做复现实验时**务必用隔离目录 + 单会话**。

---

## 5. 修复建议（harness 层，按优先级）

### P0 — tool_use 与 tool_result 的配对保障（根治点）
协议层保证：**每个 tool_use 必须有一个 tool_result 到达模型上下文；如果结果投递失败/上游返回被抖掉，
harness 应在下一轮强制注入合成结果**，例如：
```json
{"role":"tool","tool_use_id":"...","content":{"status":"result_lost",
 "hint":"the call DID execute; re-verify on-disk state before retrying; do not blind-repeat"}}
```
结果本来就由 harness 生成并持有——"执行了但模型不知道"纯粹是投递问题，harness 有能力也必须兜底。
这是把"模型盲猜"变成"模型知情"的最小改动。

### P1 — 同签名调用去重 + 回放
维护 per-session 工具调用账本（签名 = 工具名 + 规范化参数）。模型再次发出**同签名**调用时：
不重复执行，回放缓存结果并显式标注 `replayed: true, first_executed_at: ...`。
现有 `Repeated tool call detected` 只告警不回放，且本会话在第 5 次才触发——阈值与行为都应升级。

### P1 — 变更型工具结果带指纹
write/edit/delete 的返回中携带：文件 md5、行数、修改区间快照（或匹配到的 old_string 上下文）。
这样"结果丢失"自动变成**可检测**：模型下次 read 与指纹对不上即知中间发生过自己不知道的写入，
触发"重锚定"流程而非和记忆打架。

### P2 — fork/resume 状态摘要
fork 出的会话注入前驱会话的"最近 N 条工具调用+结果"压缩摘要，减少 fork 后的重复劳动
（本会话开头 read×5 与 fork 后状态未知有相关性）。

### P3 — 用户可见动作幂等
ask_user_question / present / 审批卡片同样纳入账本：同签名卡片在未获回应前重发应被抑制并提示
"卡片已发出，正在等待"。（用户证词提到选项卡也可能双发。）

---

## 6. 复现与验收测试建议（给修复会话）

1. **单会话隔离复现**：新会话 + 专属空目录，长会话（数百工具调用）+ 人为制造上游不稳定
   （若可注入：对模型 API 返回截断/丢轮），观察：同一签名调用次数、结果块缺失率、
   write 后盘上内容 vs 模型认知差异率。
2. **验收标准**：
   - 任何 tool_use 在下一模型轮前必有 tool_result（真实或合成回放）——日志可断言；
   - 同签名调用第二次起不重复执行（侧效计数器不增长）且模型收到 `replayed:true`；
   - edit/write 结果含指纹；模型在指纹不匹配时能从合成提示恢复（不再连续 `not found` 重试）；
   - 变体重放场景下，破坏性操作（rm/mv）不产生第二次执行。
3. **回归锚**：本会话原始证据文件在 `evidence/`（md5 见 `md5_manifest.txt`），
   修复后可在等价场景下对比"重复调用计数 / 结果丢失计数"是否归零。

---

## 7. evidence/ 索引

| 文件 | 说明 |
|---|---|
| `audit_lead_a14_eval.py.freeze` | 本会话私有脚本的最终盘上版（184 行，md5 8d74c413…）——现象 B 的状态分歧载体 |
| `audit_lead_a14_eval.FINAL.py` | **非本会话写入**、内容与 freeze 逐字节相同的文件——§4"活的再证"，注意其存在本身即证据 |
| `audit_lead_dir/` | probe/audit_lead 的快照：评估日志 ×2 + autoloop 验证日志 + 主对话的 audit_a14_eval.py（182 行，混淆源实物） |
| `md5_manifest.txt` | 全部证据的 md5 + 行数，冻结于 2026-12-01T07:25:38Z |

（原始现场 `probe/` 仍在被并行会话使用，未冻结；以上副本是权威证据。）

---

## 8. 升级适配性要求（用户明确提出，对修复会话的硬性交付要求）

DSH 会持续升级（本报告锚定 `0.2.2-rc.5`）。一次性改在安装目录里的补丁会随升级丢失/被覆盖。
不追求"永远自动更新"（不现实）；**修复必须以"随时可照着重做"的形式交付**：

1. **集成点按"符号/调用链"描述，不按行号**：说明每处修改挂在 harness 源码的哪个调用链上
   （如：工具执行 → 结果投递的函数链、tool_use/tool_result 配对构造点、后台任务注册与通知路由），
   并给出在**任意新版本中重新定位**这些点的方法（grep 哪些标识符 / 查哪个 package 的哪个导出），
   而不是只写"某文件第 N 行"。
2. **自包含模块 + 极薄胶水**：账本/去重/指纹实现为独立模块；每处胶水给出 before/after 代码块，
   胶水应少到升级后可人工核对。
3. **回归测试一键重跑**：把 §6 的验收断言做成脚本，升级后跑一遍——红了即说明修复被升级冲掉，
   照 runbook 重贴即可。
4. **版本锚定记录**：首次实施版本、已验证版本清单、每次升级后需人工核对的检查点清单。

一句话：**把修复做成"每次 DSH 升级后照着做 10 分钟"的手术手册（建议交付物命名 `FIX_RUNBOOK.md`），
而不是一次性的手术。**
