/**
 * Node simulation proving the population-prior mechanism: a SHORT calibration
 * (5 points) regularized toward a prior built from many users' rich data lands
 * about as accurately as a FULL calibration, and far better than 5 points alone.
 * Run: node dev/prior.test.mjs
 */
import { GazeModel } from '../src/gaze.js';

let failures = 0;
const check = (name, cond, detail = '') => {
  const ok = !!cond; if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

let s = 7;
const rnd = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
const rand = (a, b) => a + (b - a) * rnd();
const feat = () => ({ u: rand(-1, 1), v: rand(-1, 1), yaw: rand(-0.3, 0.3), pitch: rand(-0.3, 0.3), dist: rand(40, 60) });

// Raw 13-term basis (same span the model fits in), used to synthesize ground truth.
const terms = (f) => {
  const { u, v, yaw, pitch, dist } = f;
  return [1, u, v, u * u, v * v, u * v, yaw, pitch, dist, u * yaw, v * pitch, u * dist, v * dist];
};
const dot = (w, t) => w.reduce((acc, wi, i) => acc + wi * t[i], 0);

// Population-mean mapping (shared structure across people).
const WX = [960, 700, 0, 30, 0, 0, 80, 0, 2, 50, 0, 6, 0];
const WY = [540, 0, 700, 0, 30, 0, 0, 80, 2, 0, 50, 0, 6];
// Each person deviates modestly from the population mean (eye geometry / rig / monitor).
const makeUser = () => ({
  wx: WX.map((w) => w + rand(-1, 1) * (0.08 * Math.abs(w) + 0.5)),
  wy: WY.map((w) => w + rand(-1, 1) * (0.08 * Math.abs(w) + 0.5)),
});
const rowsFor = (user, n) => Array.from({ length: n }, () => {
  const f = feat();
  return { f, x: dot(user.wx, terms(f)), y: dot(user.wy, terms(f)) };
});
const rms = (model, user, n = 80) => {
  let se = 0;
  for (let i = 0; i < n; i++) {
    const f = feat();
    const p = model.predict(f);
    se += (p.x - dot(user.wx, terms(f))) ** 2 + (p.y - dot(user.wy, terms(f))) ** 2;
  }
  return Math.sqrt(se / n);
};

// Build the PRIOR from 10 users' rich (50-point) calibrations pooled together.
const pooled = [];
for (let k = 0; k < 10; k++) pooled.push(...rowsFor(makeUser(), 50));
const prior = GazeModel.fit(pooled, 0.05);
check('prior is ready (17-term)', prior.isReady && prior.wx.length === 17);

// A NEW user. Compare: 5-pt alone vs 5-pt+prior vs a full 40-pt calibration.
const user = makeUser();
const few = rowsFor(user, 5);
const full = rowsFor(user, 40);
const mFew = GazeModel.fit(few, 0.05);
const mFewPrior = GazeModel.fit(few, 0.05, { prior });
const mFull = GazeModel.fit(full, 0.05);

const eFew = rms(mFew, user);
const eFewPrior = rms(mFewPrior, user);
const eFull = rms(mFull, user);
console.log(`  RMS — 5pt alone: ${eFew.toFixed(1)}px   5pt+prior: ${eFewPrior.toFixed(1)}px   full(40pt): ${eFull.toFixed(1)}px`);

check('prior massively improves a 5-point calibration', eFewPrior < 0.5 * eFew, `${eFewPrior.toFixed(1)} vs ${eFew.toFixed(1)}`);
check('5pt+prior approaches a full calibration', eFewPrior < eFull * 2.5 + 15, `${eFewPrior.toFixed(1)} vs full ${eFull.toFixed(1)}`);
check('no behavior change when no prior passed', (() => {
  const a = GazeModel.fit(full, 0.05);
  const b = GazeModel.fit(full, 0.05, {});
  return Math.abs(a.wx[1] - b.wx[1]) < 1e-9;
})());

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
