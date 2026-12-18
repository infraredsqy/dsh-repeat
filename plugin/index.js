/**
 * tool-ledger-guard — per-agent tool-call ledger with same-signature replay,
 * mutation fingerprints, user-card idempotency, answered-card variant replay,
 * destructive-command near-duplicate annotation, and an escalated re-anchor
 * notice.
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
 *   P2-A replays an ANSWERED card's answer onto a near-identical re-ask
 *        (the "answered but the model never saw it" loop: the user re-fills
 *        the same card because the model regenerated it with variant wording;
 *        see dsh_repeat/PHENOMENON_2_ASK_ANSWER_LOST.md). Since v1.3.0 the
 *        answer's chosen labels are FUZZY-MAPPED onto a re-ask whose option
 *        labels were also reworded (both question and options rewritten —
 *        the 12·1 night dual-card shape), and the replayed selected labels
 *        are rewritten to the new card's real options;
 *   §6   annotates near-duplicate destructive shell commands (variant-replay
 *        guard, annotate-first; `deny` mode is opt-in);
 *   P0*  escalates to an explicit re-anchor notice when repeats continue even
 *        though results were replayed — the signature of results being lost
 *        between harness and model.
 *   v2.0.0 raises both guards from per-tool patches to mechanism level:
 *   A    clean-view settlement watchdog (docs/CLEAN-VIEW-WATCHDOG.md): at
 *        every `agent/pre-step` the plugin folds the persisted session event
 *        stream and diffs it against the model-visible FULL view — the UNION
 *        of `session.deriveMessages()` (the same source buildRequest uses)
 *        and the pre-step decision.messages delta, whose items reach the
 *        session only at step time; see the basis-selection comment.
 *        A settlement that really happened but is absent from that full view
 *        (a settled `tool/call` whose result is missing — card answers
 *        included, the mechanism knows no tool names — or a persisted user
 *        steer message) is handled entirely OUTSIDE the model: when the
 *        harness holds the real record, the real result is silently replayed
 *        into the outgoing view before the request leaves (pairing-safe tail
 *        append); gaps that cannot be repaired from real records are
 *        reported only to the operator log (once per gap, plus a
 *        persistent-gap alert after ESCALATION_AGING_LIMIT steps). No
 *        receipt, missing-item list, resend coaching, retry count, or
 *        diagnostic narrative ever enters the model context; healthy rounds
 *        stay perfectly quiet.
 *   B    read-class windowed replay (读类窗口回放): same-signature calls on
 *        read-only tools (default read/grep/glob) replay the cached outcome
 *        within a window regardless of chain continuity (the A-B-A shape),
 *        bounded by hard red lines — the replayExclude list outranks
 *        everything, shell/fingerprint (mutating-class) tools never enter
 *        the window path, the freshness gate still releases externally
 *        changed targets, and a user interjection after the settlement makes
 *        a repeat intent instead of a lost loop.
 *   F    side-effect window fold (v2.2.0, 副作用轮窗折叠): a same-signature
 *        call on a side-effect tool (shell + fs mutators + spawn/send/
 *        schedule/task-board tools) whose FIRST settlement is inside the
 *        fold window AND after this agent's latest user interjection folds
 *        to the first outcome WITHOUT re-execution, even when the P1a chain
 *        was broken by interleaved calls — the amplifier-duplicate shape
 *        (one model intent, N arrivals in one round) now executes exactly
 *        once. 'fold' stamps a model-visible "already ran" banner; 'off'
 *        records only.
 *   G    declaration stream observability (v2.2.1, 宣告流观测):
 *        component A watches agent/assistant-stream and classifies every
 *        attempt per the SEND-SIDE-20261217 five-silence taxonomy (empty
 *        shell / stream cut / unclosed or orphan blocks / abandoned /
 *        healthy) into ~/.dsh/logs/tool-ledger-guard-stream.log (JSONL);
 *        component B lints the declaration-tail shape (declared action +
 *        zero tool calls — the #290/#295 shapes) at agent/turn-stopping and
 *        steers ONE rate-limited continuation reminder (the documented
 *        objection path — the machine re-reads its inbox and continues);
 *        component C injects ONE persistent pre-step discipline notice.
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
import { statSync, readFileSync, readdirSync, appendFileSync, mkdirSync } from 'node:fs'
import { join as pathJoin } from 'node:path'
import { createRequire } from 'node:module'
import { homedir as osHomedir } from 'node:os'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

// v2.1.6 — hotfix field detection (12-08 review Finding 1: the config flag
// drifts from reality when an npx refresh repaints the lib). Probe the real
// dsh-llm-deepseek bytes for the pairing-hotfix marker on first use, cache
// for the session; the config flag is only the fallback for unresolvable libs.
let hotfixProbeState
export function __setHotfixProbe(value) {
  hotfixProbeState = value
}
export function probeHotfixPresence() {
  if (hotfixProbeState !== undefined) return hotfixProbeState
  try {
    hotfixProbeState = probeHotfixPresenceUncached()
  } catch (error) {
    hotfixProbeState = { present: false, resolved: false, error: String(error) }
  }
  return hotfixProbeState
}
function probeHotfixPresenceUncached() {
  const marker = 'dsh-pairing-hotfix'
  const candidates = []
  try {
    candidates.push(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm-deepseek'))
  } catch {}
  const roots = [
    pathJoin(osHomedir(), 'AppData', 'Local', 'npm-cache', '_npx'),
    pathJoin(osHomedir(), '.npm', '_npx'),
  ]
  const fallback = []
  for (const rootDir of roots) {
    let names = []
    try { names = readdirSync(rootDir) } catch { continue }
    for (const dirName of names) {
      fallback.push(pathJoin(rootDir, dirName, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib', 'index.js'))
    }
  }
  fallback.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs } catch { return 0 }
  })
  candidates.push(...fallback)
  for (const candidate of candidates) {
    let text
    try { text = readFileSync(candidate, 'utf8') } catch { continue }
    return { present: text.includes(marker), resolved: true, source: candidate }
  }
  return { present: false, resolved: false, source: '' }
}
export function resolveHotfixPresent(probe, cfg) {
  if (probe && probe.resolved) return probe.present === true
  return cfg ? cfg.hotfixPresent !== false : true
}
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
  /**
   * P2-A — answered-card variant replay. When a card was ANSWERED and the
   * model re-issues a near-identical card (the lost-answer loop: the user's
   * answer never reached the model), 'replay' serves the user's actual answer
   * from the ledger without re-prompting; 'annotate' lets the card issue but
   * stamps a warning into its result; 'off' disables the guard entirely.
   */
  cardAnswerReplay: z.string().default('replay'),
  /** Window (ms) in which an answered card stays eligible for P2-A replay. */
  cardAnswerWindowMs: z.number().default(600000),
  /**
   * Dice-coefficient character-bigram similarity over normalized card intent
   * text. Calibrated on the 2026-12-01 live incident evidence: same-intent
   * variant pairs score 0.440–0.724, different-intent pairs 0.069–0.146
   * (evidence_fork/calibration_check.mjs). Minimum 0.3, maximum 1.
   */
  cardAnswerSimilarity: z.number().default(0.35),
  /**
   * P2-A (v1.3.0) — option-label mapping for the answered-replay gate. A
   * jitter re-ask can rewrite the option labels along with the question
   * (the 2026-12-01 night dual-card shape). 'fuzzy' (default) maps each
   * label the user actually chose onto the new card's options by
   * character-bigram similarity — exact matches are used verbatim, anything
   * else must be a UNIQUE clear best match (runner-up behind the ambiguity
   * margin, at or above cardLabelMapSimilarity) — and the replayed answer's
   * selected labels are rewritten to the new card's real options; a choice
   * that cannot be mapped (or is ambiguous) does NOT replay. 'off' restores
   * the v1.2.0 exact gate: every chosen label must exist verbatim among the
   * new options.
   */
  cardLabelMapping: z.string().default('fuzzy'),
  /**
   * Minimum character-bigram similarity for a fuzzy label mapping.
   * Calibrated on the 2026-12-01 night evidence: the correct isolated best
   * matches score 0.267 / 0.500 with every other option at exactly 0.000
   * (evidence_fork/evidence_cards_20261201_night.jsonl), so uniqueness does
   * the real work and this floor only rejects weak unique overlaps.
   * Minimum 0.05, maximum 1.
   */
  cardLabelMapSimilarity: z.number().default(0.2),
  /**
   * P2-A' — stale-write hint. A FAILED fingerprint-tool call (e.g. an edit
   * reporting old_string-not-found) on a file this agent recently WROTE is
   * the lost-write loop signature: the earlier write's result probably never
   * reached the model, so its mental model of the file is stale. The ledger
   * already holds that record — 'annotate' surfaces it on the error result;
   * 'off' disables the hint.
   */
  staleWriteHint: z.string().default('annotate'),
  /** Window (ms) in which a prior write counts for the stale-write hint. */
  staleWriteWindowMs: z.number().default(600000),
  /**
   * Feature B (v2.0.0) — read-class windowed replay total switch.
   * 'replay' (default) serves a cached outcome to a same-signature call on a
   * read-only tool within the window WITHOUT re-executing (chain continuity
   * NOT required — the A-B-A shape included); 'annotate' executes fresh but
   * stamps a read-repeat warning; 'off' disables the window path entirely
   * (consecutive-chain P1a semantics remain untouched by this switch).
   */
  /**
   * Feature F (v2.2.0) — side-effect window fold. A same-signature call on a
   * side-effect tool (sideEffectTools + shell + fs mutators) whose FIRST
   * settlement is inside sideEffectFoldWindowMs AND after this agent's
   * latest user interjection folds to the first outcome without
   * re-execution — the amplifier-duplicate shape (one model intent, N
   * arrivals in one round) executes exactly once. 'fold' stamps a
   * model-visible "already ran" banner onto the first outcome; 'off'
   * records only.
   */
  sideEffectPolicy: z.string().default('fold'),
  /**
   * Tool-name wildcards treated as side-effect tools beyond shell + fs
   * mutators: spawn/send/schedule/task-board mutations where one execution
   * per intent is the whole point of the fold.
   */
  sideEffectTools: z.array(z.string()).default([
    'subagent', 'subagent_fork', 'send_message',
    'schedule_create', 'schedule_edit',
    'team_task_create', 'team_task_update', 'team_task_delete',
  ]),
  /** Window (ms) in which a prior side-effect settlement stays fold-eligible. */
  sideEffectFoldWindowMs: z.number().default(600000),
  /**
   * Feature G (v2.2.1) — declaration stream observability (SEND-SIDE
   * 20261217). observe: component A — the agent/assistant-stream five-silence
   * classifier; per-attempt records append to
   * ~/.dsh/logs/tool-ledger-guard-stream.log (JSONL) and feed the lint.
   */
  observe: z.boolean().default(true),
  /**
   * Feature G (v2.2.1) — declaration-tail lint. true: component B checks the
   * closing turn for a declared action with zero tool calls (agent/
   * turn-stopping, serial) and component C injects the ONE persistent
   * pre-step discipline notice. false disables both.
   */
  declarationLint: z.boolean().default(true),
  /** Gate for the lint's steered continuation reminder; detection stays observe-only when false. */
  autoNudge: z.boolean().default(true),
  /**
   * v3.0.0 (PR#3 TURN_END) — forward turn-end declaration protocol.
   * 'off' keeps v2.3 behavior. 'shadow' (default) registers the <<<TURN_END>>>
   * protocol section, strips the marker from committed history via the
   * llm/stream waterfall, and RECORDS clean-stop compliance without steering
   * (the compliance-rate instrument). 'active' additionally steers a bounded
   * continuation request (v3MaxSteers per turn) when a turn stops with no
   * tool call and no marker. Env TLG_V3 overrides at boot; the declaration
   * lint's autoNudge is forced observe-only while v3 is non-off.
   */
  v3Mode: z.string().default('shadow'),
  /** v3.0.0 — steer bound per turn before the marker protocol stands down. */
  v3MaxSteers: z.number().default(3),
  readReplayMode: z.string().default('replay'),
  /** Wildcard tool-name patterns eligible for the read-class window path. */
  readReplayTools: z.array(z.string()).default(['read', 'grep', 'glob']),
  /** Window (ms) counted from a read call's ORIGINAL settlement inside which the window path may replay it. */
  readReplayWindowMs: z.number().default(300000),
  /**
   * Feature A (v2.0.0) — universal settlement receipt.
   * 'annotate' (default) diffs the persisted session event stream against the
   * FULL model-visible view at every pre-step (session deriveMessages ∪ the
   * pre-step delta) and handles each settlement the model is about to miss
   * entirely outside the model: real recorded results are silently replayed
   * into the outgoing view; everything else (receipts, missing-item lists,
   * aging) is reported only to the operator log. 'off' disables the check
   * entirely (no detection, no repair, no logging).
   */
  receiptCheck: z.string().default('annotate'),
  /** Lookback window (ms) for the receipt check; 0 covers the whole session (default). */
  receiptWindowMs: z.number().default(0),
  /** Maximum settled items named in ONE receipt message (context-bloat guard). */
  receiptMaxItems: z.number().default(8),
  /**
   * v2.1.2 — bound for card-answer bodies annexed into receipts (chars).
   * The v2.1.1 unbounded capture leaked ~9.7KB through the receipt channel
   * during the 13:31 wedge (WEDGE-CASE-20261207). 800 keeps a card answer
   * intact (a handful of labels + prose) while capping worst-case bloat:
   * 8 items × 800 ≈ 6.4KB ceiling per receipt.
   */
  receiptBodyChars: z.number().default(4096),
/**
* v2.1.5 — coveredByHotfix degradation (12-08 consumer review, 5/5 AGREE): when
* the dsh-pairing-hotfix placeholder covers lost tool results, such receipts
* collapse to a two-line preamble + one-line items (id + name + args + marker
* kept; counts dropped). User-message items are NEVER degraded — the hotfix
* has no placeholder shape for them.
*/
  /**
   * v2.1.6 — FALLBACK ONLY, for when field detection cannot resolve the lib.
   * On first receipt build the guard probes the actual dsh-llm-deepseek
   * bytes for the dsh-pairing-hotfix marker and caches the answer for the
   * session (12-08 review Finding 1: config-trust drift window after an npx
   * refresh repaints the lib). v2.1.5 degradation semantics unchanged:
   * covered tool-result items collapse to one line (answer/body/subHint
   * kept; counts dropped). User-message items are NEVER degraded — the
   * hotfix has no placeholder shape for them.
   */
  hotfixPresent: z.boolean().default(true),
  /**
   * v2.1.0 — stateful-creator near-duplicate guard (the G2/G3 lesson: a lost
   * step regenerates the same intent with NEW call ids and REWORDED payloads,
   * so call-id/payload-hash idempotency cannot catch it — the 2026-12-07
   * double create_goal and dual task-board wave). 'annotate' (default) lets
   * the call run but stamps a warning when a semantically similar creation by
   * the same agent settled recently; 'off' disables the guard. Never 'deny':
   * legitimate re-creation after an acknowledged failure must stay possible.
   */
  createGuard: z.string().default('annotate'),
  /** Tools the create guard watches (stateful creators only). */
  createGuardTools: z.array(z.string()).default([
    'create_goal', 'team_task_create', 'subagent', 'schedule_create', 'workflow',
  ]),
  /** Character-bigram similarity threshold for the create guard (same calibration as cardAnswerSimilarity). */
  createGuardSimilarity: z.number().default(0.35),
  /** Window (ms) in which a prior similar creation counts for the create guard. */
  createGuardWindowMs: z.number().default(600000),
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

/**
 * P2-A — stable semantic text of one card call: per question (sorted by id)
 * header + question text + sorted option labels. Variant regenerations of the
 * same intent differ in free wording (which lowers the score a little) while
 * headers and option labels carry the strongest intent signal.
 */
export function cardIntentText(argumentsValue) {
  const questions = argumentsValue !== null && typeof argumentsValue === 'object'
    && Array.isArray(argumentsValue.questions)
    ? [...argumentsValue.questions]
    : []
  questions.sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
  return questions.map(question => {
    const header = typeof question?.header === 'string' ? question.header : ''
    const text = typeof question?.question === 'string' ? question.question : ''
    const labels = Array.isArray(question?.options)
      ? question.options.map(option => (typeof option?.label === 'string' ? option.label : '')).filter(Boolean).sort().join(',')
      : ''
    return [header, text, labels].filter(part => part.length > 0).join('|')
  }).join('\n')
}

/**
 * Dice coefficient over character bigrams of normalized text. Chosen over
 * commandSimilarity's token bigrams because CJK card text has no whitespace
 * tokens (whole sentences would degenerate into single tokens). 1.0 = same
 * normalized text.
 */
export function textSimilarity(a, b) {
  const grams = (text) => {
    const t = String(text).toLowerCase().replace(/\s+/g, ' ').trim()
    if (t.length === 0) return []
    if (t.length === 1) return [t]
    const out = []
    for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2))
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

/**
 * v2.1.0 — semantic text of ONE call for the create guard. Half-mechanical by
 * design (the v2.0.0 lesson: patch layers, not tools): no per-tool field
 * switch. A call qualifies when its name carries creation semantics
 * (create/add/spawn/register/schedule/fork/attach) OR its arguments carry a
 * long free-text field — the shape of stateful creators. The intent text is
 * ALL string argument values joined (objective/subject/prompt alike need no
 * per-tool knowledge); idempotent classes (file writes, shell, reads) are
 * excluded by the caller — byte-level repeats of those are already held by
 * signature replay, fingerprints, and the chain path. Empty string = the call
 * does not qualify and the guard must skip it.
 */
export function createIntentText(toolName, argumentsValue) {
  if (argumentsValue === null || typeof argumentsValue !== 'object') return ''
  const nameQualifies = /create|add|spawn|register|schedule|fork|attach|agent/i.test(toolName)
  const strings = []
  const collect = (value) => {
    if (typeof value === 'string') {
      if (value.length > 0) strings.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item)
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) collect(item)
    }
  }
  collect(argumentsValue)
  if (!nameQualifies) {
    // Fallback: a ≥20-char free-text argument field is the shape of a
    // stateful creator (prompt/objective/description bodies).
    if (!strings.some(value => value.length >= 20)) return ''
  }
  return strings.join('|')
}

/** All option labels of one card call's arguments. */
export function optionLabelsOf(argumentsValue) {
  const out = []
  const questions = argumentsValue !== null && typeof argumentsValue === 'object'
    && Array.isArray(argumentsValue.questions)
    ? argumentsValue.questions
    : []
  for (const question of questions) {
    if (question === null || typeof question !== 'object' || !Array.isArray(question.options)) continue
    for (const option of question.options) {
      if (option !== null && typeof option === 'object'
        && typeof option.label === 'string' && option.label.length > 0) {
        out.push(option.label)
      }
    }
  }
  return out
}

/**
 * Ambiguity margin for fuzzy label mapping (v1.3.0): the best candidate must
 * beat the runner-up by MORE than this much, or the choice counts as
 * ambiguous (several new labels close in score, no unique winner) and the
 * card must not replay. Calibrated against the 12·1 night cards, whose
 * correct matches lead by 0.267–0.500.
 */
export const LABEL_MAP_AMBIGUITY_MARGIN = 0.08

/**
 * P2-A (v1.3.0) — map ONE answered label onto a new card's option labels.
 * Exact matches are used verbatim without guessing. Otherwise the best
 * character-bigram match must be a UNIQUE clear winner: strictly above every
 * other option, ahead of the runner-up by more than the ambiguity margin,
 * and at or above minSimilarity. Undefined = no trustworthy mapping — the
 * caller must NOT replay the card.
 */
export function mapSelectedLabel(label, optionLabels, options = {}) {
  const minSimilarity = typeof options.minSimilarity === 'number' ? options.minSimilarity : 0.2
  const ambiguityMargin = typeof options.ambiguityMargin === 'number'
    ? options.ambiguityMargin
    : LABEL_MAP_AMBIGUITY_MARGIN
  if (typeof label !== 'string' || label.length === 0 || !Array.isArray(optionLabels)) return undefined
  if (optionLabels.some(candidate => candidate === label)) {
    return { label, sim: 1, exact: true }
  }
  const scores = optionLabels
    .map(candidate => ({ label: candidate, sim: textSimilarity(label, candidate) }))
    .sort((a, b) => b.sim - a.sim)
  const best = scores[0]
  const runnerUp = scores.length > 1 ? scores[1].sim : 0
  if (best === undefined || best.sim < minSimilarity) return undefined
  if (runnerUp >= best.sim - ambiguityMargin) return undefined
  return { label: best.label, sim: best.sim, exact: false }
}

/**
 * P2-A (v1.3.0) — rewrite an answered card's value for a variant re-ask that
 * reworded the option labels. Pairs the old card's questions with the new
 * card's by sorted id (the same pairing cardIntentText compares; equal
 * question counts required), then maps every selected label onto its paired
 * question's options via mapSelectedLabel. Undefined when ANY answer cannot
 * be mapped — no trustworthy replay. On success returns a NEW value (the
 * ledger's stored answer is never mutated) whose selected labels are the new
 * card's real options, plus a mapping list (non-verbatim maps only) for the
 * replay banner.
 */
export function mapAnsweredCard(oldArguments, answeredValue, newArguments, options = {}) {
  const questionsOf = (args) => args !== null && typeof args === 'object'
    && Array.isArray(args.questions)
    ? [...args.questions].sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
    : []
  const answers = answeredValue !== null && typeof answeredValue === 'object'
    && Array.isArray(answeredValue.answers)
    ? answeredValue.answers
    : []
  const oldQuestions = questionsOf(oldArguments)
  const newQuestions = questionsOf(newArguments)
  if (oldQuestions.length === 0 || oldQuestions.length !== newQuestions.length) return undefined
  if (answers.length === 0) return undefined
  const mapping = []
  const rewrittenAnswers = []
  for (const answer of answers) {
    if (answer === null || typeof answer !== 'object') return undefined
    const oldIndex = oldQuestions.findIndex(q => q !== null && typeof q === 'object' && q.id === answer.id)
    if (oldIndex < 0) return undefined
    const pool = optionLabelsOf({ questions: [newQuestions[oldIndex]] })
    const selected = Array.isArray(answer.selected) ? answer.selected : []
    const mappedSelected = []
    for (const label of selected) {
      if (typeof label !== 'string') {
        mappedSelected.push(label)
        continue
      }
      const mapped = mapSelectedLabel(label, pool, options)
      if (mapped === undefined) return undefined
      if (!mapped.exact) mapping.push({ from: label, to: mapped.label, sim: mapped.sim })
      mappedSelected.push(mapped.label)
    }
    rewrittenAnswers.push({ ...answer, selected: mappedSelected })
  }
  return { value: { ...answeredValue, answers: rewrittenAnswers }, mapping }
}

/**
 * Extract { labels, value } from a settled card's ledger entry: prefer the
 * canonical value ({answers:[...]}), fall back to the rendered content's
 * answers JSON. Undefined when neither parses — the caller must NOT replay
 * an answer it cannot read.
 */
export function parseAnsweredCard(entry) {
  const fromAnswers = (answers) => {
    if (!Array.isArray(answers)) return undefined
    const labels = []
    for (const answer of answers) {
      if (answer === null || typeof answer !== 'object') continue
      if (Array.isArray(answer.selected)) {
        for (const label of answer.selected) {
          if (typeof label === 'string' && label.length > 0) labels.push(label)
        }
      }
    }
    return { labels, value: { answers } }
  }
  if (entry !== null && typeof entry === 'object'
    && entry.value !== undefined && entry.value !== null
    && typeof entry.value === 'object' && Array.isArray(entry.value.answers)) {
    const parsed = fromAnswers(entry.value.answers)
    if (parsed !== undefined) return parsed
  }
  const content = entry !== null && typeof entry === 'object' ? entry.content : undefined
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object' || block.type !== 'text'
        || typeof block.text !== 'string') continue
      try {
        const parsedText = JSON.parse(block.text)
        if (parsedText !== null && typeof parsedText === 'object' && Array.isArray(parsedText.answers)) {
          const parsed = fromAnswers(parsedText.answers)
          if (parsed !== undefined) return parsed
        }
      } catch {
        /* not JSON — keep scanning the remaining blocks */
      }
    }
  }
  return undefined
}

/** Preview head of canonical arguments for notices. */
export function previewArguments(canonical, cap) {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

/**
 * v2.1.1 — flatten a persisted tool result message into one text string
 * (content blocks joined with \n). Used to detect card-answer payloads in a
 * settlement so the receipt can carry the USER'S ACTUAL CHOICE when a card's
 * result was lost (the whole point of a card is a handful of chosen labels —
 * summary-only would leave the model knowing a card HAD been answered but not
 * what the user chose). Never throws: an unreadable result flattens to ''.
 */
function flattenResultText(message) {
  try {
    const blocks = Array.isArray(message?.content) ? message.content : []
    return blocks
      .map(block => block !== null && typeof block === 'object' && typeof block.text === 'string'
        ? block.text
        : '')
      .join('\n')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// Feature A (v2.0.0) — universal settlement receipt (通用结算回执)
// Pure fold + receipt builder, exported for the regression tests.
// ---------------------------------------------------------------------------

/**
 * Fold the persisted session event stream into the settlement ledger the
 * receipt check reads. Pure and stateless: every pre-step re-derives this
 * from `session.snapshotEvents()`, so the fold is restart-safe and needs no
 * in-memory bookkeeping. The fold answers five questions:
 *   calls          — every `tool/call` (callId → {name, arguments, seq, time});
 *   settled        — every settled outcome (callId → {seq, time, isError}),
 *                    paired via the result message's `toolCallId`, the same
 *                    pairing the native P0 guarantee uses; card answers are
 *                    settled tool results like any other — the mechanism
 *                    hardcodes no tool names (the genericity acceptance point);
 *   userMessages   — persisted USER steer messages (id → {seq, time}); the
 *                    plugin's own receipts and other producer-injected user
 *                    messages are out of scope;
 *   receiptedCallIds / receiptedMessageIds — ids already named by an earlier
 *                    receipt, parsed from the [tlg-receipt:*] markers any
 *                    persisted message carries (legacy sessions persist
 *                    receipts as user messages; the current clean-view
 *                    plugin logs receipts operator-side only, so fresh
 *                    sessions fold empty sets here and the wedge-escalation
 *                    path stays dormant — retained for the pure builder's
 *                    contract and old-session monitoring);
 *   shadowedSeqs   — event seqs removed from the model surface by a
 *                    compaction `replace` op. A settlement shadowed by
 *                    compaction is intentionally absent from the prefix —
 *                    history management, not a lost result — and must never
 *                    be reported.
 */
/**
 * v2.1.2 (P3) — one-line pure-count summary of a settled result, for receipt
 * items. Answers verification-class questions ("did it run? how big?") with
 * zero content leakage. Heuristics over the flattened result text: exit-code
 * markers, line counts, byte counts, match counts. Bounded to ~48 chars.
 */
function resultCountSummary(flat, isError) {
  const text = typeof flat === 'string' ? flat : ''
  const parts = []
  const exit = text.match(/\[exit code:\s*(-?\d+)\]/)
  parts.push(exit !== null ? `exit ${exit[1]}` : (isError ? 'exit ?' : 'ok'))
  const matches = text.match(/Found (\d+) matches/)
  if (matches !== null) parts.push(`${matches[1]} matches`)
  const lines = text.length > 0 ? text.split('\n').length : 0
  parts.push(`${lines}L`)
  const chars = text.length
  if (chars > 0) parts.push(`${chars}ch`)
  return parts.join(', ').slice(0, 48)
}

/**
 * v2.1.2 (P3) — format the counts as a receipt-item suffix (" | counts: ...").
 */
function resultCountSuffix(counts) {
  return typeof counts === 'string' && counts.length > 0 ? ` | counts: ${counts}` : ''
}

/**
 * v2.1.2 (P4) — receipts naming a subagent launch gain a one-line hint: the
 * completion notice rides the MESSAGE channel (which survives result-loss
 * wedges), and a runaway subagent is stopped via send_message — job_kill
 * needs a job_id the launch result (eaten) would have carried.
 */
function subagentHintSuffix(name) {
  return typeof name === 'string' && name.length > 0
    ? ` | hint: completion notice arrives via message channel; stop it via send_message(${name})`
    : ' | hint: completion notice arrives via message channel; stop via send_message'
}

/**
 * v2.1.2 (P5) — replay banner freshness note. C34 already breaks cached
 * replay when the target mtime changed; the banner just never SAID so.
 */
function freshnessNote(entry) {
  if (entry?.targetPath === undefined) return ''
  return ` freshness verified: ${entry.targetPath} unchanged since capture.`
}

// v2.1.7 — replay-banner strip for escalation bodies. Replay-served outcomes
// are recorded as tool/result events with the banner stamped in front, so
// the fold's bodyPreview would otherwise spend its ~730-char budget on
// banner text (WEDGE-EVIDENCE-20261208). The slim v2.1.7 banner ends with
// the terminal marker ">> outcome:"; strip it here so escalation bodies
// carry outcome content only. Bannerless text passes through unchanged.
function stripReplayBanner(text) {
  const marker = '>> outcome: '
  if (typeof text === 'string' && (text.startsWith('[tool-ledger-guard] replayed:') || text.startsWith('[tool-ledger-guard] answered-replay:'))) {
    const at = text.indexOf(marker)
    if (at !== -1) return text.slice(at + marker.length)
  }
  return text
}
function bodyPreviewOf(rawText, receiptBodyChars) {
  const body = stripReplayBanner(rawText)
  if (body.length === 0) return undefined
  return body.length > receiptBodyChars
    ? body.slice(0, receiptBodyChars - 70) + ' …[truncated: ' + (receiptBodyChars - 70) + '/' + body.length + ' chars — re-issue compressed or targeted]'
    : body
}

// v2.1.8 — escalation aging exit: count how many PRIOR settlement receipts
// in the prefix already escalated this callId into a receipt render.
// Escalated renders are the only receipt items carrying the replay
// banner's original_call_id field, so a receipt-shaped prefix message
// counts at most once per callId no matter how often the same receipt
// lists the item. Pure prefix derivation — no new persistent state
// (design locks §4/§7).
const ESCALATION_AGING_LIMIT = 3
function countPriorEscalationRenders(prefix, callId) {
  if (!Array.isArray(prefix)) return 0
  const needle = `original_call_id: ${callId}`
  let count = 0
  for (const message of prefix) {
    if (message === null || typeof message !== 'object') continue
    let text = ''
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part !== null && typeof part === 'object' && typeof part.text === 'string') text += part.text + '\n'
      }
    } else if (typeof message.text === 'string') {
      text = message.text
    }
    if (text.length === 0) continue
    if (!text.includes('[tool-ledger-guard] settlement receipt')) continue
    if (text.includes(needle)) count += 1
  }
  return count
}
// v2.1.9 — wire-loss result recovery: bounded full-body lookup by callId
// for the dsh-llm-deepseek pairing-failure hook (P2). Derived from the
// event stream at lookup time — zero new persistent state (same derivation
// philosophy as the v2.1.8 aging counter). Bounded: single body capped at
// BODY_FULL_LIMIT chars with a truncation marker; never enters receipts
// (recovery-path only). Newest matching result wins (idempotent resends).
const BODY_FULL_LIMIT = 32768
function flattenResultContent(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const part of content) {
    if (part !== null && typeof part === 'object' && typeof part.text === 'string') {
      text += (text === '' ? '' : '\n') + part.text
    }
  }
  return text
}
function publishSessionToRecoverySlot(session) {
  const slot = globalThis.__dshWireResultRecovery
  if (slot !== undefined && typeof slot === 'object') slot.session = session
}
export function lookupRecoveredResult(session, callId) {
  const miss = { found: false }
  if (typeof callId !== 'string' || callId === '') return miss
  let events
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
  } catch {
    return miss
  }
  if (!Array.isArray(events)) return miss
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
    const message = event.data?.message
    const id = message?.toolCallId ?? message?.tool_call_id
    if (id !== callId) continue
    const body = flattenResultContent(message.content)
    if (body.length === 0) return miss
    const capped = body.length > BODY_FULL_LIMIT
    return {
      found: true,
      kind: 'result',
      isError: message.isError === true,
      bodyFull: capped ? body.slice(0, BODY_FULL_LIMIT) + ' …[recovery-truncated at ' + BODY_FULL_LIMIT + '/' + body.length + ' chars]' : body,
      capped,
    }
  }
  return miss
}
export function foldSessionLedger(events, options = {}) {
  // v2.1.2 — receiptBodyChars bounds card-answer bodies carried in receipts
  // (default 800; the fold stays a pure function — knob passed by the caller).
  const receiptBodyChars = Number.isInteger(options.receiptBodyChars)
    ? options.receiptBodyChars
    : 4096
  const calls = new Map()
  const settled = new Map()
  const userMessages = new Map()
  const receiptedCallIds = new Set()
  const receiptedMessageIds = new Set()
  const shadowedSeqs = new Set()
  // v2.1.12 — per-callId count of BODY carriages already present in history
  // (receipt lines tagged "body delivered this receipt"). The builder's
  // repeat-cap gate reads this: past two carriages, stop re-embedding.
  const bodyCarriedCounts = new Map()
  if (!Array.isArray(events)) {
    return { calls, settled, userMessages, receiptedCallIds, receiptedMessageIds, shadowedSeqs, bodyCarriedCounts }
  }
  const markerPattern = /\[tlg-receipt:(call|msg):([^\]]+)\]/g
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const op = event.surfaceOp
    if (op !== undefined && op !== null && typeof op === 'object' && op.op === 'replace') {
      const start = Number(op.startSeq)
      const end = Number(op.endSeq)
      if (Number.isInteger(start) && Number.isInteger(end)) {
        for (let seq = start; seq <= end; seq++) shadowedSeqs.add(seq)
      }
    }
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'tool/call') {
      if (typeof data.callId === 'string' && data.callId.length > 0 && typeof data.name === 'string') {
        calls.set(data.callId, {
          callId: data.callId,
          name: data.name,
          arguments: typeof data.arguments === 'string' ? data.arguments : '',
          seq: event.seq,
          time: event.time,
        })
      }
    } else if (event.type === 'tool/result') {
      const message = data.message
      const callId = message !== null && typeof message === 'object'
        ? (message.toolCallId ?? message.tool_call_id)
        : undefined
      if (typeof callId === 'string' && callId.length > 0) {
        const flat = flattenResultText(message)
        settled.set(callId, {
          seq: event.seq, time: event.time, isError: message.isError === true,
          // v2.1.2 (P3, replay-guard-ux-feedback-20261207): receipts used to
          // carry zero result information ("funeral notice without the body"),
          // forcing a resend for every verification-class call. A one-line
          // count summary (exit/lines/bytes) answers most of those without
          // any resend. Pure counts — no content leakage, keeps the
          // summary-only promise.
          resultCounts: resultCountSummary(flat, message.isError === true),
          // v2.1.2 — the v2.1.1 sniff (`flat.includes('answers')`) was too
          // loose: ANY result containing the bare substring "answers" (e.g. a
          // grep over source that mentions card answers) dragged its FULL body
          // into the receipt — up to ~9.7KB of accidental leakage
          // (WEDGE-CASE-20261207 05:40). v2.1.2 first gate: the JSON-shaped
          // `"answers":` KEY. v2.1.2 second gate (the 06:31 live leak: a READ
          // of regression.mjs itself matched the key — test code IS JSON-shaped
          // prose): a REAL card answer is a handful of chosen labels — never
          // more than a few hundred chars. Anything longer is a source file,
          // not a user's decision: cap hard and skip capture above the bound.
          answerText: flat.length <= 400 && /"answers"\s*:/.test(flat)
            ? flat.slice(0, receiptBodyChars)
            : undefined,
          // v2.1.4 (blind-test lesson, damo-trial/minesweeper-dev): during a
          // wedge, NON-card results (reads, greps) carry counts only, so the
          // model must play recovery games (resend gymnastics) to get content
          // back — cognitive load the feedback doc asked us to remove. When
          // the wedge signal fires (the same call was ALREADY receipted once
          // and is missing AGAIN — i.e. the model re-sent per the receipt and
          // the resend was eaten too), escalate: annex a bounded body preview
          // so the content arrives through the message channel directly.
          // Store the truncated preview now; the ESCALATION decision happens
          // at receipt-build time (buildSettlementReceipt checks
          // receiptedCallIds), keeping the fold pure.
          // v2.1.7 — strip the replay banner (if any) before capping, so
          // escalation bodies spend their budget on outcome content.
          bodyPreview: bodyPreviewOf(flat, receiptBodyChars),
        })
      }
    } else if (event.type === 'user/message') {
      const source = data.source
      const kind = source !== null && typeof source === 'object' ? source.kind : undefined
      // v2.1.2 — marker harvest is NO LONGER source-gated. Receipts used to
      // be standalone tool-ledger-guard messages; v2.1.2 annexes them into
      // the host user/tool message, whose source is the ORIGINAL producer
      // ('user'/'tool'). Harvest marker text blocks from EVERY user/message
      // event regardless of source — the [tlg-receipt:*] marker string is
      // unforgeable-enough (a randomUUID call id) and dedup only skips
      // re-reporting, so a forged marker at worst silences a receipt.
      const blocks = Array.isArray(data.content) ? data.content : []
      for (const block of blocks) {
        if (block === null || typeof block !== 'object' || block.type !== 'text'
          || typeof block.text !== 'string' || !block.text.includes('[tlg-receipt:')) continue
        for (const match of block.text.matchAll(markerPattern)) {
          if (match[1] === 'call') receiptedCallIds.add(match[2])
          else receiptedMessageIds.add(match[2])
        }
        // v2.1.12 — repeat-cap carriage counting: the "body delivered this
        // receipt" tag shares the line with the call marker it belongs to,
        // so count delivered-body lines per callId. Fold-time counting sees
        // ALL history (compaction-proof), unlike prefix-text scans. A stray
        // identical tag inside a carried body would at worst cap an
        // unrelated callId's future carriages — same acceptable risk class
        // as the forged-marker note above.
        for (const line of block.text.split('\n')) {
          if (!line.includes('body delivered this receipt')) continue
          for (const match of line.matchAll(markerPattern)) {
            if (match[1] === 'call') bodyCarriedCounts.set(match[2], (bodyCarriedCounts.get(match[2]) || 0) + 1)
          }
        }
      }
      if (kind !== 'tool-ledger-guard' && typeof data.id === 'string' && data.id.length > 0) {
        // v2.1.11 — data.content is readonly ContentBlock[] (dsh-llm message.d.ts), extract text blocks
        const msgBlocks = Array.isArray(data.content) ? data.content : undefined
        const msgText = msgBlocks
          ? msgBlocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ')
          : (typeof data.content === 'string' ? data.content : (typeof data.text === 'string' ? data.text : undefined))
        const msgContent = typeof msgText === 'string' && msgText.length > 0 ? msgText : undefined
        userMessages.set(data.id, { id: data.id, seq: event.seq, time: event.time, content: msgContent })
      }
    }
  }
  return { calls, settled, userMessages, receiptedCallIds, receiptedMessageIds, shadowedSeqs, bodyCarriedCounts }
}

const RECEIPT_SUMMARY_MAX_CHARS = 120

/** Bound a receipt's one-line notice summary, mirroring dsh-llm's notice bound. */
function boundReceiptSummary(summary) {
  return summary.length <= RECEIPT_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, RECEIPT_SUMMARY_MAX_CHARS - 1)}…`
}

function receiptTimeIso(time) {
  return Number.isFinite(time) ? new Date(time).toISOString() : 'unknown'
}

/**
 * Diff the model-visible prefix against the settled event stream and build
 * the receipt. `prefix` is what `session.deriveMessages()` returns (the exact
 * source buildRequest uses); `events` is `session.snapshotEvents()`. Options:
 *   windowMs        — lookback from each settlement; 0 (default) = whole
 *                     session;
 *   maxItems        — at most this many items named in one receipt (the most
 *                     recent ones, in log order);
 *   argsPreviewChars— canonical-arguments echo cap per item;
 *   now             — evaluation clock (defaults to Date.now(), injectable
 *                     for tests).
 *   headerShown     — v2.1.13 (#280-B): true when the full fixed header was
 *                     already delivered in an earlier receipt this session;
 *                     the receipt then renders items + a one-line pointer.
 * Returns undefined when nothing is missing (zero-injection zero-noise
 * contract). Otherwise { message, items }: `message` is a persistent
 * user-message (source kind 'tool-ledger-guard', form 'notice', summary
 * ≤120 chars) whose body names each missing settlement — callId, tool name,
 * arguments preview, settlement time — plus the [tlg-receipt:*] markers the
 * next fold reads back for dedup. Summaries only, never full results.
 */
export function buildSettlementReceipt(prefix, events, options = {}) {
  const windowMs = Number(options.windowMs ?? 0)
  const maxItems = Number.isInteger(options.maxItems) ? options.maxItems : 8
  const argsPreviewChars = Number.isInteger(options.argsPreviewChars) ? options.argsPreviewChars : 300
  const receiptBodyChars = Number.isInteger(options.receiptBodyChars) ? options.receiptBodyChars : 4096
  const hotfixPresent = options.hotfixPresent === true
  // v2.1.13 (#280-B): first-receipt-only full header (see headerLines below).
  const headerShown = options.headerShown === true
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const ledger = foldSessionLedger(events, { receiptBodyChars: Number.isInteger(options.receiptBodyChars) ? options.receiptBodyChars : 4096 })

  const prefixToolCallIds = new Set()
  const prefixMessageIds = new Set()
  if (Array.isArray(prefix)) {
    for (const message of prefix) {
      if (message === null || typeof message !== 'object') continue
      if (message.role === 'tool' && typeof message.toolCallId === 'string') {
        prefixToolCallIds.add(message.toolCallId)
      }
      if (message.role === 'user' && typeof message.id === 'string') {
        prefixMessageIds.add(message.id)
      }
    }
  }

  const withinWindow = (time) =>
    !(windowMs > 0) || !Number.isFinite(time) || now - time <= windowMs

  const missing = []
  for (const [callId, call] of ledger.calls) {
    const settle = ledger.settled.get(callId)
    if (settle === undefined) continue // unsettled — native pairing owns it
    if (prefixToolCallIds.has(callId)) continue // the model saw it
    // v2.1.4 — WEDGE ESCALATION: if this call was ALREADY receipted once and
    // is STILL missing from the prefix, the model re-sent it per the receipt's
    // own recovery guidance and the resend was eaten too. That is the wedge
    // signal: stop making the model play resend games and carry a bounded
    // body preview through the receipt itself. (The receipted marker no
    // longer skips the item — it ESCALATES it, once, with the body attached;
    // the marker stays in receiptedCallIds so this fires exactly once.)
    const wedgeEscalation = ledger.receiptedCallIds.has(callId)
    if (ledger.shadowedSeqs.has(settle.seq)) continue // compacted on purpose
    if (!wedgeEscalation && !withinWindow(settle.time)) continue
    if (wedgeEscalation && settle.bodyPreview === undefined) continue // nothing useful to escalate with
    // v2.1.8 — aging exit: enough prior receipts have escalated this item;
    // stop re-rendering it into further receipts (ledger and covered-entry
    // semantics untouched; msg items never reach this path).
    if (wedgeEscalation && countPriorEscalationRenders(prefix, callId) >= ESCALATION_AGING_LIMIT) continue
    // v2.1.2 (P4): pull the subagent name out of the launch args for the hint.
    let subagentName
    if (call.name === 'subagent') {
      try {
        const parsed = JSON.parse(call.arguments)
        subagentName = typeof parsed?.name === 'string' ? parsed.name : undefined
      } catch { subagentName = undefined }
    }
    missing.push({ kind: 'call', seq: settle.seq, callId, name: call.name, arguments: call.arguments, isError: settle.isError, time: settle.time, answerText: settle.answerText, resultCounts: settle.resultCounts, subagentName, wedgeEscalation, bodyPreview: wedgeEscalation ? settle.bodyPreview : undefined, coveredByHotfix: hotfixPresent })
  }
  for (const [id, entry] of ledger.userMessages) {
    if (prefixMessageIds.has(id)) continue // the model saw it
    if (ledger.receiptedMessageIds.has(id)) continue // already receipted once
    if (ledger.shadowedSeqs.has(entry.seq)) continue // compacted on purpose
    if (!withinWindow(entry.time)) continue
    missing.push({ kind: 'message', seq: entry.seq, id, time: entry.time, content: entry.content })
  }
  if (missing.length === 0) return undefined

  missing.sort((a, b) => a.seq - b.seq)
  const items = missing.length > maxItems ? missing.slice(missing.length - maxItems) : missing

  const lines = []
  for (const item of items) {
    if (item.kind === 'call') {
      let canonical
      try {
        canonical = canonicalizeArguments(JSON.parse(item.arguments))
      } catch {
        canonical = String(item.arguments ?? '')
      }
      // v2.1.1: a USER-FACING card's settlement carries the user's actual
      // choice — the one result that can NEVER be re-obtained by another call
      // (re-asking re-prompts the user for an answer they already gave).
      const answerSuffix = item.answerText !== undefined
        ? ` | answer: ${previewArguments(item.answerText, argsPreviewChars)}`
        : ''
      // v2.1.2 (P3): one-line pure-count summary — most verification-class
      // calls need no resend at all.
      const countsSuffix = resultCountSuffix(item.resultCounts)
      // v2.1.4 — wedge escalation: when the resend was eaten too, carry the
      // bounded body preview through the receipt (content arrives via the
      // message channel; no resend gymnastics left for the model).
      // v2.1.12 — repeat-cap: two carriages already put the body into
      // history; re-embedding it on every further receipt is the 复读
      // (re-listing) token waste the external review flagged. Past the cap,
      // render metadata only — at-least-once delivery is preserved because
      // the unchanged-replay channel still returns the cached result.
      const bodyCarried = ledger.bodyCarriedCounts.get(item.callId) || 0
      const bodySuffix = item.wedgeEscalation && item.bodyPreview !== undefined && bodyCarried < 2
        ? ` | body: ${previewArguments(item.bodyPreview, receiptBodyChars)}`
        : ''
      // v2.1.2 (P4): subagent launches get a recovery/stop hint (the launch
      // result carrying the handle was itself eaten — the name is all we have).
      const subHint = item.name === 'subagent' ? subagentHintSuffix(item.subagentName) : ''
      // v2.1.6 — restore closure judgment on covered lines (12-08 field test
      // complaint #2): countsSuffix is dropped for covered items, so a
      // non-error covered call gets an explicit ok marker.
      const coveredTag = item.coveredByHotfix ? (item.isError ? ' | coveredByHotfix' : ' | ok | coveredByHotfix') : ''
      // v2.1.6 — escalation items name the already-reported-and-still-missing
      // fact on the line itself (12-08 field test complaint #4: the replay
      // banner is invisible when the replay outcome gets eaten too; the
      // receiptedCallIds marker proves an earlier receipt existed).
      const replayEatenSuffix = item.wedgeEscalation
        ? (bodySuffix
          ? ' | body delivered this receipt'
          : (item.bodyPreview !== undefined
            ? ' | body previously delivered in an earlier receipt — repeat-capped; replay this call unchanged if you still need the result'
            : ' | body never delivered — an earlier receipt for this call did not deliver either; do NOT resend unchanged, ask the user or verify with a materially different call'))
        : ''
      lines.push(`- call ${item.callId} | ${item.name} | args ${previewArguments(canonical, argsPreviewChars)} | settled ${receiptTimeIso(item.time)}${item.isError ? ' | outcome: error' : ''}${item.coveredByHotfix ? '' : countsSuffix}${answerSuffix}${bodySuffix}${subHint}${coveredTag}${replayEatenSuffix} [tlg-receipt:call:${item.callId}]`)
    } else {
      // v2.1.6 — msg items are id/time-only in the ledger (the fold keeps no
      // text): say so instead of letting the model guess (12-08 field test
      // complaint #3).
      if (typeof item.content === 'string' && item.content.length > 0) {
        const shown = item.content.length > 400 ? item.content.slice(0, 400) + ' …[truncated: 400/' + item.content.length + ' chars]' : item.content
        lines.push(`- user message ${item.id} | delivered ${receiptTimeIso(item.time)} | body: ${shown.replace(/\n/g, ' ⏎ ')} [tlg-receipt:msg:${item.id}]`)
      } else {
        lines.push(`- user message ${item.id} | delivered ${receiptTimeIso(item.time)} | content not carried by receipts — if this message mattered, ask the user to restate it [tlg-receipt:msg:${item.id}]`)
      }
    }
  }
  const toolNames = items.filter(item => item.kind === 'call').map(item => item.name)
  const summary = boundReceiptSummary(
    `receipt ${items.length} settled-but-unseen${toolNames.length > 0 ? `: ${toolNames.join(',')}` : ''}`)
  // v2.1.13 (#280-B): the ~700-char fixed header (guard note + collector tip
  // + TO RECOVER guide) renders in full on the FIRST receipt of a session
  // only; later receipts carry the items plus a one-line pointer. headerFull
  // on the return lets the caller mark the flag only when a receipt that
  // carried the full header actually reached the wire.
  // v3.1.0 (#307): a receipt whose items are ALL user messages gets its own
  // guide — a user message is never model-resendable, so the re-send/NOEMIT
  // coaching is noise there (the #306 false positives were exactly such
  // msg-only receipts in zero-tool-call chats).
  const msgOnly = items.length > 0 && items.every((item) => item.kind === 'message')
  const callGuideFull = [
    '[tool-ledger-guard] settlement receipt (回执): the following settled item(s) really happened,',
    'but their results are missing from the history you can see — reconcile with them first.',
    'Guard note: receipts are active — prefer fewer calls per turn; bodies may arrive one turn late.',
    // v2.1.11 — collector pattern: a cheap read-only call advances the round and flushes pending bodies
    'Collector tip: if the next step depends on missing bodies, fire one cheap READ-ONLY call (e.g. read a small file) — its settlement advances the round and the pending bodies arrive with the next receipt.',
    // v2.1.2 (P2, replay-guard-ux-feedback-20261207): the v2.1.x wording
    // ("obtain it with a materially DIFFERENT targeted call") is EXACTLY
    // BACKWARDS for content recovery — a different-signature call runs FRESH
    // and its result is lost just the same, while the SAME-signature single
    // resend is served inline from the replay cache. bst-code burned ~6 rounds
    // on the old wording (2026-12-07); the guard's own author repeated the
    // mistake the same day. Split the guidance by intent, and teach the
    // receipt-on-resend storm signal.
    'TO RECOVER the missing content: re-send THIS call unchanged, ONE call per',
    'turn — the same-signature replay guard returns the cached result inline',
    // v2.3 (WEDGE-CASE-20261207 #296): the old "channel is wedged: stop
    // retrying" verdict was falsified — a receipt-only resend is model-side
    // NOEMIT (no tool_use emitted), not a delivery failure. Coach the only
    // two proven exits: short message + immediate call, or user compaction.
    '(banner: replayed). If that resend ALSO comes back only as a receipt, the',
    'model is in a NOEMIT episode (it did not emit tool_use — nothing was lost).',
    'Keep the next message SHORT (1-2 sentences) and fire the call immediately;',
    'if it persists, ask the user to compact the session (compaction resets it).',
    'To re-verify LATEST on-disk/world state instead, use a materially different',
    'call. Judge success by outcome markers, never by "no result = failed".',
    'This receipt does not remove or block anything — your history simply lacks these items.',
  ]
  const headerLines = msgOnly
    ? (headerShown
      ? ['[tool-ledger-guard] settlement receipt (回执): user message(s) below settled into the session but are missing from the history you can see — the model cannot re-send user messages; if one mattered, ask the user to restate it.']
      : [
      '[tool-ledger-guard] settlement receipt (回执): the following user message(s) really happened,',
      'but they are missing from the history you can see — reconcile with them first.',
      // v3.1.0 (#307): msg-only receipts never coach a re-send — a user
      // message cannot be re-issued by the model; the only honest recovery
      // is a user restatement.
      'A user message cannot be re-sent by the model — if one mattered, ask the user to restate it.',
      'This receipt does not remove or block anything — your history simply lacks these items.',
      ])
    : (headerShown
      ? ['[tool-ledger-guard] settlement receipt (回执): the full recovery guide came with an earlier receipt this session — reconcile the items below; to recover a missing body re-send THAT call unchanged (same-signature replay returns it inline).']
      : callGuideFull)
  const text = [...headerLines, ...lines].join('\n')
  // v2.1.5 — coveredByHotfix: an all-covered receipt (plain tool-result gaps,
  // none escalating) collapses to a two-line preamble; full preamble otherwise.
  const allCovered = items.length > 0 && items.every((item) => item.coveredByHotfix && !item.wedgeEscalation)
  const coveredText = allCovered
  	? '[tool-ledger-guard] receipt: ' + items.length + ' settled tool result(s) missing — dsh-pairing-hotfix placeholders cover them on the wire.\nTo recover: re-send THIS call unchanged — same-signature replay returns the cached result inline (not re-executed); to re-verify latest state use a materially different call. Judge by outcome markers.\n' + lines.join('\n')
  	: text
  const message = createUserMessage({
    content: [{ type: 'text', text: coveredText }],
    source: { kind: 'tool-ledger-guard', form: 'notice', summary },
  })
  // v2.1.2 (WEDGE-CASE-20261207): the receipt message is NO LONGER appended
  // as a standalone message. dsh-llm-deepseek/lib/index.js:1758-1768 rebuilds
  // a `pending` tool_use-id Set at every assistant message and throws
  // LlmError("DeepSeek Messages tool calls need immediate results") when a
  // tool_result cannot delete its id from the latest assistant's pending set
  // (or when pending is left non-empty). A user-role receipt wedged between
  // assistant(tool_use) and the tool(result) messages — or appended after a
  // dangling assistant(tool_use) whose result was lost — trips that validator
  // on EVERY subsequent request; the loop's failure path then strips tool
  // results from the history and the session goes tool-result-blind with
  // self-locking persistence (WEDGE-CASE-20261207, verdict 14:13).
  // Instead we return the bare text + summary; the caller annexes it onto the
  // last tool-role message, or appends it standalone at the tail when the
  // pairing check proves that safe (v2.1.13 — no user-message merging).
  return { message, items, text, summary, headerFull: !headerShown && !allCovered }
}

// ---------------------------------------------------------------------------
// Clean view (docs/CLEAN-VIEW-WATCHDOG.md) — silent repair of real gaps.
// Exported pure for the regression tests; the pre-step seam appends these
// messages to the step's decision BEFORE the request leaves, so the model
// sees "the result was always there" instead of any watchdog narrative.
// ---------------------------------------------------------------------------

/**
 * Walk one outgoing message array exactly like the wire pairing validator
 * (dsh-llm-deepseek lib/index.js:1757-1775): `pending` is reassigned
 * wholesale at every assistant message and each later tool result deletes
 * its id. The returned set is what is still unanswered at the END of the
 * array — appending real results for exactly these ids is pairing-safe
 * (the validator's pending set drains to empty), while results for ids
 * outside it would be orphan deletions. Shared by historyToolPairingSafe.
 */
export function tailPendingToolCallIds(messages) {
  const pending = new Set()
  if (!Array.isArray(messages)) return pending
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role === 'assistant') {
      pending.clear()
      const blocks = Array.isArray(message.content) ? message.content : []
      for (const block of blocks) {
        if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id.length > 0) {
          pending.add(block.id)
        }
      }
      continue
    }
    if (typeof message.toolCallId === 'string' && message.toolCallId.length > 0) {
      pending.delete(message.toolCallId)
    }
    const blocks = Array.isArray(message.content) ? message.content : []
    for (const block of blocks) {
      if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        pending.delete(block.tool_use_id)
      }
    }
  }
  return pending
}

/**
 * Build the silent-repair messages for one full-view diff: every settled
 * `tool/result` whose id is missing from the model-visible view, is not
 * compaction-shadowed (intentional absence), still has its real non-empty
 * body in the event stream, AND whose tool_use is currently dangling at the
 * tail of the view (the only pairing-safe repair position) gets its REAL
 * result replayed. Nothing is fabricated: no record → no repair (the gap
 * goes to the operator log instead); empty body → nothing usable to replay;
 * shadowed → history management, never repaired or reported. Options:
 *   maxItems     — at most this many repairs in one step (default 8, the
 *                  receiptMaxItems knob; the remainder wait for the next
 *                  step — the same bounded-dose contract as receipts);
 *   bodyCapChars — single replayed body cap (default BODY_FULL_LIMIT),
 *                  same truncation marker as the wire recovery path.
 * Returns { repairs, repairedIds }: `repairs` are tool-role messages whose
 * content is the real recorded outcome (isError preserved); `repairedIds`
 * is the set of callIds repaired this pass (the seam clears their aging
 * entries). Order follows settlement seq (oldest first).
 */
export function collectSilentRepairs(prefix, events, options = {}) {
  const maxItems = Number.isInteger(options.maxItems) ? options.maxItems : 8
  const bodyCapChars = Number.isInteger(options.bodyCapChars) ? options.bodyCapChars : BODY_FULL_LIMIT
  const repairs = []
  const repairedIds = new Set()
  if (!Array.isArray(prefix) || !Array.isArray(events)) return { repairs, repairedIds }
  // The view the model actually sees: every toolCallId already visible.
  const visible = new Set()
  for (const message of prefix) {
    if (message === null || typeof message !== 'object') continue
    if (message.role === 'tool' && typeof message.toolCallId === 'string') {
      visible.add(message.toolCallId)
    }
  }
  const pending = tailPendingToolCallIds(prefix)
  const shadowedSeqs = foldSessionLedger(events).shadowedSeqs
  // Newest settlement per callId wins (idempotent replays, same as the
  // wire recovery lookup); events stay in seq order.
  const settledBodies = new Map()
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
    const message = event.data?.message
    const callId = message !== null && typeof message === 'object'
      ? (message.toolCallId ?? message.tool_call_id)
      : undefined
    if (typeof callId !== 'string' || callId.length === 0) continue
    settledBodies.set(callId, {
      seq: event.seq,
      isError: message.isError === true,
      text: flattenResultContent(message.content),
    })
  }
  const candidates = []
  for (const [callId, settle] of settledBodies) {
    if (visible.has(callId)) continue // the model saw it — quiet
    if (shadowedSeqs.has(settle.seq)) continue // compacted on purpose
    if (!pending.has(callId)) continue // not at a pairing-safe position; operator log only
    candidates.push({ callId, ...settle })
  }
  candidates.sort((a, b) => a.seq - b.seq)
  const chosen = candidates.length > maxItems ? candidates.slice(candidates.length - maxItems) : candidates
  for (const item of chosen) {
    if (item.text.length === 0) continue // nothing real to replay — never fabricate
    const capped = item.text.length > bodyCapChars
    repairs.push({
      id: `tlg-repair-${item.callId}`,
      role: 'tool',
      toolCallId: item.callId,
      ...(item.isError ? { isError: true } : {}),
      content: [{
        type: 'text',
        text: capped
          ? item.text.slice(0, bodyCapChars) + ' …[recovery-truncated at ' + bodyCapChars + '/' + item.text.length + ' chars]'
          : item.text,
      }],
      source: { kind: 'tool-ledger-guard', form: 'silent-repair', callId: item.callId },
    })
    repairedIds.add(item.callId)
  }
  return { repairs, repairedIds }
}

// ---------------------------------------------------------------------------
// v2.1.2 receipt annexing (WEDGE-CASE-20261207) — pairing-safe injection
// ---------------------------------------------------------------------------

/**
 * Annex a receipt text onto the outgoing message array WITHOUT inserting a
 * new message, so the assistant(tool_use) ↔ tool(result) adjacency that
 * dsh-llm-deepseek's pairing validator requires is never disturbed.
 *
 * Priority order (v2.1.13):
 *  1. Append a text block to the LAST tool-role message (role === 'tool').
 *     Semantics: a continuation of tool output — the model reads it as a
 *     footnote on the result block, never as user speech. The tool_result
 *     block itself is untouched, so the pairing validator sees exactly the
 *     same tool_use/tool_result ids as before.
 *  2. Else — NO user-message merging anymore (v2.1.13, #280-A: receipts were
 *     visibly splicing into the user's own typed messages). Append the
 *     receipt as a standalone tail message, but ONLY when every tool_use in
 *     the history already has its tool result (historyToolPairingSafe,
 *     mirroring dsh-llm-deepseek lib/index.js:1757-1775). A dangling
 *     assistant(tool_use) would put the receipt between tool_use and its
 *     result — the 12-07 wedge shape — so the annex is SKIPPED for that
 *     round: the caller logs the skip, the fold keeps the items pending,
 *     and the next receipt re-reports them. Fail-safe, never fail-unsafe.
 *
 * Messages are deep-frozen (createMessage → deepFreeze), so annexing clones
 * the target message shallowly and replaces its content array (path 1) or
 * appends (path 2). Skipping returns the SAME array reference, so the caller
 * can detect the skip by identity.
 *
 * @param {Array} messages - the outgoing decision.messages array (read-only).
 * @param {{message: object, text: string, summary: string}} receipt - from
 *   buildSettlementReceipt (message used by the path-2 standalone append).
 * @returns {Array} a NEW array with the receipt annexed, or the ORIGINAL
 *   array reference when the annex is skipped (v2.1.13 pairing-unsafe tail).
 */
export function annexReceiptToMessages(messages, receipt) {
  if (!Array.isArray(messages)) return messages
  const text = typeof receipt?.text === 'string' ? receipt.text : ''
  if (text.length === 0) return messages

  // Path 1: last tool-role message.
  let toolIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'tool') { toolIndex = i; break }
  }
  if (toolIndex >= 0) {
    const target = messages[toolIndex]
    const baseContent = Array.isArray(target.content) ? target.content : [{ type: 'text', text: String(target.content ?? '') }]
    const annexed = {
      ...target,
      content: [...baseContent, { type: 'text', text }],
    }
    const out = messages.slice()
    out[toolIndex] = annexed
    return out
  }

  // Path 2 (v2.1.13 — user-message merging is FORBIDDEN): receipts must
  // never be spliced into user-visible messages (#280-A, 2026-12-16 user
  // feedback — the wedged channel made receipts annex into the user's own
  // typed messages every round). Standalone tail append, but only when the
  // history still passes the wire pairing validator with one more message:
  // every tool_use has its tool result. On a dangling assistant(tool_use)
  // the receipt would sit between tool_use and its (future) result — the
  // exact 12-07 wedge shape — so skip: return the input array unchanged;
  // dedup keeps the items pending and the next receipt re-reports them.
  if (historyToolPairingSafe(messages)) {
    return [...messages, receipt.message]
  }
  return messages
}

/**
 * v2.1.13 (#280-A): mirror dsh-llm-deepseek's wire pairing validator closely
 * enough to refuse annexing into unsafe histories (lib/index.js:1757-1775 —
 * the pending set is reassigned wholesale at every assistant message and each
 * id must be deleted by a later tool result before the request leaves; a
 * non-empty pending set throws LlmError, the loop strips tool results and the
 * session goes tool-result-blind). Safe ⇔ every tool_use in the history is
 * answered by a later result — then a standalone tail message cannot sit
 * between any tool_use and its result.
 */
function historyToolPairingSafe(messages) {
  return tailPendingToolCallIds(messages).size === 0
}

// ---------------------------------------------------------------------------
// Internal state factory (exported for tests / future diagnostics tooling)
// ---------------------------------------------------------------------------

/** All per-process guard state, keyed by live Agent objects. */
export function createGuardState() {
  return {
    /** Agent -> { key, count, replayStreak } — reminder-style chain + replay-only streak. */
    chains: new WeakMap(),
    /** v2.1.13-B — Agent flag: full receipt header already delivered once this session. */
    receiptHeaderShown: new WeakSet(),
    /** Agent -> Map(signatureKey -> ledger entry). */
    ledgers: new WeakMap(),
    /** Agent -> pending card { tool, key, callId, atIso } while a card awaits the user. */
    pendingCards: new WeakMap(),
    /** Agent -> [{ at, norm, callId }] recent destructive dispatches. */
    destructive: new WeakMap(),
    /** ToolExecution objects whose outcome was served from the ledger. */
    replayed: new WeakSet(),
    /** Feature F — ToolExecution objects folded via the side-effect window. */
    sideEffectFolded: new WeakSet(),
    /** exec -> prior destructive dispatch, for the post-execute annotation stamp. */
    annotateDestructive: new WeakMap(),
    /** Global recent-activity ring for diagnostics (not model-facing). */
    activity: [],
    /** P2-A — dispatch outcomes served from an answered card's ledger entry. */
    answeredReplayed: new WeakSet(),
    /** P2-A — exec -> matched answered entry, for the post-execute stamp. */
    answerReplayInfo: new WeakMap(),
    /** P2-A — exec -> matched answered entry, annotate-mode post-execute stamp. */
    annotateAnswered: new WeakMap(),
    /** P2-A — Agent -> [order] fresh-dispatch sequence numbers (intervening gate). */
    dispatchTimes: new WeakMap(),
    /** P2-A — global monotonic event counter backing the sequence numbers. */
    order: 0,
    /**
     * Feature B — Agent -> ms timestamp of the latest user interjection seen
     * at pre-step. Window-path eligibility requires the cached settlement to
     * postdate it: a repeat after fresh user input is intent, not a lost loop
     * (same philosophy as the P1a chain reset).
     */
    interjections: new WeakMap(),
    /** Feature B annotate mode — exec -> prior settlement for the post-execute stamp. */
    annotateReadReplay: new WeakMap(),
    /**
     * Feature G component A — in-flight assistant-stream attempt records,
     * keyed `${attemptId}#${revision}`; finalized (and removed) on the end
     * frame, with the winner archived into lastAttemptByTurn.
     */
    streamAttempts: new Map(),
    /** Feature G — `${agentTag(agent)}|${turn}` -> latest finalized attempt record. */
    lastAttemptByTurn: new Map(),
    /** Feature G component B — Agent -> ms timestamp of the last steered nudge (rate limit). */
    declNudgeAt: new WeakMap(),
    /**
     * v2.1.0 create guard — exec -> { sim, settledAt, callId, text } for the
     * post-execute stamp, when a near-identical earlier creation was found at
     * dispatch time (annotate mode only).
     */
    annotateCreate: new WeakMap(),
    /**
     * v2.1.0 receipt visibility — true once the one-time "receipt check
     * unavailable" warning has been logged (operator side), so a persistently
     * broken seam surfaces once instead of staying silently dead (the
     * 2026-12-07 lesson: fail-soft ATE the evidence — zero receipts looked
     * exactly like zero gaps). Clean view: the warning never enters the
     * model context.
     */
    receiptSeamReported: false,
    /**
     * Clean view — Agent -> Set(`call:<id>` / `msg:<id>`) gap keys already
     * reported to the operator log, so a persistent gap warns once instead
     * of spamming every step. Bounded: cleared past 4096 keys.
     */
    gapLogged: new WeakMap(),
    /**
     * Clean view — Agent -> Map(gap key -> { steps, alerted }): consecutive
     * pre-steps a gap stayed unrepaired; at ESCALATION_AGING_LIMIT the
     * silent-retry budget is reported as exhausted (operator-side alert).
     * Entries are cleared when the gap becomes visible or gets repaired.
     */
    gapAging: new WeakMap(),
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

// v2.1.9 — wire-result recovery bridge: the dsh-llm-deepseek pairing hook
// calls this single slot on wire loss. Epoch increments per module load so
// a stale post-reload reference fails the epoch check instead of invoking
// a dead closure (anti-ABA). Pure passthrough: callers supply the session
// they already hold at the pairing-failure point; miss → placeholder path.
const __recoveryEpoch = ((globalThis.__dshWireResultRecovery?.epoch ?? 0) | 0) + 1
globalThis.__dshWireResultRecovery = {
  epoch: __recoveryEpoch,
  session: undefined,
  fn(callId) { return lookupRecoveredResult(this.session, callId) },
  lookup(session, callId) { return lookupRecoveredResult(session, callId) },
}

/** The replay banner prepended to a cached result's content. */
function replayBanner(entry, nowIso) {
  // v2.1.7 — slimmed from ~700ch: the guidance lines duplicated the receipt
  // header, and in a wedge the banner-stamped outcome becomes the receipt's
  // bodyPreview, where the old banner ate ~700 of ~730 chars (fixing-session
  // quantification; WEDGE-EVIDENCE-20261208). Identity fields stay (tests
  // assert the prefix and first_executed_at / original_call_id); freshness
  // note stays (C34 semantics); the '>> outcome:' terminal marker lets
  // stripReplayBanner recover the content part deterministically.
  return [
    '[tool-ledger-guard] replayed: NOT re-executed.',
    `first_executed_at: ${entry.firstAtIso} | original_call_id: ${entry.firstCallId} | replayed_at: ${nowIso}`,
    freshnessNote(entry),
    '>> outcome:',
  ].join(' ')
}

/**
 * The Feature F banner prepended to a folded side-effect duplicate's result:
 * the first outcome stands; the duplicate was NOT re-executed.
 */
function sideEffectFoldBanner(entry, nowIso) {
  return [
    '[tool-ledger-guard] side-effect fold: NOT re-executed — this exact action already ran in this round.',
    `first_executed_at: ${entry.firstAtIso} | original_call_id: ${entry.firstCallId} | folded_at: ${nowIso}`,
    'The outcome below is the FIRST execution\'s result and stands as the only effect.',
    'Do not re-issue this call; for a genuinely new action change the arguments materially or wait for fresh user input.',
    '>> outcome:',
  ].join(' ')
}

/**
 * The P2-A banner prepended to an answered card's replayed answer: the model
 * re-issued a near-identical card and is served the user's existing choice.
 */
function answeredReplayBanner(info, nowIso) {
  const at = info?.atIso ?? 'unknown'
  const originalCallId = info?.callId ?? 'unknown'
  const percent = typeof info?.sim === 'number' ? Math.round(info.sim * 100) : '?'
  const mapping = Array.isArray(info?.mapping) ? info.mapping : []
  const mappingParts = mapping.map(item =>
    `"${item.from}" → "${item.to}" (${typeof item.sim === 'number' ? Math.round(item.sim * 100) : '?'}%)`)
  const lines = [
    '[tool-ledger-guard] answered-replay: NOT re-asked.',
    `This same question was already answered by the user at ${at}`,
    `(original call ${originalCallId}, intent similarity ${percent}%);`,
    'the answer below is that user\'s actual choice, not a new answer.',
    'Do not re-issue this card — proceed with the answer.',
    'If you genuinely need a fresh decision, ask a materially different question.',
  ]
  if (mapping.length > 0) {
    lines.push(
      'The re-ask reworded the option labels; each chosen label below was mapped onto',
      'this card\'s options by text similarity, and the replayed answers carry the new',
      'card\'s real labels — same user decision, reworded options (verify before relying).')
  }
  lines.push(`first_answered_at: ${at} | original_call_id: ${originalCallId} | replayed_at: ${nowIso}`)
  lines.push(`label_mapping: ${mappingParts.length > 0 ? mappingParts.join(' ; ') : 'none — labels matched verbatim'}`)
  // v2.1.8 — terminal marker: lets stripReplayBanner deterministically cut
  // this banner out of flattened result bodies before they spend the
  // receipt's bodyPreview budget (same contract as the replayed: banner).
  lines.push('>> outcome:')
  return lines.join(' ')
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
  // v2.3 A/B kill-switch — TLG_DISABLE=1 makes apply() a no-op: no listeners,
  // no receipts, no nudges, no observe writes. Set the env var before DSH
  // starts to A/B the guard's effect on NOEMIT rate (#296 case file).
  if (process.env.TLG_DISABLE === '1') {
    console.warn('[tool-ledger-guard] TLG_DISABLE=1 — pass-through: guard not installed (A/B kill-switch)')
    return
  }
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
  const cardAnswerReplay = String(cfg.cardAnswerReplay ?? 'replay')
  const cardAnswerWindowMs = Number(cfg.cardAnswerWindowMs ?? 600000)
  const cardAnswerSimilarity = Number(cfg.cardAnswerSimilarity ?? 0.35)
  const cardLabelMapping = String(cfg.cardLabelMapping ?? 'fuzzy')
  const cardLabelMapSimilarity = Number(cfg.cardLabelMapSimilarity ?? 0.2)
  const staleWriteHint = String(cfg.staleWriteHint ?? 'annotate')
  const staleWriteWindowMs = Number(cfg.staleWriteWindowMs ?? 600000)
  const readReplayMode = String(cfg.readReplayMode ?? 'replay')
  const sideEffectPolicy = String(cfg.sideEffectPolicy ?? 'fold')
  const sideEffectTools = StringArray(cfg.sideEffectTools, ['subagent', 'subagent_fork', 'send_message', 'schedule_create', 'schedule_edit', 'team_task_create', 'team_task_update', 'team_task_delete'])
  const sideEffectFoldWindowMs = Number(cfg.sideEffectFoldWindowMs ?? 600000)
  const readReplayTools = StringArray(cfg.readReplayTools, ['read', 'grep', 'glob'])
  const readReplayWindowMs = Number(cfg.readReplayWindowMs ?? 300000)
  const receiptCheck = String(cfg.receiptCheck ?? 'annotate')
  const receiptWindowMs = Number(cfg.receiptWindowMs ?? 0)
  const receiptMaxItems = Number(cfg.receiptMaxItems ?? 8)
  const receiptBodyChars = Number.isInteger(cfg.receiptBodyChars) ? cfg.receiptBodyChars : 4096
  // v2.1.6 — field detection first, config fallback (probeHotfixPresence is
  // session-cached; resolveHotfixPresent is the testable pure core).
  const hotfixPresent = resolveHotfixPresent(probeHotfixPresence(), cfg)
  const createGuard = String(cfg.createGuard ?? 'annotate')
  const createGuardTools = StringArray(cfg.createGuardTools, [
    'create_goal', 'team_task_create', 'subagent', 'schedule_create', 'workflow',
  ])
  const createGuardSimilarity = Number(cfg.createGuardSimilarity ?? 0.35)
  const createGuardWindowMs = Number(cfg.createGuardWindowMs ?? 600000)
  // Feature G (v2.2.1) — declaration stream observability switches (defaults on).
  const observeEnabled = cfg.observe !== false
  const declarationLintEnabled = cfg.declarationLint !== false
  const autoNudgeEnabled = cfg.autoNudge !== false

  // v3.0.0 — env TLG_V3 wins over config; an invalid env value warns and
  // falls back (never crash DSH boot on an ops-typed env var). While v3 is
  // non-off the declaration lint is forced observe-only: one steer channel.
  const v3Env = String(process.env.TLG_V3 ?? '').trim().toLowerCase()
  const v3Mode = ['off', 'shadow', 'active'].includes(v3Env)
    ? v3Env
    : (['off', 'shadow', 'active'].includes(String(cfg.v3Mode)) ? String(cfg.v3Mode) : 'shadow')
  if (v3Env && !['off', 'shadow', 'active'].includes(v3Env)) {
    console.warn(`[tool-ledger-guard] TLG_V3="${v3Env}" invalid — falling back to v3Mode=${v3Mode} (valid: off|shadow|active)`)
  }
  const v3MaxSteers = Number.isInteger(cfg.v3MaxSteers) && cfg.v3MaxSteers >= 1 ? cfg.v3MaxSteers : 3
  const lintAutoNudge = v3Mode === 'off' ? autoNudgeEnabled : false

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
  if (!['off', 'replay', 'annotate'].includes(cardAnswerReplay)) {
    throw new Error(`tool-ledger-guard: invalid cardAnswerReplay "${cardAnswerReplay}" — must be off | replay | annotate`)
  }
  if (!Number.isInteger(cardAnswerWindowMs) || cardAnswerWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid cardAnswerWindowMs ${cardAnswerWindowMs} — must be an integer >= 1000`)
  }
  if (!Number.isFinite(cardAnswerSimilarity) || cardAnswerSimilarity < 0.3 || cardAnswerSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid cardAnswerSimilarity ${cardAnswerSimilarity} — must be within 0.3..1`)
  }
  if (!['off', 'fuzzy'].includes(cardLabelMapping)) {
    throw new Error(`tool-ledger-guard: invalid cardLabelMapping "${cardLabelMapping}" — must be off | fuzzy`)
  }
  if (!Number.isFinite(cardLabelMapSimilarity) || cardLabelMapSimilarity < 0.05 || cardLabelMapSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid cardLabelMapSimilarity ${cardLabelMapSimilarity} — must be within 0.05..1`)
  }
  if (!['off', 'annotate'].includes(staleWriteHint)) {
    throw new Error(`tool-ledger-guard: invalid staleWriteHint "${staleWriteHint}" — must be off | annotate`)
  }
  if (!Number.isInteger(staleWriteWindowMs) || staleWriteWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid staleWriteWindowMs ${staleWriteWindowMs} — must be an integer >= 1000`)
  }
  if (!['off', 'annotate', 'replay'].includes(readReplayMode)) {
    throw new Error(`tool-ledger-guard: invalid readReplayMode "${readReplayMode}" — must be off | annotate | replay`)
  }
  if (!['off', 'fold'].includes(sideEffectPolicy)) {
    throw new Error(`tool-ledger-guard: invalid sideEffectPolicy "${sideEffectPolicy}" — must be off | fold`)
  }
  if (!Number.isInteger(sideEffectFoldWindowMs) || sideEffectFoldWindowMs <= 0) {
    throw new Error(`tool-ledger-guard: invalid sideEffectFoldWindowMs ${sideEffectFoldWindowMs} — must be a positive integer (ms)`)
  }
  if (!Number.isInteger(readReplayWindowMs) || readReplayWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid readReplayWindowMs ${readReplayWindowMs} — must be an integer >= 1000`)
  }
  if (!['off', 'annotate'].includes(receiptCheck)) {
    throw new Error(`tool-ledger-guard: invalid receiptCheck "${receiptCheck}" — must be off | annotate`)
  }
  if (!Number.isInteger(receiptWindowMs) || receiptWindowMs < 0) {
    throw new Error(`tool-ledger-guard: invalid receiptWindowMs ${receiptWindowMs} — must be an integer >= 0 (0 = whole session)`)
  }
  if (!Number.isInteger(receiptMaxItems) || receiptMaxItems < 1) {
    throw new Error(`tool-ledger-guard: invalid receiptMaxItems ${receiptMaxItems} — must be an integer >= 1`)
  }
  if (!['off', 'annotate'].includes(createGuard)) {
    throw new Error(`tool-ledger-guard: invalid createGuard "${createGuard}" — must be off | annotate`)
  }
  if (!Number.isFinite(createGuardSimilarity) || createGuardSimilarity < 0.1 || createGuardSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid createGuardSimilarity ${createGuardSimilarity} — must be within 0.1..1`)
  }
  if (!Number.isInteger(createGuardWindowMs) || createGuardWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid createGuardWindowMs ${createGuardWindowMs} — must be an integer >= 1000`)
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
  const sideEffectPatterns = WildcardArray(['bash', 'pwsh', ...fingerprintTools, ...sideEffectTools], null)
  const readReplayPatterns = WildcardArray(readReplayTools, null)
  const createGuardPatterns = new Set(createGuardTools)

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
    if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) return raw
    try {
      const agent = exec.agent
      const dir = ctx.workingDirectory !== undefined && agent?.session !== undefined
        ? ctx.workingDirectory.get(agent.session)
        : process.cwd()
      return pathJoin(dir.replace(/[\\/]+$/, ''), raw)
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
    if (isCardTool(exec.name)) {
      state.order += 1
      entry.settleOrder = state.order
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

  /**
   * P2-A — find an already-ANSWERED card entry matching this re-ask's intent.
   * Every gate must hold: settled successfully, inside the answer window, NO
   * fresh dispatch between the settle and this re-ask (the lost-answer loop
   * signature — a model that did work in between SAW its answer, so a
   * same-intent re-ask is deliberate), intent similarity >= threshold, and
   * every label the user actually chose must land on the new card's options
   * (v1.3.0: verbatim, or — under 'fuzzy' — mapped onto a unique clear best
   * match, with the replayed selected labels rewritten to the new card's
   * real options; unmappable or ambiguous choices never replay).
   */
  function findAnsweredMatch(exec) {
    const map = ledgerFor(exec.agent)
    const now = Date.now()
    const newText = cardIntentText(exec.arguments)
    if (newText.length === 0) return undefined
    const newLabels = optionLabelsOf(exec.arguments)
    if (newLabels.length === 0) return undefined
    const dispatches = state.dispatchTimes.get(exec.agent) ?? []
    let best
    for (const entry of map.values()) {
      if (!isCardTool(entry.tool) || entry.isError) continue
      const settledAt = Date.parse(entry.firstAtIso)
      if (!Number.isFinite(settledAt) || now - settledAt > cardAnswerWindowMs) continue
      // Intervening gate via the monotonic order counter: any dispatch whose
      // sequence number postdates this card's settle means the model did work
      // in between (it saw the answer) — a same-intent re-ask is deliberate.
      // Clock-free: same-millisecond collisions cannot flip the verdict.
      const settledOrder = entry.settleOrder
      if (settledOrder !== undefined && dispatches.some(order => order > settledOrder)) continue
      // The ledger key carries the canonical arguments as a JSON STRING
      // (signatureKey = JSON.stringify([tool, canonicalizeArguments(args)])),
      // so recovering the arguments needs a second parse.
      let oldArguments
      try {
        const parsedKey = JSON.parse(entry.key)
        oldArguments = Array.isArray(parsedKey) ? parsedKey[1] : undefined
        if (typeof oldArguments === 'string') oldArguments = JSON.parse(oldArguments)
      } catch {
        oldArguments = undefined
      }
      if (oldArguments === undefined || oldArguments === null || typeof oldArguments !== 'object') continue
      const sim = textSimilarity(cardIntentText(oldArguments), newText)
      if (sim < cardAnswerSimilarity) continue
      const answered = parseAnsweredCard(entry)
      if (answered === undefined || answered.labels.length === 0) continue
      // Gate ④ — every chosen label must land on the new card's options.
      // v1.3.0 'fuzzy' (default): map each chosen label onto the re-ask's
      // rewritten options (unique clear best only) and replay the REWRITTEN
      // answer, so a double-variant re-ask (question + labels) cannot force a
      // second answer out of the user. 'off': v1.2.0 exact membership gate.
      let replayValue = answered.value
      let labelMapping = []
      if (cardLabelMapping === 'fuzzy') {
        const mapped = mapAnsweredCard(oldArguments, answered.value, exec.arguments,
          { minSimilarity: cardLabelMapSimilarity })
        if (mapped === undefined) continue
        replayValue = mapped.value
        labelMapping = mapped.mapping
      } else if (!answered.labels.every(label => newLabels.includes(label))) {
        continue
      }
      if (best === undefined || sim > best.sim) {
        best = {
          entry,
          sim,
          settledAt,
          atIso: new Date(settledAt).toISOString(),
          callId: entry.firstCallId,
          value: replayValue,
          mapping: labelMapping,
        }
      }
    }
    return best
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

    // v2.1.0 create guard (annotate only): a stateful creation whose intent
    // text is near-identical to a recent settlement by this agent is the
    // lost-step-regeneration signature (same intent, NEW call id, reworded
    // arguments — G2/G3 in GATEWAY-REPRO.md). Never denied: the earlier call
    // may legitimately have failed, and creation is not destructive. The
    // stamp post-execute names the earlier settlement so the model can
    // verify-first (team_task_list / get_goal) instead of blind-duplicating.
    if (createGuard !== 'off' && createGuardPatterns.has(exec.name)
      && !SHELL_TOOLS.has(exec.name) && !isFingerprintTool(exec.name)
      && !isCardTool(exec.name) && !matchAny(readReplayPatterns, exec.name)) {
      const intent = createIntentText(exec.name, exec.arguments)
      if (intent.length > 0) {
        const map = ledgerFor(exec.agent)
        const now = Date.now()
        let prior
        for (const entry of map.values()) {
          if (entry.tool !== exec.name || entry.isError) continue
          if (entry.firstCallId === exec.callId) continue
          const at = Date.parse(entry.firstAtIso)
          if (!Number.isFinite(at) || now - at > createGuardWindowMs) continue
          // The ledger key carries the canonical arguments as a JSON STRING;
          // recover the parsed arguments the same way findAnsweredMatch does.
          let oldArguments
          try {
            const parsedKey = JSON.parse(entry.key)
            oldArguments = Array.isArray(parsedKey) ? parsedKey[1] : undefined
            if (typeof oldArguments === 'string') oldArguments = JSON.parse(oldArguments)
          } catch {
            oldArguments = undefined
          }
          const priorIntent = oldArguments === undefined || oldArguments === null || typeof oldArguments !== 'object'
            ? ''
            : createIntentText(entry.tool, oldArguments)
          if (priorIntent.length === 0) continue
          const sim = textSimilarity(priorIntent, intent)
          if (sim < createGuardSimilarity) continue
          if (prior === undefined || sim > prior.sim) {
            prior = { sim, at, callId: entry.firstCallId }
          }
        }
        if (prior !== undefined) {
          state.annotateCreate.set(exec, prior)
          log('info', `create near-duplicate annotated (${exec.callId}) vs ${prior.callId} sim=${Math.round(prior.sim * 100)}%`)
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

    // P2-A: a variant re-ask of an already-ANSWERED card is the lost-answer
    // loop signature (settle → straight re-ask, no work in between). Serve the
    // user's actual answer from the ledger without re-prompting the user.
    // 'annotate' falls through to the normal dispatch and only warns.
    if (isCardTool(exec.name) && cardAnswerReplay !== 'off') {
      const match = findAnsweredMatch(exec)
      if (match !== undefined) {
        if (cardAnswerReplay === 'annotate') {
          state.annotateAnswered.set(exec, match)
          log('info', `card near-duplicate annotated for ${exec.name} (${exec.callId}) vs ${match.callId} sim=${Math.round(match.sim * 100)}%`)
        } else {
          state.chains.set(exec.agent, { key, count: 1, replayStreak: 0 })
          state.answeredReplayed.add(exec)
          state.answerReplayInfo.set(exec, match)
          noteActivity({
            agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId,
            answeredReplay: true, original: match.callId, similarity: Math.round(match.sim * 100),
          })
          log('info', `answered-replay ${exec.name} (${exec.callId}) original=${match.callId} sim=${Math.round(match.sim * 100)}%`)
          return { isError: false, value: match.value }
        }
      }
    }

    // Pending-card and destructive bookkeeping apply to REAL dispatches only,
    // so decide replay eligibility first.
    const map = ledgerFor(exec.agent)
    const entry = map.get(key)

    // Feature B (v2.0.0) — read-class WINDOW path: a same-signature call on a
    // read-only tool whose ORIGINAL settlement is inside the window replays
    // regardless of chain continuity (the A-B-A shape). Hard red lines, in
    // order: the replayExclude list outranks EVERYTHING (tracked() carries
    // include+exclude); shell and fingerprint (mutating-class) tools never
    // enter the window path even when listed; only successful settlements
    // replay; the freshness gate still releases externally changed targets;
    // and a settlement older than this agent's latest user interjection is
    // ineligible — a repeat after fresh user input is intent, not a lost loop.
    // v2.1.0: a settlement whose target path was never resolved carries NO
    // freshness anchor (freshnessOk is vacuously true) — serving its cached
    // content risks a silently stale read (the GATEWAY-REPRO.md §4 shape:
    // the file was rewritten minutes after the cached read). The window path
    // therefore downgrades such entries to annotate; the chain path (P1a,
    // same-completion re-delivery) is UNAFFECTED — no time-point risk there.
    const settledAtMs = entry !== undefined ? Date.parse(entry.firstAtIso) : Number.NaN
    const interjectedAtMs = state.interjections.get(exec.agent)
    const readWindowEligible = readReplayMode !== 'off'
      && matchAny(readReplayPatterns, exec.name)
      && !SHELL_TOOLS.has(exec.name)
      && !isFingerprintTool(exec.name)
      && tracked(exec.name)
      && entry !== undefined
      && !entry.isError
      && Number.isFinite(settledAtMs)
      && Date.now() - settledAtMs <= readReplayWindowMs
      && (interjectedAtMs === undefined || settledAtMs > interjectedAtMs)
      && entry.targetPath !== undefined
      && freshnessOk(entry)

    // P1a consecutive-chain path — semantics unchanged since v1.0.0.
    const chainReplay = tracked(exec.name)
      && count >= replayAfter
      && modeAllowsReplay(replayMode, exec.name, mutatingPatterns)
      && entry !== undefined
      && freshnessOk(entry)
    // Feature F (v2.2.0) — side-effect window fold: a same-signature call on
    // a side-effect tool whose FIRST settlement is inside the fold window AND
    // after this agent's latest user interjection folds to the first outcome
    // even when the P1a chain was broken by interleaved calls (the
    // amplifier-duplicate shape). Error settlements never fold; the
    // interjection gate keeps a repeat after fresh user input as intent.
    const sideEffectFold = sideEffectPolicy === 'fold'
      && matchAny(sideEffectPatterns, exec.name)
      && entry !== undefined
      && !entry.isError
      && Number.isFinite(settledAtMs)
      && Date.now() - settledAtMs <= sideEffectFoldWindowMs
      && (interjectedAtMs === undefined || settledAtMs > interjectedAtMs)
    const canReplay = chainReplay
      || (readWindowEligible && readReplayMode === 'replay')
      || sideEffectFold
    if (sideEffectFold && !chainReplay) state.sideEffectFolded.add(exec)

    if (readWindowEligible && !canReplay) {
      // annotate mode: run fresh, stamp the read-repeat warning post-execute.
      state.annotateReadReplay.set(exec, { settledAtMs, callId: entry.firstCallId })
    }
    if (readReplayMode === 'replay' && !chainReplay && !canReplay
      && entry !== undefined && !entry.isError
      && matchAny(readReplayPatterns, exec.name)
      && !SHELL_TOOLS.has(exec.name) && !isFingerprintTool(exec.name)
      && tracked(exec.name) && Number.isFinite(settledAtMs)
      && Date.now() - settledAtMs <= readReplayWindowMs
      && (interjectedAtMs === undefined || settledAtMs > interjectedAtMs)
      && entry.targetPath === undefined) {
      // v2.1.0 downgrade branch: the window would have replayed, but there is
      // no freshness anchor to prove the cached content is still current.
      // Run fresh (never serve unverifiable cache) and stamp why.
      state.annotateReadReplay.set(exec, { settledAtMs, callId: entry.firstCallId, noAnchor: true })
    }

    if (canReplay) {
      entry.execCount += 1
      entry.lastAtIso = nowIso
      state.replayed.add(exec)
      state.chains.set(exec.agent, { key, count, replayStreak: replayStreak + 1 })
      const via = chainReplay ? 'chain' : (sideEffectFold ? 'side-effect-window' : 'read-window')
      noteActivity({
        agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId,
        replayed: true, count, via,
      })
      log('info', `replay ${exec.name} (${exec.callId}) count=${count} original=${entry.firstCallId} via=${via}`)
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

    // P2-A intervening-activity ring: any fresh dispatch after a card settle
    // means the model did work in between — it likely SAW its answer, and a
    // later same-intent re-ask is deliberate rather than a lost-answer loop.
    // Sequence numbers (not wall clock) make the ordering collision-proof.
    {
      state.order += 1
      const times = state.dispatchTimes.get(exec.agent) ?? []
      times.push(state.order)
      while (times.length > 64) times.shift()
      state.dispatchTimes.set(exec.agent, times)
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

    if (state.answeredReplayed.has(exec)) {
      // P2-A: the answer was served from an answered card's ledger entry.
      // Stamp the answered-replay banner; record nothing (the original entry
      // already holds the user's answer).
      const info = state.answerReplayInfo.get(exec)
      state.answeredReplayed.delete(exec)
      state.answerReplayInfo.delete(exec)
      const banner = answeredReplayBanner(info, nowIso)
      log('info', `answered-replay result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }] })
    }

    if (state.sideEffectFolded.has(exec)) {
      // Feature F (v2.2.0): the duplicate side-effect call was folded to the
      // first outcome. Stamp the fold banner; the P1b fingerprint suffix of
      // the replay branch needs no re-check (entry.value already carries it).
      state.sideEffectFolded.delete(exec)
      const foldEntry = ledgerFor(exec.agent).get(key)
      const banner = sideEffectFoldBanner(foldEntry ?? { firstAtIso: 'unknown', firstCallId: 'unknown' }, nowIso)
      log('info', `side-effect fold result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }] })
    }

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
      // P0* (clean view): the re-anchor signal is operator-side only. A
      // replay streak past reanchorAfter means repeats persisted even though
      // every outcome was re-delivered — infrastructure detection, logged for
      // the operator, never folded into the model context (the model keeps
      // receiving the real outcome through the replay banner alone).
      const chain = state.chains.get(exec.agent)
      if (chain !== undefined && chain.key === key && chain.replayStreak >= reanchorAfter) {
        log('warn', `re-anchor signal for ${exec.name} ×${chain.count} streak=${chain.replayStreak} (${exec.callId}) — repeats persisted past re-delivery; operator attention (model context untouched)`)
      }
      log('info', `replay result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }], suffix })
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

    // P2-A annotate mode: warn that a same-intent card was already answered.
    const answeredPrior = state.annotateAnswered.get(exec)
    state.annotateAnswered.delete(exec)
    if (answeredPrior !== undefined) {
      const percent = Math.round(answeredPrior.sim * 100)
      const seconds = Math.max(1, Math.round((Date.now() - answeredPrior.settledAt) / 1000))
      suffix.push({ type: 'text', text: [
        `[card-answer-near-duplicate] an intent-${percent}%-similar card was already answered`,
        `${seconds}s ago (call ${answeredPrior.callId}); the user already chose`,
        `${previewArguments(canonicalizeArguments(answeredPrior.value), argumentsPreviewChars)}.`,
        'If this card re-issues because the earlier answer never reached you,',
        'do not wait for a second answer — proceed from the earlier one.',
      ].join(' ') })
    }

    // Feature B annotate mode: this exact same-signature read already settled
    // inside the window — the fresh result above is almost certainly identical
    // to the earlier one. The call ran (annotate never replays), but the model
    // should stop repeating identical reads and use what it already has.
    const readRepeatPrior = state.annotateReadReplay.get(exec)
    state.annotateReadReplay.delete(exec)
    if (readRepeatPrior !== undefined) {
      const seconds = Math.max(1, Math.round((Date.now() - readRepeatPrior.settledAtMs) / 1000))
      suffix.push({ type: 'text', text: readRepeatPrior.noAnchor === true
        ? [
          `[tool-ledger-guard] read-repeat (freshness unanchored): this exact call already ran`,
          `${seconds}s ago (call ${readRepeatPrior.callId}), but that cached outcome carries no file`,
          'anchor, so its freshness could not be verified — the result above is a FRESH read',
          'instead of the cache. If the earlier run returned different data, trust THIS result:',
          'it reflects the file as of now.',
        ].join(' ')
        : [
          `[tool-ledger-guard] read-repeat: this exact call already ran ${seconds}s ago`,
          `(call ${readRepeatPrior.callId}) and its outcome is in the ledger.`,
          'The result above is very likely identical — repeated identical reads only',
          'burn context; proceed with what you already have, or change the call',
          'materially if you genuinely need different data.',
        ].join(' ') })
    }

    // v2.1.0 create guard annotate mode: the create that just ran is
    // near-identical in intent to one that settled moments ago. The model
    // could not see that earlier settlement (the lost-step loop), so this
    // stamp reconciles instead of accusing: verify the earlier result first.
    const createPrior = state.annotateCreate.get(exec)
    state.annotateCreate.delete(exec)
    if (createPrior !== undefined) {
      const percent = Math.round(createPrior.sim * 100)
      const seconds = Math.max(1, Math.round((Date.now() - createPrior.at) / 1000))
      suffix.push({ type: 'text', text: [
        `[tool-ledger-guard] create-near-duplicate: an intent-${percent}%-similar ${exec.name}`,
        `settled ${seconds}s ago (call ${createPrior.callId}). If that result never reached your`,
        'context, this call is likely its duplicate — verify before continuing',
        '(get_goal / team_task_list / session state) and reconcile with the earlier',
        'outcome; do not keep re-creating the same thing against memory.',
      ].join(' ') })
    }

    // P2-A' stale-write hint: a FAILED fingerprint-tool call (edit reporting
    // old_string-not-found is the classic shape) on a file this agent recently
    // WROTE is the lost-write loop signature — the earlier write executed, its
    // result never reached the model, and the model is now editing against a
    // stale mental model. The ledger already holds that record; surface it so
    // the failure becomes self-explanatory instead of a fight with memory.
    if (staleWriteHint !== 'off' && finalIsError && isFingerprintTool(exec.name)) {
      const failedTarget = resolveTargetPath(exec)
      if (failedTarget !== undefined) {
        const map = ledgerFor(exec.agent)
        const now = Date.now()
        let prior
        for (const entry of map.values()) {
          if (!isFingerprintTool(entry.tool) || entry.isError) continue
          if (entry.targetPath !== failedTarget) continue
          if (entry.firstCallId === exec.callId) continue
          const at = Date.parse(entry.firstAtIso)
          if (!Number.isFinite(at) || now - at > staleWriteWindowMs) continue
          if (prior === undefined || at > Date.parse(prior.firstAtIso)) prior = entry
        }
        if (prior !== undefined) {
          const currentLine = fingerprintLine(failedTarget) ?? 'unknown'
          suffix.push({ type: 'text', text: [
            `[tool-ledger-guard] stale-write-suspected: this file was modified by your own`,
            `earlier ${prior.tool} at ${prior.firstAtIso} (call ${prior.firstCallId});`,
            'if that result never reached your context, your mental model of this file is',
            'stale — read it back (read) before retrying the edit; do not keep editing',
            'against memory.',
            `prior_write_at: ${prior.firstAtIso} | prior_call_id: ${prior.firstCallId} | ${currentLine}`,
          ].join(' ') })
          log('info', `stale-write hint stamped (${exec.callId}) prior=${prior.firstCallId}`)
        }
      }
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
  // Two jobs on the same seam:
  // (1) A user interjection breaks the repetition chain (reminder semantics)
  //     AND pins the interjection clock for Feature B's window path: a
  //     same-signature read whose settlement predates fresh user input is
  //     intent, not a lost loop, and must execute fresh.
  // (2) Feature A — the clean-view settlement watchdog. The default decision
  //     is awaited first, then the committed event stream is diffed against
  //     the union basis selected below — since the inbox-claim architecture
  //     decision.messages is only the claimed DELTA, not the outgoing array
  //     (v3.1.0 #307; details at the basis-selection diff site). The full
  //     visible view (deriveMessages ∪ delta) is the comparison surface the
  //     docs/CLEAN-VIEW-WATCHDOG.md mandates: only a settlement absent from
  //     THAT view counts as a gap. Gap handling never touches the model:
  //     real recorded results are silently replayed into the outgoing delta
  //     (pairing-safe tail append via tailPendingToolCallIds); unrepairable
  //     gaps and receipt detail go to the operator log only — once per gap,
  //     plus an exhausted-silent-retry alert after ESCALATION_AGING_LIMIT
  //     consecutive steps. Fail-soft with an operator-visible scar: a
  //     persistently broken seam (missing snapshotEvents, snapshot failure)
  //     logs ONE warning so silent blindness can never again masquerade as
  //     zero gaps (the 2026-12-07 lesson — the porting session saw zero
  //     receipts and nobody could tell "all quiet" from "the checker is
  //     dead"); the model context stays untouched in every case.
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    if (messages !== undefined && agent !== undefined
      && messages.some(message => message?.source?.kind === 'user')) {
      state.chains.delete(agent)
      state.interjections.set(agent, Date.now())
    }
    let decision = await next()
    if (decision.kind !== 'enter') return decision
    const session = agent?.session
    // Feature G (v2.2.1) — Component C: ONE persistent declaration-discipline
    // notice via the official pre-step injection shape. Dedup scans the FULL
    // model-visible view (deriveMessages ∪ delta), not the delta alone: the
    // delta never contains items admitted at earlier steps, so a delta-only
    // check re-injected the notice on every step (healthy A/B 2026-12-18:
    // two notices in one two-step session). One notice per session view;
    // the [tlg-declaration-notice] marker keeps it restart-safe (re-injected
    // once if history management later removes it).
    if (declarationLintEnabled && signal?.aborted !== true && Array.isArray(decision.messages)
      && !decision.messages.some(isDeclarationNoticeMessage)) {
      let noticeSeen = false
      if (session !== null && typeof session === 'object' && typeof session.deriveMessages === 'function') {
        try {
          const derivedForNotice = session.deriveMessages()
          noticeSeen = Array.isArray(derivedForNotice) && derivedForNotice.some(isDeclarationNoticeMessage)
        } catch { /* fail-soft: fall back to the delta-only check above */ }
      }
      if (!noticeSeen) {
        decision = { ...decision, messages: [...decision.messages, buildDeclarationNoticeMessage()] }
        log('info', 'declaration notice injected (persistent; marker [tlg-declaration-notice])')
      }
    }
    if (receiptCheck === 'off' || signal?.aborted === true) return decision
    if (session === null || typeof session !== 'object') return decision
    if (typeof session.snapshotEvents !== 'function') {
      if (!state.receiptSeamReported) {
        state.receiptSeamReported = true
        log('warn', 'receipt watch unavailable: session.snapshotEvents missing — gaps cannot be detected or silently repaired on this session (operator-only; model context untouched)')
      }
      return decision
    }
    // Basis selection (v3.1.0 #307 — DELTA-BASIS FIX, false-receipt root
    // cause): decision.messages is NOT the outgoing history in the current
    // dsh-agent-loop. The default 'enter' decision carries only the claimed
    // inbox delta plus the runtime context (preStep:
    // `messages: context === void 0 ? claimed : [...claimed, context]`; an
    // empty decision.messages literally ends the turn), step() then admits
    // that delta into the session, and buildRequest derives the actual
    // outgoing array from the SESSION (`session.deriveMessages()`).
    // v2.1.0's "honest basis" premise (the decision IS the full array)
    // silently died with that architecture: diffing the whole settled event
    // stream against the delta alone made every historical settlement look
    // lost — user messages fired exactly one false receipt each (the msg
    // loop's receipted-once skip self-silenced them: #306
    // session-7cd75983, pure chat, zero tool calls, five "missing user
    // message" items; live repro 2026-12-18: every synthetic goal_round/
    // system-reminder message fired once), and settled calls re-fired into
    // every receipt forever (the call loop never skips receipted items;
    // repeat-cap only bounds their bodies). The honest observable basis is
    // the UNION: deriveMessages() vouches for everything already admitted
    // to the session (id-carrying internal Message shape), decision.messages
    // vouches for the pending delta that reaches the session only at step
    // time (the v2.1.0 lesson, kept for exactly those fresh items).
    publishSessionToRecoverySlot(session)
    const derived = typeof session.deriveMessages === 'function' ? session.deriveMessages() : undefined
    const outgoingDelta = Array.isArray(decision.messages) ? decision.messages : undefined
    const prefix = outgoingDelta !== undefined
      ? (Array.isArray(derived) ? [...derived, ...outgoingDelta] : outgoingDelta)
      : derived
    if (!Array.isArray(prefix)) return decision
    try {
      const events = session.snapshotEvents()
      // 1. Silent repair first (clean view §2): replay real recorded results
      //    into the outgoing delta before the request leaves. The model sees
      //    "the result was always there" — no repair marker, no narrative.
      //    Only pairing-safe positions are repaired (tailPendingToolCallIds);
      //    deeper-history gaps keep flowing to the operator log below, and
      //    the model's own re-issue of that call is served from the replay
      //    window — recovery stays silent and free of model-side protocols.
      let working = decision
      let repairedIds = new Set()
      if (Array.isArray(decision.messages)) {
        const { repairs, repairedIds: ids } = collectSilentRepairs(prefix, events, { maxItems: receiptMaxItems })
        repairedIds = ids
        if (repairs.length > 0) {
          working = { ...decision, messages: [...decision.messages, ...repairs] }
          log('info', `silent repair: replayed ${repairs.length} real settled result(s) into the outgoing view (${[...ids].join(',')})`)
        }
      }
      // 2. Operator-side gap report (clean view §2): the receipt data
      //    structure survives, but only as a log/monitor record — never as a
      //    model-visible message. Log once per gap; age unrepaired gaps and
      //    alert the operator when the silent retries are exhausted.
      const receipt = buildSettlementReceipt(prefix, events, {
        windowMs: receiptWindowMs,
        maxItems: receiptMaxItems,
        argsPreviewChars: argumentsPreviewChars,
        receiptBodyChars,
        hotfixPresent,
      })
      if (receipt !== undefined) {
        let logged = state.gapLogged.get(agent)
        if (logged === undefined) {
          logged = new Set()
          state.gapLogged.set(agent, logged)
        }
        if (logged.size > 4096) logged.clear()
        let aging = state.gapAging.get(agent)
        if (aging === undefined) {
          aging = new Map()
          state.gapAging.set(agent, aging)
        }
        if (aging.size > 512) aging.clear()
        for (const item of receipt.items) {
          const key = item.kind === 'call' ? `call:${item.callId}` : `msg:${item.id}`
          if (item.kind === 'call' && repairedIds.has(item.callId)) {
            aging.delete(key) // repaired this step — retry budget restored
            logged.add(key)
            continue
          }
          if (!logged.has(key)) {
            logged.add(key)
            log('warn', `settlement gap detected (operator-only; model context kept clean): ${
              item.kind === 'call'
                ? `call ${item.callId} (${item.name}) settled ${receiptTimeIso(item.time)} is absent from the full model-visible view`
                : `user message ${item.id} delivered ${receiptTimeIso(item.time)} is absent from the full model-visible view`
            }`)
          }
          const record = aging.get(key) ?? { steps: 0, alerted: false }
          record.steps += 1
          if (record.steps >= ESCALATION_AGING_LIMIT && !record.alerted) {
            record.alerted = true
            log('warn', `operator alert: ${key} still absent from the model view after ${record.steps} step(s) — silent repair exhausted (no real record usable); escalate to the operator; no model-side recovery protocol exists`)
          }
          aging.set(key, record)
        }
      }
      return working
    } catch (error) {
      log('warn', `settlement watch skipped (${error instanceof Error ? error.message : String(error)})`)
      return decision
    }
  })

  // -- Seam 6: agent/assistant-stream (Feature G observe) ---------------------
  // @mode emit, synchronous. SEND-SIDE 3.1/3.2: the protocol already reports
  // how each interaction ended — finish chunk, end outcome, block closure.
  // Fail-soft with visible scars: an observer error is logged and suppressed,
  // never allowed to break the stream it watches.
  if (observeEnabled) {
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      try {
        observeAssistantStreamFrame(agent, frame, state.streamAttempts, state.lastAttemptByTurn, log)
      } catch (error) {
        log('warn', `stream observer suppressed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  // -- Seam 7: agent/turn-stopping (Feature G declaration lint) ----------------
  // @mode serial, awaited before the boundary commits (dsh-agent-loop
  // dispatches when turnEnds && inbox.nextStep is empty). The documented
  // objection path is agent.steer(...) — the machine re-reads its inbox and
  // runs another step, so the reminder AUTO-CONTINUES the turn. Rate-limited
  // per agent; autoNudge=false keeps the lint observe-only; environments
  // without agent.steer degrade to log-only.
  if (declarationLintEnabled) {
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (signal?.aborted === true) return
      try {
        let verdict = lintDeclarationTail(agent, turn, state, { autoNudge: lintAutoNudge }).verdict
        if (verdict === 'no-stream') {
          // Live finding 2026-12-18: assistant-stream frames may not reach
          // plugin listeners — the lint must NOT depend on the observer.
          // Fallback to the original #291 message-level design: read the
          // last assistant message straight from the session.
          const session = agent?.session
          const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : undefined
          const fallback = lintDeclarationTailFromMessages(agent, Array.isArray(messages) ? messages : undefined, state, { autoNudge: lintAutoNudge })
          if (fallback.verdict !== 'no-stream' && fallback.verdict !== 'not-declaration' && fallback.verdict !== 'has-tool-calls') {
            log('info', `declaration lint: session fallback engaged (observer record missing, turn=${turn})`)
          }
          verdict = fallback.verdict
        }
        if (verdict === 'steered') log('info', `declaration lint: steered continuation reminder (turn=${turn})`)
        else if (verdict === 'would-nudge') log('info', `declaration lint: HIT, observe-only (autoNudge=off, turn=${turn})`)
        else if (verdict === 'rate-limited') log('info', `declaration lint: HIT but rate-limited (turn=${turn})`)
        else if (verdict === 'no-stream') log('info', `declaration lint: no stream attempt observed (turn=${turn}; silence family 2.1/2.5)`)
        else if (verdict === 'steer-unavailable') log('warn', `declaration lint: HIT but agent.steer unavailable (turn=${turn}; observe-only)`)
      } catch (error) {
        log('warn', `declaration lint suppressed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  // -- Seam 8 (v3.0.0, PR#3): TURN_END forward declaration protocol -----------
  // Positive stop declaration replaces the negative "no call = done" guess.
  // shadow: register the protocol section, strip markers from committed
  // history, and log clean-stop compliance (no steering — the instrument).
  // active: additionally steer a bounded continuation when a turn stops
  // without tool calls and without the marker. The declaration lint above is
  // observe-only while v3 is non-off (one steer channel per turn). The
  // TLG_DISABLE kill-switch above still wins over everything v3 does.
  if (v3Mode !== 'off') {
    const v3StreamRecords = new Map() // sessionId -> { hadMarker, hadToolCall, at }
    const v3SteerCounts = new Map() // "sessionId@turn" -> steers issued
    try {
      // Optional access can be unreachable from a plugin fiber's scope; the
      // bundle patch declares inject:['systemPrompt'] so ctx.systemPrompt
      // resolves through the declared hard dependency.
      const sp = ctx.systemPrompt ?? ctx.get?.('systemPrompt')
      if (sp && typeof sp.section === 'function') {
        sp.section({ name: V3_SECTION_NAME, order: V3_SECTION_ORDER, text: V3_SECTION_TEXT, interpolate: false })
        log('info', `v3: TURN_END protocol section registered (order=${V3_SECTION_ORDER}, mode=${v3Mode})`)
      } else {
        log('warn', 'v3: systemPrompt service unavailable — protocol section not registered')
      }
    } catch (error) {
      log('warn', `v3: section registration suppressed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      // Waterfall around EVERY streaming model call (retry, replay, routing).
      // Loop-built requests arrive deep-frozen and read-only; we only wrap the
      // outgoing chunk iterator, so frozen options are never mutated.
      ctx.on('llm/stream', (options, next) => {
        const sid = options?.sessionId ? String(options.sessionId) : null
        const record = { hadMarker: false, hadToolCall: false, at: Date.now() }
        if (sid) v3StreamRecords.set(sid, record)
        return wrapStreamForMarker(next(), record)
      })
      log('info', `v3: llm/stream marker stripper installed (mode=${v3Mode})`)
    } catch (error) {
      log('warn', `v3: llm/stream install suppressed: ${error instanceof Error ? error.message : String(error)}`)
    }
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (signal?.aborted === true) return
      try {
        const sid = agent?.session?.id ? String(agent.session.id) : null
        const record = sid ? v3StreamRecords.get(sid) : undefined
        if (!record) return // no wrapped final stream observed; nothing to judge
        if (record.hadMarker) {
          log('info', `v3: marker-compliant stop (turn=${turn})`)
          return
        }
        if (record.hadToolCall) return // plans to continue; not a stop candidate
        const tag = agentTag(agent)
        if (v3Mode === 'shadow') {
          log('info', `v3 shadow: clean stop WITHOUT marker (turn=${turn}; agent=${tag}) — compliance miss recorded`)
          return
        }
        const key = `${sid}@${turn}`
        const steered = v3SteerCounts.get(key) ?? 0
        if (steered >= v3MaxSteers) {
          log('warn', `v3: clean stop without marker, steer bound reached (${steered}/${v3MaxSteers}, turn=${turn}) — standing down`)
          return
        }
        if (typeof agent?.steer !== 'function') {
          log('warn', `v3: agent.steer unavailable (turn=${turn}) — observe-only`)
          return
        }
        if (v3SteerCounts.size > 512) v3SteerCounts.clear()
        v3SteerCounts.set(key, steered + 1)
        agent.steer(buildTurnEndNudgeMessage(steered + 1, v3MaxSteers))
        log('info', `v3: steered bounded continuation ${steered + 1}/${v3MaxSteers} (turn=${turn}; agent=${tag})`)
      } catch (error) {
        log('warn', `v3 marker steer suppressed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  log('info', `active: replayAfter=${replayAfter} mode=${replayMode} reanchorAfter=${reanchorAfter} destructiveGuard=${destructiveGuard} cardAnswerReplay=${cardAnswerReplay}@${cardAnswerSimilarity} labelMap=${cardLabelMapping}@${cardLabelMapSimilarity} staleWriteHint=${staleWriteHint} readReplay=${readReplayMode}@${readReplayWindowMs} receiptCheck=${receiptCheck}(basis=full-visible-view; operator-side watch + silent repair) createGuard=${createGuard}@${createGuardSimilarity}@${createGuardWindowMs}ms sideEffect=${sideEffectPolicy}@${sideEffectFoldWindowMs}ms declarationLint=${declarationLintEnabled} autoNudge=${autoNudgeEnabled} observe=${observeEnabled} v3=${v3Mode}@${v3MaxSteers} lintNudge=${lintAutoNudge}`)
}

// -- v3.0.0 helpers (PR#3 TURN_END protocol; WEDGE-CASE #301) -----------------

const V3_SECTION_NAME = 'tool-ledger-guard:turn-end-protocol'
// Between DELIVERABLE_FILE_REFERENCES (9000) and STRUCTURED_OUTPUT (9900) in
// dsh-system-prompt SECTION_ORDERS; harness tail metadata (>=10000) untouched.
const V3_SECTION_ORDER = 9500
const V3_MARKER = '<<<TURN_END>>>'

const V3_SECTION_TEXT = [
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
 */
function buildTurnEndNudgeMessage(n, max) {
  void n; void max
  return 'If your work is genuinely complete, re-send your closing statement and end it with exactly <<<TURN_END>>> on its own final line. If you still intend to act, proceed now with the tool call (short message + immediate call).'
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
async function* wrapStreamForMarker(inner, record) {
  const holds = new Map() // block index -> withheld tail (possible partial marker)
  for await (const chunk of inner) {
    if (chunk.type === 'tool-call-delta') {
      record.hadToolCall = true
      yield chunk
    } else if (chunk.type === 'text-delta') {
      let buffer = (holds.get(chunk.index) ?? '') + chunk.text
      holds.delete(chunk.index)
      let emit = ''
      for (;;) {
        const at = buffer.indexOf(V3_MARKER)
        if (at === -1) break
        emit += buffer.slice(0, at)
        buffer = buffer.slice(at + V3_MARKER.length)
        record.hadMarker = true
      }
      if (buffer.length > V3_MARKER.length - 1) {
        emit += buffer.slice(0, buffer.length - (V3_MARKER.length - 1))
        buffer = buffer.slice(buffer.length - (V3_MARKER.length - 1))
      }
      if (buffer) holds.set(chunk.index, buffer)
      if (emit) yield { ...chunk, text: emit }
    } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
      holds.delete(chunk.index)
      const full = typeof chunk.block.text === 'string' ? chunk.block.text : ''
      const clean = stripMarkerAll(full)
      if (clean !== full) record.hadMarker = true
      yield { ...chunk, block: { ...chunk.block, text: clean } }
    } else {
      yield chunk
    }
  }
  // Defensive flush: a malformed stream that never sent block-end still gets
  // its withheld tail back (marker-stripped), after the loop, before return.
  for (const [index, tail] of holds) {
    if (tail) yield { type: 'text-delta', index, text: stripMarkerAll(tail) }
  }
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

// ---------------------------------------------------------------------------
// Feature G (v2.2.1) — declaration stream observability (SEND-SIDE-20261217)
// Five-silence classifier (component A), declaration-tail lint with steered
// continuation (component B), persistent pre-step notice (component C).
// All helpers are exported pure-first so tests/declaration-lint.test.mjs can
// exercise them without a harness context.
// ---------------------------------------------------------------------------

/** Model-visible marker for the persistent Component C notice (dedup key). */
export const DECLARATION_NOTICE_MARKER = '[tlg-declaration-notice]'

/** Component C — the ONE persistent pre-step discipline line. */
export const DECLARATION_NOTICE_TEXT = '[tlg-declaration-notice] 勿以未兑现的宣告收尾：宣告后要么紧跟 tool_use 调用，要么把宣告改成陈述句。'

/**
 * Component B — the steered continuation reminder (autoNudge). Clean view:
 * neutral advancement only — it must not report the previous round's check
 * result ("你上一轮宣告了…但未发射…"), count attempts, or carry any
 * diagnostic tone; detection stays in the operator log.
 */
export const DECLARATION_NUDGE_TEXT = '[tool-ledger-guard] 继续推进：需要执行动作时请直接发出对应的 tool_use；若无动作需要执行，请以陈述句收尾。'

/** Component B — per-agent rate limit for steered nudges (ms). */
export const DECLARATION_NUDGE_WINDOW_MS = 300000

/** Text accumulation cap per attempt (memory bound; classification needs the tail only). */
const STREAM_TAIL_CHARS = 4000

/** Distinct tool-call id cap per attempt. */
const STREAM_TOOLCALL_ID_CAP = 16

/** Concatenate the text blocks of one message (defensive across shapes). */
export function extractMessageText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return ''
  let text = ''
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/** Marker-or-source test used for the Component C dedup (mechanism-self-healing). */
export function isDeclarationNoticeMessage(message) {
  if (message === null || typeof message !== 'object') return false
  if (message.source?.form === 'declaration-notice') return true
  return extractMessageText(message).includes(DECLARATION_NOTICE_MARKER)
}

/** Component C — persistent notice user-message (official createUserMessage shape). */
export function buildDeclarationNoticeMessage() {
  return createUserMessage({
    content: [{ type: 'text', text: DECLARATION_NOTICE_TEXT }],
    source: { kind: 'tool-ledger-guard', form: 'declaration-notice', summary: 'persistent declaration-tail discipline' },
  })
}

/** Component B — steered continuation reminder user-message. */
export function buildDeclarationNudgeMessage() {
  return createUserMessage({
    content: [{ type: 'text', text: DECLARATION_NUDGE_TEXT }],
    source: { kind: 'tool-ledger-guard', form: 'declaration-nudge', summary: 'declaration-tail without tool_use' },
  })
}

// Declaration-tail heuristic (WEDGE-CASE #290/#291 shapes): the model announced
// an action and the turn ended without any tool call.
// Tier 1 — colon tail (the canonical 12-17 shape: 中文长文本+尾部「：」), tolerating
//          trailing quote/bracket dress.
// Tier 2 — sentence-final punctuation with a forward-looking first-person verb
//          in the tail window (句号照断 shape, #291 形状排除).
export const DECLARATION_COLON_TAIL_RE = /[：:]\s*['"」』）)）》\]]*$/
export const DECLARATION_FORWARD_VERB_RE = /(我将|我会|我将要|我准备|我这就|让我|让我来|接下来|马上|立即|先[来去读查写跑改]|即将|准备|尝试)/

export function isDeclarationTail(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.replace(/\s+$/, '')
if (trimmed.length === 0) return false
  if (DECLARATION_COLON_TAIL_RE.test(trimmed)) return true
  if (!/[。.！!？?]['"」』）)）》\]]*$/.test(trimmed)) return false
  return DECLARATION_FORWARD_VERB_RE.test(trimmed.slice(-120))
}

/**
 * Component A — the five-silence classifier (SEND-SIDE §2/§3). Pure: maps one
 * finalized attempt record to a category string carrying its evidence:
 *   empty-shell:2.2                  — committed end, zero content (gateway mask)
 *   stream-cut:*:2.3                 — chunks seen, no finish (mid-stream cut)
 *   finish-*-unclosed-blocks(n)      — finish arrived but blocks stayed open
 *   finish-*-orphan-closures(n)      — closures without openings (corruption)
 *   finish-tool-calls-no-deltas      — protocol claims tool-calls, none streamed
 *   finish-*-no-end-frame            — finish without the publication end
 *   healthy:<finish>:<end>           — everything closed as advertised
 */
export function classifyStreamAttempt(record) {
  const unclosedBlocks = Math.max(0, record.blockStarts - record.blockEnds)
  const orphanClosures = Math.max(0, record.blockEnds - record.blockStarts)
  if (record.textChunks === 0 && record.reasoningChunks === 0 && record.toolCallChunks === 0) {
    if (record.end === null) return 'start-orphan:no-content-no-end:2.1/2.5'
    if (record.end === 'abandoned') return 'abandoned-empty'
    return 'empty-shell:2.2'
  }
  if (record.finish === null) {
    if (record.end === null) return 'stream-cut:no-finish-no-end:2.3'
    return record.end === 'abandoned' ? 'stream-cut:abandoned:2.3' : `stream-cut:${record.end}:2.3`
  }
  if (unclosedBlocks > 0) return `finish-${record.finish}-unclosed-blocks(${unclosedBlocks}):2.3/2.4`
  if (orphanClosures > 0) return `finish-${record.finish}-orphan-closures(${orphanClosures}):2.4`
  if (record.finish === 'tool-calls' && record.toolCallChunks === 0 && record.toolCallIds.length === 0) {
    return 'finish-tool-calls-no-deltas:protocol-anomaly'
  }
  if (record.end === null) return `finish-${record.finish}-no-end-frame:2.3`
  return `healthy:${record.finish}:${record.end}`
}

/** JSONL sink for finalized attempt records; fail-soft, never breaks the stream. */
export function defaultStreamLogPath() {
  return pathJoin(osHomedir(), '.dsh', 'logs', 'tool-ledger-guard-stream.log')
}

export function appendStreamLog(record, log, logPath = defaultStreamLogPath()) {
  try {
    mkdirSync(pathJoin(osHomedir(), '.dsh', 'logs'), { recursive: true })
  } catch {
    /* the append below reports its own failure */
  }
  try {
    appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n', { flag: 'a' })
  } catch (error) {
    log?.('warn', `stream log append failed (suppressed): ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Component A seam handler (agent/assistant-stream, @mode emit). Builds the
 * per-attempt record from start/chunk/end frames, classifies on the end frame,
 * archives the winner into lastAttemptByTurn (`${agentTag}|${turn}`) and
 * appends one JSONL line to the stream log. Safe to call with an unknown
 * attempt (mid-stream plugin start): unknown keys are ignored.
 */
export function observeAssistantStreamFrame(agent, frame, streamAttempts, lastAttemptByTurn, log, logPath) {
  if (frame === null || typeof frame !== 'object') return
  const attemptKey = `${String(frame.attemptId)}#${String(frame.revision)}`
  if (frame.type === 'start') {
    streamAttempts.set(attemptKey, {
      agent: agentTag(agent),
      attemptId: String(frame.attemptId),
      revision: frame.revision,
      turn: frame.turn,
      step: frame.step,
      textChunks: 0,
      reasoningChunks: 0,
      toolCallChunks: 0,
      toolCallIds: [],
      blockStarts: 0,
      blockEnds: 0,
      finish: null,
      end: null,
      tail: '',
      startedAt: Date.now(),
    })
    return
  }
  const record = streamAttempts.get(attemptKey)
  if (record === undefined) return
  if (frame.type === 'chunk') {
    const chunk = frame.chunk
    if (chunk === null || typeof chunk !== 'object') return
    switch (chunk.type) {
      case 'text-delta':
        record.textChunks += 1
        record.tail = (record.tail + String(chunk.text ?? '')).slice(-STREAM_TAIL_CHARS)
        break
      case 'reasoning-delta':
        record.reasoningChunks += 1
        break
      case 'tool-call-delta':
        record.toolCallChunks += 1
        if (chunk.id && record.toolCallIds.length < STREAM_TOOLCALL_ID_CAP && !record.toolCallIds.includes(chunk.id)) {
          record.toolCallIds.push(chunk.id)
        }
        break
      case 'block-start':
        record.blockStarts += 1
        break
      case 'block-end':
        record.blockEnds += 1
        break
      case 'finish':
        record.finish = typeof chunk.reason === 'string' ? chunk.reason : (chunk.reason?.kind ?? null)
        break
      default:
        break
    }
    return
  }
  if (frame.type === 'end') {
    record.end = frame.outcome?.kind === 'committed'
      ? `committed:${frame.outcome.eventType ?? 'assistant/message'}`
      : 'abandoned'
    record.class = classifyStreamAttempt(record)
    record.durMs = Date.now() - record.startedAt
    lastAttemptByTurn.set(`${record.agent}|${record.turn}`, record)
    streamAttempts.delete(attemptKey)
    appendStreamLog(record, log, logPath)
    log?.('info', `stream observed: ${record.agent} turn=${record.turn} step=${record.step} class=${record.class} text=${record.textChunks} reasoning=${record.reasoningChunks} toolCall=${record.toolCallChunks} blocks=${record.blockStarts}/${record.blockEnds} finish=${record.finish} end=${record.end} durMs=${record.durMs}`)
  }
}

/**
 * Component B lint core (agent/turn-stopping, @mode serial). Reads the latest
 * finalized attempt record for `${agentTag}|${turn}` and, when the turn ended
 * declaration-tail with zero tool calls, steers ONE rate-limited continuation
 * reminder. Verdicts: no-stream | has-tool-calls | not-declaration |
 * rate-limited | would-nudge | steer-unavailable | steered. The rate-limit
 * timestamp is stamped only on the actual steer path.
 */
export function lintDeclarationTail(agent, turn, state, options = {}) {
  const { autoNudge = true, now = Date.now() } = options
  const tag = agentTag(agent)
  const record = state.lastAttemptByTurn.get(`${tag}|${turn}`)
  if (record === undefined) return { verdict: 'no-stream' }
  if (record.toolCallChunks > 0 || record.toolCallIds.length > 0) return { verdict: 'has-tool-calls' }
  if (!isDeclarationTail(record.tail)) return { verdict: 'not-declaration' }
  const lastNudgeAt = state.declNudgeAt.get(agent) ?? 0
  if (now - lastNudgeAt < DECLARATION_NUDGE_WINDOW_MS) return { verdict: 'rate-limited' }
  if (!autoNudge) return { verdict: 'would-nudge' }
  if (typeof agent?.steer !== 'function') return { verdict: 'steer-unavailable' }
  state.declNudgeAt.set(agent, now)
  agent.steer(buildDeclarationNudgeMessage())
  return { verdict: 'steered' }
}

/** Defensive tool-call block counter across wire/session block shapes. */
export function countAssistantToolCalls(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return 0
  let count = 0
  for (const block of message.content) {
    const t = String(block?.type ?? '')
    if (t === 'tool-call' || t === 'tool_use' || t === 'toolCall') count += 1
  }
  return count
}

/** Last assistant message text + tool-call count (defensive across shapes). */
export function lastAssistantTail(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant') continue
    return { text: extractMessageText(message), toolCalls: countAssistantToolCalls(message) }
  }
  return null
}

/**
 * Component B session fallback (v2.2.2) — the original #291 message-level
 * design. The stream observer (component A) is pure observability; when its
 * record is missing (assistant-stream not reaching plugin listeners — live
 * finding 2026-12-18), the lint reads the last assistant message straight
 * from the session and runs the same declaration-tail verdict chain. The
 * rate-limit timestamp is stamped only on the actual steer path.
 */
export function lintDeclarationTailFromMessages(agent, messages, state, options = {}) {
  const { autoNudge = true, now = Date.now() } = options
  const tail = lastAssistantTail(messages)
  if (tail === null) return { verdict: 'no-stream' }
  if (tail.toolCalls > 0) return { verdict: 'has-tool-calls' }
  if (!isDeclarationTail(tail.text)) return { verdict: 'not-declaration' }
  const lastNudgeAt = state.declNudgeAt.get(agent) ?? 0
  if (now - lastNudgeAt < DECLARATION_NUDGE_WINDOW_MS) return { verdict: 'rate-limited' }
  if (!autoNudge) return { verdict: 'would-nudge' }
  if (typeof agent?.steer !== 'function') return { verdict: 'steer-unavailable' }
  state.declNudgeAt.set(agent, now)
  agent.steer(buildDeclarationNudgeMessage())
  return { verdict: 'steered' }
}
