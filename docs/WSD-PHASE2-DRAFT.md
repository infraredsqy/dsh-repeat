# WSD-PHASE2-DRAFT — 二期任务2（根因补丁设计草案）+ 任务3（hotfix v1.2 占位符草案）
> WS-D 线 2026-12-08 16:15。工单：统筹 16:08（用户 16:04 批准立项，案卷 #242）。
> 纪律：两任务均为**设计草案**，不落运行包、不安装、不重启；任务2 实施前须统筹批准 + 三套件回归（230/230+24/24+9/9）门槛。

## 任务2：根因补丁设计草案

### 假设链（H1 快照陈旧 / 首送缺结果体）
- 机制候选：applySurfacePlan 的 append 分支（dsh-session L474）只 `nodes.push` **不 bump contentGeneration**；下游组装复用判定依赖代际比对：
  - dsh-agent-loop L550：`this.requestSurfaceGeneration = session.surface.contentGeneration`（请求起点快照）
  - L865：`startsSeries: startsRequestSeries || this.requestSurfaceGeneration !== this.session.surface.contentGeneration || ...`（复用/重启请求系列判定）
  - L1033：`const surfaceGeneration = session.surface.contentGeneration`（step 边界快照）
- 若 tool/result 以 append 提交（gen 不变）而下游在「gen 未变」分支复用旧组装 → 新结果体不入请求 → 模型失明（与守卫实测直达率 0% 吻合）。
- 观察窗数据（v1.3）：A1 derive-entry 仅 12 次 vs A5 commitPlan 6540——derive 每请求仅 1 次，**无法排除**「gen 未变→复用」路径；需 v1.4 的 A11/A12/A13/A17 实测判定。

### v1.4 判据（装机后）
- A12 `genCompare ... SAME` 紧随 `A14 append seq=X gen=G`（gen 与 append 前相同）→ H1 实锤：append 后下游判 SAME → 首送缺 seq=X。
- A17 derive-exit 的 derived 数若不含最新 commit seq → 直接首送缺失证据。

### 候选修法
- **A'（首选）：agent-loop 复用判定加 nodes.length 维度**——L865/L550/L1033 的比对从「仅 gen」改为「gen || nodes.length 变化」（append 不 bump gen 但必增 nodes.length；单包单点、语义局部、可回归）。改法草案：引入 `surfaceFingerprint(session) = session.surface.contentGeneration + ':' + session.surface.nodes.length` 三处快照/比对统一替换。
- A（备选）：applySurfacePlan append 分支加 `state.contentGeneration += 1`——语义最简但代价=每次 append 触发 deriveMessages 全量重建（derived=[] 重投影 O(n)），长会话性能劣化；且 gen 语义（文档注释「内容代际」）本来指 replace/project 内容改写，append 加 bump 属语义污染。**不推荐**，除非 A' 证据显示多消费方（非 agent-loop 独家）依赖 gen 检出 append。
- B（补充）：若 v1.4 显示丢失点不在复用判定而在别处（如守卫快照层），按 A17/A12 证据重定向。
- 实施门槛：三套件回归 230/230+24/24+9/9 全绿 + 实盘直达率验收；落点=上游源码修复（npx 刷新会冲 lib 补丁，须同步更新 dsh-pairing-hotfix skill 打包清单）。

### 待统筹批准点
1. 修法 A' vs A 的选择（建议待 v1.4 数据回填后终审；若需立即实施，A' 风险更小）。
2. fingerprint 引入是否触及 dsh 其他消费方（安装前需全库 grep requestSurfaceGeneration/surfaceGeneration 消费点清单——已在 A11/A13 锚点覆盖主要点）。

## 任务3：hotfix v1.2 占位符草案

### 现行（v1.1，运行中，dsh-llm-deepseek/lib/index.js L1762）
`[dsh-pairing-hotfix] tool result for {toolName} (call {id}) was lost in delivery. If you need its output, re-issue the call; otherwise continue.`

### v1.2 升级文案（单点改 _dshHotfixPlaceholder 工厂；注入点 L1772/L1775 不动）
```
[dsh-pairing-hotfix] tool result for {toolName} (call {id}) was lost in delivery. original_call_id: {id} >> outcome: placeholder
If you need its output, re-issue the call; otherwise continue.
```
- 保留：`[dsh-pairing-hotfix]` 独立前缀（不冒充当属）、`If you need its output, re-issue the call; otherwise continue.` 指引原文。
- 新增（WS-G 契约定稿 16:24）：`original_call_id: {id}`（**冒号后加空格**——守卫计数 needle 为空格形，无空格形会导致计数器对占位体失明）、`>> outcome: placeholder`（单一态，needs-reissue 不采纳；re-issue 指引保留正文不进标记值）。守卫侧正则相应为 `original_call_id: (\S+)\s+>> outcome: (\S+)`。
- 兼容性交叉核对：WS-G（守卫 §5）；升级须与守卫计数器灰度对齐后再装机（顺序：WS-G 确认 → 统筹合并重启窗口）。
- 实施载体：dsh-pairing-hotfix skill 升级 v1.2（幂等重打机制沿用：内容锚点+自由变量断言+区域哈希 epoch 戳；本草案文案作为 skill 的新内容锚点）。

## 交付状态
- 任务1：v1.4 脚案全绿（WSD-probe-patch-v14.js 9D07DB5D，T1 4锚+T2 3锚，manifest epoch 已产），待统筹批 --install。
- 任务2/3：本文件即草案，待统筹验收。批准后按「守卫确认→合并重启→数据回填→根因补丁终审」顺序执行。
