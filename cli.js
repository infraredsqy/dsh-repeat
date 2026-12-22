#!/usr/bin/env node
/**
 * Standalone CLI launcher for @local/dsh-wire-sanitizer.
 *
 * Usage:
 *   node cli.js --upstream https://gateway.example.com --port 18789
 */

import { createWireSanitizerProxy } from './lib/proxy.js'

function parseArgs(argv) {
  const opts = {
    upstream: process.env.DWS_UPSTREAM || '',
    host: process.env.DWS_HOST || '127.0.0.1',
    port: Number(process.env.DWS_PORT || 18789),
    stripThinking: true,
    stripTextWithTools: true,
    normalizeTurnContinue: true,
    emptyOpenAiContent: 'null',
    emptyReasoningContent: false,
    quiet: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--upstream': opts.upstream = argv[++i] || ''; break
      case '--host': opts.host = argv[++i] || '127.0.0.1'; break
      case '--port': opts.port = Number(argv[++i]); break
      case '--no-strip-thinking': opts.stripThinking = false; break
      case '--no-strip-text': opts.stripTextWithTools = false; break
      case '--no-normalize-turn-continue': opts.normalizeTurnContinue = false; break
      case '--empty-openai-content': opts.emptyOpenAiContent = argv[++i] === 'empty' ? 'empty' : 'null'; break
      case '--empty-reasoning-content': opts.emptyReasoningContent = true; break
      case '--quiet': opts.quiet = true; break
      case '--help':
      case '-h':
        console.log([
          'dsh-wire-sanitizer — local transparent wire-sanitizing HTTP proxy',
          '',
          'Options:',
          '  --upstream <url>               Real upstream gateway URL (or DWS_UPSTREAM)',
          '  --host <host>                  Bind host (default: 127.0.0.1)',
          '  --port <port>                  Listen port (default: 18789, 0 = ephemeral)',
          '  --no-strip-thinking            Keep thinking / reasoning blocks on tool-call turns',
          '  --no-strip-text                Keep text / content on tool-call turns',
          '  --no-normalize-turn-continue   Do not rewrite historical has-text turn_continue pairs',
          '  --empty-openai-content <mode>  null (default) | empty',
          '  --empty-reasoning-content      Send reasoning_content: "" on OpenAI tool_calls turns',
          '  --quiet                        Suppress per-request summary logs',
        ].join('\n'))
        process.exit(0)
        break
      default:
        console.error(`Unknown argument: ${arg}`)
        process.exit(2)
    }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
if (!opts.upstream) {
  console.error('Error: --upstream <url> (or DWS_UPSTREAM) is required.')
  process.exit(2)
}

const proxy = await createWireSanitizerProxy({
  upstream: opts.upstream,
  host: opts.host,
  port: opts.port,
  rewriteOptions: {
    stripThinking: opts.stripThinking,
    stripTextWithTools: opts.stripTextWithTools,
    normalizeTurnContinue: opts.normalizeTurnContinue,
    emptyOpenAiContent: opts.emptyOpenAiContent,
    emptyReasoningContent: opts.emptyReasoningContent,
  },
  onStats: (info) => {
    if (opts.quiet) return
    const s = info.stats
    console.log(
      `[dws] ${info.protocol} ${info.path} changed=${info.changed} `
      + `turns=${s.rewrittenTurns}/${s.toolCallTurns} `
      + `stripped(thinking=${s.strippedThinkingBlocks},text=${s.strippedTextBlocks},${s.strippedBytes}B) `
      + `normTC=${s.normalizedTurnContinue} `
      + `bytes=${info.requestBytes}->${info.rewrittenBytes}`,
    )
  },
  onError: (err) => {
    console.error(`[dws] error: ${err?.message || String(err)}`)
  },
})

console.log(`[dws] listening at ${proxy.url} -> ${proxy.upstream} (health: ${proxy.url}/__dws/health)`)

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  await proxy.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
