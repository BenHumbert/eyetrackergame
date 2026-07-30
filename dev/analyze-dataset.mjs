// dev/analyze-dataset.mjs — Breakdown of an exported eyescore-gaze dataset.
// Fits the gaze model the way the app does (pickLambda LOO + ridge) on different
// row subsets so you can see what each calibration pass contributes, plus head-
// stability and IR-signal-noise diagnostics. Use while tuning calibration.
//
// Run: node dev/analyze-dataset.mjs <path-to-export.json>
import { GazeModel } from '../src/gaze.js';
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: node dev/analyze-dataset.mjs <export.json>'); process.exit(2); }
const data = JSON.parse(readFileSync(file, 'utf8'));
const geom = data.geom;
const val = data.validation || [];
const rows = data.rows || [];
const pxToDeg = (px) => (2 * Math.atan((px * geom.pxPitchMm) / 2 / geom.viewDistMm) * 180) / Math.PI;
const deg = (r) => (r * 180) / Math.PI;
const rng = (a) => [Math.min(...a), Math.max(...a)];

const groupOf = (r) => {
  const t = r.tag || 'untagged';
  if (t.startsWith('headpose-aug')) return 'aug';
  if (t.startsWith('rotgrid')) return 'rotgrid';
  return t; // 'grid' | 'headfree' | 'pose' | ...
};
const groups = {};
for (const r of rows) { const g = groupOf(r); (groups[g] = groups[g] || []).push(r); }

// Replicate calibration.js pickLambda (leave-one-out CV). poseScale threads the #9
// per-term ridge through so the LOO pick is fair for a given head-term shrinkage.
function pickLambda(rs, cands = [0.003, 0.01, 0.03, 0.1], poseScale = 1) {
  if (rs.length < 6) return cands[0];
  let best = cands[0], bestErr = Infinity;
  for (const lam of cands) {
    let err = 0;
    for (let i = 0; i < rs.length; i++) {
      const tr = rs.filter((_, j) => j !== i);
      try { const m = GazeModel.fit(tr, lam, { poseScale }); const p = m.predict(rs[i].f); err += Math.hypot(p.x - rs[i].x, p.y - rs[i].y); }
      catch { err += 1e9; }
    }
    if (err < bestErr) { bestErr = err; best = lam; }
  }
  return best;
}
const evalOn = (m, set) => set.reduce((s, r) => { const p = m.predict(r.f); return s + Math.hypot(p.x - r.x, p.y - r.y); }, 0) / (set.length || 1);
function report(name, subset) {
  if (subset.length < 4 || !val.length) { console.log(`${name.padEnd(26)} n=${subset.length} (skip)`); return; }
  const lam = pickLambda(subset);
  const m = GazeModel.fit(subset, lam);
  console.log(`${name.padEnd(26)} n=${String(subset.length).padStart(3)} λ=${String(lam).padEnd(6)} val=${pxToDeg(evalOn(m, val)).toFixed(2)}°  train=${pxToDeg(evalOn(m, subset)).toFixed(2)}°`);
}

console.log(`\nFile: ${file.split(/[\\/]/).pop()}`);
console.log(`mode=${data.mode} modelVersion=${data.modelVersion} reportedVal=${Number(data.validationErrorDeg).toFixed(2)}° viewport=${data.viewport.w}x${data.viewport.h}`);
console.log('counts:', Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])), '+ val:', val.length, '\n');

const grid = groups.grid || [];
console.log('--- Validation error by training subset (lower = better) ---');
report('grid only', grid);
for (const g of ['headfree', 'aug', 'rotgrid']) if (groups[g]) report(`grid + ${g}`, [...grid, ...groups[g]]);
report('FULL (all non-val rows)', rows.filter((r) => groupOf(r) !== 'val'));

// #9 pose-term ridge sweep: penalize ONLY the head/interaction terms (basis idx>=6)
// harder and re-pick lambda. If grid-only val drops as poseScale rises, the head terms
// were overfitting pose that's correlated with gaze — the fix is to ship a poseScale>1.
if (val.length) {
  const full = rows.filter((r) => groupOf(r) !== 'val');
  const scales = [1, 3, 10, 30, 1e9];
  const head = (s) => (s >= 1e9 ? 'eye-only' : `x${s}`);
  const cell = (subset, s) => {
    if (subset.length < 4) return '  -   ';
    const lam = pickLambda(subset, undefined, s);
    const m = GazeModel.fit(subset, lam, { poseScale: s });
    return pxToDeg(evalOn(m, val)).toFixed(2);
  };
  console.log('\n--- #9 pose-term ridge sweep (held-out val°, lower=better; shrinks ONLY head terms) ---');
  console.log('poseScale'.padEnd(20) + scales.map((s) => head(s).padStart(9)).join(''));
  const sweepRow = (name, subset) => console.log(name.padEnd(20) + scales.map((s) => cell(subset, s).padStart(9)).join(''));
  sweepRow('grid only', grid);
  if (groups.rotgrid) sweepRow('grid + rotgrid', [...grid, ...groups.rotgrid]);
  sweepRow('FULL', full);
}

if (grid.length) {
  const d = rng(grid.map((r) => r.f.dist)), p = rng(grid.map((r) => deg(r.f.pitch))), tx = rng(grid.map((r) => r.f.tx));
  console.log('\n--- Head pose during the GRID (want SMALL spread) ---');
  console.log(`dist(tz):   ${d[0].toFixed(1)} .. ${d[1].toFixed(1)}   spread ${(d[1] - d[0]).toFixed(1)}`);
  console.log(`pitch(deg): ${p[0].toFixed(1)} .. ${p[1].toFixed(1)}   spread ${(p[1] - p[0]).toFixed(1)}°`);
  console.log(`tx:         ${tx[0].toFixed(2)} .. ${tx[1].toFixed(2)}   spread ${(tx[1] - tx[0]).toFixed(2)}`);
}

const byT = new Map();
for (const r of grid) { const k = `${r.nx},${r.ny}`; if (!byT.has(k)) byT.set(k, []); byT.get(k).push(r); }
const std = (a) => { const m = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
const us = [], vs = [];
for (const [, rs] of byT) { if (rs.length < 2) continue; us.push(std(rs.map((r) => r.f.u))); vs.push(std(rs.map((r) => r.f.v))); }
if (us.length) {
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  console.log('\n--- IR signal repeatability per grid target (std over repeats; v>>u = noisy vertical) ---');
  console.log(`u=${mean(us).toFixed(3)}   v=${mean(vs).toFixed(3)}   (${vs.length} repeated targets)`);
}

for (const g of ['aug', 'rotgrid', 'headfree']) if (groups[g]) {
  const y = rng(groups[g].map((r) => deg(r.f.yaw))), p = rng(groups[g].map((r) => deg(r.f.pitch)));
  console.log(`\n--- ${g} pose coverage: yaw ${y[0].toFixed(0)}..${y[1].toFixed(0)}°  pitch ${p[0].toFixed(0)}..${p[1].toFixed(0)}°  (n=${groups[g].length}) ---`);
}
console.log();
