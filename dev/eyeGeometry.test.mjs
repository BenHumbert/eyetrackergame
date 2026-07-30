/**
 * Unit test for aggregateEyes (src/calibration.js) — the per-eye pupil-geometry
 * aggregation logged per calibration point for the 3D eye-model / wearer signature.
 * Run:  node dev/eyeGeometry.test.mjs
 */
import { aggregateEyes, EYE_GEOM_KEYS } from '../src/calibration.js';

let failures = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const near = (a, b, t = 1e-6) => Math.abs(a - b) <= t;

// One found-eye result with the given per-key values (fills all EYE_GEOM_KEYS).
function eye(side, vals) {
  const e = { side, found: true };
  for (const k of EYE_GEOM_KEYS) e[k] = vals[k];
  return e;
}
// Build N samples; leftVals[i]/rightVals[i] provide per-frame per-key values (or a
// literal 'notfound' to emit a not-found eye, or null to omit the side entirely).
function samples(list) {
  return list.map(({ l, r }) => ({
    feature: { u: 0, v: 0 }, pose: {},
    ir: {
      left: l === 'notfound' ? { side: 'left', found: false } : l == null ? undefined : eye('left', l),
      right: r === 'notfound' ? { side: 'right', found: false } : r == null ? undefined : eye('right', r),
    },
  }));
}
const V = (rawCx) => ({ rawCx, rawCy: 100, cx: rawCx, cy: 100, major: 40, minor: 30, angle: 0.5, area: 900, confidence: 0.9, eyeCx: 160, eyeCy: 120, eyeR: 80, eyeConf: 0.7, u3d: rawCx / 100, v3d: 0.1, eyeCond: 0.3, eyeResid: 2, eyeNRays: 30, glintX: rawCx - 5, glintY: 100, glintN: 2, pccrX: 5, pccrY: 0, boundarySupport: 0.9, boundaryN: 120, eyeFrozen: 0 });

// --- Test 1: both eyes, 5 found frames -> medians ----------------------------
{
  const s = samples([{ l: V(10), r: V(210) }, { l: V(20), r: V(220) }, { l: V(30), r: V(230) }, { l: V(40), r: V(240) }, { l: V(50), r: V(250) }]);
  const a = aggregateEyes(s);
  check('T1 returns both sides', a && a.left && a.right);
  check('T1 left rawCx median = 30', near(a.left.rawCx, 30), `got ${a.left?.rawCx}`);
  check('T1 right rawCx median = 230', near(a.right.rawCx, 230), `got ${a.right?.rawCx}`);
  check('T1 left n = 5', a.left.n === 5, `got ${a.left?.n}`);
  check('T1 carries eye-model fields', near(a.left.eyeR, 80) && near(a.left.u3d, 0.3), `eyeR=${a.left?.eyeR} u3d=${a.left?.u3d}`);
  check('T1 all EYE_GEOM_KEYS present', EYE_GEOM_KEYS.every((k) => a.left[k] != null));
}

// --- Test 2: not-found frames are excluded -----------------------------------
{
  const s = samples([{ l: V(10), r: 'notfound' }, { l: V(20), r: 'notfound' }, { l: V(30), r: V(200) }, { l: V(40), r: V(210) }, { l: V(50), r: V(220) }]);
  const a = aggregateEyes(s);
  check('T2 left uses all 5', a.left.n === 5 && near(a.left.rawCx, 30));
  check('T2 right uses only 3 found', a.right.n === 3 && near(a.right.rawCx, 210), `n=${a.right?.n} rawCx=${a.right?.rawCx}`);
}

// --- Test 3: <3 found for a side -> that side null ----------------------------
{
  const s = samples([{ l: V(10), r: V(200) }, { l: V(20), r: 'notfound' }, { l: V(30), r: 'notfound' }]);
  const a = aggregateEyes(s);
  check('T3 left present (3 found)', a.left && a.left.n === 3);
  check('T3 right null (<3 found)', a.right === null);
}

// --- Test 4: no IR payload at all -> null -------------------------------------
{
  const s = [{ feature: { u: 0, v: 0 }, pose: {} }, { feature: { u: 0, v: 0 }, pose: {} }, { feature: { u: 0, v: 0 }, pose: {} }];
  check('T4 non-IR frames -> null', aggregateEyes(s) === null);
}

// --- Test 5: missing/NaN fields become null, others still computed ------------
{
  const bad = () => { const v = V(30); v.u3d = undefined; v.v3d = NaN; return v; };
  const s = samples([{ l: bad(), r: null }, { l: bad(), r: null }, { l: bad(), r: null }]);
  const a = aggregateEyes(s);
  check('T5 present side computes valid fields', a.left && near(a.left.rawCx, 30));
  check('T5 undefined field -> null', a.left.u3d === null, `u3d=${a.left?.u3d}`);
  check('T5 NaN field -> null', a.left.v3d === null, `v3d=${a.left?.v3d}`);
  check('T5 omitted side -> null', a.right === null);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
