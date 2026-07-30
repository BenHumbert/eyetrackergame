// dev/analyze-followdot.mjs — diagnose a "follow the dot" (training-recorder) export.
//
// The follow-the-dot task DELIBERATELY moves the head and sweeps ~90% of the screen,
// so its mean error is NOT comparable to a static calibration number. This separates
// the causes: how much the head moved, the accuracy actually achievable on this data,
// how much of the error is head movement, WHERE on the screen it breaks, and whether
// the IR vertical channel is noisy.
//
// Run: node dev/analyze-followdot.mjs <path-to-export.json>
import { GazeModel } from '../src/gaze.js';
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: node dev/analyze-followdot.mjs <export.json>'); process.exit(2); }
const data = JSON.parse(readFileSync(file, 'utf8'));
const rows = (data.rows || []).filter((r) => r && r.f);
const geom = data.geom;
if (rows.length < 40) { console.error(`only ${rows.length} usable rows`); process.exit(2); }
const pxToDeg = (px) => (2 * Math.atan((px * geom.pxPitchMm) / 2 / geom.viewDistMm) * 180) / Math.PI;
const deg = (r) => (r * 180) / Math.PI;
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const rng = (a) => [Math.min(...a), Math.max(...a)];

console.log(`\nFile: ${file.split(/[\\/]/).pop()}`);
const s = data.stats || {};
console.log(`mode=${data.mode} rows=${rows.length}  reported: mean=${s.meanErrDeg}° onTarget=${s.onTargetPct}% coverage=${s.coveragePct}%`);

// --- How much the head moved during the run (this task asks you to move it) ---
console.log('\n--- Head movement during the run (bigger = harder for a static calibration) ---');
for (const k of ['yaw', 'pitch', 'roll']) { const r = rng(rows.map((x) => deg(x.f[k]))); console.log(`  ${k.padEnd(6)} ${r[0].toFixed(1)}..${r[1].toFixed(1)}°   spread ${(r[1] - r[0]).toFixed(1)}°`); }
for (const k of ['dist', 'tx', 'ty']) { const r = rng(rows.map((x) => x.f[k])); console.log(`  ${k.padEnd(6)} ${r[0].toFixed(1)}..${r[1].toFixed(1)}    spread ${(r[1] - r[0]).toFixed(2)}`); }

// --- Accuracy actually achievable on THIS data: train first half, test held-out 2nd ---
const half = Math.floor(rows.length / 2);
const train = rows.slice(0, half);
const test = rows.slice(half);
const meanPose = {};
for (const k of ['yaw', 'pitch', 'roll', 'dist', 'tx', 'ty']) meanPose[k] = mean(rows.map((r) => r.f[k]));
const freeze = (r) => ({ ...r, f: { ...r.f, ...meanPose } }); // pose-blind: only u,v vary
const evalDeg = (m, set) => pxToDeg(mean(set.map((r) => { const p = m.predict(r.f); return Math.hypot(p.x - r.x, p.y - r.y); })));
function fitEval(name, tr, te) {
  try { const m = GazeModel.fit(tr, 0.03); console.log(`  ${name.padEnd(32)} held-out ${evalDeg(m, te).toFixed(2)}°   in-sample ${evalDeg(m, tr).toFixed(2)}°`); return m; }
  catch (e) { console.log(`  ${name.padEnd(32)} (fit failed: ${e.message})`); return null; }
}
console.log('\n--- Achievable fit on this recording (train 1st half → test 2nd half) ---');
const mFull = fitEval('u,v + head pose', train, test);
fitEval('u,v only (pose frozen ≈ static)', train.map(freeze), test.map(freeze));
console.log('  (if "+ pose" ≪ "frozen", head movement is the problem AND head-varied training fixes it)');

// --- Where on the screen does it break? held-out error by screen third ---
if (mFull) {
  const bins = {};
  for (const r of test) {
    const cx = Math.min(2, (r.nx * 3) | 0);
    const cy = Math.min(2, (r.ny * 3) | 0);
    const p = mFull.predict(r.f);
    (bins[`${cy},${cx}`] ||= []).push(pxToDeg(Math.hypot(p.x - r.x, p.y - r.y)));
  }
  console.log('\n--- Held-out error by screen region (top→bottom rows, left→right cols) ---');
  for (let cy = 0; cy < 3; cy++) console.log('  ' + [0, 1, 2].map((cx) => (bins[`${cy},${cx}`] ? mean(bins[`${cy},${cx}`]).toFixed(1) + '°' : '  -').padStart(7)).join(''));
}

// --- IR signal noise: frame-to-frame jitter (v >> u ⇒ noisy / occluded vertical) ---
const jit = (k) => { let acc = 0; for (let i = 1; i < rows.length; i++) acc += Math.abs(rows[i].f[k] - rows[i - 1].f[k]); return acc / (rows.length - 1); };
console.log('\n--- IR frame-to-frame jitter (v >> u ⇒ noisy vertical channel) ---');
console.log(`  u=${jit('u').toFixed(4)}   v=${jit('v').toFixed(4)}\n`);
