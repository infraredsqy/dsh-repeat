// Tier D — fail-loud config validation.
import { guard, check, section, stubCtx } from './harness.mjs'

const throwsMatching = (cfg, pattern) => {
  try {
    guard.apply(stubCtx(), cfg)
    return false
  } catch (error) {
    return pattern.test(error instanceof Error ? error.message : String(error))
  }
}

// ---------------------------------------------------------------------------
// Tier D — fail-loud validation
// ---------------------------------------------------------------------------

section('Tier D: config validation fails loud')

check('replayAfter < 2 throws', throwsMatching({ replayAfter: 1 }, /invalid replayAfter/))
check('replayMode bogus throws', throwsMatching({ replayMode: 'sometimes' }, /invalid replayMode/))
check('reanchorAfter < 3 throws', throwsMatching({ reanchorAfter: 2 }, /invalid reanchorAfter/))
check('staleWriteHint bogus throws', throwsMatching({ staleWriteHint: 'deny' }, /invalid staleWriteHint/))
check('staleWriteWindowMs < 1000 throws', throwsMatching({ staleWriteWindowMs: 500 }, /invalid staleWriteWindowMs/))

section('Tier D: v2.0.0 fail-loud validation')

check('readReplayMode bogus throws', throwsMatching({ readReplayMode: 'sometimes' }, /invalid readReplayMode/))
check('readReplayWindowMs < 1000 throws', throwsMatching({ readReplayWindowMs: 500 }, /invalid readReplayWindowMs/))
check('readReplayTools non-array throws', throwsMatching({ readReplayTools: 'read' }, /array of strings/))
check('receiptCheck bogus throws', throwsMatching({ receiptCheck: 'replay' }, /invalid receiptCheck/))
check('receiptWindowMs negative throws', throwsMatching({ receiptWindowMs: -1 }, /invalid receiptWindowMs/))
