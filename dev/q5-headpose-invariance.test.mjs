// dev/q5-headpose-invariance.test.mjs
// Run: node dev/q5-headpose-invariance.test.mjs
//
// Proves the Phase-0a fix: head-pose-augmented calibration (off-center targets fixated
// under head pitch) recovers the pitch / v*pitch coupling that center-only calibration
// cannot separate. Uses a synthetic generative truth in which the vertical eye feature
// couples with pitch in an ECCENTRICITY-dependent way — a coupling that is invisible at
// screen center (where the current calibration collects all its head-pose data).

import { GazeModel } from '../src/gaze.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`FAIL   ${name}   ${detail}`); }
};

const W = 1920;
const H = 1080;
const K = 0.25; // eye-feature gain
const C = 0.9; // VOR-style pitch -> vertical-eye coupling (present at center)
const D = 1.0; // eccentricity-dependent coupling (ONLY visible off-center)

// Deterministic tiny noise (no Math.random, for repeatability).
let _s = 12345;
const rnd = () => { _s = (_s * 16807) % 2147483647; return (_s - 1) / 2147483646; };
const noise = (a) => (rnd() - 0.5) * 2 * a;

// One labeled calibration row for a fixation at normalized (txn, tyn) in [-0.5,0.5]
// while the head is at pitch p (radians). Screen target is the ground truth.
function row(txn, tyn, p) {
  const u = txn / K + noise(0.002);
  const v = tyn / K - C * p - D * tyn * p + noise(0.002);
  return {
    f: { u, v, yaw: 0, pitch: p, roll: 0, dist: 0, tx: 0, ty: 0 },
    x: W * (0.5 + txn),
    y: H * (0.5 + tyn),
  };
}

// Grid captured with a still (neutral) head — pins the linear v coefficient.
const GRID = [-0.4, -0.13, 0.13, 0.4];
const baseGrid = [];
for (const tx of GRID) for (const ty of GRID) baseGrid.push(row(tx, ty, 0));

const PITCHES = [-0.18, -0.09, 0.09, 0.18];

// Dataset A (current behaviour): grid at p=0  +  CENTER-only across pitches.
const A = [...baseGrid];
for (const p of PITCHES) A.push(row(0, 0, p));

// Dataset B (augmented): A  +  OFF-CENTER corners across pitches.
const CORNERS = [[-0.35, -0.35], [0.35, -0.35], [0.35, 0.35], [-0.35, 0.35]];
const B = [...A];
for (const p of PITCHES) for (const [tx, ty] of CORNERS) B.push(row(tx, ty, p));

const modelA = GazeModel.fit(A, 0.02);
const modelB = GazeModel.fit(B, 0.02);

// Held-out test: off-center points at non-zero pitch.
const TEST_PTS = [[-0.3, -0.3], [0.3, 0.3], [0, -0.35], [0.35, 0]];
const rmsAt = (m, p) => {
  const rows = TEST_PTS.map(([tx, ty]) => row(tx, ty, p));
  return Math.sqrt(rows.reduce((s, r) => {
    const pr = m.predict(r.f);
    return s + (pr.x - r.x) ** 2 + (pr.y - r.y) ** 2;
  }, 0) / rows.length);
};
const rms = (m) => (rmsAt(m, -0.15) + rmsAt(m, 0.15)) / 2;

const errA = rms(modelA);
const errB = rms(modelB);
console.log(`  center-only RMS = ${errA.toFixed(1)}px    augmented RMS = ${errB.toFixed(1)}px`);

check('augmented at least halves off-center-under-pitch error', errB < errA * 0.5, `A=${errA.toFixed(1)} B=${errB.toFixed(1)}`);
check('augmented absolute error is small (<12px)', errB < 12, `B=${errB.toFixed(1)}`);
check('augmented error is pitch-symmetric', Math.abs(rmsAt(modelB, 0.15) - rmsAt(modelB, -0.15)) < 6,
  `+=${rmsAt(modelB, 0.15).toFixed(1)} -=${rmsAt(modelB, -0.15).toFixed(1)}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
