# DEPLOY — 部署与升级手册

`plugin/` 是零依赖、零构建的 DSH profile 插件 bundle；离线测试只依赖本机 node（`@deepseek-ai/*` 已 vendor 进 `node_modules/`）。全流程不依赖公网。

## 安装 / 卸载

- 安装：DSH 会话内 `plugin_manager` → `install_bundle`，target = 本仓 `plugin/` 的绝对路径；或 DSH UI：Plugins → Add plugin 选该目录
- 打包安装：`plugin/` 的 `npm pack` 产物经 CLI `dsh plugin --profile <name> add <tgz>` 安装（本地真 DSH 测试台即此路径）；挂载靠包内 `cordis.patch.yml`（`package.json` 的 `dsh.bundle.patch` 声明、`files` 清单随包分发）
- 停用：`set_plugin target=include:dsh-gateway-stabilizer enabled=false`（不必卸载）；卸载：`remove_bundle`
- 全部配置键与默认值见 **`plugin/lib/config.js`**

## 必配：避免 `repeat-tool-reminder` 误报 `turn_continue` / `turn_end`

启用残缺续走（默认 `fallbackContinue: true`）后，若 profile 同时装有 DSH 基础包的 `@deepseek-ai/dsh-repeat-tool-reminder`，请把 `turn_continue` 和 `turn_end` 都加入它的 `config.exclude`（长回合多段独立残缺或 `turn_end` 多轮收尾仍可能撞上重复提示默认阈值 `[3, 5, 8]`，注入误导性的重复调用警告）。

- **必须先读现有配置再整块回写**：DSH 的 `cordis.patch.yml` 对 `config` 做**浅层整块替换**，不是数组追加。安装 agent 或操作者必须先读取当前生效的 `repeat-tool-reminder` 配置，保留既有 `thresholds`、`exclude`、`restartCountAfter`、`argumentsPreviewChars`，仅向 `exclude` 追加 `turn_continue` 与 `turn_end`（若缺失字段再回落到当前 DSH 基础包默认值）：

  ```yaml
  - id: repeat-tool-reminder
    config:
      thresholds: [3, 5, 8] # 保留用户/base 现值
      exclude: [todo_write, team_task_update, update_goal, turn_continue, turn_end]
      restartCountAfter: [wait_agent, job_output, ask_user_question] # 保留现值
      argumentsPreviewChars: 500 # 保留现值
  ```

- **放 `exclude`，不要放 `restartCountAfter`**：`exclude` 对其他工具的重复链条完全透明；放 `restartCountAfter` 会把正常的 `read A → read A` 死循环计数也清零。
- **插件无法自动代劳**：bundle 层的 patch 不能读取或合并前序 bundle 的字段，因此由安装者（或负责安装的 agent）在用户 profile 的 `cordis.patch.yml` 里安全合并。修改后重启对应 profile 会话生效。

## 验证生效

`plugin_manager list_plugins` 找 `include:dsh-gateway-stabilizer`：`enabled:true` 且 `fiberPhase: active`；显示 `restart-required` 则重启该 profile 会话。**模块按进程加载一次：盘上有新版 ≠ 进程在跑新版**——重装/改动后必须重启再验证。

辅助核验：guard 的汇总与全部操作者行以 JSONL 追加 `~/.dsh/logs/dsh-gateway-stabilizer.log`（带时间戳；headless 无 logger exporter 时它是唯一落盘证据）——重启后文件出现新时间戳的 `active:` 汇总行即当前版在场。

## 设置页（web/desktop profile）

首次安装或升级（尤其是 `lib/client.js` 有变动）后**重装插件并重启一次 DSH**，设置里即出现「网关稳态仪」分区（3 组开关，见 `plugin/README.md`）。之后页面改动**双向即时生效**，无需重启 DSH；只有启动级环境变量 `DGS_DISABLE=1` 优先于页面（由挂载行的 `envLockDisable` 启动表达式带进页面，不要手改）。headless 等无设置服务的组合不受影响。

## 测试依赖：@deepseek-ai（vendored）

`tests/` 解析的 `@deepseek-ai/*` 已随库 vendor 进 `node_modules/`（git 跟踪实文件），clone 即可解析。仅当该目录缺失或需要与装机 DSH 版本对齐时，才重建符号链接：

```sh
mkdir -p node_modules
ln -sfn <DSH_INSTALL_DIR>/node_modules/@deepseek-ai node_modules/@deepseek-ai
```

## 升级循环（DSH 升级后，全程约 10 分钟）

1. 跑回归（命令见根 `REPRODUCE.md`，唯一测试入口）→ 绿 = 无需动作。
2. 红 = 按稳定锚文本在新版安装树重定位插件挂的 **9 个事件（共 11 个 `ctx.on` 钩子）**：

   ```sh
   NM="$DSH_INSTALL_DIR/node_modules/@deepseek-ai"   # 源码 checkout 则指到 packages 下同名包
   grep -rn "'tools/pre-execute'"    "$NM/dsh-tools/src/"
   grep -rn "'tools/execute'"        "$NM/dsh-tools/src/"
   grep -rn "'tools/post-execute'"   "$NM/dsh-tools/src/"
   grep -rn "'tools/result'"         "$NM/dsh-tools/src/"
   grep -rn "'agent/pre-step'"       "$NM/dsh-agent-loop/src/"
   grep -rn "'agent/turn-stopping'"  "$NM/dsh-agent-loop/src/"
   grep -rn "'agent/request-error'"  "$NM/dsh-agent-loop/src/"
   grep -rn "'llm/stream'"           "$NM/"
   ```

   （另有 `loader/volatile-update` 与 `dispose` 两个 Cordis 生命周期事件，以及 `systemPrompt.section` 服务。）
3. 钩子都在 → 插件无需改动；事件改名或决策契约变 → 改 `plugin/index.js` 对应缝，重跑至绿。
4. 运行态探针（每次重装/重启后，约 30 秒）：同参数 read 同一文件两次 → 第二次带 `[dsh-gateway-stabilizer] replayed:` 横幅且未重执行 = 重放路径在场；write 一个探针文件后对它发必失败的 edit → 错误带 `stale-write-suspected` = 失败写入提示路径在场。

## 内网边界（诚实清单）

- 回归、演示、插件运行全部本地自洽；npm 发布/拉取默认不可用也不需要。
- 若走内部 registry：`plugin/package.json` 改 name 为内部 scope、删 `"private": true`，publish 后用包名安装。
- 上游链路抖动本身不可本地重放——活体观察只能靠真实会话。
