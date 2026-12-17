// Debug the tool-hosted sub-assertion: splice shape + annex target.
const healthy = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'please read a.txt' }], source: { kind: 'user' } },
  { id: 'a1', role: 'assistant', content: [{ type: 'tool_use', id: 'call_X', name: 'read', input: { file_path: 'a.txt' } }], source: {} },
  { id: 'tool_call_X', role: 'tool', toolCallId: 'call_X', content: [{ type: 'text', text: 'A-content' }], source: { kind: 'tool', callId: 'call_X' } },
]
const text = '[tlg-receipt:call:call_X] receipt text'
const receipt = { message: { id: 'r', role: 'user', content: [{ type: 'text', text }] }, text, summary: 's' }
const out = annexReceiptToMessages(healthy, receipt)
console.log('len', healthy.length, '->', out.length)
out.forEach((m, i) => console.log(i, m.role, JSON.stringify(m.content).slice(0, 130)))
function annexReceiptToMessages(messages, receipt) {
  if (!Array.isArray(messages)) return messages
  const text = typeof receipt?.text === 'string' ? receipt.text : ''
  if (text.length === 0) return messages
  let toolIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'tool') { toolIndex = i; break }
  }
  if (toolIndex >= 0) {
    const target = messages[toolIndex]
    const baseContent = Array.isArray(target.content) ? target.content : [{ type: 'text', text: String(target.content ?? '') }]
    const annexed = { ...target, content: [...baseContent, { type: 'text', text }] }
    const out = messages.slice()
    out[toolIndex] = annexed
    return out
  }
  return [...messages, receipt.message]
}
