/**
 * Pure stream pruning helpers for @local/dsh-thinking-pruner.
 *
 * Keeping these helpers dependency-free lets `node --test` verify every
 * pruning rule outside a full DSH runtime.
 */

export function readLive(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const current = value.get()
    return current === undefined || current === null ? fallback : current
  }
  return value === undefined || value === null ? fallback : value
}

export function matchPatternList(patterns, value) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true
  if (typeof value !== 'string' || value.length === 0) return false
  const normalized = value.toLowerCase()
  return patterns.some((raw) => {
    if (typeof raw !== 'string') return false
    const pat = raw.trim().toLowerCase()
    if (!pat) return false
    if (!pat.includes('*')) return pat === normalized
    const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    return new RegExp(`^${escaped}$`).test(normalized)
  })
}

/**
 * Decide whether a terminal `finish` chunk should have its `replayState`
 * stripped so DSH degrades historical replay to `api: 'dsh-foreign'` and
 * drops prior `thinking` blocks on the next request while keeping all `text`,
 * `tool_use`, and `tool_result` blocks intact.
 */
export function shouldPruneFinishChunk(chunk, opts = {}) {
  if (chunk?.type !== 'finish') return false
  const replayState = chunk.replayState
  if (replayState === undefined || replayState === null || typeof replayState !== 'object') {
    return false
  }
  const onlyWithThinking = opts.onlyWithThinking !== false
  if (onlyWithThinking) {
    const blocks = replayState.blocks
    if (!Array.isArray(blocks) || !blocks.some((block) => block?.type === 'reasoning')) {
      return false
    }
  }
  const provider = replayState.response?.provider
  const model = replayState.response?.model
  if (!matchPatternList(opts.providers, provider)) return false
  if (!matchPatternList(opts.models, model)) return false
  return true
}

/**
 * Wrap an async chunk stream: pass every chunk through untouched except
 * matching `finish` chunks, which are shallow-cloned without `replayState`.
 */
export async function* wrapStreamForThinkingPrune(inner, opts = {}, onPrune) {
  for await (const chunk of inner) {
    if (shouldPruneFinishChunk(chunk, opts)) {
      const { replayState: _dropped, ...rest } = chunk
      if (typeof onPrune === 'function') {
        onPrune(chunk.replayState?.response)
      }
      yield rest
    } else {
      yield chunk
    }
  }
}
