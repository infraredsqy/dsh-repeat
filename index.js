/**
 * dsh-thinking-pruner — minimal DeepSeek Harness plugin that omits historical
 * `thinking` / `reasoning` blocks from outgoing follow-up requests by dropping
 * `finish.replayState` on matching agent-loop turns.
 *
 * Current-turn chain-of-thought stays enabled, session storage and UI keep the
 * full reasoning text, and both `anthropic-messages` and `openai-completions`
 * benefit through DSH's native `foreignAssistant` -> `transformMessages` path.
 *
 * @module @local/dsh-thinking-pruner
 */

import z from '@deepseek-ai/schemastery'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { readLive, wrapStreamForThinkingPrune } from './lib/prune.js'

export const name = 'dsh-thinking-pruner'

export const inject = []

export const Config = z.object({
  /** Master switch (live-updatable). */
  enabled: z.boolean().default(true).volatile(),
  /** Only drop replayState when the turn actually emitted a reasoning block. */
  onlyWithThinking: z.boolean().default(true).volatile(),
  /** Optional provider allowlist (empty = all providers). Supports `*` wildcards. */
  providers: z.array(z.string()).default([]).volatile(),
  /** Optional model allowlist (empty = all models). Supports `*` wildcards. */
  models: z.array(z.string()).default([]).volatile(),
  /** Emit one info line per pruned turn via ctx.logger. */
  log: z.boolean().default(true).volatile(),
})

export function apply(ctx, config) {
  if (process.env.DTP_DISABLE === '1') {
    console.warn('[dsh-thinking-pruner] DTP_DISABLE=1 — pass-through: plugin disabled')
    return
  }
  const cfg = config ?? {}
  ctx.on('llm/stream', (options, next) => {
    if (!readLive(cfg.enabled, true)) return next()
    if (!isAgentLoopRequest(options)) return next()
    const opts = {
      onlyWithThinking: readLive(cfg.onlyWithThinking, true) !== false,
      providers: readLive(cfg.providers, []),
      models: readLive(cfg.models, []),
    }
    const shouldLog = readLive(cfg.log, true) !== false
    return wrapStreamForThinkingPrune(next(), opts, (response) => {
      if (!shouldLog) return
      const provider = response?.provider ?? 'unknown'
      const model = response?.model ?? 'unknown'
      const api = response?.api ?? 'unknown'
      ctx.logger?.info?.(`[dsh-thinking-pruner] pruned finish.replayState (${api} ${provider}/${model})`)
    })
  })
  ctx.logger?.info?.('[dsh-thinking-pruner] active')
}

export { readLive, matchPatternList, shouldPruneFinishChunk, wrapStreamForThinkingPrune } from './lib/prune.js'
