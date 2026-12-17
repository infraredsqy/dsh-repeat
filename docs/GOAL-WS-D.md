# GOAL-WS-D — DSH 修复线目标模板（重启后照此 create_goal）

> 维护：统筹对话 2026-12-08 13:4x。技术依据：WEDGE-EVIDENCE-20261208.md（70 行 / md5 CDED3A25）。
> 背景：goal 注册表为内存态，DSH 重启即清空；本文件为重启后重建目标的标准输入。

## 目标（根因修复）
定位并修复 DSH 组装层丢工具结果块（deriveMessages 路径）：
① 定义定位：调用点唯一 = dsh-agent-loop/lib/index.js:1091（文件 67548B）；定义不在 dsh/dsh-agent/dsh-agent-loop/dsh-llm-deepseek 四包 lib/*.js（已搜证）——继续全库搜索
② 插桩取证：守卫账本快照 vs 组装产物差集，抓现场（证据链「切入点」1-3；间歇扇动期好抓）
③ 锚点补丁修复 → 回归三套件 230/230 + 24/24 + 9/9 → 实盘楔死窗直接送达率验收 → 更新 dsh-pairing-hotfix skill

## 边界
- DSH 核心域；修复尽量落上游源码（npx 刷新会冲掉 lib 热补丁）
- 不改守卫插件域（tool-ledger-guard 归守卫线）

## 验收（统筹验收）
- 案卷署名记录：定义位置、丢块触发的具体代码行/条件、修复锚点、三套件计数、实盘观察窗数据

## 现状注记
- 楔死呈间歇扇动：12:23-13:31 持续（coveredByHotfix 兜底）→ 13:36 一度直接送达 → 复走回执。插桩窗口易抓。
