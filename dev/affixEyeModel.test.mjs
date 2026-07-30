/**
 * Node unit test for the "affix the eye sphere" batch fit (src/irTracking.js
 * solveAffixedEyeModel) and the radius evidence gate (geometricRadius minRays).
 * Run:  node dev/affixEyeModel.test.mjs
 *
 * Synthetic geometry (same convention as dev/q1-eyeball-center.test.mjs): a true
 * eyeball center C and radius R; a gaze of angle θ in direction φ puts the pupil at
 * C + R·sinθ·(cosφ,sinφ), the ellipse minor axis points back toward C, and the
 * ellipticity weight is w = 1 − 1/aspect = 1 − cosθ.
 */
import { solveAffixedEyeModel, geometricRadius } from '../src/irTracking.js';
import { IR } from '../src/config.js';

let failures = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const C = { x: 160, y: 120 };
const R = 55;
function ray(thetaDeg, phiDeg) {
  const th = (thetaDeg * Math.PI) / 180;
  const ph = (phiDeg * Math.PI) / 180;
  return {
    px: C.x + R * Math.sin(th) * Math.cos(ph),
    py: C.y + R * Math.sin(th) * Math.sin(ph),
    dx: Math.cos(ph),
    dy: Math.sin(ph),
    w: 1 - Math.cos(th), // = 1 − 1/aspect for aspect = 1/cosθ
  };
}
const em = IR.eyeModel;

// --- T1: happy path — wide sweep of clearly-elliptical looks ------------------
{
  const rays = [];
  for (const th of [34, 38, 42]) for (let i = 0; i < 12; i++) rays.push(ray(th, i * 30));
  const res = solveAffixedEyeModel(rays, em);
  check('T1 affix succeeds', res.ok === true, JSON.stringify(res));
  if (res.ok) {
    check('T1 recovers center', near(res.cx, C.x, 2) && near(res.cy, C.y, 2), `(${res.cx.toFixed(1)},${res.cy.toFixed(1)}) exp (${C.x},${C.y})`);
    check('T1 recovers radius', near(res.r, R, 3), `r=${res.r.toFixed(1)} exp ${R}`);
    check('T1 confidence sane', res.conf > 0.3 && res.conf <= 1, `conf=${res.conf.toFixed(2)}`);
    check('T1 reports ray count', res.nRays === rays.length);
  }
}

// --- T2: too few rays --------------------------------------------------------
{
  const rays = [ray(38, 0), ray(38, 90), ray(38, 180), ray(38, 270)];
  const res = solveAffixedEyeModel(rays, em);
  check('T2 refuses a short buffer', res.ok === false && /look around/.test(res.reason), res.reason);
}

// --- T3: parallel rays (no gaze-direction spread) cannot place the center -----
{
  const rays = [];
  for (let i = 0; i < 24; i++) rays.push(ray(36 + (i % 5), 0)); // all along φ=0
  const res = solveAffixedEyeModel(rays, em);
  check('T3 refuses parallel rays', res.ok === false, JSON.stringify(res));
}

// --- T4: near-circular pupils give a center but not enough radius evidence ----
{
  // θ=10° → aspect ≈ 1.015 < radiusMinAspect (1.2): rays locate the center (w > 0,
  // full φ spread) but ZERO rays qualify for the radius median → radius gate refuses.
  const rays = [];
  for (let i = 0; i < 24; i++) rays.push(ray(10, i * 15));
  const res = solveAffixedEyeModel(rays, em);
  check('T4 refuses without radius evidence', res.ok === false && /radius/.test(res.reason), res.reason);
}

// --- T5: the radiusMinRays evidence gate itself ------------------------------
{
  const mixed = [];
  for (let i = 0; i < 20; i++) mixed.push(ray(10, i * 18));            // not radius-qualifying
  for (const ph of [0, 120, 240]) mixed.push(ray(40, ph));             // only 3 qualifying
  check('T5 minRays gate refuses 3 qualifying rays', geometricRadius(mixed, C, em.radiusMinAspect, em.radiusMinRays) === null);
  const r1 = geometricRadius(mixed, C, em.radiusMinAspect, 1);         // legacy behavior: any qualifying ray
  check('T5 minRays=1 still yields the radius', r1 != null && near(r1, R, 2), `r=${r1 && r1.toFixed(1)}`);
  check('T5 config gate present + sane', Number.isInteger(em.radiusMinRays) && em.radiusMinRays >= 3, `radiusMinRays=${em.radiusMinRays}`);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
