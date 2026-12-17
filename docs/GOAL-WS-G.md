# GOAL-WS-G — 守卫线目标模板（重启后照此 create_goal）

> 维护：统筹对话 2026-12-08 13:4x。裁决依据见案卷「12-08 13:45 统筹裁决 #1」节。
> 背景：goal 注册表为内存态，DSH 重启即清空；本文件为重启后重建目标的标准输入。

## 目标（v2.1.8）
实施 tool-ledger-guard v2.1.8：①回执条目升级计数 ≥N（N=3，可按回归调优）后老化退出，不再跨回执重渲染；②answeredReplayBanner 残留复查（v2.1.7 已瘦身主体，查存量 banner-stamped 正文是否仍占预算）。

## 边界（守卫设计锁不可破坏）
- 改动一律走锚点补丁脚本：备份 + node --check + 全量回归（regression 230/230 + hotfix-verify 24/24 + pairing-safety 9/9）
- 配对安全：回执永不插入 assistant(tool_use) 与 tool_result 之间
- 案卷 append-only：每次落地署名 + 时间 + 写后计数/指纹验证

## 验收（统筹验收）
- 案卷追加 v2.1.8 落地记录：版本指纹（index.js/package.json md5）+ 锚点命中数 + 三套件计数
- 实盘：统筹侧观测「同一回执条目跨 goal 轮重渲染次数 ≤N」

## 完成后
- 案卷署名报告 → 等统筹重启指令（一次重启合并激活，不单独重启）
