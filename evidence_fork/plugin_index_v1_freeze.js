/**
 * tool-ledger-guard — per-agent tool-call ledger with same-signature replay,
 * mutation fingerprints, user-card idempotency, destructive-command
 * near-duplicate annotation, and an escalated re-anchor notice.
 *
 * WHY THIS EXISTS (see dsh_repeat/PHENOMENON.md):
 * Upstream jitter can make a model re-issue a tool call whose result it never
 * saw ("executed but the model doesn't know"). The shipped repeat-tool-reminder
 * only warns at thresholds [3,5,8] and never replays. This plugin:
 *   P1a  replays the cached canonical outcome from the 2nd (configurable)
 *        CONSECUTIVE same-signature call without re-executing the tool body;
 *   P1b  appends an on-disk fingerprint (md5/bytes/lines) to mutating tool
 *        results so a lost result becomes detectable on the next read;
 *   P3   suppresses a second ask_user_question card while one is pending;
 *   §6   annotates near-duplicate destructive shell commands (variant-replay
 *        guard, annotate-first; `deny` mode is opt-in);
 *   P0*  escalates to an explicit re-anchor notice when repeats continue even
 *        though results were replayed — the signature of results being lost
 *        between harness and model.
 * Pairing guarantees for dangling tool_use (crash/fork/step-failure) are
 * NATIVE to DSH via @deepseek-ai/dsh-session repair (ToolCallRecovery,
 * interruptedTurnClosers, buildForkSeed) — this plugin does not duplicate them.
 *
 * All integration goes through public waterfall seams (`tools/pre-execute`,
 * `tools/execute` around-dispatch, `tools/post-execute`, `tools/result`) and
 * `agent/pre-step` — exactly the seams used by the shipped
 * dsh-repeat-tool-reminder and dsh-tool-call-timeout-policy plugins. There is
 * NO patched harness source; the plugin survives DSH upgrades unchanged.
 *
 * @module @local/tool-ledger-guard
 */

import { createHash } from 'node:crypto'
import { statSync, readFileSync } from 'node:fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

export const name = 'tool-ledger-guard'

/** Cordis service dependencies. */
export const inject = ['tools']

/**
 * Plugin config. Every field has a safe default; the patch row may override.
 * The schema validates the row's config at activation.
 */
export const Config = z.object({
  /** Replay from the Nth consecutive same-signature call. Minimum 2. */
  replayAfter: z.number().default(2),
  /** 'all' replays every tracked tool; 'mutating' only shell/fs mutators; 'off' records only. */
  replayMode: z.string().default('all'),
  /** Wildcard tool-name patterns eligible for replay tracking. */
  replayInclude: z.array(z.string()).default(['*']),
  /**
   * Tools excluded from replay. Polling/control tools MUST stay here:
   * repeating them is legitimate waiting, and a cached answer would freeze
   * the loop (wait_agent, job_output, ...). ask_user_question is excluded
   * per P3 semantics: only the PENDING window is deduplicated; a fresh ask
   * after the previous one was answered must genuinely re-ask.
   */
  replayExclude: z.array(z.string()).default([
    'wait_agent', 'job_output', 'job_list', 'job_kill',
    'terminal_read', 'terminal_send', 'terminal_signal',
    'user_terminal_read', 'ask_user_question',
  ]),
  /** Wildcard tool-name patterns that get an on-disk fingerprint appended. */
  fingerprintTools: z.array(z.string()).default([
    'write', 'edit', 'str_replace_editor', 'apply_patch',
  ]),
  /** Argument names inspected (in order) to find a call's primary file target. */
  fingerprintTargetArgs: z.array(z.string()).default(['file_path', 'path']),
  /** Tools whose user-visible card must never be double-issued while pending. */
  cardTools: z.array(z.string()).default(['ask_user_question']),
  /** 'any' suppresses any new card while one is pending; 'same-signature' only identical ones. */
  cardPendingPolicy: z.string().default('any'),
  /**
   * Consecutive REPLAYS (not raw repeats) that trigger the re-anchor notice.
   * Raw repeat counting is deliberately NOT used: a model legitimately
   * re-reading a file that an external process keeps changing must not be
   * nagged. Minimum 3.
   */
  reanchorAfter: z.number().default(4),
  /** Maximum chars of canonical arguments echoed in notices. */
  argumentsPreviewChars: z.number().default(300),
  /**
   * Destructive near-duplicate guard mode:
   * 'annotate' (default) lets the call run but stamps a warning into the result;
   * 'deny' refuses a near-duplicate destructive command inside the window;
   * 'off' disables the guard.
   */
  destructiveGuard: z.string().default('annotate'),
  /** Regex-source strings classifying a shell command as destructive. */
  destructivePatterns: z.array(z.string()).default([
    '\\brm\\s+(-[a-zA-Z]+\\s+)*-[a-zA-Z]*[rR]',
    '\\bmv\\s+[^|;&]*(/dev/|\\s/)\\s*$',
    '\\bgit\\s+push\\s+.*--force',
    '\\bgit\\s+reset\\s+--hard',
    '\\bdd\\s+if=',
    '\\bmkfs',
    '\\bchmod\\s+-R\\s+777\\s+/',
    '\\bshred\\s',
    '\\b(diskutil|format)\\s+',
    '\\bDROP\\s+(TABLE|DATABASE|SCHEMA)\\b',
    '\\bTRUNCATE\\s+TABLE\\b',
    '\\b(shutdown|reboot|halt|poweroff)\\b',
  ]),
  /** Dice-coefficient token-bigram similarity threshold for the guard. */
  destructiveSimilarity: z.number().default(0.82),
  /** Window (ms) in which a previous destructive command is considered recent. */
  destructiveWindowMs: z.number().default(300000),
  /** Per-agent ledger entries retained (LRU eviction beyond this). */
  ledgerSize: z.number().default(256),
})

// ---------------------------------------------------------------------------
// Pure helpers (exported for the regression tests)
// ---------------------------------------------------------------------------

/** Deep key-sort of a parsed-JSON value so property order never splits signatures. */
export function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key])
    return sorted
  }
  return value
}

/** Canonical string form of a call's arguments: deep key-sort, then stringify. */
export function canonicalizeArguments(argumentsValue) {
  return JSON.stringify(sortJsonValue(argumentsValue))
}

/** One call's ledger signature: [toolName, canonicalArguments]. */
export function signatureKey(toolName, argumentsValue) {
  return JSON.stringify([toolName, canonicalizeArguments(argumentsValue)])
}

/** Compile one `*`-wildcard pattern to an anchored RegExp. */
export function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/** First string-valued argument among `names` — the call's primary file target. */
export function extractTargetPath(args, names) {
  if (args === null || typeof args !== 'object') return undefined
  for (const key of names) {
    const value = args[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** Synchronous on-disk fingerprint; absence is itself a comparable fingerprint. */
export function fingerprintFileSync(path) {
  try {
    const st = statSync(path)
    if (!st.isFile()) return JSON.stringify({ exists: false, kind: 'special' })
    const md5 = st.size > 8 * 1024 * 1024
      ? 'too-large'
      : createHash('md5').update(readFileSync(path)).digest('hex')
    return JSON.stringify({ exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs), md5 })
  } catch {
    return JSON.stringify({ exists: false })
  }
}

/** Human-readable fingerprint line appended to mutating tool results. */
export function fingerprintLine(path) {
  try {
    const st = statSync(path)
    if (st.size > 8 * 1024 * 1024) {
      return `[fingerprint] ${path} | md5: too-large(>8MiB) | bytes: ${st.size}`
    }
    const text = readFileSync(path).toString('utf8')
    const md5 = createHash('md5').update(text).digest('hex')
    const lines = text.length === 0 ? 0 : (text.match(/\n/g) ?? []).length + (text.endsWith('\n') ? 0 : 1)
    return `[fingerprint] ${path} | md5: ${md5} | bytes: ${st.size} | lines: ${lines}`
  } catch {
    return undefined
  }
}

/**
 * Dice coefficient over whitespace-token bigrams of normalized commands.
 * 1.0 = same token stream; low values = materially different commands.
 */
export function commandSimilarity(a, b) {
  const grams = (text) => {
    const tokens = text.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return []
    if (tokens.length === 1) return [tokens[0]]
    const out = []
    for (let i = 0; i < tokens.length - 1; i++) out.push(`${tokens[i]} ${tokens[i + 1]}`)
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  if (ga.length === 0 || gb.length === 0) return 0
  const counts = new Map()
  for (const g of ga) counts.set(g, (counts.get(g) ?? 0) + 1)
  let overlap = 0
  for (const g of gb) {
    const c = counts.get(g) ?? 0
    if (c > 0) {
      overlap++
      counts.set(g, c - 1)
    }
  }
  return (2 * overlap) / (ga.length + gb.length)
}

/** Normalize a shell command for comparison: lowercase, collapse space, strip quotes. */
export function normalizeCommand(command) {
  return String(command)
    .toLowerCase()
    .replace(/["'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Preview head of canonical arguments for notices. */
export function previewArguments(canonical, cap) {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

// ---------------------------------------------------------------------------
// Internal state factory (exported for tests / future diagnostics tooling)
// ---------------------------------------------------------------------------

/** All per-process guard state, keyed by live Agent objects. */
export function createGuardState() {
  return {
    /** Agent -> { key, count, replayStreak } — reminder-style chain + replay-only streak. */
    chains: new WeakMap(),
    /** Agent -> Map(signatureKey -> ledger entry). */
    ledgers: new WeakMap(),
    /** Agent -> pending card { tool, key, callId, atIso } while a card awaits the user. */
    pendingCards: new WeakMap(),
    /** Agent -> [{ at, norm, callId }] recent destructive dispatches. */
    destructive: new WeakMap(),
    /** ToolExecution objects whose outcome was served from the ledger. */
    replayed: new WeakSet(),
    /** exec -> prior destructive dispatch, for the post-execute annotation stamp. */
    annotateDestructive: new WeakMap(),
    /** Global recent-activity ring for diagnostics (not model-facing). */
    activity: [],
  }
}

/** Tools considered shell-executors for the destructive guard. */
const SHELL_TOOLS = new Set(['bash', 'pwsh'])

function matchAny(patterns, value) {
  return patterns.some(regexp => regexp.test(value))
}

function modeAllowsReplay(mode, toolName, mutatingPatterns) {
  if (mode === 'off') return false
  if (mode === 'mutating') return matchAny(mutatingPatterns, toolName)
  return true
}

// ---------------------------------------------------------------------------
// Plugin apply — the entire harness glue (five ctx.on registrations)
// ---------------------------------------------------------------------------

/** The replay banner prepended to a cached result's content. */
function replayBanner(entry, nowIso) {
  return [
    '[tool-ledger-guard] replayed: NOT re-executed.',
    `This exact call already ran at ${entry.firstAtIso} (call ${entry.firstCallId});`,
    'the outcome below is the cached result of that execution.',
    'If you cannot see earlier results in your context, results may be lost',
    'between harness and model — re-verify on-disk state (bash: stat / md5sum)',
    'before drawing conclusions; do not blind-repeat.',
    `first_executed_at: ${entry.firstAtIso} | original_call_id: ${entry.firstCallId} | replayed_at: ${nowIso}`,
  ].join(' ')
}

/** The escalated re-anchor notice for repeats that persist across replays. */
function reanchorNotice(toolName, count, canonical, cap) {
  return createUserMessage({
    content: [{ type: 'text', text: [
      `[re-anchor] tool-ledger-guard: this is identical call #${count} to "${toolName}"`,
      `(arguments: ${previewArguments(canonical, cap)}).`,
      'Every previous outcome was replayed from the ledger, yet you keep repeating the call.',
      'This is the signature of tool results not reaching your context (upstream delivery loss).',
      'Stop repeating this call. Re-verify the actual state through a DIFFERENT tool',
      '(bash: stat / md5sum / tail), or change arguments materially, or ask the user.',
    ].join(' ') }],
    source: { kind: 'tool-ledger-guard', form: 'notice', summary: `re-anchor ${toolName} × ${count}` },
  })
}

const cardDenyReason = (tool, pending) => [
  `a ${tool} card is already awaiting the user's response`,
  `(issued ${pending.atIso}, call ${pending.callId}). Do not re-issue: duplicate cards`,
  'double-prompt the user. Wait for the pending card\'s result, or ask a materially',
  'different question if that is genuinely a new question.',
].join(' ')

/**
 * Install the guard. `config` arrives schemastery-validated (defaults applied)
 * per the loader contract; validation below still fails loud on bad rows.
 * @param ctx - plugin context; listeners are disposed with it.
 * @param config - validated {@link Config}.
 */
export function apply(ctx, config) {
  const cfg = config ?? {}
  const replayAfter = Number(cfg.replayAfter ?? 2)
  const replayMode = String(cfg.replayMode ?? 'all')
  const fingerprintTools = StringArray(cfg.fingerprintTools, ['write', 'edit', 'str_replace_editor', 'apply_patch'])
  const fingerprintTargetArgs = StringArray(cfg.fingerprintTargetArgs, ['file_path', 'path'])
  const cardTools = StringArray(cfg.cardTools, ['ask_user_question'])
  const cardPendingPolicy = String(cfg.cardPendingPolicy ?? 'any')
  const reanchorAfter = Number(cfg.reanchorAfter ?? 4)
  const argumentsPreviewChars = Number(cfg.argumentsPreviewChars ?? 300)
  const destructiveGuard = String(cfg.destructiveGuard ?? 'annotate')
  const destructivePatterns = PatternArray(cfg.destructivePatterns, [
    '\\brm\\s+(-[a-zA-Z]+\\s+)*-[a-zA-Z]*[rR]',
    '\\bmv\\s+[^|;&]*(/dev/|\\s/)\\s*$',
    '\\bgit\\s+push\\s+.*--force',
    '\\bgit\\s+reset\\s+--hard',
    '\\bdd\\s+if=',
    '\\bmkfs',
    '\\bchmod\\s+-R\\s+777\\s+/',
    '\\bshred\\s',
    '\\b(diskutil|format)\\s+',
    '\\bDROP\\s+(TABLE|DATABASE|SCHEMA)\\b',
    '\\bTRUNCATE\\s+TABLE\\b',
    '\\b(shutdown|reboot|halt|poweroff)\\b',
  ])
  const destructiveSimilarity = Number(cfg.destructiveSimilarity ?? 0.82)
  const destructiveWindowMs = Number(cfg.destructiveWindowMs ?? 300000)
  const ledgerSize = Number(cfg.ledgerSize ?? 256)

  // Fail-loud validation (mirrors repeat-tool-reminder's contract).
  if (!Number.isInteger(replayAfter) || replayAfter < 2) {
    throw new Error(`tool-ledger-guard: invalid replayAfter ${replayAfter} — must be an integer >= 2`)
  }
  if (!['all', 'mutating', 'off'].includes(replayMode)) {
    throw new Error(`tool-ledger-guard: invalid replayMode "${replayMode}" — must be all | mutating | off`)
  }
  if (!['any', 'same-signature'].includes(cardPendingPolicy)) {
    throw new Error(`tool-ledger-guard: invalid cardPendingPolicy "${cardPendingPolicy}" — must be any | same-signature`)
  }
  if (!Number.isInteger(reanchorAfter) || reanchorAfter < 3) {
    throw new Error(`tool-ledger-guard: invalid reanchorAfter ${reanchorAfter} — must be an integer >= 3`)
  }
  if (!['off', 'annotate', 'deny'].includes(destructiveGuard)) {
    throw new Error(`tool-ledger-guard: invalid destructiveGuard "${destructiveGuard}" — must be off | annotate | deny`)
  }
  if (!Number.isFinite(destructiveSimilarity) || destructiveSimilarity < 0.5 || destructiveSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid destructiveSimilarity ${destructiveSimilarity} — must be within 0.5..1`)
  }
  if (!Number.isInteger(argumentsPreviewChars) || argumentsPreviewChars < 1) {
    throw new Error(`tool-ledger-guard: invalid argumentsPreviewChars ${argumentsPreviewChars} — must be an integer >= 1`)
  }
  if (!Number.isInteger(ledgerSize) || ledgerSize < 1) {
    throw new Error(`tool-ledger-guard: invalid ledgerSize ${ledgerSize} — must be an integer >= 1`)
  }

  const replayIncludePatterns = WildcardArray(cfg.replayInclude, ['*'])
  const replayExcludePatterns = WildcardArray(cfg.replayExclude, [
    'wait_agent', 'job_output', 'job_list', 'job_kill',
    'terminal_read', 'terminal_send', 'terminal_signal',
    'user_terminal_read', 'ask_user_question',
  ])
  const fingerprintPatterns = WildcardArray(fingerprintTools, null)
  const cardPatterns = WildcardArray(cardTools, null)
  const mutatingPatterns = WildcardArray(['bash', 'pwsh', ...fingerprintTools], null)

  const state = createGuardState()

  const log = (level, message) => {
    try {
      ctx.logger?.[level]?.(`[tool-ledger-guard] ${message}`)
    } catch {
      /* logging must never break the guarded call */
    }
  }

  const tracked = (toolName) =>
    matchAny(replayIncludePatterns, toolName) && !matchAny(replayExcludePatterns, toolName)
  const isCardTool = (toolName) => matchAny(cardPatterns, toolName)
  const isFingerprintTool = (toolName) => matchAny(fingerprintPatterns, toolName)
  const isDestructiveText = (norm) => destructivePatterns.some(regexp => regexp.test(norm))

  function ledgerFor(agent) {
    let map = state.ledgers.get(agent)
    if (map === undefined) {
      map = new Map()
      state.ledgers.set(agent, map)
    }
    return map
  }

  /**
   * Resolve a call's file target the way the file tools will see it:
   * absolute paths pass through; relative paths resolve against the agent's
   * session working directory (WorkingDirectoryService.get), falling back to
   * process.cwd(). Undefined when the service lookup fails — fingerprinting
   * degrades instead of throwing.
   */
  function resolveTargetPath(exec) {
    const raw = extractTargetPath(exec.arguments, fingerprintTargetArgs)
    if (raw === undefined) return undefined
    if (raw.startsWith('/')) return raw
    try {
      const agent = exec.agent
      const dir = ctx.workingDirectory !== undefined && agent?.session !== undefined
        ? ctx.workingDirectory.get(agent.session)
        : process.cwd()
      return `${dir.replace(/\/$/, '')}/${raw}`
    } catch {
      return undefined
    }
  }

  /** Record one fresh outcome in the agent's ledger (LRU-bounded). */
  function recordOutcome(exec, key, finalResult, nowIso) {
    const map = ledgerFor(exec.agent)
    const targetPath = resolveTargetPath(exec)
    const entry = {
      key,
      tool: exec.name,
      firstCallId: exec.callId,
      firstAtIso: nowIso,
      lastAtIso: nowIso,
      execCount: 1,
      targetPath,
      fingerprint: targetPath === undefined ? undefined : fingerprintFileSync(targetPath),
      isError: finalResult.isError === true,
      value: finalResult.isError ? undefined : finalResult.value,
      content: finalResult.isError ? finalResult.content : undefined,
      error: finalResult.isError
        ? (finalResult.error ?? { message: 'blocked by policy' })
        : undefined,
      meta: finalResult.meta,
    }
    map.delete(key) // refresh LRU recency
    map.set(key, entry)
    while (map.size > ledgerSize) map.delete(map.keys().next().value)
    return entry
  }

  function noteActivity(record) {
    state.activity.push({ at: new Date().toISOString(), ...record })
    if (state.activity.length > 512) state.activity.splice(0, state.activity.length - 512)
  }

  // -- Seam 1 of 5: tools/pre-execute --------------------------------------
  // Delegate first (permission/ask/guard semantics of other listeners are
  // preserved), then deny on top of a downstream allow — the same
  // observe-and-enrich pattern repeat-tool-reminder uses on post-execute.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const downstream = await next()
    if (downstream.kind !== 'allow') return downstream
    if (exec.agent === undefined) return downstream
    const nowIso = new Date().toISOString()

    // P3: a pending user-facing card must not be double-issued.
    if (isCardTool(exec.name)) {
      const pending = state.pendingCards.get(exec.agent)
      if (pending !== undefined
        && (cardPendingPolicy === 'any' || pending.key === signatureKey(exec.name, exec.arguments))) {
        log('info', `card suppressed for ${exec.name} (${exec.callId}): pending ${pending.callId}`)
        return {
          kind: 'deny',
          reason: cardDenyReason(pending.tool, pending),
          info: { name: 'ToolLedgerGuardError', code: 'CARD_ALREADY_PENDING' },
        }
      }
    }

    // Destructive near-duplicate guard (shell tools only).
    if (destructiveGuard !== 'off' && SHELL_TOOLS.has(exec.name)) {
      const command = exec.arguments !== null && typeof exec.arguments === 'object'
        ? exec.arguments.command
        : undefined
      if (typeof command === 'string' && command.length > 0) {
        const norm = normalizeCommand(command)
        if (isDestructiveText(norm)) {
          const recent = state.destructive.get(exec.agent) ?? []
          const now = Date.now()
          const hit = recent.find(prior => now - prior.at <= destructiveWindowMs
            && commandSimilarity(prior.norm, norm) >= destructiveSimilarity)
          if (hit !== undefined && destructiveGuard === 'deny') {
            log('warn', `destructive near-duplicate DENIED (${exec.callId}) vs ${hit.callId}`)
            return {
              kind: 'deny',
              reason: [
                `near-duplicate destructive command was executed ${Math.round((now - hit.at) / 1000)}s ago`,
                `(call ${hit.callId}): "${previewArguments(hit.norm, argumentsPreviewChars)}".`,
                'Variant replay of a destructive operation is suspected. If this repetition is',
                'intentional, restate the command with an explicit difference (distinct target path,',
                'or a preceding verification such as ls/stat of the target).',
              ].join(' '),
              info: { name: 'ToolLedgerGuardError', code: 'DESTRUCTIVE_NEAR_DUPLICATE' },
            }
          }
          if (hit !== undefined) {
            // annotate mode: stamp the warning onto the result post-execute.
            state.annotateDestructive.set(exec, hit)
          }
        }
      }
    }
    return downstream
  })

  // -- Seam 2 of 5: tools/execute (around dispatch) ------------------------
  // The replay path: return WITHOUT calling next() so the tool body never
  // runs; the pipeline re-renders the cached canonical value via the tool's
  // own output.render (normalizeDispatchResult), so content stays faithful.
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.agent === undefined) return next()
    const nowIso = new Date().toISOString()
    const key = signatureKey(exec.name, exec.arguments)

    // Chain accounting (reminder semantics): consecutive same-signature calls.
    const chain = state.chains.get(exec.agent)
    const count = chain !== undefined && chain.key === key ? chain.count + 1 : 1
    const replayStreak = chain !== undefined && chain.key === key ? chain.replayStreak : 0

    // Pending-card and destructive bookkeeping apply to REAL dispatches only,
    // so decide replay eligibility first.
    const map = ledgerFor(exec.agent)
    const entry = map.get(key)
    const canReplay = tracked(exec.name)
      && count >= replayAfter
      && modeAllowsReplay(replayMode, exec.name, mutatingPatterns)
      && entry !== undefined
      && freshnessOk(entry)

    if (canReplay) {
      entry.execCount += 1
      entry.lastAtIso = nowIso
      state.replayed.add(exec)
      state.chains.set(exec.agent, { key, count, replayStreak: replayStreak + 1 })
      noteActivity({ agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId, replayed: true, count })
      log('info', `replay ${exec.name} (${exec.callId}) count=${count} original=${entry.firstCallId}`)
      if (entry.isError) {
        return {
          isError: true,
          error: entry.error,
          content: entry.content,
          ...(entry.meta !== undefined ? { meta: entry.meta } : {}),
        }
      }
      // Success replay: hand back only the canonical value; the pipeline
      // re-validates and re-renders it through the tool's own output contract.
      return { isError: false, value: entry.value }
    }

    // Fresh dispatch path.
    state.chains.set(exec.agent, { key, count, replayStreak: 0 })

    // A user-facing card is issued exactly when the tool body is about to run.
    if (isCardTool(exec.name)) {
      state.pendingCards.set(exec.agent, { tool: exec.name, key, callId: exec.callId, atIso: nowIso })
    }

    // Destructive dispatch bookkeeping for the near-duplicate window.
    if (destructiveGuard !== 'off' && SHELL_TOOLS.has(exec.name)
      && exec.arguments !== null && typeof exec.arguments === 'object'
      && typeof exec.arguments.command === 'string') {
      const norm = normalizeCommand(exec.arguments.command)
      if (isDestructiveText(norm)) {
        const recent = state.destructive.get(exec.agent) ?? []
        recent.push({ at: Date.now(), norm, callId: exec.callId })
        while (recent.length > 16) recent.shift()
        state.destructive.set(exec.agent, recent)
      }
    }

    const result = await next()
    noteActivity({
      agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId,
      replayed: false, count,
      targetPath: extractTargetPath(exec.arguments, fingerprintTargetArgs),
    })
    return result
  })

  /** Freshness escape: a changed target file invalidates the cached outcome. */
  function freshnessOk(entry) {
    if (entry.targetPath === undefined) return true
    return fingerprintFileSync(entry.targetPath) === entry.fingerprint
  }

  // -- Seam 3 of 5: tools/post-execute -------------------------------------
  // Records fresh outcomes, stamps replay banners + fingerprints, and raises
  // the re-anchor notice. Delegates first; folds onto the downstream decision.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.agent === undefined) return decision
    const nowIso = new Date().toISOString()
    const key = signatureKey(exec.name, exec.arguments)

    if (state.replayed.has(exec)) {
      // Replay: refresh nothing; stamp the banner in front of the outcome.
      // P1b invariant holds on replays too: a mutating tool's result always
      // ends with a CURRENT fingerprint (freshness just passed, so it equals
      // the original one — but the model must never take that on faith).
      const entry = ledgerFor(exec.agent).get(key)
      const banner = replayBanner(entry ?? { firstAtIso: 'unknown', firstCallId: 'unknown' }, nowIso)
      const suffix = []
      if (entry !== undefined && !entry.isError && entry.targetPath !== undefined
        && isFingerprintTool(exec.name)) {
        const line = fingerprintLine(entry.targetPath)
        if (line !== undefined) suffix.push({ type: 'text', text: line })
      }
      const extraContexts = []
      // P0*: re-anchor notice once replays ALONE reach the escalation threshold —
      // the model kept repeating even though outcomes were re-delivered.
      const chain = state.chains.get(exec.agent)
      if (chain !== undefined && chain.key === key && chain.replayStreak >= reanchorAfter) {
        extraContexts.push(reanchorNotice(exec.name, chain.count, canonicalizeArguments(exec.arguments), argumentsPreviewChars))
        log('warn', `re-anchor notice for ${exec.name} ×${chain.count} streak=${chain.replayStreak} (${exec.callId})`)
      }
      log('info', `replay result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }], suffix, contexts: extraContexts })
    }

    // Fresh dispatch: the FINAL outcome after downstream policy folded is what
    // the model actually receives — record exactly that.
    const finalIsError = decision.kind === 'block' ? true : result.isError === true
    const finalResult = decision.kind === 'block'
      ? {
        isError: true,
        error: { message: 'blocked by post-execute policy', ...(decision.info === undefined ? {} : { info: decision.info }) },
        content: decision.feedback,
      }
      : result
    const entry = recordOutcome(exec, key, finalResult, nowIso)

    const suffix = []
    const extraContexts = []

    // P1b: mutation fingerprint on success of a fingerprint-tracked tool.
    if (!finalIsError && isFingerprintTool(exec.name) && entry.targetPath !== undefined) {
      const line = fingerprintLine(entry.targetPath)
      if (line !== undefined) suffix.push({ type: 'text', text: line })
    }

    // §6 annotate mode: warn on a near-duplicate destructive command.
    const destructivePrior = state.annotateDestructive.get(exec)
    state.annotateDestructive.delete(exec)
    if (!finalIsError && destructivePrior !== undefined) {
      const current = normalizeCommand(String(exec.arguments?.command ?? ''))
      const percent = Math.round(commandSimilarity(destructivePrior.norm, current) * 100)
      const seconds = Math.max(1, Math.round((Date.now() - destructivePrior.at) / 1000))
      suffix.push({ type: 'text', text: [
        `[destructive-near-duplicate] a ${percent}%-similar destructive command ran ${seconds}s ago`,
        `(call ${destructivePrior.callId}). If this was a replay you did not intend,`,
        'verify the target before continuing.',
      ].join(' ') })
    }

    return stampDecision(decision, result, { suffix, contexts: extraContexts })
  })

  /** Fold content prefix/suffix and additional contexts onto a post-execute decision. */
  function stampDecision(decision, result, { prefix = [], suffix = [], contexts = [] } = {}) {
    if (decision.kind === 'block') {
      const all = [...contexts, ...decision.additionalContexts ?? []]
      return all.length > 0 ? { ...decision, additionalContexts: all } : decision
    }
    if (Object.hasOwn(decision, 'value')) {
      // A value-replacing decision cannot also carry content; ride contexts only.
      const all = [...contexts, ...decision.additionalContexts ?? []]
      return all.length > 0 ? { ...decision, additionalContexts: all } : decision
    }
    const base = decision.content !== undefined ? decision.content : result.content
    const content = prefix.length + suffix.length > 0 ? [...prefix, ...base, ...suffix] : base
    const all = [...contexts, ...decision.additionalContexts ?? []]
    return {
      kind: 'accept',
      content,
      ...(all.length > 0 ? { additionalContexts: all } : {}),
    }
  }

  // -- Seam 4 of 5: tools/result -------------------------------------------
  // Clear the pending card when the card call settles (answered/cancelled/timeout).
  ctx.on('tools/result', (exec) => {
    if (exec.agent === undefined || !isCardTool(exec.name)) return
    const pending = state.pendingCards.get(exec.agent)
    if (pending !== undefined && pending.callId === exec.callId) {
      state.pendingCards.delete(exec.agent)
    }
  })

  // -- Seam 5 of 5: agent/pre-step -----------------------------------------
  // A user interjection breaks the repetition chain (reminder semantics):
  // repetition across fresh user input is intent, not a lost-result loop.
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (messages !== undefined && messages.some(message => message?.source?.kind === 'user')) {
      state.chains.delete(agent)
    }
    return next()
  })

  log('info', `active: replayAfter=${replayAfter} mode=${replayMode} reanchorAfter=${reanchorAfter} destructiveGuard=${destructiveGuard}`)
}

function agentTag(agent) {
  return typeof agent?.id === 'string' ? agent.id : 'agent'
}

function StringArray(value, fallback) {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error('tool-ledger-guard: expected an array of strings')
  }
  return value
}

/** Compile wildcard tool-name patterns; null sources yield an empty list. */
function WildcardArray(value, fallback) {
  const sources = value === undefined ? fallback : value
  if (sources === undefined || sources === null) return []
  if (!Array.isArray(sources) || sources.some(item => typeof item !== 'string')) {
    throw new Error('tool-ledger-guard: expected an array of pattern strings')
  }
  return sources.map(wildcardToRegExp)
}

/** Compile regex-source strings; falls back to the defaults only when unset. */
function PatternArray(value, fallback) {
  const sources = value === undefined ? fallback : value
  if (!Array.isArray(sources) || sources.some(item => typeof item !== 'string')) {
    throw new Error('tool-ledger-guard: expected an array of regex-source strings')
  }
  return sources.map(source => new RegExp(source, 'i'))
}
