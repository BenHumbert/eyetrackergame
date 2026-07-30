/**
 * Node unit test for the boundary-support diagnostic (src/irPupil.js, Orlosky-stereo review).
 * Run:  node dev/boundarySupport.test.mjs
 *
 * Pins three properties:
 *   1. LOG-ONLY: the field never changes detection geometry, threshold selection, or
 *      confidence (the band knob only moves boundarySupport itself).
 *   2. DISCRIMINATIVE: a clean elliptical pupil scores high; an eyelid-clipped pupil
 *      (straight top chord) scores clearly lower — the case fill×(1−borderFrac) misses.
 *   3. The pure ratio helper is exact on synthetic points.
 */
import { detectPupil, boundarySupportRatio } from '../src/irPupil.js';

let failures = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

/** Grayscale image with a filled dark ellipse; optionally erased ("eyelid") above clipY. */
function ellipseImage(w, h, cx, cy, ra, rb, { bg = 200, fg = 20, clipY = null } = {}) {
  const gray = new Uint8ClampedArray(w * h).fill(bg);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if ((dx * dx) / (ra * ra) + (dy * dy) / (rb * rb) <= 1 && (clipY == null || y >= clipY)) {
        gray[y * w + x] = fg;
      }
    }
  }
  return { gray, width: w, height: h };
}

const W = 640;
const H = 480;

// --- T1: pure helper is exact on synthetic points ----------------------------
{
  const on = [];
  const off = [];
  for (let i = 0; i < 64; i++) {
    const a = (i / 64) * 2 * Math.PI;
    on.push([10 * Math.cos(a), 10 * Math.sin(a)]);   // exactly on a circle r=10
    off.push([15 * Math.cos(a), 15 * Math.sin(a)]);  // r=1.5 normalized — far outside the band
  }
  check('T1 on-ellipse points → 1.0', boundarySupportRatio(on, 0, 0, 10, 10, 0, 0.15) === 1);
  check('T1 off-ellipse points → 0.0', boundarySupportRatio(off, 0, 0, 10, 10, 0, 0.15) === 0);
  check('T1 empty points → null', boundarySupportRatio([], 0, 0, 10, 10, 0, 0.15) === null);
  check('T1 degenerate axis → null', boundarySupportRatio(on, 0, 0, 10, 0, 0, 0.15) === null);
}

// --- T2: clean pupil → high support; fields present + sane -------------------
let cleanSupport;
{
  const r = detectPupil(ellipseImage(W, H, 320, 240, 40, 28));
  cleanSupport = r.boundarySupport;
  check('T2 clean found', r.found);
  check('T2 boundarySupport high on a clean ellipse', r.boundarySupport != null && r.boundarySupport >= 0.85, `support=${r.boundarySupport}`);
  check('T2 boundaryN plausible (>=30 boundary px)', r.boundaryN >= 30, `n=${r.boundaryN}`);
  check('T2 no _blob leak on the result', !('_blob' in r));
}

// --- T3: eyelid-clipped pupil → support clearly lower, confidence still high --
// This is the exact failure mode the metric exists for: the truncated blob stays compact,
// so the fill-based confidence stays high, but the straight chord is off the fitted ellipse.
{
  const clipped = detectPupil(ellipseImage(W, H, 320, 240, 40, 28, { clipY: 240 - 8 }));
  check('T3 clipped still detected', clipped.found);
  check('T3 clipped confidence stays high (the blind spot)', clipped.confidence >= 0.6, `conf=${clipped.confidence}`);
  check('T3 clipped support clearly below clean', clipped.boundarySupport != null && clipped.boundarySupport <= cleanSupport - 0.15,
    `clipped=${clipped.boundarySupport} clean=${cleanSupport}`);
}

// --- T4: log-only — the band knob changes NOTHING but the support value -------
{
  const img = ellipseImage(W, H, 300, 250, 36, 30);
  const a = detectPupil(img);
  const b = detectPupil(img, { boundaryBandFrac: 0.5 });
  const same = a.cx === b.cx && a.cy === b.cy && a.major === b.major && a.minor === b.minor
    && a.angle === b.angle && a.threshUsed === b.threshUsed && a.confidence === b.confidence;
  check('T4 geometry/selection/confidence identical across bands', same,
    `Δcx=${a.cx - b.cx} thresh=${a.threshUsed}/${b.threshUsed} conf=${a.confidence}/${b.confidence}`);
  check('T4 wider band → support not lower', b.boundarySupport >= a.boundarySupport, `0.15→${a.boundarySupport} 0.5→${b.boundarySupport}`);
}

// --- T5: not-found path untouched --------------------------------------------
{
  const r = detectPupil(ellipseImage(W, H, 320, 240, 10, 10)); // below minArea
  check('T5 tiny blob still rejected, no support fields', r.found === false && !('boundarySupport' in r));
}

// --- T6: robustEllipse path — support measured against the reported ellipse, no crash ---
{
  const r = detectPupil(ellipseImage(W, H, 320, 240, 40, 28), { robustEllipse: true });
  check('T6 robust path found + support present', r.found && r.boundarySupport != null && r.boundaryN > 0,
    `support=${r.boundarySupport} robust=${!!r.robust}`);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
