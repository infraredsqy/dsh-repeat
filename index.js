/**
 * dsh-wire-sanitizer — DeepSeek Harness plugin that runs a local 127.0.0.1
 * transparent HTTP proxy tied to DSH's lifecycle.
 *
 * Outgoing Anthropic Messages and OpenAI Chat Completions requests are
 * sanitized on the wire so historical assistant tool-call turns contain only
 * tool calls (no thinking or text blocks), while streaming UI, session logs,
 * and reconstructability stay 100% intact.
 *
 * @module @local/dsh-wire-sanitizer
 */

import z from '@deepseek-ai/schemastery'
import { createWireSanitizerProxy, startWireSanitizerProxyWithRetry } from './lib/proxy.js'
import { readLive } from './lib/rewrite.js'

export const name = 'dsh-wire-sanitizer'

export const inject = []

export const Config = z.object({
  /** Master switch. */
  enabled: z.boolean().default(true),
  /** Real upstream gateway base URL (or env DWS_UPSTREAM). */
  upstream: z.string().default(''),
  /** Bind host (keep loopback unless you know what you are doing). */
  host: z.string().default('127.0.0.1'),
  /** Local listen port (0 = ephemeral). */
  port: z.number().default(18789),
  /** Strip thinking / redacted_thinking / reasoning fields on historical tool-call turns. */
  stripThinking: z.boolean().default(true).volatile(),
  /** Strip text / content on historical tool-call turns so only tool calls remain. */
  stripTextWithTools: z.boolean().default(true).volatile(),
  /** Rewrite historical sole `has-text` `turn_continue` pairs to `assistant[text] + user[reminder]`. */
  normalizeTurnContinue: z.boolean().default(true).volatile(),
  /** Replacement content for OpenAI assistant messages with tool_calls: 'null' or 'empty'. */
  emptyOpenAiContent: z.union(['null', 'empty']).default('null').volatile(),
  /** Send reasoning_content: "" on stripped OpenAI tool_calls turns (for strict DeepSeek-style endpoints). */
  emptyReasoningContent: z.boolean().default(false).volatile(),
  /** Emit one sanitized summary line per rewritten request via ctx.logger. */
  log: z.boolean().default(true).volatile(),
})

export function apply(ctx, config) {
  if (process.env.DWS_DISABLE === '1') {
    console.warn('[dsh-wire-sanitizer] DWS_DISABLE=1 — disabled')
    return
  }

  const cfg = config ?? {}
  if (readLive(cfg.enabled, true) === false) {
    ctx.logger?.info?.('[dsh-wire-sanitizer] disabled via config')
    return
  }

  const upstream = (readLive(cfg.upstream, '') || process.env.DWS_UPSTREAM || '').trim()
  if (!upstream) {
    ctx.logger?.warn?.('[dsh-wire-sanitizer] upstream is empty — set config.upstream or DWS_UPSTREAM to start the local proxy')
    return
  }

  const host = String(readLive(cfg.host, '127.0.0.1') || '127.0.0.1')
  const port = Number(readLive(cfg.port, 18789))

  let disposed = false
  let proxyInstance = null

  const startPromise = startWireSanitizerProxyWithRetry({
    upstream,
    host,
    port,
    rewriteOptions: () => ({
      stripThinking: readLive(cfg.stripThinking, true) !== false,
      stripTextWithTools: readLive(cfg.stripTextWithTools, true) !== false,
      normalizeTurnContinue: readLive(cfg.normalizeTurnContinue, true) !== false,
      emptyOpenAiContent: readLive(cfg.emptyOpenAiContent, 'null') === 'empty' ? 'empty' : 'null',
      emptyReasoningContent: readLive(cfg.emptyReasoningContent, false) === true,
    }),
    onStats: (info) => {
      if (readLive(cfg.log, true) === false || !info.changed) return
      const s = info.stats
      ctx.logger?.info?.(
        `[dsh-wire-sanitizer] ${info.protocol} ${info.path}: `
        + `turns=${s.rewrittenTurns}/${s.toolCallTurns} `
        + `stripped(thinking=${s.strippedThinkingBlocks},text=${s.strippedTextBlocks},${s.strippedBytes}B) `
        + `normTC=${s.normalizedTurnContinue} `
        + `bytes=${info.requestBytes}->${info.rewrittenBytes}`,
      )
    },
    onError: (err) => {
      ctx.logger?.warn?.(`[dsh-wire-sanitizer] proxy error: ${err?.message || String(err)}`)
    },
  }, {
    isDisposed: () => disposed,
    onRetry: ({ attempt, maxRetries, delayMs }) => {
      ctx.logger?.warn?.(
        `[dsh-wire-sanitizer] port ${host}:${port} is in use (EADDRINUSE); retrying in ${delayMs}ms (${attempt}/${maxRetries})`,
      )
    },
  }).then((proxy) => {
    if (!proxy) return
    if (disposed) {
      return proxy.close()
    }
    proxyInstance = proxy
    ctx.logger?.info?.(`[dsh-wire-sanitizer] listening at ${proxy.url} -> ${proxy.upstream}`)
  }).catch((err) => {
    if (err?.code === 'EADDRINUSE') {
      ctx.logger?.error?.(
        `[dsh-wire-sanitizer] port ${host}:${port} is still in use (EADDRINUSE); proxy NOT started and will not retry automatically — free the port and re-enable the plugin (or change config.port)`,
      )
      return
    }
    ctx.logger?.error?.(`[dsh-wire-sanitizer] failed to start proxy: ${err?.message || String(err)}`)
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      if (proxyInstance) return proxyInstance.close()
      return startPromise
    })
  }
}

export { createWireSanitizerProxy, startWireSanitizerProxyWithRetry } from './lib/proxy.js'
export {
  detectProtocol,
  emptyStats,
  readLive,
  rewriteAnthropicBody,
  rewriteOpenAiBody,
  rewriteRequestBody,
} from './lib/rewrite.js'
