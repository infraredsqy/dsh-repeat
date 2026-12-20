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

/** Remove every marker occurrence from a complete text (block-end rewrite). */
function stripMarkerAll(text) {
  if (typeof text !== 'string' || text.indexOf(V3_MARKER) === -1) return text
  return text.split(V3_MARKER).join('')
}

/**
 * Wrap one stream: withhold text-delta tails that could form the marker
 * across chunk boundaries, flush any non-marker tail BEFORE `block-end` so
 * delta-only consumers (live UI, stats, TTS) never miss short or trailing
 * text, rewrite text block-ends from the original full text, and record
 * marker/tool-call presence on `record`. All other chunks pass through
 * untouched.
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
      const held = holds.get(chunk.index)
      holds.delete(chunk.index)
      const full = typeof chunk.block.text === 'string' ? chunk.block.text : ''
      const clean = stripMarkerAll(full)
      if (held) {
        let cleanHeld = stripMarkerAll(held)
        if (full.trimEnd().endsWith(V3_MARKER)) {
          // If the authoritative block-end ends with the marker while the
          // delta stream only delivered a partial suffix of it, drop that
          // trailing marker prefix before emitting.
          const trimmed = cleanHeld.trimEnd()
          for (let len = Math.min(trimmed.length, V3_MARKER.length - 1); len >= 1; len--) {
            if (V3_MARKER.startsWith(trimmed.slice(trimmed.length - len))) {
              cleanHeld = trimmed.slice(0, trimmed.length - len)
              break
            }
          }
        }
        if (cleanHeld) {
          noteEmit(cleanHeld)
          yield { type: 'text-delta', index: chunk.index, text: cleanHeld }
        }
      }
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
