// Tier D — fail-loud config validation (base + P2-A additions).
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
// Tier D additions — P2-A fail-loud validation
// ---------------------------------------------------------------------------

check('cardAnswerReplay bogus throws', throwsMatching({ cardAnswerReplay: 'maybe' }, /invalid cardAnswerReplay/))
check('cardAnswerSimilarity below 0.3 throws', throwsMatching({ cardAnswerSimilarity: 0.2 }, /invalid cardAnswerSimilarity/))
check('cardAnswerWindowMs < 1000 throws', throwsMatching({ cardAnswerWindowMs: 500 }, /invalid cardAnswerWindowMs/))
check('staleWriteHint bogus throws', throwsMatching({ staleWriteHint: 'deny' }, /invalid staleWriteHint/))
check('staleWriteWindowMs < 1000 throws', throwsMatching({ staleWriteWindowMs: 500 }, /invalid staleWriteWindowMs/))
check('cardLabelMapping bogus throws', throwsMatching({ cardLabelMapping: 'exact' }, /invalid cardLabelMapping/))
check('cardLabelMapSimilarity below 0.05 throws', throwsMatching({ cardLabelMapSimilarity: 0.04 }, /invalid cardLabelMapSimilarity/))
check('cardLabelMapSimilarity above 1 throws', throwsMatching({ cardLabelMapSimilarity: 1.5 }, /invalid cardLabelMapSimilarity/))

// ---------------------------------------------------------------------------
// Tier D — fail-loud validation
// ---------------------------------------------------------------------------

section('Tier D: config validation fails loud')

check('replayAfter < 2 throws', throwsMatching({ replayAfter: 1 }, /invalid replayAfter/))
check('replayMode bogus throws', throwsMatching({ replayMode: 'sometimes' }, /invalid replayMode/))
check('reanchorAfter < 3 throws', throwsMatching({ reanchorAfter: 2 }, /invalid reanchorAfter/))
check('destructiveGuard bogus throws', throwsMatching({ destructiveGuard: 'maybe' }, /invalid destructiveGuard/))
check('destructiveWindowMs < 1 throws', throwsMatching({ destructiveWindowMs: 0 }, /invalid destructiveWindowMs/))
check('v3MaxSteers < 1 throws', throwsMatching({ v3MaxSteers: 0 }, /invalid v3MaxSteers/))
check('receiptBodyChars < 1 throws', throwsMatching({ receiptBodyChars: 0 }, /invalid receiptBodyChars/))

section('Tier D: v2.0.0 fail-loud validation')

check('readReplayMode bogus throws', throwsMatching({ readReplayMode: 'sometimes' }, /invalid readReplayMode/))
check('readReplayWindowMs < 1000 throws', throwsMatching({ readReplayWindowMs: 500 }, /invalid readReplayWindowMs/))
check('readReplayTools non-array throws', throwsMatching({ readReplayTools: 'read' }, /array of strings/))
check('receiptCheck bogus throws', throwsMatching({ receiptCheck: 'replay' }, /invalid receiptCheck/))
check('receiptWindowMs negative throws', throwsMatching({ receiptWindowMs: -1 }, /invalid receiptWindowMs/))
check('receiptMaxItems < 1 throws', throwsMatching({ receiptMaxItems: 0 }, /invalid receiptMaxItems/))
