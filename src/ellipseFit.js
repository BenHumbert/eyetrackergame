/**
 * ellipseFit.js — Robust boundary ellipse fitting (roadmap #4).
 *
 * The IR pupil detector (irPupil.js) fits the pupil ellipse from image MOMENTS of the
 * threshold blob. That is unbiased for a clean, fully-visible dark disc — but when the
 * eyelid clips the top of the pupil the blob is a TRUNCATED disc, so the centroid is
 * pulled toward the visible side and the vertical spread collapses. The estimate is
 * biased, not just noisy, which is the root of the noisy/lagging VERTICAL gaze channel.
 *
 * The fix is to fit an ellipse to the pupil BOUNDARY (which extrapolates the full ellipse
 * from a partial arc) and reject the eyelid-clipped / lash boundary points as outliers
 * with RANSAC. The clean arc then defines the true pupil center even under occlusion.
 *
 * Method: Halir & Flusser (1998) numerically-stable direct least-squares ellipse fit
 * (a 3x3 reduced generalized eigenproblem), wrapped in RANSAC. Pure, dependency-free,
 * DOM-free, deterministic (no Math.random) → fully unit-tested in dev/ellipseFit.test.mjs.
 *
 * Coordinates are pixels in whatever frame the caller passes points in.
 */

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// --- small 3x3 (row-major) + vec3 helpers ---------------------------------
const m3mul = (A, B) => {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) { let s = 0; for (let k = 0; k < 3; k++) s += A[r * 3 + k] * B[k * 3 + c]; o[r * 3 + c] = s; }
  return o;
};
const m3T = (M) => [M[0], M[3], M[6], M[1], M[4], M[7], M[2], M[5], M[8]];
const m3add = (A, B) => A.map((v, i) => v + B[i]);
const m3scale = (A, s) => A.map((v) => v * s);
const applyM3 = (M, v) => [M[0] * v[0] + M[1] * v[1] + M[2] * v[2], M[3] * v[0] + M[4] * v[1] + M[5] * v[2], M[6] * v[0] + M[7] * v[1] + M[8] * v[2]];
function m3inv(M) {
  const [a, b, c, d, e, f, g, h, i] = M;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-14) return null;
  const id = 1 / det;
  return [
    A * id, (c * h - b * i) * id, (b * f - c * e) * id,
    B * id, (a * i - c * g) * id, (c * d - a * f) * id,
    C * id, (b * g - a * h) * id, (a * e - b * d) * id,
  ];
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const mag = (v) => Math.hypot(v[0], v[1], v[2]);

// Real roots of a x³ + b x² + c x + d = 0 (a≠0). Trig method for 3 real roots.
export function cubicRealRoots(a, b, c, d) {
  if (Math.abs(a) < 1e-14) { // quadratic
    if (Math.abs(b) < 1e-14) return Math.abs(c) < 1e-14 ? [] : [-d / c];
    const disc = c * c - 4 * b * d;
    if (disc < 0) return [];
    const s = Math.sqrt(disc);
    return [(-c + s) / (2 * b), (-c - s) / (2 * b)];
  }
  const p = b / a, q = c / a, r = d / a;
  // depressed cubic t³ + At + B (x = t - p/3)
  const A = q - (p * p) / 3;
  const B = (2 * p * p * p) / 27 - (p * q) / 3 + r;
  const shift = -p / 3;
  const disc = (B * B) / 4 + (A * A * A) / 27;
  if (disc > 1e-12) { // one real root
    const s = Math.sqrt(disc);
    return [Math.cbrt(-B / 2 + s) + Math.cbrt(-B / 2 - s) + shift];
  }
  if (disc < -1e-12) { // three distinct real roots (A < 0)
    const m = 2 * Math.sqrt(-A / 3);
    const arg = clamp((3 * B) / (A * m), -1, 1);
    const phi = Math.acos(arg) / 3;
    return [0, 1, 2].map((k) => m * Math.cos(phi - (2 * Math.PI * k) / 3) + shift);
  }
  // disc ≈ 0: repeated roots
  const u = Math.cbrt(-B / 2);
  return [2 * u + shift, -u + shift];
}

// Real eigenpairs of a general (row-major) 3x3 matrix.
function eig3real(M) {
  const [a, b, c, d, e, f, g, h, i] = M;
  const tr = a + e + i;
  const c2 = (a * e - b * d) + (a * i - c * g) + (e * i - f * h);
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const roots = cubicRealRoots(1, -tr, c2, -det); // λ³ - tr λ² + c2 λ - det = 0
  const out = [];
  for (const lam of roots) {
    const N = [a - lam, b, c, d, e - lam, f, g, h, i - lam];
    const r0 = [N[0], N[1], N[2]], r1 = [N[3], N[4], N[5]], r2 = [N[6], N[7], N[8]];
    const cands = [cross(r0, r1), cross(r0, r2), cross(r1, r2)];
    let v = cands[0];
    for (const cnd of cands) if (mag(cnd) > mag(v)) v = cnd;
    if (mag(v) > 1e-12) out.push({ value: lam, vector: [v[0] / mag(v), v[1] / mag(v), v[2] / mag(v)] });
  }
  return out;
}

/**
 * Conic A x² + B xy + C y² + D x + E y + F = 0  →  ellipse geometry, or null if the
 * conic is not a (real) ellipse. Returns semiMajor ≥ semiMinor and angle = major-axis
 * orientation (radians). Scale-invariant in the conic coefficients.
 */
export function conicToEllipse(A, B, C, D, E, F) {
  const disc = B * B - 4 * A * C;
  if (disc >= -1e-18) return null; // parabola/hyperbola/degenerate
  const cx = (2 * C * D - B * E) / disc;
  const cy = (2 * A * E - B * D) / disc;
  const num = 2 * (A * E * E + C * D * D + F * B * B - B * D * E - 4 * A * C * F);
  const S = Math.sqrt((A - C) * (A - C) + B * B);
  const t1 = num * (A + C + S);
  const t2 = num * (A + C - S);
  if (t1 < 0 || t2 < 0) return null;
  const axPlus = Math.sqrt(t1) / disc;   // axis for the (A+C+S) branch
  const axMinus = Math.sqrt(t2) / disc;  // axis for the (A+C−S) branch
  const aLen = Math.abs(axPlus);
  const bLen = Math.abs(axMinus);
  // Angle of the axis belonging to the SMALLER quadratic eigenvalue = the MAJOR axis.
  let major, minor, angle;
  if (aLen >= bLen) { major = aLen; minor = bLen; } else { major = bLen; minor = aLen; }
  if (Math.abs(B) < 1e-14) {
    angle = A <= C ? 0 : Math.PI / 2;            // axis-aligned
  } else {
    angle = Math.atan2(C - A - S, B);            // orientation of one principal axis
  }
  // atan2(C−A−S, B) points along the axis of the smaller eigenvalue (the longer axis).
  // If our longer axis came from the other branch, rotate 90°.
  if (bLen > aLen) angle += Math.PI / 2;
  return { cx, cy, semiMajor: major, semiMinor: minor, angle };
}

/**
 * Direct least-squares ellipse fit (Halir & Flusser) to ≥6 points.
 * @param {Array<[x,y]>} pts
 * @returns {{cx,cy,semiMajor,semiMinor,angle}|null}
 */
export function fitEllipseDirect(pts) {
  const n = pts.length;
  if (n < 6) return null;
  // Normalize (center + isotropic scale) for conditioning; un-normalize the result.
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= n; my /= n;
  let sc = 0;
  for (const p of pts) sc += Math.hypot(p[0] - mx, p[1] - my);
  sc = sc / n || 1;
  const S1 = new Array(9).fill(0), S2 = new Array(9).fill(0), S3 = new Array(9).fill(0);
  for (const p of pts) {
    const x = (p[0] - mx) / sc, y = (p[1] - my) / sc;
    const d1 = [x * x, x * y, y * y];
    const d2 = [x, y, 1];
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) { S1[a * 3 + b] += d1[a] * d1[b]; S2[a * 3 + b] += d1[a] * d2[b]; S3[a * 3 + b] += d2[a] * d2[b]; }
  }
  const S3inv = m3inv(S3);
  if (!S3inv) return null;
  const T = m3scale(m3mul(S3inv, m3T(S2)), -1);          // T = -inv(S3)·S2ᵀ
  const M = m3add(S1, m3mul(S2, T));                      // reduced 3x3
  const Mf = [                                            // inv(C1)·M
    0.5 * M[6], 0.5 * M[7], 0.5 * M[8],
    -M[3], -M[4], -M[5],
    0.5 * M[0], 0.5 * M[1], 0.5 * M[2],
  ];
  let a1 = null;
  for (const { vector: v } of eig3real(Mf)) if (4 * v[0] * v[2] - v[1] * v[1] > 0) { a1 = v; break; }
  if (!a1) return null;
  const a2 = applyM3(T, a1);
  const ell = conicToEllipse(a1[0], a1[1], a1[2], a2[0], a2[1], a2[2]);
  if (!ell) return null;
  return { cx: ell.cx * sc + mx, cy: ell.cy * sc + my, semiMajor: ell.semiMajor * sc, semiMinor: ell.semiMinor * sc, angle: ell.angle };
}

/** Approximate radial distance (px) from a point to an ellipse boundary. */
export function ellipseDist(e, px, py) {
  const dx = px - e.cx, dy = py - e.cy;
  const c = Math.cos(e.angle), s = Math.sin(e.angle);
  const u = dx * c + dy * s, v = -dx * s + dy * c;
  const rr = Math.sqrt((u / e.semiMajor) ** 2 + (v / e.semiMinor) ** 2);
  if (rr < 1e-9) return e.semiMinor;
  return Math.abs(rr - 1) * (Math.hypot(u, v) / rr); // |p−c|/rr ≈ ellipse radius along the ray
}

/**
 * RANSAC ellipse fit: robust to occluded / lash / eyelid-edge boundary points.
 * @param {Array<[x,y]>} pts boundary points
 * @param {object} o { iters=120, inlierTolPx=1.5, minInlierFrac=0.4, sample=6 }
 * @returns {{cx,cy,semiMajor,semiMinor,angle,inlierFrac,inliers}|null}
 */
export function fitEllipseRANSAC(pts, o = {}) {
  const n = pts.length;
  if (n < 6) return null;
  const iters = o.iters || 120;
  const tol = o.inlierTolPx ?? 1.5;
  const minFrac = o.minInlierFrac ?? 0.4;
  const seed = Math.min(o.sample || 6, n);
  // Deterministic xorshift PRNG (no Math.random → repeatable + allowed in this codebase).
  let rs = (2463534242 ^ n) >>> 0;
  const rnd = () => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs / 4294967296; };
  let best = null, bestCount = 0;
  for (let it = 0; it < iters; it++) {
    const idx = new Set();
    let guard = 0;
    while (idx.size < seed && guard++ < seed * 8) idx.add((rnd() * n) | 0);
    if (idx.size < seed) continue;
    const e = fitEllipseDirect([...idx].map((i) => pts[i]));
    if (!e || !(e.semiMajor > 0) || !(e.semiMinor > 0)) continue;
    let cnt = 0;
    for (const p of pts) if (ellipseDist(e, p[0], p[1]) < tol) cnt++;
    if (cnt > bestCount) { bestCount = cnt; best = e; if (cnt > 0.95 * n) break; }
  }
  if (!best || bestCount < Math.max(6, minFrac * n)) return null;
  const inliers = pts.filter((p) => ellipseDist(best, p[0], p[1]) < tol);
  const refined = fitEllipseDirect(inliers) || best;
  return { ...refined, inlierFrac: bestCount / n, inliers: inliers.length };
}
