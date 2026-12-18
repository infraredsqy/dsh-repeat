# testbed — 本地真 DSH 测试台（健康回合 A/B）

真实 DSH（版本钉死，不符即明确失败）headless 跑一个健康工具回合：模型与网关
替换为本目录的确定性假模型（固定 seed、零抖动、只监听回环地址），插件从
`npm pack` 打包产物经 `dsh plugin add` 安装（真实安装路径，不挂源码目录）。

## 运行

```bash
node tools/testbed/run.mjs --scenario healthy --json
```

- 唯一入口；退出码 0 = 测试台自身运行成功（版本通过、两臂安装与回合完成、
  产物齐全）。A/B 观察差异是结构化数据，不影响退出码。
- `--arms enabled,disabled` 选择臂（默认即这两臂；`prefix` 为可选阳性对照臂，
  配合 `--plugin-tgz <旧版打包产物>` 安装指定 tgz）。
- `--out <dir>` 指定运行产物根目录；默认仓库 `.tmp/testbed/<时间戳>-healthy/`，
  不进版本库。正式验证请把 `--out` 指到节点 `temp/`。
- `--dsh <dir>` 覆盖 DSH 安装位置（默认本机全局安装）；`--timeout-ms` 为单臂
  headless 安全上限（卡死即 kill 并记录超时）。

## 每臂发生什么

1. 起假模型（端口 0 = 回环随机口，`--json` 汇总里报实际端口）。
2. 生成隔离目录：独立 `DSH_HOME`、独立 profile `testbed`（克隆随版 headless
   模板包结构，patch 层只指向 127.0.0.1 假模型）、独立 headless 工作目录、
   独立 `USERPROFILE`/`HOME` 重定向（插件 stream 日志 `~/.dsh/logs/...` 落进
   臂内）；pnpm store 不落真实用户 profile（由 dsh 包操作的沙箱管理）。
3. `dsh plugin --profile testbed add <tgz>` 安装插件，并断言依赖、bundle 列表
   与 patch insert 行都真的写进了 profile（防假通过）。
4. `dsh --profile testbed --json "<task>"` 跑健康回合：step 0 假模型发一次
   `read` 调用（file 参数钉死臂内 fixture 白名单），step 1 收到工具结果后
   收尾——真实工具调用与结果闭环。
5. 采集：DSH 发出的每个模型请求体、最终模型可见请求、headless NDJSON 事件与
   stderr、DSH 会话记录 JSONL、插件观测日志、退出码；随后分析注入差异与会话
   证据（工具结果已结算且最终请求可见 ⇒ 「结果缺失」回执即假警）。

## A/B 口径

两臂除 env `TLG_DISABLE=1`（插件 v2.3.0 自带总开关，`apply()` 变 no-op）外
逐字节一致。选它而非卸载插件：安装与挂载保持完全相同，唯一变量是守卫本体。
隔离核查：真实 home 高危落点（真实 profile 文件、插件 stream 日志）运行前后
各记 exists/size/mtimeMs 快照，任何变化即报 `isolation breaches`。

## 结构化读数（summary.json / --json）

至少包含：DSH 版本、每臂 headless 退出与 `final.reason`、最终模型可见请求里
的看门狗回执/其他插件注入差异、会话证据判定、真实 home 是否改动、各臂与总
墙钟耗时，以及 `plugin.installedVersion`——从安装后各臂 profile
`node_modules/@local/tool-ledger-guard/package.json` 回读的实际产物版本
（`--plugin-tgz` 模式下仓库 `package.json` 仅作参考，放 `plugin.repoReference`）。
判定完成判定时看 `arms.*.analysis.receiptInFinalRequest`、
`arms.*.analysis.sessionProof.verdict` 与 `isolation.verdict`。
