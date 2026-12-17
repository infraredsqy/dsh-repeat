// One-shot debug: replicate C31a/C34-basis shapes and dump annexed arrays.
import { annexReceiptToMessages } from '../plugin/index.js'

const RECEIPT = {
  message: { id: 'r1', role: 'user', content: [{ type: 'text', text: 'RECEIPT-STANDALONE' }] },
  text: '[tlg-receipt:call:cLost] settlement receipt ... | counts: ok, 1L',
  summary: 'receipt 1 settled-but-unseen: read',
}

// C31a shape: user + assistant(tool_use) + tool(result on surface? NO — the
// surface:false append means deriveMessages DOES include the assistant but
// NOT the tool result; the fake session keeps surface nodes for both, though.
// Key question: what does decision.messages look like in that fixture?)
const messages = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'please read a.txt' }], source: { kind: 'user' } },
  { id: 'a1', role: 'assistant', content: [{ type: 'tool_use', id: 'call_X', name: 'read', input: { file_path: 'a.txt' } }], source: { provider: 't', model: 'm' } },
  { id: 'tool_call_X', role: 'tool', toolCallId: 'call_X', content: [{ type: 'text', text: 'A-content' }], source: { kind: 'tool', callId: 'call_X' } },
]
const out = annexReceiptToMessages(messages, RECEIPT)
console.log('len before/after:', messages.length, out.length)
out.forEach((m, i) => console.log(i, m.role, JSON.stringify(m.content).slice(0, 120)))
console.log('--- outgoing-drop shape (tool result REMOVED from outgoing) ---')
const outgoing = messages.filter(m => !(m?.role === 'tool' && m?.toolCallId === 'call_X'))
const out2 = annexReceiptToMessages(outgoing, RECEIPT)
console.log('len before/after:', outgoing.length, out2.length)
out2.forEach((m, i) => console.log(i, m.role, JSON.stringify(m.content).slice(0, 120)))
process.exit(0)
