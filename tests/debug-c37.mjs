// Debug C37 second-receipt shape: why does receipt2's text trip the assertion?
import { annexReceiptToMessages } from '../plugin/index.js'

const RECEIPT2 = {
  message: { id: 'r2', role: 'user', content: [{ type: 'text', text: 'R2' }] },
  text: '[tlg-receipt:call:call_READ] settlement receipt ... | counts: ok, 3L, 45ch [tlg-receipt:call:call_READ]',
  summary: 'receipt 1',
}
const msgs = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'check the disk state please' }] },
  { id: 'a1', role: 'assistant', content: [{ type: 'tool_use', id: 'call_CARD2', name: 'ask_user_question', input: {} }] },
  { id: 'u2', role: 'user', content: [{ type: 'text', text: 'persisted receipt text with [tlg-receipt:call:call_CARD2] and answer: 不存在' }] },
  { id: 'a2', role: 'assistant', content: [{ type: 'tool_use', id: 'call_READ', name: 'read', input: {} }] },
]
const out = annexReceiptToMessages(msgs, RECEIPT2)
out.forEach((m, i) => console.log(i, m.role, JSON.stringify(m.content).slice(0, 160)))
process.exit(0)
