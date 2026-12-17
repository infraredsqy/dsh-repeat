// Debug v2.1.4 escalation: replicate C31a's persist + second pre-step.
import { buildSettlementReceipt, annexReceiptToMessages, foldSessionLedger } from '../plugin/index.js'

const mkUser = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const mkAssistant = (id, blocks) => ({ id, role: 'assistant', content: blocks, source: { provider: 't', model: 'm' } })
const mkToolUse = (callId, name, args) => ({ type: 'tool_use', id: callId, name, input: args })
const mkTool = (callId, text) => ({ id: `tool_${callId}`, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } })

const events = []
let seq = 0
const append = (type, data) => { events.push({ type, data, seq: seq++, time: Date.now() }) }

append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'please read a.txt' }], source: { kind: 'user' } })
append('assistant/message', { turn: 0, step: 0, message: mkAssistant('a1', [mkToolUse('call_X', 'read', { file_path: 'a.txt' })]) })
append('tool/call', { turn: 0, step: 0, callId: 'call_X', name: 'read', arguments: '{"file_path":"a.txt"}' })
append('tool/result', { turn: 0, step: 0, message: mkTool('call_X', 'A-content') })

// prefix WITHOUT the tool result (the gap)
const prefix1 = [
  mkUser('u1', 'please read a.txt'),
  mkAssistant('a1', [mkToolUse('call_X', 'read', { file_path: 'a.txt' })]),
]
const r1 = buildSettlementReceipt(prefix1, events, { argsPreviewChars: 300, receiptBodyChars: 800 })
console.log('R1 exists:', r1 !== undefined, '| has body:', r1?.text?.includes('body:'))

// persist receipt (markers enter stream)
append('user/message', { id: 'persist-r1', role: 'user', content: [{ type: 'text', text: r1?.text ?? '' }], source: { kind: 'user' } })

// second pre-step, SAME prefix (gap still unfilled → escalation expected)
const r2 = buildSettlementReceipt(prefix1, events, { argsPreviewChars: 300, receiptBodyChars: 800 })
console.log('R2 exists:', r2 !== undefined)
if (r2 !== undefined) {
  const callX = r2.items.filter(i => i.callId === 'call_X')
  console.log('R2 call_X items:', callX.length)
  for (const it of callX) console.log('  wedgeEscalation:', it.wedgeEscalation, '| bodyPreview:', it.bodyPreview)
  console.log('R2 text has body:', r2.text.includes('body:'))
}
// show the fold's receipted set
const fold = foldSessionLedger(events, { receiptBodyChars: 800 })
console.log('receiptedCallIds:', [...fold.receiptedCallIds])
console.log('settled call_X bodyPreview:', fold.settled.get('call_X')?.bodyPreview)
process.exit(0)
