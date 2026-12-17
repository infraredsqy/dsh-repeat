// Debug C37 receipt2: dump exactly what receipt2Blocks contain.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const guard = await import('../plugin/index.js')
const apply = guard.apply ?? guard.default?.apply

function fakeUserMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}
function fakeToolResult(callId, text) {
  return { id: `tool_${callId}`, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } }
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
function findReceiptBlocks(decision) {
  const found = []
  for (const m of decision?.messages ?? []) {
    if (!Array.isArray(m?.content)) continue
    for (const block of m.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.includes('[tlg-receipt:')) {
        found.push({ message: m, block })
      }
    }
  }
  return found
}

const tmp = mkdtempSync(join(tmpdir(), 'tlg-dbg37-'))
const ctx = stubCtx(tmp)
apply(ctx, {})
const sess = makeFakeSession()
const sessAgent = { id: 'agent-card', session: sess }
sess.append('user/message', fakeUserMessage('u1', 'check the disk state please'))
sess.append('tool/call', { turn: 0, step: 0, callId: 'call_CARD2', name: 'ask_user_question', arguments: '{"questions":[]}' })
sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('call_CARD2', '{"answers":[{"id":"n","selected":["X"]}]}') }, { surface: false })
const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: sess.deriveMessages() })
const receiptBlocks = findReceiptBlocks(decision)
console.log('R1 blocks:', receiptBlocks.length, '| host role:', receiptBlocks[0]?.message?.role)
sess.append('user/message', { ...receiptBlocks[0].message, id: 'u1-receipt-host' })
sess.append('tool/call', { turn: 0, step: 1, callId: 'call_READ', name: 'read', arguments: '{"file_path":"secret.txt"}' })
sess.append('tool/result', { turn: 0, step: 1, message: fakeToolResult('call_READ', 'SECRET-BODY-MUST-NOT-LEAK') }, { surface: false })
const decision2 = await runPreStep(ctx, { agent: sessAgent, messages: [] },
  { kind: 'enter', messages: sess.deriveMessages().filter(m => m.toolCallId !== 'call_READ') })
const all = findReceiptBlocks(decision2)
console.log('R2 ALL blocks:', all.length)
for (const r of all) {
  console.log('--- host role:', r.message?.role, 'text head:', JSON.stringify(r.block.text.slice(0, 90)))
  console.log('    has call_READ:', r.block.text.includes('call_READ'), '| has body:', r.block.text.includes('body:'), '| has answer:', r.block.text.includes('answer:'), '| has SECRET:', r.block.text.includes('SECRET-BODY'))
}
const filtered = all.filter(r => r.block.text.includes('call_READ'))
console.log('filtered (call_READ) blocks:', filtered.length)
const txt = filtered.map(r => r.block.text).join('\n')
console.log('filtered has body:', txt.includes('body:'), '| has answer:', txt.includes('answer:'))
rmSync(tmp, { recursive: true, force: true })
process.exit(0)
