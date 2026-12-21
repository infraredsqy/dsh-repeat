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
    'turn_continue', 'turn_end',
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
  /** Per-agent ledger entries retained (LRU eviction beyond this). */
  ledgerSize: z.number().default(256),
  /**
   * Deterministic stale-write hint. A FAILED fingerprint-tool call (e.g. an
   * edit reporting old_string-not-found) on a file this agent recently WROTE
   * (exact normalized path match inside staleWriteWindowMs) may mean the
   * earlier write's result never reached the model. 'annotate' appends the
   * prior write's callId/timestamp and current on-disk fingerprint on the error
   * result; 'off' disables the hint.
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
   * when DGS_DISABLE=1 held at boot: apply() installed nothing, so no form edit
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
  /** Consecutive recovery attempts allowed in one uninterrupted incomplete streak (1st is turn_continue, 2nd..N are silent retries). Resets immediately on any valid step; no per-turn or session total cap. */
  fallbackMaxConsecutive: z.number().step(1).min(1).default(5).volatile(),
  /** Delay (ms) before each silent retry on the 2nd..Nth consecutive incomplete step. 0 retries immediately; independent of DSH backoff. */
  fallbackSilentRetryDelayMs: z.number().step(1).min(0).default(500).volatile(),
})
