// Debug C31a: why does the "annexes onto LAST TOOL message" check fail?
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../plugin/index.js'
const guard = (await import('../plugin/index.js')).default

// Mirror the regression harness's stubs (inline minimal versions).
const log = []
const stubCtx = () => ({
  on(event, handler) { log.push({ event, handler }) },
  register() {},
})
const tmp = mkdtempSync(join(tmpdir(), 'tlg-dbg-'))
const ctx = stubCtx(tmp)
guard.apply(ctx, {})

const events = []
const surface = []
const sess = {
  id: 'dbg',
  append(type, data, opts = {}) {
    events.push({ seq: events.length, type, data, time: new Date().toISOString() })
    if (opts?.surface !== false) surface.push({ type, data })
  },
  snapshotEvents: () => events.map(e => ({ ...e })),
  deriveMessages() {
    const msgs = []
    for (const n of surface) {
      if (n.type === 'user/message') msgs.push(n.data.message)
      else if (n.type === 'assistant/message') msgs.push(n.data.message)
      else if (n.type === 'tool/result') msgs.push(n.data.message)
    }
    return msgs
  },
}
const fakeUserMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const fakeToolResult = (callId, text) => ({
  id: `tool_${callId}`, role: 'tool', toolCallId: callId,
  content: [{ type: 'text', text }], source: { kind: 'tool', callId },
})
const fakeAssistantMessage = (id, blocks) => ({ id, role: 'assistant', content: blocks, source: { provider: 't', model: 'm' } })
const fakeToolUseBlock = (callId, name, args) => ({ type: 'tool_use', id: callId, name, input: args })

sess.append('user/message', fakeUserMessage('u1', 'please read a.txt'))
sess.append('assistant/message', fakeAssistantMessage('a1', [fakeToolUseBlock('call_X', 'read', { file_path: 'a.txt' })]))
sess.append('tool/call', { callId: 'call_X', name: 'read', arguments: '{"file_path":"a.txt"}' })
sess.append('tool/result', { message: fakeToolResult('call_X', 'A-content') }, { surface: false })

const preStep = log.find(h => h.event === 'agent/pre-step')
const decision = await preStep.handler(
  { agent: { id: 'dbg-agent', session: sess }, messages: [] },
  async () => ({ kind: 'enter', messages: sess.deriveMessages() }),
)

console.log('decision.kind =', decision.kind)
console.log('messages count:', decision.messages.length)
for (const [i, m] of decision.messages.entries()) {
  const hasReceipt = Array.isArray(m.content) && m.content.some(b => b.type === 'text' && String(b.text).includes('[tlg-receipt:'))
  console.log(`  [${i}] role=${m.role} receipt=${hasReceipt} blocks=${Array.isArray(m.content) ? m.content.map(b => b.type).join(',') : typeof m.content}`)
}
const found = []
for (const m of decision.messages) {
  for (const b of (Array.isArray(m.content) ? m.content : [])) {
    if (b?.type === 'text' && String(b.text).includes('[tlg-receipt:')) found.push({ role: m.role, text: String(b.text).slice(0, 120) })
  }
}
console.log('receipt blocks found:', found.length)
for (const f of found) console.log('  -', f.role, '::', f.text.replace(/\n/g, ' '))
rmSync(tmp, { recursive: true, force: true })
