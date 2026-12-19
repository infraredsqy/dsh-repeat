import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const V3_SECTION_NAME = 'tool-ledger-guard:turn-end-protocol'
// Between DELIVERABLE_FILE_REFERENCES (9000) and STRUCTURED_OUTPUT (9900) in
// dsh-system-prompt SECTION_ORDERS; harness tail metadata (>=10000) untouched.
export const V3_SECTION_ORDER = 9500
/** The machine-readable closing marker; also the END the fallback module judges. */
export const V3_TURN_END_MARKER = '<<<TURN_END>>>'
const V3_MARKER = V3_TURN_END_MARKER

export const V3_SECTION_TEXT = [
  '### Turn-end protocol',
  '- When you plan to END this turn without any further tool call, your reply MUST end with a final line containing exactly `<<<TURN_END>>>`.',
  '- When you plan to call a tool, do NOT emit the marker.',
  '- The marker is machine-readable, stripped before the user sees it, and only means "this turn is complete".',
].join('\n')

/**
 * Steered continuation request for a clean stop (v3 'active' only; dormant
 * while v3 is in shadow). Clean view: neutral advancement only — no check
 * result, no attempt counter, no "you stopped without the marker" report;
 * compliance stays an operator-side measurement.
 *
 * Session legality (v3.2.0): agent.steer() feeds the inbox and the loop
 * persists every claimed message verbatim as a `user/message` event, so the
 * nudge MUST be a real identified UserMessage — the raw string this used to
 * return would land on disk as a role-illegal user/message payload that fails
 * the seed/load validation (same P0 class as the removed silent-repair
 * writer). Official createUserMessage shape, same as the declaration notice.
 */
export function buildTurnEndNudgeMessage(n, max) {
  void n; void max
  return createUserMessage({
    content: [{ type: 'text', text: 'If your work is genuinely complete, re-send your closing statement and end it with exactly <<<TURN_END>>> on its own final line. If you still intend to act, proceed now with the tool call (short message + immediate call).' }],
    source: { kind: 'tool-ledger-guard', form: 'turn-end-nudge', summary: 'clean stop continuation' },
  })
}

/** Remove every marker occurrence from a complete text (block-end rewrite). */
function stripMarkerAll(text) {
  if (typeof text !== 'string' || text.indexOf(V3_MARKER) === -1) return text
  return text.split(V3_MARKER).join('')
}

/**
 * Wrap one stream: withhold text-delta tails that could form the marker
 * across chunk boundaries, rewrite text block-ends from the original full
 * text, and record marker/tool-call presence on `record`. All other chunks
 * pass through untouched. The block-end text is authoritative (it contains
 * everything the deltas carried), so a withheld tail is DISCARDED there,
 * never appended twice.
 */
export async function* wrapStreamForMarker(inner, record) {
  const holds = new Map() // block index -> withheld tail (possible partial marker)
  let markerAtTail = false
  const noteEmit = (text) => {
    if (/\S/.test(text)) markerAtTail = false
  }
  const flushHolds = function* () {
    for (const [index, tail] of holds) {
      if (tail) {
        noteEmit(tail)
        yield { type: 'text-delta', index, text: tail }
      }
    }
    holds.clear()
    record.hadMarker = markerAtTail
  }
  for await (const chunk of inner) {
    if (chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
      || (chunk.type === 'block-end' && chunk.block?.type === 'tool-call')) {
      record.hadToolCall = true
      yield chunk
    } else if (chunk.type === 'text-delta') {
      const delta = typeof chunk.text === 'string' ? chunk.text : ''
      let buffer = (holds.get(chunk.index) ?? '') + delta
      holds.delete(chunk.index)
      let emit = ''
      for (;;) {
        const at = buffer.indexOf(V3_MARKER)
        if (at === -1) break
        const before = buffer.slice(0, at)
        emit += before
        buffer = buffer.slice(at + V3_MARKER.length)
        markerAtTail = true
      }
      if (buffer.length > V3_MARKER.length - 1) {
        const flushed = buffer.slice(0, buffer.length - (V3_MARKER.length - 1))
        emit += flushed
        noteEmit(flushed)
        buffer = buffer.slice(buffer.length - (V3_MARKER.length - 1))
      } else if (emit && /\S/.test(emit)) {
        // Text emitted before a marker does not invalidate the marker just
        // stripped; only text AFTER the final marker invalidates it.
        if (!markerAtTail) noteEmit(emit)
      }
      if (buffer) holds.set(chunk.index, buffer)
      record.hadMarker = markerAtTail && (!buffer || !/\S/.test(buffer))
      if (emit) yield { ...chunk, text: emit }
    } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
      holds.delete(chunk.index)
      const full = typeof chunk.block.text === 'string' ? chunk.block.text : ''
      const clean = stripMarkerAll(full)
      if (full.trim().length > 0) {
        markerAtTail = full.trimEnd().endsWith(V3_MARKER)
      }
      record.hadMarker = markerAtTail
      yield { ...chunk, block: { ...chunk.block, text: clean } }
    } else if (chunk.type === 'finish') {
      // Flush withheld tails BEFORE the terminal finish chunk so downstream
      // consumers never see text-delta after finish.
      yield* flushHolds()
      yield chunk
    } else {
      yield chunk
    }
  }
  // Defensive flush: a malformed stream that never sent block-end or finish
  // still gets its withheld tail back before return.
  yield* flushHolds()
}
