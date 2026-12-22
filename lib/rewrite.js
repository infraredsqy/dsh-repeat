/**
 * Pure JSON wire-body rewriting helpers for @local/dsh-wire-sanitizer.
 *
 * Transforms outgoing Anthropic Messages and OpenAI Chat Completions request
 * bodies so historical assistant tool-call turns contain only tool calls
 * (no thinking/redacted_thinking/text), and optionally normalizes historical
 * `has-text` `turn_continue` reminders back into plain `assistant[text] +
 * user[reminder]` pairs.
 *
 * Never mutates the caller's input objects or emits message contents in stats.
 */

const TURN_CONTINUE_TOOL = 'turn_continue'
const OPENAI_REASONING_FIELDS = [
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  'reasoning_opaque',
]

export function readLive(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const current = value.get()
    return current === undefined || current === null ? fallback : current
  }
  return value === undefined || value === null ? fallback : value
}

export function emptyStats() {
  return {
    toolCallTurns: 0,
    rewrittenTurns: 0,
    strippedThinkingBlocks: 0,
    strippedTextBlocks: 0,
    strippedBytes: 0,
    normalizedTurnContinue: 0,
    migratedCacheControl: 0,
    droppedCacheControl: 0,
  }
}

export function detectProtocol(urlPath) {
  if (typeof urlPath !== 'string') return null
  const pathname = urlPath.split('?')[0].replace(/\/+$/, '')
  if (pathname.endsWith('/messages')) return 'anthropic'
  if (pathname.endsWith('/chat/completions')) return 'openai'
  return null
}

function byteSize(value) {
  if (typeof value === 'string') return Buffer.byteLength(value)
  if (value === undefined || value === null) return 0
  return Buffer.byteLength(JSON.stringify(value))
}

function isNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function hasAnthropicVisibleText(content) {
  return content.some((b) => b?.type === 'text' && isNonEmptyText(b.text))
}

function anthropicToolResultToBlocks(resultBlock) {
  const cc = resultBlock.cache_control
  const content = resultBlock.content
  let blocks
  if (typeof content === 'string') {
    blocks = content.length > 0 ? [{ type: 'text', text: content }] : [{ type: 'text', text: '(empty)' }]
  } else if (Array.isArray(content) && content.length > 0) {
    blocks = content.map((part) => (part && typeof part === 'object' ? { ...part } : { type: 'text', text: String(part) }))
  } else {
    blocks = [{ type: 'text', text: '(empty)' }]
  }
  if (cc !== undefined && !blocks.some((b) => b.cache_control !== undefined)) {
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: cc }
  }
  return blocks
}

function mergeAnthropicUserContent(a, b) {
  const toBlocks = (c) => {
    if (typeof c === 'string') return c.length > 0 ? [{ type: 'text', text: c }] : []
    if (Array.isArray(c)) return c
    return []
  }
  return [...toBlocks(a), ...toBlocks(b)]
}

/**
 * Rewrite an Anthropic Messages request body.
 * Returns `{ body, changed, stats }`.
 */
export function rewriteAnthropicBody(body, opts = {}) {
  const stats = emptyStats()
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return { body, changed: false, stats }
  }
  const stripThinking = opts.stripThinking !== false
  const stripTextWithTools = opts.stripTextWithTools !== false
  const normalizeTurnContinue = opts.normalizeTurnContinue !== false

  const src = body.messages
  const out = []
  let changed = false

  for (let i = 0; i < src.length; i++) {
    const msg = src[i]
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) {
      out.push(msg)
      continue
    }

    const toolUses = msg.content.filter((b) => b?.type === 'tool_use')
    if (toolUses.length === 0) {
      out.push(msg)
      continue
    }

    // Step 1: normalize sole `has-text` `turn_continue` pair into
    // `assistant[text] + user[reminder]`, merging adjacent user messages.
    if (
      normalizeTurnContinue
      && toolUses.length === 1
      && toolUses[0].name === TURN_CONTINUE_TOOL
      && hasAnthropicVisibleText(msg.content)
    ) {
      const next = src[i + 1]
      const tcId = toolUses[0].id
      if (next && next.role === 'user' && Array.isArray(next.content)) {
        const resultBlocks = next.content.filter((b) => b?.type === 'tool_result')
        const matching = resultBlocks.filter((b) => b.tool_use_id === tcId)
        if (resultBlocks.length === 1 && matching.length === 1) {
          const keptAssistant = msg.content.filter((b) => {
            if (b?.type === 'tool_use') return false
            if (stripThinking && (b?.type === 'thinking' || b?.type === 'redacted_thinking')) {
              stats.strippedThinkingBlocks++
              stats.strippedBytes += byteSize(b.thinking ?? b.data ?? '')
              return false
            }
            return true
          })
          const assistantOut = { ...msg, content: keptAssistant }
          out.push(assistantOut)

          const userBlocks = []
          for (const b of next.content) {
            if (b === matching[0]) {
              userBlocks.push(...anthropicToolResultToBlocks(b))
            } else {
              userBlocks.push(b)
            }
          }

          let consumed = 1
          let mergedContent = userBlocks
          while (src[i + consumed + 1] && src[i + consumed + 1].role === 'user') {
            consumed++
            mergedContent = mergeAnthropicUserContent(mergedContent, src[i + consumed].content)
          }
          out.push({ ...next, content: mergedContent })
          i += consumed
          changed = true
          stats.normalizedTurnContinue++
          continue
        }
      }
    }

    // Step 2: strip thinking / text from historical assistant messages with tool_use.
    stats.toolCallTurns++
    let droppedCC
    let turnChanged = false
    const kept = []
    for (const block of msg.content) {
      const type = block?.type
      if (type === 'tool_use') {
        kept.push(block)
        continue
      }
      if (stripThinking && (type === 'thinking' || type === 'redacted_thinking')) {
        if (block.cache_control !== undefined) droppedCC = block.cache_control
        stats.strippedThinkingBlocks++
        stats.strippedBytes += byteSize(block.thinking ?? block.data ?? '')
        turnChanged = true
        continue
      }
      if (stripTextWithTools && type === 'text') {
        if (block.cache_control !== undefined) droppedCC = block.cache_control
        stats.strippedTextBlocks++
        stats.strippedBytes += byteSize(block.text ?? '')
        turnChanged = true
        continue
      }
      kept.push(block)
    }

    if (turnChanged && kept.length > 0) {
      if (droppedCC !== undefined && !kept.some((b) => b.cache_control !== undefined)) {
        const lastIdx = kept.length - 1
        kept[lastIdx] = { ...kept[lastIdx], cache_control: droppedCC }
        stats.migratedCacheControl++
      }
      out.push({ ...msg, content: kept })
      changed = true
      stats.rewrittenTurns++
    } else {
      out.push(msg)
    }
  }

  return {
    body: changed ? { ...body, messages: out } : body,
    changed,
    stats,
  }
}

function extractOpenAiText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
  }
  return ''
}

function contentHasCacheControl(content) {
  return Array.isArray(content) && content.some((part) => part && typeof part === 'object' && part.cache_control !== undefined)
}

function mergeOpenAiUserContent(a, b) {
  if (typeof a === 'string' && typeof b === 'string') {
    if (!a) return b
    if (!b) return a
    return `${a}\n\n${b}`
  }
  const toParts = (c) => {
    if (Array.isArray(c)) return c
    if (typeof c === 'string' && c.length > 0) return [{ type: 'text', text: c }]
    return []
  }
  return [...toParts(a), ...toParts(b)]
}

/**
 * Rewrite an OpenAI Chat Completions request body.
 * Returns `{ body, changed, stats }`.
 */
export function rewriteOpenAiBody(body, opts = {}) {
  const stats = emptyStats()
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return { body, changed: false, stats }
  }
  const stripThinking = opts.stripThinking !== false
  const stripTextWithTools = opts.stripTextWithTools !== false
  const normalizeTurnContinue = opts.normalizeTurnContinue !== false
  const emptyContent = opts.emptyOpenAiContent === 'empty' ? '' : null
  const emptyReasoningContent = opts.emptyReasoningContent === true

  const src = body.messages
  const out = []
  let changed = false

  for (let i = 0; i < src.length; i++) {
    const msg = src[i]
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      out.push(msg)
      continue
    }

    // Step 1: normalize sole `has-text` `turn_continue` pair into
    // `assistant[text] + user[reminder]`, merging adjacent user messages.
    if (
      normalizeTurnContinue
      && msg.tool_calls.length === 1
      && msg.tool_calls[0]?.function?.name === TURN_CONTINUE_TOOL
    ) {
      const text = extractOpenAiText(msg.content)
      const next = src[i + 1]
      const tcId = msg.tool_calls[0].id
      if (isNonEmptyText(text) && next && next.role === 'tool' && next.tool_call_id === tcId) {
        const assistantOut = { ...msg, content: text }
        delete assistantOut.tool_calls
        if (stripThinking) {
          for (const field of OPENAI_REASONING_FIELDS) {
            if (assistantOut[field] !== undefined) {
              stats.strippedThinkingBlocks++
              stats.strippedBytes += byteSize(assistantOut[field])
              delete assistantOut[field]
            }
          }
          if (emptyReasoningContent) assistantOut.reasoning_content = ''
        }
        out.push(assistantOut)

        const { tool_call_id: _id, name: _name, ...restTool } = next
        let mergedContent = restTool.content
        let consumed = 1
        while (src[i + consumed + 1] && src[i + consumed + 1].role === 'user') {
          consumed++
          mergedContent = mergeOpenAiUserContent(mergedContent, src[i + consumed].content)
        }
        out.push({ ...restTool, role: 'user', content: mergedContent })
        i += consumed
        changed = true
        stats.normalizedTurnContinue++
        continue
      }
    }

    // Step 2: strip reasoning fields / content from historical assistant messages with tool_calls.
    stats.toolCallTurns++
    let turnChanged = false
    const cloned = { ...msg }

    if (stripThinking) {
      for (const field of OPENAI_REASONING_FIELDS) {
        if (cloned[field] !== undefined) {
          if (field === 'reasoning_content' && emptyReasoningContent && cloned[field] === '') {
            continue
          }
          stats.strippedThinkingBlocks++
          stats.strippedBytes += byteSize(cloned[field])
          delete cloned[field]
          turnChanged = true
        }
      }
      if (emptyReasoningContent && cloned.reasoning_content !== '') {
        cloned.reasoning_content = ''
        turnChanged = true
      }
    }

    if (stripTextWithTools) {
      const hasContent = cloned.content !== null
        && cloned.content !== undefined
        && !(typeof cloned.content === 'string' && cloned.content.length === 0)
        && !(Array.isArray(cloned.content) && cloned.content.length === 0)
      if (hasContent || cloned.content !== emptyContent) {
        if (hasContent) {
          if (contentHasCacheControl(cloned.content)) stats.droppedCacheControl++
          stats.strippedTextBlocks++
          stats.strippedBytes += byteSize(cloned.content)
        }
        cloned.content = emptyContent
        turnChanged = true
      }
    }

    if (turnChanged) {
      out.push(cloned)
      changed = true
      stats.rewrittenTurns++
    } else {
      out.push(msg)
    }
  }

  return {
    body: changed ? { ...body, messages: out } : body,
    changed,
    stats,
  }
}

export function rewriteRequestBody(urlPath, body, opts = {}) {
  const protocol = detectProtocol(urlPath)
  if (protocol === 'anthropic') return { protocol, ...rewriteAnthropicBody(body, opts) }
  if (protocol === 'openai') return { protocol, ...rewriteOpenAiBody(body, opts) }
  return { protocol: null, body, changed: false, stats: emptyStats() }
}
