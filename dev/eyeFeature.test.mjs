/**
 * dev/eyeFeature.test.mjs — Run: node dev/eyeFeature.test.mjs
 * Regression tests for two tracking.js defects found in the 2026-07-14 calibration audit:
 *  1. eyeFrame sign consistency (RGB): the raw outer→inner axis points in OPPOSITE image
 *     directions for the two eyes, which sign-flipped uL/uR (and vL/vR) — the two-eye
 *     average CANCELLED the gaze signal. eyeFrame now sign-normalizes the axis (+x image
 *     space) so both eyes report the SAME u,v for the same gaze.
 *  2. mergeEyes must gate BOTH axes: a vertical-only disagreement (eyelid-dragged pupil)
 *     used to pass straight into the average.
 */
import { extractFrame, mergeEyes } from '../src/tracking.js';
import { TRACKING } from '../src/config.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };
const near = (a, b, t = 1e-9) => Math.abs(a - b) <= t;

// ---- synthetic 478-landmark face (only the indices tracking.js reads are meaningful) ----
function makeFace(du, dv) {
  const lm = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const set = (i, x, y) => { lm[i] = { x, y, z: 0 }; };
  // image-LEFT eye (config LM.leftEye): outer 33 at SMALLER x than inner 133 → raw wx < 0
  set(33, 0.30, 0.40); set(133, 0.38, 0.40);
  set(159, 0.34, 0.375); set(145, 0.34, 0.425); // open = 0.05/0.08 ≈ 0.63 (not a blink)
  set(468, 0.34 + du, 0.40 + dv); // iris = eye center + gaze offset
  // image-RIGHT eye (config LM.rightEye): outer 263 at LARGER x than inner 362 → raw wx > 0
  set(362, 0.62, 0.40); set(263, 0.70, 0.40);
  set(386, 0.66, 0.375); set(374, 0.66, 0.425);
  set(473, 0.66 + du, 0.40 + dv); // SAME gaze offset as the left eye
  // head-pose landmarks (nose/chin/cheeks/forehead): symmetric face
  set(1, 0.5, 0.5); set(152, 0.5, 0.75); set(234, 0.25, 0.5); set(454, 0.75, 0.5); set(10, 0.5, 0.2);
  return { faceLandmarks: [lm] };
}

// --- 1. eyeFrame sign consistency: same gaze ⇒ same u (and v) from BOTH eyes -----------
{
  const f = extractFrame(makeFace(0.02, 0), 640, 480, 0); // gaze shifted +x in image space
  check('horizontal gaze: frame ok', f.ok === true);
  check('horizontal gaze: uL and uR share sign + magnitude', near(f.feature.uL, f.feature.uR), `uL=${f.feature.uL} uR=${f.feature.uR}`);
  check('horizontal gaze: merged u carries the signal (not cancelled)', near(f.feature.u, 0.25, 1e-6), `u=${f.feature.u}`);
  const g = extractFrame(makeFace(0, 0.02), 640, 480, 0); // gaze shifted +y (down)
  check('vertical gaze: vL and vR share sign + magnitude', near(g.feature.vL, g.feature.vR), `vL=${g.feature.vL} vR=${g.feature.vR}`);
  check('vertical gaze: merged v carries the signal', near(g.feature.v, 0.25, 1e-6), `v=${g.feature.v}`);
  const c = extractFrame(makeFace(0, 0), 640, 480, 0); // centered gaze
  check('centered gaze: u,v ≈ 0', near(c.feature.u, 0, 1e-6) && near(c.feature.v, 0, 1e-6));
}

// --- 2. mergeEyes gates BOTH axes -------------------------------------------------------
{
  const M = TRACKING.eyeDisagreeMax;
  // vertical-only disagreement (eyelid-dragged pupil on the lower-confidence eye)
  const v = mergeEyes({ u: 0.10, v: 0.00, open: 0.9 }, { u: 0.10, v: 0.00 + M * 2, open: 0.4 });
  check('v-disagreement trips the gate (reliable=false)', v.reliable === false);
  check('v-disagreement picks the more-open eye', near(v.v, 0.0) && near(v.u, 0.10), `v=${v.v}`);
  // horizontal disagreement still gates (pre-existing behaviour)
  const h = mergeEyes({ u: 0.0, v: 0.1, open: 0.3 }, { u: M * 2, v: 0.1, open: 0.8 });
  check('u-disagreement still trips the gate', h.reliable === false && near(h.u, M * 2));
  // agreement on both axes → average, reliable
  const a = mergeEyes({ u: 0.10, v: 0.20, open: 1 }, { u: 0.14, v: 0.24, open: 1 });
  check('agreement averages both axes (reliable=true)', a.reliable === true && near(a.u, 0.12) && near(a.v, 0.22));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
