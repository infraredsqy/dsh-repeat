// Operator-side clean-view watchdog — foldSessionLedger / detectSettlementGaps pure checks.
import { guard, check, section } from './harness.mjs'
import { fakeUserMessage, fakeToolResult } from './fixtures.mjs'

section('Tier A: clean-view watchdog pure helpers (foldSessionLedger, detectSettlementGaps)')
{
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cA', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cA', 'body') } },
    { type: 'tool/call', seq: 3, time: 1150, data: { turn: 0, step: 0, callId: 'cB', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: 1200, data: { turn: 0, step: 0, message: fakeToolResult('cB', 'boom', true) } },
  ]
  const ledger = guard.foldSessionLedger(events)
  check('fold pairs tool/call with tool/result via the result message toolCallId',
    ledger.calls.get('cA')?.name === 'read' && ledger.settled.get('cA')?.seq === 2)
  check('fold records the settlement error flag', ledger.settled.get('cB')?.isError === true)
  check('fold skips events with no usable data', guard.foldSessionLedger([{ type: 'tool/call', seq: 9 }, null]).calls.size === 0)
}

{
  const pluginMsg = {
    id: 'r1', role: 'user',
    content: [{ type: 'text', text: 'internal notice' }],
    source: { kind: 'dsh-gateway-stabilizer', form: 'notice', summary: 's' },
  }
  const ledger = guard.foldSessionLedger([{ type: 'user/message', seq: 5, time: 2000, data: pluginMsg }])
  check('fold scopes the user-message table to source kind user only', ledger.userMessages.size === 0)
}

{
  const settledRead = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cA', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cA', 'body') } },
  ]
  check('detectSettlementGaps: complete view yields undefined',
    guard.detectSettlementGaps([fakeUserMessage('u1', 'hi'), fakeToolResult('cA', 'body')], settledRead, {}) === undefined)
  const gaps = guard.detectSettlementGaps([fakeUserMessage('u1', 'hi')], settledRead, {})
  check('missing settled call appears in allItems with callId and name',
    gaps !== undefined && gaps.allItems.length === 1 && gaps.allItems[0].callId === 'cA' && gaps.allItems[0].name === 'read')
}

{
  const three = []
  let seq = 1
  for (const callId of ['c1', 'c2', 'c3']) {
    three.push({ type: 'tool/call', seq: seq++, time: 1000, data: { turn: 0, step: 0, callId, name: 'read', arguments: '{}' } })
    three.push({ type: 'tool/result', seq: seq++, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult(callId, 'x') } })
  }
  const all = guard.detectSettlementGaps([], three, {})
  check('detectSettlementGaps keeps the complete allItems list in log order',
    Array.isArray(all?.allItems) && all.allItems.map(item => item.callId).join(',') === 'c1,c2,c3')
}

{
  const now = 100000
  const windowed = [
    { type: 'tool/call', seq: 1, time: now - 60000, data: { turn: 0, step: 0, callId: 'cOld', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 2, time: now - 59000, data: { turn: 0, step: 0, message: fakeToolResult('cOld', 'x') } },
    { type: 'tool/call', seq: 3, time: now - 1000, data: { turn: 0, step: 0, callId: 'cNew', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: now - 900, data: { turn: 0, step: 0, message: fakeToolResult('cNew', 'x') } },
  ]
  const gaps = guard.detectSettlementGaps([], windowed, { windowMs: 10000, now })
  check('watchdog lookback window filters settlements older than the window',
    gaps !== undefined && gaps.allItems.map(item => item.callId).join(',') === 'cNew')
}

{
  const shadowed = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cS', name: 'read', arguments: '{}' } },
    {
      type: 'tool/result', seq: 2, time: 1100,
      data: { turn: 0, step: 0, message: fakeToolResult('cS', 'x') },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    },
  ]
  check('compaction-shadowed settlements are never reported',
    guard.detectSettlementGaps([], shadowed, {}) === undefined)
}

{
  const steer = [{ type: 'user/message', seq: 1, time: 1000, data: fakeUserMessage('u_steer', 'stop, run tests first') }]
  const gaps = guard.detectSettlementGaps([], steer, {})
  check('missing persisted human user message is reported without tool-name knowledge',
    gaps !== undefined && gaps.allItems[0].kind === 'msg' && gaps.allItems[0].id === 'u_steer')
}
