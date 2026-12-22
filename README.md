# @local/dsh-wire-sanitizer

极简、零外部依赖的本地透明 HTTP 代理（既可作为 **DSH 插件** 随 DSH 启停，也可作为 **独立 CLI** 单独跑）。

**只做一件事**：在请求发出到上游网关之前，把历史中带工具调用的 `assistant` 消息清洗成纯净的 `tool_use`-only（无 `thinking`、无 `redacted_thinking`、无 `text`），同时可选地把历史 `has-text` `turn_continue` 规整回 `assistant[text] + user[reminder]`。

- **零 DSH 侵入**：不碰 `llm/stream`、不绕开 `prepared`、不改 `node_modules`。
- **零 UX 损耗**：流式输出、UI 展示、会话日志、`TTFT` 与会话可复现性 **100% 原装保留**。
- **双协议通吃**：同时支持 Anthropic `/messages` 与 OpenAI `/chat/completions`。
- **零缓冲 SSE 透传**：响应逐块直传；客户端断开时自动销毁上游请求。
- **默认安全日志**：只打印块数和字节数摘要，绝不打印请求头、API Key 或消息正文。

---

## 快速使用

### 方式 1：独立 CLI（适合先做 10 分钟实弹验证）

```bash
node cli.js --upstream https://your-gateway.example.com --port 18789
```

健康检查：

```bash
curl http://127.0.0.1:18789/__dws/health
```

把 DSH 里对应 provider 的 `baseURL` 指向 `http://127.0.0.1:18789`（如果原 `baseURL` 带前缀，例如 `https://gw.example.com/api`，就填 `--upstream https://gw.example.com/api`）。

### 方式 2：作为 DSH 插件（跟随 DSH 启停，零后台守护进程）

1. 将本仓库安装/链接到 DSH profile 的 `node_modules/@local/dsh-wire-sanitizer`，并在 `cordis.patch.yml` 中启用（可参考根目录的 `cordis.patch.yml`）。
2. 配置 `upstream`（或环境变量 `DWS_UPSTREAM`）：

```yaml
- insert:
    - id: dsh-wire-sanitizer
      name: '@local/dsh-wire-sanitizer'
      config:
        enabled: true
        upstream: 'https://your-gateway.example.com'
        host: '127.0.0.1'
        port: 18789
        stripThinking: true
        stripTextWithTools: true
        normalizeTurnContinue: true
        emptyOpenAiContent: 'null'
        emptyReasoningContent: false
        log: true
```

3. 把受影响的 provider 的 `baseURL` 改为 `http://127.0.0.1:18789`（正常/健康的 provider 保持直连即可）。
4. 应急旁路：设置环境变量 `DWS_DISABLE=1` 启动即可关闭插件。

---

## 配置项

| 键 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `upstream` | `''` | 上游真实网关 URL（也支持 `DWS_UPSTREAM`） |
| `host` | `'127.0.0.1'` | 本地监听地址（默认仅 loopback） |
| `port` | `18789` | 本地监听端口（`0` 表示随机端口） |
| `stripThinking` | `true` | 剥离历史工具调用步的 `thinking` / `redacted_thinking` / `reasoning*` |
| `stripTextWithTools` | `true` | 剥离历史工具调用步的 `text` / `content`，只保留工具调用 |
| `normalizeTurnContinue` | `true` | 把历史中“非空正文 + 单个 `turn_continue`”规整为 `assistant[text] + user[reminder]`，并自动合并相邻 `user` 消息 |
| `emptyOpenAiContent` | `'null'` | OpenAI 剥离 `content` 后的占位：`'null'` 或 `'empty'`（`""`） |
| `emptyReasoningContent` | `false` | OpenAI 剥离后是否强制补 `reasoning_content: ""`（仅严格 DeepSeek 兼容端点需要） |
| `log` | `true` | 每次改写输出一行脱敏摘要（仅计数和字节数） |

---

## 注意事项与边界

- **`baseURL` 与 `compat` 自动推导**：`pi-ai` 会按 `baseURL` 字符串自动推导部分 `compat` 默认值（如公网域名 `api.openai.com`、`openrouter.ai`、`deepseek.com` 等）。改指 `127.0.0.1` 后，若原端点依赖域名自动推导，请在 provider 配置里显式钉住对应的 `compat` 标志。
- **内网证书 / 企业代理**：Node 原生支持 `NODE_EXTRA_CA_CERTS` 加载企业根证书；本包零外部依赖，不包含 `HTTP_PROXY` / `HTTPS_PROXY` 隧道代理实现。
- **不要用于直连原生严格 Anthropic `manualThinking` 端点**：严格端点要求开放工具回合最后一条 `assistant` 保留 `thinking` 块。只把出问题的网关路由指向本代理即可。
- **能力边界**：只处理**发往网关的历史请求体**（`R-` / `RT` / `-T` 及历史 `has-text` `turn_continue`）；不能修复网关在**实时响应流**中吞块、断流，也无法替模型补写 `<<<TURN_END>>>`。

---

## 测试

```bash
npm test
```

## License

MIT © 2026 Infrareds (`infraredsaw@gmail.com`)
