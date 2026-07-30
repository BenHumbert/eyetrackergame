// dev/q1-eyeball-center.test.mjs
// Run: node dev/q1-eyeball-center.test.mjs
//
// Validates the Phase-2 geometric eyeball-center estimator (estimateEyeCenter in
// src/irTracking.js): intersecting pupil-ellipse MINOR-axis lines across gaze
// directions should recover the projected eyeball center, and (pupil - center)
// should recover the gaze direction. Also checks the parallel-rays degenerate case.

import { estimateEyeCenter } from '../src/irTracking.js';

let pass = 0;
let fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const E = { x: 160, y: 120 }; // true projected eyeball center (320x240 frame)
const R = 40;                 // pupil rotation radius in image px
const D = 36;                 // pupil major diameter in px

// Build the ray a real frame would contribute for a gaze at (theta=eccentricity, phi=azimuth):
// the pupil center sits R*sin(theta) from E along phi; the ellipse is foreshortened along the
// radial (phi) direction so its MAJOR-axis orientation is phi+90°; our detector reports `angle`
// as the major-axis orientation, so the ray (minor axis) direction is angle+90°.
function rayFromGaze(thetaDeg, phiDeg) {
  const th = (thetaDeg * Math.PI) / 180;
  const ph = (phiDeg * Math.PI) / 180;
  const px = E.x + R * Math.sin(th) * Math.cos(ph);
  const py = E.y + R * Math.sin(th) * Math.sin(ph);
  const major = D;
  const minor = D * Math.cos(th); // foreshortened along radial direction
  const angle = ph + Math.PI / 2; // major-axis orientation (tangential)
  const aspect = major / (minor || 1e-6);
  const a = angle + Math.PI / 2;  // minor-axis direction (points toward/away from E)
  return { px, py, dx: Math.cos(a), dy: Math.sin(a), w: 1 - 1 / aspect };
}

// Well-spread rays around the compass.
const rays = [];
for (const ph of [0, 45, 90, 135, 180, 225, 270, 315]) rays.push(rayFromGaze(20, ph));
const est = estimateEyeCenter(rays);
check('recovers eyeball center within 2px', est && Math.hypot(est.cx - E.x, est.cy - E.y) < 2,
  est ? `got (${est.cx.toFixed(1)}, ${est.cy.toFixed(1)})` : 'null');
check('conditioning is high for well-spread rays', est && est.conditioning > 0.3,
  est ? `cond=${est.conditioning.toFixed(2)}` : 'null');

// (pupil - center)/R should recover the gaze direction for a fresh gaze.
const g = rayFromGaze(20, 60);
const u3d = (g.px - est.cx) / R;
const v3d = (g.py - est.cy) / R;
const expU = Math.sin((20 * Math.PI) / 180) * Math.cos((60 * Math.PI) / 180);
const expV = Math.sin((20 * Math.PI) / 180) * Math.sin((60 * Math.PI) / 180);
check('u3d/v3d recover gaze direction', Math.hypot(u3d - expU, v3d - expV) < 0.05,
  `u3d=${u3d.toFixed(3)}/${expU.toFixed(3)}  v3d=${v3d.toFixed(3)}/${expV.toFixed(3)}`);

// Degenerate: all rays parallel (steady fixation) => center unlocatable => gated out.
const par = [];
for (let k = 0; k < 8; k++) par.push(rayFromGaze(20, 90));
const estPar = estimateEyeCenter(par);
check('parallel rays => null / low conditioning (gated out)', !estPar || estPar.conditioning < 0.1,
  estPar ? `cond=${estPar.conditioning.toFixed(2)}` : 'null');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
