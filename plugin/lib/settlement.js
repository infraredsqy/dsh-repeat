/** Preview head of canonical arguments for notices. */
export function previewArguments(canonical, cap) {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

/** Replay banner freshness note when a cached entry carries a target path. */
export function freshnessNote(entry) {
  if (entry?.targetPath === undefined) return ''
  return ` freshness verified: ${entry.targetPath} unchanged since capture.`
}

/** Consecutive observed steps before the operator alert fires for a persistent gap. */
export const ESCALATION_AGING_LIMIT = 3

/**
 * Format an event timestamp for operator gap logs. Empty/invalid inputs render
 * as '?' so malformed timestamps never throw.
 */
export function receiptTimeIso(time) {
  const numeric = typeof time === 'number' ? time : Number(time)
  return Number.isFinite(numeric) ? new Date(numeric).toISOString() : '?'
}

/**
 * Fold the persisted session event stream into the minimal settlement ledger
 * the operator-side clean-view watchdog diffs against the final outgoing
 * `llm/stream` `options.messages` array.
 *
 * Returns:
 *   calls        — every `tool/call` (callId → { name, seq, time })
 *   settled      — every `tool/result` paired by `toolCallId` (callId → { seq, time, isError })
 *   userMessages — every persisted human `user/message` (id → { seq, time })
 *   shadowedSeqs — event seqs removed from the surface by compaction `replace` ops
 */
export function foldSessionLedger(events) {
  const calls = new Map()
  const settled = new Map()
  const userMessages = new Map()
  const shadowedSeqs = new Set()
  if (!Array.isArray(events)) {
    return { calls, settled, userMessages, shadowedSeqs }
  }
  const sourceOrder = []
  const seqByIndex = new Map()
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (event === null || typeof event !== 'object') continue
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    if (seq !== undefined) seqByIndex.set(seq, i)
    sourceOrder.push(event)
  }
  for (const event of sourceOrder) {
    const op = event.surfaceOp
    if (op !== null && typeof op === 'object' && op.op === 'replace') {
      const start = seqByIndex.get(op.startSeq)
      const end = seqByIndex.get(op.endSeq)
      if (start !== undefined && end !== undefined) {
        const lo = Math.min(start, end)
        const hi = Math.max(start, end)
        for (let i = lo; i <= hi; i++) {
          const s = sourceOrder[i]?.seq
          if (typeof s === 'number') shadowedSeqs.add(s)
        }
      }
    }
    const type = event.type
    const data = event.data !== null && typeof event.data === 'object' ? event.data : event
    const time = typeof event.time === 'number' ? event.time : 0
    if (type === 'tool/call') {
      const callId = data.callId
      if (typeof callId === 'string' && callId.length > 0 && !calls.has(callId)) {
        calls.set(callId, {
          name: typeof data.name === 'string' ? data.name : 'unknown',
          seq: typeof event.seq === 'number' ? event.seq : 0,
          time,
        })
      }
      continue
    }
    if (type === 'tool/result') {
      const message = data.message
      const callId = message?.toolCallId ?? data.callId
      if (typeof callId === 'string' && callId.length > 0) {
        settled.set(callId, {
          seq: typeof event.seq === 'number' ? event.seq : 0,
          time,
          isError: message?.isError === true,
        })
      }
      continue
    }
    if (type === 'user/message') {
      const message = data.message !== null && typeof data.message === 'object' ? data.message : data
      const source = message?.source
      // Only human user messages (and user-initiated retries) belong to the
      // watchdog; plugin/system-injected messages are excluded.
      if (source !== undefined && source !== null && source.kind !== 'user' && source.kind !== 'retry') continue
      const id = message?.id ?? event.id
      if (typeof id === 'string' && id.length > 0 && !userMessages.has(id)) {
        userMessages.set(id, {
          seq: typeof event.seq === 'number' ? event.seq : 0,
          time,
        })
      }
    }
  }
  return { calls, settled, userMessages, shadowedSeqs }
}

/**
 * Diff persisted settlements against the final outgoing model-visible view
 * (`options.messages` on `llm/stream`). Operator-side telemetry only: this
 * function never builds or injects model-facing messages.
 *
 * Returns `undefined` when nothing is missing, or `{ allItems }` ordered by
 * event sequence.
 */
export function detectSettlementGaps(viewMessages, events, options = {}) {
  const windowMs = typeof options.windowMs === 'number' && options.windowMs > 0 ? options.windowMs : 0
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const ledger = foldSessionLedger(events)

  const seenCallIds = new Set()
  const seenMessageIds = new Set()
  if (Array.isArray(viewMessages)) {
    for (const message of viewMessages) {
      if (message === null || typeof message !== 'object') continue
      if (message.role === 'tool' && typeof message.toolCallId === 'string') {
        seenCallIds.add(message.toolCallId)
      }
      if (typeof message.id === 'string' && message.id.length > 0) {
        seenMessageIds.add(message.id)
      }
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block === null || typeof block !== 'object') continue
          if ((block.type === 'tool_result' || block.type === 'tool-result') && typeof block.toolCallId === 'string') {
            seenCallIds.add(block.toolCallId)
          }
          if ((block.type === 'tool_result' || block.type === 'tool-result') && typeof block.tool_use_id === 'string') {
            seenCallIds.add(block.tool_use_id)
          }
        }
      }
    }
  }

  const withinWindow = (time) => windowMs === 0 || (Number.isFinite(time) && now - time <= windowMs)
  const missing = []
  for (const [callId, settle] of ledger.settled) {
    if (ledger.shadowedSeqs.has(settle.seq)) continue
    if (seenCallIds.has(callId)) continue
    if (!withinWindow(settle.time)) continue
    const call = ledger.calls.get(callId)
    missing.push({
      kind: 'call',
      seq: settle.seq,
      callId,
      name: call?.name ?? 'unknown',
      isError: settle.isError,
      time: settle.time,
    })
  }
  for (const [id, msg] of ledger.userMessages) {
    if (ledger.shadowedSeqs.has(msg.seq)) continue
    if (seenMessageIds.has(id)) continue
    if (!withinWindow(msg.time)) continue
    missing.push({
      kind: 'msg',
      seq: msg.seq,
      id,
      time: msg.time,
    })
  }
  if (missing.length === 0) return undefined
  missing.sort((a, b) => a.seq - b.seq)
  return { allItems: missing }
}
