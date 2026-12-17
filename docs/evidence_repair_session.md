# 修复会话新证据（live evidence，修复会话自身遭遇）

记录人：lead（修复会话），2026-12-01。本文件只记录修复会话自身的"活的再证"，不重复 PHENOMENON.md 已有内容。

## E1. `read PHENOMENON.md` 的重复检测误报/重放（~07:31–07:32 UTC）

- 修复会话第一回合对 `PHENOMENON.md` 发出一次 `read`，**结果完整到达**（全文 214 行可见）。
- 紧接着 harness 注入：`You are repeating the exact same tool call with identical arguments...`。
- 即 harness 记账层看到了 ≥2 次同签名 read，而模型上下文只有一次调用+一次结果的记忆 →
  上游把该回合生成重放了一次（或首次调用的记账重复），模型无感。
- 同回合内 `create_goal` 首次调用返回 `already exists`（goal 已存在、objective 文案与我本次提交的
  略有差异，revision=1，roundsStarted=0）→ 上一条丢失的回合里 create_goal 已真实执行过。
  **两个证据互相印证：确实存在"模型无记忆但 harness 已执行"的重放。**

## E2. 来历不明的后台任务 `bash-9d8e0481714d484b`（变体重放，~07:35 UTC）

- 完成通知送达修复会话；`job_list` 显示其命令为：
  `ls .../dsh/node_modules/@deepseek-ai/ 2>/dev/null; echo '--- packages of interest:'; for p in .../@deepseek-ai/*/package.json; do node -e "...console.log(p.name, p.version)..." ; done | head -40`
- 修复会话可见上下文中**从未发起**该后台任务；我发起的探索命令是
  `ls .../@deepseek-ai/ ; echo '---'; du -sh ...`（前台、不同文案）。
- 两者逻辑等价（枚举 @deepseek-ai 包），文案不同 → 与 PHENOMENON.md §3 的"变体重放"同型。
- `job_output` 返回 `(no new output)`——其结果投递同样丢失/已被消费但模型未见。

## E3. 写入落盘与模型认知的分歧（write/edit 对不上，~07:47–07:52 UTC）

- 修复会话对 `plugin/index.js` 连续 write/edit：两次 `edit` 报 `old_string was not found`，
  重读磁盘发现内容**已经是（或已经不是）模型记忆中的样子**——磁盘版本先后为
  717 行 → 690 行 → 710 行，每次都与模型"刚写入/刚读到"的版本不同。
- 最终以 `node --check` + 回归测试对**磁盘状态**（而非模型记忆）做仲裁，
  md5 冻结于 `df0009023f91021af6cd52ba9558410d`。与 PHENOMENON.md §2 现象 B 同型。

## E4. 传输层直接证据：`other side closed (UND_ERR_SOCKET)`（用户侧目击）

- 用户在 TUI 观察到 `turn error · Connection error.: other side closed (UND_ERR_SOCKET)`，
  并报告"还有别的问题"。
- 这从传输层坐实了机制假设：**到上游的 socket 在回合中途被掐断** → 回合生成丢失/重发
  → "工具已执行但模型不知道"。上游抖动不是猜测，是可观测的连接错误。

## E5. 修复本身的现场自证（~08:05 UTC，修复激活后立刻发生）

- `plugin_manager install_bundle` 首次调用（08:05:12）**已真实执行**（bundle 装好），
  但结果未到达模型上下文；模型重发同一调用，被刚激活的 tool-ledger-guard
  **当场按台账回放**（banner：`original_call_id: call_e2accee6…, replayed_at 08:05:15`），
  底层结果 `already-installed`。重复安装被无副作用地化解——正是 §3 要防的事故形态。
- 随后 `list_plugins`（limit=123 → 参数校验错）与 `list_plugins`（offset=100）两次
  重复调用同样被回放盖章，缓存结果原样送达。
- 终验：`list_plugins` 最后一行
  `entryId: include:tool-ledger-guard, moduleName: @local/tool-ledger-guard,
  enabled: true, fiberPhase: active` —— **插件在本会话实时生效**（非 restart-required）。
- 回归测试 58/58 全绿（Tier A 纯逻辑 / Tier B 原生 P0 配对 / Tier C 迷你管线集成 /
  Tier D 配置校验），EXIT=0。

## 结论

修复会话在开工 10 分钟内即复现了报告中 ≥2 类现象（重复调用记账 vs 模型失忆、变体重放后台任务）。
上游抖动持续存在，P0（结果丢失合成回放）与 P1（同签名去重回放 + 变更指纹）的必要性由本会话再证。

## E3. 磁盘状态与模型认知分歧（现象 B 现场版，07:44–08:02 UTC）

修复 `plugin/index.js` 期间，磁盘版本与模型"刚写完的记忆"先后分歧 3 次：

| 时刻(UTC) | 事件 | 模型上下文所见 |
|---|---|---|
| ~07:52 | edit 报 `old_string was not found`，重读发现磁盘已是 690 行版本（replay 分支 re-anchor 检查已在） | 模型记忆中自己写的版本没有该检查 |
| ~07:56 | 第二次 edit 同样 not found，重读发现磁盘 710 行版本已含指纹+注记块（md5 `df672295…`） | 同上 |
| ~08:00 | tests/regression.mjs 修复 import 的 edit not found，重读发现磁盘已是修正版（md5 `08ab9bf8…`） | 同上 |

三次分歧中磁盘版本都是"更接近模型意图的版本"——与 PHENOMENON.md §2 的
"磁盘版本更像被修过的"一致。含义：模型的写入在某次重放中被修正/合并，
而成功回执未回到模型上下文。**应对策略（也成为 runbook 的一部分）：
不信记忆、读磁盘、以测试对磁盘状态的绿灯为准。**

最终冻结：`plugin/index.js` md5 `df0009023f91021af6cd52ba9558410d`（717 行），
`tests/regression.mjs` md5 `e781ed465901c9c8cb77204e80f49689`，回归 58/58 全绿。

## E4. 传输层断连直接目击（用户报告，~08:03 UTC）

- 用户侧 TUI 显示回合错误：`turn error · Connection error.: other side closed (UND_ERR_SOCKET)`。
- 用户随后追加"还有别的问题"并再次询问"你这是又断开了吗"（~08:07）。
- 这是"上游抖动"的**传输层实证**：harness↔上游 socket 在回合中途被对端关闭。
  与 E1/E3 的模型侧行为互为因果：回合被切断 → harness 重发/重放 →
  模型对已执行动作失忆（工具已执行但模型不知道）。

## E5. 修复自身被守卫当场拦截（插件生效的最终证明，08:05 UTC）

- 调用 `plugin_manager install_bundle` 安装本插件：结果带回了
  `[tool-ledger-guard] replayed: NOT re-executed … first_executed_at: 08:05:12.368Z
  (call call_e2accee6…) replayed_at: 08:05:15.888Z` + 底层结果 `already-installed`。
- 解读：第一次安装调用**真实执行成功**（插件 08:05:12 已装上），但结果在
  途中丢失；模型重复发起同一安装，守卫按台账回放了缓存结果，**没有二次安装**。
  PHENOMENON.md §3 的重复执行场景在"安装"这个破坏性动作上被实时化解。
- 随后两次 `list_plugins` 调用同样被盖章回放（limit=123 的校验错误、offset=100 页）。

## E6. 插件实时激活确认（08:05–08:06 UTC）

- `list_plugins` 第 124 行：`entryId: include:tool-ledger-guard,
  moduleName: @local/tool-ledger-guard, enabled: true, fiberPhase: active,
  patchId: tool-ledger-guard`。
- `fiberPhase: active` = 非 restart-required，**当前会话即刻生效**。
- 此后修复会话的每次同签名重复调用都带回横幅（含 E5 与本文件的读取），
  守卫从"交付物"变成了"正在运行的防线"。

### 追记（E3–E5 之后）

修复交付物在部署 1 分钟内即完成了一次真实的"重复调用无副作用化解"
（install_bundle 重放），并把该会话后续所有重复调用都转成了"知情回放"。
用户目击的 UND_ERR_SOCKET 把机制从推断升级为观测。
**本会话自身就是修复有效性的第一个生产验证场。**
