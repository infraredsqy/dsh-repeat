import z from '@deepseek-ai/schemastery'

/**
 * Plugin config. Every field has a safe default; the patch row may override.
 * The schema validates the row's config at activation.
 */
export const Config = z.object({
  /** Replay from the Nth consecutive same-signature call. Minimum 2. */
  replayAfter: z.number().step(1).min(2).default(2).volatile(),
  /** 'all' replays every tracked tool; 'mutating' only shell/fs mutators; 'off' records only. */
  replayMode: z.union(['all', 'mutating', 'off']).default('all').volatile(),
  /** Wildcard tool-name patterns eligible for replay tracking. */
  replayInclude: z.array(z.string()).default(['*']),
  /**
   * Tools excluded from replay. Polling/control tools MUST stay here:
   * repeating them is legitimate waiting, and a cached answer would freeze
   * the loop (wait_agent, job_output, ...). ask_user_question is excluded
   * per P3 semantics: only the PENDING window is deduplicated; a fresh ask
   * after the previous one was answered must genuinely re-ask.
   */
  replayExclude: z.array(z.string()).volatile().default([
    'wait_agent', 'job_output', 'job_list', 'job_kill',
    'terminal_read', 'terminal_send', 'terminal_signal',
    'user_terminal_read', 'ask_user_question',
    // The dedicated recovery tool: its repeat IS the protocol at work; a
    // cached answer must never stand in for the fixed result text.
    'turn_continue',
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
   * text. Same-intent variant pairs score 0.440–0.724, different-intent pairs
   * 0.069–0.146. Minimum 0.3, maximum 1.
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
   * Minimum character-bigram similarity for a fuzzy label mapping. Minimum
   * 0.05, maximum 1.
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
   * v3.6.0 — settings-page switch (volatile): the seam reads it LIVE, so
   * off ⇔ replay/annotate flips apply to the next request without a remount.
   */
  readReplayMode: z.union(['off', 'annotate', 'replay']).default('replay').volatile(),
  /**
   * Feature F (v2.2.0) — side-effect window fold. A same-signature call on a
   * side-effect tool (sideEffectTools + shell + fs mutators) whose FIRST
   * settlement is inside sideEffectFoldWindowMs AND after this agent's
   * latest user interjection folds to the first outcome without
   * re-execution — the amplifier-duplicate shape (one model intent, N
   * arrivals in one round) executes exactly once. 'fold' stamps a
   * model-visible "already ran" banner onto the first outcome; 'off'
   * records only. v3.6.0 — settings-page switch (volatile): the seam reads
   * it LIVE (and only for tools that pass the include/exclude filters), so
   * off ⇔ fold flips apply to the next request without a remount.
   */
  sideEffectPolicy: z.union(['off', 'fold']).default('fold').volatile(),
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
   * Settings-page env fact (read-only diagnostic, never a user control). true
   * when TLG_DISABLE=1 held at boot: apply() installed nothing, so no form edit
   * can change effective behavior until the variable is unset and DSH restarts.
   */
  envLockDisable: z.boolean().default(false).volatile(),
  /** Wildcard tool-name patterns eligible for the read-class window path. */
  readReplayTools: z.array(z.string()).default(['read', 'grep', 'glob']),
  /** Window (ms) counted from a read call's ORIGINAL settlement inside which the window path may replay it. */
  readReplayWindowMs: z.number().default(300000),
  /**
   * Operator-side clean-view settlement watchdog. 'annotate' (default) diffs
   * the persisted session event stream against the final outgoing `llm/stream`
   * `options.messages` and logs missing items strictly outside the model
   * context (gap log, dedup, consecutive aging alert). 'off' disables detection
   * and logging entirely.
   */
  receiptCheck: z.union(['off', 'annotate']).default('annotate').volatile(),
  /** Lookback window (ms) for the watchdog; 0 covers the whole session (default). */
  receiptWindowMs: z.number().default(0),
  /**
   * Incomplete-output fallback continuation: when a loop step closes clearly
   * incomplete (no tool call and no <<<TURN_END>>> marker; finish claiming
   * tool calls with none assembled), append ONE synthesized `turn_continue`
   * call to the model output stream so DSH executes it and the fixed protocol
   * result steers the next attempt. Explicit `max-tokens` truncation is never
   * overridden. Bidirectionally hot: turning it off removes the tool declaration
   * and stops recording/injection on the next request; turning it back on
   * re-registers without a remount.
   */
  fallbackContinue: z.boolean().default(true).volatile(),
  /** Fallback injections allowed per turn before ending through DSH's error terminal. */
  fallbackMaxPerTurn: z.number().step(1).min(1).default(3).volatile(),
})
