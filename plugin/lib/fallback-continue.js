/**
 * v3.4.0 — incomplete-output fallback continuation (第三解, the compat hack).
 *
 * docs/CLEAN-VIEW-WATCHDOG.md: when a model step closes with a CLEARLY
 * incomplete output, the plugin synthesizes ONE model tool call into the
 * output stream BEFORE DSH commits the assistant message. DSH executes it as
 * a real model action and feeds the fixed protocol result back — the neutral
 * continuation chance. The original output is never rewritten or dropped:
 * the synthetic call is appended after it and stays identifiable (tool name,
 * call-id prefix, result marker, operator log).
 *
 * This module is the PURE core: closure judgment, chunk synthesis, the
 * recovery-tool definition, and the stream wrapper. The seams live in
 * index.js (tool registration, `agent/pre-step` step recording, and the
 * `llm/stream` listener registered AFTER the v3 marker stripper so this
 * wrapper sees the RAW adapter chunks — marker detection must read the
 * marker before it is stripped from committed history).
 *
 * Judgment (docs spec: 残缺判定) — only a step DSH finally hands over as
 * clearly incomplete triggers:
 *   class 1  finished (stop or no finish chunk) with NO tool call and NO
 *            `<<<TURN_END>>>` marker — pure thinking and empty tails included;
 *   class 2  the finish reason claims tool calls but none were assembled.
 * Never triggers: a real tool call, a marker-compliant closing, the user's
 * cancel/abort signal, an errored/aborted finish, or explicit `max-tokens`
 * truncation (DSH's own sticky ceiling safety fuse — never overridden or
 * resumed by this plugin; each retry opens a NEW stream, so only a
 * finally-incomplete attempt is ever judged).
 *
 * Budget (v4.1.0 consecutive streak, independent of DSH llm-retry) — only
 * consecutive incomplete steps count; there is no per-turn or per-session
 * total cap. The 1st incomplete step in a streak ALWAYS injects the single
 * visible `turn_continue` call (`streak = 1`); the 2nd..N consecutive
 * incomplete steps hold only the terminal `finish` chunk and rewrite it to
 * `SILENT_RETRY_ERROR_CODE` (`DGS_INCOMPLETE_RETRY`) so `agent/request-error`
 * performs an independent same-step silent resend after `silentRetryDelayMs`.
 * Any genuine progress (real business tool call, `turn_end`, or valid closing
 * marker) or turn boundary immediately resets `streak = 0`; hallucinated direct
 * `turn_continue` calls and `max-tokens`/error/abort passthroughs never reset
 * it. Once `streak >= maxConsecutive` (default 5), the next incomplete step
 * throws `FallbackBudgetExhaustedError` without emitting `finish: error` (so
 * DSH `llm-retry` `always` mode cannot loop forever).
 *
 * State — per-session shards in ONE bounded table (`fallbackSessions` in
 * guard-state): each shard holds the latest step position, consecutive streak,
 * silent-retry count, pending silent-retry token, turn injection count,
 * judged-step set, pending shape map, and LRU touch order (Map insertion
 * order). Priority 1, turn boundary: entering a new turn drops that session's
 * old-turn counters, streak, pending token, and judged steps IMMEDIATELY.
 * Priority 2, capacity: capped at MAX_FALLBACK_SESSIONS; eviction runs ONLY
 * before a new session registration, least-recently-touched first, one shard
 * at a time, and never touches the session of the request being processed.
 * No TTL sweep, no timer, no whole-table clear; a turn reset or an eviction
 * never alters any other session's shard.
 *
 * Switching and isolation (v3.4.0, wired in index.js) — the fallback runs
 * only while the TURN_END protocol is fully in force (mode non-off + the
 * protocol section registered + the marker stripper installed) AND the
 * fallback switch is on; any unmet premise disables it ENTIRELY (no recovery
 * tool registration, no injection) with one operator log line. The recovery
 * tool is the plugin's own protocol channel and is hard-isolated from every
 * tool-name-filtered guard (same-signature replay, read-class window,
 * side-effect fold, fingerprint): even a user list that includes it never
 * intercepts it, and a second recovery call in one turn executes the body
 * again and returns the same fixed protocol text — never a replay banner.
 *
 * Streaming contract: the synthetic call is emitted as a closed block
 * (block-start → tool-call-delta → block-end) at a fresh block index, after
 * every original chunk. The original finish chunk is never rewritten or
 * dropped; when its replayState block count no longer matches, DSH degrades
 * safely to unsigned thinking (this plugin never fabricates provider-private
 * replay envelopes).
 *
 * @module plugin/lib/fallback-continue
 */

import { V3_TURN_END_MARKER, endsWithClosingMarker } from './turn-end.js'

/** The dedicated, side-effect-free recovery tool declared in every request. */
export const RECOVERY_TOOL_NAME = 'turn_continue'

/** The optional direct-closing tool (v4.0.0), offered only in `has-text` recovery. */
export const TURN_END_TOOL_NAME = 'turn_end'

/** Recognizable prefix of every synthesized call id. */
export const RECOVERY_CALL_ID_PREFIX = 'dgs-continue-'

/** Short marker that opens the recovery tool's model-visible result text. */
export const RECOVERY_RESULT_MARKER = '[dgs-continue-turn]'

/** Short marker that opens the direct-closing tool's model-visible result text. */
export const TURN_END_RESULT_MARKER = '[dgs-turn-end]'

/**
 * Dedicated failure code emitted on the 2nd..Nth consecutive incomplete step so
 * DSH's `agent/request-error` seam retries the exact same request surface
 * without appending a duplicate `turn_continue` pair to model history.
 * Deliberately NOT in DSH's DEFAULT_RETRYABLE_CODES so `@deepseek-ai/dsh-llm-retry`
 * delegates straight through without sleeping backoff or consuming DSH quota.
 */
export const SILENT_RETRY_ERROR_CODE = 'DGS_INCOMPLETE_RETRY'

/** Default consecutive recovery cap (1 explicit turn_continue + 4 silent retries). */
export const DEFAULT_FALLBACK_MAX_CONSECUTIVE = 5

/** Default abortable delay (ms) before dispatching each silent retry. */
export const DEFAULT_SILENT_RETRY_DELAY_MS = 500

/**
 * Hard cap for unconsumed callId -> closure-shape entries inside one session
 * shard. Entries are deleted on execute() and cleared on turn boundaries; this
 * cap guarantees bounded memory even if a synthesized call never executes.
 */
export const MAX_PENDING_RECOVERY_SHAPES = 16

/** Known closure shapes emitted by judgeStepClosure and accepted by output.schema. */
export const RECOVERY_SHAPES = Object.freeze([
  'has-text',
  'no-text',
  'missing-tool-call',
  'missing-tool-call-with-text',
])

/**
 * The per-session fallback state table's hard cap (one constant, one place).
 * Eviction is LRU-by-last-touch and happens only before a new registration.
 */
export const MAX_FALLBACK_SESSIONS = 512

/**
 * Refresh a session's LRU touch order (Map insertion order IS the touch
 * order). Every state update for a session goes through here: a new step
 * position and a judged continuation stream both count as touches.
 */
export function touchFallbackSession(state, sessionId) {
  const sessions = state?.fallbackSessions
  const shard = sessions?.get(sessionId)
  if (shard === undefined) return
  sessions.delete(sessionId)
  sessions.set(sessionId, shard)
}

/**
 * Record the loop position of a session's step whose request is about to
 * stream (the agent/pre-step seam). Turn boundary first: a different turn
 * resets the shard's injection count and judged steps on the spot. Capacity
 * second: BEFORE a brand-new registration, evict least-recently-touched
 * sessions one by one until the insert fits — the session being inserted
 * belongs to the request being processed, so it can never be its own
 * eviction victim, and no other session's shard contents are altered.
 */
export function recordLoopStep(state, sessionId, { turn, step }) {
  const sessions = state?.fallbackSessions
  if (sessions === undefined || sessionId === undefined || sessionId === null) return
  const existing = sessions.get(sessionId)
  if (existing !== undefined) {
    if (existing.turn !== turn) {
      existing.injections = 0
      existing.streak = 0
      existing.silentRetries = 0
      existing.judgedSteps.clear() // old-turn judged steps die with the turn
      existing.pendingShapes?.clear() // drop any unconsumed shapes from the old turn
      existing.pendingSilentRetry = null
    } else if (existing.step !== step) {
      // A retry token belongs strictly to the step that queued it.
      existing.pendingSilentRetry = null
    }
    existing.turn = turn
    existing.step = step
    sessions.delete(sessionId)
    sessions.set(sessionId, existing) // refresh touch order
    return
  }
  while (sessions.size >= MAX_FALLBACK_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined) break
    sessions.delete(oldest)
  }
  sessions.set(sessionId, {
    turn,
    step,
    injections: 0,
    streak: 0,
    silentRetries: 0,
    judgedSteps: new Set(),
    pendingShapes: new Map(),
    pendingSilentRetry: null,
  })
}

/**
 * Neutral description for the request declarations. Pure protocol: what the
 * tool returns and that it does nothing else. No故障叙事, no coaching.
 */
export const RECOVERY_TOOL_DESCRIPTION =
  'Internal continuation-protocol handshake channel (system-invoked only). Do NOT call this tool yourself; it performs no action and changes no state.'

/**
 * Neutral description for `turn_end` (v4.0.0). Kept out of the system prompt so
 * healthy turns continue closing with the plain-text marker; explains clearly
 * what the tool does, when NOT to call it, and the same-batch hazard.
 */
export const TURN_END_TOOL_DESCRIPTION = [
  'Immediately and unconditionally ends the current turn as soon as this call returns — you will NOT receive another step to write a reply or read any tool output.',
  'Do NOT call this tool during normal turns, do NOT call it before the user has received your complete answer, and NEVER call it alongside other tools in the same batch (their outputs will go unread).',
  `Only call this tool alone when a ${RECOVERY_TOOL_NAME} protocol reminder explicitly offers it because your answer was already delivered and you only need to close the turn.`,
].join(' ')

/**
 * Shape-aware protocol text carried by the recovery tool's result.
 *
 * Different incomplete closures put the model in very different traps, so one
 * generic paragraph either wastes attention or misleads it (e.g. telling a
 * pure-thinking / zero-text step that "text already shown above was delivered"
 * causes it to close with only the marker and leave the user with no reply):
 *   - `has-text`: text was already shown, only the plain-text closing marker
 *     was missing; tell the model NOT to repeat it.
 *   - `no-text`: zero user-visible text and zero tool calls reached the user;
 *     tell the model explicitly that nothing was sent and to write the reply
 *     or emit the tool calls now.
 *   - `missing-tool-call`: finish claimed tool calls, none arrived, and no
 *     text was shown; tell the model the calls did NOT run and nothing was
 *     shown.
 *   - `missing-tool-call-with-text`: text was shown, finish claimed tool calls,
 *     none arrived; tell the model both facts at once (do not repeat the text,
 *     do not assume the calls ran).
 *   - omitted / unknown shape (e.g. direct model call or legacy probe): keep
 *     the neutral fallback text.
 *
 * Wording freeze (docs spec): no "try again", no gateway/retry/attempt/
 * fallback counting, no infrastructure fault nouns, and never backtick-wrap
 * the marker.
 *
 * @param {'has-text'|'no-text'|'missing-tool-call'|'missing-tool-call-with-text'|undefined} shape
 */
export function recoveryProtocolText(shape) {
  switch (shape) {
    case 'has-text':
      return [
        'Protocol reminder: your previous message was delivered to the user, but it did not end with the plain-text closing line.',
        `Do NOT call ${RECOVERY_TOOL_NAME} directly.`,
        'Do NOT repeat, summarize, expand, or re-answer what you already wrote.',
        `If your task is complete, either reply with ONLY a single plain-text line containing ${V3_TURN_END_MARKER} (no backticks, quotes, code formatting, lead-in text, or colon), or call ${TURN_END_TOOL_NAME} alone (no other tool calls, no extra text) to end this turn immediately.`,
        'If you still need tools, emit the required tool calls directly now; several calls may be emitted together in one batch.',
      ].join(' ')
    case 'no-text':
      return [
        'Protocol reminder: your previous step produced NO user-visible text and NO tool calls — the user saw nothing from that step.',
        `Do NOT call ${RECOVERY_TOOL_NAME} directly.`,
        'Do NOT assume an answer or tool call was already sent.',
        `If you meant to answer the user, write the complete reply now and end it with a single plain-text line containing ${V3_TURN_END_MARKER} (no backticks, quotes, or code formatting).`,
        'If you meant to act, emit the required tool calls directly now; several calls may be emitted together in one batch.',
      ].join(' ')
    case 'missing-tool-call':
      return [
        'Protocol reminder: your previous step ended intending to call tools, but NO tool calls were received and NO user-visible text was sent.',
        `Do NOT call ${RECOVERY_TOOL_NAME} directly.`,
        'Do NOT assume those calls ran or that the user saw a reply.',
        'Emit the required tool calls directly now (several calls may be emitted together in one batch).',
        `If no tools are actually needed, write the complete reply now and end it with a single plain-text line containing ${V3_TURN_END_MARKER} (no backticks, quotes, or code formatting).`,
      ].join(' ')
    case 'missing-tool-call-with-text':
      return [
        'Protocol reminder: your previous user-visible text was delivered, and your step ended intending to call tools, but NO tool calls were received.',
        `Do NOT call ${RECOVERY_TOOL_NAME} directly.`,
        'Do NOT assume those calls ran, and do NOT repeat, summarize, expand, or re-answer the text already shown above.',
        'Emit the required tool calls directly now (several calls may be emitted together in one batch).',
        `If no tools are actually needed, reply with ONLY a single plain-text line containing ${V3_TURN_END_MARKER} (no backticks, quotes, code formatting, lead-in text, or colon).`,
      ].join(' ')
    default:
      return [
        'Protocol reminder: the previous output ended without a valid closing — it did not end with the turn-end marker.',
        `Do NOT call ${RECOVERY_TOOL_NAME} directly.`,
        `If the work is complete, any text already shown above has been delivered to the user — do not repeat, summarize, expand, or re-answer it; reply with only a single plain-text line containing ${V3_TURN_END_MARKER} (no backticks, quotes, code formatting, lead-in text, or colon).`,
        'If tools are still needed, emit the required tool calls directly now; several calls may be emitted together in one batch.',
      ].join(' ')
  }
}

/** The canonical value returned by the recovery tool body when no shape is recorded. */
const RECOVERY_VALUE = Object.freeze({ protocol: 'turn-continue' })

/**
 * The recovery tool definition (dsh-tools ToolDefinition shape): no side
 * effects, no host binding, no approval surface — returns the closure shape
 * recorded for this exact synthesized callId in the caller's session shard (and
 * deletes it on read), or the canonical default when none exists.
 *
 * @param {object} [state] - guard state holding `fallbackSessions` (optional).
 */
export function buildRecoveryToolDefinition(state) {
  return {
    name: RECOVERY_TOOL_NAME,
    description: RECOVERY_TOOL_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    host: 'independent',
    async execute(_args, exec) {
      const sessionId = exec?.agent?.session?.id
      const callId = exec?.callId
      if (sessionId !== undefined && sessionId !== null && typeof callId === 'string') {
        const pending = state?.fallbackSessions?.get(String(sessionId))?.pendingShapes
        if (pending instanceof Map && pending.has(callId)) {
          const shape = pending.get(callId)
          pending.delete(callId)
          if (RECOVERY_SHAPES.includes(shape)) {
            return { protocol: 'turn-continue', shape }
          }
        }
      }
      return structuredClone(RECOVERY_VALUE)
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          protocol: { type: 'string' },
          shape: { type: 'string', enum: [...RECOVERY_SHAPES] },
        },
        required: ['protocol'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText(value?.shape)}` }]
      },
    },
  }
}

/**
 * The direct-closing tool definition (v4.0.0): calls DSH's native
 * `exec.concludeTurn()` so the turn ends immediately after this tool result
 * commits — zero extra model round trip, no stream swallowing.
 *
 * When a runtime lacks `exec.concludeTurn`, returns `{ concluded: false }`
 * and renders the plain-text marker instruction honestly instead of pretending
 * the turn ended.
 *
 * @param {{ onConclude?: (sessionId: string) => void }} [options]
 */
export function buildTurnEndToolDefinition({ onConclude } = {}) {
  return {
    name: TURN_END_TOOL_NAME,
    description: TURN_END_TOOL_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    host: 'independent',
    async execute(_args, exec) {
      if (typeof exec?.concludeTurn !== 'function') {
        return { concluded: false }
      }
      exec.concludeTurn()
      const sessionId = exec?.agent?.session?.id
      if (sessionId !== undefined && sessionId !== null && typeof onConclude === 'function') {
        try {
          onConclude(String(sessionId))
        } catch {
          // Bookkeeping must never turn a concluded call into a tool failure
          // (DSH drops `concludesTurn` on ToolExecutionFailure).
        }
      }
      return { concluded: true }
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          concluded: { type: 'boolean' },
        },
        required: ['concluded'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value?.concluded === true) {
          return [{ type: 'text', text: `${TURN_END_RESULT_MARKER} Turn concluded. No further output is needed.` }]
        }
        return [{
          type: 'text',
          text: `${TURN_END_RESULT_MARKER} Direct turn conclusion is unavailable here; reply with ONLY a single plain-text line containing ${V3_TURN_END_MARKER} (no backticks, quotes, code formatting, lead-in text, or colon).`,
        }]
      },
    },
  }
}

/**
 * Judge one finished stream attempt.
 * @param object
 * @param {string|undefined} finishKind - last finish chunk's reason kind;
 *   undefined when the stream ended without one (abnormal protocol tail).
 * @param {boolean} sawFinish - whether any finish chunk arrived.
 * @param {boolean} hasToolCall - any tool-call block was assembled.
 * @param {boolean} endMarker - the turn-end marker appeared in the raw text.
 * @param {boolean} [hasVisibleText=false] - any non-whitespace user-visible text was emitted.
 * @returns `{ reason, shape }` for a clearly incomplete closure,
 *   or undefined for a healthy / continuing / non-judgeable attempt.
 */
export function judgeStepClosure({ finishKind, sawFinish, hasToolCall, endMarker, hasVisibleText = false }) {
  if (hasToolCall) return undefined // a real tool call: DSH continues the turn
  if (endMarker) return undefined // marker-compliant closing: healthy stop
  if (finishKind === 'max-tokens') return undefined // DSH sticky truncation ceiling: never override
  if (finishKind === 'tool-calls') {
    return {
      reason: 'finish declared tool calls but none were assembled',
      shape: hasVisibleText ? 'missing-tool-call-with-text' : 'missing-tool-call',
    }
  }
  if (finishKind === 'stop' || !sawFinish) {
    return {
      reason: 'closed without a tool call or the turn-end marker',
      shape: hasVisibleText ? 'has-text' : 'no-text',
    }
  }
  return undefined // 'error' | 'aborted': DSH's own retry/abort path, never intercepted
}

/**
 * The synthetic chunk sequence for one injection: one closed tool-call block
 * at a fresh index. The original finish chunk is preserved untouched.
 */
export function synthesizeRecoveryCall({ blockIndex, callId }) {
  return [
    { type: 'block-start', index: blockIndex, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: blockIndex, id: callId, name: RECOVERY_TOOL_NAME, argumentsDelta: '{}' },
    {
      type: 'block-end',
      index: blockIndex,
      block: { type: 'tool-call', id: callId, name: RECOVERY_TOOL_NAME, arguments: '{}' },
    },
  ]
}

/**
 * Wrap one model stream: pass every original chunk through untouched while
 * recording closure facts, then judge, budget, and append the synthetic
 * recovery call (or throw when this turn's budget is exhausted).
 *
 * `env` fields (built by index.js per request):
 *   isLoopRequest  — isAgentLoopRequest(options); non-loop calls never judge.
 *   sessionId      — String(options.sessionId) or null.
 *   signal         — the request's AbortSignal; aborted ⇒ never inject.
 *   declaredTools  — tool names declared in THIS request (the recovery tool
 *                    must be one of them before any injection).
 *   maxConsecutive      — max consecutive incomplete steps per streak (default 5).
 *   silentRetryDelayMs  — abortable delay before each silent retry (default 500).
 *   canSilentRetry      — false degrades 2nd+ retries to explicit injection.
 *   log            — the guard's operator logger (never model-facing).
 *   state          — guard state holding the fallbackSessions shard table
 *                    (written by the pre-step seam via recordLoopStep).
 */
/** Dedicated error class for budget exhaustion control flow. */
class FallbackBudgetExhaustedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FallbackBudgetExhaustedError'
  }
}

/** Check whether any text block carried non-whitespace user-visible text. */
function hasAnyVisibleText(textByIndex) {
  for (const text of textByIndex.values()) {
    if (typeof text === 'string' && text.trim().length > 0) return true
  }
  return false
}

/** Check whether the final non-empty text block ends with the turn-end marker. */
function hasClosingTurnEndMarker(textByIndex) {
  let lastText = ''
  const entries = [...textByIndex.entries()]
  entries.sort(([a], [b]) => {
    const na = typeof a === 'number'
    const nb = typeof b === 'number'
    if (na && nb) return a - b
    return 0
  })
  for (const [, text] of entries) {
    if (typeof text === 'string' && text.trim().length > 0) lastText = text
  }
  return endsWithClosingMarker(lastText)
}

/**
 * Abortable fixed delay helper for plugin-owned silent retries. Resolves `true`
 * after `delayMs`, or `false` immediately when `signal` aborts.
 *
 * @param {number} delayMs
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<boolean>}
 */
export function waitAbortableDelay(delayMs, signal) {
  if (signal?.aborted === true) return Promise.resolve(false)
  if (!(delayMs > 0)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/**
 * Reset the consecutive recovery streak for a session shard (called when a
 * step succeeds with a real tool call or a valid closing).
 */
export function resetRecoveryStreak(shard) {
  if (shard === undefined) return
  shard.streak = 0
  shard.silentRetries = 0
  shard.pendingSilentRetry = null
}

export async function* wrapStreamForFallback(inner, env) {
  const { state, log } = env
  // Pass-through recording (no text buffering — Option A). Only the terminal
  // `finish` chunk is held so a 2nd+ consecutive incomplete step can replace
  // it with a single non-retryable error finish (DGS_INCOMPLETE_RETRY) instead
  // of emitting duplicate finish chunks or stacking extra turn_continue calls.
  const textByIndex = new Map()
  const toolCallIndexes = new Set()
  const toolCallNamesByIndex = new Map()
  let finishChunk
  let sawFinish = false
  let maxIndex = -1
  for await (const chunk of inner) {
    const index = typeof chunk?.index === 'number' ? chunk.index : undefined
    if (typeof index === 'number' && index > maxIndex) maxIndex = index
    switch (chunk?.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string') {
          textByIndex.set(index, (textByIndex.get(index) ?? '') + chunk.text)
        }
        break
      case 'block-end':
        if (chunk.block?.type === 'tool-call') {
          toolCallIndexes.add(index)
          if (typeof chunk.block.name === 'string' && chunk.block.name.length > 0) {
            toolCallNamesByIndex.set(index, chunk.block.name)
          }
        } else if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
          textByIndex.set(index, chunk.block.text)
        }
        break
      case 'block-start':
        if (chunk.blockType === 'tool-call') toolCallIndexes.add(index)
        break
      case 'tool-call-delta':
        toolCallIndexes.add(index)
        if (typeof chunk.name === 'string' && chunk.name.length > 0) {
          toolCallNamesByIndex.set(index, chunk.name)
        }
        break
      case 'finish':
        sawFinish = true
        finishChunk = chunk
        continue // hold terminal finish until closure judgment completes
      default:
        break
    }
    yield chunk
  }
  const hasAnyToolCall = toolCallIndexes.size > 0
  // Any real tool call with a non-empty name other than turn_continue counts as
  // clearing the recovery hurdle (turn_end IS a valid close and resets streak).
  const hasProgressToolCall = [...toolCallIndexes].some((idx) => {
    const toolName = toolCallNamesByIndex.get(idx)
    return typeof toolName === 'string' && toolName.length > 0 && toolName !== RECOVERY_TOOL_NAME
  })
  // Decide the terminal action inside try/catch (fails soft except budget
  // exhaustion), then yield chunks outside so consumer errors propagate cleanly.
  let action = { kind: 'passthrough' }
  try {
    if (!env.isLoopRequest || env.sessionId === null) return
    if (typeof env.isEngaged === 'function' && !env.isEngaged()) return // switched off mid-stream
    if (env.signal?.aborted === true) return // user cancel/abort: never injected or retried
    const finishKind = finishChunk?.reason?.kind
    if (finishKind === 'error' || finishKind === 'aborted' || finishKind === 'max-tokens') return // DSH retry/abort/truncation path
    const hasVisibleText = hasAnyVisibleText(textByIndex)
    const endMarker = hasClosingTurnEndMarker(textByIndex)
    const verdict = judgeStepClosure({
      finishKind,
      sawFinish,
      hasToolCall: hasAnyToolCall,
      endMarker,
      hasVisibleText,
    })
    const shard = state?.fallbackSessions?.get(env.sessionId)
    if (verdict === undefined) {
      // Healthy step: reset consecutive streak only on genuine progress
      // (a real tool call / turn_end / valid closing marker), NOT max-tokens
      // and NOT a bare direct turn_continue call.
      if (shard !== undefined && (endMarker || hasProgressToolCall)) {
        resetRecoveryStreak(shard)
      }
      return
    }
    // The per-session shard recorded by the pre-step seam for THIS session:
    // latest step position, consecutive streak, turn_continue injections,
    // judged steps. No shard ⇒ the pre-step never pinned a position ⇒ skip.
    if (shard === undefined) {
      log('warn', 'fallback skipped: no loop step context recorded for this request (operator-only; model context untouched)')
      return
    }
    if (!Array.isArray(env.declaredTools) || !env.declaredTools.includes(RECOVERY_TOOL_NAME)) {
      log('warn', 'fallback skipped: recovery tool absent from this request\'s tool declarations (operator-only)')
      return
    }
    // Judging a continuation stream is a touch: refresh the LRU order before
    // any per-shard decision.
    touchFallbackSession(state, env.sessionId)
    const maxConsecutive = Number.isInteger(env.maxConsecutive) && env.maxConsecutive >= 1
      ? env.maxConsecutive
      : DEFAULT_FALLBACK_MAX_CONSECUTIVE
    const silentRetryDelayMs = Number.isInteger(env.silentRetryDelayMs) && env.silentRetryDelayMs >= 0
      ? env.silentRetryDelayMs
      : DEFAULT_SILENT_RETRY_DELAY_MS
    const streak = shard.streak ?? 0

    if (streak === 0) {
      // First incomplete step in this streak: ALWAYS inject the single visible
      // turn_continue call (all shapes).
      if (shard.judgedSteps.has(shard.step)) return // at most one injection per step
      shard.judgedSteps.add(shard.step)
      shard.injections = (shard.injections ?? 0) + 1
      shard.streak = 1
      shard.silentRetries = 0
      shard.pendingSilentRetry = null
      const callId = `${RECOVERY_CALL_ID_PREFIX}${shard.turn}-${shard.step}-${shard.injections}`
      if (!(shard.pendingShapes instanceof Map)) shard.pendingShapes = new Map()
      while (shard.pendingShapes.size >= MAX_PENDING_RECOVERY_SHAPES) {
        const oldestCallId = shard.pendingShapes.keys().next().value
        if (oldestCallId === undefined) break
        shard.pendingShapes.delete(oldestCallId)
      }
      shard.pendingShapes.set(callId, verdict.shape)
      log('warn', `fallback: injected ${RECOVERY_TOOL_NAME} (${callId}) at turn=${shard.turn} step=${shard.step} — ${verdict.reason} [shape=${verdict.shape}] (streak 1/${maxConsecutive}; original output preserved)`)
      action = { kind: 'inject', callId }
    } else if (streak >= maxConsecutive) {
      // Budget exhausted: stop injecting and stop retrying — NEVER emit a
      // synthetic error finish (prevents llm-retry `always` mode from looping).
      shard.pendingSilentRetry = null
      shard.judgedSteps.add(shard.step)
      log('warn', `fallback budget exhausted (${streak}/${maxConsecutive} consecutive attempts, turn=${shard.turn} step=${shard.step}) — ending the turn with an error for the operator; no further injection or retry`)
      action = {
        kind: 'exhausted',
        error: new FallbackBudgetExhaustedError(`[dsh-gateway-stabilizer] turn ended by fallback budget: ${streak} consecutive incomplete recovery attempts failed without a valid ending; operator attention required (turn=${shard.turn}, last step=${shard.step})`),
      }
    } else if (env.canSilentRetry === false) {
      // Defensive degradation if the request-error listener could not register:
      // preserve the prior explicit-injection path instead of emitting an
      // unhandled DGS_INCOMPLETE_RETRY finish.
      if (shard.judgedSteps.has(shard.step)) return
      shard.judgedSteps.add(shard.step)
      shard.injections = (shard.injections ?? 0) + 1
      shard.streak = streak + 1
      const callId = `${RECOVERY_CALL_ID_PREFIX}${shard.turn}-${shard.step}-${shard.injections}`
      if (!(shard.pendingShapes instanceof Map)) shard.pendingShapes = new Map()
      while (shard.pendingShapes.size >= MAX_PENDING_RECOVERY_SHAPES) {
        const oldestCallId = shard.pendingShapes.keys().next().value
        if (oldestCallId === undefined) break
        shard.pendingShapes.delete(oldestCallId)
      }
      shard.pendingShapes.set(callId, verdict.shape)
      log('warn', `fallback: injected ${RECOVERY_TOOL_NAME} (${callId}) at turn=${shard.turn} step=${shard.step} — ${verdict.reason} [shape=${verdict.shape}] (streak ${shard.streak}/${maxConsecutive}; silent retry unavailable)`)
      action = { kind: 'inject', callId }
    } else {
      // 2nd..Nth consecutive incomplete step: keep model context and UI clean —
      // queue an independent plugin-owned retry via agent/request-error.
      const nextStreak = streak + 1
      const nextSilentRetry = (shard.silentRetries ?? 0) + 1
      shard.streak = nextStreak
      shard.silentRetries = nextSilentRetry
      shard.pendingSilentRetry = {
        turn: shard.turn,
        step: shard.step,
        streak: nextStreak,
        silentRetry: nextSilentRetry,
        delayMs: silentRetryDelayMs,
      }
      log('warn', `fallback: silent retry queued at turn=${shard.turn} step=${shard.step} — ${verdict.reason} [shape=${verdict.shape}] (streak ${nextStreak}/${maxConsecutive}, retry #${nextSilentRetry}, delay=${silentRetryDelayMs}ms; no duplicate ${RECOVERY_TOOL_NAME})`)
      action = {
        kind: 'silent-retry',
        failure: {
          code: SILENT_RETRY_ERROR_CODE,
          message: `[dsh-gateway-stabilizer] incomplete continuation retry (${nextStreak}/${maxConsecutive}, turn=${shard.turn}, step=${shard.step})`,
        },
      }
    }
  } catch (error) {
    log('warn', `fallback wrapper suppressed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    if (action.kind === 'passthrough' && finishChunk !== undefined) {
      yield finishChunk
    }
  }

  if (action.kind === 'inject') {
    if (finishChunk !== undefined) yield finishChunk
    for (const chunk of synthesizeRecoveryCall({
      blockIndex: maxIndex + 1,
      callId: action.callId,
    })) {
      yield chunk
    }
  } else if (action.kind === 'silent-retry') {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: action.failure },
    }
  } else if (action.kind === 'exhausted') {
    if (finishChunk !== undefined) yield finishChunk
    throw action.error
  }
}
