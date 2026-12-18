# dsh-repeat

DSH 稳定性插件 `@local/tool-ledger-guard` 及其事故案卷、复现测试的维护仓库。

## 内容

| 路径 | 说明 |
|---|---|
| `plugin/` | 插件本体与安装描述 |
| `tests/` | 四套可离线运行的回归与对抗性测试 |
| `docs/` | 设计、调查与交付文档。当前方向见 `docs/CLEAN-VIEW-WATCHDOG.md` |
| `case/` | 主案卷与 2026-12-16 的证据包（`case/evidence-2026-12-16/`） |
| `evidence_fork/` | 事故期的原始会话与校验数据 |
| `skill/dsh-pairing-hotfix/` | wire 层配对校验补丁 |
| `REPRODUCE.md` | 环境要求、测试命令、阅读顺序与复现边界 |

## 测试

在仓库根目录运行：

```bash
node tests/regression.mjs
node tests/pairing-safety.test.mjs
node tests/c41-pairing-safety.mjs
node tests/hotfix-verify.test.mjs
```

完整说明与预期输出见 `REPRODUCE.md`。

## 事故材料

- 主案卷：`case/WEDGE-CASE-20261207.md`
- 12-16 原始证据：`case/evidence-2026-12-16/README.md`
- 当前设计方向：`docs/CLEAN-VIEW-WATCHDOG.md`
