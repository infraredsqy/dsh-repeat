# dsh-thinking-pruner

一个极简的 DeepSeek Harness（DSH）实验插件：**只做一件事——在 `llm/stream` 结束帧上移除 `finish.replayState`，让下一轮请求不再把历史 `thinking` / `reasoning` 块发回给有兼容 bug 的网关。**

## 工作原理

- 当前轮次的思考（CoT）**保持开启**，模型照常推理、规划和调用工具；
- 本轮完整的 `reasoning` 文本**照常落盘和在 UI 中显示**；
- 下一轮拼装历史时，DSH 看到 `source.replayState === undefined`，会把历史消息降级为 `api: 'dsh-foreign'`，`pi-ai` 的 `transformMessages` 会自动丢弃历史 `thinking` 块，同时原样保留 `text`、`tool_use` 和 `tool_result`；
- 对 **`anthropic-messages`** 和 **`openai-completions`** 两条协议同时生效；
- 无工具注册、无系统提示词注入、无重放缓存，可与 `dsh-gateway-stabilizer` 并行加载（顺序无关）。

## 配置

```yaml
- insert:
    - id: dsh-thinking-pruner
      name: '@local/dsh-thinking-pruner'
      config:
        enabled: true
        onlyWithThinking: true # 仅当本轮包含 reasoning 块时才剥离 replayState
        providers: []          # 留空=全部；例如 ['my-gateway']
        models: []             # 留空=全部；支持 * 通配符
        log: true              # 每次剥离打印一条 info 日志
```

环境变量 `DTP_DISABLE=1` 可在启动时一键旁路插件（方便 A/B 对照）。

## 注意事项

- **不建议对 Anthropic Claude 原生端点开启**（Claude 交错思考需要保留 `thinking` 签名）。
- 部分要求同回合回传 `reasoning_content` 的模型/端点可能返回 400；遇到这种情况可通过 `providers` / `models` 收窄范围或设 `enabled: false` 关闭。

## 测试

```bash
node --test
```

## 许可

[MIT](./LICENSE) — Infrareds (`infraredsaw@gmail.com`)
