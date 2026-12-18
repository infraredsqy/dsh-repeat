#!/usr/bin/env node
/**
 * fake-model — testbed 确定性假模型（OpenAI 兼容 SSE，零依赖，仅监听回环地址）。
 *
 * 场景 healthy：step 0 发一次 `read` 工具调用（参数按请求里的 tools schema
 * 反推，file 类参数钉死到 --fixture 白名单），step >= 1 收到工具结果后收尾，
 * 输出固定文本。输出内容、id、chunk 切分全部由 --seed 决定，无随机抖动、
 * 无固定延时——同一 seed 逐字节复现。
 *
 * 每个请求体原样落盘 --out/req-NNN-request.json，并在 requests.jsonl 追加一行
 * 摘要：这就是「DSH 发出的模型可见请求」的采集点。
 *
 * 线格式与 junk-lab 的 junk-model.mjs 同构（SSE chat.completion.chunk +
 * [DONE]），那是本机对真实 DSH llm-pi-ai 验证过的形状。
 *
 * 用法：node fake-model.mjs --port 0 --out <dir> --fixture <abs> [--seed N]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const FILE_ARG = /^(file_?path|path|filename|file)$/i;
const CHUNK_CHARS = 32;

function argOf(name, property, fixture) {
  if (FILE_ARG.test(name)) return fixture;
  const type = property?.type;
  if (type === 'number' || type === 'integer') return 0;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  if (type === 'object') return {};
  return '';
}

/** 按请求里的 schema 组参数：required 全填，已知 file 名的选填项也填。 */
function buildToolArgs(schema, fixture) {
  const params = schema?.parameters ?? {};
  const properties = params.properties ?? {};
  const required = Array.isArray(params.required) ? params.required : [];
  const keys = new Set(required);
  for (const key of Object.keys(properties)) if (FILE_ARG.test(key)) keys.add(key);
  const args = {};
  for (const key of keys) args[key] = argOf(key, properties[key], fixture);
  return args;
}

/** 白名单：file 类参数只能是 fixture，模型（或适配层）改写即记越界。 */
function enforceWhitelist(args, fixture) {
  const violations = [];
  for (const [key, value] of Object.entries(args)) {
    if (FILE_ARG.test(key) && value !== fixture) violations.push({ key, value: String(value).slice(0, 120) });
  }
  return violations;
}

function pickReadTool(tools) {
  const fns = (tools ?? []).map((t) => t?.function ?? t).filter((f) => f && typeof f.name === 'string');
  return (
    fns.find((f) => f.name === 'read') ??
    fns.find((f) => /^(fs_)?read$/i.test(f.name)) ??
    fns.find((f) => {
      const required = f.parameters?.required ?? [];
      return required.some((k) => FILE_ARG.test(k));
    })
  );
}

function frame(id, model, delta, finishReason = null, usage) {
  const payload = {
    id,
    object: 'chat.completion.chunk',
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunksOf(text, size = CHUNK_CHARS) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function readBody(req, limitBytes = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('request body over limit'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
}

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

const OUT_DIR = path.resolve(flag('--out', '.'));
const FIXTURE = path.resolve(flag('--fixture', ''));
const SEED = Number.parseInt(flag('--seed', '20261218'), 10) >>> 0;
const PORT = Number.parseInt(flag('--port', '0'), 10);
fs.mkdirSync(OUT_DIR, { recursive: true });

let requestCounter = 0;

async function handleCompletion(req, res, body) {
  const n = ++requestCounter;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : 'testbed-1';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const step = messages.filter((m) => m?.role === 'assistant').length;
  const id = `chatcmpl-testbed-${SEED}-${step}`;

  fs.writeFileSync(path.join(OUT_DIR, `req-${String(n).padStart(3, '0')}-request.json`), JSON.stringify(body, null, 2));

  // 会话标题生成请求：无 tools、system 提示要求生成标题——回固定标题，不进场景脚本。
  const isTitleRequest = (body.tools ?? []).length === 0
    && messages.some((m) => m?.role === 'system' && typeof m.content === 'string' && m.content.includes('title'));

  const tool = pickReadTool(body.tools);
  const wantsTool = !isTitleRequest && step === 0;
  if (wantsTool && !tool) {
    fs.appendFileSync(path.join(OUT_DIR, 'requests.jsonl'), JSON.stringify({ n, step, kind: 'agent', error: 'no read-like tool in request tools' }) + '\n');
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'fake-model: scenario healthy needs a read-like tool in the request tools', type: 'fake_model_tool_missing' } }));
    return;
  }

  let argsJson = '';
  let toolName = null;
  if (isTitleRequest) {
    fs.appendFileSync(path.join(OUT_DIR, 'requests.jsonl'), JSON.stringify({ n, step, kind: 'title', capturedAt: new Date().toISOString() }) + '\n');
  } else if (wantsTool) {
    toolName = tool.name;
    const args = buildToolArgs(tool, FIXTURE);
    const violations = enforceWhitelist(args, FIXTURE);
    argsJson = JSON.stringify(args);
    fs.appendFileSync(
      path.join(OUT_DIR, 'requests.jsonl'),
      JSON.stringify({
        n,
        step,
        kind: 'agent',
        event: 'tool-call',
        tool: toolName,
        argumentBytes: argsJson.length,
        whitelistViolations: violations,
        capturedAt: new Date().toISOString(),
      }) + '\n',
    );
    if (violations.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `fake-model: whitelist violation ${JSON.stringify(violations)}`, type: 'fake_model_whitelist' } }));
      return;
    }
  } else {
    fs.appendFileSync(path.join(OUT_DIR, 'requests.jsonl'), JSON.stringify({ n, step, kind: 'agent', event: 'final-answer', capturedAt: new Date().toISOString() }) + '\n');
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Testbed-Seed': String(SEED),
    'X-Testbed-Step': String(step),
  });
  res.flushHeaders?.();

  const usageOf = (contentChars) => {
    const promptChars = messages.reduce((sum, m) => sum + messageText(m).length, 0);
    return {
      prompt_tokens: Math.ceil(promptChars / 4),
      completion_tokens: Math.ceil(contentChars / 4),
      total_tokens: Math.ceil((promptChars + contentChars) / 4),
    };
  };

  let contentChars = 0;
  if (isTitleRequest) {
    const text = 'Testbed Healthy Round';
    for (const chunk of chunksOf(text)) {
      contentChars += chunk.length;
      res.write(frame(`chatcmpl-testbed-${SEED}-title`, model, { content: chunk }));
    }
    res.write(frame(`chatcmpl-testbed-${SEED}-title`, model, {}, 'stop', usageOf(contentChars)));
  } else if (wantsTool) {
    res.write(frame(id, model, {
      tool_calls: [{ index: 0, id: `call_testbed_${SEED}_${step}`, type: 'function', function: { name: toolName, arguments: '' } }],
    }));
    for (const chunk of chunksOf(argsJson)) {
      contentChars += chunk.length;
      res.write(frame(id, model, { tool_calls: [{ index: 0, function: { arguments: chunk } }] }));
    }
    res.write(frame(id, model, {}, 'tool_calls', usageOf(contentChars)));
  } else {
    let fixtureBytes = 0;
    try {
      fixtureBytes = fs.statSync(FIXTURE).size;
    } catch {
      fixtureBytes = -1;
    }
    const text = `HEALTHY ROUND COMPLETE: the read tool result above arrived in full (fixture ${path.basename(FIXTURE)}, ${fixtureBytes} bytes) and the round is settled; nothing is missing from my context, so I am finishing this turn now.`;
    for (const chunk of chunksOf(text)) {
      contentChars += chunk.length;
      res.write(frame(id, model, { content: chunk }));
    }
    res.write(frame(id, model, {}, 'stop', usageOf(contentChars)));
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, seed: SEED, fixture: FIXTURE, requests: requestCounter }));
      return;
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'fake-model: only POST */chat/completions and GET /health' } }));
      return;
    }
    const raw = await readBody(req);
    const body = raw.length > 0 ? JSON.parse(raw) : {};
    if (body.stream === false) {
      // 非流式兜底：攒一个完整 completion 返回（pi-ai 常规路径不会走到这）。
      const n = ++requestCounter;
      fs.writeFileSync(path.join(OUT_DIR, `req-${String(n).padStart(3, '0')}-request.json`), JSON.stringify(body, null, 2));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'fake-model: non-stream mode is not part of the healthy scenario', type: 'fake_model_mode' } }));
      return;
    }
    await handleCompletion(req, res, body);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `fake-model: ${String(error?.message ?? error)}` } }));
    } else {
      res.end();
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 0;
server.timeout = 0;

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(`${JSON.stringify({ event: 'listen', pid: process.pid, port, url: `http://127.0.0.1:${port}/v1`, seed: SEED, fixture: FIXTURE })}\n`);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
