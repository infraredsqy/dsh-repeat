// v2.1.0 / v3.1.0 era integration — create guard, receipt basis,
// one-time scars, window downgrade and clean-view gaps (C32-C37).
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, agent, makeTools } from './harness.mjs'
import { fakeUserMessage, fakeToolResult, fakeAssistantMessage, fakeToolUseBlock, findSilentRepairs, findWatchdogNarratives, freshMessages, makeFakeSession, runPreStep, triggerFinalWatch } from './fixtures.mjs'

// v3.6.1 + clean view — the comparison surface is the FINAL outgoing request
// (llm/stream options.messages); a request that carries a settlement is not
// a gap, and an intermediate delta cannot manufacture one.
// ---------------------------------------------------------------------------
{
  section('C34: receipt basis is the final request visible view')
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-c34-'))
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
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a settlement visible in the session stays quiet even when the delta omits it',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected')))
  rmSync(tmp, { recursive: true, force: true })
}

// v2.1.0 — the 2026-12-07 fixes (GATEWAY-REPRO.md): receipt basis change,
// one-time visible scars, stateful-creator near-duplicate guard, and the
// no-anchor window-replay downgrade.
// ---------------------------------------------------------------------------

section('C34: v2.1.0 window replay downgrade — no freshness anchor means no blind cache')
{
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-c34-'))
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
    !text2.includes('[dsh-gateway-stabilizer] replayed') && text2.includes('version-2-longer'))
  // Same args again, file unchanged since w2: anchor present → window replay.
  const r3 = await pipe.run({ callId: 'w3', name: 'read', arguments: args, agent })
  const text3 = (r3.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: unchanged file and valid anchor still replay with the banner',
    text3.includes('[dsh-gateway-stabilizer] replayed') && text3.includes('version-2-longer'))
  // No-anchor downgrade: an A-B-A read whose arguments carry NO recognized
  // targetPath field has targetPath === undefined, so the window path must
  // run fresh and stamp `freshness unanchored` instead of serving stale cache.
  const noAnchorTools = makeTools(tmp)
  noAnchorTools.set('read', {
    name: 'read',
    output: { render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(a) { return `no-anchor:${a.custom_ref}` },
  })
  const noAnchorCtx = stubCtx(tmp)
  guard.apply(noAnchorCtx, {})
  const pipeNoAnchor = new MiniPipeline(noAnchorCtx, noAnchorTools)
  await pipeNoAnchor.run({ callId: 'na1', name: 'read', arguments: { custom_ref: 'doc-1' }, agent })
  await pipeNoAnchor.run({ callId: 'na2', name: 'read', arguments: { custom_ref: 'doc-2' }, agent })
  const rNoAnchor = await pipeNoAnchor.run({ callId: 'na3', name: 'read', arguments: { custom_ref: 'doc-1' }, agent })
  const textNoAnchor = (rNoAnchor.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: targetPath === undefined downgrades to fresh read with freshness unanchored stamp',
    pipeNoAnchor.bodyCount('read') === 3
      && !textNoAnchor.includes('[dsh-gateway-stabilizer] replayed')
      && textNoAnchor.includes('freshness unanchored'))
  // Vanished anchor target also executes fresh.
  const pipe2 = new MiniPipeline(ctx, makeTools(tmp))
  const oddArgs = { path: 'a.txt' } // 'path' IS in fingerprintTargetArgs — resolves fine.
  await pipe2.run({ callId: 'w4', name: 'read', arguments: oddArgs, agent })
  // Rename the anchor target away: freshness now reports changed (exists:false).
  rmSync(join(tmp, 'a.txt'), { force: true })
  const r5 = await pipe2.run({ callId: 'w5', name: 'read', arguments: oddArgs, agent })
  const text5 = (r5.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: vanished target executes fresh (no stale-content serve)',
    !text5.includes('[dsh-gateway-stabilizer] replayed') && text5.includes('MISSING'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C35b: final-request basis — a request carrying a surfaced result is NOT a gap')
{
  // The 2026-12-07 blind spot went the other way under v3.1.0: diffing the
  // delta alone made every surfaced settlement look lost (#306/#307 false
  // receipts). Clean view: the comparison surface is the FULL visible view
  // (deriveMessages ∪ delta) — a delta that drops a result the session still
  // vouches for stays quiet; only a full-view gap is real.
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-c35-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-basis', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cDrop', name: 'create_goal', arguments: '{"objective":"port vibe-learning"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cDrop', '{"ok":true}') })
  const lossyDecision = { kind: 'enter', messages: sess.deriveMessages().filter(m => m.toolCallId !== 'cDrop') }
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] }, lossyDecision)
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a delta that drops a surfaced settled result fires no repair and no receipt',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected')))
  rmSync(tmp, { recursive: true, force: true })
}

section('C36: clean view — a dead receipt seam logs once to the operator, never to the model')
{
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-c36-'))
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
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-c37-'))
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
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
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
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  const fresh2 = freshMessages(decision2, delta2)
  check('both gaps stay out of the model view; each is logged operator-side once',
    fresh2.every(m => m?.role !== 'tool')
      && !decision2.messages.some(m => JSON.stringify(m?.content ?? []).includes('SECRET-BODY-MUST-NOT-LEAK'))
      && ctx.logs.filter(l => l.includes('settlement gap detected')).length === 2
      && findWatchdogNarratives(decision2).length === 0)
  rmSync(tmp, { recursive: true, force: true })
}
