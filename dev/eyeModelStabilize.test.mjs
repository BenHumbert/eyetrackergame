// dev/eyeModelStabilize.test.mjs
// Run: node dev/eyeModelStabilize.test.mjs
//
// Phase-2a stabilization (Steps 2+3): estimateEyeCenter now returns a fit RESIDUAL and runs one
// robust reweight pass (a gross-outlier ray can't fling the center); geometricRadius recovers a
// gaze-amplitude-INVARIANT eyeball radius. All pure + DOM-free.

import { estimateEyeCenter, geometricRadius } from '../src/irTracking.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const E = { x: 160, y: 120 }; // true projected eyeball center
const R = 40;                 // pupil rotation radius (px)
const D = 36;                 // pupil major diameter (px)

// A real frame's ray: pupil sits R·sinθ from E along φ; ellipse foreshortened radially so the
// detector's `angle` (major-axis) is φ+90°, and the minor-axis ray direction is angle+90°.
function rayFromGaze(thetaDeg, phiDeg) {
  const th = (thetaDeg * Math.PI) / 180, ph = (phiDeg * Math.PI) / 180;
  const px = E.x + R * Math.sin(th) * Math.cos(ph);
  const py = E.y + R * Math.sin(th) * Math.sin(ph);
  const aspect = D / (D * Math.cos(th) || 1e-6); // = 1/cosθ
  const a = ph + Math.PI / 2 + Math.PI / 2;      // minor-axis direction
  return { px, py, dx: Math.cos(a), dy: Math.sin(a), w: 1 - 1 / aspect };
}

// --- Test 1: residual ~0 for a clean, well-intersecting pencil of rays --------------
{
  const rays = [0, 45, 90, 135, 180, 225, 270, 315].map((ph) => rayFromGaze(35, ph));
  const est = estimateEyeCenter(rays);
  check('clean rays: center within 1px', est && Math.hypot(est.cx - E.x, est.cy - E.y) < 1,
    est ? `(${est.cx.toFixed(2)}, ${est.cy.toFixed(2)})` : 'null');
  check('clean rays: residual ~0', est && est.residual < 0.5, est ? `resid=${est.residual.toFixed(3)}` : 'null');
}

// --- Test 2: robust pass — one gross-outlier ray does NOT fling the center ----------
{
  const good = [0, 45, 90, 135, 180, 225, 270, 315].map((ph) => rayFromGaze(35, ph));
  // A mislocated ray: a horizontal line 50px below E (perp-dist 50 from the true center).
  const outlier = { px: E.x + 20, py: E.y + 50, dx: 1, dy: 0, w: 1 - Math.cos((35 * Math.PI) / 180) };
  const est = estimateEyeCenter([...good, outlier]);
  check('outlier ray: center still within 3px of true (robust)',
    est && Math.hypot(est.cx - E.x, est.cy - E.y) < 3,
    est ? `(${est.cx.toFixed(2)}, ${est.cy.toFixed(2)})  off=${Math.hypot(est.cx - E.x, est.cy - E.y).toFixed(2)}` : 'null');
  check('outlier ray: residual stays small after reweight', est && est.residual < 3,
    est ? `resid=${est.residual.toFixed(2)}` : 'null');
}

// --- Test 3: geometricRadius recovers the true R, gaze-amplitude-invariant ----------
{
  const rays = [0, 60, 120, 180, 240, 300].map((ph) => rayFromGaze(40, ph)); // θ=40 -> aspect ~1.31 (>=1.2)
  const r = geometricRadius(rays, E, 1.2);
  check('geometricRadius recovers R (±0.5)', r != null && Math.abs(r - R) < 0.5, `got ${r == null ? 'null' : r.toFixed(2)} vs ${R}`);
  // Amplitude-invariance: a DIFFERENT set of gaze amplitudes must give the SAME R.
  const raysWide = [10, 70, 130, 190, 250, 310].map((ph) => rayFromGaze(55, ph)); // θ=55 -> bigger sweep
  const r2 = geometricRadius(raysWide, E, 1.2);
  check('geometricRadius invariant to gaze amplitude', r2 != null && Math.abs(r2 - R) < 0.5, `wide got ${r2 == null ? 'null' : r2.toFixed(2)}`);
}

// --- Test 4: near-circular rays (aspect < minAspect) contribute nothing -------------
{
  const rays = [0, 45, 90, 135, 180, 225, 270, 315].map((ph) => rayFromGaze(10, ph)); // θ=10 -> aspect ~1.015
  const r = geometricRadius(rays, E, 1.2);
  check('geometricRadius null when no ray is elliptical enough', r == null, `got ${r}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
