/**
 * Unit test for A1 — un-cascading the IR gaze double-smoothing. The live IR gaze passes
 * through IR.smooth (1-Euro on the pupil center) AND then the gazeStabilizer's 1-Euro, in
 * series, which cumulatively lags fast eye movements and inflates the scored saccade latency.
 * A1 raises IR.smooth.beta (0.01 -> 0.04) while LEAVING minCutoff at 1.0, so a fast step is
 * tracked with less lag WITHOUT changing fixation (still-state) smoothness. This test proves
 * the DIRECTION of the change against the old cascade baseline; the absolute value/feel is
 * tuned on-rig. Run: node dev/irSmoothLag.test.mjs
 */
import { OneEuroFilter } from '../src/filters.js';
import { IR } from '../src/config.js';

let failures = 0;
const check = (name, cond, detail = '') => {
  const ok = !!cond; if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const OLD = { minCutoff: 1.0, beta: 0.01, dCutoff: 1.0 }; // the old double-smoothed cascade
const NOW = IR.smooth;                                    // the current (A1) params
const dt = 1000 / 30; // 30 fps

// Frames for a filter to reach 90% of a fast step (0 -> 100) — a stand-in for a saccade.
function framesTo90(params) {
  const f = new OneEuroFilter(params);
  let t = 0;
  for (let i = 0; i < 5; i++) { f.filter(0, t); t += dt; } // settle at rest
  for (let i = 1; i <= 60; i++) { const y = f.filter(100, t); t += dt; if (y >= 90) return i; }
  return 61;
}

// Output std on a STILL noisy signal (constant + small jitter) — fixation smoothness proxy.
function stillStd(params) {
  const f = new OneEuroFilter(params);
  let t = 0; let seed = 1;
  const noise = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646 - 0.5; };
  const out = [];
  for (let i = 0; i < 300; i++) { out.push(f.filter(50 + 4 * noise(), t)); t += dt; }
  const m = out.reduce((a, b) => a + b, 0) / out.length;
  return Math.sqrt(out.reduce((a, b) => a + (b - m) ** 2, 0) / out.length);
}

check('A1 applied: current IR.smooth tracks a fast step faster than the old 0.01-beta cascade',
  framesTo90(NOW) < framesTo90(OLD), `now=${framesTo90(NOW)} frames vs old=${framesTo90(OLD)} frames`);
check('A1 leaves minCutoff at 1.0 (fixation feel unchanged by construction)',
  NOW.minCutoff === 1.0 && NOW.beta > OLD.beta, `minCutoff=${NOW.minCutoff} beta=${NOW.beta}`);
// Input jitter is ±2 (std ~1.15); the filter must still knock most of it down.
check('A1 fixation smoothing preserved (still-jitter still suppressed well below input)',
  stillStd(NOW) < 0.8, `output std=${stillStd(NOW).toFixed(2)} (input ~1.15)`);

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
