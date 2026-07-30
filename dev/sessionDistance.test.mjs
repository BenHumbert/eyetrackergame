/**
 * Unit test for sessionViewDistMm (src/geometry.js) — F2: score / measure a whole
 * session against ONE stable viewing distance (the MEDIAN of the per-frame camera
 * readings) instead of the noisy final-frame value that live auto-distance leaves
 * behind. Run: node dev/sessionDistance.test.mjs
 */
import { sessionViewDistMm } from '../src/geometry.js';

let failures = 0;
const check = (name, cond, detail = '') => {
  const ok = !!cond; if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// No metric (matrix-pose) readings -> fall back to the caller's distance (current geom /
// manual value), never NaN.
check('empty list -> fallback', sessionViewDistMm([], 1, 550) === 550);
check('null list -> fallback', sessionViewDistMm(null, 1, 480) === 480);

// Median of the raw readings, scaled by the per-profile distanceScale, rounded.
check('median of readings (odd count)', sessionViewDistMm([300, 320, 310], 1, 999) === 310,
  `got ${sessionViewDistMm([300, 320, 310], 1, 999)}`);
check('scale applied and rounded', sessionViewDistMm([300, 320, 310], 1.1, 999) === Math.round(310 * 1.1),
  `got ${sessionViewDistMm([300, 320, 310], 1.1, 999)}`);

// The exact F2 failure mode: one bad FINAL reading must not drag the session distance the
// way last-frame did. Median([340,345,350,900]) = 347.5 -> 348; the mean (483.75) would be
// dragged ~136mm by the spike.
check('median ignores a final-frame spike', sessionViewDistMm([340, 350, 345, 900], 1, 999) === Math.round((345 + 350) / 2),
  `got ${sessionViewDistMm([340, 350, 345, 900], 1, 999)}`);

// Non-finite readings are filtered out (a dropped/NaN frame can't poison the median).
check('non-finite readings filtered', sessionViewDistMm([NaN, 300, undefined, 320, 310], 1, 999) === 310,
  `got ${sessionViewDistMm([NaN, 300, undefined, 320, 310], 1, 999)}`);

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
