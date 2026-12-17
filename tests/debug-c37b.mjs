// Replicate EXACT C37 flow with the real plugin fold to see receipt2's text.
import { buildSettlementReceipt, annexReceiptToMessages } from '../plugin/index.js'

const mkUser = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const mkTool = (callId, text, isError = false) => ({
  id: `tool_${callId}`, role: 'tool', toolCallId: callId, ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text }], source: { kind: 'tool', callId },
})
const mkAssistant = (id, blocks) => ({ id, role: 'assistant', content: blocks, source: { provider: 't', model: 'm' } })
const mkToolUse = (callId, name, args) => ({ type: 'tool_use', id: callId, name, input: args })

// Minimal event log mirroring the C37 fixture.
const events = []
let seq = 0
const append = (type, data, opts = {}) => events.push({ type, data, seq: seq++, time: Date.now(), ...opts })

append('user/message', { message: mkUser('u1', 'check the disk state please'), source: { kind: 'user' } })
append('tool/call', { turn: 0, step: 0, callId: 'call_CARD2', name: 'ask_user_question', arguments: '{"questions":[]}' })
append('tool/result', { turn: 0, step: 0, message: { ...mkTool('call_CARD2', '{"answers":[{"id":"n1","selected":["A"]}]}'), content: [{ type: 'text', text: '{"answers":[{"id":"n1","selected":["A"]}]}', ...[] }] } }, { surface: false })

let prefix = [
  mkUser('u1', 'check the disk state please'),
  mkAssistant('a1', [mkToolUse('call_CARD2', 'ask_user_question', {})]),
]
let r1 = buildSettlementReceipt(prefix, events, { argsPreviewChars: 300 })
let msgs1 = annexReceiptToMessages(prefix, r1)
console.log('R1 blocks in messages:', msgs1.flatMap(m => (m.content ?? []).filter(b => b.type === 'text' && b.text.includes('[tlg-receipt:')).map(b => b.text.slice(0, 60))))

// Persist receipt the way the fixture does (host message → user append).
const host = msgs1.flatMap(m => (m.content ?? []).filter(b => b.type === 'text' && b.text.includes('[tlg-receipt:')).map(b => ({ m, b })))[0]
append('user/message', { message: mkUser('u1-receipt', host.b.text), source: { kind: 'user' } })

append('tool/call', { turn: 1, step: 0, callId: 'call_READ', name: 'read', arguments: '{"file_path":"secret.txt"}' })
append('tool/result', { turn: 1, step: 0, message: mkTool('call_READ', 'SECRET-BODY-MUST-NOT-LEAK') }, { surface: false })

prefix = [
  mkUser('u1', 'check the disk state please'),
  mkAssistant('a1', [mkToolUse('call_CARD2', 'ask_user_question', {})]),
  mkUser('u1-receipt', host.b.text),
  mkAssistant('a2', [mkToolUse('call_READ', 'read', { file_path: 'secret.txt' })]),
]
let r2 = buildSettlementReceipt(prefix, events, { argsPreviewChars: 300 })
let msgs2 = annexReceiptToMessages(prefix, r2)
const blocks = msgs2.flatMap(m => (m.content ?? []).filter(b => b.type === 'text' && b.text.includes('[tlg-receipt:')).map(b => ({ role: m.role, text: b.text })))
console.log('R2 receipt-bearing blocks:')
for (const b of blocks) console.log(' role=', b.role, 'text=', JSON.stringify(b.text).slice(0, 200))
const callRead = blocks.filter(b => b.text.includes('call_READ'))
console.log('call_READ blocks:', callRead.length)
for (const b of callRead) console.log('  has SECRET?', b.text.includes('SECRET-BODY-MUST-NOT-LEAK'), ' has answer:?', b.text.includes('answer:'))
process.exit(0)
