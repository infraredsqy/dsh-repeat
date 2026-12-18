# plugin/ — @local/tool-ledger-guard 插件本体

> 本文件是路牌，≤15 行（硬上限）。

- `index.js` — 全部实现：纯函数导出（测试用）+ `apply(ctx)`（缝注册与装配）
- `package.json` — bundle 描述与版本真值
- `cordis.patch.yml` — bundle 挂载层：`dsh plugin add` 安装时装进 profile 的 insert 行
- `README.md` — 能力总览、操作者侧信号、配置与开关（产品入口）
