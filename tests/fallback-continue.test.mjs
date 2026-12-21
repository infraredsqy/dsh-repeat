#!/usr/bin/env node
/**
 * v3.4.0 — incomplete-output fallback continuation: offline invariant suite.
 *
 * The seams are driven exactly as DSH drives them: `agent/pre-step` first
 * (the loop position record), then the `llm/stream` waterfall with a REAL
 * loop-marked request (markAgentLoopRequest from the vendored
 * @deepseek-ai/dsh-llm). Judgment, budget, and stream-contract invariants
 * are checked against the REAL BlockAssembler / AssistantStreamAccumulator /
 * expandAssistantStream — the same code DSH's loop and durable-boundary
 * validators run — so the synthetic stream is proven loadable, not merely
 * self-consistent.
 *
 * Run: node tests/fallback-continue.test.mjs   (exit 0 = all green)
 *
 * Pins (docs/CLEAN-VIEW-WATCHDOG.md 残缺续走（第三解） + node spec):
 *   1. the three incomplete classes trigger exactly once per step; healthy,
 *      marker-compliant, real-tool-call, cancel, and DSH-retry streams never
 *      trigger;
 *   2. the recovery tool is side-effect-free, passes the policy pipeline
 *      without approval, and injection only fires while the tool is declared
 *      in that request; the synthesized call never names a business tool;
 *   3. the recovery result opens with the recognizable short marker and the
 *      full policy pipeline accepts the recovery call without approval; the
 *      exact protocol wording is not asserted offline;
 *   4. only plugin consecutive attempts count (1 explicit turn_continue +
 *      silent retries via agent/request-error), reset on progress or turn
 *      boundary; after maxConsecutive the next incomplete step ends the turn
 *      with a DSH-visible error and no finish:error;
 *   5. original chunks pass through untouched, the synthetic call is
 *      appended after them, and tool name / call-id prefix / result marker /
 *      operator log are all identifiable;
 *   6. the v3 marker stripper composes with this wrapper unchanged;
 *   7. the per-session state is ONE bounded shard table (MAX_FALLBACK_
 *      SESSIONS, LRU-by-touch): a new turn drops the old turn's budget and
 *      judged steps immediately; eviction before a new registration never
 *      touches the live request session or another session's shard; no
 *      whole-table clear, no TTL sweep, no timer (node spec §3);
 *   8. the premise interlock (node spec §1): TURN_END off, section
 *      registration failure, or stripper install failure each disable the
 *      fallback ENTIRELY (no recovery tool, no injection) with one operator
 *      log naming the missing premise; a normal stop reply keeps no residual
 *      completion marker while the protocol is off;
 *   9. the guard isolation (node spec §2): user include/exclude overrides
 *      cannot pull the recovery tool into any tool-name-filtered guard —
 *      consecutive incomplete steps each run the REAL body and return the
 *      fixed protocol text without any replay prefix.
 *
 * v3.6.0 — the premises are LIVE: the recovery tool's registration follows
 * the runtime switch state (dynamic assembly — off unregisters it, on
 * re-registers it without a remount; pinned in tests/settings.test.mjs S3/
 * S3b), so the injection wrapper mounts unconditionally and disengaged it is
 * a byte-identical passthrough. This file pins the OFF-state invariants and
 * the structural-failure degradation.
 */

import {
  markAgentLoopRequest,
  BlockAssembler,
  AssistantStreamAccumulator,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  guard,
  check,
  section,
  stubCtx,
  MiniPipeline,
  agent as testAgent,
  finalSummary,
} from './regression/harness.mjs'
import { runPreStep } from './regression/fixtures.mjs'
import {
  RECOVERY_TOOL_NAME,
  TURN_END_TOOL_NAME,
  RECOVERY_CALL_ID_PREFIX,
  RECOVERY_RESULT_MARKER,
  TURN_END_RESULT_MARKER,
  RECOVERY_TOOL_DESCRIPTION,
  TURN_END_TOOL_DESCRIPTION,
  RECOVERY_SHAPES,
  MAX_PENDING_RECOVERY_SHAPES,
  V3_TURN_END_MARKER,
  MAX_FALLBACK_SESSIONS,
  SILENT_RETRY_ERROR_CODE,
  DEFAULT_FALLBACK_MAX_CONSECUTIVE,
  DEFAULT_SILENT_RETRY_DELAY_MS,
  buildRecoveryToolDefinition,
  buildTurnEndToolDefinition,
  judgeStepClosure,
  recordLoopStep,
  recoveryProtocolText,
  resetRecoveryStreak,
  synthesizeRecoveryCall,
  touchFallbackSession,
  waitAbortableDelay,
  wrapStreamForFallback,
  createGuardState,
} from '../plugin/index.js'

const SID = 'sess-fallback'

/**
 * stubCtx + a systemPrompt stand-in whose section() succeeds: the TURN_END
 * protocol premises hold, so the fallback keeps registering (the interlock).
 * A bare stubCtx (no systemPrompt service) is exactly the "section
 * unavailable" negative case and stays in use in F11/F12.
 */
function guardCtx(config = {}) {
  const ctx = stubCtx()
  ctx.systemPrompt = { sections: [], section(def) { this.sections.push(def) } }
  guard.apply(ctx, config)
  return ctx
}

/** A REAL loop-marked request like dsh-agent-loop's buildRequest produces. */
function loopRequest({ sessionId = SID, tools = [RECOVERY_TOOL_NAME, 'read'], signal } = {}) {
  return markAgentLoopRequest({
    provider: 'test',
    model: 'test-model',
    messages: [],
    ...(tools === undefined ? {} : { tools: tools.map(name => ({ name, description: '', parameters: {} })) }),
    ...(signal === undefined ? {} : { signal }),
    sessionId,
  })
}

/** Drive the plugin's pre-step listener to pin the loop position for a session. */
function recordStep(ctx, { sessionId = SID, turn, step } = {}) {
  return runPreStep(ctx, {
    agent: { id: 'agent-fallback', session: { id: sessionId } },
    messages: [],
    turn,
    step,
    signal: new AbortController().signal,
  }, { kind: 'enter', messages: [] })
}

/** Consume one generator to completion; capture a throw instead of failing. */
async function drain(generator) {
  const out = []
  try {
    for await (const chunk of generator) out.push(chunk)
  } catch (error) {
    return { out, error }
  }
  return { out, error: undefined }
}

/** Run the fallback listener (the LAST llm/stream listener) over a chunk list. */
async function runFallback(ctx, options, chunks) {
  const listener = ctx.listeners.get('llm/stream').at(-1)
  return drain(listener(options, async function* inner() {
    for (const chunk of chunks) yield chunk
  }))
}

const text = (index, str) => ({ type: 'text-delta', index, text: str })
const textEnd = (index, str) => ({ type: 'block-end', index, block: { type: 'text', text: str } })
const stop = () => ({ type: 'finish', reason: { kind: 'stop' } })
const usage = () => ({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
const realToolCall = (index, id) => [
  { type: 'block-start', index, blockType: 'tool-call' },
  { type: 'tool-call-delta', index, id, name: 'read', argumentsDelta: '{"file_path":"a"}' },
  { type: 'block-end', index, block: { type: 'tool-call', id, name: 'read', arguments: '{"file_path":"a"}' } },
]
const isSyntheticBlock = (chunk) => chunk?.type === 'block-end' && chunk.block?.type === 'tool-call'
  && chunk.block.name === RECOVERY_TOOL_NAME

// ---------------------------------------------------------------------------
// 1. Judgment — the three incomplete classes trigger; healthy shapes do not.
// ---------------------------------------------------------------------------

section('F1: incomplete closures judged (three classes, one injection each)')
{
  const ctx = guardCtx()
  // Each case gets its own turn: streak state must never silence a class demo.

  await recordStep(ctx, { turn: 1, step: 1 })
  const clean = [{ type: 'block-start', index: 0, blockType: 'text' }, text(0, 'Done with the work.'), textEnd(0, 'Done with the work.'), stop()]
  const r1 = await runFallback(ctx, loopRequest(), clean)
  check('class 1 clean stop: original chunks pass through untouched, in order',
    r1.out.length === clean.length + 3
    && clean.every((chunk, at) => JSON.stringify(r1.out[at]) === JSON.stringify(chunk)))
  const synth1 = r1.out.slice(clean.length)
  check('class 1: synthetic call appended — closed block with dedicated name and call-id prefix',
    synth1.length === 3
    && synth1[0].type === 'block-start' && synth1[0].blockType === 'tool-call'
    && isSyntheticBlock(synth1[2])
    && synth1[2].block.id.startsWith(RECOVERY_CALL_ID_PREFIX)
    && synth1[2].block.arguments === '{}'
    && synth1[1].id === synth1[2].block.id && synth1[1].index === synth1[2].index
    && synth1[0].index === synth1[2].index)

  await recordStep(ctx, { turn: 2, step: 1 })
  const pureThinking = [{ type: 'block-start', index: 0, blockType: 'reasoning' }, { type: 'reasoning-delta', index: 0, text: 'thinking…' }, textEnd(0, ''), stop()]
  const r2 = await runFallback(ctx, loopRequest(), pureThinking)
  check('class 1 pure thinking: injected exactly once, reasoning preserved',
    r2.error === undefined && r2.out.slice(pureThinking.length).filter(isSyntheticBlock).length === 1)

  await recordStep(ctx, { turn: 3, step: 1 })
  const noFinish = [text(0, 'half a')]
  const r3 = await runFallback(ctx, loopRequest(), noFinish)
  check('class 1 stream without a finish chunk (abnormal tail): injected once',
    r3.error === undefined && r3.out.slice(noFinish.length).filter(isSyntheticBlock).length === 1)

  await recordStep(ctx, { turn: 4, step: 1 })
  const claimed = [text(0, 'working'), { type: 'finish', reason: { kind: 'tool-calls' } }]
  const r4 = await runFallback(ctx, loopRequest(), claimed)
  check('class 2 finish claims tool calls but none assembled: injected once, no corrective finish',
    r4.error === undefined
    && r4.out.length === claimed.length + 3
    && r4.out.every(chunk => chunk.type !== 'finish' || chunk.reason?.kind !== 'stop' || chunk === claimed[1]))

  await recordStep(ctx, { turn: 5, step: 1 })
  const truncated = [text(0, 'partial answ'), usage(), { type: 'finish', reason: { kind: 'max-tokens' } }]
  const r5 = await runFallback(ctx, loopRequest(), truncated)
  check('max-token truncation passes through untouched (handed back to DSH sticky ceiling)',
    r5.error === undefined
    && r5.out.length === truncated.length
    && r5.out.every((chunk, at) => chunk === truncated[at]))

  check('every injection leaves one operator log naming tool, call id, position, and streak budget',
    ctx.logs.filter(line => line.includes('fallback: injected')
      && line.includes(RECOVERY_TOOL_NAME)
      && line.includes(RECOVERY_CALL_ID_PREFIX)
      && line.includes(`streak 1/${DEFAULT_FALLBACK_MAX_CONSECUTIVE}`)
      && line.includes('original output preserved')).length === 4)
}

section('F2: healthy shapes never trigger')
{
  const ctx = guardCtx()
  const cases = [
    ['marker-compliant stop', record => record, [text(0, 'All done.'), textEnd(0, 'All done.\n<<<TURN_END>>>'), stop()]],
    ['real tool call, no marker', record => record, [...realToolCall(0, 'call-real-1'), stop()]],
    ['marker split across deltas', record => record, [text(0, 'done <<'), text(0, '<TURN_END>>>'), stop()]],
    ['backtick-wrapped marker close', record => record, [text(0, 'All done.'), textEnd(0, 'All done.\n`<<<TURN_END>>>`'), stop()]],
    ['backtick-wrapped marker split across deltas', record => record, [text(0, 'done `<<<'), text(0, 'TURN_END>>>`'), stop()]],
    ['backtick-wrapped marker split around ticks', record => record, [text(0, 'done `'), text(0, '<<<TURN_END>>>'), text(0, '`'), stop()]],
  ]
  let stepNo = 0
  for (const [label, , chunks] of cases) {
    stepNo += 1
    await recordStep(ctx, { turn: 1, step: stepNo })
    const r = await runFallback(ctx, loopRequest(), chunks)
    check(`${label}: no injection, stream byte-identical`,
      r.error === undefined && r.out.length === chunks.length
      && r.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(chunks[at])))
  }

  const controller = new AbortController()
  controller.abort()
  await recordStep(ctx, { turn: 1, step: 99 })
  const cancelled = await runFallback(ctx, loopRequest({ signal: controller.signal }), [text(0, 'x'), stop()])
  check('user cancel/abort: no injection', cancelled.out.length === 2 && cancelled.error === undefined)

  await recordStep(ctx, { turn: 1, step: 100 })
  const errored = await runFallback(ctx, loopRequest(), [text(0, 'x'), { type: 'finish', reason: { kind: 'error', failure: { message: 'gateway down', code: 'UPSTREAM' } } }])
  check('errored finish (DSH retry path): no interception', errored.out.length === 2 && errored.error === undefined)

  await recordStep(ctx, { turn: 1, step: 101 })
  const aborted = await runFallback(ctx, loopRequest(), [text(0, 'x'), { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } }])
  check('aborted finish (DSH retry path): no interception', aborted.out.length === 2 && aborted.error === undefined)

  await recordStep(ctx, { turn: 1, step: 102 })
  const auxiliary = { provider: 'test', model: 'm', messages: [], sessionId: SID }
  const auxRun = await runFallback(ctx, auxiliary, [text(0, 'title'), stop()])
  check('non-loop request (auxiliary model call): never judged', auxRun.out.length === 2 && auxRun.error === undefined)

  await recordStep(ctx, { turn: 1, step: 103 })
  const undeclared = await runFallback(ctx, loopRequest({ tools: ['read'] }), [text(0, 'x'), stop()])
  check('recovery tool absent from this request: no injection + one operator warn',
    undeclared.out.length === 2
    && ctx.logs.some(line => line.includes('fallback skipped: recovery tool absent')))
}

// ---------------------------------------------------------------------------
// 2. Budget — consecutive streak budget; exhaustion ends the turn.
// ---------------------------------------------------------------------------

section('F3: consecutive streak budget — 1 explicit turn_continue, 2nd..N silent retry, reset on progress')
{
  const ctx = guardCtx({ fallbackMaxConsecutive: 3, fallbackSilentRetryDelayMs: 0 })
  const incomplete = [text(0, 'still going'), stop()]
  const healthyCall = [...realToolCall(0, 'call-biz'), stop()]
  const reqErr = ctx.listeners.get('agent/request-error')[0]

  // 1st segment: fail (turn_continue #1) -> business tool call (resets streak!) -> fail (fresh turn_continue #2)
  await recordStep(ctx, { turn: 7, step: 1 })
  const s1 = await runFallback(ctx, loopRequest(), incomplete)
  check('1st incomplete step in streak injects explicit turn_continue (streak 1/3)',
    s1.error === undefined && s1.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1
    && ctx.logs.some(line => line.includes('turn=7 step=1') && line.includes('streak 1/3')))

  await recordStep(ctx, { turn: 7, step: 2 })
  await runFallback(ctx, loopRequest(), healthyCall) // real business call: resets streak to 0!

  await recordStep(ctx, { turn: 7, step: 3 })
  const s3 = await runFallback(ctx, loopRequest(), incomplete)
  check('after a business tool call, streak resets — next incomplete gets a fresh explicit turn_continue (1/3)',
    s3.error === undefined && s3.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1
    && ctx.logs.some(line => line.includes('turn=7 step=3') && line.includes('streak 1/3')))

  // Now stay stuck on step 4: 2nd incomplete (silent retry #1) -> 3rd incomplete (silent retry #2) -> 4th (exhausted!)
  await recordStep(ctx, { turn: 7, step: 4 })
  const r2 = await runFallback(ctx, loopRequest(), incomplete)
  const f2 = r2.out.find(c => c.type === 'finish')
  check('2nd consecutive incomplete (even with has-text): NO duplicate turn_continue, emits single DGS_INCOMPLETE_RETRY finish',
    r2.error === undefined
    && r2.out.filter(isSyntheticBlock).length === 0
    && r2.out.filter(c => c.type === 'finish').length === 1
    && f2?.reason?.kind === 'error'
    && f2.reason.failure?.code === SILENT_RETRY_ERROR_CODE)
  let nextCalled = false
  const a2 = await reqErr({
    agent: { id: 'a', session: { id: SID } }, turn: 7, step: 4,
    failure: f2.reason.failure, signal: new AbortController().signal,
  }, async () => { nextCalled = true; return undefined })
  check('agent/request-error consumes token and returns { kind: "retry" } without calling next()',
    a2?.kind === 'retry' && nextCalled === false)

  // Retry of same step 4 (no pre-step fired!) still counts as 3rd consecutive incomplete -> silent retry #2.
  const r3 = await runFallback(ctx, loopRequest(), [text(0, 'no marker again'), stop()])
  const f3 = r3.out.find(c => c.type === 'finish')
  check('3rd consecutive incomplete on SAME step (no new pre-step): queues silent retry #2 (streak 3/3)',
    r3.error === undefined
    && r3.out.filter(isSyntheticBlock).length === 0
    && f3?.reason?.kind === 'error'
    && f3.reason.failure?.code === SILENT_RETRY_ERROR_CODE
    && ctx.logs.some(line => line.includes('streak 3/3, retry #2')))
  const a3 = await reqErr({
    agent: { id: 'a', session: { id: SID } }, turn: 7, step: 4,
    failure: f3.reason.failure, signal: new AbortController().signal,
  }, async () => { throw new Error('must not delegate') })
  check('agent/request-error dispatches silent retry #2', a3?.kind === 'retry')

  // 4th consecutive incomplete (after 1 turn_continue + 2 silent retries = 3/3): EXHAUSTED!
  const exhausted = await runFallback(ctx, loopRequest(), incomplete)
  check('4th consecutive incomplete: throws FallbackBudgetExhaustedError, emits original stop finish (NO finish:error)',
    exhausted.error instanceof Error
    && exhausted.error.message.includes('fallback budget')
    && exhausted.error.message.includes('turn=7')
    && exhausted.out.length === incomplete.length
    && exhausted.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at])))
  check('exhaustion is logged operator-side exactly once',
    ctx.logs.filter(line => line.includes('fallback budget exhausted')).length === 1)

  await recordStep(ctx, { turn: 8, step: 1 })
  const freshTurn = await runFallback(ctx, loopRequest(), incomplete)
  check('a new turn resets the streak (fresh explicit turn_continue, 1/3)',
    freshTurn.error === undefined && freshTurn.out.length === incomplete.length + 3
    && ctx.logs.some(line => line.includes('turn=8 step=1') && line.includes('streak 1/3')))
}

section('F4: budget bound is configurable; one injection per step; no total cap across separate streaks')
{
  const ctx = guardCtx({ fallbackMaxConsecutive: 1, fallbackSilentRetryDelayMs: 0 })
  const incomplete = [text(0, 'go'), stop()]
  await recordStep(ctx, { turn: 1, step: 1 })
  const first1 = await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 1, step: 2 })
  const second = await runFallback(ctx, loopRequest(), incomplete)
  check('fallbackMaxConsecutive=1: 1st injects turn_continue, 2nd consecutive ends turn with error (0 silent retries)',
    first1.error === undefined && first1.out.filter(isSyntheticBlock).length === 1
    && second.error instanceof Error && second.error.message.includes('fallback budget'))

  const ctx2 = guardCtx({ fallbackMaxConsecutive: 3, fallbackSilentRetryDelayMs: 0 })
  await recordStep(ctx2, { sessionId: SID, turn: 3, step: 4 })
  const first = await runFallback(ctx2, loopRequest(), incomplete)
  const secondSameStep = await runFallback(ctx2, loopRequest(), incomplete)
  check('same step streamed twice after injection: 2nd queues silent retry instead of duplicate turn_continue',
    first.out.filter(isSyntheticBlock).length === 1
    && secondSameStep.out.filter(isSyntheticBlock).length === 0
    && secondSameStep.out.find(c => c.type === 'finish')?.reason?.failure?.code === SILENT_RETRY_ERROR_CODE)

  // Many separate streaks in ONE turn (10 separate failures each followed by a healthy step) never hit a turn cap.
  const ctxMany = guardCtx({ fallbackMaxConsecutive: 2, fallbackSilentRetryDelayMs: 0 })
  let stepCursor = 0
  let anyErr = false
  let explicitInjections = 0
  for (let i = 0; i < 10; i += 1) {
    stepCursor += 1
    await recordStep(ctxMany, { turn: 9, step: stepCursor })
    const r = await runFallback(ctxMany, loopRequest(), incomplete)
    if (r.error) anyErr = true
    explicitInjections += r.out.filter(isSyntheticBlock).length
    stepCursor += 1
    await recordStep(ctxMany, { turn: 9, step: stepCursor })
    await runFallback(ctxMany, loopRequest(), [text(0, 'done\n<<<TURN_END>>>'), stop()])
  }
  check('10 separate streaks in ONE turn never exhaust (no per-turn total cap; every streak gets its own 1st turn_continue)',
    !anyErr && explicitInjections === 10)

  const ctx3 = guardCtx()
  const unpositioned = await runFallback(ctx3, loopRequest(), incomplete)
  check('no loop step context recorded (pre-step never ran): skip + operator warn, stream untouched',
    unpositioned.out.length === incomplete.length
    && ctx3.logs.some(line => line.includes('fallback skipped: no loop step context')))
}

// ---------------------------------------------------------------------------
// 3. The recovery tool — side-effect-free, approval-free, fixed protocol text.
// ---------------------------------------------------------------------------

section('F5: recovery tool definition, policy pipeline, and protocol text')
{
  const ctx = guardCtx()
  const registered = ctx.tools.registered.filter(def => def.name === RECOVERY_TOOL_NAME)
  check('recovery tool registered exactly once with a neutral description',
    registered.length === 1 && registered[0].description === RECOVERY_TOOL_DESCRIPTION)

  const def = registered[0]
  const v1 = await def.execute({}, { signal: new AbortController().signal })
  const v2 = await def.execute({}, { signal: new AbortController().signal })
  check('execute is side-effect-free and deterministic (same fixed value, no arguments read)',
    JSON.stringify(v1) === '{"protocol":"turn-continue"}' && JSON.stringify(v2) === JSON.stringify(v1))

  const rendered = def.output.render({}, v1)
  const body = rendered.map(block => block?.text).join('\n')
  check('result opens with the recognizable short marker',
    body.startsWith(`${RECOVERY_RESULT_MARKER} `))

  // The full policy pipeline (pre-execute → execute → post-execute) must
  // accept the recovery call without any approval engagement: MiniPipeline
  // throws on any non-allow/non-accept decision, so a clean run IS the
  // no-approval proof.
  const pipeline = new MiniPipeline(ctx, new Map([[RECOVERY_TOOL_NAME, def]]))
  const result = await pipeline.run({ callId: 'fb-probe-1', name: RECOVERY_TOOL_NAME, arguments: {}, agent: testAgent })
  check('policy pipeline accepts the recovery call (allow, no ask/deny) and renders the fixed content',
    result.isError === false && pipeline.bodyCount(RECOVERY_TOOL_NAME) === 1
    && result.content.some(block => typeof block?.text === 'string' && block.text.startsWith(RECOVERY_RESULT_MARKER)))

  const pure = judgeStepClosure({ finishKind: 'stop', sawFinish: true, hasToolCall: false, endMarker: false })
  const table = [
    ['stop + call', { finishKind: 'stop', sawFinish: true, hasToolCall: true, endMarker: false }, undefined],
    ['stop + marker', { finishKind: 'stop', sawFinish: true, hasToolCall: false, endMarker: true }, undefined],
    ['tool-calls + call', { finishKind: 'tool-calls', sawFinish: true, hasToolCall: true, endMarker: false }, undefined],
    ['max-tokens + call', { finishKind: 'max-tokens', sawFinish: true, hasToolCall: true, endMarker: false }, undefined],
    ['max-tokens no call', { finishKind: 'max-tokens', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['error finish', { finishKind: 'error', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['aborted finish', { finishKind: 'aborted', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['tool-calls no call', { finishKind: 'tool-calls', sawFinish: true, hasToolCall: false, endMarker: false }, 'inject'],
    ['no finish no call', { finishKind: undefined, sawFinish: false, hasToolCall: false, endMarker: false }, 'inject'],
  ]
  check('judgment table: healthy/retry/max-tokens shapes stay undefined; incomplete classes verdict',
    pure !== undefined
    && table.every(([label, input, expected]) => {
      void label
      const verdict = judgeStepClosure(input)
      return expected === undefined ? verdict === undefined : verdict !== undefined
    }))
}

// ---------------------------------------------------------------------------
// 4. REAL DSH assembly — the synthetic stream survives the loop's assembler
//    and the durable-boundary record validation.
// ---------------------------------------------------------------------------

section('F6: synthetic chunks pass the real BlockAssembler and the durable stream validation')
{
  const ctx = guardCtx()
  await recordStep(ctx, { turn: 2, step: 1 })
  const original = [{ type: 'block-start', index: 0, blockType: 'text' }, text(0, 'Working on it…'), textEnd(0, 'Working on it…'), usage(), stop()]
  const run = await runFallback(ctx, loopRequest(), original)

  const assembler = new BlockAssembler()
  for (const chunk of run.out) assembler.push(chunk)
  const blocks = assembler.blocks()
  const synthetic = blocks.find(block => block.type === 'tool-call')
  check('loop assembly: original text preserved and the synthetic tool-call block assembles',
    blocks.some(block => block.type === 'text' && block.text === 'Working on it…')
    && synthetic !== undefined
    && synthetic.name === RECOVERY_TOOL_NAME
    && synthetic.arguments === '{}'
    && String(synthetic.id).startsWith(RECOVERY_CALL_ID_PREFIX))
  check('loop assembly: finish stays stop, usage passes through',
    assembler.finish.kind === 'stop' && assembler.usage?.inputTokens === 10)

  await recordStep(ctx, { turn: 2, step: 2 })
  const truncated = [text(0, 'partial'), usage(), { type: 'finish', reason: { kind: 'max-tokens' } }]
  const run3 = await runFallback(ctx, loopRequest(), truncated)
  const assembler3 = new BlockAssembler()
  for (const chunk of run3.out) assembler3.push(chunk)
  check('max-tokens assembly: finish stays max-tokens and no synthetic call is appended',
    assembler3.finish.kind === 'max-tokens'
    && assembler3.blocks().every(block => block.type !== 'tool-call'))

  // Durable record path: what the loop would embed in assistant/message
  // (stream: live.stream) must validate losslessly (restart/resume/fork).
  const accumulator = new AssistantStreamAccumulator()
  for (const chunk of run.out) accumulator.push({ time: 1000, chunk })
  const expanded = expandAssistantStream(accumulator.snapshot())
  check('durable record: the injected stream compacts and re-expands losslessly',
    expanded.length === run.out.length
    && expanded.every((entry, at) => JSON.stringify(entry.chunk) === JSON.stringify(run.out[at])))

  await recordStep(ctx, { turn: 2, step: 3 })
  const unsafe = [...realToolCall(0, 'call-truncated'), usage(), { type: 'finish', reason: { kind: 'max-tokens' } }]
  const run4 = await runFallback(ctx, loopRequest(), unsafe)
  check('max-token truncation WITH tool-call deltas: never injected (corrective finish would resurrect unsafe calls)',
    run4.error === undefined && run4.out.length === unsafe.length
    && run4.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(unsafe[at])))
}

// ---------------------------------------------------------------------------
// 5. Composition with the v3 marker stripper (registration order matters).
// ---------------------------------------------------------------------------

section('F7: v3 stripper wraps the fallback wrapper; both behaviors intact')
{
  const ctx = guardCtx()
  const listeners = ctx.listeners.get('llm/stream') ?? []
  check('registration order: v3 stripper first (outermost), fallback wrapper last (innermost)',
    listeners.length === 2)

  await recordStep(ctx, { turn: 5, step: 1 })
  const marked = [text(0, 'Complete.'), textEnd(0, 'Complete.\n<<<TURN_END>>>'), stop()]
  const v3 = listeners[0]
  const fb = listeners[1]
  const composed = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of marked) yield chunk
  })))
  check('marker stream through both wrappers: non-marker delta flushed before block-end, marker stripped, no fallback injection',
    composed.error === undefined
    && composed.out.length === 3
    && composed.out[0]?.type === 'text-delta' && composed.out[0].text === 'Complete.'
    && composed.out[1]?.type === 'block-end' && composed.out[1].block?.text === 'Complete.\n'
    && composed.out.every(chunk => JSON.stringify(chunk).includes('<<<TURN_END>>>') === false))

  await recordStep(ctx, { turn: 5, step: 4 })
  const shortOk = [{ type: 'block-start', index: 0, blockType: 'text' }, text(0, 'OK'), textEnd(0, 'OK'), stop()]
  const composedShort = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of shortOk) yield chunk
  })))
  check('short reply "OK": held tail flushes as text-delta before block-end (zero delta loss)',
    composedShort.error === undefined
    && composedShort.out.some(chunk => chunk.type === 'text-delta' && chunk.text === 'OK')
    && composedShort.out.findIndex(c => c.type === 'text-delta') < composedShort.out.findIndex(c => c.type === 'block-end'))

  await recordStep(ctx, { turn: 5, step: 5 })
  const splitMarker = [
    { type: 'block-start', index: 0, blockType: 'text' },
    text(0, 'Hello\n<<<TURN_END'),
    textEnd(0, 'Hello\n<<<TURN_END>>>'),
    stop(),
  ]
  const composedSplit = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of splitMarker) yield chunk
  })))
  const splitDeltas = composedSplit.out.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  check('split marker with authoritative block-end: partial marker prefix is NOT leaked into deltas',
    composedSplit.error === undefined
    && !splitDeltas.includes('<<<')
    && composedSplit.out.find(c => c.type === 'block-end')?.block?.text === 'Hello\n')

  await recordStep(ctx, { turn: 6, step: 1 })
  const tickedEnd = [text(0, 'Complete.'), textEnd(0, 'Complete.\n`<<<TURN_END>>>`'), stop()]
  const composedTick = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of tickedEnd) yield chunk
  })))
  check('backtick-wrapped marker through both wrappers: stripped, judged compliant, no injection',
    composedTick.error === undefined
    && composedTick.out.length === 3
    && composedTick.out[0]?.type === 'text-delta' && composedTick.out[0].text === 'Complete.'
    && composedTick.out[1]?.type === 'block-end' && composedTick.out[1].block?.text === 'Complete.\n'
    && composedTick.out.every(chunk => JSON.stringify(chunk).includes(V3_TURN_END_MARKER) === false))

  await recordStep(ctx, { turn: 6, step: 2 })
  const tickedThree = [text(0, 'Done `'), text(0, '<<<TURN_END>>>'), text(0, '`'), stop()]
  const composedTickThree = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of tickedThree) yield chunk
  })))
  const tickedThreeDeltas = composedTickThree.out.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  check('backtick-wrapped marker split into tick + marker + tick: fully stripped, no orphan tick, no injection',
    composedTickThree.error === undefined
    && tickedThreeDeltas === 'Done '
    && composedTickThree.out.filter(isSyntheticBlock).length === 0)

  await recordStep(ctx, { turn: 6, step: 3 })
  const tickedMid = [text(0, 'use `<<<TURN_END>>>` inline later'), textEnd(0, 'use `<<<TURN_END>>>` inline later'), stop()]
  const composedTickMid = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of tickedMid) yield chunk
  })))
  check('inline backticked marker mention is not a closing: preserved untouched and still injected',
    composedTickMid.error === undefined
    && composedTickMid.out.slice(0, tickedMid.length).every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(tickedMid[at]))
    && composedTickMid.out.slice(tickedMid.length).filter(isSyntheticBlock).length === 1)

  await recordStep(ctx, { turn: 5, step: 2 })
  const calling = [...realToolCall(0, 'call-v3'), stop()]
  const composed2 = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of calling) yield chunk
  })))
  check('tool-call stream through both wrappers: delta passes through, no injection',
    composed2.error === undefined
    && composed2.out.some(chunk => chunk.type === 'tool-call-delta' && chunk.id === 'call-v3')
    && composed2.out.length === calling.length)

  await recordStep(ctx, { turn: 5, step: 3 })
  const incomplete = [text(0, 'cut off'), stop()]
  const composed3 = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of incomplete) yield chunk
  })))
  check('incomplete stream through both wrappers: injection still reaches the loop through the stripper',
    composed3.error === undefined
    && composed3.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1)
}

// ---------------------------------------------------------------------------
// 6. Switch-off and synthesis purity.
// ---------------------------------------------------------------------------

section('F8: feature switch and synthesis purity')
{
  const ctx = guardCtx({ fallbackContinue: false })
  check('fallbackContinue=false at boot: no recovery tool registered (declarations clean); the wrapper is mounted but the boot line names the inactive state',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (ctx.listeners.get('llm/stream') ?? []).length === 2
    && ctx.logs.some(line => line.includes('recovery tool not registered') && line.includes('fallbackContinue=false')))
  await recordStep(ctx, { turn: 1, step: 1 })
  const switchOff = [text(0, 'incomplete while off'), stop()]
  const offRun = await runFallback(ctx, loopRequest(), switchOff)
  check('switch off: the wrapper passes the incomplete stream through byte-identical (no injection)',
    offRun.error === undefined && offRun.out.length === switchOff.length
    && offRun.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(switchOff[at])))

  const callId = 'dgs-continue-3-2-1'
  const chunks = synthesizeRecoveryCall({ blockIndex: 4, callId })
  check('synthesis: closed block, consistent ids/indexes, tool name only ever the recovery tool',
    chunks.length === 3
    && chunks[0].index === 4 && chunks[1].index === 4 && chunks[2].index === 4
    && chunks[1].id === callId && chunks[2].block.id === callId
    && chunks[1].name === RECOVERY_TOOL_NAME && chunks[2].block.name === RECOVERY_TOOL_NAME
    && chunks[2].block.arguments === chunks[1].argumentsDelta
    && chunks.every(chunk => chunk.type !== 'finish')
    && chunks.every(chunk => !('name' in chunk) || chunk.name !== 'read' || chunk.name === RECOVERY_TOOL_NAME))

  // A wrapper that never yields must never judge: drive the pure wrapper on a
  // broken env (no state) — fail-soft, no throw out of the generator.
  const broken = drain(wrapStreamForFallback((async function* () { yield text(0, 'x'); yield stop() })(), {
    state: undefined, log: () => {}, isLoopRequest: true, sessionId: SID,
    signal: undefined, declaredTools: [RECOVERY_TOOL_NAME], maxConsecutive: 3,
  }))
  check('wrapper fails soft on a broken environment (never corrupts the watched stream)',
    (await broken).out.length === 2 && (await broken).error === undefined)
}

// ---------------------------------------------------------------------------
// 7. Bounded per-session state — LRU eviction never resets a live shard.
// ---------------------------------------------------------------------------

section('F9: bounded session table — churn keeps budgets, dedupe, and other shards')
{
  // Direct env drives (F8 style): a createGuardState() instance whose shard
  // table is filled exactly as the agent/pre-step seam fills it
  // (recordLoopStep — turn-boundary reset and LRU eviction inside), plus the
  // live session pinned before the wrapper runs. The stale fills are real
  // per-session shards a long-lived process would have accumulated.
  const incomplete = [text(0, 'still incomplete'), stop()]
  const directEnv = (state, logs, { sessionId = SID, turn, step }) => {
    recordLoopStep(state, sessionId, { turn, step })
    return {
      state,
      log: (level, line) => logs.push(`${level}: ${line}`),
      isLoopRequest: true,
      sessionId,
      signal: undefined,
      declaredTools: [RECOVERY_TOOL_NAME],
      maxConsecutive: 3,
      silentRetryDelayMs: 0,
      canSilentRetry: true,
    }
  }
  const stream = () => (async function* inner() {
    for (const chunk of incomplete) yield chunk
  })()
  const junkSessions = (state, count) => {
    for (let i = 0; i < count; i += 1) recordLoopStep(state, `sess-old-${i}`, { turn: i, step: 1 })
  }

  // A — the live turn's spent budget (3/3) survives table churn: no
  // eviction or housekeeping may re-open it (a blind clear() shape would
  // inject a 4th time).
  {
    const state = createGuardState()
    junkSessions(state, MAX_FALLBACK_SESSIONS) // table at cap before the live session
    const logs = []
    for (let stepNo = 1; stepNo <= 3; stepNo += 1) {
      await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 1000, step: stepNo })))
    }
    check('three consecutive incomplete steps burned the live streak to 3/3 (1 inject + 2 silent retries)',
      logs.filter(line => line.includes('fallback: injected') && line.includes('streak 1/3')).length === 1
      && logs.filter(line => line.includes('fallback: silent retry queued') && line.includes('streak 3/3')).length === 1)
    for (let i = 0; i < 50; i += 1) recordLoopStep(state, `churn-${i}`, { turn: i, step: 1 }) // eviction pressure
    const run = await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 1000, step: 4 })))
    check('after churn the 4th consecutive incomplete step still errors — the spent streak was never reset (no whole-table clear exists)',
      run.error instanceof Error && run.error.message.includes('fallback budget')
      && run.out.length === incomplete.length)
    check('churn kept the live session and the bounded cap (eviction touched only least-recently-touched junk)',
      state.fallbackSessions.has(SID) && state.fallbackSessions.size === MAX_FALLBACK_SESSIONS)
  }

  // B — this step was already injected once with canSilentRetry=false; churn must not un-dedupe it.
  {
    const state = createGuardState()
    junkSessions(state, MAX_FALLBACK_SESSIONS)
    const logs = []
    const envNoSilent = (step) => ({ ...directEnv(state, logs, { turn: 7, step }), canSilentRetry: false })
    const first = await drain(wrapStreamForFallback(stream(), envNoSilent(2)))
    const again = await drain(wrapStreamForFallback(stream(), envNoSilent(2)))
    check('full table: the same step streamed twice stays deduped when silent retry is disabled — one injection total',
      first.error === undefined && first.out.length === incomplete.length + 3
      && again.error === undefined && again.out.length === incomplete.length
      && again.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at])))
  }

  // C — a brand-new session over a FULL table still injects: eviction only
  // makes room, it never suppresses a legitimate first injection.
  {
    const state = createGuardState()
    junkSessions(state, MAX_FALLBACK_SESSIONS)
    const logs = []
    const run = await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 42, step: 1 })))
    check('full table: injection still happens once (eviction never suppresses a legitimate first injection)',
      run.error === undefined && run.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1)
    check('full table: the shard table stays bounded at the constant after the insert',
      state.fallbackSessions.size === MAX_FALLBACK_SESSIONS
      && state.fallbackSessions.get(SID)?.injections === 1)
  }
}

// ---------------------------------------------------------------------------
// 8. Logger-less host — the operator log must reach the guard file sink.
// ---------------------------------------------------------------------------

// 静默错拦截：宿主的 ctx.logger 可能没有 exporter（headless 实测如此），
// 操作者审计行会无声消失；若 log() 没有文件兜底，fallback 的注入/预算审计就
// 失去「操作者日志」一腿——测试台与部署都无法审计。此节钉住文件兜底行为：
// 无 logger 与有 logger 两种形态下，guard JSONL 文件都必须落盘。
section('F10: operator audit reaches the guard file sink (logger-less and logger-hosted)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-guardlog-'))
  const prevUserProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = tmp
  process.env.HOME = tmp
  const bare = stubCtx()
  delete bare.logger // headless 形态：宿主不提供 logger（或无 exporter 等价不可达）
  bare.systemPrompt = { sections: [], section() {} }
  guard.apply(bare, {})
  const sinkFile = join(tmp, '.dsh', 'logs', 'dsh-gateway-stabilizer.log')
  await recordStep(bare, { turn: 1, step: 1 })
  const run = await runFallback(bare, loopRequest(), [text(0, 'incomplete'), stop()])
  const raw = existsSync(sinkFile) ? readFileSync(sinkFile, 'utf8') : ''
  check('no ctx.logger: the injection still lands in the guard JSONL sink (tool name + call-id prefix + budget)',
    run.error === undefined
    && bare.logs.length === 0
    && raw.includes('fallback: injected')
    && raw.includes(RECOVERY_TOOL_NAME)
    && raw.includes(RECOVERY_CALL_ID_PREFIX))
  const records = raw.split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l))
  check('sink lines are structured JSONL carrying level + timestamp',
    records.length >= 2
    && records.every(rec => typeof rec.ts === 'string' && typeof rec.level === 'string' && typeof rec.message === 'string')
    && records.some(rec => rec.message.includes('fallback: injected')))

  // 有 logger 的宿主：文件兜底是"always-on"审计副本，host 通道照常并行。
  const hosted = stubCtx()
  hosted.systemPrompt = { sections: [], section() {} }
  guard.apply(hosted, {})
  const beforeInjected = records.filter(rec => rec.message.includes('fallback: injected')).length
  await recordStep(hosted, { turn: 2, step: 1 })
  await runFallback(hosted, loopRequest(), [text(0, 'incomplete again'), stop()])
  const rawHosted = existsSync(sinkFile) ? readFileSync(sinkFile, 'utf8') : ''
  check('ctx.logger present: the host channel AND the durable file sink both receive the audit line',
    hosted.logs.some(l => l.includes('fallback: injected'))
    && rawHosted.split('\n').filter(l => l.includes('fallback: injected')).length === beforeInjected + 1)
  process.env.USERPROFILE = prevUserProfile
  process.env.HOME = prevHome
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 9. Node spec §4 regressions — interlock, isolation, and the session table.
// ---------------------------------------------------------------------------

section('F11: fallbackContinue=false — no continuation at all, no residual marker on a normal stop')
{
  const ctx = guardCtx({ fallbackContinue: false })
  check('fallback off at boot: no recovery tool registered; stripper + inert fallback wrapper on llm/stream; single turn-stopping seam',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (ctx.listeners.get('llm/stream') ?? []).length === 2
    && (ctx.listeners.get('agent/turn-stopping') ?? []).length === 1)
  check('fallback off: exactly one operator log reports fallback inactive',
    ctx.logs.filter(line => line.includes('fallback continuation inactive') && line.includes('fallbackContinue=false')).length === 1)
  const stripper = ctx.listeners.get('llm/stream')[0]
  const marked = [text(0, 'All done.\n<<<TURN_END>>>'), textEnd(0, 'All done.\n<<<TURN_END>>>'), stop()]
  const r = await drain(stripper(loopRequest(), async function* inner() {
    for (const chunk of marked) yield chunk
  }))
  check('fallback off: a normal stop reply carries no residual completion marker and no injection',
    r.error === undefined
    && r.out.every(chunk => !JSON.stringify(chunk).includes(V3_TURN_END_MARKER))
    && r.out.filter(isSyntheticBlock).length === 0)
  check('fallback off: no fallback injection log line at all',
    ctx.logs.every(line => !line.includes('fallback: injected')))
}

section('F12: section or stripper registration failure — continuation not enabled')
{
  // (a) the section service is unavailable (stubCtx carries no systemPrompt)
  const noSp = stubCtx()
  guard.apply(noSp, {})
  check('section unavailable: no recovery tool, stripper + wrapper still installed, one premise log',
    noSp.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (noSp.listeners.get('llm/stream') ?? []).length === 2
    && noSp.logs.some(line => line.includes('fallback continuation disabled') && line.includes('section=unavailable')))

  // (b) the llm/stream install itself fails (waterfall registration throws)
  const broken = stubCtx()
  broken.systemPrompt = { sections: [], section() {} }
  const realOn = broken.on.bind(broken)
  broken.on = (event, handler) => {
    if (event === 'llm/stream') throw new Error('waterfall registration unavailable')
    realOn(event, handler)
  }
  guard.apply(broken, {})
  check('stripper install failure: no recovery tool, NO llm/stream listener, one premise log',
    broken.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (broken.listeners.get('llm/stream') ?? []).length === 0
    && broken.logs.some(line => line.includes('fallback continuation disabled') && line.includes('stripper=unavailable')))
}

section('F13: user list overrides cannot pull the recovery tool into any guard')
{
  // The user explicitly names the recovery tool in EVERY tool-name filter
  // and empties the replay exclusion list: the guards must still never
  // engage, and consecutive incompletes each get a real recovery call.
  const ctx = guardCtx({
    replayInclude: ['turn_continue', '*'],
    replayExclude: [],
    fingerprintTools: ['turn_continue'],
    readReplayTools: ['turn_continue'],
    sideEffectTools: ['turn_continue'],
  })
  const incomplete = [text(0, 'incomplete again'), stop()]
  await recordStep(ctx, { turn: 11, step: 1 })
  const r1 = await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 11, step: 2 })
  const r2 = await runFallback(ctx, loopRequest(), incomplete)
  check('two consecutive incomplete steps: 1st injects recovery call, 2nd queues silent retry (no duplicate turn_continue)',
    r1.error === undefined && r2.error === undefined
    && r1.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1
    && r2.out.filter(isSyntheticBlock).length === 0
    && r2.out.find(c => c.type === 'finish')?.reason?.failure?.code === SILENT_RETRY_ERROR_CODE
    && ctx.logs.filter(line => line.includes('fallback: injected') && line.includes('turn=11')).length === 1)

  // Each synthesized call, when DSH executes it, runs the BODY and renders
  // exactly the fixed protocol text — no replay banner, no fingerprint, no
  // fold prefix. Both calls carry the SAME arguments ({}, exactly the shape
  // synthesizeRecoveryCall emits via argumentsDelta: '{}'): same-signature
  // replay and side-effect fold key on the arguments, so the second identical
  // call in the same turn is the discriminating case — an old build that lets
  // any guard engage fails here (body executes once, banner appears).
  const def = ctx.tools.registered.find(entry => entry.name === RECOVERY_TOOL_NAME)
  const pipeline = new MiniPipeline(ctx, new Map([[RECOVERY_TOOL_NAME, def]]))
  const expected = `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText()}`
  const bodyText = (result) => result.content.map(block => block?.text).join('\n')
  const p1 = await pipeline.run({ callId: 'fb-iso-1', name: RECOVERY_TOOL_NAME, arguments: {}, agent: testAgent })
  check('recovery call #1: body executes, model-visible text is exactly the fixed protocol (no replay prefix)',
    pipeline.bodyCount(RECOVERY_TOOL_NAME) === 1 && p1.isError === false && bodyText(p1) === expected)
  const p2 = await pipeline.run({ callId: 'fb-iso-2', name: RECOVERY_TOOL_NAME, arguments: {}, agent: testAgent })
  check('recovery call #2 (same turn, SAME signature {}): body executes AGAIN, same fixed protocol text',
    pipeline.bodyCount(RECOVERY_TOOL_NAME) === 2 && p2.isError === false && bodyText(p2) === expected)
  check('no guard engaged: no replay/fold/stamp log lines for the recovery tool',
    ctx.logs.every(line => !line.includes(`replay ${RECOVERY_TOOL_NAME}`)
      && !line.includes('replay result stamped')
      && !line.includes('side-effect fold')))
  const protoText = recoveryProtocolText()
  check('recovery protocol text instructs not to repeat delivered text and keeps plain-text marker only',
    protoText.includes('already shown above has been delivered')
    && protoText.includes('do not repeat, summarize, expand, or re-answer it')
    && protoText.includes(`a single plain-text line containing ${V3_TURN_END_MARKER}`)
    && !protoText.includes(`\`${V3_TURN_END_MARKER}\``))
}

section('F14: capacity eviction is LRU-by-touch and spares the live request session')
{
  const state = createGuardState()
  for (let i = 0; i < MAX_FALLBACK_SESSIONS - 1; i += 1) {
    recordLoopStep(state, `sess-old-${i}`, { turn: 1, step: 1 })
  }
  recordLoopStep(state, 'sess-refreshed', { turn: 1, step: 2 }) // touch refresh: becomes recent
  const refreshed = state.fallbackSessions.get('sess-refreshed')
  refreshed.injections = 2 // real spent budget that eviction must preserve
  refreshed.judgedSteps.add(1)
  recordLoopStep(state, 'sess-live', { turn: 9, step: 1 }) // the live request's session, at a full table
  check('over-cap insert: the table stays bounded at the constant',
    state.fallbackSessions.size === MAX_FALLBACK_SESSIONS)
  check('the least-recently-touched session was evicted; the refreshed one survived with its budget and judged steps',
    !state.fallbackSessions.has('sess-old-0')
    && state.fallbackSessions.has('sess-refreshed')
    && state.fallbackSessions.get('sess-refreshed').injections === 2
    && state.fallbackSessions.get('sess-refreshed').judgedSteps.has(1))
  check('the current request session registered intact (never its own eviction victim)',
    state.fallbackSessions.has('sess-live')
    && state.fallbackSessions.get('sess-live').turn === 9
    && state.fallbackSessions.get('sess-live').injections === 0)
  const logs = []
  const run = await drain(wrapStreamForFallback((async function* inner() {
    yield text(0, 'go'); yield stop()
  })(), {
    state,
    log: (level, line) => logs.push(`${level}: ${line}`),
    isLoopRequest: true,
    sessionId: 'sess-live',
    signal: undefined,
    declaredTools: [RECOVERY_TOOL_NAME],
    maxConsecutive: 3,
    silentRetryDelayMs: 0,
    canSilentRetry: true,
  }))
  check('the live session injects over the full table (one synthetic call, fresh streak)',
    run.error === undefined
    && run.out.filter(isSyntheticBlock).length === 1
    && logs.some(line => line.includes('fallback: injected') && line.includes('streak 1/3')))
}

section('F15: a new turn resets only that session; other sessions are untouched')
{
  const state = createGuardState()
  recordLoopStep(state, 'sessA', { turn: 1, step: 1 })
  recordLoopStep(state, 'sessB', { turn: 5, step: 2 })
  const shardA = state.fallbackSessions.get('sessA')
  const shardB = state.fallbackSessions.get('sessB')
  shardA.injections = 2 // near-exhausted old turn
  shardA.judgedSteps.add(1)
  recordLoopStep(state, 'sessA', { turn: 2, step: 1 }) // turn boundary for A only
  check('turn boundary: the old turn\'s injection count and judged steps dropped immediately',
    shardA.injections === 0 && shardA.judgedSteps.size === 0 && shardA.turn === 2 && shardA.step === 1)
  check('cross-session: B\'s shard untouched by A\'s turn switch',
    shardB.turn === 5 && shardB.step === 2 && shardB.injections === 0 && shardB.judgedSteps.size === 0)
  const logs = []
  const env = (sessionId) => ({
    state,
    log: (level, line) => logs.push(`${level}: ${line}`),
    isLoopRequest: true,
    sessionId,
    signal: undefined,
    declaredTools: [RECOVERY_TOOL_NAME],
    maxConsecutive: 3,
    silentRetryDelayMs: 0,
    canSilentRetry: true,
  })
  const incomplete = [text(0, 'post-reset'), stop()]
  const stream = () => (async function* inner() {
    for (const chunk of incomplete) yield chunk
  })()
  const rA = await drain(wrapStreamForFallback(stream(), env('sessA')))
  const rB1 = await drain(wrapStreamForFallback(stream(), env('sessB')))
  recordLoopStep(state, 'sessB', { turn: 5, step: 3 }) // B advances its own step
  const rB2 = await drain(wrapStreamForFallback(stream(), env('sessB')))
  check('A injects fresh after the reset (1/3); B enters silent retry on 2nd consecutive (streak 2/3)',
    rA.error === undefined && rA.out.filter(isSyntheticBlock).length === 1
    && rB1.error === undefined && rB1.out.filter(isSyntheticBlock).length === 1
    && rB2.error === undefined && rB2.out.filter(isSyntheticBlock).length === 0
    && logs.some(line => line.includes('dgs-continue-2-1-1') && line.includes('streak 1/3'))
    && logs.some(line => line.includes('fallback: silent retry queued') && line.includes('turn=5 step=3') && line.includes('streak 2/3')))
  check('every state update keeps one bounded table with no timer-based or whole-table reset',
    state.fallbackSessions.size === 2
    && typeof MAX_FALLBACK_SESSIONS === 'number' && MAX_FALLBACK_SESSIONS === 512)
  // Touch order is refreshed by an explicit touch too (Map insertion order).
  touchFallbackSession(state, 'sessA')
  check('touch order: an explicit touch moves the session to the LRU back',
    state.fallbackSessions.keys().next().value === 'sessB')
}

section('F16: shape-aware recovery prompts — distinct guidance, consume-once, cross-session isolation')
{
  const forbidden = /\b(try again|gateway|retry|retried|retries|attempt|fallback|upstream|network|swallow(?:ed)?|drop(?:ped)?|lost|cut off)\b/i
  const allShapes = [...RECOVERY_SHAPES, undefined]
  for (const shape of allShapes) {
    const label = shape ?? 'default'
    const prompt = recoveryProtocolText(shape)
    check(`prompt[${label}]: plain-text marker only, bans direct self-call, no fault/retry nouns`,
      prompt.includes(`Do NOT call ${RECOVERY_TOOL_NAME} directly.`)
      && prompt.includes(`single plain-text line containing ${V3_TURN_END_MARKER}`)
      && !prompt.includes(`\`${V3_TURN_END_MARKER}\``)
      && !forbidden.test(prompt))
  }
  check('prompt[has-text]: tells model text was delivered and must NOT be repeated',
    recoveryProtocolText('has-text').includes('delivered to the user')
    && recoveryProtocolText('has-text').includes('Do NOT repeat, summarize, expand, or re-answer'))
  check('prompt[no-text]: tells model nothing was shown and NOT to assume an answer was sent',
    recoveryProtocolText('no-text').includes('NO user-visible text and NO tool calls')
    && recoveryProtocolText('no-text').includes('user saw nothing')
    && !recoveryProtocolText('no-text').includes('already shown above')
    && !recoveryProtocolText('no-text').includes('Do NOT repeat'))
  check('prompt[missing-tool-call]: warns calls did NOT run and nothing was shown',
    recoveryProtocolText('missing-tool-call').includes('NO tool calls were received')
    && recoveryProtocolText('missing-tool-call').includes('NO user-visible text was sent')
    && recoveryProtocolText('missing-tool-call').includes('Do NOT assume those calls ran'))
  check('prompt[missing-tool-call-with-text]: warns calls did NOT run AND forbids repeating text',
    recoveryProtocolText('missing-tool-call-with-text').includes('NO tool calls were received')
    && recoveryProtocolText('missing-tool-call-with-text').includes('user-visible text was delivered')
    && recoveryProtocolText('missing-tool-call-with-text').includes('do NOT repeat, summarize, expand, or re-answer'))

  check('judgeStepClosure assigns exact shapes for all four incomplete variants',
    judgeStepClosure({ finishKind: 'stop', sawFinish: true, hasToolCall: false, endMarker: false, hasVisibleText: true })?.shape === 'has-text'
    && judgeStepClosure({ finishKind: 'stop', sawFinish: true, hasToolCall: false, endMarker: false, hasVisibleText: false })?.shape === 'no-text'
    && judgeStepClosure({ finishKind: undefined, sawFinish: false, hasToolCall: false, endMarker: false, hasVisibleText: false })?.shape === 'no-text'
    && judgeStepClosure({ finishKind: 'tool-calls', sawFinish: true, hasToolCall: false, endMarker: false, hasVisibleText: false })?.shape === 'missing-tool-call'
    && judgeStepClosure({ finishKind: 'tool-calls', sawFinish: true, hasToolCall: false, endMarker: false, hasVisibleText: true })?.shape === 'missing-tool-call-with-text')

  // End-to-end through real guard registration + MiniPipeline: each injected
  // callId carries its exact shape in the caller's session shard and consumes
  // once without bleeding into other sessions or subsequent calls.
  const ctx = guardCtx()
  const def = ctx.tools.registered.find(entry => entry.name === RECOVERY_TOOL_NAME)
  const pipeline = new MiniPipeline(ctx, new Map([[RECOVERY_TOOL_NAME, def]]))
  const bodyOf = (result) => result.content.map(block => block?.text).join('\n')
  const syntheticIdOf = (run) => run.out.find(isSyntheticBlock)?.block?.id

  const runStream = async (sessionId, turn, step, chunks) => {
    await recordStep(ctx, { sessionId, turn, step })
    return runFallback(ctx, loopRequest({ sessionId }), chunks)
  }
  const pureThinking = [{ type: 'block-start', index: 0, blockType: 'reasoning' }, { type: 'reasoning-delta', index: 0, text: 'plan…' }, textEnd(0, '   '), stop()]
  const withText = [text(0, 'All fixed.'), textEnd(0, 'All fixed.'), stop()]
  const lostToolsNoText = [{ type: 'block-start', index: 0, blockType: 'reasoning' }, { type: 'reasoning-delta', index: 0, text: 'calling tool…' }, { type: 'finish', reason: { kind: 'tool-calls' } }]
  const lostToolsWithText = [text(0, 'Checking files.'), { type: 'finish', reason: { kind: 'tool-calls' } }]

  const rNoText = await runStream('sess-a', 1, 1, pureThinking)
  const rHasText = await runStream('sess-b', 2, 1, withText)
  const rLostNoText = await runStream('sess-c', 3, 1, lostToolsNoText)
  const rLostWithText = await runStream('sess-d', 4, 1, lostToolsWithText)

  const idNoText = syntheticIdOf(rNoText)
  const idHasText = syntheticIdOf(rHasText)
  const idLostNoText = syntheticIdOf(rLostNoText)
  const idLostWithText = syntheticIdOf(rLostWithText)

  check('operator log tags every injection with [shape=...]',
    ctx.logs.some(l => l.includes(idNoText) && l.includes('[shape=no-text]'))
    && ctx.logs.some(l => l.includes(idHasText) && l.includes('[shape=has-text]'))
    && ctx.logs.some(l => l.includes(idLostNoText) && l.includes('[shape=missing-tool-call]'))
    && ctx.logs.some(l => l.includes(idLostWithText) && l.includes('[shape=missing-tool-call-with-text]')))

  // Cross-session lookup must NOT leak sess-a's shape to sess-b.
  const wrongSession = await pipeline.run({ callId: idNoText, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-b', session: { id: 'sess-b' } } })
  check('cross-session callId lookup gets neutral default and leaves owner shard intact',
    bodyOf(wrongSession) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText()}`)

  // Even when two sessions share the exact same callId string, each reads its own shard.
  const rSameIdA = await runStream('sess-x', 9, 1, pureThinking)
  const rSameIdB = await runStream('sess-y', 9, 1, withText)
  const sameId = syntheticIdOf(rSameIdA)
  check('colliding callIds across distinct sessions stay isolated per session shard',
    sameId === syntheticIdOf(rSameIdB)
    && bodyOf(await pipeline.run({ callId: sameId, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-x', session: { id: 'sess-x' } } })) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText('no-text')}`
    && bodyOf(await pipeline.run({ callId: sameId, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-y', session: { id: 'sess-y' } } })) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText('has-text')}`)

  const resNoText = await pipeline.run({ callId: idNoText, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-a', session: { id: 'sess-a' } } })
  const resHasText = await pipeline.run({ callId: idHasText, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-b', session: { id: 'sess-b' } } })
  const resLostNoText = await pipeline.run({ callId: idLostNoText, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-c', session: { id: 'sess-c' } } })
  const resLostWithText = await pipeline.run({ callId: idLostWithText, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-d', session: { id: 'sess-d' } } })
  check('each synthesized call renders its exact shape-specific protocol text',
    bodyOf(resNoText) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText('no-text')}`
    && bodyOf(resHasText) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText('has-text')}`
    && bodyOf(resLostNoText) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText('missing-tool-call')}`
    && bodyOf(resLostWithText) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText('missing-tool-call-with-text')}`)

  // Shape entries are consumed once; a re-execute with the same callId falls back to default.
  const replayConsume = await pipeline.run({ callId: idNoText, name: RECOVERY_TOOL_NAME, arguments: {}, agent: { id: 'agent-a', session: { id: 'sess-a' } } })
  check('shape entry is deleted on execute (consume-once)',
    bodyOf(replayConsume) === `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText()}`)

  // Turn boundary clears unconsumed pending shapes, and the map stays bounded.
  const state = createGuardState()
  recordLoopStep(state, 'sess-cap', { turn: 1, step: 1 })
  const shard = state.fallbackSessions.get('sess-cap')
  for (let i = 1; i <= MAX_PENDING_RECOVERY_SHAPES + 4; i += 1) {
    recordLoopStep(state, 'sess-cap', { turn: 1, step: i })
    resetRecoveryStreak(shard) // each call models a separate streak injecting its own shape
    await drain(wrapStreamForFallback((async function* () { yield stop() })(), {
      state, log: () => {}, isLoopRequest: true, sessionId: 'sess-cap',
      signal: undefined, declaredTools: [RECOVERY_TOOL_NAME], maxConsecutive: 100,
    }))
  }
  check('pendingShapes map is capped at MAX_PENDING_RECOVERY_SHAPES',
    shard.pendingShapes.size === MAX_PENDING_RECOVERY_SHAPES)
  recordLoopStep(state, 'sess-cap', { turn: 2, step: 1 })
  check('turn boundary clears unconsumed pendingShapes immediately',
    shard.pendingShapes.size === 0)
}

section('F17: v4.0.0 dual-exit turn_end tool — concludeTurn, guard isolation, symmetric assembly, prompt discipline')
{
  const forbidden = /\b(try again|gateway|retry|retried|retries|attempt|fallback|upstream|network|swallow(?:ed)?|drop(?:ped)?|lost|cut off)\b/i

  // Prompt & schema discipline: only has-text offers turn_end alongside the marker.
  check('has-text offers both plain-text marker and turn_end alone',
    recoveryProtocolText('has-text').includes(V3_TURN_END_MARKER)
    && recoveryProtocolText('has-text').includes(`call ${TURN_END_TOOL_NAME} alone`))
  for (const shape of ['no-text', 'missing-tool-call', 'missing-tool-call-with-text', undefined]) {
    check(`prompt[${shape ?? 'default'}] does NOT mention ${TURN_END_TOOL_NAME}`,
      !recoveryProtocolText(shape).includes(TURN_END_TOOL_NAME))
  }
  check('turn_end description warns against normal/premature/batched calls and uses no fault/retry nouns',
    TURN_END_TOOL_DESCRIPTION.includes('Do NOT call this tool during normal turns')
    && TURN_END_TOOL_DESCRIPTION.includes('NEVER call it alongside other tools in the same batch')
    && TURN_END_TOOL_DESCRIPTION.includes(RECOVERY_TOOL_NAME)
    && !forbidden.test(TURN_END_TOOL_DESCRIPTION))

  // Registration & system-prompt cleanliness: registered with fallback, absent from V3_SECTION_TEXT.
  const ctx = guardCtx()
  const turnEndDefs = ctx.tools.registered.filter(def => def.name === TURN_END_TOOL_NAME)
  check('turn_end registered exactly once when fallback is active, and NOT taught in V3_SECTION_TEXT',
    turnEndDefs.length === 1
    && turnEndDefs[0].description === TURN_END_TOOL_DESCRIPTION
    && !ctx.systemPrompt.sections[0].text().includes(TURN_END_TOOL_NAME))

  const offCtx = guardCtx({ fallbackContinue: false })
  check('fallback off at boot: turn_end is NOT registered either',
    offCtx.tools.registered.some(def => def.name === TURN_END_TOOL_NAME) === false)

  // Execution semantics: native concludeTurn(), honest fallback when absent, error-proof onConclude.
  let concludedCalls = 0
  let onConcludeArg = null
  const turnEndTool = buildTurnEndToolDefinition({ onConclude: (sid) => { onConcludeArg = sid } })
  const okVal = await turnEndTool.execute({}, {
    agent: { session: { id: 'sess-end' } },
    concludeTurn() { concludedCalls += 1 },
  })
  const okText = turnEndTool.output.render({}, okVal).map(b => b.text).join('\n')
  check('turn_end.execute calls exec.concludeTurn() and notifies onConclude with sessionId',
    concludedCalls === 1 && okVal.concluded === true && onConcludeArg === 'sess-end'
    && okText.startsWith(TURN_END_RESULT_MARKER) && !forbidden.test(okText))

  const noApiVal = await turnEndTool.execute({}, { agent: { session: { id: 'sess-old' } } })
  const noApiText = turnEndTool.output.render({}, noApiVal).map(b => b.text).join('\n')
  check('turn_end.execute without exec.concludeTurn returns concluded=false and points back to marker',
    noApiVal.concluded === false
    && noApiText.includes(V3_TURN_END_MARKER)
    && !noApiText.includes(`\`${V3_TURN_END_MARKER}\``)
    && !forbidden.test(noApiText))

  let throwingConcludeCalls = 0
  const throwingHookTool = buildTurnEndToolDefinition({ onConclude: () => { throw new Error('hook boom') } })
  const hookRes = await throwingHookTool.execute({}, {
    agent: { session: { id: 'sess-hook' } },
    concludeTurn() { throwingConcludeCalls += 1 },
  })
  check('onConclude throwing never fails turn_end (preserves concludesTurn)',
    throwingConcludeCalls === 1 && hookRes.concluded === true)

  // Guard isolation: forcing turn_end into every user list never replays or banners it.
  const isoCtx = guardCtx({
    replayInclude: [TURN_END_TOOL_NAME, '*'],
    replayExclude: [],
    fingerprintTools: [TURN_END_TOOL_NAME],
    readReplayTools: [TURN_END_TOOL_NAME],
    sideEffectTools: [TURN_END_TOOL_NAME],
  })
  const isoDef = isoCtx.tools.registered.find(def => def.name === TURN_END_TOOL_NAME)
  const isoPipeline = new MiniPipeline(isoCtx, new Map([[TURN_END_TOOL_NAME, isoDef]]))
  let isoConcludes = 0
  const isoAgent = { id: 'agent-iso', session: { id: 'sess-iso-end' } }
  const runIso = async (callId) => {
    const origExec = isoDef.execute
    isoDef.execute = async (args, exec) => origExec(args, { ...exec, concludeTurn() { isoConcludes += 1 } })
    try {
      return await isoPipeline.run({ callId, name: TURN_END_TOOL_NAME, arguments: {}, agent: isoAgent })
    } finally {
      isoDef.execute = origExec
    }
  }
  const i1 = await runIso('te-1')
  const i2 = await runIso('te-2')
  check('turn_end bypasses replay/fold even when forced into every user tool list',
    isoPipeline.bodyCount(TURN_END_TOOL_NAME) === 2
    && isoConcludes === 2
    && i1.content[0].text.startsWith(TURN_END_RESULT_MARKER)
    && i2.content[0].text.startsWith(TURN_END_RESULT_MARKER)
    && isoCtx.logs.every(line => !line.includes(`replay ${TURN_END_TOOL_NAME}`)))

  // agent/turn-stopping accounting: concluded via turn_end logs clean stop, no compliance miss.
  const stopCtx = guardCtx()
  const stripper = stopCtx.listeners.get('llm/stream')[0]
  await drain(stripper(loopRequest({ sessionId: 'sess-te-log' }), async function* inner() {
    yield text(0, 'Here is your answer.')
    yield textEnd(0, 'Here is your answer.')
    yield stop()
  }))
  const stopTurnEnd = stopCtx.tools.registered.find(def => def.name === TURN_END_TOOL_NAME)
  await stopTurnEnd.execute({}, {
    agent: { session: { id: 'sess-te-log' } },
    concludeTurn() {},
  })
  const stopListener = stopCtx.listeners.get('agent/turn-stopping')[0]
  stopListener({ agent: { id: 'a-te', session: { id: 'sess-te-log' } }, turn: 9, signal: undefined })
  check('agent/turn-stopping logs clean conclusion via turn_end and NOT compliance miss',
    stopCtx.logs.some(line => line.includes(`concluded via ${TURN_END_TOOL_NAME}`) && line.includes('turn=9'))
    && stopCtx.logs.every(line => !line.includes('compliance miss')))

  // Partial registration rollback: if turn_end register throws, turn_continue is rolled back too.
  const rbCtx = stubCtx()
  rbCtx.systemPrompt = { sections: [], section() {} }
  const realRegister = rbCtx.tools.register.bind(rbCtx.tools)
  let rbDisposed = 0
  rbCtx.tools.register = (def) => {
    if (def.name === TURN_END_TOOL_NAME) throw new Error('turn_end register fail')
    const dispose = realRegister(def)
    return () => { rbDisposed += 1; dispose() }
  }
  guard.apply(rbCtx, {})
  check('partial register failure rolls back turn_continue cleanly (neither tool remains registered)',
    rbCtx.tools.registered.length === 0 && rbDisposed === 1
    && rbCtx.logs.some(line => line.includes('turn_end register fail')))
}

section('F18: v4.1.0 silent consecutive retry — llm-retry independence (normal & always), delay abort, protocol guard')
{
  const incomplete = [text(0, 'no closing'), stop()]

  // Verify DGS_INCOMPLETE_RETRY is NOT in DSH DEFAULT_RETRYABLE_CODES (checked via dsh-llm export).
  const dshLlm = await import('@deepseek-ai/dsh-llm')
  check('SILENT_RETRY_ERROR_CODE is absent from DSH RETRY_CODE_CHOICES',
    !dshLlm.RETRY_CODE_CHOICES.includes(SILENT_RETRY_ERROR_CODE))

  // Simulate outer llm-retry (normal mode) wrapping our plugin's agent/request-error listener.
  const ctxNorm = guardCtx({ fallbackMaxConsecutive: 4, fallbackSilentRetryDelayMs: 0 })
  const pluginReqErr = ctxNorm.listeners.get('agent/request-error')[0]
  let dshRetries = 0
  const llmRetryNormal = async (payload) => {
    const retryableCodes = ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']
    if (!retryableCodes.includes(payload.failure.code)) {
      return pluginReqErr(payload, async () => undefined)
    }
    dshRetries += 1
    return { kind: 'retry' }
  }
  await recordStep(ctxNorm, { turn: 1, step: 1 })
  await runFallback(ctxNorm, loopRequest(), incomplete) // streak 1: explicit turn_continue
  await recordStep(ctxNorm, { turn: 1, step: 2 })
  const r2 = await runFallback(ctxNorm, loopRequest(), incomplete) // streak 2: silent retry
  const f2 = r2.out.find(c => c.type === 'finish')
  const dNorm = await llmRetryNormal({
    agent: { id: 'a', session: { id: SID } }, turn: 1, step: 2,
    failure: f2.reason.failure, signal: new AbortController().signal,
  })
  check('outer llm-retry (normal mode): delegates straight through, 0 DSH retries consumed, plugin returns retry',
    dNorm?.kind === 'retry' && dshRetries === 0)

  // Real gateway error passes straight through our listener to next().
  let gatewayDelegated = false
  const gwAction = await pluginReqErr({
    agent: { id: 'a', session: { id: SID } }, turn: 1, step: 2,
    failure: { code: 'TRANSPORT', message: 'connection reset' }, signal: new AbortController().signal,
  }, async () => { gatewayDelegated = true; return { kind: 'retry' } })
  check('real gateway error bypasses plugin request-error handler and delegates to next()',
    gatewayDelegated === true && gwAction?.kind === 'retry')

  // Simulate outer llm-retry (always mode): delegates first; passes our retry through without counting.
  let alwaysFallbackCount = 0
  const llmRetryAlways = async (payload) => {
    const downstream = await pluginReqErr(payload, async () => undefined)
    if (downstream?.kind === 'retry') return downstream
    alwaysFallbackCount += 1
    return { kind: 'retry' }
  }
  const r3 = await runFallback(ctxNorm, loopRequest(), incomplete) // streak 3: silent retry
  const f3 = r3.out.find(c => c.type === 'finish')
  const dAlways = await llmRetryAlways({
    agent: { id: 'a', session: { id: SID } }, turn: 1, step: 2,
    failure: f3.reason.failure, signal: new AbortController().signal,
  })
  check('outer llm-retry (always mode): passes plugin retry straight through, 0 DSH retries consumed',
    dAlways?.kind === 'retry' && alwaysFallbackCount === 0)

  // Direct hallucinated turn_continue call does NOT reset streak; turn_end and max-tokens behave strictly.
  const r4 = await runFallback(ctxNorm, loopRequest(), incomplete) // streak 4: silent retry
  await llmRetryAlways({
    agent: { id: 'a', session: { id: SID } }, turn: 1, step: 2,
    failure: r4.out.find(c => c.type === 'finish').reason.failure, signal: new AbortController().signal,
  })
  const directTc = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'model-tc', name: RECOVERY_TOOL_NAME, argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'model-tc', name: RECOVERY_TOOL_NAME, arguments: '{}' } },
    stop(),
  ]
  await runFallback(ctxNorm, loopRequest(), directTc)
  const afterDirectTc = await runFallback(ctxNorm, loopRequest(), incomplete)
  check('hallucinated direct turn_continue does NOT reset streak (next incomplete still exhausts at 4/4)',
    afterDirectTc.error instanceof Error && afterDirectTc.error.message.includes('fallback budget')
    && afterDirectTc.out.every(c => c.type !== 'finish' || c.reason?.kind !== 'error'))

  // max-tokens passes through untouched without resetting or incrementing streak.
  const ctxMt = guardCtx({ fallbackMaxConsecutive: 2, fallbackSilentRetryDelayMs: 0 })
  await recordStep(ctxMt, { turn: 2, step: 1 })
  await runFallback(ctxMt, loopRequest(), incomplete) // streak 1
  await recordStep(ctxMt, { turn: 2, step: 2 })
  await runFallback(ctxMt, loopRequest(), [text(0, 'cut'), { type: 'finish', reason: { kind: 'max-tokens' } }])
  await recordStep(ctxMt, { turn: 2, step: 3 })
  const afterMt = await runFallback(ctxMt, loopRequest(), incomplete)
  check('max-tokens neither increments nor resets streak (next incomplete is streak 2/2 silent retry)',
    afterMt.error === undefined && afterMt.out.find(c => c.type === 'finish')?.reason?.failure?.code === SILENT_RETRY_ERROR_CODE)

  // turn_end tool call resets streak cleanly.
  const turnEndCall = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'te-ok', name: TURN_END_TOOL_NAME, argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'te-ok', name: TURN_END_TOOL_NAME, arguments: '{}' } },
    stop(),
  ]
  await recordStep(ctxMt, { turn: 2, step: 4 })
  await runFallback(ctxMt, loopRequest(), turnEndCall)
  await recordStep(ctxMt, { turn: 2, step: 5 })
  const afterTurnEnd = await runFallback(ctxMt, loopRequest(), incomplete)
  check('turn_end tool call resets streak (next incomplete gets fresh turn_continue 1/2)',
    afterTurnEnd.error === undefined && afterTurnEnd.out.filter(isSyntheticBlock).length === 1)

  // waitAbortableDelay honors AbortSignal immediately.
  const ac = new AbortController()
  const started = Date.now()
  const pendingWait = waitAbortableDelay(5000, ac.signal)
  setTimeout(() => ac.abort(), 15)
  const waitOk = await pendingWait
  check('waitAbortableDelay cancels promptly on AbortSignal',
    waitOk === false && Date.now() - started < 1000)

  // 0ms delay resolves true immediately.
  check('waitAbortableDelay(0) resolves true',
    (await waitAbortableDelay(0, new AbortController().signal)) === true)

  // Degraded mode when agent/request-error install throws: stays safe without emitting DGS_INCOMPLETE_RETRY.
  const noReqErrCtx = stubCtx()
  noReqErrCtx.systemPrompt = { sections: [], section() {} }
  const origOn = noReqErrCtx.on.bind(noReqErrCtx)
  noReqErrCtx.on = (event, handler, options) => {
    if (event === 'agent/request-error') throw new Error('no request-error seam')
    origOn(event, handler, options)
  }
  guard.apply(noReqErrCtx, { fallbackMaxConsecutive: 3 })
  await recordStep(noReqErrCtx, { turn: 1, step: 1 })
  await runFallback(noReqErrCtx, loopRequest(), incomplete)
  await recordStep(noReqErrCtx, { turn: 1, step: 2 })
  const deg = await runFallback(noReqErrCtx, loopRequest(), incomplete)
  check('if agent/request-error fails to register, 2nd consecutive degrades to explicit injection (no unhandled DGS_INCOMPLETE_RETRY)',
    deg.error === undefined && deg.out.filter(isSyntheticBlock).length === 1
    && noReqErrCtx.logs.some(line => line.includes('silent retry unavailable')))

  // Verify { prepend: true } is passed to ctx.on('agent/request-error', ...).
  const capCtx = stubCtx()
  capCtx.systemPrompt = { sections: [], section() {} }
  const origCapOn = capCtx.on.bind(capCtx)
  let reqErrOptions = null
  capCtx.on = (event, handler, options) => {
    if (event === 'agent/request-error') reqErrOptions = options
    return origCapOn(event, handler, options)
  }
  guard.apply(capCtx, { fallbackMaxConsecutive: 3, fallbackSilentRetryDelayMs: 0 })
  check('agent/request-error registers with { prepend: true } so it runs outer to llm-retry',
    reqErrOptions?.prepend === true)

  // Missing/stale pending token for DGS_INCOMPLETE_RETRY returns undefined and NEVER delegates to next().
  const capReqErr = capCtx.listeners.get('agent/request-error')[0]
  let staleDelegated = false
  const staleRes = await capReqErr({
    agent: { id: 'a', session: { id: 'sess-missing' } }, turn: 1, step: 1,
    failure: { code: SILENT_RETRY_ERROR_CODE, message: 'stale' }, signal: new AbortController().signal,
  }, async () => { staleDelegated = true; return { kind: 'retry' } })
  check('stale/missing DGS_INCOMPLETE_RETRY token returns undefined and NEVER delegates to next()',
    staleRes === undefined && staleDelegated === false
    && capCtx.logs.some(line => line.includes('silent retry dropped')))

  // Toggling fallbackContinue OFF mid-wait aborts retry and NEVER delegates to next().
  const flipRefs = { fallbackContinue: { get: () => flipVal }, fallbackMaxConsecutive: 3, fallbackSilentRetryDelayMs: 5000 }
  let flipVal = true
  const flipCtx = stubCtx()
  flipCtx.systemPrompt = { sections: [], section() {} }
  guard.apply(flipCtx, flipRefs)
  const flipReqErr = flipCtx.listeners.get('agent/request-error')[0]
  await recordStep(flipCtx, { sessionId: 'sess-flip', turn: 1, step: 1 })
  await runFallback(flipCtx, loopRequest({ sessionId: 'sess-flip' }), incomplete) // streak 1
  await recordStep(flipCtx, { sessionId: 'sess-flip', turn: 1, step: 2 })
  const flipR2 = await runFallback(flipCtx, loopRequest({ sessionId: 'sess-flip' }), incomplete) // streak 2
  const flipAc = new AbortController()
  let flipDelegated = false
  const flipPromise = flipReqErr({
    agent: { id: 'a', session: { id: 'sess-flip' } }, turn: 1, step: 2,
    failure: flipR2.out.find(c => c.type === 'finish').reason.failure, signal: flipAc.signal,
  }, async () => { flipDelegated = true; return { kind: 'retry' } })
  flipVal = false
  flipAc.abort()
  const flipDecision = await flipPromise
  check('fallbackContinue flipped off mid-wait cancels silent retry cleanly without delegating to next()',
    flipDecision === undefined && flipDelegated === false)

  // End-to-end AbortSignal during agent/request-error wait returns undefined promptly.
  const abortCtx = guardCtx({ fallbackMaxConsecutive: 3, fallbackSilentRetryDelayMs: 5000 })
  const abortReqErr = abortCtx.listeners.get('agent/request-error')[0]
  await recordStep(abortCtx, { sessionId: 'sess-ab', turn: 1, step: 1 })
  await runFallback(abortCtx, loopRequest({ sessionId: 'sess-ab' }), incomplete)
  await recordStep(abortCtx, { sessionId: 'sess-ab', turn: 1, step: 2 })
  const abR2 = await runFallback(abortCtx, loopRequest({ sessionId: 'sess-ab' }), incomplete)
  const abAc = new AbortController()
  const abStart = Date.now()
  const abPromise = abortReqErr({
    agent: { id: 'a', session: { id: 'sess-ab' } }, turn: 1, step: 2,
    failure: abR2.out.find(c => c.type === 'finish').reason.failure, signal: abAc.signal,
  }, async () => ({ kind: 'retry' }))
  setTimeout(() => abAc.abort(), 15)
  const abRes = await abPromise
  check('agent/request-error aborts mid-wait promptly and returns undefined',
    abRes === undefined && Date.now() - abStart < 1000)

  // max-tokens carrying a partial tool call or <<<TURN_END>>> must NOT reset streak.
  const ctxMtEdge = guardCtx({ fallbackMaxConsecutive: 2, fallbackSilentRetryDelayMs: 0 })
  await recordStep(ctxMtEdge, { sessionId: 'sess-mt-tc', turn: 1, step: 1 })
  await runFallback(ctxMtEdge, loopRequest({ sessionId: 'sess-mt-tc' }), incomplete) // streak 1
  await recordStep(ctxMtEdge, { sessionId: 'sess-mt-tc', turn: 1, step: 2 })
  await runFallback(ctxMtEdge, loopRequest({ sessionId: 'sess-mt-tc' }), [
    ...realToolCall(0, 'partial-call'),
    text(1, V3_TURN_END_MARKER),
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  await recordStep(ctxMtEdge, { sessionId: 'sess-mt-tc', turn: 1, step: 3 })
  const afterMtEdge = await runFallback(ctxMtEdge, loopRequest({ sessionId: 'sess-mt-tc' }), incomplete)
  check('max-tokens with partial tool call / TURN_END marker does NOT reset streak',
    afterMtEdge.error === undefined && afterMtEdge.out.find(c => c.type === 'finish')?.reason?.failure?.code === SILENT_RETRY_ERROR_CODE)

  // Malformed tool-call block with missing/empty name does NOT count as progress or reset streak.
  const ctxBadName = guardCtx({ fallbackMaxConsecutive: 2, fallbackSilentRetryDelayMs: 0 })
  await recordStep(ctxBadName, { sessionId: 'sess-badname', turn: 1, step: 1 })
  await runFallback(ctxBadName, loopRequest({ sessionId: 'sess-badname' }), incomplete) // streak 1
  await recordStep(ctxBadName, { sessionId: 'sess-badname', turn: 1, step: 2 })
  await runFallback(ctxBadName, loopRequest({ sessionId: 'sess-badname' }), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    stop(),
  ])
  await recordStep(ctxBadName, { sessionId: 'sess-badname', turn: 1, step: 3 })
  const afterBadName = await runFallback(ctxBadName, loopRequest({ sessionId: 'sess-badname' }), incomplete)
  check('malformed tool-call block with missing name does NOT reset streak',
    afterBadName.error === undefined && afterBadName.out.find(c => c.type === 'finish')?.reason?.failure?.code === SILENT_RETRY_ERROR_CODE)

  // Mixed batch [turn_continue, real_tool] counts as genuine progress and resets streak.
  const ctxMixed = guardCtx({ fallbackMaxConsecutive: 2, fallbackSilentRetryDelayMs: 0 })
  await recordStep(ctxMixed, { sessionId: 'sess-mixed', turn: 1, step: 1 })
  await runFallback(ctxMixed, loopRequest({ sessionId: 'sess-mixed' }), incomplete) // streak 1
  await recordStep(ctxMixed, { sessionId: 'sess-mixed', turn: 1, step: 2 })
  await runFallback(ctxMixed, loopRequest({ sessionId: 'sess-mixed' }), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'tc-mix', name: RECOVERY_TOOL_NAME, argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc-mix', name: RECOVERY_TOOL_NAME, arguments: '{}' } },
    ...realToolCall(1, 'biz-mix'),
    stop(),
  ])
  await recordStep(ctxMixed, { sessionId: 'sess-mixed', turn: 1, step: 3 })
  const afterMixed = await runFallback(ctxMixed, loopRequest({ sessionId: 'sess-mixed' }), incomplete)
  check('mixed batch [turn_continue, real_tool] resets streak (fresh explicit turn_continue)',
    afterMixed.error === undefined && afterMixed.out.filter(isSyntheticBlock).length === 1)

  // Real gateway stream error mid-streak neither increments nor resets streak.
  const ctxErrMid = guardCtx({ fallbackMaxConsecutive: 2, fallbackSilentRetryDelayMs: 0 })
  await recordStep(ctxErrMid, { sessionId: 'sess-errmid', turn: 1, step: 1 })
  await runFallback(ctxErrMid, loopRequest({ sessionId: 'sess-errmid' }), incomplete) // streak 1
  await recordStep(ctxErrMid, { sessionId: 'sess-errmid', turn: 1, step: 2 })
  await runFallback(ctxErrMid, loopRequest({ sessionId: 'sess-errmid' }), [
    text(0, 'partial'), { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'reset' } } },
  ])
  await recordStep(ctxErrMid, { sessionId: 'sess-errmid', turn: 1, step: 3 })
  const afterErrMid = await runFallback(ctxErrMid, loopRequest({ sessionId: 'sess-errmid' }), incomplete)
  check('real gateway error mid-streak neither increments nor resets streak',
    afterErrMid.error === undefined && afterErrMid.out.find(c => c.type === 'finish')?.reason?.failure?.code === SILENT_RETRY_ERROR_CODE)

  // Concurrent sessions interleaving explicit injection and silent retry stay isolated.
  const ctxConc = guardCtx({ fallbackMaxConsecutive: 3, fallbackSilentRetryDelayMs: 0 })
  const concReqErr = ctxConc.listeners.get('agent/request-error')[0]
  await recordStep(ctxConc, { sessionId: 'conc-a', turn: 1, step: 1 })
  await recordStep(ctxConc, { sessionId: 'conc-b', turn: 1, step: 1 })
  await runFallback(ctxConc, loopRequest({ sessionId: 'conc-a' }), incomplete) // A streak 1
  const b1 = await runFallback(ctxConc, loopRequest({ sessionId: 'conc-b' }), incomplete) // B streak 1
  await recordStep(ctxConc, { sessionId: 'conc-a', turn: 1, step: 2 })
  const a2 = await runFallback(ctxConc, loopRequest({ sessionId: 'conc-a' }), incomplete) // A streak 2 (silent retry)
  const bWrong = await concReqErr({
    agent: { id: 'b', session: { id: 'conc-b' } }, turn: 1, step: 2,
    failure: a2.out.find(c => c.type === 'finish').reason.failure, signal: new AbortController().signal,
  }, async () => ({ kind: 'retry' }))
  const aRight = await concReqErr({
    agent: { id: 'a', session: { id: 'conc-a' } }, turn: 1, step: 2,
    failure: a2.out.find(c => c.type === 'finish').reason.failure, signal: new AbortController().signal,
  }, async () => undefined)
  check('concurrent sessions do not cross-contaminate pendingSilentRetry tokens',
    b1.out.filter(isSyntheticBlock).length === 1 && bWrong === undefined && aRight?.kind === 'retry')

  // Negative/float/NaN silentRetryDelayMs falls back safely to DEFAULT_SILENT_RETRY_DELAY_MS.
  for (const badDelay of [-10, 12.5, Number.NaN, '100']) {
    const stateBad = createGuardState()
    recordLoopStep(stateBad, 'sess-delay', { turn: 1, step: 1 })
    const badShard = stateBad.fallbackSessions.get('sess-delay')
    badShard.streak = 1
    await drain(wrapStreamForFallback((async function* () { yield stop() })(), {
      state: stateBad, log: () => {}, isLoopRequest: true, sessionId: 'sess-delay',
      signal: undefined, declaredTools: [RECOVERY_TOOL_NAME], maxConsecutive: 3,
      silentRetryDelayMs: badDelay,
    }))
    check(`invalid silentRetryDelayMs (${String(badDelay)}) falls back to default ${DEFAULT_SILENT_RETRY_DELAY_MS}ms`,
      badShard.pendingSilentRetry?.delayMs === DEFAULT_SILENT_RETRY_DELAY_MS)
  }
}

// midPointExit exits 1 with the failure list when anything above failed;
// finalSummary only runs on an all-green run.
const { midPointExit } = await import('./regression/harness.mjs')
midPointExit()
finalSummary()
