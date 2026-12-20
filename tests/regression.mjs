#!/usr/bin/env node
/**
 * dsh-gateway-stabilizer regression suite + native P0 pairing assertions.
 *
 * Run: node tests/regression.mjs   (exit 0 = all green; non-zero = red)
 *
 * Tiers:
 *   A — pure helper units (no harness);
 *   B — NATIVE dangling-pair repair (real @deepseek-ai/dsh-session import);
 *   C — plugin integration on a faithful mini-pipeline mirroring
 *       dsh-tools/src/pipeline.ts decision folding (prepare/dispatch/complete);
 *   D — fail-loud config validation.
 *
 * Parts under ./regression/:
 *   harness.mjs             — counters, check/section, mini-pipeline, stub tools
 *   fixtures.mjs            — message/session fixtures, clean-view tripwires
 *   pure-helpers.mjs        — Tier A pure helper units
 *   native-pairing.mjs      — Tier B native dangling-pair repair
 *   pipeline-core.mjs       — Tier C integration C1-C11
 *   card-replay.mjs         — P2-A card-answer replay + fuzzy label mapping
 *   config-validation.mjs   — Tier D fail-loud validation
 *   receipt-fold.mjs        — operator watchdog fold/diff pure checks
 *   read-window-replay.mjs  — read-class window replay + side-effect fold C24-C30
 *   clean-view-watchdog.mjs — clean-view watchdog integration C31
 *   integration-v210.mjs    — window anchor, final-request basis, operator-only card gaps
 *   audit-fixes.mjs         — regression checks for audit hardening
 */

await import('./regression/harness.mjs')
await import('./regression/pure-helpers.mjs')
await import('./regression/native-pairing.mjs')
await import('./regression/pipeline-core.mjs')
await import('./regression/card-replay.mjs')
await import('./regression/config-validation.mjs')
await import('./regression/receipt-fold.mjs')
await import('./regression/read-window-replay.mjs')
await import('./regression/clean-view-watchdog.mjs')
await import('./regression/integration-v210.mjs')
await import('./regression/audit-fixes.mjs')

const { midPointExit, finalSummary } = await import('./regression/harness.mjs')
midPointExit()
finalSummary()
