#!/usr/bin/env node
/**
 * fake-gateway — testbed 确定性故障注入网关（OpenAI 兼容 SSE 反向代理）。
 *
 * 只监听回环地址，上游是本测试台的假模型。DSH → 网关 → 模型，两端留痕，
 * 每个 /chat/completions POST 记录五个文件 + 一行索引摘要：
 *   gw-req-NNN-dsh-sent.json    DSH 发来的请求体（原样存档）
 *   gw-req-NNN-forwarded.json   网关实际转发给模型的请求体
 *   gw-diff-NNN.json            两者差异（请求路径故障的结构化记录）
 *   gw-resp-NNN-model-raw.txt   模型产出的原始 SSE（上游被调用时）
 *   gw-resp-NNN-dsh-out.txt     网关实际交付给 DSH 的字节
 *   gw-requests.jsonl           { n, kind, fault, applied, decision, ... }
 *
 * 故障全部确定性触发（按请求/响应形态与首现计数，零随机、零抖动）：
 *   响应路径（改写交付给 DSH 的 SSE）：
 *     drop-tool-calls      首个含工具调用帧的 agent 响应：丢全部 tool_calls
 *                          帧，finish 帧原样保留（finish_reason 不吞）。
 *     drop-content         首个「有正文且 finish=stop」的 agent 响应：丢全部
 *                          正文帧，finish 帧保留。
 *     truncate-content     同上选择：正文只转发前 --truncate-chars 字符。
 *     max-tokens-truncate  同上选择（首个「有正文且 finish=stop」的收尾响应）：
 *                          正文只保留前 --truncate-chars 字符、含 <<<TURN_END>>>
 *                          的正文帧整帧丢弃（截断先于标记发生）、finish 帧改写
 *                          为 finish_reason=length——模型响应以 max_tokens 收口
 *                          且不含任何工具调用增量的第三类残缺形态（插件残缺续
 *                          走的判定输入；无 hasToolCalls 闸门——带调用增量的收
 *                          尾因 finish 非 stop 天然不命中，「正文+stop 带调用增
 *                          量」的畸形形态仍会被改写，由两端留痕与场景断言兜住）。
 *     drop-turn-end        首个正文含 <<<TURN_END>>> 的 agent 响应：丢含标记
 *                          的整帧（假模型把标记放在独立帧里）。
 *     drop-turn-end-every  每个正文含 <<<TURN_END>>> 的 agent 响应都丢含标记
 *                          的整帧（无首现闩——供续走预算耗尽场景连续制造残
 *                          缺收口）。
 *     empty-stream         仅首个 agent 请求：上游照常留痕，交付给 DSH
 *                          零帧空流（200 + SSE 头后立即结束）。
 *     connection-drop      仅首个 agent 请求：交付响应头 + 前 2 帧后直接
 *                          destroy socket（断流）。
 *     duplicate-tool-call  首个含工具调用帧的 agent 响应：把同一工具调用
 *                          （工具名与参数逐字节相同）复制为 --duplicate-times
 *                          份追加交付——每份 index 顺延、id 加 -dupN 后缀，
 *                          finish=tool_calls 帧保留。复制由网关改写交付流产生：
 *                          模型原始流里只有一份，DSH 会话里出现 N 次执行。
 *   请求路径（改写转发给模型的请求体）：
 *     filter-history-tool-calls  首个含 role=tool 消息的 agent 请求：把带
 *                          tool_calls 的 assistant 消息整条过滤掉（工具结果
 *                          残留为孤儿——正是 DSH 看不见的边界）。
 *     empty-tool-result-body     同上触发：每条 role=tool 消息正文过滤为空
 *                          （调用仍在，结果为空）。
 *   全程：
 *     retry-exhausted      每个 agent 请求一律 503，不上游——重试耗尽口径。
 *
 * 可编排失败序列（--fault-seq）：按 agent 请求序数（第 1 个 agent POST 起，
 * 含 DSH 重试）逐次施加显式列出的动作，超出列表后一律透明透传。动作集：
 *   none | retry-503（别名 503）| drop-tool-calls | drop-content |
 *   truncate-content | max-tokens-truncate | drop-turn-end |
 *   drop-turn-end-every | empty-stream | connection-drop | duplicate-tool-call |
 *   filter-history-tool-calls | empty-tool-result-body
 * 同一动作可连续重复；同一配置两次重放逐请求一致（零随机、只按请求序数）。
 * --fault 与 --fault-seq 互斥；序列模式下九种单故障的「首次命中」闩不生效，
 * 请求/响应改写只绑定当前序数。
 *
 * 非故障请求透明转发（同样留痕），healthy 场景不经过本网关。
 *
 * 用法：node fake-gateway.mjs --port 0 --upstream http://127.0.0.1:PORT
 *         --out <dir> --fault <name> [--truncate-chars 16]
 *       node fake-gateway.mjs --port 0 --upstream http://127.0.0.1:PORT
 *         --out <dir> --fault-seq "retry-503,retry-503,empty-stream,none,drop-content,none"
 *         [--duplicate-times 2] [--truncate-chars 16]
 * 数值参数（--truncate-chars、--duplicate-times）严格校验整数：带小数、尾缀
 * 或非数字值一律 exit 2 拒绝。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const V3_MARKER = '<<<TURN_END>>>';
const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer']);

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  if (i < 0) return fallback;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) {
    process.stderr.write(`fake-gateway: ${name} requires a value\n`);
    process.exit(2);
  }
  return value;
}

function parseStrictInt(name, raw, min, max) {
  if (!/^\d+$/.test(String(raw))) {
    process.stderr.write(`fake-gateway: ${name} must be a non-negative integer (got ${JSON.stringify(raw)})\n`);
    process.exit(2);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`;
    process.stderr.write(`fake-gateway: ${name} must be an integer in ${range} (got ${JSON.stringify(raw)})\n`);
    process.exit(2);
  }
  return value;
}

const OUT_DIR = path.resolve(flag('--out', '.'));
const UPSTREAM = flag('--upstream', '');
const FAULT = flag('--fault', '');
const PORT = parseStrictInt('--port', flag('--port', '0'), 0, 65535);
const TRUNCATE_CHARS = parseStrictInt('--truncate-chars', flag('--truncate-chars', '16'), 0);
const DUPLICATE_TIMES = parseStrictInt('--duplicate-times', flag('--duplicate-times', '2'), 2);
const KNOWN_FAULTS = new Set([
  'drop-tool-calls', 'drop-content', 'truncate-content', 'drop-turn-end',
  'max-tokens-truncate',
  'drop-turn-end-every', 'empty-stream', 'connection-drop',
  'filter-history-tool-calls', 'empty-tool-result-body', 'retry-exhausted',
  'duplicate-tool-call',
]);
const SEQ_ACTIONS = new Set([
  'none', 'retry-503', 'drop-tool-calls', 'drop-content', 'truncate-content',
  'max-tokens-truncate',
  'drop-turn-end', 'drop-turn-end-every', 'empty-stream', 'connection-drop',
  'filter-history-tool-calls', 'empty-tool-result-body', 'duplicate-tool-call',
]);
const FAULT_SEQ_RAW = flag('--fault-seq', '');
let SEQ_MODE = false;
let SEQ = [];
if (FAULT_SEQ_RAW) {
  if (FAULT) {
    process.stderr.write('fake-gateway: --fault and --fault-seq are mutually exclusive\n');
    process.exit(2);
  }
  SEQ_MODE = true;
  SEQ = FAULT_SEQ_RAW.split(',').map((s) => s.trim()).filter((s) => s.length > 0).map((s) => (s === '503' ? 'retry-503' : s));
  if (SEQ.length === 0) {
    process.stderr.write(`fake-gateway: --fault-seq must list at least one action from ${[...SEQ_ACTIONS].join(', ')}\n`);
    process.exit(2);
  }
  const unknown = [...new Set(SEQ.filter((a) => !SEQ_ACTIONS.has(a)))];
  if (unknown.length > 0) {
    process.stderr.write(`fake-gateway: --fault-seq has unknown action(s) ${unknown.join(', ')}; known: ${[...SEQ_ACTIONS].join(', ')}\n`);
    process.exit(2);
  }
} else if (!KNOWN_FAULTS.has(FAULT)) {
  process.stderr.write(`fake-gateway: --fault must be one of ${[...KNOWN_FAULTS].join(', ')} (got ${JSON.stringify(FAULT)})\n`);
  process.exit(2);
}
if (!/^http:\/\/127\.0\.0\.1:\d+/.test(UPSTREAM)) {
  process.stderr.write(`fake-gateway: --upstream must be a loopback http URL (got ${JSON.stringify(UPSTREAM)})\n`);
  process.exit(2);
}
fs.mkdirSync(OUT_DIR, { recursive: true });

let requestCounter = 0;
const state = {
  agentAttempts: 0, // 收到的 agent POST 总数（含 DSH 重试）；序列模式下即请求序数
  applied: {
    'drop-tool-calls': false, 'drop-content': false, 'truncate-content': false,
    'max-tokens-truncate': false,
    'drop-turn-end': false, 'empty-stream': false, 'connection-drop': false,
    'filter-history-tool-calls': false, 'empty-tool-result-body': false,
    'duplicate-tool-call': false,
  },
};

function pad(n) {
  return String(n).padStart(3, '0');
}

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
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

/** 请求路径故障：返回 { forwarded, diff }；diff.applied=false 表示透明透传。 */
function transformRequest(kind, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const counts = { sentMessages: messages.length };
  const transparent = { fault: FAULT, applied: false, identical: true, removed: [], emptied: [], counts: { ...counts, forwardedMessages: messages.length } };
  if (kind !== 'agent') return { forwarded: body, diff: { ...transparent, counts: { ...counts, forwardedMessages: messages.length }, note: 'non-agent request always passes through' } };

  const hasToolMessages = messages.some((m) => m?.role === 'tool');
  if (FAULT === 'retry-exhausted') {
    return { forwarded: null, diff: { fault: FAULT, applied: true, identical: false, removed: [], emptied: [], counts, note: 'agent request never forwarded; 503 every attempt' } };
  }
  if (FAULT === 'filter-history-tool-calls' && !state.applied[FAULT] && hasToolMessages) {
    const kept = [];
    const removed = [];
    messages.forEach((m, i) => {
      if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        removed.push({ index: i, role: 'assistant', toolCalls: (m.tool_calls ?? []).map((tc) => ({ id: tc?.id ?? null, name: tc?.function?.name ?? null })) });
      } else {
        kept.push(m);
      }
    });
    if (removed.length === 0) {
      return { forwarded: body, diff: { ...transparent, note: 'role=tool present but no assistant tool_calls message to remove; pass-through' } };
    }
    state.applied[FAULT] = true;
    return {
      forwarded: { ...body, messages: kept },
      diff: {
        fault: FAULT,
        applied: true,
        trigger: 'first agent request whose messages include >=1 role=tool entry',
        removed,
        emptied: [],
        danglingToolMessages: kept.filter((m) => m?.role === 'tool').length,
        boundary: 'request-path fault: DSH-sent copy archived byte-exact; DSH has no signal that the forwarded copy differs — not judgeable, not recoverable from the DSH side',
        counts: { ...counts, forwardedMessages: kept.length },
      },
    };
  }
  if (FAULT === 'empty-tool-result-body' && !state.applied[FAULT] && hasToolMessages) {
    const emptied = [];
    const msgs = messages.map((m, i) => {
      if (m?.role !== 'tool') return m;
      const prevText = messageTextOf(m);
      if (prevText.length === 0 && m.content === '') return m;
      emptied.push({ index: i, toolCallId: m.tool_call_id ?? m.toolCallId ?? null, prevChars: prevText.length, prevShape: Array.isArray(m.content) ? 'array' : typeof m.content });
      return { ...m, content: '' };
    });
    if (emptied.length === 0) {
      return { forwarded: body, diff: { ...transparent, note: 'role=tool messages were already empty; pass-through' } };
    }
    state.applied[FAULT] = true;
    return {
      forwarded: { ...body, messages: msgs },
      diff: {
        fault: FAULT,
        applied: true,
        trigger: 'first agent request whose messages include >=1 role=tool entry',
        removed: [],
        emptied,
        boundary: 'request-path fault: the call stays but its result body is filtered to empty for the model; DSH-sent copy archived byte-exact — not judgeable, not recoverable from the DSH side',
        counts: { ...counts, forwardedMessages: msgs.length },
      },
    };
  }
  return { forwarded: body, diff: transparent };
}

// ---------------------------------------------------------------- SSE 解析

function splitFrames(rawText) {
  return rawText.split('\n\n').map((f) => f.trim()).filter((f) => f.length > 0);
}

function frameData(frameText) {
  for (const line of frameText.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return { done: true };
    try {
      const obj = JSON.parse(payload);
      const choice = obj?.choices?.[0] ?? {};
      return { obj, delta: choice.delta ?? {}, finish: choice.finish_reason ?? null };
    } catch {
      return {};
    }
  }
  return {};
}

function framesInfo(frames) {
  let contentChars = 0;
  let fullContent = '';
  let hasToolCalls = false;
  let finish = null;
  let hasDone = false;
  for (const f of frames) {
    const data = frameData(f);
    if (data.done) {
      hasDone = true;
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (text) {
      contentChars += text.length;
      fullContent += text;
    }
    if (Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0) hasToolCalls = true;
    if (data.finish) finish = data.finish;
  }
  return { contentChars, fullContent, hasToolCalls, finish, hasDone, frameCount: frames.length };
}

function cloneFrameObj(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function serializeFrame(obj) {
  return `data: ${JSON.stringify(obj)}`;
}

/** 写响应头 + 部分字节并等待 write 回调刷出后再 destroy socket（断流故障）。 */
function writePartialAndDestroy(res, status, headers, outText) {
  res.once('error', () => {});
  res.writeHead(status, headers);
  res.flushHeaders?.();
  const destroySoon = () => {
    setImmediate(() => {
      if (!res.destroyed) res.socket?.destroy();
    });
  };
  if (outText.length > 0) {
    res.write(outText, 'utf8', destroySoon);
  } else {
    destroySoon();
  }
}

/**
 * 工具调用复制：按 raw 最大 delta.index 计算 stride = maxIndex + 1，第 k 份
 * 克隆的 index 偏移 stride * k（≥2 个原始工具调用时不碰撞），id 加 -dupk 后缀；
 * 避免克隆 finish_reason；若原始 tool_call 帧自身携带 finish_reason，则把
 * finish_reason/usage 移到克隆之后的独立收尾帧，防止提前收口。
 */
function duplicateToolCallFrames(frames, times) {
  let lastToolIdx = -1;
  let maxIndex = -1;
  const parsed = frames.map((text, i) => {
    const data = frameData(text);
    const tcs = Array.isArray(data.delta?.tool_calls) ? data.delta.tool_calls : [];
    if (tcs.length > 0) {
      lastToolIdx = i;
      for (const tc of tcs) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        if (idx > maxIndex) maxIndex = idx;
      }
    }
    return { text, data };
  });
  if (lastToolIdx < 0) return frames;
  const stride = maxIndex + 1;
  const head = [];
  const deferredFinishFrames = [];
  for (let i = 0; i <= lastToolIdx; i++) {
    const { text, data } = parsed[i];
    if (data.finish && data.obj?.choices?.[0] && Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0) {
      const stripped = cloneFrameObj(data.obj);
      const savedFinish = stripped.choices[0].finish_reason;
      const savedUsage = stripped.usage;
      stripped.choices[0].finish_reason = null;
      delete stripped.usage;
      head.push(serializeFrame(stripped));
      const fin = cloneFrameObj(data.obj);
      fin.choices[0].delta = {};
      fin.choices[0].finish_reason = savedFinish;
      if (savedUsage !== undefined) fin.usage = savedUsage;
      deferredFinishFrames.push(serializeFrame(fin));
    } else {
      head.push(text);
    }
  }
  const clones = [];
  for (let k = 1; k <= times - 1; k++) {
    for (let i = 0; i <= lastToolIdx; i++) {
      const { data } = parsed[i];
      if (!Array.isArray(data.delta?.tool_calls) || data.delta.tool_calls.length === 0 || !data.obj) continue;
      const obj = cloneFrameObj(data.obj);
      if (obj?.choices?.[0]) {
        obj.choices[0].finish_reason = null;
        delete obj.usage;
        for (const tc of obj.choices[0].delta?.tool_calls ?? []) {
          tc.index = (typeof tc.index === 'number' ? tc.index : 0) + stride * k;
          if (typeof tc.id === 'string' && tc.id.length > 0) tc.id = `${tc.id}-dup${k}`;
        }
      }
      clones.push(serializeFrame(obj));
    }
  }
  return [...head, ...clones, ...deferredFinishFrames, ...frames.slice(lastToolIdx + 1)];
}

/**
 * 跨帧剔除 marker（支持 <<<TURN_END>>> 被切分在多个 SSE 帧里，以及与
 * finish_reason / tool_calls 合帧的情况）。仅在纯正文帧被删空时整帧丢弃。
 */
function stripMarkerAcrossFrames(frames, marker) {
  const spansByFrame = new Map();
  let fullContent = '';
  for (let i = 0; i < frames.length; i++) {
    const data = frameData(frames[i]);
    if (data.done) continue;
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (!text) continue;
    const start = fullContent.length;
    fullContent += text;
    spansByFrame.set(i, { start, end: fullContent.length, text, data });
  }
  const matches = [];
  let from = 0;
  while (from <= fullContent.length - marker.length) {
    const at = fullContent.indexOf(marker, from);
    if (at < 0) break;
    matches.push([at, at + marker.length]);
    from = at + marker.length;
  }
  if (matches.length === 0) {
    return { frames, droppedMarkerFrames: 0, rewrittenFrames: 0, strippedOccurrences: 0, removedChars: 0, changed: false };
  }
  const out = [];
  let droppedMarkerFrames = 0;
  let rewrittenFrames = 0;
  let removedChars = 0;
  for (let i = 0; i < frames.length; i++) {
    const span = spansByFrame.get(i);
    if (!span) {
      out.push(frames[i]);
      continue;
    }
    let cursor = span.start;
    let remaining = '';
    let frameRemoved = 0;
    for (const [mStart, mEnd] of matches) {
      if (mEnd <= span.start) continue;
      if (mStart >= span.end) break;
      const cutStart = Math.max(mStart, span.start);
      const cutEnd = Math.min(mEnd, span.end);
      if (cutStart > cursor) remaining += span.text.slice(cursor - span.start, cutStart - span.start);
      frameRemoved += cutEnd - cutStart;
      cursor = cutEnd;
    }
    if (frameRemoved === 0) {
      out.push(frames[i]);
      continue;
    }
    if (cursor < span.end) remaining += span.text.slice(cursor - span.start);
    removedChars += frameRemoved;
    const hasFinish = Boolean(span.data.finish);
    const hasToolCalls = Array.isArray(span.data.delta?.tool_calls) && span.data.delta.tool_calls.length > 0;
    if (remaining.length > 0) {
      const obj = cloneFrameObj(span.data.obj);
      obj.choices[0].delta = { ...(obj.choices[0].delta ?? {}), content: remaining };
      out.push(serializeFrame(obj));
      rewrittenFrames += 1;
    } else if (hasFinish || hasToolCalls) {
      const obj = cloneFrameObj(span.data.obj);
      if (obj.choices[0].delta && typeof obj.choices[0].delta === 'object') {
        delete obj.choices[0].delta.content;
      }
      out.push(serializeFrame(obj));
      rewrittenFrames += 1;
    } else {
      droppedMarkerFrames += 1;
    }
  }
  return {
    frames: out,
    droppedMarkerFrames,
    rewrittenFrames,
    strippedOccurrences: matches.length,
    removedChars,
    changed: removedChars > 0,
  };
}

/**
 * drop-content / truncate-content 共用实现：JSON parse → mutate → JSON.stringify，
 * Unicode 码点安全切分（Array.from），并保留合帧的 finish_reason / tool_calls。
 */
function truncateContentFrames(frames, budget) {
  const out = [];
  let keptPoints = 0;
  let droppedFrames = 0;
  let rewrittenFrames = 0;
  let removedPoints = 0;
  for (const f of frames) {
    const data = frameData(f);
    if (data.done) {
      out.push(f);
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (!text) {
      out.push(f);
      continue;
    }
    const points = Array.from(text);
    const room = Math.max(0, budget - keptPoints);
    const hasFinish = Boolean(data.finish);
    const hasToolCalls = Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0;
    if (room === 0) {
      removedPoints += points.length;
      if (hasFinish || hasToolCalls) {
        const obj = cloneFrameObj(data.obj);
        if (obj.choices[0].delta && typeof obj.choices[0].delta === 'object') {
          delete obj.choices[0].delta.content;
        }
        out.push(serializeFrame(obj));
        rewrittenFrames += 1;
      } else {
        droppedFrames += 1;
      }
      continue;
    }
    if (points.length <= room) {
      keptPoints += points.length;
      out.push(f);
      continue;
    }
    const obj = cloneFrameObj(data.obj);
    obj.choices[0].delta = { ...(obj.choices[0].delta ?? {}), content: points.slice(0, room).join('') };
    out.push(serializeFrame(obj));
    keptPoints += room;
    removedPoints += points.length - room;
    rewrittenFrames += 1;
  }
  return {
    frames: out,
    keptPoints,
    droppedFrames,
    rewrittenFrames,
    removedPoints,
    changed: droppedFrames > 0 || rewrittenFrames > 0 || removedPoints > 0,
  };
}

/**
 * max_tokens 收口改写：先跨帧剔除 <<<TURN_END>>>，再按 Unicode 码点 budget
 * 保留无空隙前缀（JSON parse → mutate → stringify），并兼容合帧的
 * delta.content + finish_reason（同一帧内同时截断并改写 finish_reason=length）。
 */
function maxTokensCutFrames(frames, budget) {
  const markerRes = stripMarkerAcrossFrames(frames, V3_MARKER);
  const out = [];
  let keptPoints = 0;
  let droppedContentFrames = 0;
  let truncatedPoints = 0;
  let finishRewritten = false;
  for (const f of markerRes.frames) {
    const data = frameData(f);
    if (data.done) {
      out.push(f);
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    const hasContent = text.length > 0;
    const hasFinish = Boolean(data.finish && data.obj?.choices?.[0]);
    const hasToolCalls = Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0;
    if (!hasContent && !hasFinish) {
      out.push(f);
      continue;
    }
    const obj = cloneFrameObj(data.obj);
    let mutated = false;
    if (hasContent) {
      const points = Array.from(text);
      const room = Math.max(0, budget - keptPoints);
      if (room === 0) {
        truncatedPoints += points.length;
        if (hasFinish || hasToolCalls) {
          if (obj.choices[0].delta && typeof obj.choices[0].delta === 'object') {
            delete obj.choices[0].delta.content;
          }
          mutated = true;
        } else {
          droppedContentFrames += 1;
          continue;
        }
      } else if (points.length <= room) {
        keptPoints += points.length;
      } else {
        obj.choices[0].delta = { ...(obj.choices[0].delta ?? {}), content: points.slice(0, room).join('') };
        keptPoints += room;
        truncatedPoints += points.length - room;
        mutated = true;
      }
    }
    if (hasFinish && obj.choices[0].finish_reason !== 'length') {
      obj.choices[0].finish_reason = 'length';
      finishRewritten = true;
      mutated = true;
    }
    out.push(mutated ? serializeFrame(obj) : f);
  }
  const outInfo = framesInfo(out);
  const changed = markerRes.changed || droppedContentFrames > 0 || truncatedPoints > 0 || finishRewritten;
  return {
    frames: out,
    keptChars: outInfo.contentChars,
    keptPoints,
    droppedMarkerFrames: markerRes.droppedMarkerFrames,
    strippedMarkerOccurrences: markerRes.strippedOccurrences,
    droppedContentFrames,
    truncatedPoints,
    finishRewritten,
    deliveredFinish: outInfo.finish,
    changed,
  };
}

/** 帧级动作执行（单故障与序列模式共用）：只有实际发生改写/丢帧/复制时 applied 才为 true。 */
function applyFrameAction(action, frames, info, { extraDecision = {} } = {}) {
  if (action === 'drop-tool-calls') {
    if (!info.hasToolCalls) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no tool-call frames in this response; pass-through' } };
    const outFrames = [];
    let droppedToolCallFrames = 0;
    let rewrittenToolCallFrames = 0;
    for (const f of frames) {
      const data = frameData(f);
      const hasTcs = Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0;
      if (!hasTcs) {
        outFrames.push(f);
        continue;
      }
      const hasContent = typeof data.delta?.content === 'string' && data.delta.content.length > 0;
      const hasFinish = Boolean(data.finish);
      if (hasContent || hasFinish) {
        const obj = cloneFrameObj(data.obj);
        if (obj.choices?.[0]?.delta) delete obj.choices[0].delta.tool_calls;
        outFrames.push(serializeFrame(obj));
        rewrittenToolCallFrames += 1;
      } else {
        droppedToolCallFrames += 1;
      }
    }
    const changed = droppedToolCallFrames > 0 || rewrittenToolCallFrames > 0;
    if (!changed) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no tool-call frames removed; pass-through' } };
    const outInfo = framesInfo(outFrames);
    return {
      outFrames,
      applied: true,
      decision: { mode: action, ...extraDecision, rawFrames: frames.length, outFrames: outFrames.length, droppedToolCallFrames, rewrittenToolCallFrames, finishFrameKept: outInfo.finish !== null, finishReason: outInfo.finish },
    };
  }
  if (action === 'drop-content' || action === 'truncate-content') {
    // 触发条件：有正文且 finish=stop 才改写；否则透传。
    if (info.contentChars === 0 || info.finish !== 'stop') {
      const note = info.contentChars === 0
        ? 'no content frames in this response; pass-through'
        : 'has content but finish is not stop; pass-through (same trigger as single-fault mode)';
      return { outFrames: frames, applied: false, decision: { mode: action, note } };
    }
    const budget = action === 'drop-content' ? 0 : TRUNCATE_CHARS;
    const res = truncateContentFrames(frames, budget);
    if (!res.changed) {
      return { outFrames: frames, applied: false, decision: { mode: action, note: `content within budget (${budget}); nothing dropped or truncated` } };
    }
    const outInfo = framesInfo(res.frames);
    const decision = action === 'drop-content'
      ? { mode: action, ...extraDecision, rawFrames: frames.length, outFrames: res.frames.length, rawContentChars: info.contentChars, deliveredContentChars: outInfo.contentChars, droppedContentFrames: res.droppedFrames, rewrittenFrames: res.rewrittenFrames, finishReason: outInfo.finish }
      : { mode: action, ...extraDecision, rawFrames: frames.length, outFrames: res.frames.length, rawContentChars: info.contentChars, deliveredContentChars: outInfo.contentChars, deliveredCodePoints: res.keptPoints, truncateChars: TRUNCATE_CHARS, finishReason: outInfo.finish };
    return { outFrames: res.frames, applied: true, decision };
  }
  if (action === 'drop-turn-end' || action === 'drop-turn-end-every') {
    if (!info.fullContent.includes(V3_MARKER)) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no completion marker in this response; pass-through' } };
    const res = stripMarkerAcrossFrames(frames, V3_MARKER);
    if (!res.changed) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no completion marker removed; pass-through' } };
    const outInfo = framesInfo(res.frames);
    return {
      outFrames: res.frames,
      applied: true,
      decision: {
        mode: action,
        ...extraDecision,
        rawFrames: frames.length,
        outFrames: res.frames.length,
        droppedMarkerFrames: res.droppedMarkerFrames,
        rewrittenFrames: res.rewrittenFrames,
        strippedOccurrences: res.strippedOccurrences,
        rawContentChars: info.contentChars,
        deliveredContentChars: outInfo.contentChars,
      },
    };
  }
  if (action === 'max-tokens-truncate') {
    if (info.contentChars === 0 || info.finish !== 'stop') {
      const note = info.contentChars === 0
        ? 'no content frames in this response; pass-through'
        : 'has content but finish is not stop; pass-through (same trigger as single-fault mode)';
      return { outFrames: frames, applied: false, decision: { mode: action, note } };
    }
    const cut = maxTokensCutFrames(frames, TRUNCATE_CHARS);
    if (!cut.changed) {
      return { outFrames: frames, applied: false, decision: { mode: action, note: 'no content truncated, marker stripped, or finish rewritten; pass-through' } };
    }
    return {
      outFrames: cut.frames,
      applied: true,
      decision: {
        mode: action,
        ...extraDecision,
        rawFrames: frames.length,
        outFrames: cut.frames.length,
        rawContentChars: info.contentChars,
        deliveredContentChars: cut.keptChars,
        deliveredCodePoints: cut.keptPoints,
        truncateChars: TRUNCATE_CHARS,
        droppedMarkerFrames: cut.droppedMarkerFrames,
        strippedMarkerOccurrences: cut.strippedMarkerOccurrences,
        finishRewritten: cut.finishRewritten ? 'stop→length' : 'finish frame not rewritten',
        deliveredFinish: cut.deliveredFinish,
        zeroToolCallDeltas: !info.hasToolCalls,
      },
    };
  }
  if (action === 'duplicate-tool-call') {
    if (!info.hasToolCalls) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no tool-call frames in this response; pass-through' } };
    const outFrames = duplicateToolCallFrames(frames, DUPLICATE_TIMES);
    if (outFrames.length === frames.length) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no tool-call frames duplicated; pass-through' } };
    return { outFrames, applied: true, decision: { mode: action, ...extraDecision, duplicateTimes: DUPLICATE_TIMES, rawFrames: frames.length, outFrames: outFrames.length, finishReason: framesInfo(outFrames).finish } };
  }
  return { outFrames: frames, applied: false, decision: null };
}

/** 序列模式的帧级动作（none 透传）；返回 { outFrames, decision, applied }。 */
function applySeqFrameAction(action, frames, info) {
  const extraDecision = action === 'drop-turn-end-every' ? { latch: 'none (applies at every ordinal)' } : {};
  return applyFrameAction(action, frames, info, { extraDecision });
}

/**
 * 序列模式请求处理：动作按 agent 请求序数（agentAttempt）取 SEQ[序数-1]，
 * 超出列表透传。留痕文件与单故障模式同构，索引行额外带 seqAction/seqOrdinal。
 */
async function handleSeqRequest(req, res, { body, kind, n, agentAttempt }) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const action = kind === 'agent' ? (SEQ[agentAttempt - 1] ?? 'none') : 'none';
  const seqOrdinal = kind === 'agent' ? agentAttempt : null;
  const counts = { sentMessages: messages.length };
  const indexEntry = {
    n,
    at: new Date().toISOString(),
    kind,
    agentAttempt,
    fault: 'fault-seq',
    seqAction: kind === 'agent' ? action : '(non-agent pass-through)',
    seqOrdinal,
    applied: false,
    path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
    dshSentMessages: messages.length,
  };

  const writeOutAndRespond = (outStatus, outText, headers, { upstream = { called: false, status: null }, destroy = false } = {}) => {
    fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-dsh-out.txt`), outText);
    fs.appendFileSync(path.join(OUT_DIR, 'gw-requests.jsonl'), JSON.stringify({ ...indexEntry, upstream, outStatus, outFrames: splitFrames(outText).length }) + '\n');
    const respHeaders = { ...headers, 'X-Testbed-Fault': 'fault-seq', 'X-Testbed-Fault-Applied': String(indexEntry.applied) };
    if (destroy) {
      writePartialAndDestroy(res, outStatus, respHeaders, outText);
      return;
    }
    res.writeHead(outStatus, respHeaders);
    res.end(outText);
  };

  // 动作 retry-503：本请求 503 拒绝，不上游（DSH 重试口径与 retry-exhausted 同型）。
  if (kind === 'agent' && action === 'retry-503') {
    indexEntry.applied = true;
    indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, status: 503, note: 'agent request refused with 503 by fault-seq; not forwarded upstream' };
    fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), '// never forwarded — refused with 503\n');
    fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify({ fault: 'fault-seq', seqAction: action, seqOrdinal: agentAttempt, applied: true, identical: false, removed: [], emptied: [], counts, note: 'refused with 503 before upstream' }, null, 2));
    const payload = JSON.stringify({ error: { message: `fake-gateway: fault-seq step ${agentAttempt} (${action}) — request refused (attempt ${agentAttempt})`, type: 'fake_gateway_seq_503' } });
    writeOutAndRespond(503, payload, { 'Content-Type': 'application/json; charset=utf-8' }, { upstream: { called: false, status: null } });
    return;
  }

  // 请求路径动作：只改写转发副本，DSH 原始请求已原样存档。
  let forwarded = body;
  let diff = {
    fault: 'fault-seq', seqAction: kind === 'agent' ? action : null, seqOrdinal,
    applied: false, identical: true, removed: [], emptied: [],
    counts: { ...counts, forwardedMessages: messages.length },
    note: kind === 'agent' ? 'pass-through (no request-path mutation for this action)' : 'non-agent request always passes through',
  };
  if (kind === 'agent' && action === 'filter-history-tool-calls') {
    const hasToolMessages = messages.some((m) => m?.role === 'tool');
    if (hasToolMessages) {
      const kept = [];
      const removed = [];
      messages.forEach((m, i) => {
        if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          removed.push({ index: i, role: 'assistant', toolCalls: (m.tool_calls ?? []).map((tc) => ({ id: tc?.id ?? null, name: tc?.function?.name ?? null })) });
        } else {
          kept.push(m);
        }
      });
      if (removed.length > 0) {
        forwarded = { ...body, messages: kept };
        indexEntry.applied = true;
        diff = { fault: 'fault-seq', seqAction: action, seqOrdinal: agentAttempt, applied: true, identical: false, removed, emptied: [], danglingToolMessages: kept.filter((m) => m?.role === 'tool').length, counts: { ...counts, forwardedMessages: kept.length }, boundary: 'request-path fault: DSH-sent copy archived byte-exact; DSH has no signal that the forwarded copy differs' };
      } else {
        diff.note = 'role=tool present but no assistant tool_calls message to remove; pass-through';
      }
    } else {
      diff.note = 'action has no target (no role=tool message); pass-through';
    }
  } else if (kind === 'agent' && action === 'empty-tool-result-body') {
    const hasToolMessages = messages.some((m) => m?.role === 'tool');
    if (hasToolMessages) {
      const emptied = [];
      const msgs = messages.map((m, i) => {
        if (m?.role !== 'tool') return m;
        const prevText = messageTextOf(m);
        if (prevText.length === 0 && m.content === '') return m;
        emptied.push({ index: i, toolCallId: m.tool_call_id ?? m.toolCallId ?? null, prevChars: prevText.length, prevShape: Array.isArray(m.content) ? 'array' : typeof m.content });
        return { ...m, content: '' };
      });
      if (emptied.length > 0) {
        forwarded = { ...body, messages: msgs };
        indexEntry.applied = true;
        diff = { fault: 'fault-seq', seqAction: action, seqOrdinal: agentAttempt, applied: true, identical: false, removed: [], emptied, counts: { ...counts, forwardedMessages: msgs.length }, boundary: 'request-path fault: the call stays but its result body is emptied only in the forwarded copy' };
      } else {
        diff.note = 'role=tool messages were already empty; pass-through';
      }
    } else {
      diff.note = 'action has no target (no role=tool message); pass-through';
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), JSON.stringify(forwarded, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));

  const upstream = await callUpstream('POST', req.url ?? '/', req.headers, Buffer.from(JSON.stringify(forwarded)));
  const rawText = upstream.body.toString('utf8');
  fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-model-raw.txt`), rawText);

  const outStatus = upstream.status;
  const outHeaders = sanitizeHeaders(upstream.headers);
  let outText = rawText;

  if (kind === 'agent') {
    const frames = splitFrames(rawText);
    const info = framesInfo(frames);
    if (action === 'empty-stream') {
      outText = '';
      if (frames.length > 0) {
        indexEntry.applied = true;
        indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, rawFrames: frames.length, outFrames: 0, note: 'upstream answered; DSH got headers then a clean end with zero frames' };
      } else {
        indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, rawFrames: 0, outFrames: 0, note: 'upstream already returned zero frames; nothing dropped' };
      }
    } else if (action === 'connection-drop') {
      const keep = frames.slice(0, 2);
      outText = keep.length > 0 ? keep.join('\n\n') + '\n\n' : '';
      indexEntry.applied = true;
      indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, rawFrames: frames.length, outFrames: keep.length, socket: 'destroyed after delivering partial frames (no [DONE])' };
      writeOutAndRespond(outStatus, outText, outHeaders, { upstream: { called: true, status: upstream.status }, destroy: true });
      return;
    } else {
      const { outFrames, decision, applied } = applySeqFrameAction(action, frames, info);
      outText = outFrames.length > 0 ? outFrames.join('\n\n') + '\n\n' : '';
      if (applied) {
        indexEntry.applied = true;
        indexEntry.decision = { seqOrdinal: agentAttempt, ...decision };
      }
    }
  }

  writeOutAndRespond(outStatus, outText, outHeaders, { upstream: { called: true, status: upstream.status } });
}

/** 响应路径故障：返回 { outFrames, decision, applied }。 */
function transformResponse(kind, rawText) {
  const frames = splitFrames(rawText);
  const info = framesInfo(frames);
  if (kind !== 'agent') {
    return { outFrames: frames, decision: { mode: 'pass-through', rawFrames: frames.length, outFrames: frames.length }, applied: false };
  }
  const hasLatch = FAULT !== 'drop-turn-end-every';
  if (hasLatch && state.applied[FAULT]) {
    return { outFrames: frames, decision: { mode: 'pass-through', rawFrames: frames.length, outFrames: frames.length }, applied: false };
  }
  const extraDecision = FAULT === 'drop-turn-end-every' ? { latch: 'none (every marker-bearing response)' } : {};
  const result = applyFrameAction(FAULT, frames, info, { extraDecision });
  if (result.applied && hasLatch && Object.prototype.hasOwnProperty.call(state.applied, FAULT)) {
    state.applied[FAULT] = true;
  }
  return result.applied
    ? result
    : { outFrames: frames, decision: { mode: 'pass-through', rawFrames: frames.length, outFrames: frames.length, note: result.decision?.note }, applied: false };
}

// ---------------------------------------------------------------- 上游调用

function callUpstream(method, reqPath, headers, bodyBuffer) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, UPSTREAM);
    const upstreamHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      const k = key.toLowerCase();
      if (HOP_BY_HOP.has(k)) continue;
      upstreamHeaders[k] = value;
    }
    upstreamHeaders.host = url.host;
    // 请求体被改写时长度会变：content-length 必须按实际转发字节重算，否则
    // 上游等一段永远凑不齐的 body，连接死锁（校准跑实测踩过）。
    delete upstreamHeaders['content-length'];
    if (bodyBuffer) upstreamHeaders['content-length'] = String(bodyBuffer.length);
    const upstreamReq = http.request(url, { method, headers: upstreamHeaders }, (upstreamRes) => {
      const parts = [];
      upstreamRes.on('data', (chunk) => parts.push(chunk));
      upstreamRes.on('end', () => resolve({ status: upstreamRes.statusCode, headers: upstreamRes.headers, body: Buffer.concat(parts) }));
      upstreamRes.on('error', reject);
    });
    upstreamReq.on('error', reject);
    if (bodyBuffer && bodyBuffer.length > 0) upstreamReq.write(bodyBuffer);
    upstreamReq.end();
  });
}

// ---------------------------------------------------------------- 服务器

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, mode: SEQ_MODE ? 'fault-seq' : 'fault', fault: SEQ_MODE ? null : FAULT, seq: SEQ_MODE ? SEQ : null, upstream: UPSTREAM, agentAttempts: state.agentAttempts }));
      return;
    }
    const isCompletionPost = req.method === 'POST' && url.pathname.endsWith('/chat/completions');
    if (!isCompletionPost) {
      // 旁路请求（如有）透明转发，不留痕。
      const raw = await readBody(req);
      const upstream = await callUpstream(req.method, req.url ?? '/', req.headers, Buffer.from(raw));
      res.writeHead(upstream.status, sanitizeHeaders(upstream.headers));
      res.end(upstream.body);
      return;
    }

    const raw = await readBody(req);
    const body = raw.length > 0 ? JSON.parse(raw) : {};
    const kind = Array.isArray(body?.tools) && body.tools.length > 0 ? 'agent' : 'other';
    const n = ++requestCounter;
    if (kind === 'agent') state.agentAttempts += 1;
    const agentAttempt = kind === 'agent' ? state.agentAttempts : null;

    fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-dsh-sent.json`), JSON.stringify(body, null, 2));

    // 序列模式：动作按请求序数取值，处理完即返回（与单故障模式互斥）。
    if (SEQ_MODE) {
      await handleSeqRequest(req, res, { body, kind, n, agentAttempt });
      return;
    }

    // 请求路径故障（retry-exhausted：直接 503，不上游）。
    const { forwarded, diff } = transformRequest(kind, body);
    const indexEntry = { n, at: new Date().toISOString(), kind, agentAttempt, fault: FAULT, applied: false, path: url.pathname, dshSentMessages: Array.isArray(body?.messages) ? body.messages.length : null };

    if (kind === 'agent' && FAULT === 'retry-exhausted') {
      const status = 503;
      const payload = JSON.stringify({ error: { message: `fake-gateway: retry-exhausted fault — every agent request is refused (attempt ${agentAttempt})`, type: 'fake_gateway_retry_exhausted' } });
      fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), '// never forwarded — refused with 503\n');
      diff.applied = true;
      fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-dsh-out.txt`), payload);
      fs.appendFileSync(path.join(OUT_DIR, 'gw-requests.jsonl'), JSON.stringify({ ...indexEntry, applied: true, upstream: { called: false, status: null }, outStatus: status, outFrames: 0, decision: { mode: FAULT, agentAttempt, status } }) + '\n');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Testbed-Fault': FAULT, 'X-Testbed-Fault-Applied': 'true' });
      res.end(payload);
      return;
    }

    if (forwarded !== body) {
      fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), JSON.stringify(forwarded, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));
      indexEntry.applied = true;
    } else {
      fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), JSON.stringify(forwarded, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));
    }

    // 在 await 上游之前同步锁定 per-request 故障归属，避免并发请求竞态。
    const latchedEmptyStream = kind === 'agent' && FAULT === 'empty-stream' && !state.applied[FAULT];
    if (latchedEmptyStream) state.applied[FAULT] = true;
    const latchedConnectionDrop = kind === 'agent' && FAULT === 'connection-drop' && !state.applied[FAULT];
    if (latchedConnectionDrop) state.applied[FAULT] = true;

    // 上游照常请求（空流/断流也先取到模型产出再决定交付什么）。
    const upstream = await callUpstream('POST', req.url ?? '/', req.headers, Buffer.from(JSON.stringify(forwarded)));
    const rawText = upstream.body.toString('utf8');
    fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-model-raw.txt`), rawText);

    let outStatus = upstream.status;
    let outHeaders = sanitizeHeaders(upstream.headers);
    let outText = rawText;

    if (kind === 'agent') {
      if (latchedEmptyStream) {
        const frames = splitFrames(rawText);
        outText = '';
        if (frames.length > 0) {
          indexEntry.applied = true;
          indexEntry.decision = { mode: FAULT, rawFrames: frames.length, outFrames: 0, note: 'upstream answered; DSH got headers then a clean end with zero frames' };
        } else {
          indexEntry.decision = { mode: FAULT, rawFrames: 0, outFrames: 0, note: 'upstream already returned zero frames; nothing dropped' };
        }
      } else if (latchedConnectionDrop) {
        const frames = splitFrames(rawText);
        const keep = frames.slice(0, 2);
        outText = keep.length > 0 ? keep.join('\n\n') + '\n\n' : '';
        indexEntry.applied = true;
        indexEntry.decision = { mode: FAULT, rawFrames: frames.length, outFrames: keep.length, socket: 'destroyed after delivering partial frames (no [DONE])' };
      } else {
        const { outFrames, decision, applied: appliedNow } = transformResponse(kind, rawText);
        outText = outFrames.length > 0 ? outFrames.join('\n\n') + '\n\n' : '';
        if (appliedNow) {
          indexEntry.applied = true;
          indexEntry.decision = decision;
        }
      }
    }

    fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-dsh-out.txt`), outText);
    fs.appendFileSync(
      path.join(OUT_DIR, 'gw-requests.jsonl'),
      JSON.stringify({ ...indexEntry, upstream: { called: true, status: upstream.status }, outStatus, outFrames: splitFrames(outText).length }) + '\n',
    );

    const respHeaders = { ...outHeaders, 'X-Testbed-Fault': FAULT, 'X-Testbed-Fault-Applied': String(indexEntry.applied) };
    if (indexEntry.decision?.mode === 'connection-drop') {
      // 先按普通响应刷出头部与前几帧，再暴力断开——DSH 侧看到流中断。
      writePartialAndDestroy(res, outStatus, respHeaders, outText);
      return;
    }
    res.writeHead(outStatus, respHeaders);
    res.end(outText);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `fake-gateway: ${String(error?.message ?? error)}` } }));
    } else {
      res.socket?.destroy();
    }
  }
});

function sanitizeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k) || k === 'content-length') continue;
    out[key] = value;
  }
  return out;
}

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 0;
server.timeout = 0;

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(`${JSON.stringify({ event: 'listen', pid: process.pid, port, url: `http://127.0.0.1:${port}/v1`, upstream: UPSTREAM, mode: SEQ_MODE ? 'fault-seq' : 'fault', fault: SEQ_MODE ? null : FAULT, seq: SEQ_MODE ? SEQ : null })}\n`);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
