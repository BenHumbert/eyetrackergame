/**
 * buildPrior.mjs — Build a population calibration PRIOR from exported datasets.
 *
 * Pools the labeled rows from one or more `eyescore-gaze-dataset/v1` JSON files
 * (exported via the "⬇ Export data" button after a calibration / Pose Trainer)
 * and fits a single GazeModel. The result is a `eyescore-gaze-prior/v1` file you
 * import in the app (🧠 Import prior) so others can do a short Quick Calibrate
 * that's regularized toward this prior.
 *
 * Scope: "same rig / monitor" — rows are reconstructed in pixels at the first
 * dataset's viewport (via the stored normalized nx/ny), so minor window-size
 * differences pool consistently. All inputs must be the same tracking mode.
 *
 * Usage:
 *   node dev/buildPrior.mjs <out-prior.json> <dataset1.json> [dataset2.json ...]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { GazeModel } from '../src/gaze.js';
import { CALIBRATION } from '../src/config.js';

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: node dev/buildPrior.mjs <out-prior.json> <dataset1.json> [dataset2.json ...]');
  process.exit(1);
}
const [outPath, ...inPaths] = args;

let mode = null;
let refVp = null;
const rows = [];
for (const p of inPaths) {
  let d;
  try { d = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { console.warn(`skip ${p}: ${e.message}`); continue; }
  if (d.schema !== 'eyescore-gaze-dataset/v1' || !Array.isArray(d.rows)) { console.warn(`skip ${p}: not a v1 dataset`); continue; }
  if (mode == null) { mode = d.mode; refVp = d.viewport; }
  if (d.mode !== mode) { console.warn(`skip ${p}: mode ${d.mode} != ${mode}`); continue; }
  const all = [...(d.rows || []), ...(d.validation || [])];
  let n = 0;
  for (const r of all) {
    if (!r.f) continue;
    // Reconstruct px at the reference viewport from the resolution-independent target.
    const x = r.nx != null ? r.nx * refVp.w : r.x;
    const y = r.ny != null ? r.ny * refVp.h : r.y;
    rows.push({ f: r.f, x, y });
    n++;
  }
  console.log(`+ ${p}: ${n} rows (mode ${d.mode})`);
}

if (rows.length < 20) {
  console.error(`Not enough pooled rows (${rows.length}). Export more calibrations (the Pose Trainer gives the densest data).`);
  process.exit(1);
}

// Modest ridge (prior is fit on lots of pooled data) + the #9 head-pose-term shrink,
// so the prior itself is eye-dominant and Quick Calibrate (which shrinks TOWARD this
// prior) inherits small pose terms. Rebuild the prior after changing CALIBRATION.poseScale.
const model = GazeModel.fit(rows, 0.05, { poseScale: CALIBRATION.poseScale });
const prior = {
  ...model.toJSON(), // wx, wy, mean, std, version, ... (and a default mode we override below)
  schema: 'eyescore-gaze-prior/v1',
  mode,
  builtFromFiles: inPaths.length,
  nSamples: rows.length,
  refViewport: refVp,
  createdAt: new Date().toISOString(),
};
writeFileSync(outPath, JSON.stringify(prior, null, 2));
console.log(`\nWrote ${outPath}: '${mode}' prior from ${rows.length} samples across ${inPaths.length} file(s).`);
console.log('Import it in the app via the dashboard → 🧠 Import prior, then use ⚡ Quick calibrate.');
