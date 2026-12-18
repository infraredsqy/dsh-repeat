# 复现手册（REPRODUCE）

`@local/tool-ledger-guard` 的验证现场：clone 即可离线复跑全部测试，不依赖任何私有状态。

## 环境

- Node.js ≥ 18；依赖已 vendor 进 `node_modules/`，无需 `npm install`
- Windows / Linux / macOS 均可（纯 node 脚本）
- 测试以相对路径导入 `../plugin/index.js`，必须在仓库根目录执行

## 测试套件（期望全部通过）

```bash
node tests/regression.mjs            # 回归主套件，结尾 ALL GREEN
node tests/pairing-safety.test.mjs   # 配对安全：回执永不并入 user 消息
node tests/c41-pairing-safety.mjs    # C41 配对安全断言组
node tests/hotfix-verify.test.mjs    # hotfix 占位合成对抗性用例
node tests/declaration-lint.test.mjs # 宣告尾检查用例
node tests/session-legality.test.mjs # 会话合法性：真实 vendored DSH 校验/恢复/分叉不变量
node tests/fallback-continue.test.mjs # v3.3.0 残缺续走：三类残缺判定、回合预算、恢复工具与流式契约
```

本页是全仓唯一测试入口。`tests/` 其余脚本为一次性探针：`tests/debug-*.mjs` 调试、`tests/repro_demo.mjs` 病灶 A/B 演示、`tests/calibration_check.mjs` 相似度标定。

## 本地真 DSH 测试台（健康回合 A/B + 续走与恢复验收）

```bash
node tools/testbed/run.mjs --scenario healthy --json              # 健康回合 A/B（静默断言）
node tools/testbed/run.mjs --scenario swallow-tool-call --json    # 续走全链路（来源 B）
node tools/testbed/run.mjs --scenario swallow-turn-end --json     # 续走全链路（来源 A）
node tools/testbed/run.mjs --scenario continue-budget-exhausted --json  # 3 次 fallback 耗尽错误终止
node tools/testbed/run.mjs --scenario duplicate-calls-not-counted --json  # 重复业务调用不计数
```

真实 DSH（版本钉死）headless + 本地确定性假模型/假网关，从打包产物安装插件做启用/停用（`TLG_DISABLE=1`）A/B；需要真实 DSH 全局安装与 pnpm，其余完全隔离（独立 DSH home、profile、用户目录与工作目录，只连 127.0.0.1）。续走场景覆盖：两条残缺来源全链路（合成 `turn_continue` → DSH 执行 → 结果回模型 → 下一请求）、第 3 次 fallback 耗尽错误终止、正常收口与重复业务调用零注入，以及含合成调用会话的重启（装载校验）/恢复（`--session-id` 真实恢复 leg + 中断闭合校验）/分叉（真实 buildForkSeed + 子会话校验）。运行产物默认落仓库 `.tmp/testbed/`，不进版本库。场景清单、实测基线与结构化读数说明见 `tools/testbed/README.md`。

## 手工验证回执不进模型上下文（不跑测试也能复现）

```bash
node -e "
import('./plugin/index.js').then(async (g) => {
  const receipt = g.buildSettlementReceipt([], [
    { seq: 0, type: 'tool/call', time: Date.now()-1000, data: { callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now()-900,  data: { message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'hello' }] } } },
  ]);
  const msgs = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'typed by human' }] }];
  const out = g.annexReceiptToMessages(msgs, receipt);
  console.log('len +1 =', out.length === msgs.length + 1);        // true：独立追加
  console.log('user untouched =', out[0] === msgs[0]);            // true：原消息引用不动
  console.log('receipt is own message =', out[1] === receipt.message);
})"
```

三行输出均为 true = 回执独立追加、user 消息原样不动。该检查钉的是纯构建器契约：回执数据结构仅存于操作者侧（日志与监控之用），不进模型上下文。

## 可复现边界（诚实声明）

「工具结果延迟一轮可见」这一历史现场记录，按 12-16 只读调查的定论属于守卫误报的表观：守卫早期版本以「本步新准入批次」为 diff 基准，历史上已送达的结果被误判缺失，回执高频出现，表观即「当轮只见回执、下轮正文到」；wire 配对校验器每请求必跑却从未 throw，结果从未真丢。可复现的部分是守卫机制与测试（上面几节，确定性）；「病态现场」本身需要旧版组合（rc.2 网关 + v2.1.12 及更早插件）才能观察。调查原文只在 Git 历史里；当前设计口径见 `docs/CLEAN-VIEW-WATCHDOG.md`。

## 两大工程产物

| 层 | 产物 | 位置 |
|---|---|---|
| Agent 层（检测+缓冲） | 插件：操作者侧缺口看门狗、同签名重放缓存、宣告尾检查、TURN_END 协议 | `plugin/` |
| Wire 层（根治放大器） | skill：pending 校验 throw → 合成占位 tool_result | `skill/dsh-pairing-hotfix/` |

历史调查与过程记录只在 Git 历史里，正文不再保留。
