/**
 * Node unit test for the gaze model (src/gaze.js) after adding the distance
 * interaction terms (u·dist, v·dist + head translation tx, ty; 17-term basis). Run: node dev/gaze.test.mjs
 * Verifies the model can fit a DISTANCE-DEPENDENT feature→screen mapping and that
 * older shorter-basis calibrations are rejected (forcing a one-time recalibration).
 */
import { GazeModel } from '../src/gaze.js';

let failures = 0;
const check = (name, cond, detail = '') => {
  const ok = !!cond; if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// Deterministic RNG.
let s = 20260623;
const rnd = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
const rand = (a, b) => a + (b - a) * rnd();
const feat = () => ({
  u: rand(-1, 1), v: rand(-1, 1), yaw: rand(-0.3, 0.3), pitch: rand(-0.3, 0.3),
  dist: rand(40, 60), tx: rand(-4, 4), ty: rand(-4, 4),
});

// True screen mapping using ONLY terms inside the 17-term basis, with a DISTANCE
// interaction (u·dist) AND a HEAD-TRANSLATION interaction (tx, u·tx) — the new
// free-space-head capability under test.
const trueX = (f) => 960 + 700 * f.u + 60 * f.yaw + 8 * (f.u * f.dist) + 40 * (f.u * f.u) + 25 * f.tx + 4 * (f.u * f.tx);
const trueY = (f) => 540 + 700 * f.v + 60 * f.pitch + 8 * (f.v * f.dist) + 40 * (f.v * f.v) + 25 * f.ty + 4 * (f.v * f.ty);

const rows = Array.from({ length: 64 }, () => { const f = feat(); return { f, x: trueX(f), y: trueY(f) }; });
const m = GazeModel.fit(rows, 1e-4);

check('isReady with 17-term basis', m.isReady && m.wx.length === 17, `wx.length=${m.wx.length}`);

let se = 0; let n = 0;
for (let i = 0; i < 40; i++) { const f = feat(); const p = m.predict(f); se += (p.x - trueX(f)) ** 2 + (p.y - trueY(f)) ** 2; n++; }
const rms = Math.sqrt(se / n);
check('fits distance+head-position mapping (held-out RMS small)', rms < 12, `rms=${rms.toFixed(2)}px`);

const base = { u: 0.5, v: -0.4, yaw: 0.1, pitch: -0.05, dist: 45, tx: 0, ty: 0 };
// A distance change alone must move the predicted gaze (dist interaction live).
const dShift = Math.hypot(m.predict(base).x - m.predict({ ...base, dist: 58 }).x, m.predict(base).y - m.predict({ ...base, dist: 58 }).y);
check('distance shifts the prediction', dShift > 2, `Δ=${dShift.toFixed(1)}px`);
// A head LATERAL move alone must move the predicted gaze (tx/ty terms live).
const tShift = Math.hypot(m.predict(base).x - m.predict({ ...base, tx: 3, ty: 3 }).x, m.predict(base).y - m.predict({ ...base, tx: 3, ty: 3 }).y);
check('head translation shifts the prediction', tShift > 2, `Δ=${tShift.toFixed(1)}px`);

// Old 13-term calibration must be rejected so users are re-calibrated once.
const old = GazeModel.fromJSON({ wx: new Array(13).fill(0.1), wy: new Array(13).fill(0.1), mean: {}, std: {}, version: 3 });
check('old 13-term model rejected (forces recalibration)', old === null, `got ${old}`);

// MODEL_VERSION gate (F1): a current-version 17-term model round-trips and loads; a
// version MISMATCH is rejected even with the right basis length (a future basis change
// that keeps 17 terms must still force recalibration); a version-less legacy object
// still loads on the length check (back-compat). Robust to the actual version number.
const cur = m.toJSON();
check('current-version model loads', GazeModel.fromJSON(cur)?.isReady === true, `version=${cur.version}`);
check('version mismatch rejected (forces recalibration)',
  GazeModel.fromJSON({ ...cur, version: cur.version + 1 }) === null, `bumped to ${cur.version + 1}`);
check('version-less legacy model still loads (back-compat)',
  (() => { const o = { ...cur }; delete o.version; return GazeModel.fromJSON(o)?.isReady === true; })());

// --- #9: opts.poseScale cures the correlated-pose overfit --------------------
// TRAIN pose is correlated with the eye signal (yaw≈0.4u, pitch≈0.4v) though the TRUE
// mapping is eye-only. A uniform ridge (poseScale=1) lets the collinear head terms soak
// up eye variance and then fail when pose is DECORRELATED; penalizing the head terms
// (poseScale≫1) shrinks toward the eye-only mapping that generalizes. This is the
// grid-only-val=11° overfit in miniature.
{
  const eyeX = (u) => 960 + 700 * u + 40 * u * u;
  const eyeY = (v) => 540 + 700 * v + 40 * v * v;
  const jit = () => rand(-0.02, 0.02);
  const trainRows = Array.from({ length: 40 }, () => {
    const u = rand(-1, 1), v = rand(-1, 1);
    const f = { u, v, yaw: 0.4 * u + jit(), pitch: 0.4 * v + jit(), dist: 50, tx: 0, ty: 0 };
    return { f, x: eyeX(u), y: eyeY(v) };
  });
  // TEST pose is INDEPENDENT of the eye signal — the cross-pose regime the model must hold up in.
  const testRows = Array.from({ length: 60 }, () => {
    const u = rand(-1, 1), v = rand(-1, 1);
    const f = { u, v, yaw: rand(-0.4, 0.4), pitch: rand(-0.4, 0.4), dist: 50, tx: 0, ty: 0 };
    return { f, x: eyeX(u), y: eyeY(v) };
  });
  const heldOut = (poseScale) => {
    const mm = GazeModel.fit(trainRows, 0.02, { poseScale });
    let se = 0; for (const r of testRows) { const p = mm.predict(r.f); se += (p.x - r.x) ** 2 + (p.y - r.y) ** 2; }
    return Math.sqrt(se / testRows.length);
  };
  const rmsUniform = heldOut(1);   // legacy uniform ridge — overfits the correlated pose
  const rmsShrunk = heldOut(50);   // head terms shrunk hard — generalizes
  check('poseScale=1 identical to legacy fit (backward compat)',
    (() => { const a = GazeModel.fit(trainRows, 0.02), b = GazeModel.fit(trainRows, 0.02, { poseScale: 1 });
      return a.wx.every((w, i) => Math.abs(w - b.wx[i]) < 1e-12) && a.wy.every((w, i) => Math.abs(w - b.wy[i]) < 1e-12); })());
  check('poseScale>1 lowers held-out error under correlated-pose training',
    rmsShrunk < rmsUniform * 0.7, `uniform=${rmsUniform.toFixed(1)}px  shrunk=${rmsShrunk.toFixed(1)}px`);
  const headMag = (mm) => [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].reduce((s, i) => s + Math.abs(mm.wx[i]) + Math.abs(mm.wy[i]), 0);
  check('poseScale shrinks the head-term weights',
    headMag(GazeModel.fit(trainRows, 0.02, { poseScale: 50 })) < headMag(GazeModel.fit(trainRows, 0.02, { poseScale: 1 })) * 0.5,
    `|head| uniform=${headMag(GazeModel.fit(trainRows, 0.02)).toFixed(0)} shrunk=${headMag(GazeModel.fit(trainRows, 0.02, { poseScale: 50 })).toFixed(0)}`);
}

// --- #9 hybrid mapper: local residual corrector ------------------------------
// On a mapping with a SMOOTH but NON-polynomial ripple in (u,v) that the 17-term
// quadratic cannot represent, the local residual corrector must lower held-out error;
// it must be a NO-OP below minRows (Quick Calibrate), fall back to the poly far from
// data, preserve predict = predictRaw + bias, and round-trip through JSON.
{
  const ripple = (a, b) => 60 * Math.sin(3 * a) * Math.cos(3 * b); // smooth, not low-order poly
  const tX = (f) => 960 + 700 * f.u + 40 * f.u * f.u + 25 * f.tx + ripple(f.u, f.v);
  const tY = (f) => 540 + 700 * f.v + 40 * f.v * f.v + 25 * f.ty + ripple(f.v, f.u);
  const gen = () => { const f = { u: rand(-1, 1), v: rand(-1, 1), yaw: 0, pitch: 0, dist: 50, tx: rand(-2, 2), ty: rand(-2, 2) }; return { f, x: tX(f), y: tY(f) }; };
  const train = Array.from({ length: 160 }, gen);
  const test = Array.from({ length: 200 }, gen);
  const cfg = { h: 0.7, ridge: 0.05, minRows: 30 };
  const rms = (m) => { let se = 0; for (const r of test) { const p = m.predict(r.f); se += (p.x - r.x) ** 2 + (p.y - r.y) ** 2; } return Math.sqrt(se / test.length); };
  const mPoly = GazeModel.fit(train, 1e-3);
  const mHybr = GazeModel.fit(train, 1e-3, { local: cfg });
  const rP = rms(mPoly), rH = rms(mHybr);
  check('local corrector lowers held-out RMS on non-poly structure', rH < rP * 0.7, `poly=${rP.toFixed(1)}px hybrid=${rH.toFixed(1)}px`);
  check('corrector stored with one point per calibration row', !!mHybr.local && mHybr.local.pts.length === train.length);
  check('plain fit (no opts.local) has NO corrector (back-compat default)', mPoly.local === null);
  // NO-OP below minRows → Quick Calibrate path unchanged (identical to pure poly).
  const few = train.slice(0, 20);
  const mFewPoly = GazeModel.fit(few, 1e-3);
  const mFewHybr = GazeModel.fit(few, 1e-3, { local: cfg });
  check('corrector disabled below minRows (Quick Calibrate untouched)', mFewHybr.local === null);
  check('below minRows predicts identically to pure poly',
    (() => { const f = gen().f; const a = mFewPoly.predict(f), b = mFewHybr.predict(f); return Math.hypot(a.x - b.x, a.y - b.y) < 1e-9; })());
  // predict = predictRaw + bias must still hold WITH a corrector active.
  { const f = gen().f; mHybr.bias = { x: 11, y: -7 }; const raw = mHybr.predictRaw(f), p = mHybr.predict(f);
    check('predict = predictRaw + bias (corrector active)', Math.abs(p.x - (raw.x + 11)) < 1e-9 && Math.abs(p.y - (raw.y - 7)) < 1e-9); mHybr.bias = { x: 0, y: 0 }; }
  // Far from all training data → correction vanishes → falls back to the polynomial.
  { const c = mHybr._localCorrection({ u: 8, v: 8, yaw: 0, pitch: 0, dist: 50, tx: 0, ty: 0 });
    check('correction vanishes far from data (poly fall-back)', Math.hypot(c.x, c.y) < 1e-6, `|c|=${Math.hypot(c.x, c.y).toExponential(1)}`); }
  // Round-trip: local survives toJSON/fromJSON and predicts identically.
  { const back = GazeModel.fromJSON(mHybr.toJSON()); const f = gen().f; const a = mHybr.predict(f), b = back.predict(f);
    check('local corrector round-trips through JSON', !!back.local && Math.hypot(a.x - b.x, a.y - b.y) < 1e-9); }
  // Back-compat: a saved model with NO local field loads and predicts as pure poly.
  { const j = mPoly.toJSON(); delete j.local; const back = GazeModel.fromJSON(j); const f = gen().f; const a = mPoly.predict(f), b = back.predict(f);
    check('pre-#9 model (no local field) loads as pure poly', back.local === null && Math.hypot(a.x - b.x, a.y - b.y) < 1e-9); }
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
