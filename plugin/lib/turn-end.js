export const V3_SECTION_NAME = 'dsh-gateway-stabilizer:turn-end-protocol'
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

/** Remove one trailing marker (plus any trailing whitespace after it). */
function stripTrailingMarker(text) {
  if (typeof text !== 'string') return text
  const trimmedEnd = text.trimEnd()
  if (!trimmedEnd.endsWith(V3_MARKER)) return text
  return trimmedEnd.slice(0, trimmedEnd.length - V3_MARKER.length)
}

/**
 * Split one delta buffer into a guaranteed-safe prefix to emit immediately,
 * a held tail (either a partial marker prefix or a complete trailing marker
 * plus optional whitespace), and whether that held tail is a complete marker.
 */
function splitSafePrefix(buffer) {
  if (!buffer) return { emit: '', hold: '', markerAtTail: false }
  const at = buffer.lastIndexOf(V3_MARKER)
  if (at !== -1 && /^\s*$/.test(buffer.slice(at + V3_MARKER.length))) {
    return {
      emit: buffer.slice(0, at),
      hold: buffer.slice(at),
      markerAtTail: true,
    }
  }
  const maxPrefix = Math.min(buffer.length, V3_MARKER.length - 1)
  for (let len = maxPrefix; len >= 1; len--) {
    if (V3_MARKER.startsWith(buffer.slice(buffer.length - len))) {
      return {
        emit: buffer.slice(0, buffer.length - len),
        hold: buffer.slice(buffer.length - len),
        markerAtTail: false,
      }
    }
  }
  return { emit: buffer, hold: '', markerAtTail: false }
}

/**
 * Wrap one stream: withhold text-delta tails that could form a trailing
 * marker across chunk boundaries (leaving mid-text marker mentions intact),
 * drop only a trailing closing marker at `block-end` / `finish`, flush any
 * non-marker tail BEFORE `block-end` so delta-only consumers (live UI, stats,
 * TTS) never miss short or trailing text, and record marker/tool-call presence
 * on `record`. All other chunks pass through untouched.
 */
export async function* wrapStreamForMarker(inner, record) {
  const holds = new Map() // block index -> withheld tail (partial prefix or trailing marker)
  let markerAtTail = false
  const noteEmit = (text) => {
    if (/\S/.test(text)) markerAtTail = false
  }
  const flushHolds = function* () {
    for (const [index, tail] of holds) {
      if (!tail) continue
      const cleanTail = stripTrailingMarker(tail)
      if (cleanTail) {
        noteEmit(cleanTail)
        yield { type: 'text-delta', index, text: cleanTail }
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
      const buffer = (holds.get(chunk.index) ?? '') + delta
      holds.delete(chunk.index)
      const split = splitSafePrefix(buffer)
      if (split.hold) holds.set(chunk.index, split.hold)
      markerAtTail = split.markerAtTail
      record.hadMarker = markerAtTail
      if (split.emit) yield { ...chunk, text: split.emit }
    } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
      const held = holds.get(chunk.index)
      holds.delete(chunk.index)
      const full = typeof chunk.block.text === 'string' ? chunk.block.text : ''
      const fullEndsWithMarker = full.trimEnd().endsWith(V3_MARKER)
      const clean = fullEndsWithMarker ? stripTrailingMarker(full) : full
      if (held) {
        let cleanHeld = fullEndsWithMarker ? stripTrailingMarker(held) : held
        if (fullEndsWithMarker && cleanHeld) {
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
        markerAtTail = fullEndsWithMarker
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
