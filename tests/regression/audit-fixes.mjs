// Audit regressions — covers the core guard, stream, settlement, card, and lint fixes.
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, makeTools } from './harness.mjs'
import { wrapStreamForMarker } from '../../plugin/lib/turn-end.js'

const drain = async (iter) => {
  const out = []
  let error
  try {
    for await (const chunk of iter) out.push(chunk)
  } catch (err) {
    error = err
  }
  return { out, error }
}

const makeEmitCtx = (cwd) => {
  const listeners = new Map()
  const logs = []
  const ctx = {
    workingDirectory: cwd ? { get: () => cwd } : undefined,
    systemPrompt: { section() {} },
    logger: {
      info: (m) => logs.push(String(m)),
      warn: (m) => logs.push(String(m)),
      error: (m) => logs.push(String(m)),
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    async emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) await fn(...args)
    },
    listeners,
    logs,
  }
  return ctx
}

section('Audit: signature, side-effect fold, in-flight dedup, pre-execute deny')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-audit-'))
  try {
    const dirA = join(tmp, 'dirA')
    const dirB = join(tmp, 'dirB')
    mkdirSync(dirA)
    mkdirSync(dirB)
    check('fingerprintFileSync returns undefined for directories (no collision)',
      guard.fingerprintFileSync(dirA) === undefined && guard.fingerprintFileSync(dirB) === undefined)
    check('fingerprintLine returns undefined for directories',
      guard.fingerprintLine(dirA) === undefined)

    const binPath = join(tmp, 'raw.bin')
    const raw = Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x80])
    writeFileSync(binPath, raw)
    const rawMd5 = createHash('md5').update(raw).digest('hex')
    const binLine = guard.fingerprintLine(binPath)
    check('fingerprintLine hashes raw bytes rather than decoded UTF-8',
      typeof binLine === 'string' && binLine.includes(`md5: ${rawMd5}`))

    // Side-effect fold freshness gate (write v1 -> write v2 -> write v1 must execute v1 again).
    const file = join(tmp, 'revert.txt')
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { observe: false, declarationLint: false, v3Mode: 'off' })
    let writes = 0
    const tools = makeTools(tmp)
    tools.set('write', {
      name: 'write',
      output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        writes += 1
        writeFileSync(file, args.content)
        return `wrote:${args.content}`
      },
    })
    const pipe = new MiniPipeline(ctx, tools)
    const a1 = { id: 'audit-fold' }
    await pipe.run({ callId: 'w1', name: 'write', arguments: { file_path: file, content: 'v1' }, agent: a1 })
    await pipe.run({ callId: 'w2', name: 'write', arguments: { file_path: file, content: 'v2' }, agent: a1 })
    const r3 = await pipe.run({ callId: 'w3', name: 'write', arguments: { file_path: file, content: 'v1' }, agent: a1 })
    check('side-effect fold refuses to swallow revert when on-disk fingerprint changed',
      writes === 3 && readFileSync(file, 'utf8') === 'v1' && !JSON.stringify(r3).includes('side-effect fold'))

    // Side-effect fold A-B-A attaches P1b fingerprint suffix.
    await pipe.run({ callId: 'b-sep', name: 'bash', arguments: { command: 'echo sep' }, agent: a1 })
    const r4 = await pipe.run({ callId: 'w4', name: 'write', arguments: { file_path: file, content: 'v1' }, agent: a1 })
    check('side-effect fold attaches P1b fingerprint on unchanged mutator fold',
      writes === 3
        && JSON.stringify(r4).includes('side-effect fold')
        && JSON.stringify(r4).includes('[fingerprint]'))

    // Parallel duplicate side-effect bash runs body once; thrown first call releases slot.
    let bashRuns = 0
    let shouldThrow = false
    tools.set('bash', {
      name: 'bash',
      output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        bashRuns += 1
        await new Promise((r) => setTimeout(r, 20))
        if (shouldThrow) throw new Error('transient boom')
        return `ran:${args.command}`
      },
    })
    const [p1, p2] = await Promise.all([
      pipe.run({ callId: 'par1', name: 'bash', arguments: { command: 'echo par' }, agent: a1 }),
      pipe.run({ callId: 'par2', name: 'bash', arguments: { command: 'echo par' }, agent: a1 }),
    ])
    check('parallel duplicate bash executes once and folds sibling',
      bashRuns === 1 && !p1.isError && JSON.stringify(p2).includes('side-effect fold'))

    bashRuns = 0
    shouldThrow = true
    const aThrow = { id: 'audit-throw' }
    await pipe.run({ callId: 'th1', name: 'bash', arguments: { command: 'echo retry' }, agent: aThrow })
    shouldThrow = false
    const retryOk = await pipe.run({ callId: 'th2', name: 'bash', arguments: { command: 'echo retry' }, agent: aThrow })
    check('failed in-flight call cleans up slot so next call runs fresh',
      bashRuns === 2 && retryOk.isError === false && JSON.stringify(retryOk).includes('ran:echo retry'))

    // External pre-execute deny never poisons replay ledger.
    const ctxDeny = stubCtx(tmp)
    let denyNext = false
    ctxDeny.on('tools/pre-execute', async (_exec, next) =>
      denyNext ? { kind: 'deny', reason: 'USER_DENIED_ONCE' } : next())
    guard.apply(ctxDeny, { observe: false, declarationLint: false, v3Mode: 'off' })
    let dRuns = 0
    const denyTools = new Map([['bash', {
      name: 'bash',
      output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute() { dRuns += 1; return 'allowed-ok' },
    }]])
    const denyPipe = new MiniPipeline(ctxDeny, denyTools)
    const aDeny = { id: 'audit-deny' }
    await denyPipe.run({ callId: 'dn1', name: 'bash', arguments: { command: 'echo ok' }, agent: aDeny })
    denyNext = true
    const dn2 = await denyPipe.run({ callId: 'dn2', name: 'bash', arguments: { command: 'echo ok' }, agent: aDeny })
    denyNext = false
    const dn3 = await denyPipe.run({ callId: 'dn3', name: 'bash', arguments: { command: 'echo ok' }, agent: aDeny })
    check('pre-execute denial does not poison ledger or replay onto next allowed call',
      dRuns === 1 && dn2.isError === true && dn3.isError === false && !JSON.stringify(dn3).includes('USER_DENIED_ONCE'))

    // Non-array base content in post-execute stampDecision.
    const ctxStr = makeEmitCtx(tmp)
    guard.apply(ctxStr, { observe: false, declarationLint: false, v3Mode: 'off' })
    const stExec = { callId: 'st1', name: 'read', arguments: { file_path: file }, agent: aDeny }
    await ctxStr.listeners.get('tools/execute')[0](stExec, async () => ({ isError: false, content: 'raw-string' }))
    const rawDecision = await ctxStr.listeners.get('tools/post-execute')[0](
      stExec,
      { isError: false, content: 'raw-string' },
      async () => ({ kind: 'accept', content: 'raw-string' }),
    )
    check('stampDecision handles non-array content safely',
      Array.isArray(rawDecision.content) && rawDecision.content[0] === 'raw-string')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

section('Audit: streams, v3 isolation, component C empty delta, volatile guards')
{
  // v3StreamRecords ignores auxiliary requests (e.g. purpose: 'title').
  const ctx = makeEmitCtx()
  guard.apply(ctx, { v3Mode: 'active', observe: false, declarationLint: false, fallbackContinue: false })
  const llm = ctx.listeners.get('llm/stream')[0]
  await drain(llm({ sessionId: 's-aux', messages: [], purpose: 'agent-loop', source: 'agent-loop' }, async function* () {
    yield { type: 'text-delta', index: 0, text: 'done <<<TURN_END>>>' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }))
  await drain(llm({ sessionId: 's-aux', messages: [], purpose: 'title' }, async function* () {
    yield { type: 'text-delta', index: 0, text: 'Title Text' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }))
  let steered = 0
  await ctx.listeners.get('agent/turn-stopping')[1](
    { agent: { id: 'a-aux', session: { id: 's-aux' }, steer() { steered += 1 } }, turn: 1 },
    async () => {},
  )
  check('v3StreamRecords ignores non-loop auxiliary title requests', steered === 0)

  // Component C skips empty pre-step delta.
  const ctxC = makeEmitCtx()
  guard.apply(ctxC, { observe: false, declarationLint: true, v3Mode: 'off', receiptCheck: 'off' })
  const decC = await ctxC.listeners.get('agent/pre-step')[0](
    { agent: { id: 'a-c', session: { id: 's-c', deriveMessages: () => [] } }, messages: [], turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  )
  check('Component C does not inject declaration notice into empty pre-step delta',
    decC.messages.length === 0)

  // wrapStreamForMarker flushes withheld tail before finish, handles block-start tool-call, rejects prose marker.
  const recTail = { hadMarker: false, hadToolCall: false }
  const tailRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'hello <<' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recTail))
  const finishIdx = tailRun.out.findIndex((c) => c.type === 'finish')
  const tailIdx = tailRun.out.findIndex((c) => c.type === 'text-delta' && c.text.endsWith('<<'))
  check('wrapStreamForMarker flushes withheld tail before finish chunk',
    tailIdx >= 0 && finishIdx > tailIdx)

  const recTc = { hadMarker: false, hadToolCall: false }
  await drain(wrapStreamForMarker((async function* () {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recTc))
  check('wrapStreamForMarker detects tool-call blocks without tool-call-delta', recTc.hadToolCall === true)

  const recProse = { hadMarker: false, hadToolCall: false }
  await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'print <<<TURN_END>>> when finished' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recProse))
  check('wrapStreamForMarker rejects mid-prose marker mention as stop closing', recProse.hadMarker === false)

  // wrapStreamForFallback re-checks isEngaged() after stream completes and guards non-string text.
  const stateFb = guard.createGuardState()
  guard.recordLoopStep(stateFb, 's-fb', { turn: 1, step: 1 })
  let engaged = true
  const fbRun = await drain(guard.wrapStreamForFallback((async function* () {
    yield { type: 'text-delta', index: 0, text: undefined }
    yield { type: 'text-delta', index: 0, text: 'print <<<TURN_END>>> when done' }
    engaged = false
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), {
    state: stateFb,
    log() {},
    isLoopRequest: true,
    isEngaged: () => engaged,
    sessionId: 's-fb',
    declaredTools: [guard.RECOVERY_TOOL_NAME],
    maxPerTurn: 3,
  }))
  check('wrapStreamForFallback skips injection when disengaged mid-stream',
    fbRun.error === undefined && fbRun.out.every((c) => c.type !== 'tool-call-delta'))

  engaged = true
  guard.recordLoopStep(stateFb, 's-fb2', { turn: 1, step: 1 })
  const fbProse = await drain(guard.wrapStreamForFallback((async function* () {
    yield { type: 'text-delta', index: 0, text: undefined }
    yield { type: 'text-delta', index: 0, text: 'remember <<<TURN_END>>> later' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), {
    state: stateFb,
    log() {},
    isLoopRequest: true,
    isEngaged: () => engaged,
    sessionId: 's-fb2',
    declaredTools: [guard.RECOVERY_TOOL_NAME],
    maxPerTurn: 3,
  }))
  check('wrapStreamForFallback ignores prose-only marker and triggers recovery',
    fbProse.error === undefined && fbProse.out.some((c) => c.type === 'tool-call-delta' && c.name === guard.RECOVERY_TOOL_NAME))

  // loader/volatile-update string element safety + boolReader rejects 'false' string + dispose cleans global slot.
  const ctxVol = makeEmitCtx()
  let declVal = true
  guard.apply(ctxVol, {
    declarationLint: { get: () => declVal },
    observe: false,
    v3Mode: 'off',
    receiptCheck: 'off',
  })
  declVal = 'false'
  let volThrew = false
  try {
    await ctxVol.emit('loader/volatile-update', ['declarationLint'])
  } catch {
    volThrew = true
  }
  check('loader/volatile-update handles string path elements without throwing', !volThrew)
  const decBool = await ctxVol.listeners.get('agent/pre-step')[0](
    { agent: { id: 'a-b', session: { id: 's-b', deriveMessages: () => [] } }, messages: [], turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
  )
  check('boolReader ignores non-boolean string "false" and preserves boolean floor',
    decBool.messages.some(guard.isDeclarationNoticeMessage)
      && ctxVol.logs.some((line) => line.includes('declarationLint "false" invalid')))
  await ctxVol.emit('dispose')
  check('dispose removes globalThis.__dshWireResultRecovery when epoch matches',
    globalThis.__dshWireResultRecovery === undefined)
}

section('Audit: settlement, card-similarity, and declaration-lint edge cases')
{
  // receiptBodyChars < 70 never slices negatively; side-effect fold banner stripped.
  const ev = [
    { seq: 1, time: 1, type: 'tool/call', data: { callId: 'q1', name: 'read', arguments: '{}' } },
    { seq: 2, time: 2, type: 'tool/result', data: { message: { toolCallId: 'q1', isError: false, content: [{ type: 'text', text: 'x'.repeat(100) }] } } },
    { seq: 3, time: 3, type: 'tool/call', data: { callId: 'q2', name: 'bash', arguments: '{}' } },
    { seq: 4, time: 4, type: 'tool/result', data: { message: { toolCallId: 'q2', isError: false, content: [{ type: 'text', text: '[tool-ledger-guard] side-effect fold: NOT re-executed. >> outcome: real-body' }] } } },
  ]
  const folded = guard.foldSessionLedger(ev, { receiptBodyChars: 50 })
  check('foldSessionLedger avoids negative slice when receiptBodyChars < 70',
    folded.settled.get('q1').bodyPreview?.length === 50
      && !folded.settled.get('q1').bodyPreview?.includes('-20'))
  check('stripReplayBanner strips side-effect fold banner before bodyPreview',
    folded.settled.get('q2').bodyPreview === 'real-body')

  const covered = guard.buildSettlementReceipt([], ev.slice(0, 2), { hotfixPresent: true })
  check('buildSettlementReceipt returns coveredText in text when allCovered',
    covered.headerFull === false && covered.text.startsWith('[tool-ledger-guard] receipt:'))

  const pending = guard.tailPendingToolCallIds([
    { role: 'assistant', content: [{ type: 'tool-call', id: 'internal-1', name: 'read', arguments: '{}' }] },
  ])
  check('tailPendingToolCallIds recognizes DSH-internal tool-call blocks', pending.has('internal-1'))

  // card-similarity: id-less multi-question pairing + sibling preservation + rewritten id.
  const mapped = guard.mapAnsweredCard(
    { questions: [{ question: 'Q1', options: [{ label: 'Alpha' }] }, { question: 'Q2', options: [{ label: 'Beta' }] }] },
    { answers: [{ selected: ['Alpha'] }, { selected: ['Beta'] }], note: 'keep-me' },
    { questions: [{ id: 'n1', question: 'Q1', options: [{ label: 'Alpha!' }] }, { id: 'n2', question: 'Q2', options: [{ label: 'Beta!' }] }] },
    { minSimilarity: 0.2 },
  )
  check('mapAnsweredCard pairs id-less questions positionally and adopts target ids',
    mapped !== undefined
      && mapped.value.answers[0].id === 'n1'
      && mapped.value.answers[1].id === 'n2'
      && mapped.value.answers[1].selected[0] === 'Beta!')
  const parsedCard = guard.parseAnsweredCard({ value: { answers: [{ id: 'q', selected: ['A'] }], meta: 42 }, content: [] })
  check('parseAnsweredCard preserves sibling fields on canonical value', parsedCard?.value?.meta === 42)

  // declaration-lint: trailing user message stops stale previous-turn assistant lint.
  const st = guard.createGuardState()
  const stale = guard.lintDeclarationTailFromMessages({ id: 'a-dl' }, [
    { role: 'assistant', content: [{ type: 'text', text: '接下来我去读文件：' }] },
    { role: 'user', content: [{ type: 'text', text: '换个话题' }] },
  ], st, { autoNudge: false })
  check('lintDeclarationTailFromMessages ignores previous turn assistant behind user message',
    stale.verdict === 'no-stream')

  // declaration-lint: LRU bound and block-end-only tool-call/text.
  const tmpLog = mkdtempSync(join(tmpdir(), 'tlg-dl-'))
  try {
    const nestedLog = join(tmpLog, 'nested', 'dir', 'stream.log')
    guard.appendStreamLog({ class: 'test' }, () => {}, nestedLog)
    check('appendStreamLog creates dirname(logPath)', readFileSync(nestedLog, 'utf8').includes('"class":"test"'))
  } finally {
    rmSync(tmpLog, { recursive: true, force: true })
  }
  const attempts = new Map()
  const last = new Map()
  guard.observeAssistantStreamFrame({ id: 'a-be' }, { type: 'start', attemptId: 'be1', revision: 0, turn: 2, step: 1 }, attempts, last, () => {})
  guard.observeAssistantStreamFrame({ type: 'noop' }, { type: 'chunk', attemptId: 'be1', revision: 0, chunk: { type: 'block-end', block: { type: 'tool-call', id: 'tc-be' } } }, attempts, last, () => {})
  guard.observeAssistantStreamFrame({ id: 'a-be' }, { type: 'end', attemptId: 'be1', revision: 0, outcome: { kind: 'committed' } }, attempts, last, () => {})
  check('observeAssistantStreamFrame records block-end-only tool-call blocks',
    last.get('a-be|2')?.toolCallIds?.includes('tc-be') === true)
}
