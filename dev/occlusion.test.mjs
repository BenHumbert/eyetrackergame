// dev/occlusion.test.mjs
// Run: node dev/occlusion.test.mjs
//
// Proves the #7 IR occlusion gate (src/occlusion.js): normal pupils pass; the blown-out
// blobs seen in a REAL grid recording (major 90-175px, area 2000-8000) are dropped; a
// low robust inlier fraction is dropped; the temporal jump gate is OFF unless enabled and
// never fires on a fast saccade with clean geometry.

import { occlusionVerdict } from '../src/occlusion.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

// Same bounds as IR.occlusion (320x240 capture).
const O = { maxMajorPx: 60, maxAreaPx: 1400, maxAspect: 2.6, minInlierFrac: 0.4, maxJumpPx: 0, jumpWindowMs: 200 };

// A normal IR pupil from the real dataset.
const normal = { found: true, cx: 178, cy: 144, major: 32.5, minor: 26, area: 640, inlierFrac: 0.82 };
check('normal pupil kept', occlusionVerdict(normal, O).drop === false);
check('normal pupil, moments path (no inlierFrac) kept', occlusionVerdict({ ...normal, inlierFrac: undefined }, O).drop === false);

// Real blown-out detections (values straight out of the 19-34-06 grid export).
check('blown-out major=103 dropped', occlusionVerdict({ found: true, major: 102.96, minor: 43.17, area: 2676, cx: 81, cy: 65 }, O).drop === true);
check('blown-out major=175 dropped', occlusionVerdict({ found: true, major: 175.6, minor: 94.2, area: 6464, cx: 152, cy: 175 }, O).drop === true);
check('big AREA but sub-60 major still dropped', occlusionVerdict({ found: true, major: 55, minor: 42, area: 1900, cx: 100, cy: 100 }, O).reason === 'area');
check('extreme aspect dropped', occlusionVerdict({ found: true, major: 50, minor: 15, area: 700, cx: 100, cy: 100 }, O).reason === 'aspect');

// Robust inlier fraction: a clipped boundary (few inliers) is dropped even at normal size.
check('low inlierFrac dropped', occlusionVerdict({ ...normal, inlierFrac: 0.25 }, O).reason === 'inlier');
check('inlierFrac ignored when disabled', occlusionVerdict({ ...normal, inlierFrac: 0.25 }, { ...O, minInlierFrac: 0 }).drop === false);

// not-found always drops.
check('not-found dropped', occlusionVerdict({ found: false }, O).drop === true);

// Temporal jump gate: OFF by default (maxJumpPx 0) → a big jump is KEPT (protects saccades).
const last = { cx: 100, cy: 100, tMs: 1000 };
const jumped = { ...normal, cx: 160, cy: 100 }; // 60px jump
check('jump ignored when gate OFF (saccade safe)', occlusionVerdict(jumped, O, last, 1030).drop === false);
// Enabled → a 60px jump within the window is dropped...
check('jump dropped when gate ON', occlusionVerdict(jumped, { ...O, maxJumpPx: 40 }, last, 1030).reason === 'jump');
// ...but a small move is kept, and an old last-good (outside window) never fires.
check('small move kept with gate ON', occlusionVerdict({ ...normal, cx: 110, cy: 100 }, { ...O, maxJumpPx: 40 }, last, 1030).drop === false);
check('jump outside window not flagged', occlusionVerdict(jumped, { ...O, maxJumpPx: 40 }, last, 1500).drop === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
