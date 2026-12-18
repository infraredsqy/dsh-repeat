#!/usr/bin/env node
/**
 * v3.3.0 — incomplete-output fallback continuation: offline invariant suite.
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
 * Pins (docs/CLEAN-VIEW-ROADMAP.md 第三解 + node spec):
 *   1. the three incomplete classes trigger exactly once per step; healthy,
 *      marker-compliant, real-tool-call, cancel, and DSH-retry streams never
 *      trigger;
 *   2. the recovery tool is side-effect-free, passes the policy pipeline
 *      without approval, and injection only fires while the tool is declared
 *      in that request; the synthesized call never names a business tool;
 *   3. the tool result text carries the three protocol layers and the batch
 *      allowance, with no "try again" or infrastructure narrative;
 *   4. only plugin injections count, per turn, never reset by business
 *      calls; after the 3rd the next incomplete step ends the turn with a
 *      DSH-visible error and no fourth prompt;
 *   5. original chunks pass through untouched, the synthetic call is
 *      appended after them, and tool name / call-id prefix / result marker /
 *      operator log are all identifiable;
 *   6. the v3 marker stripper composes with this wrapper unchanged;
 *   7. the size-cap housekeeping keeps THIS request's live keys: past the
 *      caps the stale history is dropped, but the live turn's count and the
 *      live step's dedupe entry survive — overflow cleanup never re-opens
 *      the per-turn budget nor un-dedupes an already-judged step.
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
  RECOVERY_CALL_ID_PREFIX,
  RECOVERY_RESULT_MARKER,
  RECOVERY_TOOL_DESCRIPTION,
  recoveryProtocolText,
  buildRecoveryToolDefinition,
  judgeStepClosure,
  synthesizeRecoveryCall,
  wrapStreamForFallback,
  createGuardState,
} from '../plugin/index.js'

const SID = 'sess-fallback'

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
  const ctx = stubCtx()
  guard.apply(ctx, {})
  // Each case gets its own turn: the per-turn budget must never silence a
  // class demonstration.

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
  const after = r5.out.slice(truncated.length)
  check('class 3 max-token truncation: original finish kept, synthetic call appended, corrective stop finish last',
    r5.error === undefined
    && r5.out[2] === truncated[2]
    && after.filter(isSyntheticBlock).length === 1
    && after.at(-1)?.type === 'finish' && after.at(-1).reason?.kind === 'stop'
    && r5.out.filter(chunk => chunk.type === 'finish').length === 2)

  check('every injection leaves one operator log naming tool, call id, position, and budget',
    ctx.logs.filter(line => line.includes('fallback: injected')
      && line.includes(RECOVERY_TOOL_NAME)
      && line.includes(RECOVERY_CALL_ID_PREFIX)
      && line.includes('/3 this turn')
      && line.includes('original output preserved')).length === 5)
}

section('F2: healthy shapes never trigger')
{
  const ctx = stubCtx()
  guard.apply(ctx, {})
  const cases = [
    ['marker-compliant stop', record => record, [text(0, 'All done.'), textEnd(0, 'All done.\n<<<TURN_END>>>'), stop()]],
    ['real tool call, no marker', record => record, [...realToolCall(0, 'call-real-1'), stop()]],
    ['marker split across deltas', record => record, [text(0, 'done <<'), text(0, '<TURN_END>>>'), stop()]],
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
// 2. Budget — plugin injections only, per turn; exhaustion ends the turn.
// ---------------------------------------------------------------------------

section('F3: fallback budget counts injections only and errors the turn when exhausted')
{
  const ctx = stubCtx()
  guard.apply(ctx, {})
  const incomplete = [text(0, 'still going'), stop()]
  const healthyCall = [...realToolCall(0, 'call-biz'), stop()]

  await recordStep(ctx, { turn: 7, step: 1 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 7, step: 2 })
  await runFallback(ctx, loopRequest(), healthyCall) // business call: no add, no reset
  await recordStep(ctx, { turn: 7, step: 3 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 7, step: 4 })
  await runFallback(ctx, loopRequest(), incomplete)
  check('business tool call neither adds to nor resets the count (2nd injection still reports 2/3)',
    ctx.logs.some(line => line.includes('turn=7 step=3') && line.includes('(2/3 this turn'))
    && ctx.logs.filter(line => line.includes('fallback: injected') && line.includes('turn=7')).length === 3)

  await recordStep(ctx, { turn: 7, step: 5 })
  const exhausted = await runFallback(ctx, loopRequest(), incomplete)
  check('4th incomplete step: no injection, wrapper throws a DSH-visible turn error',
    exhausted.error instanceof Error
    && exhausted.error.message.includes('fallback budget')
    && exhausted.error.message.includes('turn=7')
    && exhausted.out.length === incomplete.length
    && exhausted.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at])))
  check('exhaustion is logged operator-side exactly once',
    ctx.logs.filter(line => line.includes('fallback budget exhausted')).length === 1)

  await recordStep(ctx, { turn: 8, step: 1 })
  const freshTurn = await runFallback(ctx, loopRequest(), incomplete)
  check('a new turn resets the budget (fresh injection, 1/3)',
    freshTurn.error === undefined && freshTurn.out.length === incomplete.length + 3
    && ctx.logs.some(line => line.includes('turn=8 step=1') && line.includes('(1/3 this turn')))
}

section('F4: budget bound is configurable; one injection per step')
{
  const ctx = stubCtx()
  guard.apply(ctx, { fallbackMaxPerTurn: 1 })
  const incomplete = [text(0, 'go'), stop()]
  await recordStep(ctx, { turn: 1, step: 1 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 1, step: 2 })
  const second = await runFallback(ctx, loopRequest(), incomplete)
  check('fallbackMaxPerTurn=1: the second incomplete step ends the turn with the error',
    second.error instanceof Error && second.error.message.includes('fallback budget'))

  const ctx2 = stubCtx()
  guard.apply(ctx2, {})
  await recordStep(ctx2, { sessionId: SID, turn: 3, step: 4 })
  const first = await runFallback(ctx2, loopRequest(), incomplete)
  const again = await runFallback(ctx2, loopRequest(), incomplete)
  check('same step streamed twice: at most one injection (per-step dedupe)',
    first.out.length === incomplete.length + 3 && again.out.length === incomplete.length && again.error === undefined)

  const ctx3 = stubCtx()
  guard.apply(ctx3, {})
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
  const ctx = stubCtx()
  guard.apply(ctx, {})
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
  check('result carries the three protocol layers',
    body.includes('ended without a valid closing')
    && body.includes('<<<TURN_END>>>')
    && body.includes('alone on its own final line')
    && body.includes('emit the required tool calls directly'))
  check('result allows batched calls explicitly', body.includes('one batch'))
  check('result contains no "try again" or infrastructure narrative',
    !/try again|call (?:me |it )?again|once more|re-?send|gateway|retry|retried|retries|fallback|attempt|network|transport|connection|time-?out|failed|failure|lost|missing|corrupt|error|recover|recovery|protocol check|count/i.test(recoveryProtocolText()))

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
    ['error finish', { finishKind: 'error', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['aborted finish', { finishKind: 'aborted', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['max-tokens no call', { finishKind: 'max-tokens', sawFinish: true, hasToolCall: false, endMarker: false }, true],
    ['no finish no call', { finishKind: undefined, sawFinish: false, hasToolCall: false, endMarker: false }, false],
  ]
  check('judgment table: healthy/retry shapes stay undefined; incomplete classes verdict with the right corrective-finish flag',
    pure?.correctiveFinish === false
    && table.every(([label, input, expected]) => {
      void label
      const verdict = judgeStepClosure(input)
      return expected === undefined ? verdict === undefined : (verdict !== undefined && verdict.correctiveFinish === expected)
    }))
}

// ---------------------------------------------------------------------------
// 4. REAL DSH assembly — the synthetic stream survives the loop's assembler
//    and the durable-boundary record validation.
// ---------------------------------------------------------------------------

section('F6: synthetic chunks pass the real BlockAssembler and the durable stream validation')
{
  const ctx = stubCtx()
  guard.apply(ctx, {})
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
  check('class 3 assembly: corrective stop finish keeps the synthetic call through the assembler',
    assembler3.finish.kind === 'stop'
    && assembler3.blocks().some(block => block.type === 'tool-call' && block.name === RECOVERY_TOOL_NAME))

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
  const ctx = stubCtx()
  guard.apply(ctx, {})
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
  check('marker stream through both wrappers: marker stripped for the loop, no fallback injection (raw text judged)',
    composed.error === undefined
    && composed.out.length === 2 // the stripper folds the marker-bearing tail into the authoritative block-end
    && composed.out.every(chunk => JSON.stringify(chunk).includes('<<<TURN_END>>>') === false))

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
  const ctx = stubCtx()
  guard.apply(ctx, { fallbackContinue: false })
  check('fallbackContinue=false: no recovery tool registered, no wrapper listener',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (ctx.listeners.get('llm/stream') ?? []).length === 1)

  const callId = 'tlg-continue-3-2-1'
  const chunks = synthesizeRecoveryCall({ blockIndex: 4, callId, correctiveFinish: true, replayState: { response: { id: 'r1' } } })
  check('synthesis: closed block, consistent ids/indexes, tool name only ever the recovery tool',
    chunks.length === 4
    && chunks[0].index === 4 && chunks[1].index === 4 && chunks[2].index === 4
    && chunks[1].id === callId && chunks[2].block.id === callId
    && chunks[1].name === RECOVERY_TOOL_NAME && chunks[2].block.name === RECOVERY_TOOL_NAME
    && chunks[2].block.arguments === chunks[1].argumentsDelta
    && chunks.at(-1).reason?.kind === 'stop'
    && chunks.every(chunk => !('name' in chunk) || chunk.name !== 'read' || chunk.name === RECOVERY_TOOL_NAME))

  const noReplay = synthesizeRecoveryCall({ blockIndex: 0, callId })
  check('synthesis without corrective finish: exactly the three block chunks',
    noReplay.length === 3 && noReplay.every(chunk => chunk.type !== 'finish'))

  // A wrapper that never yields must never judge: drive the pure wrapper on a
  // broken env (no state) — fail-soft, no throw out of the generator.
  const broken = drain(wrapStreamForFallback((async function* () { yield text(0, 'x'); yield stop() })(), {
    state: undefined, log: () => {}, isLoopRequest: true, sessionId: SID,
    signal: undefined, declaredTools: [RECOVERY_TOOL_NAME], maxPerTurn: 3,
  }))
  check('wrapper fails soft on a broken environment (never corrupts the watched stream)',
    (await broken).out.length === 2 && (await broken).error === undefined)
}

// ---------------------------------------------------------------------------
// 7. Size-cap housekeeping — cleanup must keep the live turn/step keys.
// ---------------------------------------------------------------------------

section('F9: overflow cleanup keeps the live keys (budget and dedupe survive)')
{
  // Direct env drives (F8 style): the plugin's private state is replaced by a
  // createGuardState() instance pre-filled past the caps with stale history
  // plus the live keys, exactly the long-lived-process shape that broke the
  // blind clear(). The stale fills use turn/step keys a real session would
  // have accumulated.
  const incomplete = [text(0, 'still incomplete'), stop()]
  // Pin the loop position exactly as the agent/pre-step seam does, then hand
  // the wrapper a direct env (F8 style): the plugin's private state is a
  // createGuardState() instance pre-filled past the caps with stale history
  // plus the live keys — the long-lived-process shape that broke the blind
  // clear().
  const directEnv = (state, logs, { turn, step }) => {
    state.loopSteps.set(SID, { turn, step })
    return {
      state,
      log: (level, line) => logs.push(`${level}: ${line}`),
      isLoopRequest: true,
      sessionId: SID,
      signal: undefined,
      declaredTools: [RECOVERY_TOOL_NAME],
      maxPerTurn: 3,
    }
  }

  // A — counts overflow: the live turn already burned its budget (3/3); a
  // blind clear() would reset it and inject a 4th time.
  {
    const state = createGuardState()
    const liveTurnKey = `${SID}@1000`
    state.fallbackCounts.set(liveTurnKey, 3)
    for (let i = 0; i < 600; i += 1) state.fallbackCounts.set(`sess-old-${i}@${i}`, 1)
    for (let i = 0; i < 1100; i += 1) state.fallbackSteps.add(`sess-old-${i}@${i}@1`)
    const logs = []
    const run = await drain(wrapStreamForFallback((async function* inner() {
      for (const chunk of incomplete) yield chunk
    })(), directEnv(state, logs, { turn: 1000, step: 4 })))
    check('counts overflow: the live turn\'s spent budget survives cleanup — the 4th step ends the turn with the error, no 4th injection',
      run.error instanceof Error && run.error.message.includes('fallback budget')
      && run.out.length === incomplete.length
      && state.fallbackCounts.get(liveTurnKey) === 3)
    check('counts overflow: cleanup actually shrank the map to the live entries',
      state.fallbackCounts.size === 1)
  }

  // B — steps overflow: this step was already injected once; a blind clear()
  // would un-dedupe it and inject a second time.
  {
    const state = createGuardState()
    const liveStepKey = `${SID}@7@2`
    state.fallbackSteps.add(liveStepKey)
    for (let i = 0; i < 1100; i += 1) state.fallbackSteps.add(`sess-old-${i}@9@${i}`)
    const logs = []
    const run = await drain(wrapStreamForFallback((async function* inner() {
      for (const chunk of incomplete) yield chunk
    })(), directEnv(state, logs, { turn: 7, step: 2 })))
    check('steps overflow: the already-judged live step stays deduped — no second injection',
      run.error === undefined && run.out.length === incomplete.length
      && run.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at])))
    check('steps overflow: cleanup shrank the set to the live step',
      state.fallbackSteps.size === 1 && state.fallbackSteps.has(liveStepKey))
  }

  // C — housekeeping must not block a fresh injection: over-cap state with a
  // brand-new turn/step still injects, and the containers end bounded.
  {
    const state = createGuardState()
    for (let i = 0; i < 600; i += 1) state.fallbackCounts.set(`sess-old-${i}@${i}`, 1)
    for (let i = 0; i < 1100; i += 1) state.fallbackSteps.add(`sess-old-${i}@9@${i}`)
    const logs = []
    const run = await drain(wrapStreamForFallback((async function* inner() {
      for (const chunk of incomplete) yield chunk
    })(), directEnv(state, logs, { turn: 42, step: 1 })))
    check('overflow with a fresh turn/step: injection still happens once (cleanup never suppresses a legitimate first injection)',
      run.error === undefined && run.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1)
    check('overflow with a fresh turn/step: both containers end bounded at the live entries',
      state.fallbackCounts.size === 1 && state.fallbackSteps.size === 1
      && state.fallbackCounts.get(`${SID}@42`) === 1)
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
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-guardlog-'))
  const prevUserProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = tmp
  process.env.HOME = tmp
  const bare = stubCtx()
  delete bare.logger // headless 形态：宿主不提供 logger（或无 exporter 等价不可达）
  guard.apply(bare, {})
  const sinkFile = join(tmp, '.dsh', 'logs', 'tool-ledger-guard.log')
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

// midPointExit exits 1 with the failure list when anything above failed;
// finalSummary only runs on an all-green run.
const { midPointExit } = await import('./regression/harness.mjs')
midPointExit()
finalSummary()
