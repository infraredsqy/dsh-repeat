// Minimal repro of the C31a second-pre-step escalation flow via the REAL hook.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const guard = await import('../plugin/index.js')
const apply = guard.apply ?? guard.default?.apply

// -- copy the fixture helpers (regression.mjs doesn't export them) --
function fakeUserMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}
function fakeToolResult(callId, text, isError = false) {
  return {
    id: `tool_${callId}`, role: 'tool', toolCallId: callId,
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text }], source: { kind: 'tool', callId },
  }
}
function fakeAssistantMessage(id, blocks) {
  return { id, role: 'assistant', content: blocks, source: { provider: 'test', model: 'test-model' } }
}
function fakeToolUseBlock(callId, name, args) {
  return { type: 'tool_use', id: callId, name, input: args }
}
function makeFakeSession() {
  const events = []
  const nodes = []
  let nextSeq = 0
  const SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'])
  const deriveOne = (event) => {
    if (!event) return null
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
    id: 'fake-session', events, nodes,
    append(type, data, extra = {}) {
      const seq = nextSeq++
      events.push({ type, seq, time: Date.now(), data, ...extra })
      if (SURFACE_TYPES.has(type) && extra.surface !== false) nodes.push(seq)
      return seq
    },
    deriveMessages() {
      const out = []
      for (const seq of nodes) {
        const event = events.find(c => c.seq === seq)
        const message = deriveOne(event)
        if (message) out.push(message)
      }
      return out
    },
    snapshotEvents() { return [...events] },
  }
}
async function runPreStep(ctx, payload, defaultDecision) {
  const listeners = ctx.listeners.get('agent/pre-step') ?? []
  const call = async (index) => {
    if (index >= listeners.length) return defaultDecision
    return listeners[index](payload, async () => call(index + 1))
  }
  return call(0)
}
function stubCtx(tmp) {
  const listeners = new Map()
  return {
    listeners,
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn) },
  }
}

// -- C31a flow --
const tmp = mkdtempSync(join(tmpdir(), 'tlg-dbg-'))
const ctx = stubCtx(tmp)
apply(ctx, {})
const sess = makeFakeSession()
const sessAgent = { id: 'agent-receipt', session: sess }
sess.append('user/message', fakeUserMessage('u1', 'please read a.txt'))
sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('a1', [fakeToolUseBlock('call_X', 'read', { file_path: 'a.txt' })]) })
sess.append('tool/call', { turn: 0, step: 0, callId: 'call_X', name: 'read', arguments: '{"file_path":"a.txt"}' })
sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('call_X', 'A-content') }, { surface: false })
const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
  { kind: 'enter', messages: sess.deriveMessages() })
const receipts = []
for (const m of decision.messages ?? []) {
  for (const b of (Array.isArray(m.content) ? m.content : [])) {
    if (b?.type === 'text' && b.text?.includes('[tlg-receipt:')) receipts.push({ m, b })
  }
}
console.log('R1 receipts:', receipts.length)
sess.append('user/message', { ...receipts[0].m, id: 'persist-1', role: 'user', source: { kind: 'user' } })
console.log('events with receipt text:', sess.events.filter(e => JSON.stringify(e.data ?? '').includes('[tlg-receipt:')).map(e => e.type))
const decision2 = await runPreStep(ctx, { agent: sessAgent, messages: [] },
  { kind: 'enter', messages: sess.deriveMessages() })
const receipts2 = []
for (const m of decision2.messages ?? []) {
  for (const b of (Array.isArray(m.content) ? m.content : [])) {
    if (b?.type === 'text' && b.text?.includes('[tlg-receipt:')) receipts2.push({ m, b })
  }
}
console.log('R2 receipts:', receipts2.length)
for (const r of receipts2) {
  console.log('  host role:', r.m.role, '| has call_X:', r.b.text.includes('call call_X'), '| has body:', r.b.text.includes('body:'))
}
rmSync(tmp, { recursive: true, force: true })
process.exit(0)
