/**
 * irPupil.js — Pupil detection for the head-mounted IR cameras.
 *
 * This is a dependency-free JavaScript PORT of the pupil-detection ALGORITHM
 * from Jason Orlosky's open-source tracker (JEOresearch/EyeTracker, MIT). No code
 * from that project is bundled or executed — only the algorithm is reimplemented
 * here so the app keeps its "one audited dependency, everything else hand-written"
 * and fully-offline posture.
 *
 * Pipeline (per the reference):
 *   1. grayscale
 *   2. find the darkest area (sparse scan)  -> pupil region seed
 *   3. threshold (pixel <= darkest + addedThreshold), masked to a square ROI
 *   4. (optional) dilate to bridge eyelash gaps
 *   5. keep the largest 4-connected blob
 *   6. fit the pupil ELLIPSE from raster image MOMENTS (centroid + covariance),
 *      which is robust for a clean IR dark-pupil blob and avoids porting OpenCV's
 *      findContours/fitEllipse. The robust path tries 3 thresholds and keeps the
 *      best by a goodness score.
 *
 * Output is the pupil ellipse only ({cx,cy,major,minor,angle,...}); mapping the
 * pupil to gaze is done elsewhere (calibration + GazeModel), exactly as in the
 * reference, which also outputs the ellipse and no gaze.
 *
 * Pure + DOM-free so it can be unit-tested in Node. Inputs are either an ImageData
 * (`{data:Uint8ClampedArray rgba, width, height}`) or a grayscale
 * `{gray:Uint8(Clamped)Array, width, height}`.
 */

import { fitEllipseRANSAC } from './ellipseFit.js';
import { detectGlints, glintReference } from './glint.js';

export const PUPIL_DEFAULTS = {
  ignoreBounds: 20,    // px ignored at the image edge during the darkest-area scan
  imageSkipSize: 10,   // scan step (px) when looking for the darkest block
  searchArea: 20,      // darkest-block size (px)
  internalSkipSize: 5, // sub-sampling step inside a block
  roiSize: 250,        // px side of the square mask centered on the darkest point
  addedThresholds: [5, 15, 25], // binary-inv levels above the darkest pixel (robust); [15] = lite
  dilateIters: 1,      // dilation passes (connectivity only; size measured on raw threshold)
  dilateRadius: 2,     // dilation kernel radius (2 => 5x5)
  minArea: 1000,       // reject blobs smaller than this (px); scales with resolution
  maxAspect: 3,        // reject blobs whose major/minor exceeds this
  circleMask: false,   // only consider the inscribed circle (ignore the frame corners/edges)
  circleRadiusFrac: 1.0, // circle radius as a fraction of min(w,h)/2 (<1 trims more edge)
  // IR-LED specular-glint suppression. The head-mounted diodes leave small near-saturated
  // bright spots; on/near the pupil they punch holes in the dark blob and skew the ellipse
  // fit. Pixels >= specularThresh are in-painted (filled from surrounding tissue) BEFORE
  // detection. Tune on the rig: lower specularThresh if your glints aren't fully saturated,
  // raise specularRadius if they bloom, set specularThresh:0 to disable. specularMaxFrac
  // bails when too much of the frame is bright — that's bright-pupil / over-exposure, where
  // in-painting can't help (fix the optics / lower exposure / use a bright-pupil detector).
  specularThresh: 240,
  specularRadius: 4,
  specularMaxFrac: 0.06,
  // Robust boundary ellipse fit (#4): fit the pupil BOUNDARY with RANSAC instead of trusting the
  // truncated-blob moments, so an eyelid clipping the pupil top no longer biases the center (the
  // noisy VERTICAL channel). Off = the unchanged moments path; flip on the rig to A/B-test.
  robustEllipse: false,
  ransac: { iters: 120, inlierTolPx: 1.5, minInlierFrac: 0.45, minBoundary: 14 },
  // Boundary-support DIAGNOSTIC (log-only, from the Orlosky-stereo review): fraction of the
  // winning blob's RAW-threshold boundary pixels lying within a RELATIVE band of the reported
  // ellipse (|r-1| <= band in normalized ellipse radius). Unlike `confidence` (fill-based,
  // blind to a clipped-but-compact blob), a straight eyelid chord scores low here. The band is
  // relative to the ellipse axes so the ratio is comparable across pupil sizes; ~0.15 covers
  // ±2px of lattice noise on a semi-minor of ~13px. NOT used in detection, selection, or any
  // gate — exported for offline A/B only.
  boundaryBandFrac: 0.15,
};

/**
 * Suppress IR-LED specular glints. Returns a COPY of `gray` in which each specular pixel
 * (>= o.specularThresh) is replaced by the MEDIAN brightness of its non-specular neighbours
 * within o.specularRadius — so a glint sitting inside the dark pupil is filled with pupil-dark
 * (keeps the blob whole) while a glint on the iris/sclera is filled with mid/bright (no false
 * dark blob). Returns the ORIGINAL array unchanged when suppression is disabled, there are no
 * glints, or the bright fraction exceeds o.specularMaxFrac (bright-pupil / over-exposure — not
 * a glint problem). Non-mutating and cheap (glints are a tiny fraction of pixels).
 */
export function suppressSpecular(gray, width, height, o = PUPIL_DEFAULTS) {
  const T = o.specularThresh;
  if (!(T > 0) || T >= 256) return gray; // disabled
  const n = gray.length;
  const spec = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (gray[i] >= T) { spec[i] = 1; count++; }
  if (!count) return gray;
  if (count > n * (o.specularMaxFrac ?? 0.06)) return gray; // bright-pupil / over-exposure — bail
  const r = Math.max(1, o.specularRadius || 4);
  const out = gray.slice();
  const win = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!spec[idx]) continue;
      win.length = 0;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= height) continue;
        const row = yy * width;
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= width) continue;
          if (!spec[row + xx]) win.push(gray[row + xx]); // sample originals (non-specular) only
        }
      }
      if (win.length) { win.sort((a, b) => a - b); out[idx] = win[win.length >> 1]; }
      // else: a glint with no clean neighbours in range — leave it (raise specularRadius if needed).
    }
  }
  return out;
}

/** Luminance from an RGBA ImageData. IR is near-monochrome; this works for RGB too. */
export function toGray(imageData) {
  const { data, width, height } = imageData;
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    gray[j] = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
  }
  return { gray, width, height };
}

function asGray(input) {
  if (input && input.gray) return input;
  if (input && input.data) return toGray(input);
  throw new Error('detectPupil: input must be ImageData or {gray,width,height}');
}

/** Sparse scan for the darkest searchArea×searchArea block; returns its center.
 *  When `circle` is given, blocks centered outside it are skipped (corner/edge guard). */
export function darkestPoint(gray, width, height, o = PUPIL_DEFAULTS, circle = null) {
  const { ignoreBounds: ib, imageSkipSize: step, searchArea: sa, internalSkipSize: iss } = o;
  let best = Infinity;
  let bx = (width / 2) | 0;
  let by = (height / 2) | 0;
  for (let y = ib; y + sa < height - ib; y += step) {
    for (let x = ib; x + sa < width - ib; x += step) {
      if (circle) {
        const bcx = x + (sa >> 1);
        const bcy = y + (sa >> 1);
        if ((bcx - circle.cx) ** 2 + (bcy - circle.cy) ** 2 > circle.r2) continue;
      }
      let sum = 0;
      let n = 0;
      for (let yy = 0; yy < sa; yy += iss) {
        const row = (y + yy) * width;
        for (let xx = 0; xx < sa; xx += iss) {
          sum += gray[row + x + xx];
          n++;
        }
      }
      const avg = sum / (n || 1);
      if (avg < best) {
        best = avg;
        bx = x + (sa >> 1);
        by = y + (sa >> 1);
      }
    }
  }
  return { x: bx, y: by, val: gray[by * width + bx] };
}

/** In-place binary dilation (square kernel, `radius`), `iters` passes. */
function dilate(mask, w, h, radius, iters) {
  let src = mask;
  for (let it = 0; it < iters; it++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let on = 0;
        for (let dy = -radius; dy <= radius && !on; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -radius; dx <= radius; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            if (src[yy * w + xx]) { on = 1; break; }
          }
        }
        out[y * w + x] = on;
      }
    }
    src = out;
  }
  return src;
}

/** Largest 4-connected component label of a binary mask; returns {label,id,size}. */
function largestComponent(mask, w, h) {
  const label = new Int32Array(w * h).fill(0);
  const stack = [];
  let cur = 0;
  let bestId = 0;
  let bestSize = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || label[i]) continue;
    cur++;
    let size = 0;
    stack.push(i);
    label[i] = cur;
    while (stack.length) {
      const p = stack.pop();
      size++;
      const x = p % w;
      const y = (p / w) | 0;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = cur; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = cur; stack.push(p + 1); }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = cur; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = cur; stack.push(p + w); }
    }
    if (size > bestSize) { bestSize = size; bestId = cur; }
  }
  return { label, id: bestId, size: bestSize };
}

// Boundary pixels of the largest blob (a blob pixel that touches a non-blob 4-neighbour or the
// ROI edge), in ROI-local coords — the input to the robust boundary ellipse fit. The eyelid-clip
// edge and lash pixels land here too, but RANSAC rejects them as off-ellipse outliers.
function blobBoundary(label, id, mask, rw, rh) {
  const pts = [];
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      if (label[i] !== id || !mask[i]) continue;
      const inBlob = (j) => label[j] === id && mask[j];
      const up = y > 0 && inBlob(i - rw);
      const dn = y < rh - 1 && inBlob(i + rw);
      const lf = x > 0 && inBlob(i - 1);
      const rt = x < rw - 1 && inBlob(i + 1);
      if (!(up && dn && lf && rt)) pts.push([x, y]);
    }
  }
  return pts;
}

/** Fraction of boundary points within |r-1| <= band of the ellipse, where r is the point's
 *  normalized ellipse radius (1 = exactly on the ellipse). Pure; angle in radians. */
export function boundarySupportRatio(pts, cx, cy, semiMajor, semiMinor, angle, band) {
  if (!pts.length || !(semiMajor > 0) || !(semiMinor > 0)) return null;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  let nIn = 0;
  for (const [x, y] of pts) {
    const dx = x - cx;
    const dy = y - cy;
    const u = dx * c + dy * s;   // along the major axis
    const v = -dx * s + dy * c;  // along the minor axis
    const r = Math.sqrt((u / semiMajor) ** 2 + (v / semiMinor) ** 2);
    if (Math.abs(r - 1) <= band) nIn++;
  }
  return nIn / pts.length;
}

// Try one threshold level; returns a candidate ellipse + goodness, or null.
function tryThreshold(gray, w, h, dp, thr, roi, o, circle) {
  const { x0, y0, rw, rh } = roi;
  const cut = dp.val + thr;
  const mask = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const grow = (y0 + y) * w + x0;
    const mrow = y * rw;
    for (let x = 0; x < rw; x++) {
      if (circle) {
        const fx = x0 + x;
        const fy = y0 + y;
        if ((fx - circle.cx) ** 2 + (fy - circle.cy) ** 2 > circle.r2) { mask[mrow + x] = 0; continue; }
      }
      mask[mrow + x] = gray[grow + x] <= cut ? 1 : 0;
    }
  }
  const dmask = o.dilateIters > 0 ? dilate(mask, rw, rh, o.dilateRadius, o.dilateIters) : mask;
  const { label, id } = largestComponent(dmask, rw, rh);
  if (!id) return null;

  // Moments over the ORIGINAL threshold pixels inside the largest (dilated) blob,
  // so dilation only aids connectivity and does not inflate the measured size.
  let m00 = 0, m10 = 0, m01 = 0;
  let border = 0;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      if (label[i] !== id || !mask[i]) continue;
      m00++; m10 += x; m01 += y;
      if (x === 0 || y === 0 || x === rw - 1 || y === rh - 1) border++;
    }
  }
  if (m00 < o.minArea) return null;
  const cxR = m10 / m00;
  const cyR = m01 / m00;
  let mu20 = 0, mu11 = 0, mu02 = 0;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      if (label[i] !== id || !mask[i]) continue;
      const dx = x - cxR;
      const dy = y - cyR;
      mu20 += dx * dx; mu11 += dx * dy; mu02 += dy * dy;
    }
  }
  const a = mu20 / m00, b = mu11 / m00, c = mu02 / m00;
  const half = (a + c) / 2;
  const disc = Math.sqrt(Math.max(0, ((a - c) / 2) ** 2 + b * b));
  const l1 = half + disc;
  const l2 = Math.max(0, half - disc);
  const semiMajor = 2 * Math.sqrt(Math.max(0, l1));
  const semiMinor = 2 * Math.sqrt(Math.max(0, l2));
  const major = 2 * semiMajor;
  const minor = 2 * semiMinor;
  if (minor <= 0) return null;
  const aspect = major / minor;
  if (aspect > o.maxAspect) return null;
  const angle = 0.5 * Math.atan2(2 * b, a - c); // radians, major-axis orientation
  const ellipseArea = Math.PI * semiMajor * semiMinor || 1;
  const fill = Math.min(1, m00 / ellipseArea);
  const borderFrac = border / m00;
  const goodness = Math.max(0, Math.min(1, fill * (1 - borderFrac)));
  const res = {
    cx: x0 + cxR,
    cy: y0 + cyR,
    major,
    minor,
    angle,
    area: m00,
    fill: +fill.toFixed(3),
    confidence: +goodness.toFixed(3),
    threshUsed: thr,
  };
  // Kept only until threshold selection ends: detectPupil computes the boundary-support
  // diagnostic on the WINNER (never per-candidate — selection must stay confidence-only).
  res._blob = { mask, label, id };
  // Robust boundary fit (#4): override the (occlusion-biased) moments ellipse with a RANSAC fit of
  // the blob boundary when it produces a plausible ellipse. Falls back to moments on any failure,
  // so this is strictly non-breaking. cxR/cyR/rob.* are all ROI-local; shift by x0,y0 for the frame.
  if (o.robustEllipse) {
    const rq = o.ransac || {};
    const bnd = blobBoundary(label, id, mask, rw, rh);
    if (bnd.length >= (rq.minBoundary ?? 14)) {
      const rob = fitEllipseRANSAC(bnd, rq);
      if (rob && rob.semiMinor > 0 && rob.semiMajor / rob.semiMinor <= o.maxAspect
        && rob.semiMajor < o.roiSize
        && Math.abs(rob.cx - cxR) < o.roiSize * 0.5 && Math.abs(rob.cy - cyR) < o.roiSize * 0.5) {
        res.cx = x0 + rob.cx;
        res.cy = y0 + rob.cy;
        res.major = 2 * rob.semiMajor;
        res.minor = 2 * rob.semiMinor;
        res.angle = rob.angle;
        res.inlierFrac = +rob.inlierFrac.toFixed(3);
        res.robust = true;
      }
    }
  }
  return res;
}

/**
 * Detect the pupil ellipse in an IR eye image.
 * @param {ImageData|{gray,width,height}} input
 * @param {object} opts overrides for PUPIL_DEFAULTS (e.g. { addedThresholds:[15] } for lite)
 * @returns {{found:boolean, cx, cy, major, minor, angle, area, fill, confidence, threshUsed, darkest}}
 */
export function detectPupil(input, opts = {}) {
  const o = { ...PUPIL_DEFAULTS, ...opts };
  const { gray: rawGray, width: w, height: h } = asGray(input);
  // Remove IR-LED specular glints first (no-op when disabled / none present), so the bright
  // spots can't seed the darkest-point search wrong or punch holes in the dark-pupil blob.
  const gray = suppressSpecular(rawGray, w, h, o);
  // Optional inscribed-circle mask: ignore the frame corners/edges where non-pupil
  // dark regions (eye corner, lashes, frame shadow) tend to live.
  const circle = o.circleMask
    ? { cx: w / 2, cy: h / 2, r2: (o.circleRadiusFrac * Math.min(w, h) / 2) ** 2 }
    : null;
  const dp = darkestPoint(gray, w, h, o, circle);

  // Square ROI centered on the darkest point, clamped to the image.
  const half = o.roiSize >> 1;
  const x0 = Math.max(0, dp.x - half);
  const y0 = Math.max(0, dp.y - half);
  const rw = Math.min(w, dp.x + half) - x0;
  const rh = Math.min(h, dp.y + half) - y0;
  const roi = { x0, y0, rw, rh };

  let best = null;
  for (const thr of o.addedThresholds) {
    const cand = tryThreshold(gray, w, h, dp, thr, roi, o, circle);
    if (cand && (!best || cand.confidence > best.confidence)) best = cand;
  }
  if (!best) return { found: false, darkest: dp };
  // Boundary-support diagnostic (log-only): computed AFTER selection, on the winner only, so
  // it cannot change which threshold wins or any downstream gate. Measures the RAW-threshold
  // blob boundary (the reference measures the dilated image and inherits its inflation — we
  // deliberately don't) against the FINAL reported ellipse (robust override included).
  {
    const { mask, label, id } = best._blob;
    delete best._blob;
    const bnd = blobBoundary(label, id, mask, rw, rh);
    const support = boundarySupportRatio(
      bnd, best.cx - x0, best.cy - y0, best.major / 2, best.minor / 2, best.angle, o.boundaryBandFrac);
    best.boundarySupport = support == null ? null : +support.toFixed(3);
    best.boundaryN = bnd.length;
  }
  const out = { found: true, ...best, darkest: dp };
  // #2 PCCR spike: locate the IR-LED corneal reflections near the pupil on the RAW gray
  // (suppressSpecular erased them from `gray`), for the offline pupil-minus-glint proof.
  // Detection + logging only — does NOT change the pupil ellipse or gaze. Off unless o.glint.
  if (o.glint) {
    const glints = detectGlints(rawGray, w, h, { ...o.glint, searchCx: best.cx, searchCy: best.cy });
    out.glints = glints;
    const ref = glintReference(glints);
    if (ref) {
      out.glint = ref;               // { x, y, n } PCCR reference (mean of the glints)
      out.pccrX = best.cx - ref.x;   // pupil-minus-glint vector (raw pixels)
      out.pccrY = best.cy - ref.y;
    }
  }
  return out;
}
