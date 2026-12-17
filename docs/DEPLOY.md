# DEPLOY — 新 agent / 新机器部署手册（内网自洽）

> 给"只拿到本 workspace（可能经 SSH）+ 一台装了 DSH 的机器"的执行者。
> 全流程**不依赖公网**：文档是本地 markdown，测试只依赖本机 DSH 安装树和 node，
> 插件 bundle 无 npm 依赖、无构建步骤。
> 上游报告见 `PHENOMENON.md`、`PHENOMENON_2_ASK_ANSWER_LOST.md`；修复原理见 `FIX_RUNBOOK.md`；本页只讲"怎么部署和验证"。

## 0. 这个包是什么（30 秒）

`plugin/` 是一个 DSH profile 级插件 `@local/tool-ledger-guard`（**当前版本 v2.0.0**）：
对连续同签名工具调用回放缓存结果（不重执行）；**v2.0.0 起** read 类工具（read/grep/glob）
同签名调用在 5 分钟窗口内**即使中间隔了别的调用也直接回放**（A-B-A 形态，写类/shell 硬排除
在外）；另做机制级**结算回执**——每次模型生成前对账"会话事件流 vs 模型可见前缀"，已结算但
前缀缺失的调用/用户插话以持久回执点名（`receiptCheck: annotate` 默认开；回放层先愈合的
缺失不会触发——回执只点名"连前缀都丢了"的更深缺口）；加上既有能力：
给变更类结果盖文件指纹、抑制未获回应的重复用户卡片、已答卡片被变体重问时回放用户原答案
（选项标签模糊映射到新卡）、对疑似丢失轮次旧写入导致的失败编辑盖回读提示（stale-write hint）、
注记近重复破坏性命令、连续回放仍重复时升级 re-anchor 提示。
它**不修改 DSH 本体**，装在 profile 里，DSH 升级不影响它。

## 1. 同一台机器（SSH 进本机，推荐路径）

前置：本机已装 DSH（`$DSH_INSTALL_DIR` 存在，通常
`/usr/local/lib/node_modules/@deepseek-ai/dsh`）、有 `node`、对
`/wh-barn2/zhaohan.xue/data/dsh_repeat` 有读权限（已修为 644/755，任意用户可读）。

```sh
cd /wh-barn2/zhaohan.xue/data/dsh_repeat

# ① 验证文档与证据（纯阅读，无任何执行）
ls FIX_RUNBOOK.md PHENOMENON.md PHENOMENON_2_ASK_ANSWER_LOST.md evidence_repair_session.md md5_manifest.v120.txt

# ② 校验交付物完整性（对照现行清单；三条命令均在 workspace 根运行）
md5sum -c md5_manifest.v120.txt                         # 15 项：文档 + plugin/ + tests/ + evidence_fork 关键件 + 本手册
md5sum -c evidence_fork/md5_manifest.v120.txt           # 6 项：插件与回归核心（钉现行值，随版本更新）
md5sum -c evidence_fork/md5_manifest.fork_evidence.txt  # 6 项：现象 2 冻结证据（永不改动）
# 任一行 FAILED：该文件与清单不符 → 以 FIX_RUNBOOK §5 重新定位/复核，勿盲目信任
# 注意：evidence_fork/ 里 plugin_index_v1_freeze.js 是 v1.0.0 冻结件（仅供考古），
# 不在以上任何清单的校验范围——以根目录清单为准。

# ③ 重建测试用符号链接（如不存在；同一台机且是我装的则已存在）
mkdir -p node_modules
ln -sfn /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai node_modules/@deepseek-ai
# 源码 checkout 部署的机器改为指向 checkout 的 packages 下同名 scope 目录

# ④ 跑回归（~25 秒，无需网络）
node tests/regression.mjs        # 期待: passed: 181 failed: 0, ALL GREEN（v2.0.0 起；旧版为 131）

# ⑤ 看问题复现（可选，~1 秒）
node tests/repro_demo.mjs        # A/B：无守卫双重执行 vs 有守卫回放+指纹
```

**安装插件**（需要在 DSH 会话内执行，普通 shell 没有 plugin_manager 工具）：

- 让任意 DSH 会话（比如你就是）调用 `plugin_manager`：
  `install_bundle`，`target = /wh-barn2/zhaohan.xue/data/dsh_repeat/plugin`；
- 或 DSH UI：**Plugins → Add plugin** 选该目录；
- 无 UI/工具时：任何已启用 plugin_manager 的会话都能代为执行（该操作无需公网，
  bundle 零依赖，不访问 registry）。
- **若返回 `already-installed`**：本机已按 `link:` 依赖挂载本目录（常见于本机重装/
  复核场景）——这不是错误，盘面已是最新；按 `nextStep` 提示先 `remove_bundle` 再装
  亦可，但通常只需直接验证生效 + 重启。装完 `cordis.patch.yml` 有改动时必须重装
  （该文件随 bundle 生效）；手改它时**切勿出现重复的映射键**（YAML fail-loud，
  重复键会导致安装被拒并回滚）。

**验证生效**：`plugin_manager list_plugins` 找
`include:tool-ledger-guard … enabled:true … fiberPhase: active`；
`restart-required` 则重启该 profile 的会话。**插件模块按进程加载一次**：
盘上有新版 ≠ 进程在跑新版——重装/改动后必须重启，再按下面对照版本探针验证。

## 2. 内网另一台机器（新机器路径）

前置：目标机已装 DSH（npm 全局或源码 checkout），且有本目录的拷贝
（scp/rsync 整个 `dsh_repeat/`；**注意**：`node_modules/@deepseek-ai` 是符号链接，
跨机拷贝会失效——按下面第 ③ 步重建即可，无需保留）。

1. 同 §1 的 ①②④⑤（符号链接目标路径按目标机的 `DSH_INSTALL_DIR` 调整）；
2. 同 §1 安装插件（plugin_manager / UI）；
3. 验证生效 + 实时冒烟（在目标机任一会话）：
   - **P1a 连续链**：同参数 `read` 同一文件两次 → 第二次带 `[tool-ledger-guard] replayed:` 横幅且未重复执行；
   - **v2.0.0 窗口路径**：`read` 文件 A → `read` 文件 B（断链）→ 再同参 `read` A →
     第三次**仍带横幅且未重执行** = v2.0.0 在场（旧版此处无横幅、真实重读）。
     判据：横幅 `original_call_id` 指向第一次读 A 的调用。

## 3. 自洽性边界（诚实清单）

| 事项 | 是否自洽 | 说明 |
|---|---|---|
| 阅读 docs/证据/md5 清单 | ✅ | 全部本地 markdown；SSH 只需读权限（已开 644） |
| 回归/演示测试 | ✅ | 只依赖本机 node + 本机 DSH 安装树（符号链接） |
| 插件运行 | ✅ | bundle 零依赖、零构建；import 的 `@deepseek-ai/*` 从 DSH 安装树解析 |
| 插件安装 | ✅* | plugin_manager 走本地链接；*若某部署强制访问 registry，见 §4 的离线替代 |
| npm 发布/拉取 | ❌ 内网默认不可 | 不依赖它；若你们有内部 registry，见 §4 |
| 上游抖动本身的复现 | ❌ 不可本地重放 | 传输层故障；只能真实会话活体观察（插件会当场盖章，见 evidence E5/E6） |

## 4. 若要走内部 npm registry（可选，非必需）

当前包名 `@local/tool-ledger-guard`（`private: true`）是本地安装形态。
若你们有内部 registry：

1. `plugin/package.json`：`name` 改为内部 scope（如 `@your-org/tool-ledger-guard`）、
   删 `"private": true`；
2. `plugin/cordis.patch.yml`：`name:` 同步改；
3. `npm publish --registry=<内部 registry>`；
4. 其他机器：`plugin_manager install_bundle` 的 `target` 直接给包名；
5. **注意**：改名后 workspace 副本与本机已装的 `@local/` 行不再同名——要么本机也
   remove_bundle + 按新名重装，要么只在其他机器用新名。改完跑
   `node tests/regression.mjs`（测试 import 的是磁盘 `plugin/index.js`，与包名无关，应仍全绿）。

## 5. 升级循环（每台装了插件的机器，DSH 升级后）

`node tests/regression.mjs` → 绿=无事（把版本号记入 FIX_RUNBOOK §1/§7 表）；
红=按 FIX_RUNBOOK §5 符号重定位 + §7 核对清单处理。全程 ≈10 分钟。

## 6. 一页速查

```
读文档      → FIX_RUNBOOK.md（原理） / 本文件（部署）
验完整性    → md5sum -c md5_manifest.v120.txt
跑回归      → node tests/regression.mjs          # 181 断言（v2.0.0）
看复现      → node tests/repro_demo.mjs          # A/B 病灶 vs 修复
装插件      → plugin_manager install_bundle target=<…>/dsh_repeat/plugin
              （already-installed = 已按 link: 挂载，验证生效即可）
验生效      → plugin_manager list_plugins → include:tool-ledger-guard, active
实时冒烟    → 同参数 read 两次 → 第二次带 replayed 横幅（P1a）
              read A → read B → 再 read A → 第三次仍带横幅（v2.0.0 窗口路径）
升级后      → 跑回归 → 红则照 FIX_RUNBOOK §5–§7
```
