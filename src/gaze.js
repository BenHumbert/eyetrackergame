/**
 * gaze.js — Maps a head-pose-robust eye feature vector to a point on screen.
 *
 * Model: ridge-regularized 2nd-order polynomial in the gaze proxies (u,v), linear
 * head terms that place the FACE IN FREE SPACE, and the dominant interactions:
 *   phi(f) = [1, u, v, u², v², u·v, yaw, pitch, dist, u·yaw, v·pitch, u·dist, v·dist,
 *             tx, ty, u·tx, v·ty]   (p = 17)
 * u,v are eye-in-head (IR cameras). The head terms are its ORIENTATION (yaw/pitch),
 * DISTANCE (dist = tz) and LATERAL POSITION (tx, ty) — all from MediaPipe's 3D head
 * matrix. The interactions let a head TURN (u·yaw, v·pitch), a lean (u·dist, v·dist)
 * or a SIDE-SHIFT (u·tx, v·ty) remap the eye signal, so the gaze point stays fixed
 * when the head moves in free space while the eyes hold on a target.
 * Screen x and y are fit independently by least squares with L2 regularization
 * (the intercept term is never penalized):
 *     (AᵀA + λI′) w = Aᵀb   →   w = (AᵀA + λI′)⁻¹ Aᵀb
 *
 * The system is tiny (17×17), so we solve it directly with Gaussian elimination.
 * Inputs are standardized (zero mean / unit variance from the calibration set)
 * before building the basis so the single λ regularizes all terms evenly.
 */

import { CALIBRATION } from './config.js';
import { pxToDeg, dist } from './geometry.js';

// NB: roll is collected on frame.feature + calibration rows but intentionally NOT a
// model input — the eye-frame u,v already cancel in-plane head roll (see tracking.js eyeFrame).
const INPUT_KEYS = ['u', 'v', 'yaw', 'pitch', 'dist', 'tx', 'ty'];
const P = 17; // basis length

// Indices into basis() of the PURE-EYE terms (the gaze signal): u, v, u², v², u·v.
// Every term at index >= 6 involves HEAD pose (yaw/pitch/dist/tx/ty or an eye×head
// interaction). Those head terms are what OVERFIT when calibration pose is correlated
// with gaze (grid-only val 11° while train 1.8°; a follow-dot +pose fit blew to 20°
// held-out). fit()'s opts.poseScale penalizes ONLY these terms harder, shrinking the
// model toward the eye-only mapping that generalizes far better across poses.
export const EYE_TERM_IDX = new Set([1, 2, 3, 4, 5]);
const MODEL_VERSION = 4; // bumped when the feature basis (or the MEANING of its terms) changes; fromJSON rejects a version mismatch -> forces recalibration even if the term COUNT is unchanged
// RGB eye-frame feature revision. Rev 2 = tracking.js eyeFrame sign-normalizes the per-eye
// axis so uL/uR share a convention (before that, the two-eye average CANCELLED the RGB gaze
// signal). RGB-mode models fit on the old cancelled feature are rejected on load (one-time
// recalibration); IR-mode models are untouched — their u,v never came from eyeFrame.
const EYE_FRAME_REV = 2;

// ---------------------------------------------------------------------------
// Tiny linear algebra (dense, no dependencies)
// ---------------------------------------------------------------------------

/** Solve M·w = g for w via Gaussian elimination with partial pivoting. */
export function solveLinear(M, g) {
  const n = g.length;
  // Work on copies.
  const A = M.map((row, i) => [...row, g[i]]);
  for (let col = 0; col < n; col++) {
    // Pivot
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    }
    if (Math.abs(A[piv][col]) < 1e-12) continue; // singular column; leave as-is
    if (piv !== col) {
      const tmp = A[piv];
      A[piv] = A[col];
      A[col] = tmp;
    }
    // Eliminate
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      if (f === 0) continue;
      for (let c = col; c <= n; c++) A[r][c] -= f * A[col][c];
    }
  }
  const w = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    w[i] = Math.abs(A[i][i]) < 1e-12 ? 0 : A[i][n] / A[i][i];
  }
  return w;
}

function standardizeStats(rows) {
  const n = rows.length;
  const mean = {};
  const std = {};
  for (const k of INPUT_KEYS) {
    let m = 0;
    for (const r of rows) m += r.f[k] || 0;
    m /= n || 1;
    let v = 0;
    for (const r of rows) {
      const d = (r.f[k] || 0) - m;
      v += d * d;
    }
    v = Math.sqrt(v / Math.max(1, n - 1)) || 1; // avoid div-by-zero on constant cols
    mean[k] = m;
    std[k] = v;
  }
  return { mean, std };
}

function basis(f, mean, std) {
  const u = ((f.u || 0) - mean.u) / std.u;
  const v = ((f.v || 0) - mean.v) / std.v;
  const yaw = ((f.yaw || 0) - mean.yaw) / std.yaw;
  const pitch = ((f.pitch || 0) - mean.pitch) / std.pitch;
  const dist = ((f.dist || 0) - mean.dist) / std.dist;
  const tx = ((f.tx || 0) - mean.tx) / std.tx;
  const ty = ((f.ty || 0) - mean.ty) / std.ty;
  // Eye signal + the head placed in free space (orientation yaw/pitch, distance,
  // lateral position tx/ty) + the dominant interactions (u×yaw, v×pitch, u×dist,
  // v×dist, u×tx, v×ty) so head MOVEMENT remaps the eye signal and the gaze point
  // holds still when the head moves while the eyes stay on target.
  return [1, u, v, u * u, v * v, u * v, yaw, pitch, dist, u * yaw, v * pitch, u * dist, v * dist, tx, ty, u * tx, v * ty];
}

/**
 * Build the LOCAL RESIDUAL corrector (#9 hybrid mapper). The global polynomial underfits
 * the center and extrapolates badly at screen edges; its residual (actual − poly) still
 * carries smooth LOCAL structure. This stores each calibration point's standardized
 * features + poly residual so predict() can add a locally-weighted linear regression of
 * that residual (Gaussian kernel on the standardized (u,v) distance). Far from all points
 * the kernel vanishes → zero correction → pure polynomial (safe extrapolation).
 * Held-out proof (2026-07-13): follow-dot 6.63→5.25°, edge extrapolation 6.69→4.37°, no
 * val regression. Returns null when disabled (cfg falsy) or below cfg.minRows rows, so the
 * young child's Quick Calibrate (5 pts + prior) keeps the pure poly+prior path UNCHANGED.
 * @param {Array} rows the SAME rows the polynomial was fit on
 * @param {object} mean model standardization mean  @param {object} std ... std
 * @param {number[]} wx @param {number[]} wy the fitted polynomial weights
 * @param {{h?:number, ridge?:number, minRows?:number}|null} cfg CALIBRATION.localCorrection
 * @returns {{pts:Array<{z:number[], rx:number, ry:number}>, h:number, ridge:number}|null}
 */
function buildLocalCorrector(rows, mean, std, wx, wy, cfg) {
  if (!cfg) return null;
  const minRows = cfg.minRows ?? 30;
  if (rows.length < minRows) return null;
  const h = cfg.h ?? 0.7;
  const ridge = cfg.ridge ?? 0.05;
  const pts = [];
  for (const r of rows) {
    const phi = basis(r.f, mean, std);
    let px = 0;
    let py = 0;
    for (let i = 0; i < P; i++) { px += phi[i] * wx[i]; py += phi[i] * wy[i]; }
    const z = INPUT_KEYS.map((k) => ((r.f[k] || 0) - mean[k]) / std[k]);
    pts.push({ z, rx: r.x - px, ry: r.y - py });
  }
  return { pts, h, ridge };
}

// ---------------------------------------------------------------------------
// GazeModel
// ---------------------------------------------------------------------------
export class GazeModel {
  constructor(data = {}) {
    this.wx = data.wx || null;
    this.wy = data.wy || null;
    this.mean = data.mean || null;
    this.std = data.std || null;
    this.validationErrorDeg = data.validationErrorDeg ?? null;
    this.validationErrorPx = data.validationErrorPx ?? null;
    this.baselinePose = data.baselinePose || null; // {yaw,pitch,roll,faceScale,cx,cy}
    this.geom = data.geom || null;
    this.createdAt = data.createdAt || null;
    // A constant screen-pixel correction applied after prediction. Used by the
    // "re-center" tool to cancel a systematic offset (e.g. from head drift)
    // without a full recalibration.
    this.bias = data.bias || { x: 0, y: 0 };
    // Which tracking mode this model was calibrated under ('rgb' | 'ir'). An RGB
    // calibration must not be used to predict from IR features or vice-versa.
    this.mode = data.mode || 'rgb';
    // IR mode: the per-eye pupil "neutral" (look-at-center baseline) captured at
    // calibration. Must be restored in later sessions so live u,v match the model.
    this.irNeutral = data.irNeutral || null; // { left:{x,y}, right:{x,y} }
    // #9 local residual corrector (hybrid mapper): refines the polynomial's residual
    // locally on a full calibration. null on Quick Calibrate / few-point fits AND on
    // pre-#9 saved models (they predict as pure polynomial). See buildLocalCorrector.
    this.local = data.local || null; // { pts:[{z:number[7], rx, ry}], h, ridge }
  }

  get isReady() {
    return !!(this.wx && this.wx.length === P && this.wy && this.mean && this.std);
  }

  /**
   * Fit from calibration rows [{ f, x, y }] where f has {u,v,yaw,pitch,dist}.
   * @param {Array} rows calibration rows
   * @param {number} lambda ridge strength. NB: the CALIBRATION.lambda default is
   *   effectively dead — callers always pass an explicit value (pickLambda result, or quickLambda).
   * @param {object} [opts]
   * @param {GazeModel} [opts.prior] a population prior. When given, the fit reuses
   *   the prior's standardization and shrinks the weights TOWARD the prior instead
   *   of toward zero — so a SHORT calibration (few points) lands near the prior
   *   rather than overfitting. This is what enables a quick "put it on and go"
   *   calibration to stay accurate.
   * @param {number} [opts.poseScale=1] EXTRA ridge multiplier applied ONLY to the
   *   head-pose terms (basis index >= 6; see EYE_TERM_IDX). 1 = uniform ridge (legacy).
   *   >1 shrinks the pose/interaction terms harder than the pure-eye terms, curing the
   *   overfit when calibration pose is correlated with gaze. A very large value drives
   *   the pose terms to ~0 (an eye-only model). Pure-eye terms always keep base lambda.
   * @param {object|null} [opts.local] CALIBRATION.localCorrection ({h,ridge,minRows}) to
   *   enable the #9 local residual corrector on top of the polynomial. Omitted/null = pure
   *   polynomial (unchanged). Auto-disabled below minRows so Quick Calibrate is unaffected.
   */
  static fit(rows, lambda = CALIBRATION.lambda, opts = {}) {
    if (rows.length < 4) throw new Error('Not enough calibration points to fit.');
    const prior = opts.prior && opts.prior.isReady ? opts.prior : null;
    const poseScale = Math.max(0, opts.poseScale ?? 1);
    // With a prior, reuse ITS standardization so the weight spaces align and the
    // few new points stay well-conditioned (5 points can't estimate a stable
    // mean/std of their own).
    const { mean, std } = prior ? { mean: prior.mean, std: prior.std } : standardizeStats(rows);

    // Accumulate AᵀA and Aᵀb for x and y in one pass.
    const M = Array.from({ length: P }, () => new Array(P).fill(0));
    const gx = new Array(P).fill(0);
    const gy = new Array(P).fill(0);
    for (const r of rows) {
      const phi = basis(r.f, mean, std);
      for (let i = 0; i < P; i++) {
        gx[i] += phi[i] * r.x;
        gy[i] += phi[i] * r.y;
        for (let j = 0; j < P; j++) M[i][j] += phi[i] * phi[j];
      }
    }
    // Ridge (skip the intercept, index 0). Head-pose terms get lambda·poseScale, pure-eye
    // terms get plain lambda. Without a prior we shrink toward 0; WITH a prior we shrink
    // toward the prior weights (empirical Bayes): (AᵀA + Λ) w = Aᵀb + Λ·w_prior.
    for (let i = 1; i < P; i++) {
      const pen = lambda * (EYE_TERM_IDX.has(i) ? 1 : poseScale);
      M[i][i] += pen;
      if (prior) { gx[i] += pen * prior.wx[i]; gy[i] += pen * prior.wy[i]; }
    }

    const wx = solveLinear(M.map((row) => [...row]), gx);
    const wy = solveLinear(M.map((row) => [...row]), gy);
    const local = buildLocalCorrector(rows, mean, std, wx, wy, opts.local);
    return new GazeModel({ wx, wy, mean, std, local, createdAt: new Date().toISOString() });
  }

  /** Predict screen pixel coordinates for a feature vector (incl. re-center bias). */
  predict(f) {
    const raw = this.predictRaw(f);
    return { x: raw.x + this.bias.x, y: raw.y + this.bias.y };
  }

  /** Raw prediction WITHOUT the re-center bias (used when measuring offset). Includes the
   *  #9 local residual correction — that is part of the MODEL; the bias is the separate
   *  re-center offset applied on top in predict(). */
  predictRaw(f) {
    const phi = basis(f, this.mean, this.std);
    let x = 0;
    let y = 0;
    for (let i = 0; i < P; i++) {
      x += phi[i] * this.wx[i];
      y += phi[i] * this.wy[i];
    }
    const c = this._localCorrection(f);
    return { x: x + c.x, y: y + c.y };
  }

  /**
   * Locally-weighted residual correction (#9 hybrid mapper). Fits a small linear model
   * (in [1,u,v,yaw,pitch,dist,tx,ty], standardized) to the stored polynomial residuals,
   * weighting calibration points by a Gaussian on the standardized (u,v) distance to f.
   * Returns {0,0} when there is no corrector (pure polynomial) OR far from every point
   * (all weights → 0 ⇒ A = ridge·I, b = 0 ⇒ correction 0 ⇒ safe fall-back to the poly).
   */
  _localCorrection(f) {
    const lc = this.local;
    if (!lc || !lc.pts || !lc.pts.length) return { x: 0, y: 0 };
    const inv2h2 = 1 / (2 * lc.h * lc.h);
    const zq = INPUT_KEYS.map((k) => ((f[k] || 0) - this.mean[k]) / this.std[k]);
    const Pl = INPUT_KEYS.length + 1; // [1, u, v, yaw, pitch, dist, tx, ty] = 8
    const A = Array.from({ length: Pl }, () => new Array(Pl).fill(0));
    const bx = new Array(Pl).fill(0);
    const by = new Array(Pl).fill(0);
    for (const pt of lc.pts) {
      const du = zq[0] - pt.z[0]; // z[0]=u, z[1]=v (INPUT_KEYS order) → kernel on (u,v)
      const dv = zq[1] - pt.z[1];
      const wgt = Math.exp(-(du * du + dv * dv) * inv2h2);
      if (wgt < 1e-6) continue;
      const pv = [1, pt.z[0], pt.z[1], pt.z[2], pt.z[3], pt.z[4], pt.z[5], pt.z[6]];
      for (let r = 0; r < Pl; r++) {
        const wr = wgt * pv[r];
        bx[r] += wr * pt.rx;
        by[r] += wr * pt.ry;
        const Ar = A[r];
        for (let c = 0; c < Pl; c++) Ar[c] += wr * pv[c];
      }
    }
    for (let r = 0; r < Pl; r++) A[r][r] += lc.ridge; // ridge makes A positive-definite
    const cx = solveLinear(A, bx); // solveLinear copies A internally (no mutation)
    const cy = solveLinear(A, by);
    const pvq = [1, zq[0], zq[1], zq[2], zq[3], zq[4], zq[5], zq[6]];
    let x = 0;
    let y = 0;
    for (let r = 0; r < Pl; r++) { x += pvq[r] * cx[r]; y += pvq[r] * cy[r]; }
    return { x, y };
  }

  /** Cancel a measured systematic offset (meanError = predicted - actual). */
  recenter(meanError) {
    this.bias = { x: this.bias.x - meanError.x, y: this.bias.y - meanError.y };
  }

  /**
   * Evaluate against held-out validation points and store the error.
   * @param {Array<{f, x, y}>} rows
   * @param {object} geom geometry for px->deg conversion
   */
  validate(rows, geom) {
    if (!rows.length) return null;
    let sumPx = 0;
    for (const r of rows) {
      const p = this.predict(r.f);
      sumPx += dist(p, { x: r.x, y: r.y });
    }
    const errPx = sumPx / rows.length;
    this.validationErrorPx = errPx;
    this.validationErrorDeg = geom ? pxToDeg(errPx, geom) : null;
    this.geom = geom || this.geom;
    return { errPx, errDeg: this.validationErrorDeg };
  }

  toJSON() {
    return {
      wx: this.wx,
      wy: this.wy,
      mean: this.mean,
      std: this.std,
      validationErrorDeg: this.validationErrorDeg,
      validationErrorPx: this.validationErrorPx,
      baselinePose: this.baselinePose,
      geom: this.geom,
      createdAt: this.createdAt,
      bias: this.bias,
      mode: this.mode,
      irNeutral: this.irNeutral,
      local: this.local,
      version: MODEL_VERSION,
      eyeFrameRev: EYE_FRAME_REV,
    };
  }

  static fromJSON(obj) {
    if (!obj) return null;
    // Incompatible older calibration (different feature basis length) -> recalibrate.
    if (obj.wx && obj.wx.length !== P) return null;
    // A different MODEL_VERSION means the basis terms changed meaning even if the
    // count is the same (the Phase-2 3D-eye-model bump keeps 17 terms) -> recalibrate.
    // Guard only when a version is present so legacy version-less models still load
    // on the length check above (back-compat).
    if (obj.version != null && obj.version !== MODEL_VERSION) return null;
    // RGB-mode models fit before the eye-frame sign fix were trained on a sign-cancelled
    // u,v (see EYE_FRAME_REV) — reject them so RGB users recalibrate once. IR models are
    // untouched. (obj.mode may be absent on ancient saves, which were RGB-era.)
    if ((obj.mode || 'rgb') === 'rgb' && obj.eyeFrameRev !== EYE_FRAME_REV) return null;
    return new GazeModel(obj);
  }
}
