# 复现手册（REPRODUCE）

本仓库是 DSH 稳定性插件 `@local/tool-ledger-guard` 的事故案卷 + 代码现场快照。
目标是：**clone 下来就能独立复跑全部验证、核对全部指纹**，不依赖作者机器上的任何私有状态。

## 0. 环境要求

- Node.js ≥ 18（仅在跑测试时需要；本仓开发机用的是 v24.18.0）
- 依赖已全部 vendor 进 `node_modules/`（@deepseek-ai/dsh-llm、dsh-session、schemastery、cordis 等 rc.3 真实包 + evidence_fork 数据），clone 即用，无需 npm install
- Windows / Linux / macOS 均可（测试是纯 node 脚本，无平台相关调用）

## 1. 复跑四套验证套件（期望全部通过）

```bash
node tests/regression.mjs          # 期望结尾: passed: 235  failed: 0  + ALL GREEN
node tests/pairing-safety.test.mjs # 期望结尾: 9 checks: 9 pass, 0 fail   (exit 0)
node tests/c41-pairing-safety.mjs  # 期望结尾: C41 pairing-safety: 9 assertions passed (exit 0)
node tests/hotfix-verify.test.mjs  # 期望结尾: 24 checks: 24 pass, 0 fail  (exit 0)
```

注意：`tests/` 里的脚本以相对路径 `../plugin/index.js` 导入被测插件，因此必须在仓库根目录下执行（或保持 tests/ 与 plugin/ 的相对位置不变）。

## 2. 核对指纹（防漂移/防篡改）

`MANIFEST.md` 记录入仓时每个文件的 md5。核对你的工作副本：

```bash
# Linux / macOS / WSL
find . -type f ! -name MANIFEST.md ! -path ./.git/\* -exec md5sum {} \; | sort -k2 > /tmp/now.txt
grep -v MANIFEST MANIFEST.md | sort -k2 > /tmp/ref.txt
diff /tmp/ref.txt /tmp/now.txt && echo FINGERPRINTS_MATCH
```

锚点指纹（v2.1.13 施工批次记录在案，应与 plugin/ 内容一致）：

| 对象 | 值 |
|---|---|
| plugin/index.js | md5 `0F468FC1…` / 2413 行 / 123587 字节 |
| plugin/package.json | md5 `2DE526D6…` / 1609 字节 / version 2.1.13 |
| 案卷 #281 落卷前基线 | 6CFECDAE / 302 行 |

（完整 32 位十六进制见 MANIFEST.md；上表截短仅为速查。）

## 3. v2.1.13 行为的单元级复现点

工单 A（回执永不并入 user 消息）与工单 B（固定头部每会话首现）的可观察行为，
在测试里有精确断言，逐条对应：

| 行为 | 测试 | 断言要点 |
|---|---|---|
| 悬空 tool_use 尾 + 无 tool 宿主 → 回执本轮跳过 | c41 T1、T5；pairing-safety Shape 1 | annex 返回**同一数组引用**（零注入） |
| 历史 user-only（配对安全）→ 独立尾追加，user 消息原样 | c41 T4；pairing-safety Shape 5 | 长度 +1，首元素引用不变，追加元素 === receipt.message |
| 存在安全宿主（tool 消息）→ 附着 tool 尾，不越过悬空 assistant | c41 T3 | 宿主 content +1 块，`out[4] === undefined` |
| 固定头部首现 | c41 T9 | 首次 `headerFull === true` 且含 TO RECOVER；`headerShown: true` 后变一行指引 |
| 全 covered 塌缩不算首现 | （builder 内 `headerFull: !headerShown && !allCovered`） | 回归套件 v2.1.6 节覆盖文案兼容 |

自己动手验证注入安全性（不跑测试也能手工复现）：

```bash
node -e "
import('./plugin/index.js').then(async (g) => {
  const receipt = g.buildSettlementReceipt([], [
    { seq: 0, type: 'tool/call', time: Date.now()-1000, data: { callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now()-900,  data: { message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'hello' }] } } },
  ]);
  const msgs = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'typed by human' }] }];
  const out = g.annexReceiptToMessages(msgs, receipt);
  console.log('len +1 =', out.length === msgs.length + 1);       // true：独立追加
  console.log('user untouched =', out[0] === msgs[0]);            // true：原消息引用不动
  console.log('receipt is own message =', out[1] === receipt.message);
})"
```

## 4. 「延迟一轮」现象（案卷主线）的复现边界

**诚实声明**：案卷主线记录的「工具结果延迟一轮可见」**不是**在任何机器上都能稳定重现的确定性 bug——
按 2026-12-16 只读调查（案卷 #281 C 轨）的结论，它是本机特定组合下的**守卫误报表观**：

- DSH 0.3.0-rc.2 的 `agent/pre-step` seam 中，`decision.messages` 只含本轮 inbox 认领项，
  不含完整历史（rc.5 时代则是完整出站数组）；
- 守卫 v2.1.0 以 `decision.messages` 为 diff 基准 → 在 rc.2 上每轮把「其实已经送达」的结算判为缺失
  → 回执高频出现，wedge 升级后携带 4KB 截断体 → 模型的结果主通道变成回执附件，
  表观即「当轮只见回执、下轮正文到」；
- 行为学证据：rc.2 的配对校验器每请求必跑却从未 throw → wire 实际健康，结果从未真丢。

因此：**可复现的是「守卫机制与测试」（第 1–3 节，确定性）；不可复现的是「病态现场」本身**（需要
本机 DSH rc.2 + 该插件 v2.1.12 及更早版本的组合）。若要在自己的 DSH 上观察类似现象，装 v2.1.12
插件 + rc.2 网关即可看到高频回执；装 v2.1.13 后回执退化为按需（missing 才出）且永不并入 user 消息。

## 5. 案卷阅读顺序建议

1. `docs/PHENOMENON.md` — 最初现象（2026-12-07 之前）
2. `case/WEDGE-CASE-20261207.md` — 主案卷 #1–#281（每批次 PRE/POST 指纹断言链，可逐条对照 git log）
3. `docs/GATEWAY-REPRO-RESOLVED.md` — 12-07 事故的网关复现与结论
4. `docs/WSD-WIRE-ANALYSIS.md` — wire 层配对算法解剖（FM1/FM2 失败模式）
5. 回到第 4 节 — 为什么「延迟一轮」最终定案为误报表观

## 6. 本仓库不含的内容（及原因）

- `wsd-probe.log`（57MB 探针原始日志）— 过大；关键摘录已进案卷
- `*.bak-*` 版本备份、`*.tgz` 归档、`v21x-apply.mjs` 补丁脚本 — 施工噪音，git 历史本身即是版本链
- DSH 上游源码 — 版权/体积原因不入仓；上游行为以案卷中的 文件:行号 引用为准


## 7. 解决方案层（本仓的两大工程产物）

事故的完整应对是两层防御，本仓各含其一代码：

| 层 | 产物 | 位置 | 作用 |
|---|---|---|---|
| Agent 层（检测+缓冲） | `@local/tool-ledger-guard` 插件 | `plugin/` | 同签名重放缓存、结算回执（settlement receipt）、配对安全注入（v2.1.13：永不并入 user 消息）、复读封顶、老化退场 |
| Wire 层（根治放大器） | `dsh-pairing-hotfix` skill | `skill/dsh-pairing-hotfix/` | 把 dsh-llm-deepseek 的 pending 校验器从 `throw LlmError` 改为合成占位 tool_result——根治「工具结果丢失→失明→自锁」放大器 |

skill 要点（`skill/dsh-pairing-hotfix/SKILL.md` + `scripts/apply-hotfix.mjs`）：
- **幂等**：内容锚点 + 自由变量断言 + 区域哈希 epoch 戳（反 ABA），重复执行安全
- **自动备份可回滚**：补丁前落 `.bak-*`，回滚即还原
- **适用场景**：DSH 经 npx 重装/升级后热补丁被冲掉（2026-12-16 实测发生过一次，见案卷 #281 C 轨）
- 复跑方式：`node skill/dsh-pairing-hotfix/scripts/apply-hotfix.mjs`（需要本机装有 DSH 的 dsh-llm-deepseek；详读 SKILL.md 后再用）

插件层的单元级行为复现见第 3 节；wire 层补丁的效果验证见 `docs/HOTFIX-REVIEW-VERDICT.md`
与 `tests/hotfix-verify.test.mjs`（24 项对抗性用例：占位合成、结果齐全零占位、尾部悬空、连续缺失、重复 id fail-loud、混合历史、守卫附注共存）。
