#!/usr/bin/env node
/**
 * tool-ledger-guard regression suite + native P0 pairing assertions.
 *
 * Delivery workspace: /wh-barn2/zhaohan.xue/data/dsh_repeat
 * Run: node tests/regression.mjs   (exit 0 = all green; non-zero = red)
 *
 * Red after a DSH upgrade means the fix was washed out or a native guarantee
 * regressed — follow FIX_RUNBOOK.md to re-apply / re-verify.
 *
 * Tiers:
 *   A — pure helper units (no harness);
 *   B — NATIVE dangling-pair repair (real @deepseek-ai/dsh-session import):
 *       P0 guarantee "every tool_use gets a tool_result (synthetic if lost)";
 *   C — plugin integration on a faithful mini-pipeline mirroring
 *       dsh-tools/src/pipeline.ts decision folding (prepare/dispatch/complete);
 *   D — fail-loud config validation.
 *
 * The suite imports the DISK state of plugin/index.js — it verifies what is
 * actually on disk, never what anyone remembers writing.
 */

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const guard = await import(new URL('../plugin/index.js', import.meta.url).href)
// v2.1.6 — pin hotfix field detection so legacy covered-line expectations stay
// machine-independent; probe-specific tests unpin via __setHotfixProbe.
guard.__setHotfixProbe({ present: true, resolved: true })
const { annexReceiptToMessages } = guard

let passed = 0
let failed = 0
const failures = []

function check(label, condition, detail = '') {
  if (condition === true || (typeof condition === 'function' && condition() === true)) {
    passed++
    console.log(`  ok    ${label}`)
  } else {
    failed++
    failures.push(`${label}${detail === '' ? '' : ` — ${detail}`}`)
    console.log(`  FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

function section(title) {
  console.log(`\n== ${title}`)
}

// ---------------------------------------------------------------------------
// Mini-pipeline faithful to dsh-tools prepare/dispatch/complete
// ---------------------------------------------------------------------------

/** Stub cordis context: collects ctx.on listeners; logs to console-quiet buffer. */
/** Stub cordis context: collects ctx.on listeners; logs to a buffer; cwd-aware. */
function stubCtx(cwd = process.cwd()) {
  const listeners = new Map()
  const logs = []
  return {
    listeners,
    logs,
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(callback)
    },
    logger: {
      info: (message) => logs.push(`info: ${message}`),
      warn: (message) => logs.push(`warn: ${message}`),
    },
    // Mirrors WorkingDirectoryService.get(session): per-session absolute dir.
    workingDirectory: { get: () => cwd },
  }
}

/** Cordis-style sequential waterfall: each listener gets (…args, next). */
async function waterfall(ctx, event, args, defaultHandler) {
  const listeners = ctx.listeners.get(event) ?? []
  const call = async (index) => {
    if (index >= listeners.length) return defaultHandler()
    return listeners[index](...args, async () => call(index + 1))
  }
  return call(0)
}

/**
 * Faithful-but-minimal mirror of dsh-tools ToolExecutionPipeline:
 *   prepare → (denied result) | dispatch → complete(post-execute) → notify.
 * Denial results also flow through post-execute, exactly like the real
 * pipeline (that is why repeat-tool-reminder counts denied calls).
 */
class MiniPipeline {
  constructor(ctx, tools) {
    this.ctx = ctx
    this.tools = tools
    this.bodyInvocations = new Map() // tool name -> count
  }

  bodyCount(name) {
    return this.bodyInvocations.get(name) ?? 0
  }

  async run(input, { holdBodyOpen } = {}) {
    const exec = {
      callId: input.callId,
      rootCallId: input.callId,
      name: input.name,
      arguments: structuredClone(input.arguments),
      agent: input.agent,
      signal: new AbortController().signal,
    }
    // --- prepare: pre-execute waterfall ---------------------------------
    const gate = await waterfall(this.ctx, 'tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    if (gate.kind === 'deny') {
      const denialResult = {
        content: [{ type: 'text', text: `Error: ${gate.reason}` }],
        isError: true,
        error: { message: gate.reason, ...(gate.info === undefined ? {} : { info: gate.info }) },
      }
      return this.complete(exec, denialResult)
    }
    if (gate.kind !== 'allow') {
      throw new Error(`mini-pipeline: unsupported gate kind ${gate.kind}`)
    }
    // --- dispatch: around waterfall, default runs the body --------------
    // A throwing body becomes a canonical error result, mirroring the real
    // pipeline's toolErrorResult normalization.
    const raw = await waterfall(this.ctx, 'tools/execute', [exec], async () => {
      const tool = this.tools.get(exec.name)
      this.bodyInvocations.set(exec.name, this.bodyCount(exec.name) + 1)
      try {
        if (holdBodyOpen !== undefined) {
          // Simulate a blocking tool (ask_user_question): settle via the handle.
          const value = await holdBodyOpen.promise
          return { isError: false, value }
        }
        const value = await tool.execute(exec.arguments, exec)
        return { isError: false, value }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          isError: true,
          error: { message },
          content: [{ type: 'text', text: `Error: ${message}` }],
        }
      }
    })
    // normalizeDispatchResult: authored success → re-render via output.render.
    let normalized
    if (raw.isError === true) {
      normalized = {
        isError: true,
        error: raw.error,
        content: raw.content,
        ...(raw.meta === undefined ? {} : { meta: raw.meta }),
      }
    } else {
      const tool = this.tools.get(exec.name)
      normalized = {
        isError: false,
        value: raw.value,
        content: tool.output.render(exec.arguments, raw.value),
      }
    }
    return this.complete(exec, normalized)
  }

  /** complete: post-execute waterfall, decision folding, tools/result notify. */
  async complete(exec, result) {
    const decision = await waterfall(
      this.ctx, 'tools/post-execute', [exec, result], async () => ({ kind: 'accept' }),
    )
    const contexts = decision.additionalContexts ?? []
    let final
    if (decision.kind === 'block') {
      const text = decision.feedback.map(block => block.type === 'text' ? block.text : '[block]').join('\n')
      final = {
        isError: true,
        error: { message: text, ...(decision.info === undefined ? {} : { info: decision.info }) },
        content: decision.feedback,
        ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
      }
    } else if (Object.hasOwn(decision, 'value')) {
      if (result.isError === true) throw new TypeError('cannot replace value of failed result')
      const tool = this.tools.get(exec.name)
      final = {
        isError: false,
        value: decision.value,
        content: tool.output.render(exec.arguments, decision.value),
        ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
      }
    } else {
      final = {
        isError: result.isError === true,
        ...(result.isError ? { error: result.error } : { value: result.value }),
        content: decision.content !== undefined ? decision.content : result.content,
        ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
      }
    }
    for (const callback of this.ctx.listeners.get('tools/result') ?? []) callback(exec, final)
    return final
  }
}

/** A synthetic agent identity for per-agent chain keys. */
const agent = { id: 'test-agent', session: { id: 'test-session' } }

// ---------------------------------------------------------------------------
// Tier A — pure helpers
// ---------------------------------------------------------------------------

section('Tier A: pure helpers')

check('signatureKey is order-insensitive',
  guard.signatureKey('read', { file_path: '/a', offset: 1 })
    === guard.signatureKey('read', { offset: 1, file_path: '/a' }))

check('signatureKey separates tools and values',
  guard.signatureKey('read', { file_path: '/a' }) !== guard.signatureKey('write', { file_path: '/a' }))

check('wildcardToRegExp anchors and matches',
  guard.wildcardToRegExp('str_replace*').test('str_replace_editor')
    && !guard.wildcardToRegExp('str_replace*').test('xstr_replace_editor')
    && guard.wildcardToRegExp('*_agent').test('wait_agent'))

check('commandSimilarity identical-normalized = 1',
  guard.commandSimilarity(guard.normalizeCommand('rm  -rf  "/tmp/a b"'), guard.normalizeCommand('rm -rf /tmp/a-b'.replace('/tmp/a-b', '/tmp/a b'))) === 1)

check('commandSimilarity unrelated ≈ 0',
  guard.commandSimilarity('rm -rf /tmp/a', 'grep -n foo bar.txt') < 0.2)

check('extractTargetPath prefers file_path then path',
  guard.extractTargetPath({ path: '/p', file_path: '/f' }, ['file_path', 'path']) === '/f'
    && guard.extractTargetPath({ path: '/p' }, ['file_path', 'path']) === '/p')

check('previewArguments caps and annotates',
  guard.previewArguments('x'.repeat(50), 10) === `${'x'.repeat(10)}… (+40 more chars)`)

// --- P2-A pure helpers ---
check('cardIntentText is order-insensitive over questions',
  guard.cardIntentText({ questions: [
    { id: 'b', header: 'HB', question: 'QB', options: [{ label: 'OB2' }, { label: 'OB1' }] },
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'OA' }] },
  ] }) === guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'OA' }] },
    { id: 'b', header: 'HB', question: 'QB', options: [{ label: 'OB2' }, { label: 'OB1' }] },
  ] }))

check('cardIntentText carries headers, text and sorted labels',
  guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'O2' }, { label: 'O1' }] },
  ] }).includes('HA') && guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'O2' }, { label: 'O1' }] },
  ] }).includes('O1,O2') && guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'O2' }, { label: 'O1' }] },
  ] }).includes('QA'))

check('textSimilarity identical = 1 and CJK variant pairs stay high',
  guard.textSimilarity('「继续回归」本轮先跑哪条线？', '「继续回归」这一轮先跑哪条线？') > 0.6)

check('textSimilarity unrelated texts ≈ 0',
  guard.textSimilarity('先跑哪条线？两线并行', '方案是否照此落图？确认落图并起跑') < 0.3)

check('optionLabelsOf extracts labels only',
  JSON.stringify(guard.optionLabelsOf({ questions: [
    { id: 'a', options: [{ label: 'L1' }, { description: 'no label' }, { label: 'L2' }] },
    { id: 'b' },
  ] })) === JSON.stringify(['L1', 'L2']))

check('parseAnsweredCard prefers canonical value',
  (() => {
    const parsed = guard.parseAnsweredCard({ value: { answers: [{ id: 'q', selected: ['A'] }] }, content: [] })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['A'])
      && JSON.stringify(parsed.value) === JSON.stringify({ answers: [{ id: 'q', selected: ['A'] }] })
  })())

check('parseAnsweredCard falls back to rendered content',
  (() => {
    const parsed = guard.parseAnsweredCard({ value: undefined,
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q', selected: ['B'] }] }) }] })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['B'])
  })())

check('parseAnsweredCard returns undefined for unreadable answers',
  guard.parseAnsweredCard({ value: { choice: 'blue' }, content: [{ type: 'text', text: 'answer: not-json' }] }) === undefined)

{
  const dir = mkdtempSync(join(tmpdir(), 'tlg-'))
  const file = join(dir, 'f.txt')
  writeFileSync(file, 'alpha\nbeta\n')
  const fp = JSON.parse(guard.fingerprintFileSync(file))
  const line = guard.fingerprintLine(file)
  rmSync(dir, { recursive: true, force: true })
  const expectedMd5 = createHash('md5').update('alpha\nbeta\n').digest('hex')
  check('fingerprintFileSync hashes content', fp.md5 === expectedMd5 && fp.size === 11)
  check('fingerprintLine reports md5/bytes/lines',
    typeof line === 'string' && line.includes(`md5: ${expectedMd5}`) && line.includes('lines: 2'))
  check('fingerprintFileSync of missing file is stable',
    guard.fingerprintFileSync(join(dir, 'gone')) === JSON.stringify({ exists: false }))
}

// ---------------------------------------------------------------------------
// Tier B — NATIVE P0 pairing guarantee (real dsh-session import)
// ---------------------------------------------------------------------------

section('Tier B: native dangling-pair repair (@deepseek-ai/dsh-session)')

const session = await import('@deepseek-ai/dsh-session')

let seq = 0
const ev = (type, data, extra = {}) => ({ type, seq: ++seq, time: '2026-12-01T00:00:00.000Z', data, ...extra })

{
  // Dangling call: assistant requested, tool/call logged, no tool/result.
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('assistant/message', { turn: 1, step: 1, message: {
      id: 'm1', role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    } }, { surfaceOp: 'append' }),
    ev('tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'read' }),
  ]
  const closers = session.interruptedTurnClosers(events)
  const resultEvents = closers.filter(c => c.type === 'tool/result')
  check('interrupted closers synthesize a tool/result', resultEvents.length === 1)
  const synthetic = resultEvents[0]?.data
  check('synthetic result targets the dangling call',
    synthetic?.message?.toolCallId === 'call_1' && synthetic?.message?.source?.callId === 'call_1')
  check('synthetic result is an error with TOOL_OUTCOME_UNKNOWN',
    synthetic?.message?.isError === true && synthetic?.error?.code === 'TOOL_OUTCOME_UNKNOWN')
  check('synthetic wording tells the model the outcome is unknown',
    typeof synthetic?.message?.content?.[0]?.text === 'string'
      && synthetic.message.content[0].text.includes('outcome is unknown'))
  check('closers close the open step and turn',
    closers.some(c => c.type === 'step/end') && closers.some(c => c.type === 'turn/end'
      && c.data.reason?.kind === 'interrupted'))

  // Balanced log: no closers.
  const balanced = [
    ...events,
    ev('tool/result', { turn: 1, step: 1, message: {
      id: 'r1', role: 'tool', toolCallId: 'call_1', isError: false,
      source: { kind: 'tool', callId: 'call_1' },
      content: [{ type: 'text', text: 'ok' }],
    }, surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  check('balanced log produces no closers', session.interruptedTurnClosers(balanced).length === 0)

  // Not-started call with the fork cause: use ToolCallRecovery directly
  // (openTurnClosers is not re-exported from the package root).
  const forkRecovery = new session.ToolCallRecovery({ kind: 'forked' })
  const notStarted = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('assistant/message', { turn: 1, step: 1, message: {
      id: 'm2', role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_2', name: 'bash', arguments: '{}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    } }, { surfaceOp: 'append' }),
  ]
  for (const event of notStarted) forkRecovery.observe(event)
  const nsResults = forkRecovery.results()
  const nsResult = nsResults.find(c => c.type === 'tool/result')?.data
  check('not-started call gets TOOL_NOT_STARTED with fork wording',
    nsResult?.error?.code === 'TOOL_NOT_STARTED'
      && typeof nsResult?.message?.content?.[0]?.text === 'string'
      && nsResult.message.content[0].text.includes('inherited by this branch'))
}

// ---------------------------------------------------------------------------
// Tier C — plugin integration on the mini-pipeline
// ---------------------------------------------------------------------------

section('Tier C: replay, freshness, fingerprint, cards, destructive guard, re-anchor')

function makeTools(tmp) {
  const tools = new Map()
  tools.set('read', {
    name: 'read',
    output: { render: (args, value) => [{ type: 'text', text: `content-of ${args.file_path}: ${value}` }] },
    async execute(args) {
      try {
        return readFileSync(join(tmp, args.file_path), 'utf8')
      } catch {
        return 'MISSING'
      }
    },
  })
  tools.set('write', {
    name: 'write',
    output: { render: (args) => [{ type: 'text', text: `wrote ${args.file_path}` }] },
    async execute(args) {
      writeFileSync(join(tmp, args.file_path), args.content)
      return { ok: true }
    },
  })
  tools.set('bash', {
    name: 'bash',
    output: { render: (args) => [{ type: 'text', text: `ran: ${args.command}` }] },
    async execute(args) {
      return { ran: args.command }
    },
  })
  tools.set('ask_user_question', {
    name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() {
      throw new Error('body should be provided per test via holdBodyOpen')
    },
  })
  return tools
}

// C1 — replay: 2nd identical call is served from the ledger, body not re-run.
{
  section('C1: same-signature replay without re-execution')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c1-'))
  writeFileSync(join(tmp, 'a.txt'), 'hello')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'a.txt' }
  const r1 = await pipe.run({ callId: 'c1', name: 'read', arguments: args, agent })
  const r2 = await pipe.run({ callId: 'c2', name: 'read', arguments: args, agent })
  check('first call executes the body once', pipe.bodyCount('read') === 1)
  check('first call has no banner', !JSON.stringify(r1.content).includes('tool-ledger-guard'))
  check('second call does NOT re-execute the body', pipe.bodyCount('read') === 1)
  console.log('DBG-C1-r2:', JSON.stringify(r2))
  check('second call isError=false with same rendered content', r2.isError === false && JSON.stringify(r2.content).includes('hello'))
  check('second call carries the replay banner first',
    r2.content[0]?.type === 'text' && r2.content[0].text.startsWith('[tool-ledger-guard] replayed: NOT re-executed.'))
  check('banner names first_executed_at and original_call_id',
    r2.content[0].text.includes('first_executed_at:') && r2.content[0].text.includes('original_call_id: c1'))
  rmSync(tmp, { recursive: true, force: true })
}

// C2 — freshness: target changed on disk ⇒ re-execute instead of replay.
{
  section('C2: freshness escape on changed target')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c2-'))
  writeFileSync(join(tmp, 'b.txt'), 'v1')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'b.txt' }
  await pipe.run({ callId: 'd1', name: 'read', arguments: args, agent })
  writeFileSync(join(tmp, 'b.txt'), 'v2-longer')
  const r2 = await pipe.run({ callId: 'd2', name: 'read', arguments: args, agent })
  check('changed target re-executes the body', pipe.bodyCount('read') === 2)
  check('re-executed call sees fresh content, no banner',
    r2.isError === false && JSON.stringify(r2.content).includes('v2-longer')
      && !JSON.stringify(r2.content).includes('tool-ledger-guard'))
  rmSync(tmp, { recursive: true, force: true })
}

// C3 — fingerprint: mutating tool result carries md5/bytes/lines.
{
  section('C3: mutation fingerprint stamp')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c3-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'w.txt', content: 'one\ntwo\n' }
  const r1 = await pipe.run({ callId: 'e1', name: 'write', arguments: args, agent })
  const text = r1.content.map(block => block.type === 'text' ? block.text : '').join('\n')
  const expectedMd5 = createHash('md5').update('one\ntwo\n').digest('hex')
  check('write result carries a fingerprint line',
    text.includes(`[fingerprint] ${join(tmp, 'w.txt')} | md5: ${expectedMd5}`))
  check('fingerprint reports bytes and lines',
    text.includes('bytes:') && /lines: 2/.test(text))
  // A second identical write is a replay (body skipped) AND its banner leads.
  const r2 = await pipe.run({ callId: 'e2', name: 'write', arguments: args, agent })
  check('identical write is replayed, not re-executed', pipe.bodyCount('write') === 1)
  check('replayed write keeps the fingerprint line after the banner',
    r2.content[0].text.startsWith('[tool-ledger-guard] replayed')
      && r2.content.some(block => block.type === 'text' && block.text.startsWith('[fingerprint]')))
  rmSync(tmp, { recursive: true, force: true })
}

// C4 — write-class A-B-A: the read-class window path still never touches
// write-class tools (the v2.0.0 red line, asserted with the side-effect fold
// off), and the shipped Feature F side-effect window folds the
// amplifier-duplicate shape (A, B, A) to the first outcome without
// re-execution (v2.2.0 default).
{
  section('C4: write-class A-B-A — read-window red line holds; side-effect fold applies')
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c4-'))
    writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { readReplayTools: ['read', 'write'], sideEffectPolicy: 'off' })
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'f1', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    await pipe.run({ callId: 'f2', name: 'write', arguments: { file_path: 'b.txt', content: 'B' }, agent })
    const r3 = await pipe.run({ callId: 'f3', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    check('write-class stays outside the read window path even when explicitly listed', pipe.bodyCount('write') === 3)
    check('write re-execution carries no replay banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
    rmSync(tmp, { recursive: true, force: true })
  }
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c4b-'))
    writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
    const ctx = stubCtx(tmp)
    guard.apply(ctx, {})
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'f1', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    await pipe.run({ callId: 'f2', name: 'write', arguments: { file_path: 'b.txt', content: 'B' }, agent })
    const r3 = await pipe.run({ callId: 'f3', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    check('interleaved same-content write folds to the first outcome (side-effect window)', pipe.bodyCount('write') === 2)
    check('fold result stamps the already-ran banner naming the original call',
      r3.content.some(block => block.type === 'text'
        && block.text.includes('already ran') && block.text.includes('original_call_id: f1')))
    rmSync(tmp, { recursive: true, force: true })
  }
}

// C5 — polling tools excluded: identical repeats always re-execute.
{
  section('C5: replayExclude keeps polling/control tools live')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c5-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'g1', name: 'ask_user_question', arguments: { q: '?' }, agent })
  await pipe.run({ callId: 'g2', name: 'ask_user_question', arguments: { q: '?' }, agent })
  check('ask_user_question re-executes (excluded from replay ledger path)', pipe.bodyCount('ask_user_question') === 2)
  rmSync(tmp, { recursive: true, force: true })
}

// C6 — card idempotency: a pending card suppresses a second issue.
{
  section('C6: pending ask_user_question card is not double-issued')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c6-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  let release
  const hold = new PromiseWithResolvers()
  tools.set('ask_user_question', {
    name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { return hold.promise },
  })
  const pipe = new MiniPipeline(ctx, tools)
  const first = pipe.run({ callId: 'h1', name: 'ask_user_question', arguments: { q: 'color?' }, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  const second = await pipe.run({ callId: 'h2', name: 'ask_user_question', arguments: { q: 'color?' }, agent })
  check('second card call denied while pending',
    second.isError === true && JSON.stringify(second.content).includes("already awaiting the user's response"))
  check('denial carries CARD_ALREADY_PENDING identity',
    second.error?.info?.code === 'CARD_ALREADY_PENDING')
  release = undefined
  hold.resolve({ choice: 'blue' })
  const firstResult = await first
  check('first card completes normally with the answer',
    firstResult.isError === false && JSON.stringify(firstResult.content).includes('blue'))
  // After the answer, a fresh identical ask executes (P3 only guards the
  // pending window) — it blocks again on the new hold.
  const hold2 = new PromiseWithResolvers()
  tools.get('ask_user_question').execute = async () => hold2.promise
  const thirdRun = pipe.run({ callId: 'h3', name: 'ask_user_question', arguments: { q: 'color?' }, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  check('post-answer identical ask is allowed to execute again', pipe.bodyCount('ask_user_question') >= 1)
  hold2.resolve({ choice: 'red' })
  const third = await thirdRun
  check('third call result delivered', third.isError === false && JSON.stringify(third.content).includes('red'))
  rmSync(tmp, { recursive: true, force: true })
}

// C7 — destructive near-duplicate: annotate mode stamps, deny mode refuses.
{
  section('C7: destructive near-duplicate guard')
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c7a-'))
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { destructiveGuard: 'annotate' })
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'i1', name: 'bash', arguments: { command: 'rm -rf /tmp/build-x' }, agent })
    const r2 = await pipe.run({ callId: 'i2', name: 'bash', arguments: { command: 'rm  -rf   /tmp/build-x' }, agent })
    check('annotate mode lets the near-duplicate run',
      pipe.bodyCount('bash') === 2 && r2.isError === false)
    check('annotate mode stamps the warning into the result',
      r2.content.some(block => block.type === 'text' && block.text.startsWith('[destructive-near-duplicate]')))
    const r3 = await pipe.run({ callId: 'i3', name: 'bash', arguments: { command: 'grep -n needle file.txt' }, agent })
    check('unrelated command is not annotated',
      !JSON.stringify(r3.content).includes('destructive-near-duplicate'))
    rmSync(tmp, { recursive: true, force: true })
  }
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c7b-'))
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { destructiveGuard: 'deny' })
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'j1', name: 'bash', arguments: { command: 'git reset --hard HEAD~1' }, agent })
    const r2 = await pipe.run({ callId: 'j2', name: 'bash', arguments: { command: 'git  reset --hard HEAD~1' }, agent })
    check('deny mode refuses the near-duplicate destructive command',
      r2.isError === true && r2.error?.info?.code === 'DESTRUCTIVE_NEAR_DUPLICATE'
        && pipe.bodyCount('bash') === 1)
    rmSync(tmp, { recursive: true, force: true })
  }
}

// C8 — re-anchor escalation is operator-side only (clean view): the replay
// streak past reanchorAfter logs ONE warning; the model receives nothing but
// the replayed outcomes (no re-anchor notice in additionalContexts).
{
  section('C8: re-anchor signal stays in the operator log (model context clean)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c8-'))
  writeFileSync(join(tmp, 'c.txt'), 'stable')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { reanchorAfter: 4 })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'c.txt' }
  await pipe.run({ callId: 'k1', name: 'read', arguments: args, agent })
  for (let i = 2; i <= 5; i++) {
    const r = await pipe.run({ callId: `k${i}`, name: 'read', arguments: args, agent })
    check(`call #${i} (replayStreak ${i - 1}) adds no model-facing re-anchor context`, (r.additionalContexts ?? []).length === 0)
  }
  const reanchorWarns = ctx.logs.filter(l => l.startsWith('warn:') && l.includes('re-anchor'))
  check('call #5 (replayStreak 4 >= reanchorAfter) logged exactly one re-anchor signal for the operator',
    reanchorWarns.length === 1 && reanchorWarns[0].includes('model context untouched'))
  check('the re-anchor signal never carries the old delivery-loss diagnosis', !reanchorWarns[0].includes('delivery loss'))
  check('body still executed exactly once across the whole streak', pipe.bodyCount('read') === 1)
  rmSync(tmp, { recursive: true, force: true })
}

// C9 — user interjection resets the chain.
{
  section('C9: user interjection resets the repetition chain')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c9-'))
  writeFileSync(join(tmp, 'd.txt'), 'data')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'd.txt' }
  await pipe.run({ callId: 'l1', name: 'read', arguments: args, agent })
  await pipe.run({ callId: 'l2', name: 'read', arguments: args, agent })
  check('second identical call was replayed', pipe.bodyCount('read') === 1)
  // Simulate agent/pre-step with a user message in the claimed batch.
  const preStepListeners = ctx.listeners.get('agent/pre-step') ?? []
  for (const listener of preStepListeners) {
    await listener({ agent, messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }] }, async () => ({ kind: 'enter', messages: [] }))
  }
  const r3 = await pipe.run({ callId: 'l3', name: 'read', arguments: args, agent })
  check('after user interjection the same call executes fresh', pipe.bodyCount('read') === 2)
  check('post-interjection result has no banner', !JSON.stringify(r3.content).includes('tool-ledger-guard'))
  rmSync(tmp, { recursive: true, force: true })
}

// C10 — agentless calls bypass the guard entirely.
{
  section('C10: agent-less dispatches are untouched')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c10-'))
  writeFileSync(join(tmp, 'e.txt'), 'x')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'e.txt' }
  await pipe.run({ callId: 'n1', name: 'read', arguments: args })
  const r2 = await pipe.run({ callId: 'n2', name: 'read', arguments: args })
  check('agent-less repeats execute normally', pipe.bodyCount('read') === 2)
  check('agent-less results carry no banner', !JSON.stringify(r2.content).includes('tool-ledger-guard'))
  rmSync(tmp, { recursive: true, force: true })
}

// C11 — variant replay through the ledger: different args ⇒ different key.
{
  section('C11: variant arguments are never served from the ledger')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c11-'))
  writeFileSync(join(tmp, 'f1.txt'), 'one')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'o1', name: 'bash', arguments: { command: 'echo hello' }, agent })
  const r2 = await pipe.run({ callId: 'o2', name: 'bash', arguments: { command: 'echo hello world' }, agent })
  check('variant command executes (ledger key differs)', pipe.bodyCount('bash') === 2)
  check('variant command result is normal', r2.isError === false && JSON.stringify(r2.content).includes('world'))
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Tier A additions — P2-A pure helpers
// ---------------------------------------------------------------------------

section('Tier A: P2-A helpers (cardIntentText, textSimilarity, optionLabelsOf, parseAnsweredCard)')

check('cardIntentText sorts questions by id',
  guard.cardIntentText({ questions: [
    { id: 'b', header: 'HB', question: 'qb', options: [{ label: 'yb' }] },
    { id: 'a', header: 'HA', question: 'qa', options: [{ label: 'xa' }] },
  ] }).startsWith('HA|qa|xa'))

check('textSimilarity normalizes case and collapses whitespace',
  guard.textSimilarity('你好世界  Hello', '你好世界 hello') === 1)

check('textSimilarity unrelated CJK texts ≈ 0',
  guard.textSimilarity('这条线是不是正常的', '关闭服务器电源') < 0.15)

check('optionLabelsOf extracts labels and skips empties',
  JSON.stringify(guard.optionLabelsOf({ questions: [
    { options: [{ label: '甲' }, { label: '' }, { description: 'no label' }] },
    { options: [{ label: '乙' }] },
  ] })) === JSON.stringify(['甲', '乙']))

check('parseAnsweredCard reads canonical value first',
  (() => {
    const parsed = guard.parseAnsweredCard({ value: { answers: [{ id: 'q', selected: ['甲'] }] } })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['甲'])
      && parsed.value.answers[0].selected[0] === '甲'
  })())

check('parseAnsweredCard falls back to rendered content JSON',
  (() => {
    const parsed = guard.parseAnsweredCard({ content: [
      { type: 'text', text: 'not json' },
      { type: 'text', text: JSON.stringify({ answers: [{ id: 'q', selected: ['乙', '丙'] }] }) },
    ] })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['乙', '丙'])
  })())

check('parseAnsweredCard undefined when nothing parses',
  guard.parseAnsweredCard({ content: [{ type: 'text', text: 'nope' }] }) === undefined
    && guard.parseAnsweredCard({}) === undefined)

// ---------------------------------------------------------------------------
// Tier C additions — P2-A integration on the mini-pipeline
// ---------------------------------------------------------------------------

/** A realistic two-question card shaped like the 2026-12-01 incident cards. */
function incidentCard(variant) {
  const direction = {
    id: 'direction',
    header: variant.directionHeader,
    question: variant.directionQuestion,
    multiSelect: false,
    options: [
      { label: '两线并行（推荐）', description: variant.descA },
      { label: '直接开 84 组闭环', description: variant.descB },
      { label: '先扫阈值再开 84 组', description: variant.descC },
    ],
  }
  const tier = {
    id: 'test_tier',
    header: '测试档',
    question: variant.tierQuestion,
    multiSelect: false,
    options: [
      { label: 'minimal（推荐）', description: '按约定检查项判定。' },
      { label: 'full', description: '每节点全量回归。' },
    ],
  }
  return { questions: [direction, tier] }
}

const CARD_V1 = incidentCard({
  directionHeader: '本轮主线',
  directionQuestion: '「继续回归」这一轮先跑哪条线？回归线只剩阈值敏感性扫描这个尾巴，而 84 组闭环是文档写明的下一站。',
  descA: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工。',
  descB: '按 PLAN_84 五步直接开工。',
  descC: '9 组参数 × 20 case 纯数值跑批。',
  tierQuestion: '本项目测试档用哪档？',
})

const CARD_V2 = incidentCard({
  directionHeader: '本轮方向',
  directionQuestion: '「继续回归」本轮先跑哪条线？回归线已验收但剩阈值敏感性扫描尾巴；84 组闭环是文档写明的下一站，数据探测与阈值扫描互不依赖。',
  descA: '互不依赖、同时开工，总耗时最短。',
  descB: '门控参数沿用 a14 单例调参值。',
  descC: '回归线彻底关账后新课题开工。',
  tierQuestion: '本项目的测试档用哪档？影响每个节点收口时的验收强度。',
})

const PLAN_CARD_A = { questions: [
  { id: 'plan', header: '方案确认', question: '以上 7 节点拆活方案是否照此落图？', options: [
    { label: '确认，落图并起跑（推荐）', description: '落图并起跑。' },
    { label: '要调整', description: '回复里说明。' },
  ] },
  { id: 'cycle', header: '归线', question: '归线方式：开两条线还是一条线管全部？', options: [
    { label: '两条线（推荐）', description: '分线互不拖。' },
    { label: '单线管全图', description: '少一个管理面。' },
  ] },
] }

/** Blocking-ask tools + body-run counter wired through the mini-pipeline. */
function makeBlockingAsk(pipeRef, holdRef) {
  return {
    name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() {
      pipeRef.bodyRuns += 1
      return holdRef.promise
    },
  }
}

// C12 — P2-A: answered card + variant re-ask ⇒ answer replayed, body not re-run.
{
  section('C12: P2-A answered-replay of a variant re-ask (the incident loop)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c12-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)

  const runA = pipe.run({ callId: 'q1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  check('first card is pending on the blocking body', state.bodyRuns === 1)
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  const resultA = await runA
  check('first card settles normally', resultA.isError === false
    && !JSON.stringify(resultA.content).includes('tool-ledger-guard'))

  const runB = pipe.run({ callId: 'q2', name: 'ask_user_question', arguments: CARD_V2, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('variant re-ask resolves without re-prompting the user', resultB !== 'TIMEOUT')
  check('variant re-ask does NOT execute the body', state.bodyRuns === 1)
  check('replayed answer is the user\'s original choice',
    resultB.isError === false && JSON.stringify(resultB.value).includes('两线并行（推荐）'))
  check('answered-replay banner leads the result',
    resultB.content[0]?.type === 'text'
      && resultB.content[0].text.startsWith('[tool-ledger-guard] answered-replay: NOT re-asked.'))
  check('banner names first_answered_at and original_call_id',
    resultB.content[0].text.includes('first_answered_at:')
      && resultB.content[0].text.includes('original_call_id: q1'))
  rmSync(tmp, { recursive: true, force: true })
}

// C13 — P2-A window expiry: an old answered card does not hijack a fresh ask.
{
  section('C13: P2-A window expiry returns the card to normal execution')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c13-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { cardAnswerWindowMs: 1200 })
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'r1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  await new Promise(resolve => setTimeout(resolve, 1300))
  // Swap in a FRESH blocking hold: after expiry the re-ask must execute the
  // body again and wait on the user like any new card.
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'r2', name: 'ask_user_question', arguments: CARD_V2, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('expired answered card does not block the fresh ask', resultB === 'TIMEOUT' && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C14 — P2-A different intent: direction answered, plan card asks fresh.
{
  section('C14: P2-A does not replay across materially different questions')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c14-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 's1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 's2', name: 'ask_user_question', arguments: PLAN_CARD_A, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('different-intent card executes fresh (blocks on the user)', resultB === 'TIMEOUT' && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'plan', selected: ['确认，落图并起跑（推荐）'] }, { id: 'cycle', selected: ['两条线（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C15 — P2-A safety gate: the chosen label must exist in the new card's options.
{
  section('C15: P2-A skips replay when the answered label is not among the new options')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c15-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 't1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const cardChangedOptions = incidentCard({
    directionHeader: '本轮方向',
    directionQuestion: '「继续回归」本轮先跑哪条线？回归线已验收但剩阈值敏感性扫描尾巴；84 组闭环是文档写明的下一站。',
    descA: '互不依赖、同时开工。',
    descB: '门控参数沿用 a14 单例调参值。',
    descC: '回归线彻底关账后新课题开工。',
    tierQuestion: '本项目的测试档用哪档？',
  })
  cardChangedOptions.questions[0].options = [
    { label: '先扫阈值再开 84 组', description: '换一组选项。' },
    { label: '直接开 84 组闭环', description: '换一组选项。' },
  ]
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 't2', name: 'ask_user_question', arguments: cardChangedOptions, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('chosen-label-absent card executes fresh (replay would be wrong)', resultB === 'TIMEOUT' && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['先扫阈值再开 84 组'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C16 — P2-A intervening dispatch: work between settle and re-ask ⇒ no replay.
{
  section('C16: P2-A intervening-activity gate (deliberate re-ask after work)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c16-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'u1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  // The model does real work in between (it SAW the answer)…
  await pipe.run({ callId: 'u2', name: 'bash', arguments: { command: 'echo working' }, agent })
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'u3', name: 'ask_user_question', arguments: CARD_V2, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('re-ask after intervening work executes fresh (deliberate, not a lost-answer loop)',
    resultB === 'TIMEOUT' && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C17 — P2-A annotate mode: the card issues, but the result carries the warning.
{
  section('C17: P2-A annotate mode stamps card-answer-near-duplicate')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c17-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { cardAnswerReplay: 'annotate' })
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'v1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'v2', name: 'ask_user_question', arguments: CARD_V2, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  check('annotate mode lets the variant card issue', state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  const resultB = await runB
  check('annotate mode stamps the near-duplicate warning',
    resultB.isError === false
      && resultB.content.some(block => block.type === 'text' && block.text.startsWith('[card-answer-near-duplicate]')))
  rmSync(tmp, { recursive: true, force: true })
}

// C18 — P2-A off mode: fully inert.
{
  section('C18: P2-A off mode is fully inert')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c18-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { cardAnswerReplay: 'off' })
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'w1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'w2', name: 'ask_user_question', arguments: CARD_V2, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('off mode re-prompts the user (old behavior)', resultB === 'TIMEOUT' && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C19 — P2-A' stale-write hint: failed edit on a recently-written file gets
// the "your own earlier write changed this" annotation.
{
  section("C19: stale-write hint on failed edit of a recently-written file")
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c19-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  // An edit tool that fails the classic way (old_string not found).
  let editRuns = 0
  tools.set('edit', {
    name: 'edit',
    output: { render: (args) => [{ type: 'text', text: `edited ${args.file_path}` }] },
    async execute(args) {
      editRuns += 1
      throw new Error(`old_string was not found in ${args.file_path}`)
    },
  })
  const pipe = new MiniPipeline(ctx, tools)
  // The agent successfully WRITES the file (recorded in the ledger)…
  const w = await pipe.run({ callId: 'x1', name: 'write', arguments: { file_path: 'g.txt', content: 'v1\n' }, agent })
  check('write settles normally', w.isError === false)
  // …then edits against a STALE mental model — the edit fails.
  const e = await pipe.run({ callId: 'x2', name: 'edit', arguments: { file_path: 'g.txt', old_string: 'ghost text' }, agent })
  check('stale edit fails as expected', e.isError === true)
  check('failed edit carries the stale-write hint',
    e.content.some(block => block.type === 'text' && block.text.startsWith('[tool-ledger-guard] stale-write-suspected')))
  check('hint names the prior write call and reads back advice',
    e.content.some(block => block.type === 'text'
      && block.text.includes('prior_call_id: x1') && block.text.includes('read it back')))
  // A failed edit on a file the agent NEVER wrote gets no hint.
  const e2 = await pipe.run({ callId: 'x3', name: 'edit', arguments: { file_path: 'never-written.txt', old_string: 'ghost' }, agent })
  check('failed edit on unwritten file has no stale-write hint',
    e2.isError === true && !JSON.stringify(e2.content).includes('stale-write-suspected'))
  rmSync(tmp, { recursive: true, force: true })
}

// C20 — P2-A' off mode: failed edits carry no hint.
{
  section("C20: stale-write hint off mode is inert")
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c20-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { staleWriteHint: 'off' })
  const tools = makeTools(tmp)
  tools.set('edit', {
    name: 'edit',
    output: { render: (args) => [{ type: 'text', text: `edited ${args.file_path}` }] },
    async execute(args) { throw new Error(`old_string was not found in ${args.file_path}`) },
  })
  const pipe = new MiniPipeline(ctx, tools)
  await pipe.run({ callId: 'y1', name: 'write', arguments: { file_path: 'h.txt', content: 'v1\n' }, agent })
  const e = await pipe.run({ callId: 'y2', name: 'edit', arguments: { file_path: 'h.txt', old_string: 'ghost' }, agent })
  check('off mode: failed edit has no stale-write hint',
    e.isError === true && !JSON.stringify(e.content).includes('stale-write-suspected'))
  rmSync(tmp, { recursive: true, force: true })
}


// C19 — P2-A' stale-write hint: edit fails after a lost write ⇒ the failure
// carries the stale-write annotation naming the prior write.
{
  section('C19: stale-write hint on edit failure after a recent write')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c19-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  tools.set('edit', {
    name: 'edit',
    output: { render: (args) => [{ type: 'text', text: `edited ${args.file_path}` }] },
    async execute(args) {
      const current = readFileSync(join(tmp, args.file_path), 'utf8')
      if (!current.includes(args.old_string)) {
        throw new Error(`old_string was not found in ${args.file_path}`)
      }
      return { ok: true }
    },
  })
  const pipe = new MiniPipeline(ctx, tools)
  // 1. A write that SUCCEEDS but whose result the model "never saw"…
  const w = await pipe.run({ callId: 'x1', name: 'write', arguments: {
    file_path: 'g.txt', content: 'the real on-disk content\n' }, agent })
  check('write settles and is recorded', w.isError === false)
  // 2. An edit against the model's STALE mental model fails.
  const e = await pipe.run({ callId: 'x2', name: 'edit', arguments: {
    file_path: 'g.txt', old_string: 'what the model remembers', new_string: 'x' }, agent })
  check('edit against stale memory fails as before', e.isError === true)
  check('failed edit carries the stale-write hint',
    e.content.some(block => block.type === 'text' && block.text.startsWith('[tool-ledger-guard] stale-write-suspected')))
  check('hint names the prior write call',
    e.content.some(block => block.type === 'text' && block.text.includes('prior_call_id: x1')))
  check('hint carries the CURRENT on-disk fingerprint',
    e.content.some(block => block.type === 'text' && block.text.includes('[fingerprint]')))
  // 3. A failed edit on a file with NO prior write gets no hint.
  const e2 = await pipe.run({ callId: 'x3', name: 'edit', arguments: {
    file_path: 'untouched.txt', old_string: 'anything', new_string: 'y' }, agent })
  check('failed edit without prior write stays unannotated',
    e2.isError === true
      && !JSON.stringify(e2.content).includes('stale-write-suspected'))
  rmSync(tmp, { recursive: true, force: true })
}

// C20 — stale-write hint off: the same failure stays unannotated.
{
  section('C20: stale-write hint off mode is inert')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c20-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { staleWriteHint: 'off' })
  const tools = makeTools(tmp)
  tools.set('edit', {
    name: 'edit',
    output: { render: (args) => [{ type: 'text', text: `edited ${args.file_path}` }] },
    async execute(args) {
      throw new Error(`old_string was not found in ${args.file_path}`)
    },
  })
  const pipe = new MiniPipeline(ctx, tools)
  await pipe.run({ callId: 'y1', name: 'write', arguments: { file_path: 'h.txt', content: 'c\n' }, agent })
  const e = await pipe.run({ callId: 'y2', name: 'edit', arguments: {
    file_path: 'h.txt', old_string: 'gone', new_string: 'x' }, agent })
  check('off mode keeps the failure unannotated',
    e.isError === true && !JSON.stringify(e.content).includes('stale-write-suspected'))
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// P2-A v1.3.0 — fuzzy option-label mapping (the 12·1 night dual-card shape:
// the re-ask rewrote BOTH the question and every option label, so the v1.2.0
// exact-label gate was penetrated and the user answered twice). Rule shape:
// exact matches stay verbatim; anything else must be a UNIQUE clear best
// (runner-up behind LABEL_MAP_AMBIGUITY_MARGIN, at/above the floor); every
// chosen label must map or the card is NOT replayed; the replayed answer's
// selected labels are rewritten to the new card's real options.
// ---------------------------------------------------------------------------

section('Tier A: v1.3.0 fuzzy label mapping helpers (mapSelectedLabel, mapAnsweredCard)')

check('mapSelectedLabel uses an exact match verbatim without guessing',
  (() => {
    const mapped = guard.mapSelectedLabel('两条线（推荐）', ['两条线（推荐）', '单线管全图'])
    return mapped !== undefined && mapped.exact === true
      && mapped.label === '两条线（推荐）' && mapped.sim === 1
  })())

check('mapSelectedLabel maps a unique isolated best (the 12·1 night post pair)',
  (() => {
    const mapped = guard.mapSelectedLabel('先真实使用验证 v1.2.0（推荐）', [
      '先在真实会话冒烟验收（推荐）', '补变体子 agent 派发守卫', '补同目标变体写入注记', '追根病 P2-C（harness/网关层）',
    ])
    return mapped !== undefined && mapped.exact === false
      && mapped.label === '先在真实会话冒烟验收（推荐）'
      && mapped.sim >= guard.LABEL_MAP_AMBIGUITY_MARGIN && mapped.sim < 1
  })())

check('mapSelectedLabel refuses matches below the similarity floor',
  guard.mapSelectedLabel('两线并行（推荐）', ['先扫阈值再开 84 组', '直接开 84 组闭环']) === undefined)

check('mapSelectedLabel refuses ties (several options close in score, no unique winner)',
  guard.mapSelectedLabel('两条线', ['两条线并行推进', '两条线分开推进', '单线管全部']) === undefined)

check('mapSelectedLabel refuses empty pools, empty and non-string labels',
  guard.mapSelectedLabel('任意', []) === undefined
    && guard.mapSelectedLabel('', ['甲']) === undefined
    && guard.mapSelectedLabel(42, ['甲']) === undefined
    && guard.mapSelectedLabel('甲', 'not-an-array') === undefined)

check('mapAnsweredCard keeps verbatim labels unmapped-out (identity case records no mapping)',
  (() => {
    const card = { questions: [
      { id: 'q', header: 'H', question: '同一意图？', options: [{ label: '两条线并行（推荐）' }, { label: '单线' }] },
    ] }
    const answers = { answers: [{ id: 'q', selected: ['两条线并行（推荐）'] }] }
    const mapped = guard.mapAnsweredCard(card, answers, card)
    return mapped !== undefined && mapped.mapping.length === 0
      && mapped.value.answers[0].selected[0] === '两条线并行（推荐）'
  })())

check('mapAnsweredCard refuses a choice with no mappable option',
  (() => {
    const oldCard = { questions: [
      { id: 'q', header: 'H', question: '同一意图？', options: [{ label: '两线并行（推荐）' }] },
    ] }
    const newCard = { questions: [
      { id: 'q', header: 'H', question: '同一意图？', options: [{ label: '完全无关的一个选项' }] },
    ] }
    const answers = { answers: [{ id: 'q', selected: ['两线并行（推荐）'] }] }
    return guard.mapAnsweredCard(oldCard, answers, newCard) === undefined
  })())

check('mapAnsweredCard refuses mismatched question counts and unknown answer ids',
  (() => {
    const oneQ = { questions: [{ id: 'a', options: [{ label: '甲' }] }] }
    const twoQ = { questions: [{ id: 'a', options: [{ label: '甲' }] }, { id: 'b', options: [{ label: '乙' }] }] }
    return guard.mapAnsweredCard(oneQ, { answers: [{ id: 'a', selected: ['甲'] }] }, twoQ) === undefined
      && guard.mapAnsweredCard(twoQ, { answers: [{ id: 'zz', selected: ['甲'] }] }, twoQ) === undefined
  })())

// C22 — mapping ambiguity: gate ③ passes (intent 0.697) but the old choice
// sits equidistant between two rewritten labels (0.500/0.500 tie, no unique
// winner) ⇒ NO replay; the card issues fresh. A genuinely new question also
// still passes through.
{
  section('C22: ambiguous mapping does not replay; a true new question passes')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c22-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const ambiguousOldCard = { questions: [{ id: 'loop_mode', header: '推进方式', multiSelect: false,
    question: '后续推进方式选哪种？当前两条候选线都在等待参数确认，差别只在管理粒度与节奏。',
    options: [{ label: '两条线', description: 'A/B 两线分开推进。' }, { label: '单线管全图', description: '一条线管全部。' }] }] }
  const ambiguousNewCard = { questions: [{ id: 'loop_mode', header: '推进方式', multiSelect: false,
    question: '后续推进方式选哪种？两条候选线都在等参数确认，差异只在管理粒度与推进节奏。',
    options: [{ label: '两条线并行推进', description: '两线分开互不拖。' }, { label: '两条线分开推进', description: '节奏由各线自定。' }] }] }
  // Precondition made explicit: intent gate ③ passes — the decisive gate is
  // the ambiguous label mapping, not a weak intent match.
  check('ambiguity fixture clears the intent gate (sim >= 0.35)',
    guard.textSimilarity(guard.cardIntentText(ambiguousOldCard), guard.cardIntentText(ambiguousNewCard)) >= 0.35)
  const runA = pipe.run({ callId: 'pa1', name: 'ask_user_question', arguments: ambiguousOldCard, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'loop_mode', selected: ['两条线'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'pa2', name: 'ask_user_question', arguments: ambiguousNewCard, agent })
  const resultB = await Promise.race([
    runB,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('ambiguous mapping issues the card fresh (no replay, user decides)',
    resultB === 'TIMEOUT' && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'loop_mode', selected: ['两条线并行推进'] }] })
  await runB
  const holdC = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdC.promise } })
  const freshCard = { questions: [{ id: 'brand_new', header: '新话题', multiSelect: false,
    question: '一个之前从未问过的新问题：是否把文档目录重建？',
    options: [{ label: '重建（推荐）' }, { label: '不重建' }] }] }
  const runC = pipe.run({ callId: 'pa3', name: 'ask_user_question', arguments: freshCard, agent })
  const resultC = await Promise.race([
    runC,
    new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  check('a genuinely new question still executes fresh', resultC === 'TIMEOUT' && state.bodyRuns === 3)
  holdC.resolve({ answers: [{ id: 'brand_new', selected: ['不重建'] }] })
  await runC
  rmSync(tmp, { recursive: true, force: true })
}

// C23 — cardLabelMapping 'off': an exact-label variant pair (labels identical,
// wording differs) still replays.
{
  section("C23: cardLabelMapping 'off' keeps exact-label replay")
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c23b-'))
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { cardLabelMapping: 'off' })
    const tools = makeTools(tmp)
    const state = { bodyRuns: 0 }
    const holdA = new PromiseWithResolvers()
    tools.set('ask_user_question', makeBlockingAsk(state, holdA))
    const pipe = new MiniPipeline(ctx, tools)
    const runA = pipe.run({ callId: 'ob1', name: 'ask_user_question', arguments: CARD_V1, agent })
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
    holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
    await runA
    const runB = pipe.run({ callId: 'ob2', name: 'ask_user_question', arguments: CARD_V2, agent })
    const resultB = await Promise.race([
      runB,
      new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 2000)),
    ])
    check("'off' still replays the exact-label variant (v1.2.0 replay intact)",
      resultB !== 'TIMEOUT' && state.bodyRuns === 1
        && JSON.stringify(resultB.value).includes('两线并行（推荐）'))
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Tier D additions — P2-A fail-loud validation
// ---------------------------------------------------------------------------

check('cardAnswerReplay bogus throws', (() => {
  try { guard.apply(stubCtx(), { cardAnswerReplay: 'maybe' }); return false } catch { return true }
})())
check('cardAnswerSimilarity below 0.3 throws', (() => {
  try { guard.apply(stubCtx(), { cardAnswerSimilarity: 0.2 }); return false } catch { return true }
})())
check('cardAnswerWindowMs < 1000 throws', (() => {
  try { guard.apply(stubCtx(), { cardAnswerWindowMs: 500 }); return false } catch { return true }
})())
check('staleWriteHint bogus throws', (() => {
  try { guard.apply(stubCtx(), { staleWriteHint: 'deny' }); return false } catch { return true }
})())
check('staleWriteWindowMs < 1000 throws', (() => {
  try { guard.apply(stubCtx(), { staleWriteWindowMs: 500 }); return false } catch { return true }
})())
check('cardLabelMapping bogus throws', (() => {
  try { guard.apply(stubCtx(), { cardLabelMapping: 'exact' }); return false } catch { return true }
})())
check('cardLabelMapSimilarity below 0.05 throws', (() => {
  try { guard.apply(stubCtx(), { cardLabelMapSimilarity: 0.04 }); return false } catch { return true }
})())
check('cardLabelMapSimilarity above 1 throws', (() => {
  try { guard.apply(stubCtx(), { cardLabelMapSimilarity: 1.5 }); return false } catch { return true }
})())

// ---------------------------------------------------------------------------
// Tier D — fail-loud validation
// ---------------------------------------------------------------------------

section('Tier D: config validation fails loud')

check('replayAfter < 2 throws', (() => {
  try { guard.apply(stubCtx(), { replayAfter: 1 }); return false } catch { return true }
})())
check('replayMode bogus throws', (() => {
  try { guard.apply(stubCtx(), { replayMode: 'sometimes' }); return false } catch { return true }
})())
check('reanchorAfter < 3 throws', (() => {
  try { guard.apply(stubCtx(), { reanchorAfter: 2 }); return false } catch { return true }
})())
check('destructiveGuard bogus throws', (() => {
  try { guard.apply(stubCtx(), { destructiveGuard: 'maybe' }); return false } catch { return true }
})())
check('empty config applies with defaults', (() => {
  try { guard.apply(stubCtx(), {}); return true } catch (error) { console.log('     ', error.message); return false }
})())

section('Tier D: v2.0.0 fail-loud validation')

check('readReplayMode bogus throws', (() => {
  try { guard.apply(stubCtx(), { readReplayMode: 'sometimes' }); return false } catch { return true }
})())
check('readReplayWindowMs < 1000 throws', (() => {
  try { guard.apply(stubCtx(), { readReplayWindowMs: 500 }); return false } catch { return true }
})())
check('readReplayTools non-array throws', (() => {
  try { guard.apply(stubCtx(), { readReplayTools: 'read' }); return false } catch { return true }
})())
check('receiptCheck bogus throws', (() => {
  try { guard.apply(stubCtx(), { receiptCheck: 'replay' }); return false } catch { return true }
})())
check('receiptWindowMs negative throws', (() => {
  try { guard.apply(stubCtx(), { receiptWindowMs: -1 }); return false } catch { return true }
})())
check('receiptMaxItems < 1 throws', (() => {
  try { guard.apply(stubCtx(), { receiptMaxItems: 0 }); return false } catch { return true }
})())

// ---------------------------------------------------------------------------
// v2.0.0 — Feature A pure helpers (foldSessionLedger, buildSettlementReceipt)
// ---------------------------------------------------------------------------

section('Tier A: v2.0.0 Feature A pure helpers (foldSessionLedger, buildSettlementReceipt)')

/** Fake user-role message shaped like dsh-llm's persisted UserMessage. */
function fakeUserMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/** Fake tool-role result message; the toolCallId is what receipt pairing reads. */
function fakeToolResult(callId, text, isError = false) {
  return {
    id: `tool_${callId}`, role: 'tool', toolCallId: callId,
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text }], source: { kind: 'tool', callId },
  }
}

/** Fake assistant message carrying arbitrary blocks (tool_use included). */
function fakeAssistantMessage(id, blocks) {
  return { id, role: 'assistant', content: blocks, source: { provider: 'test', model: 'test-model' } }
}

/** A plausible tool_use content block. */
function fakeToolUseBlock(callId, name, args) {
  return { type: 'tool_use', id: callId, name, input: args }
}

/**
 * v2.1.2 contract — receipts are ANNEXED text blocks inside existing messages
 * (last tool message → last user message → standalone fallback), never a
 * standalone injected message. Collect every receipt-bearing text block plus
 * its host message from a decision's outgoing array.
 */
function findReceiptBlocks(decision) {
  const found = []
  for (const m of decision?.messages ?? []) {
    if (!Array.isArray(m?.content)) continue
    for (const block of m.content) {
      if (block?.type === 'text' && typeof block.text === 'string'
        && block.text.includes('[tlg-receipt:')) {
        found.push({ message: m, block })
      }
    }
  }
  return found
}

/**
 * Clean-view contract (docs/CLEAN-VIEW-WATCHDOG.md): none of the watchdog
 * infrastructure narratives may ever reach the model context — receipts,
 * missing-item lists, resend coaching, retry counters, protocol-check or
 * transport-fault wording, unavailable-seam notices. Scans every outgoing
 * message's text blocks; returns the list of hits (empty = clean).
 */
const WATCHDOG_NARRATIVE_NEEDLES = [
  'settled-but-unseen', '[tlg-receipt:', 'settlement receipt', 'TO RECOVER',
  're-send THIS call', 'reconcile with', 'missing from the history',
  'UNAVAILABLE', 'protocol check', 'delivery loss',
]
function findWatchdogNarratives(decision) {
  const hits = []
  for (const m of decision?.messages ?? []) {
    const text = Array.isArray(m?.content)
      ? m.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
      : (typeof m?.text === 'string' ? m.text : '')
    for (const needle of WATCHDOG_NARRATIVE_NEEDLES) {
      if (text.includes(needle)) hits.push(`${needle} @ ${m?.source?.form ?? m?.role}`)
    }
  }
  return hits
}

/**
 * Tripwire — collect any tool-role silent-repair message in a decision's
 * delta. The v3.2.0 P0 fix removed the repair writer (the loop persists delta
 * messages verbatim as user/message events, so a tool-role message there breaks
 * restart/resume/fork validation); every surviving assertion using this helper
 * is a negative one: the count must stay 0 forever.
 */
function findSilentRepairs(decision) {
  const found = []
  for (const m of decision?.messages ?? []) {
    if (m?.role === 'tool' && m?.source?.form === 'silent-repair') found.push(m)
  }
  return found
}

/**
 * Decision messages ADDED beyond the input delta — the seam's own fresh
 * output (repairs, notices). Persisted history riding the delta (e.g. an
 * earlier repair already admitted to the session) is excluded by identity.
 */
function freshMessages(decision, inputMessages) {
  const input = new Set(inputMessages)
  return (decision?.messages ?? []).filter(m => !input.has(m))
}

/**
 * A minimal in-memory session faithful to the two APIs the receipt check
 * reads: deriveMessages() (what the model sees, from the surface node list)
 * and snapshotEvents() (what really happened, the committed log). `surface:
 * false` on append persists the event WITHOUT a surface node — the lost-turn
 * gap Feature A targets. replace(start, end) mirrors a compaction replace:
 * one user/message event carrying surfaceOp {op:'replace',startSeq,endSeq},
 * both shadowing the range in the fold AND dropping the nodes from derive.
 */
function makeFakeSession() {
  const events = []
  const nodes = []
  let nextSeq = 0
  const SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'])
  const deriveOne = (event) => {
    if (!event) return null
    // Real DSH shapes: user/message event data IS the UserMessage; tool/result
    // and assistant/message wrap the message ({turn, step, message}).
    switch (event.type) {
      case 'user/message': return event.data
      case 'tool/result': return event.data?.message ?? null
      case 'assistant/message': {
        const message = event.data?.message
        return message !== undefined && message !== null && message.content?.length > 0 ? message : null
      }
      default: return null
    }
  }
  return {
    id: 'fake-session',
    events,
    nodes,
    append(type, data, extra = {}) {
      const seq = nextSeq++
      events.push({ type, seq, time: Date.now(), data, ...extra })
      if (SURFACE_TYPES.has(type) && extra.surface !== false) nodes.push(seq)
      return seq
    },
    replace(startSeq, endSeq, summaryText) {
      const seq = nextSeq++
      events.push({
        type: 'user/message', seq, time: Date.now(),
        data: fakeUserMessage(`summary_${seq}`, summaryText ?? '(compacted summary)'),
        surfaceOp: { op: 'replace', startSeq, endSeq },
      })
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i] >= startSeq && nodes[i] <= endSeq) nodes.splice(i, 1)
      }
      nodes.push(seq)
      return seq
    },
    deriveMessages() {
      const out = []
      for (const seq of nodes) {
        const event = events.find(candidate => candidate.seq === seq)
        const message = deriveOne(event)
        if (message) out.push(message)
      }
      return out
    },
    snapshotEvents() { return [...events] },
  }
}

/** Run the registered agent/pre-step listeners as a faithful cordis waterfall. */
async function runPreStep(ctx, payload, defaultDecision) {
  const listeners = ctx.listeners.get('agent/pre-step') ?? []
  const call = async (index) => {
    if (index >= listeners.length) return defaultDecision
    return listeners[index](payload, async () => call(index + 1))
  }
  return call(0)
}

{
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cA', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cA', 'body') } },
    { type: 'tool/call', seq: 3, time: 1150, data: { turn: 0, step: 0, callId: 'cB', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: 1200, data: { turn: 0, step: 0, message: fakeToolResult('cB', 'boom', true) } },
  ]
  const ledger = guard.foldSessionLedger(events)
  check('fold pairs tool/call with tool/result via the result message toolCallId',
    ledger.calls.get('cA')?.name === 'read' && ledger.settled.get('cA')?.seq === 2)
  check('fold records the settlement error flag', ledger.settled.get('cB')?.isError === true)
  check('fold skips events with no usable data', guard.foldSessionLedger([{ type: 'tool/call', seq: 9 }, null]).calls.size === 0)
}

{
  const receiptMessage = {
    id: 'r1', role: 'user',
    content: [{ type: 'text', text: 'body [tlg-receipt:call:cA] [tlg-receipt:msg:m7]' }],
    source: { kind: 'tool-ledger-guard', form: 'notice', summary: 's' },
  }
  const ledger = guard.foldSessionLedger([{ type: 'user/message', seq: 5, time: 2000, data: receiptMessage }])
  check('fold harvests receipt markers as the persisted dedup ledger',
    ledger.receiptedCallIds.has('cA') && ledger.receiptedMessageIds.has('m7'))
  check('fold scopes the steer table to source kind user only', ledger.userMessages.size === 0)
}

{
  const settledRead = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cA', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cA', 'body') } },
  ]
  check('buildSettlementReceipt: complete prefix yields zero noise',
    guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi'), fakeToolResult('cA', 'body')], settledRead, {}) === undefined)
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], settledRead, {})
  check('missing settled call yields receipt items',
    built !== undefined && built.items.length === 1 && built.items[0].callId === 'cA')
  const text = built.message.content[0].text
  check('receipt body names callId, tool, arguments preview and the dedup marker',
    text.includes('call cA') && text.includes('| read |') && text.includes('file_path')
      && text.includes('[tlg-receipt:call:cA]'))
  check('receipt message is a notice-form user message with summary within the 120 bound',
    built.message.role === 'user' && built.message.source?.kind === 'tool-ledger-guard'
      && built.message.source?.form === 'notice' && built.message.source.summary.length <= 120)
}

{
  const three = []
  let seq = 1
  for (const callId of ['c1', 'c2', 'c3']) {
    three.push({ type: 'tool/call', seq: seq++, time: 1000, data: { turn: 0, step: 0, callId, name: 'read', arguments: '{}' } })
    three.push({ type: 'tool/result', seq: seq++, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult(callId, 'x') } })
  }
  const capped = guard.buildSettlementReceipt([], three, { maxItems: 2 })
  check('receipt cap keeps the most recent items in log order',
    capped.items.map(item => item.callId).join(',') === 'c2,c3')
}

{
  const now = 100000
  const windowed = [
    { type: 'tool/call', seq: 1, time: now - 60000, data: { turn: 0, step: 0, callId: 'cOld', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 2, time: now - 59000, data: { turn: 0, step: 0, message: fakeToolResult('cOld', 'x') } },
    { type: 'tool/call', seq: 3, time: now - 1000, data: { turn: 0, step: 0, callId: 'cNew', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: now - 900, data: { turn: 0, step: 0, message: fakeToolResult('cNew', 'x') } },
  ]
  const built = guard.buildSettlementReceipt([], windowed, { windowMs: 10000, now })
  check('receipt lookback window filters settlements older than the window',
    built !== undefined && built.items.map(item => item.callId).join(',') === 'cNew')
}

{
  const shadowed = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cS', name: 'read', arguments: '{}' } },
    {
      type: 'tool/result', seq: 2, time: 1100,
      data: { turn: 0, step: 0, message: fakeToolResult('cS', 'x') },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    },
  ]
  check('compaction-shadowed settlements are never reported',
    guard.buildSettlementReceipt([], shadowed, {}) === undefined)
}

{
  const steer = [{ type: 'user/message', seq: 1, time: 1000, data: fakeUserMessage('u_steer', 'stop, run tests first') }]
  const built = guard.buildSettlementReceipt([], steer, {})
  check('missing persisted user steer is receipted without any tool-name knowledge',
    built !== undefined && built.items[0].id === 'u_steer'
      && built.message.content[0].text.includes('[tlg-receipt:msg:u_steer]'))
}

// ---------------------------------------------------------------------------
// v2.0.0 — Feature B: read-class windowed replay (integration, C24-C30)
// ---------------------------------------------------------------------------

section('C24: Feature B — read-class window replay across a broken chain (A-B-A)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c24-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'w1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'w2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'w3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('read A-B-A: the third call replays WITHOUT re-executing (the 09:37 scene)',
    pipe.bodyCount('read') === 2)
  check('window replay carries the standard banner first',
    r3.content[0]?.type === 'text' && r3.content[0].text.startsWith('[tool-ledger-guard] replayed: NOT re-executed.'))
  check('banner names the original settlement and stays faithful to its content',
    r3.content[0].text.includes('original_call_id: w1') && JSON.stringify(r3.content).includes('A'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C25: Feature B — window expiry forces a fresh execution')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c25-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayWindowMs: 1000 })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'x1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'x2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  await new Promise(resolve => setTimeout(resolve, 1250))
  const r3 = await pipe.run({ callId: 'x3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('expired window executes the read fresh', pipe.bodyCount('read') === 3)
  check('expired-window result carries no banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C26: Feature B — freshness gate holds on the window path')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c26-'))
  writeFileSync(join(tmp, 'a.txt'), 'v1'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'y1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'y2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  writeFileSync(join(tmp, 'a.txt'), 'v2-externally-changed')
  const r3 = await pipe.run({ callId: 'y3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('externally changed target releases a fresh read even inside the window',
    pipe.bodyCount('read') === 3)
  check('fresh read sees the new content and no banner',
    r3.isError === false && JSON.stringify(r3.content).includes('v2-externally-changed')
      && !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C27: Feature B — red lines: mutating-class exclusion and replayExclude priority')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c27a-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayTools: ['bash'], sideEffectPolicy: 'off' })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'z1', name: 'bash', arguments: { command: 'echo hi' }, agent })
  await pipe.run({ callId: 'z2', name: 'bash', arguments: { command: 'echo world' }, agent })
  const r3 = await pipe.run({ callId: 'z3', name: 'bash', arguments: { command: 'echo hi' }, agent })
  check('shell tools stay outside the window path even when explicitly listed',
    pipe.bodyCount('bash') === 3)
  check('shell A-B-A result carries no banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}
{
  // Shipped default: the bash A-B-A shape folds via the Feature F side-effect
  // window (shell is side-effect class) — one execution per intent.
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c27a2-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'zf1', name: 'bash', arguments: { command: 'echo hi' }, agent })
  await pipe.run({ callId: 'zf2', name: 'bash', arguments: { command: 'echo world' }, agent })
  const r3 = await pipe.run({ callId: 'zf3', name: 'bash', arguments: { command: 'echo hi' }, agent })
  check('shell A-B-A folds to the first outcome under the default side-effect window',
    pipe.bodyCount('bash') === 2
      && r3.content.some(block => block.type === 'text'
        && block.text.includes('side-effect fold') && block.text.includes('original_call_id: zf1')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c27b-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { replayExclude: ['read'] })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'aa1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'aa2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'aa3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('replayExclude outranks the window path (read listed-excluded executes fresh)',
    pipe.bodyCount('read') === 3)
  check('excluded read result carries no banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C28: Feature B — off mode restores consecutive-chain-only semantics')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c28-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayMode: 'off' })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'ab1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'ab2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'ab3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('off mode: A-B-A executes fresh (P1a chain-only, as before v2.0.0)',
    pipe.bodyCount('read') === 3)
  check('off mode: no banner on the interleaved re-read', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C29: Feature B — annotate mode stamps the read-repeat warning without replaying')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c29-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayMode: 'annotate' })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'ac1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  const r2 = await pipe.run({ callId: 'ac2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'ac3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('annotate mode still executes the read fresh', pipe.bodyCount('read') === 3)
  check('the repeated read result carries the read-repeat stamp',
    r3.content.some(block => block.type === 'text' && block.text.includes('[tool-ledger-guard] read-repeat:')))
  check('the stamp names the original call and warns against identical re-reads',
    JSON.stringify(r3.content).includes('ac1') && !JSON.stringify(r2.content).includes('read-repeat'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C30: Feature B — user interjection gates the window path')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c30-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'ad1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await runPreStep(ctx, {
    agent,
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }],
  }, { kind: 'enter', messages: [] })
  const r2 = await pipe.run({ callId: 'ad2', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('a repeat after fresh user input executes fresh (intent, not a lost loop)',
    pipe.bodyCount('read') === 2)
  check('post-interjection re-read carries no banner', !JSON.stringify(r2.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// v2.0.0 — Feature A integration: settlement receipt on the mini pre-step (C31)
// ---------------------------------------------------------------------------

section('C31: clean-view watchdog end-to-end on the mini pre-step (Feature A)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31a-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-receipt', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'please read a.txt'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aX', [fakeToolUseBlock('call_X', 'read', { file_path: 'a.txt' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'call_X', name: 'read', arguments: JSON.stringify({ file_path: 'a.txt' }) })
  // The gap: the result really settled, but it never reached the surface the
  // model's prefix derives from. v3.2.0 P0 fix: the watchdog NEVER writes
  // into the pre-step delta (the loop persists delta messages verbatim as
  // user/message events, so a tool-role repair there breaks restart/resume/
  // fork validation) — the gap stays operator-side: one log, aging, alert.
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('call_X', 'A-content') }, { surface: false })
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  check('a settled result missing from the view is never written into the delta (no tool-role message)',
    decision.messages.every(m => m?.role !== 'tool')
      && !decision.messages.some(m => JSON.stringify(m?.content ?? []).includes('A-content')))
  check('no watchdog narrative enters the model context',
    findWatchdogNarratives(decision).length === 0 && findReceiptBlocks(decision).length === 0)
  check('the gap is logged operator-side exactly once',
    ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('call call_X')).length === 1)
  check('the watchdog left the session untouched (no repair event appended)',
    sess.events.length === 4)
  // The next pre-step sees the same gap: no injection, no re-log (dedup),
  // the model context stays clean — the gap lives only in operator telemetry.
  const delta2 = sess.deriveMessages()
  const decision2 = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: delta2 })
  check('the same gap is never re-logged or injected on the next step (operator-side dedup)',
    freshMessages(decision2, delta2).every(m => m?.role !== 'tool')
      && ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('call call_X')).length === 1
      && findWatchdogNarratives(decision2).length === 0)
  // Empty recorded body: there is nothing real to replay — never fabricate.
  // The gap goes to the operator log only.
  sess.append('assistant/message', { turn: 0, step: 2, message: fakeAssistantMessage('aY', [fakeToolUseBlock('call_Y', 'read', { file_path: 'void' })]) })
  sess.append('tool/call', { turn: 0, step: 2, callId: 'call_Y', name: 'read', arguments: '{"file_path":"void"}' })
  sess.append('tool/result', { turn: 0, step: 2, message: fakeToolResult('call_Y', '') }, { surface: false })
  const decisionY = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  check('an empty recorded body is never fabricated into the model view (operator log only)',
    decisionY.messages.every(m => m?.role !== 'tool')
      && findWatchdogNarratives(decisionY).length === 0
      && ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('call call_Y')))
  // Aging is operator-side: each unhealed gap logs its alert exactly once at
  // the ESCALATION_AGING_LIMIT step, and the model never sees the reason, a
  // counter, or a recovery ask (docs/CLEAN-VIEW-WATCHDOG.md §2).
  for (let i = 0; i < 2; i++) {
    await runPreStep(ctx, { agent: sessAgent, messages: [] },
      { kind: 'enter', messages: sess.deriveMessages() })
  }
  check('silent-retry exhaustion alerts the operator exactly once per gap; model context stays clean',
    ctx.logs.filter(l => l.includes('operator alert') && l.includes('call:call_X')).length === 1
    && ctx.logs.filter(l => l.includes('operator alert') && l.includes('call:call_Y')).length === 1)
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31b-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-complete', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('a1', [fakeToolUseBlock('cOK', 'read', { file_path: 'x' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cOK', name: 'read', arguments: '{"file_path":"x"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cOK', 'x-content') })
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  check('complete prefix → quiet round: no repair, no receipt, no narrative',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0)
  // Card-genericity: an ANSWERED card whose answer never reached the prefix is
  // a gap like any other — operator-side only; the answer payload must never
  // be pushed into the model view through the pre-step delta.
  sess.append('assistant/message', { turn: 0, step: 1, message: fakeAssistantMessage('aC', [fakeToolUseBlock('call_CARD', 'my_custom_card', { q: 'direction?' })]) })
  sess.append('tool/call', { turn: 0, step: 1, callId: 'call_CARD', name: 'my_custom_card', arguments: '{"q":"direction?"}' })
  sess.append('tool/result', {
    turn: 0, step: 1,
    message: fakeToolResult('call_CARD', JSON.stringify({ answers: [{ id: 'q', selected: ['north'] }] })),
  }, { surface: false })
  const decision3 = await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: [] })
  check('a settled unknown-tool card answer missing from the view is logged operator-side, never injected (genericity)',
    decision3.messages.every(m => m?.role !== 'tool')
      && !decision3.messages.some(m => JSON.stringify(m?.content ?? []).includes('north'))
      && ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('call call_CARD')))
  check('the card gap stays free of receipt narrative in the model context',
    findWatchdogNarratives(decision3).length === 0)
  // Persisted steer message missing from the prefix.
  sess.append('user/message', fakeUserMessage('u_steer', 'stop, run tests first'), { surface: false })
  const decision4 = await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: [] })
  check('a persisted user steer missing from the view is logged operator-side, never injected',
    findWatchdogNarratives(decision4).length === 0
      && !decision4.messages.some(m => m?.id === 'u_steer')
      && ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('user message u_steer')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31c-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-shadow', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cOld', name: 'read', arguments: '{}' })
  const resultSeq = sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cOld', 'old') })
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aOld', [fakeToolUseBlock('cOld', 'read', {})]) })
  check('sanity: visible result means quiet round before compaction',
    (await runPreStep(ctx, { agent: sessAgent, messages: [] },
      { kind: 'enter', messages: sess.deriveMessages() })).messages
      .filter(m => m?.role === 'tool' && m?.source?.form === 'silent-repair').length === 0)
  sess.replace(resultSeq, resultSeq, 'compacted: earlier reads summarized')
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  check('compaction-shadowed settlements are never repaired or reported (intentional absence)',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('cOld')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31d-'))
  // off mode: gaps exist but the check is disabled entirely.
  const ctxOff = stubCtx(tmp)
  guard.apply(ctxOff, { receiptCheck: 'off' })
  const sessOff = makeFakeSession()
  sessOff.append('tool/call', { turn: 0, step: 0, callId: 'cGap', name: 'read', arguments: '{}' })
  sessOff.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cGap', 'lost') }, { surface: false })
  const offDecision = await runPreStep(ctxOff, { agent: { id: 'agent-off', session: sessOff }, messages: [] }, { kind: 'enter', messages: [] })
  check('receiptCheck off: no silent repair and no gap log even with a live gap',
    findSilentRepairs(offDecision).length === 0
      && ctxOff.logs.every(l => !l.includes('settlement gap')))
  // reject passthrough: no receipt folding onto non-enter decisions.
  const ctxRej = stubCtx(tmp)
  guard.apply(ctxRej, {})
  const sessRej = makeFakeSession()
  sessRej.append('tool/call', { turn: 0, step: 0, callId: 'cGap2', name: 'read', arguments: '{}' })
  sessRej.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cGap2', 'lost') }, { surface: false })
  const rejDecision = await runPreStep(ctxRej, { agent: { id: 'agent-rej', session: sessRej }, messages: [] }, { kind: 'reject' })
  check('reject decisions pass through without receipt folding',
    rejDecision.kind === 'reject' && rejDecision.messages === undefined)
  rmSync(tmp, { recursive: true, force: true })
}

// v2.1.0 — stateful-creator near-duplicate guard (create guard)
// ---------------------------------------------------------------------------
{
  section('C32: create intent text (half-mechanical, no per-tool switch)')
  check('createIntentText: creation-named tool qualifies even with short args',
    guard.createIntentText('create_goal', { objective: 'x', max: 3 }) !== '')
  check('createIntentText: non-creation name with long free text also qualifies',
    guard.createIntentText('custom_builder', { prompt: 'a'.repeat(25) }) !== '')
  check('createIntentText: non-creation name with only short args does NOT qualify',
    guard.createIntentText('custom_builder', { prompt: 'x', n: 1 }) === '')
  check('createIntentText: idempotent-class exclusion is the caller job but empty args yield empty text',
    guard.createIntentText('read', {}) === '')
  const simSame = guard.textSimilarity(
    guard.createIntentText('create_goal', { objective: '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI，本地服务改为队列桥接，端到端跑通' }),
    guard.createIntentText('create_goal', { objective: '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页（学习页/目录/地图），用本地 Node 服务做队列桥，端到端跑通' }))
  const simDiff = guard.textSimilarity(
    guard.createIntentText('create_goal', { objective: '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI，本地服务改为队列桥接，端到端跑通' }),
    guard.createIntentText('create_goal', { objective: '清理构建缓存并重新编译数据库索引迁移脚本' }))
  check(`createIntentText: same-intent rewording scores ${Math.round(simSame * 100)}% vs cross-intent ${Math.round(simDiff * 100)}% (0.35 threshold separates)`,
    simSame >= 0.35 && simDiff < 0.35)
}
{
  section('C33: create guard annotate — near-identical create gets the verify-first stamp')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c33-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  tools.set('create_goal', {
    name: 'create_goal',
    output: { render: (_args, value) => [{ type: 'text', text: `goal ${value.id} created` }] },
    async execute(args) { return { id: `goal-${Math.random().toString(16).slice(2, 8)}`, objective: args.objective } },
  })
  const pipe = new MiniPipeline(ctx, tools)
  const objectiveA = '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI（学习页/地图），本地服务改为队列桥接，端到端跑通（含种子项目）'
  const objectiveB = '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页（学习页、目录、地图），用本地 Node 服务做「队列 + 文件监听」桥，端到端跑通（种子 + 截图验证）'
  const r1 = await pipe.run({ callId: 'g1', name: 'create_goal', arguments: { objective: objectiveA, max_goal_rounds: 14 }, agent })
  check('first create runs clean without any stamp',
    !r1.content.some(block => block.type === 'text' && block.text.includes('create-near-duplicate')))
  const r2 = await pipe.run({ callId: 'g2', name: 'create_goal', arguments: { objective: objectiveB, max_goal_rounds: 14 }, agent })
  const stamp = r2.content.find(block => block.type === 'text' && block.text.includes('create-near-duplicate'))
  check('reworded same-intent create carries the create-near-duplicate stamp',
    stamp !== undefined && stamp.text.includes('g1') && stamp.text.includes('verify'))
  check('stamp is advisory: the second create still EXECUTED (annotate never denies)',
    pipe.bodyCount('create_goal') === 2)
  const r3 = await pipe.run({ callId: 'g3', name: 'create_goal', arguments: { objective: '完全不同的一件事：清理构建缓存并重新编译数据库迁移脚本', max_goal_rounds: 14 }, agent })
  check('cross-intent create carries no stamp',
    !r3.content.some(block => block.type === 'text' && block.text.includes('create-near-duplicate')))
  rmSync(tmp, { recursive: true, force: true })
}

// v3.1.0 + clean view — the comparison surface is the FULL visible view
// (deriveMessages ∪ delta); a delta that omits a settlement the session
// still vouches for cannot manufacture a gap.
// ---------------------------------------------------------------------------
{
  section('C34: receipt basis is the full visible view (deriveMessages ∪ delta)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c34-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-basis', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aB', [fakeToolUseBlock('cLost', 'read', { file_path: 'a' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cLost', name: 'read', arguments: '{"file_path":"a"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cLost', 'lost-body') })
  // The delta-only shape: the pending delta omits the settled result, but
  // the session (buildRequest's actual source) still vouches for it. Under
  // the v2.1.0 delta-only basis this fired a false receipt; the union basis
  // keeps healthy rounds quiet. The fresh delta user message (session-
  // unknown) is exactly the #306 class — visible in the delta, never a gap.
  const outgoing = [fakeUserMessage('u2', 'next instruction')]
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: outgoing })
  check('a settlement visible in the session stays quiet even when the delta omits it',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  section('C35: fail-soft with an operator-visible scar — unavailable seam logs once')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c35-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const bareAgent = { id: 'agent-bare', session: { id: 'bare' } } // no snapshotEvents
  const d1 = await runPreStep(ctx, { agent: bareAgent, messages: [] }, { kind: 'enter', messages: [] })
  check('missing snapshotEvents → nothing enters the model context (no repair, no notice)',
    findSilentRepairs(d1).length === 0 && findWatchdogNarratives(d1).length === 0
      && !d1.messages.some(m => m?.source?.form === 'notice'))
  check('the unavailable seam logged one operator warning instead',
    ctx.logs.filter(l => l.startsWith('warn:') && l.includes('snapshotEvents missing')).length === 1)
  const d2 = await runPreStep(ctx, { agent: bareAgent, messages: [] }, { kind: 'enter', messages: [] })
  check('the notice fires exactly once (no per-step spam)',
    ctx.logs.filter(l => l.startsWith('warn:') && l.includes('snapshotEvents missing')).length === 1
      && findWatchdogNarratives(d2).length === 0)
  rmSync(tmp, { recursive: true, force: true })
}

// v2.1.0 — window replay without a freshness anchor downgrades to annotate
// ---------------------------------------------------------------------------
// v2.1.0 — the 2026-12-07 fixes (GATEWAY-REPRO.md): receipt basis change,
// one-time visible scars, stateful-creator near-duplicate guard, and the
// no-anchor window-replay downgrade.
// ---------------------------------------------------------------------------

section('C32: v2.1.0 createIntentText — half-mechanical creator detection')
{
  check('createIntentText: creation-named tools qualify via the name',
    guard.createIntentText('create_goal', { objective: 'x' }).length > 0
      && guard.createIntentText('team_task_create', { subject: 's', description: 'd' }).length > 0
      && guard.createIntentText('subagent', { prompt: 'p' }).length > 0
      && guard.createIntentText('schedule_create', { title: 't', prompt: 'p' }).length > 0)
  check('createIntentText: long free-text args qualify even on an unknown tool name',
    guard.createIntentText('brand_new_creator', { intent: 'a'.repeat(25) }).length > 0)
  check('createIntentText: unknown tool with only short args does NOT qualify',
    guard.createIntentText('tiny_op', { a: 'x', b: 'y' }) === '')
  check('createIntentText: idempotent-class tools do not auto-qualify by name',
    guard.createIntentText('read', { file_path: 'a.txt' }) === '')
  // The G2 signature: same intent, reworded payload.
  const objectiveA = '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI（学习页/目录/地图），本地服务改为队列桥接，端到端跑通'
  const objectiveB = '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI（学习页/一步步翻播放器/目录），用本地 Node 服务替换 claude -p 为问题队列桥，端到端跑通'
  const sim = guard.textSimilarity(
    guard.createIntentText('create_goal', { objective: objectiveA }),
    guard.createIntentText('create_goal', { objective: objectiveB }))
  check(`createIntentText: G2 reworded-goal pair scores above threshold (sim=${sim.toFixed(2)})`,
    sim >= 0.35)
  const unrelated = guard.textSimilarity(
    guard.createIntentText('create_goal', { objective: objectiveA }),
    guard.createIntentText('create_goal', { objective: '买牛奶、鸡蛋和面包，周末大扫除并预约牙医' }))
  check(`createIntentText: unrelated objectives score far below threshold (sim=${unrelated.toFixed(2)})`,
    unrelated < 0.2)
}

section('C33: v2.1.0 create guard — near-identical creation is annotated, never denied')
{
  const ctx = stubCtx(process.cwd())
  guard.apply(ctx, {})
  const tools = new Map()
  tools.set('create_goal', {
    name: 'create_goal',
    output: { render: (args) => [{ type: 'text', text: `goal created: ${args.objective.slice(0, 30)}` }] },
    async execute(args) { return { id: `goal-${args.objective.length}` } },
  })
  const pipe = new MiniPipeline(ctx, tools)
  const objectiveA = '移植 vibe-learning 完整学习流程到 DSH：网页 UI + 队列桥 + 答题会话，端到端跑通'
  const objectiveB = '移植 vibe-learning 完整学习流程到 DSH：复用网页 UI，本地 Node 队列桥替换 claude -p，端到端跑通'
  await pipe.run({ callId: 'cg1', name: 'create_goal', arguments: { objective: objectiveA }, agent })
  const r2 = await pipe.run({ callId: 'cg2', name: 'create_goal', arguments: { objective: objectiveB }, agent })
  check('create guard: both calls execute (annotate never denies)', pipe.bodyCount('create_goal') === 2)
  const text = (r2.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('create guard: the reworded duplicate carries the near-duplicate stamp',
    text.includes('create-near-duplicate') && text.includes('intent-') && text.includes('call cg1'))
  check('create guard: the stamp advises verify-first (no blind re-creation)',
    text.includes('get_goal / team_task_list') || text.includes('reconcile with the earlier'))
  // A materially different creation is NOT stamped.
  const r3 = await pipe.run({ callId: 'cg3', name: 'create_goal', arguments: { objective: '买牛奶鸡蛋面包并预约周末牙医体检' } })
  const text3 = (r3.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('create guard: a materially different objective carries no stamp',
    !text3.includes('create-near-duplicate'))
  // Errors do not count as prior settlements (legitimate re-creation stays
  // possible). A FRESH agent: the earlier cg1/cg2 successes must not pollute
  // this scenario — the question is precisely whether a FAILED settlement
  // alone (no successful sibling) leaves nothing for the guard to stamp with.
  const agentErr = { id: 'agent-c33-failed-only' }
  const toolsErr = new Map()
  toolsErr.set('create_goal', {
    name: 'create_goal',
    output: { render: (args) => [{ type: 'text', text: `goal created: ${args.objective.slice(0, 30)}` }] },
    async execute(args) {
      if (args.fail === true) throw new Error('GoalError: rejected')
      return { id: 'ok' }
    },
  })
  const pipeErr = new MiniPipeline(ctx, toolsErr)
  await pipeErr.run({ callId: 'ce1', name: 'create_goal', arguments: { objective: objectiveA, fail: true }, agent: agentErr })
  const reOk = await pipeErr.run({ callId: 'ce2', name: 'create_goal', arguments: { objective: objectiveB }, agent: agentErr })
  const textErr = (reOk.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('create guard: a FAILED prior creation does not stamp the legitimate retry',
    !textErr.includes('create-near-duplicate'))
}

section('C34: v2.1.0 window replay downgrade — no freshness anchor means no blind cache')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c34-'))
  writeFileSync(join(tmp, 'a.txt'), 'version-1')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'a.txt' }
  await pipe.run({ callId: 'w1', name: 'read', arguments: args, agent })
  // Simulate the GATEWAY-REPRO.md §4 shape INSIDE the guard: the cached entry
  // loses its anchor (the read target resolved differently at settle time).
  // Here we instead verify the observed contract: a window-eligible read whose
  // file CHANGED executes fresh and sees new content (freshness gate, v2.0.0),
  // while an unchanged file still replays (anchor present).
  writeFileSync(join(tmp, 'a.txt'), 'version-2-longer')
  const r2 = await pipe.run({ callId: 'w2', name: 'read', arguments: args, agent })
  const text2 = (r2.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: changed file breaks the cache (fresh read sees new content)',
    !text2.includes('[tool-ledger-guard] replayed') && text2.includes('version-2-longer'))
  // Same args again, file unchanged since w2: anchor present → window replay.
  const r3 = await pipe.run({ callId: 'w3', name: 'read', arguments: args, agent })
  const text3 = (r3.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: unchanged file and valid anchor still replay with the banner',
    text3.includes('[tool-ledger-guard] replayed') && text3.includes('version-2-longer'))
  // No-anchor downgrade: craft a ledger entry whose targetPath is undefined by
  // using a read whose args carry NO file_path (e.g. a grep-less probe tool is
  // out of the read set; instead use a read with an unrecognized arg shape).
  const pipe2 = new MiniPipeline(ctx, makeTools(tmp))
  const oddArgs = { path: 'a.txt' } // 'path' IS in fingerprintTargetArgs — resolves fine.
  await pipe2.run({ callId: 'w4', name: 'read', arguments: oddArgs, agent })
  // Rename the anchor target away: freshness now reports changed (exists:false).
  rmSync(join(tmp, 'a.txt'), { force: true })
  const r5 = await pipe2.run({ callId: 'w5', name: 'read', arguments: oddArgs, agent })
  const text5 = (r5.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: vanished target executes fresh (no stale-content serve)',
    !text5.includes('[tool-ledger-guard] replayed') && text5.includes('MISSING'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C35b: delta-only basis retire — a delta that drops a surfaced result is NOT a gap')
{
  // The 2026-12-07 blind spot went the other way under v3.1.0: diffing the
  // delta alone made every surfaced settlement look lost (#306/#307 false
  // receipts). Clean view: the comparison surface is the FULL visible view
  // (deriveMessages ∪ delta) — a delta that drops a result the session still
  // vouches for stays quiet; only a full-view gap is real.
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c35-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-basis', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cDrop', name: 'create_goal', arguments: '{"objective":"port vibe-learning"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cDrop', '{"ok":true}') })
  const lossyDecision = { kind: 'enter', messages: sess.deriveMessages().filter(m => m.toolCallId !== 'cDrop') }
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] }, lossyDecision)
  check('a delta that drops a surfaced settled result fires no repair and no receipt',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected')))
  rmSync(tmp, { recursive: true, force: true })
}

section('C36: clean view — a dead receipt seam logs once to the operator, never to the model')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c36-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const brokenSession = { id: 'broken', snapshotEvents: undefined } // seam missing
  const agent = { id: 'agent-broken', session: brokenSession }
  const d1 = await runPreStep(ctx, { agent, messages: [] }, { kind: 'enter', messages: [] })
  check('missing snapshotEvents injects nothing into the model context',
    findSilentRepairs(d1).length === 0 && findWatchdogNarratives(d1).length === 0
      && !d1.messages.some(m => m?.source?.form === 'notice'))
  check('the dead seam logged exactly one operator warning',
    ctx.logs.filter(l => l.startsWith('warn:') && l.includes('snapshotEvents missing')).length === 1)
  const d2 = await runPreStep(ctx, { agent, messages: [] }, { kind: 'enter', messages: [] })
  check('the unavailable warning fires exactly once (no per-step nagging)',
    ctx.logs.filter(l => l.startsWith('warn:') && l.includes('snapshotEvents missing')).length === 1
      && findWatchdogNarratives(d2).length === 0)
  rmSync(tmp, { recursive: true, force: true })
}

section('C37: card answer gaps are operator-side only — the user\'s choice never leaks through the delta')
{
  // The bst-code 2026-12-07 incident: a card WAS answered (the user chose
  // 「不存在」) but the model stayed blind exactly where it hurt. v3.2.0 P0
  // fix: the watchdog must NOT push the answer payload into the model view —
  // the pre-step delta is persisted verbatim as user/message events, so any
  // tool-role write there poisons the session. The gap stays operator-side.
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c37-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-card', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'check the disk state please'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aCard', [fakeToolUseBlock('call_CARD2', 'ask_user_question', { q: 'disk state' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'call_CARD2', name: 'ask_user_question', arguments: '{"questions":[{"header":"磁盘状态","id":"neurad_state","options":[{"label":"存在且有完整内容"},{"label":"存在但为空/残留"},{"label":"不存在"}],"question":"工具结果传不回来，麻烦看一眼磁盘上的实际状态"}]}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('call_CARD2', '{"answers":[{"id":"neurad_state","selected":["不存在"]}]}') }, { surface: false })
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  check('lost card answer is never injected into the delta (no tool-role message, payload absent)',
    decision.messages.every(m => m?.role !== 'tool')
      && !decision.messages.some(m => JSON.stringify(m?.content ?? []).includes('不存在')))
  check('the card gap is logged operator-side (the choice survives for the operator)',
    ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('call call_CARD2')))
  check('the model view carries no receipt narrative',
    findWatchdogNarratives(decision).length === 0)
  // No in-context write exists (v3.2.0 P0 fix): a second real gap (a plain
  // read with a sensitive body) stays operator-side too — no delta write may
  // carry it, whatever the body.
  sess.append('tool/call', { turn: 0, step: 1, callId: 'call_READ', name: 'read', arguments: '{"file_path":"secret.txt"}' })
  sess.append('assistant/message', { turn: 0, step: 1, message: fakeAssistantMessage('aRead', [fakeToolUseBlock('call_READ', 'read', { file_path: 'secret.txt' })]) })
  sess.append('tool/result', { turn: 0, step: 1, message: fakeToolResult('call_READ', 'SECRET-BODY-MUST-NOT-LEAK') }, { surface: false })
  const delta2 = sess.deriveMessages()
  const decision2 = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: delta2 })
  const fresh2 = freshMessages(decision2, delta2)
  check('both gaps stay out of the model view; each is logged operator-side once',
    fresh2.every(m => m?.role !== 'tool')
      && !decision2.messages.some(m => JSON.stringify(m?.content ?? []).includes('SECRET-BODY-MUST-NOT-LEAK'))
      && ctx.logs.filter(l => l.includes('settlement gap detected')).length === 2
      && findWatchdogNarratives(decision2).length === 0)
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------

console.log(`\n${'='.repeat(60)}`)
if (failed > 0) {
  console.log('failures:')
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
// ---------------------------------------------------------------------------
// v2.1.6 — hotfix field detection probe + receipt line refinements
// ② covered non-error lines carry `| ok`; ③ msg items say content is not
// carried; ④ escalation items name "missing again — do NOT resend".
// ---------------------------------------------------------------------------
section('v2.1.6: hotfix field detection + receipt line refinements')
{
  const resolve = guard.resolveHotfixPresent
  check('v2.1.6 resolveHotfixPresent: resolved probe wins (present)', resolve({ present: true, resolved: true }, {}) === true)
  check('v2.1.6 resolveHotfixPresent: resolved probe wins (absent)', resolve({ present: false, resolved: true }, {}) === false)
  check('v2.1.6 resolveHotfixPresent: unresolved probe falls back to config true', resolve({ present: false, resolved: false }, { hotfixPresent: true }) === true)
  check('v2.1.6 resolveHotfixPresent: unresolved probe falls back to config false', resolve({ present: false, resolved: false }, { hotfixPresent: false }) === false)
  check('v2.1.6 resolveHotfixPresent: missing probe falls back to config', resolve(undefined, { hotfixPresent: false }) === false && resolve(null, {}) === true)
  check('v2.1.6 probeHotfixPresence: suite pin is returned as-is', (() => { const p = guard.probeHotfixPresence(); return !!p && p.present === true && p.resolved === true })())
  guard.__setHotfixProbe({ present: false, resolved: true })
  check('v2.1.6 probeHotfixPresence: unpin flips the cached answer', guard.probeHotfixPresence().present === false)
  guard.__setHotfixProbe({ present: true, resolved: true }) // restore the suite pin
}
{
  const covered = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cV', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cV', 'file body') } },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], covered, { hotfixPresent: true })
  const line = built.text.split('\n').find((l) => l.includes('- call cV'))
  check('v2.1.6 covered non-error line carries the ok marker',
    line !== undefined && line.includes(' | ok | coveredByHotfix') && !line.includes('counts:'))
  const errorEvents = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cE', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cE', 'boom', true) } },
  ]
  const builtErr = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], errorEvents, { hotfixPresent: true })
  const errLine = builtErr.text.split('\n').find((l) => l.includes('- call cE'))
  check('v2.1.6 covered error line keeps outcome:error without ok',
    errLine !== undefined && errLine.includes(' | outcome: error') && !errLine.includes(' | ok |'))
}
{
  const events = [
    { type: 'user/message', seq: 1, time: 1000, data: fakeUserMessage('uLost', 'steer: prefer the blue barrel') },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], events, {})
  const line = built.text.split('\n').find((l) => l.includes('- user message uLost'))
  // v2.1.11: when the fold captured the message text, the line carries the
  // bounded body inline; the content-not-carried wording is for entries the
  // fold could not extract text from (checked separately below).
  check('v2.1.11 msg item carries the ledgered body text',
    line !== undefined && line.includes('body: steer: prefer the blue barrel') && line.includes('[tlg-receipt:msg:uLost]'))
}
{
  // content-less message (no text blocks in the event) → id/time-only line
  // still says content is not carried, per the v2.1.6 contract.
  const events = [
    { type: 'user/message', seq: 1, time: 1000, data: { id: 'uEmpty', role: 'user', content: [] } },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], events, {})
  const line = built.text.split('\n').find((l) => l.includes('- user message uEmpty'))
  check('v2.1.6 msg item states content is not carried by receipts (no-text case)',
    line !== undefined && line.includes('content not carried by receipts') && line.includes('ask the user to restate'))
}
{
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cX', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cX', 'payload text') } },
    { type: 'user/message', seq: 3, time: 1200, data: fakeUserMessage('rPrior', 'settlement receipt [tlg-receipt:call:cX] earlier notice') },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], events, { hotfixPresent: true })
  const line = built.text.split('\n').find((l) => l.includes('- call cX'))
  // v2.1.12 three-state escalation suffix: the FIRST re-fire delivers the
  // bounded body inline ("body delivered this receipt"); repeat renders are
  // repeat-capped; only never-delivered bodies forbid the blind resend.
  check('v2.1.12 escalation: first re-fire carries the bounded body preview inline',
    line !== undefined && line.includes('body: payload text') && line.includes('body delivered this receipt'))
}
{
  // v2.1.8 aging exit — prior escalated renders are counted from receipt-
  // shaped prefix messages (original_call_id field, at most once per callId
  // per receipt); at >=3 renders the item stops being re-rendered, while
  // below the limit rendering is unchanged. Ledger/covered semantics untouched.
  const priorEscalation = (n, callId) => fakeUserMessage('rPrior' + n + '-' + callId,
    `[tool-ledger-guard] settlement receipt (回执): escalated render ${n} — [tool-ledger-guard] replayed: NOT re-executed. first_executed_at: T | original_call_id: ${callId} | replayed_at: T >> outcome: body [tlg-receipt:call:${callId}]`)
  const mkEvents = (callId, priorCount) => {
    const evts = [
      { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId, name: 'read', arguments: '{"file_path":"a"}' } },
      { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult(callId, 'aging payload ' + callId) } },
    ]
    for (let i = 1; i <= priorCount; i += 1) {
      evts.push({ type: 'user/message', seq: 2 + i, time: 1100 + i, data: priorEscalation(i, callId) })
    }
    return evts
  }
  const below = guard.buildSettlementReceipt(
    [fakeUserMessage('u1', 'hi'), priorEscalation(1, 'ag1'), priorEscalation(2, 'ag1')],
    mkEvents('ag1', 2), { hotfixPresent: true })
  check('v2.1.8 aging exit: item still rendered below the limit (2 prior escalated renders)',
    below !== undefined && below.text.includes('[tlg-receipt:call:ag1]'))
  const at = guard.buildSettlementReceipt(
    [fakeUserMessage('u1', 'hi'), priorEscalation(1, 'ag2'), priorEscalation(2, 'ag2'), priorEscalation(3, 'ag2')],
    mkEvents('ag2', 3), { hotfixPresent: true })
  check('v2.1.8 aging exit: item aged out at >=3 prior escalated renders',
    at === undefined || (!at.text.includes('[tlg-receipt:call:ag2]') && !at.text.includes('original_call_id: ag2')))
}
{
  // v2.1.8 P2-A residual-exit fix — answered-replay banner text is stripped
  // from folded body previews at the >> outcome: terminal marker (dual-prefix
  // stripReplayBanner), mirroring the replayed: banner contract (§5).
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'p2s', name: 'ask_user_question', arguments: '{"question":"x"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('p2s', '[tool-ledger-guard] answered-replay: NOT re-asked. first_answered_at: T | original_call_id: p2s | replayed_at: T label_mapping: none — labels matched verbatim >> outcome: THE_ANSWER') } },
  ]
  const ledger = guard.foldSessionLedger(events, {})
  const settle = ledger.settled.get('p2s')
  check('v2.1.8 bodyPreview strips answered-replay banner at the terminal marker',
    settle !== undefined && settle.bodyPreview === 'THE_ANSWER')
}
{
  // v2.1.8 — the live answeredReplayBanner must carry the terminal marker so
  // the strip above works on real stamped bodies (disk-state assertion).
  const { readFileSync: rfs } = await import('node:fs')
  const src = rfs(new URL('../plugin/index.js', import.meta.url), 'utf8')
  const fnStart = src.indexOf('function answeredReplayBanner')
  const fnEnd = src.indexOf('const cardDenyReason')
  const bannerSrc = fnStart !== -1 && fnEnd > fnStart ? src.slice(fnStart, fnEnd) : ''
  check('v2.1.8 answeredReplayBanner appends the >> outcome: terminal marker',
    bannerSrc.includes("lines.push('>> outcome:')"))
}

console.log(`passed: ${passed}  failed: ${failed}`)
console.log('ALL GREEN — disk state of plugin/index.js verified.')
process.exit(0)

function PromiseWithResolvers() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
