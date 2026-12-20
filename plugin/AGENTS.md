# plugin/ — @local/dsh-gateway-stabilizer 插件本体

> 本文件是路牌，≤15 行（硬上限）。

- `index.js` — 入口与装配：身份、重放横幅、`apply(ctx)`（10 个 `ctx.on` 缝）与公共导出面
- `lib/` — 纯函数子系统：Config、签名/指纹、卡片相似度、看门狗差集、守卫状态、`TURN_END` 协议、`turn_continue` 续走；`lib/client.js` 为免构建设置页客户端
- `package.json` — bundle 描述与版本真值
- `cordis.patch.yml` — bundle 挂载层：`dsh plugin add` 安装时装进 profile 的 insert 行
- `README.md` — 能力总览、操作者侧信号、设置页与开关（产品入口）
