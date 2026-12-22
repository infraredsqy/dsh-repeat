import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import {
  detectProtocol,
  rewriteAnthropicBody,
  rewriteOpenAiBody,
} from '../lib/rewrite.js'
import { createWireSanitizerProxy, startWireSanitizerProxyWithRetry } from '../lib/proxy.js'

test('detectProtocol recognizes Anthropic and OpenAI endpoints with query strings', () => {
  assert.equal(detectProtocol('/v1/messages'), 'anthropic')
  assert.equal(detectProtocol('/api/v1/messages?beta=true'), 'anthropic')
  assert.equal(detectProtocol('/v1/messages/'), 'anthropic')
  assert.equal(detectProtocol('/v1/chat/completions'), 'openai')
  assert.equal(detectProtocol('/proxy/chat/completions?foo=bar'), 'openai')
  assert.equal(detectProtocol('/v1/models'), null)
  assert.equal(detectProtocol('/__dws/health'), null)
})

test('rewriteAnthropicBody strips thinking, redacted_thinking, and text from tool_use turns and preserves cache_control', () => {
  const input = {
    model: 'test-model',
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret cot', signature: 'sig-1' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'text', text: 'Let me check that file.', cache_control: { type: 'ephemeral' } },
          { type: 'tool_use', id: 'tu-1', name: 'read', input: { path: 'a.txt' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'file body' }],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'final cot', signature: 'sig-2' },
          { type: 'text', text: 'All done.' },
        ],
      },
    ],
  }

  const { body, changed, stats } = rewriteAnthropicBody(input)
  assert.equal(changed, true)
  assert.deepEqual(body.messages[1].content, [
    { type: 'tool_use', id: 'tu-1', name: 'read', input: { path: 'a.txt' }, cache_control: { type: 'ephemeral' } },
  ])
  // Final text-only assistant turn untouched
  assert.deepEqual(body.messages[3], input.messages[3])
  // Original input never mutated
  assert.equal(input.messages[1].content.length, 4)
  // Stats carry counts/bytes only
  assert.equal(stats.toolCallTurns, 1)
  assert.equal(stats.rewrittenTurns, 1)
  assert.equal(stats.strippedThinkingBlocks, 2)
  assert.equal(stats.strippedTextBlocks, 1)
  assert.equal(stats.migratedCacheControl, 1)
  assert.ok(stats.strippedBytes > 0)
  assert.equal(JSON.stringify(stats).includes('secret cot'), false)
})

test('rewriteAnthropicBody strips text-only (-T) tool_use turns even with no thinking', () => {
  const input = {
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running probe...' },
          { type: 'tool_use', id: 'tu-2', name: 'pwsh', input: { command: 'ls' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'ok' }] },
    ],
  }
  const { body, changed, stats } = rewriteAnthropicBody(input)
  assert.equal(changed, true)
  assert.deepEqual(body.messages[0].content, [
    { type: 'tool_use', id: 'tu-2', name: 'pwsh', input: { command: 'ls' } },
  ])
  assert.equal(stats.strippedThinkingBlocks, 0)
  assert.equal(stats.strippedTextBlocks, 1)
})

test('rewriteAnthropicBody normalizes sole has-text turn_continue and merges adjacent user messages', () => {
  const input = {
    messages: [
      { role: 'user', content: 'explain X' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal' },
          { type: 'text', text: 'Here is the complete answer.' },
          { type: 'tool_use', id: 'dgs-continue-1', name: 'turn_continue', input: {} },
        ],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'dgs-continue-1',
          content: '[dgs-continue-turn] Reminder: end with <<<TURN_END>>>',
          cache_control: { type: 'ephemeral' },
        }],
      },
      { role: 'user', content: 'follow-up question' },
    ],
  }
  const { body, changed, stats } = rewriteAnthropicBody(input)
  assert.equal(changed, true)
  assert.equal(stats.normalizedTurnContinue, 1)
  assert.equal(body.messages.length, 3)
  assert.deepEqual(body.messages[1].content, [{ type: 'text', text: 'Here is the complete answer.' }])
  assert.deepEqual(body.messages[2].content, [
    { type: 'text', text: '[dgs-continue-turn] Reminder: end with <<<TURN_END>>>', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'follow-up question' },
  ])
})

test('rewriteAnthropicBody leaves no-text turn_continue and mixed real+turn_continue safe', () => {
  const noText = {
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-1', name: 'turn_continue', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'reminder' }] },
    ],
  }
  assert.equal(rewriteAnthropicBody(noText).changed, false)

  const mixed = {
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'tc-1', name: 'turn_continue', input: {} },
          { type: 'tool_use', id: 'tc-2', name: 'read', input: { path: 'a' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tc-1', content: 'reminder' },
          { type: 'tool_result', tool_use_id: 'tc-2', content: 'data' },
        ],
      },
    ],
  }
  const res = rewriteAnthropicBody(mixed)
  assert.equal(res.stats.normalizedTurnContinue, 0)
  assert.equal(res.body.messages[0].content.every((b) => b.type === 'tool_use'), true)
  assert.equal(res.body.messages[0].content.length, 2)
})

test('rewriteOpenAiBody strips reasoning fields, string/array content, and respects emptyContent/emptyReasoningContent', () => {
  const input = {
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'thinking-as-text', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'calling tool' },
        ],
        reasoning_content: 'cot',
        reasoning_details: [{ type: 'reasoning.text', text: 'detail' }],
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ],
  }
  const r1 = rewriteOpenAiBody(input)
  assert.equal(r1.changed, true)
  assert.equal(r1.body.messages[0].content, null)
  assert.equal('reasoning_content' in r1.body.messages[0], false)
  assert.equal('reasoning_details' in r1.body.messages[0], false)
  assert.equal(r1.stats.droppedCacheControl, 1)

  const r2 = rewriteOpenAiBody(input, { emptyOpenAiContent: 'empty', emptyReasoningContent: true })
  assert.equal(r2.body.messages[0].content, '')
  assert.equal(r2.body.messages[0].reasoning_content, '')
})

test('rewriteOpenAiBody normalizes sole has-text turn_continue and merges adjacent user message', () => {
  const input = {
    messages: [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'Done answering.',
        reasoning_content: 'hidden',
        tool_calls: [{ id: 'tc-9', type: 'function', function: { name: 'turn_continue', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc-9', name: 'turn_continue', content: '[dgs-continue-turn] close now' },
      { role: 'user', content: 'next turn' },
    ],
  }
  const { body, changed, stats } = rewriteOpenAiBody(input)
  assert.equal(changed, true)
  assert.equal(stats.normalizedTurnContinue, 1)
  assert.equal(body.messages.length, 3)
  assert.deepEqual(body.messages[1], { role: 'assistant', content: 'Done answering.' })
  assert.deepEqual(body.messages[2], { role: 'user', content: '[dgs-continue-turn] close now\n\nnext turn' })
})

test('proxy streams SSE without buffering, rewrites JSON + Content-Length, passes headers/prefix/gzip, and propagates aborts', async () => {
  let lastRequest = null
  let releaseSecondChunk = null
  let upstreamAborted = false
  let abortResolve = null
  const abortSeen = new Promise((r) => { abortResolve = r })

  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const bodyBuf = Buffer.concat(chunks)
      lastRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: bodyBuf.toString('utf8'),
      }

      if (req.url === '/prefix/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'm1' }] }))
        return
      }

      if (req.url === '/prefix/v1/messages?beta=1') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"n":1}\n\n')
        await new Promise((r) => { releaseSecondChunk = r })
        res.write('data: {"n":2}\n\n')
        res.end()
        return
      }

      if (req.url === '/prefix/v1/chat/completions') {
        const gz = zlib.gzipSync(JSON.stringify({ ok: true }))
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(gz)
        return
      }

      if (req.url === '/prefix/abort/messages') {
        req.on('close', () => {
          upstreamAborted = true
          abortResolve()
        })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: start\n\n')
        // keep open until client aborts
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const statsLog = []
  const proxy = await createWireSanitizerProxy({
    upstream: `http://127.0.0.1:${upPort}/prefix`,
    port: 0,
    onStats: (info) => statsLog.push(info),
  })

  try {
    // 1. Health endpoint
    const health = await fetch(`${proxy.url}/__dws/health`).then((r) => r.json())
    assert.equal(health.ok, true)
    assert.equal(health.upstream, `http://127.0.0.1:${upPort}`)

    // 2. Non-rewrite GET passthrough with prefix
    const models = await fetch(`${proxy.url}/v1/models`).then((r) => r.json())
    assert.deepEqual(models, { data: [{ id: 'm1' }] })
    assert.equal(lastRequest.url, '/prefix/v1/models')

    // 3. Anthropic SSE zero-buffering + rewrite + header/length verification
    const payload = {
      model: 'glm-test',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'checking now' },
            { type: 'tool_use', id: 'id1', name: 'read', input: { a: 1 } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id1', content: 'ok' }] },
      ],
    }
    const resp = await fetch(`${proxy.url}/v1/messages?beta=1`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'secret-key-123',
      },
      body: JSON.stringify(payload),
    })
    assert.equal(resp.status, 200)
    const reader = resp.body.getReader()
    const first = await reader.read()
    const firstText = Buffer.from(first.value).toString('utf8')
    // Proves chunk 1 streamed through BEFORE chunk 2 was even released!
    assert.equal(firstText.includes('"n":1'), true)
    assert.equal(lastRequest.headers['x-api-key'], 'secret-key-123')
    const forwarded = JSON.parse(lastRequest.body)
    assert.deepEqual(forwarded.messages[0].content, [
      { type: 'tool_use', id: 'id1', name: 'read', input: { a: 1 } },
    ])
    assert.equal(Number(lastRequest.headers['content-length']), Buffer.byteLength(lastRequest.body))
    releaseSecondChunk()
    const second = await reader.read()
    assert.equal(Buffer.from(second.value).toString('utf8').includes('"n":2'), true)

    // 4. OpenAI gzip response passthrough
    const oaiResp = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({
        messages: [
          {
            role: 'assistant',
            content: 'hello',
            reasoning_content: 'cot',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        ],
      }),
    })
    assert.deepEqual(await oaiResp.json(), { ok: true })
    assert.equal(lastRequest.headers.authorization, 'Bearer tok')
    const oaiForwarded = JSON.parse(lastRequest.body)
    assert.equal(oaiForwarded.messages[0].content, null)
    assert.equal('reasoning_content' in oaiForwarded.messages[0], false)

    // 5. Malformed JSON forwarded untouched
    const badRes = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    })
    assert.equal(badRes.status, 200)
    assert.equal(lastRequest.body, '{not-json')

    // 6. Client abort destroys upstream request
    const ac = new AbortController()
    const abortResp = await fetch(`${proxy.url}/abort/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
      signal: ac.signal,
    })
    const abortReader = abortResp.body.getReader()
    await abortReader.read()
    ac.abort()
    await Promise.race([
      abortSeen,
      new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was not aborted')), 2000)),
    ])
    assert.equal(upstreamAborted, true)

    assert.equal(statsLog.some((s) => s.protocol === 'anthropic' && s.changed), true)
    assert.equal(statsLog.some((s) => s.protocol === 'openai' && s.changed), true)
  } finally {
    await proxy.close()
    upstream.closeAllConnections?.()
    await new Promise((r) => upstream.close(r))
  }
})

test('proxy returns 502 on dead upstream and 413 on oversized body', async () => {
  const deadProxy = await createWireSanitizerProxy({
    upstream: 'http://127.0.0.1:1',
    port: 0,
    maxRequestBytes: 64,
  })
  try {
    const r413 = await fetch(`${deadProxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(200),
    })
    assert.equal(r413.status, 413)

    const r502 = await fetch(`${deadProxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(r502.status, 502)
  } finally {
    await deadProxy.close()
  }
})

test('startWireSanitizerProxyWithRetry recovers from transient EADDRINUSE and respects dispose', async () => {
  const blocker = http.createServer((_req, res) => res.end('ok'))
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  const busyPort = blocker.address().port
  const retries = []

  const releaseTimer = setTimeout(() => {
    blocker.closeAllConnections?.()
    blocker.close()
  }, 40)

  let proxy = null
  try {
    proxy = await startWireSanitizerProxyWithRetry(
      { upstream: 'http://127.0.0.1:9', port: busyPort },
      {
        retryDelaysMs: [30, 60, 120],
        onRetry: (info) => retries.push(info),
      },
    )
    assert.ok(proxy)
    assert.ok(retries.length >= 1)
    assert.equal(retries[0].err.code, 'EADDRINUSE')
  } finally {
    clearTimeout(releaseTimer)
    if (proxy) await proxy.close()
    blocker.closeAllConnections?.()
    await new Promise((r) => blocker.close(() => r()))
  }

  // Disposed during retry stops cleanly and returns null
  let attempts = 0
  let disposed = false
  const abortedResult = await startWireSanitizerProxyWithRetry(
    { upstream: 'http://127.0.0.1:9', port: 0 },
    {
      retryDelaysMs: [20, 20],
      isDisposed: () => disposed,
      startFn: async () => {
        attempts++
        disposed = true
        const err = new Error('busy')
        err.code = 'EADDRINUSE'
        throw err
      },
    },
  )
  assert.equal(abortedResult, null)
  assert.equal(attempts, 1)

  // Non-EADDRINUSE fails immediately without retrying
  let nonBusyAttempts = 0
  await assert.rejects(
    () => startWireSanitizerProxyWithRetry(
      { upstream: 'http://127.0.0.1:9', port: 0 },
      {
        retryDelaysMs: [10, 10],
        startFn: async () => {
          nonBusyAttempts++
          const err = new Error('bad url')
          err.code = 'EINVAL'
          throw err
        },
      },
    ),
    /bad url/,
  )
  assert.equal(nonBusyAttempts, 1)
})
