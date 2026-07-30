/**
 * dev/calibTrim.test.mjs — Run: node dev/calibTrim.test.mjs
 * Proves the robust fit guard (calibration.js trimPoisonedRows): a handful of POISONED
 * training rows (e.g. a one-eye capture from a mis-aimed camera, label ~2000px off) are
 * detected by residual and dropped before the final fit; clean data is left untouched.
 * On-rig motivation + cross-session A/B: see the trimPoisonedRows docstring.
 */
import { trimPoisonedRows } from '../src/calibration.js';
import { GazeModel } from '../src/gaze.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const feat = (u, v, i = 0) => ({ u, v, yaw: 0.01 * (i % 5), pitch: 0.3, roll: 0, dist: -38, tx: 1, ty: 4 });
const MAP = (u, v) => ({ x: 2000 * u + 1160, y: 1800 * v + 600 }); // clean feature→screen truth
const cleanRow = (u, v, i) => { const p = MAP(u, v); return { f: feat(u, v, i), x: p.x + (i % 3) - 1, y: p.y + (i % 5) - 2 }; };

// 40 clean rows spanning the feature space (deterministic ±1-2px label noise)
const clean = [];
let i = 0;
for (const u of [-0.4, -0.2, 0, 0.2, 0.4]) for (const v of [-0.3, -0.15, 0, 0.15, 0.3]) clean.push(cleanRow(u, v, i++));
for (const u of [-0.3, -0.1, 0.1, 0.3, 0.35]) for (const v of [-0.25, 0.05, 0.25]) clean.push(cleanRow(u, v, i++));
const OPTS = { floorPx: 200, k: 4, maxFrac: 0.1, minRows: 30 };

// --- T1: clean data → nothing dropped ---------------------------------------------------
{
  const r = trimPoisonedRows(clean, 0.01, OPTS);
  check('T1 clean data drops nothing', r.dropped === 0 && r.rows.length === clean.length, `dropped=${r.dropped}`);
}

// --- T2: poisoned rows are dropped and the fit recovers ---------------------------------
{
  const poison = [
    { f: feat(0.36, -0.17, 99), x: MAP(0.36, -0.17).x + 2300, y: MAP(0.36, -0.17).y - 700 }, // the real-case shape
    { f: feat(-0.35, 0.2, 98), x: MAP(-0.35, 0.2).x - 1500, y: MAP(-0.35, 0.2).y + 900 },
  ];
  const rows = [...clean, ...poison];
  const r = trimPoisonedRows(rows, 0.01, OPTS);
  // Both poisoned rows must go; the skewed initial fit may take a bystander with them —
  // acceptable (drop volume stays capped) as long as the refit recovers (checked below).
  check('T2 both poisoned rows dropped (small collateral ok)',
    !r.rows.includes(poison[0]) && !r.rows.includes(poison[1]) && r.dropped >= 2 && r.dropped <= 4, `dropped=${r.dropped}`);
  // the trimmed fit must beat the poisoned fit on a clean holdout point
  const hold = { f: feat(0.25, -0.2), ...MAP(0.25, -0.2) };
  const e = (m) => { const p = m.predict(hold.f); return Math.hypot(p.x - hold.x, p.y - hold.y); };
  const bad = e(GazeModel.fit(rows, 0.01, { poseScale: 15 }));
  const good = e(GazeModel.fit(r.rows, 0.01, { poseScale: 15 }));
  check('T2 trimmed fit beats poisoned fit on clean holdout', good < bad * 0.5, `poisoned=${bad.toFixed(0)}px trimmed=${good.toFixed(0)}px`);
}

// --- T3: small row sets (quick mode) are never trimmed ----------------------------------
{
  const small = clean.slice(0, 8).concat([{ f: feat(0.3, 0.3), x: 99999, y: 99999 }]);
  const r = trimPoisonedRows(small, 0.01, OPTS);
  check('T3 < minRows → no-op even with poison', r.dropped === 0 && r.rows.length === small.length);
}

// --- T4: drop volume is capped at maxFrac (worst offenders kept out first) ---------------
// Poison in OPPOSING directions so the initial fit stays near truth and all 10 rows flag
// (coordinated same-direction contamination >~15% can mask itself by dragging the fit —
// that's rig-failure territory, which rigAimWarning catches at the source instead).
{
  const many = [...clean];
  for (let j = 0; j < 10; j++) {
    const s = j % 2 ? 1 : -1;
    many.push({ f: feat(0.1 + 0.02 * j, -0.1, 90 + j), x: MAP(0.1 + 0.02 * j, -0.1).x + s * (3000 + 100 * j), y: MAP(0.1 + 0.02 * j, -0.1).y });
  }
  const r = trimPoisonedRows(many, 0.01, OPTS);
  const cap = Math.floor(many.length * OPTS.maxFrac);
  check('T4 drops capped at maxFrac', r.dropped === cap, `dropped=${r.dropped} cap=${cap}`);
}

// --- T5: opts null disables the guard ----------------------------------------------------
{
  const rows = [...clean, { f: feat(0, 0), x: 99999, y: 99999 }];
  const r = trimPoisonedRows(rows, 0.01, null);
  check('T5 null opts → guard off', r.dropped === 0 && r.rows.length === rows.length);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
