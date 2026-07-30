/**
 * Node unit test for the "recompute on read" half of the SCORING_VERSION contract
 * (src/scoring.js rescoreFromMetrics). Run: node dev/scoring-rescore.test.mjs
 *
 * Verifies that a stored session's Optic Score can be re-derived from its saved
 * per-metric rawValues under the CURRENT anchors, and that changing an anchor
 * changes the recomputed score — so an anchor change + version bump re-levels old
 * sessions instead of leaving a step in the trend line.
 */
import { rescoreFromMetrics } from '../src/scoring.js';
import { SCORING } from '../src/config.js';

let failures = 0;
const check = (name, cond, detail = '') => {
  const ok = !!cond; if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// A stored metrics record's `metrics` map for a four-square session (the shape
// db.js persists). Only rawValue + nTrialsUsed are load-bearing for recompute.
const storedMetrics = {
  reactionTime:     { rawValue: 550, unit: 'ms', nTrialsUsed: 16, nTrialsRejected: 0 },
  quadrantAccuracy: { rawValue: 75,  unit: '%',  nTrialsUsed: 16, nTrialsRejected: 0 },
  rtConsistency:    { rawValue: 80,  unit: '',   nTrialsUsed: 16, nTrialsRejected: 0 },
};
const validRatio = 1;

// Under the shipped v1 anchors this composes to a known score (hand-computed):
//   reactionTime  exp floor300 scale250: 100*e^-1=36.79 → shrink(0.8)=39
//   quadrantAcc   direct floorPct25:     66.67          → shrink(0.8)=63
//   rtConsistency direct:                80             → shrink(0.8)=74
//   optic = round(0.4*39 + 0.4*63 + 0.2*74) = 56 ; confidence = 0.8
const r1 = rescoreFromMetrics('fourSquare', storedMetrics, validRatio);
check('recomputes optic from stored rawValues', r1 && r1.opticExercise === 56, `optic=${r1 && r1.opticExercise}`);
check('recomputes session confidence (mean reliability)', r1 && r1.confidence === 0.8, `conf=${r1 && r1.confidence}`);
check('per-metric subscores re-derived', r1 && r1.metrics.reactionTime.subscore === 39, `rt subscore=${r1 && r1.metrics.reactionTime.subscore}`);

// The contract: change an anchor → the recomputed score moves (history re-levels).
const savedScale = SCORING.metrics.reactionTime.scale;
SCORING.metrics.reactionTime.scale = 500; // more lenient latency anchor
const r2 = rescoreFromMetrics('fourSquare', storedMetrics, validRatio);
SCORING.metrics.reactionTime.scale = savedScale; // restore
check('anchor change re-levels the recomputed score', r2 && r2.opticExercise === 64 && r2.opticExercise !== r1.opticExercise,
  `optic ${r1 && r1.opticExercise} → ${r2 && r2.opticExercise}`);

// Guards.
check('unknown exercise type → null', rescoreFromMetrics('nope', storedMetrics, 1) === null);
check('missing metrics → null', rescoreFromMetrics('fourSquare', null, 1) === null);
check('non-finite validRatio tolerated (treated as 0 → unscored)', (() => {
  const r = rescoreFromMetrics('fourSquare', storedMetrics, undefined);
  return r && r.opticExercise === null; // validRatio 0 < minValidRatio → unscored, no throw
})());

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
