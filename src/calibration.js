/**
 * calibration.js — Runs the on-screen calibration that learns this user's
 * feature→screen gaze mapping, then validates it on held-out points.
 *
 * Per point: a brief pre-roll to acquire fixation (samples discarded), then a
 * capture window. We take the robust MEDIAN feature (with MAD outlier rejection)
 * and pair it with the known target pixel. After the calibration points we fit
 * the GazeModel; after the validation points we report mean error in degrees and
 * gate the exercises on it.
 *
 * The controller feeds frames in via onFrame() and calls render() each tick.
 */

import { CALIBRATION } from './config.js';
import { GazeModel } from './gaze.js';
import { median, mad } from './filters.js';
import { drawCalibDot, drawCalibBlink, drawGazeHaze, drawCenterMessage, clear } from './overlay.js';

const FEATURE_KEYS = ['u', 'v', 'yaw', 'pitch', 'roll', 'dist', 'tx', 'ty'];
const POSE_KEYS = ['faceScale', 'cx', 'cy', 'yaw', 'pitch', 'roll'];

/** Pick the ridge strength that generalizes best via leave-one-out CV. */
function pickLambda(rows, candidates) {
  if (rows.length < 6 || !candidates || candidates.length <= 1) {
    return candidates ? candidates[0] : 0.01;
  }
  let best = candidates[0];
  let bestErr = Infinity;
  for (const lam of candidates) {
    let err = 0;
    for (let i = 0; i < rows.length; i++) {
      const train = rows.filter((_, j) => j !== i);
      try {
        const m = GazeModel.fit(train, lam, { poseScale: CALIBRATION.poseScale });
        const p = m.predict(rows[i].f);
        err += Math.hypot(p.x - rows[i].x, p.y - rows[i].y);
      } catch (e) {
        err += 1e9;
      }
    }
    if (err < bestErr) {
      bestErr = err;
      best = lam;
    }
  }
  return best;
}

function aggregateFeatures(samples) {
  if (samples.length < 4) return null;
  const us = samples.map((s) => s.feature.u);
  const vs = samples.map((s) => s.feature.v);
  const mu = median(us);
  const mv = median(vs);
  const madU = mad(us) || 1e-6;
  const madV = mad(vs) || 1e-6;
  const kept = samples.filter(
    (s) => Math.abs(s.feature.u - mu) <= 2.5 * madU && Math.abs(s.feature.v - mv) <= 2.5 * madV
  );
  const use = kept.length >= 4 ? kept : samples;
  const f = {};
  for (const k of FEATURE_KEYS) f[k] = median(use.map((s) => s.feature[k] || 0));
  const pose = {};
  for (const k of POSE_KEYS) pose[k] = median(use.map((s) => s.pose[k] || 0));
  return { f, pose, eye: aggregateEyes(use), n: use.length };
}

/**
 * Fixation-consistency gate for the head-MOTION passes (head-freedom + rot-grid). Within one
 * head-pose bin the eyes hold a SINGLE screen dot, so the eye-in-head signal (u,v) is consistent
 * across the bin (its spread is just the compensatory VOR over the bin's pose range); a frame
 * where the child glanced AWAY from the dot is a (u,v) OUTLIER. Keep only samples whose (u,v)
 * fall within 2.5*MAD of the bin median so those mislabeled "looked-away" frames don't poison the
 * row's median. MAD adapts to the natural within-bin spread, so valid head-motion frames survive;
 * only far-off glances are dropped. Same rejection the grid/pose passes already apply via
 * aggregateFeatures — this brings the two binned passes in line. Falls back to ALL samples when
 * the bin is too thin to estimate spread (kept < 3), so it is never worse than a plain median. Pure.
 * @param {Array<{feature:{u:number,v:number}}>} samples one head-pose bin's samples
 * @returns {Array} the subset that was fixating the dot
 */
export function keepFixatedSamples(samples) {
  if (!samples || samples.length < 4) return samples || [];
  const us = samples.map((s) => s.feature.u);
  const vs = samples.map((s) => s.feature.v);
  const mu = median(us);
  const mv = median(vs);
  const madU = mad(us) || 1e-6;
  const madV = mad(vs) || 1e-6;
  const kept = samples.filter(
    (s) => Math.abs(s.feature.u - mu) <= 2.5 * madU && Math.abs(s.feature.v - mv) <= 2.5 * madV
  );
  return kept.length >= 3 ? kept : samples;
}

// Per-eye pupil geometry logged per calibration point: raw + smoothed pupil center,
// ellipse (major/minor/angle/area), detector goodness, and the Phase-2a 3D eye-model
// estimate (eyeball center/radius + self-calibrated u3d/v3d). This is the raw material
// for validating/enabling the 3D eye-model and for a per-don wearer signature — it is
// NOT a model input (the gaze model still trains on `f`).
export const EYE_GEOM_KEYS = ['rawCx', 'rawCy', 'cx', 'cy', 'major', 'minor', 'angle', 'area', 'confidence', 'eyeCx', 'eyeCy', 'eyeR', 'eyeConf', 'u3d', 'v3d', 'eyeCond', 'eyeResid', 'eyeNRays',
  // #2 PCCR spike: IR-LED glint reference + detection count + pupil-minus-glint vector (offline proof).
  'glintX', 'glintY', 'glintN', 'pccrX', 'pccrY',
  // Boundary-support diagnostic (log-only, Orlosky-stereo review): does the blob boundary
  // actually follow the fitted ellipse? Low = eyelid-clipped. Note this export is the per-dot
  // MEDIAN (like every key here), so it captures systematic clipping, not single frames.
  'boundarySupport', 'boundaryN',
  // 1 when the eye-model values came from an AFFIXED (frozen batch-fit) sphere, 0 when from
  // the adaptive per-frame estimate — the offline frozen-vs-adaptive A/B keys on this.
  'eyeFrozen'];

/** Median per-eye pupil geometry over the kept capture samples. Returns
 *  { left, right } (each a per-eye median object, or null if that eye lacked >=3
 *  found frames), or null entirely for non-IR frames (no s.ir). */
export function aggregateEyes(samples) {
  const perSide = (side) => {
    const eyes = samples.map((s) => s.ir && s.ir[side]).filter((e) => e && e.found);
    if (eyes.length < 3) return null;
    const o = { n: eyes.length };
    for (const k of EYE_GEOM_KEYS) {
      const vals = eyes.map((e) => e[k]).filter((x) => Number.isFinite(x));
      o[k] = vals.length ? +median(vals).toFixed(4) : null;
    }
    return o;
  };
  const left = perSide('left');
  const right = perSide('right');
  return left || right ? { left, right } : null;
}

/** Reliability proxy for a calibration row = max per-eye frame count (more frames = a
 *  steadier fixation). Rows without an eye payload sort as 0. */
function rowFrames(r) {
  const l = r && r.eye && r.eye.left ? r.eye.left.n || 0 : 0;
  const rt = r && r.eye && r.eye.right ? r.eye.right.n || 0 : 0;
  return Math.max(l, rt);
}

/** Down-weight the head-rotation grid for the gaze FIT by keeping only the K most-
 *  reliable rows per dot (CALIBRATION.headRotGridFitCapPerDot), so its ~230 pose-binned
 *  rows don't swamp the ~62 grid+head-freedom rows and wreck central accuracy. Leaves
 *  non-rotgrid rows untouched, does NOT mutate the input (callers keep the full set for
 *  export), and preserves every rotgrid DOT (just fewer rows each). capPerDot < 0 or
 *  non-finite = no cap; 0 = drop rotgrid from the fit entirely. */
export function capRotgridRows(rows, capPerDot) {
  if (!Number.isFinite(capPerDot) || capPerDot < 0) return rows;
  const core = []; const byDot = new Map();
  for (const r of rows) {
    if (r && typeof r.tag === 'string' && r.tag.startsWith('rotgrid:')) {
      if (!byDot.has(r.tag)) byDot.set(r.tag, []);
      byDot.get(r.tag).push(r);
    } else core.push(r);
  }
  if (!byDot.size) return rows;
  const out = core.slice();
  for (const arr of byDot.values()) {
    [...arr].sort((a, b) => rowFrames(b) - rowFrames(a)).slice(0, capPerDot).forEach((r) => out.push(r));
  }
  return out;
}

/**
 * Decide whether the head-rotation grid joins the gaze FIT: keep it ALL, or — only if it
 * is CORRUPTED (headset slipped between passes → its rows systematically conflict with the
 * central fixations) — drop it entirely.
 *
 * Earlier versions ranked fine-grained per-dot caps by central (grid+headfree) leave-one-
 * out, but that criterion is ASYMMETRIC: central LOO can only see the rotgrid's HARM to
 * central rows, never its (large) benefit at the screen edges, so on clean data it
 * systematically under-kept. Measured on 2 real sessions (2026-07-13, cross-recording
 * follow-dot ground truth): the old picker chose cap=1 / cap=0 and cost +0.3° / +0.95°
 * vs keep-all; keep-all was best on both. The picker was also unstable across dons
 * (1 vs 0), adding run-to-run variance. Guardrail calibration from the same data:
 * centralLOO(all)/centralLOO(drop) ≈ 1.4–1.6 on clean sessions vs ≈ 580 with a
 * +500px-biased (slipped) rotgrid — hugely separable, so keep-all unless the ratio
 * exceeds CALIBRATION.rotgridDropGuardRatio. Pure + unit-tested (dev/rotgridCap.test.mjs).
 * @param {Array} rows all calibration rows (grid/headfree/rotgrid), full precision
 * @param {Array<number>} candidates kept for signature compat; supplies the keep-all anchor
 * @param {number} lambda ridge strength for the guard's LOO fits
 * @returns {number} keep-all (Infinity) or 0 (drop — corrupted rotgrid)
 */
export function pickRotgridCap(rows, candidates = CALIBRATION.rotgridCapCandidates, lambda = CALIBRATION.lambda) {
  const isCentral = (r) => r.tag === 'grid' || r.tag === 'headfree';
  const isRot = (r) => typeof r.tag === 'string' && r.tag.startsWith('rotgrid:');
  const central = rows.filter(isCentral);
  const keepAll = candidates.find((c) => !Number.isFinite(c) || c < 0) ?? candidates[candidates.length - 1];
  // Not enough central rows to run the corruption guard, or no rotgrid → keep everything.
  if (central.length < 6 || !rows.some(isRot)) return keepAll;
  const centralLOO = (cap) => {
    const rot = capRotgridRows(rows, cap).filter(isRot);
    let err = 0;
    for (let i = 0; i < central.length; i++) {
      const train = central.filter((_, j) => j !== i).concat(rot);
      try {
        const m = GazeModel.fit(train, lambda, { poseScale: CALIBRATION.poseScale });
        const p = m.predict(central[i].f);
        err += Math.hypot(p.x - central[i].x, p.y - central[i].y);
      } catch (e) {
        err += 1e9;
      }
    }
    return err / central.length;
  };
  const guard = CALIBRATION.rotgridDropGuardRatio ?? 3;
  return centralLOO(keepAll) > guard * centralLOO(0) ? 0 : keepAll;
}

/**
 * One-pass robust outlier trim for the gaze FIT: fit once, drop rows whose residual is a
 * gross outlier (> max(floorPx, median + k·1.4826·MAD)), refit on the survivors.
 *
 * Why: a single POISONED training row can wreck the whole fit. Real case (2026-07-15
 * session): a mis-aimed right IR camera produced garbage detections; on ONE grid dot the
 * left eye briefly dropped, the one-eye fallback used the garbage right eye, and the row's
 * label landed ~2300 screen-px off — grid-LOO exploded to 12.3° (clean sessions ~3.5°).
 * Cross-session A/B (3 real sessions incl. 2 clean ones): trimming helped ALL THREE
 * follow-dots (12.87→11.92°, 6.56→5.85°, 5.18→4.98°), never hurt — it passes the
 * robustness rule that killed the hybrid corrector. Conservative by design: generous
 * threshold, drop capped at maxFrac (worst offenders first), skipped for small row sets
 * (quick mode) and on any internal fit error. ONE pass by design: it handles the realistic
 * few-poisoned-rows case; coordinated heavy contamination (>~15% of rows) can mask itself
 * by dragging the initial fit — that is whole-rig-failure territory, which rigAimWarning
 * catches at the source instead. Pure + unit-tested (dev/calibTrim.test.mjs).
 * @returns {{rows: Array, dropped: number}}
 */
export function trimPoisonedRows(rows, lambda = CALIBRATION.lambda, opts = CALIBRATION.fitTrim) {
  if (!opts || !rows || rows.length < (opts.minRows ?? 30)) return { rows, dropped: 0 };
  try {
    const m = GazeModel.fit(rows, lambda, { poseScale: CALIBRATION.poseScale });
    const resid = rows.map((r) => { const p = m.predict(r.f); return Math.hypot(p.x - r.x, p.y - r.y); });
    const med = median(resid);
    const madR = median(resid.map((x) => Math.abs(x - med)));
    const thr = Math.max(opts.floorPx ?? 200, med + (opts.k ?? 4) * 1.4826 * madR);
    const maxDrop = Math.floor(rows.length * (opts.maxFrac ?? 0.1));
    // Worst offenders first, so the maxFrac cap keeps the most defensible drops.
    const flagged = resid.map((e, i) => [e, i]).filter(([e]) => e > thr)
      .sort((a, b) => b[0] - a[0]).slice(0, maxDrop).map(([, i]) => i);
    if (!flagged.length) return { rows, dropped: 0 };
    const drop = new Set(flagged);
    return { rows: rows.filter((_, i) => !drop.has(i)), dropped: flagged.length };
  } catch (e) {
    return { rows, dropped: 0 }; // never let the guard break the fit itself
  }
}

export class Calibration {
  constructor({ geom, viewport, onDone, mode = 'rgb', onNeutral = null, structured = false, quick = false, prior = null, refine = false }) {
    this.geom = geom;
    this.viewport = viewport;
    this.onDone = onDone;
    this.mode = mode; // tags the fitted model so RGB/IR calibrations stay separate
    this.onNeutral = onNeutral; // IR mode: called once at center-fixation to set the pupil neutral
    this.structured = structured; // "Pose trainer": guided face-direction/distance pass instead of free-form
    this.quick = quick; // short, prior-assisted calibration (few points)
    this.prior = prior; // population prior (GazeModel) the quick fit shrinks toward
    this.refine = refine; // keep re-running until accuracy passes
    this.round = 0; // current refinement pass
    this.retrying = false; // true on refinement passes (grid only — skip pose/head-freedom)
    this.userPaused = false; // pause/resume during calibration
    const calPts = quick ? CALIBRATION.quickPoints : CALIBRATION.points;
    const valPts = quick ? CALIBRATION.quickValidationPoints : CALIBRATION.validationPoints;
    this.points = [
      ...calPts.map((p) => ({ pos: p, kind: 'cal' })),
      ...valPts.map((p) => ({ pos: p, kind: 'val' })),
    ];
    this.idx = -1;
    // Per point: blink (attention) -> settle (wait for eyes to stop) -> capture.
    this.state = 'idle'; // idle | blink | settle | capture | done | failed
    this.pointStart = 0;
    this.settleStart = null;
    this.captureStart = null;
    this.stableSince = null;
    this.lastSpread = null;
    this.buffer = [];
    this.settleBuf = [];
    this.calRows = [];
    this.valRows = [];
    this.allPoseSamples = [];
    this.model = null;
    this.result = null;

    // Live feedback: a provisional model (refit as points come in) drives the
    // translucent "where it thinks the eye is" haze.
    this.provisionalModel = null;
    this.chosenLambda = null;
    this.hazePos = null;
    this.hazeSeenAt = 0;

    // Head-pose-augment pass state (off-center targets held at up/level/down pitch).
    this.augPitchIdx = 0;
    this.augTargetIdx = 0;
    this.augSub = 'aim'; // aim -> capture
    this.augHoldSince = null;
    this.augStart = 0;
    this.augCapStart = null;
    this.augBuf = [];
    this.augLive = null;

    // Head-rotation pass state (per-dot continuous head movement; experimental).
    this.rotIdx = 0;
    this.rotStart = 0;
    this.rotBuf = [];
    this.rotLive = null;
  }

  start(tMs) {
    if (this.onNeutral) {
      // IR mode: brief center fixation so each IR camera can record its pupil
      // neutral (cancels the rig's fixed per-eye mounting offset).
      this.state = 'neutral';
      this.neutralStart = tMs;
      this.idx = -1;
    } else {
      this.idx = 0;
      this._enterPoint(tMs);
    }
  }

  _enterPoint(tMs) {
    this.buffer = [];
    this.settleBuf = [];
    this.pointStart = tMs;
    this.settleStart = null;
    this.captureStart = null;
    this.stableSince = null;
    this.state = 'blink';
  }

  _targetPx(point) {
    return { x: point.pos[0] * this.viewport.w, y: point.pos[1] * this.viewport.h };
  }

  /** Capture window for a dot: CORNER dots (both coordinates extreme) sample longer —
   *  they're the measured-worst cells (highest eccentricity → noisiest pupil, most
   *  one-eye dropouts), and a longer window steadies the median exactly there. */
  _captureMsFor(point) {
    const ext = (c) => Math.min(c, 1 - c) <= 0.06;
    const corner = ext(point.pos[0]) && ext(point.pos[1]);
    return CALIBRATION.captureMs * (corner ? (CALIBRATION.cornerCaptureBoost || 1) : 1);
  }

  onFrame(frame, tMs) {
    if (this.userPaused) return; // frozen; resume re-does the in-progress dot

    // Brief "sharpening" message between refinement passes, then re-run the grid.
    if (this.state === 'refine') {
      if (tMs - this.refineStart >= CALIBRATION.refineMessageMs) { this.idx = 0; this._enterPoint(tMs); }
      return;
    }

    // Live gaze-estimate haze (once we have enough points for a provisional fit).
    if (this.provisionalModel && frame && frame.ok && frame.feature) {
      const p = this.provisionalModel.predict(frame.feature);
      const x = Math.max(0, Math.min(this.viewport.w, p.x));
      const y = Math.max(0, Math.min(this.viewport.h, p.y));
      if (this.hazePos == null) this.hazePos = { x, y };
      else {
        this.hazePos.x += (x - this.hazePos.x) * 0.35;
        this.hazePos.y += (y - this.hazePos.y) * 0.35;
      }
      this.hazeSeenAt = tMs;
    }

    if (this.state === 'neutral') {
      if (tMs - this.neutralStart >= CALIBRATION.neutralMs) {
        if (this.onNeutral) this.onNeutral();
        this.idx = 0;
        this._enterPoint(tMs);
      }
      return;
    }

    if (this.state === 'poses') {
      this._onPosesFrame(frame, tMs);
      return;
    }

    if (this.state === 'headposeaugment') {
      this._onHeadPoseAugmentFrame(frame, tMs);
      return;
    }

    if (this.state === 'rotgrid') {
      this._onHeadRotGridFrame(frame, tMs);
      return;
    }

    if (this.state === 'headfree') {
      // Keep collecting center-fixation samples while the head moves around, so
      // the model learns to correct for head pose.
      if (frame && frame.ok && frame.feature && frame.pose) {
        this.headFreeBuf.push({ feature: frame.feature, pose: frame.pose, ir: frame.ir });
      }
      if (tMs - this.headFreeStart >= CALIBRATION.headFreedomMs) {
        this._addHeadFreeRows();
        if (this._shouldAugment()) { this._enterHeadPoseAugment(tMs); return; }
        if (this._shouldRotGrid()) { this._enterHeadRotGrid(tMs); return; }
        this._fit();
        if (this.state === 'failed') return;
        if (this.idx >= this.points.length) {
          this._complete(tMs);
          return;
        }
        this._enterPoint(tMs);
      }
      return;
    }

    if (this.state === 'blink') {
      // Blink the dot N times to draw the eye, collecting nothing yet.
      if (tMs - this.pointStart >= CALIBRATION.blinkCount * CALIBRATION.blinkPeriodMs) {
        this.state = 'settle';
        this.settleStart = tMs;
        this.settleBuf = [];
        this.stableSince = null;
      }
      return;
    }

    if (this.state === 'settle') {
      // Wait until the eyes have stopped moving (gaze feature is stable).
      if (frame && frame.ok && frame.feature) {
        this.settleBuf.push({ u: frame.feature.u, v: frame.feature.v, t: tMs });
      }
      if (this._isStable(tMs)) {
        if (this.stableSince == null) this.stableSince = tMs;
        if (tMs - this.stableSince >= CALIBRATION.settleStableMs) {
          this._beginCapture(tMs);
          return;
        }
      } else {
        this.stableSince = null;
      }
      // Never hang on a wiggly child — capture anyway after the timeout.
      if (tMs - this.settleStart >= CALIBRATION.settleTimeoutMs) this._beginCapture(tMs);
      return;
    }

    if (this.state === 'capture') {
      if (frame && frame.ok && frame.feature && frame.pose) {
        this.buffer.push({ feature: frame.feature, pose: frame.pose, ir: frame.ir });
      }
      if (tMs - this.captureStart >= this._captureMsFor(this.points[this.idx])) this._finishPoint(tMs);
    }
  }

  _beginCapture(tMs) {
    this.state = 'capture';
    this.captureStart = tMs;
    this.buffer = [];
  }

  /** Augment pass runs only on full/structured first passes (not quick, not refine). */
  _shouldAugment() {
    return CALIBRATION.headPoseAugmentedEnabled && !this.retrying && !this.quick;
  }

  /** Head-rotation pass runs only on full/structured first passes (not quick, not refine). */
  _shouldRotGrid() {
    return CALIBRATION.headRotGridEnabled && !this.retrying && !this.quick;
  }

  /** True when the recent gaze-feature samples have low spread (eyes are still). */
  _isStable(tMs) {
    const win = this.settleBuf.filter((s) => s.t >= tMs - CALIBRATION.settleWindowMs);
    this.settleBuf = win;
    if (win.length < CALIBRATION.settleMinSamples) return false;
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const us = win.map((s) => s.u);
    const vs = win.map((s) => s.v);
    const mu = mean(us);
    const mv = mean(vs);
    const varU = mean(us.map((u) => (u - mu) ** 2));
    const varV = mean(vs.map((v) => (v - mv) ** 2));
    this.lastSpread = Math.sqrt(varU + varV);
    return this.lastSpread < CALIBRATION.stabilityThreshold;
  }

  _finishPoint(tMs) {
    const point = this.points[this.idx];
    const agg = aggregateFeatures(this.buffer);
    // A dot that yielded too few usable frames (blink burst / brief IR pupil loss) is
    // RETRIED once instead of silently skipped: a lost corner dot costs accuracy exactly
    // where it's worst, and a lost validation dot weakens the accuracy gate. One retry
    // only — a child who can't fixate this dot twice shouldn't stall the whole run.
    if (!agg && !point.retriedOnce) {
      point.retriedOnce = true;
      this._enterPoint(tMs);
      return;
    }
    if (agg) {
      const px = this._targetPx(point);
      const row = { f: agg.f, x: px.x, y: px.y, tag: point.kind === 'cal' ? 'grid' : 'val', eye: agg.eye || null };
      if (point.kind === 'cal') {
        this.calRows.push(row);
        this.allPoseSamples.push(agg.pose);
        // Refit a provisional model so the haze gets more accurate as we go.
        if (this.calRows.length >= 5) {
          try {
            this.provisionalModel = GazeModel.fit(this.calRows, this.chosenLambda || 0.01, { prior: this.prior || undefined, poseScale: CALIBRATION.poseScale });
          } catch (e) {
            /* not enough signal yet */
          }
        }
      } else {
        this.valRows.push(row);
      }
    }
    this.idx++;

    // After the last calibration point, do the head-freedom pass (then fit).
    const crossingToVal =
      point.kind === 'cal' && (this.idx >= this.points.length || this.points[this.idx].kind === 'val');
    if (crossingToVal) {
      // On refinement passes we re-capture only the grid (the pose/head-freedom rows
      // from the first pass are kept), so retries are quicker.
      if (this.structured && !this.retrying) {
        this._enterPoses(tMs); // guided face-direction/distance pass (Pose trainer)
        return;
      }
      // Quick mode skips the head-freedom pass — the prior carries that knowledge.
      if (!this.quick && !this.retrying && CALIBRATION.headFreedomEnabled) {
        this.state = 'headfree';
        this.headFreeStart = tMs;
        this.headFreeBuf = [];
        return; // resumes in onFrame's 'headfree' branch
      }
      if (this._shouldAugment()) { this._enterHeadPoseAugment(tMs); return; }
      if (this._shouldRotGrid()) { this._enterHeadRotGrid(tMs); return; }
      this._fit();
      if (this.state === 'failed') return;
      // Refinement passes re-capture only the grid; validate on the existing
      // held-out rows rather than re-collecting (and polluting) validation points.
      if (this.retrying) { this._complete(tMs); return; }
    }
    if (this.idx >= this.points.length) {
      this._complete(tMs);
      return;
    }
    this._enterPoint(tMs);
  }

  /** Bin head-freedom samples by head pose and add center-fixation rows. */
  _addHeadFreeRows() {
    const buf = this.headFreeBuf || [];
    if (buf.length < CALIBRATION.headFreedomMinSamples) return;
    const NB = CALIBRATION.headFreedomBins;
    const yaws = buf.map((s) => s.pose.yaw);
    const pitches = buf.map((s) => s.pose.pitch);
    const yMin = Math.min(...yaws);
    const yMax = Math.max(...yaws);
    const pMin = Math.min(...pitches);
    const pMax = Math.max(...pitches);
    const bins = new Map();
    for (const s of buf) {
      const by = yMax > yMin ? Math.min(NB - 1, Math.floor(((s.pose.yaw - yMin) / (yMax - yMin)) * NB)) : 0;
      const bp = pMax > pMin ? Math.min(NB - 1, Math.floor(((s.pose.pitch - pMin) / (pMax - pMin)) * NB)) : 0;
      const key = by * NB + bp;
      if (!bins.has(key)) bins.set(key, []);
      bins.get(key).push(s);
    }
    const cx = 0.5 * this.viewport.w;
    const cy = 0.5 * this.viewport.h;
    for (const arr of bins.values()) {
      if (arr.length < 3) continue;
      const use = keepFixatedSamples(arr); // drop frames where the eyes glanced off the dot
      const f = {};
      for (const k of FEATURE_KEYS) f[k] = median(use.map((s) => s.feature[k] || 0));
      // Eyes are on the center target across many head poses (don't touch the
      // pose baseline — that stays the neutral grid pose for drift detection).
      this.calRows.push({ f, x: cx, y: cy, tag: 'headfree', eye: aggregateEyes(use) });
    }
  }

  // ---- Pose trainer: structured guided face-direction / distance pass ----
  _enterPoses(tMs) {
    this.state = 'poses';
    this.poseIdx = 0;
    this.baselineDist = null; // set from the 'center' pose; near/far are relative to it
    this._poseLive = null;
    this._enterPose(tMs);
  }

  _enterPose(tMs) {
    this.poseSub = 'aim'; // aim -> capture
    this.poseHoldSince = null;
    this.poseStart = tMs;
    this.poseCapStart = null;
    this.poseBuf = [];
  }

  _poseReached(key, yawDeg, pitchDeg, distRel) {
    const Y = CALIBRATION.poseYawDeg;
    const P = CALIBRATION.posePitchDeg;
    const D = CALIBRATION.poseDistRel;
    switch (key) {
      case 'up': return pitchDeg < -P;
      case 'down': return pitchDeg > P;
      case 'left': return yawDeg < -Y;
      case 'right': return yawDeg > Y;
      case 'near': return distRel < -D;
      case 'far': return distRel > D;
      case 'center':
      default: return Math.abs(yawDeg) < Y * 0.6 && Math.abs(pitchDeg) < P * 0.6;
    }
  }

  _onPosesFrame(frame, tMs) {
    const pose = CALIBRATION.poses[this.poseIdx];
    const ok = !!(frame && frame.ok && frame.feature && frame.pose && frame.pose.source === 'matrix');
    if (ok) {
      const yawDeg = -(frame.pose.yaw * 180) / Math.PI; // turn-right = positive (matches the readout)
      const pitchDeg = (frame.pose.pitch * 180) / Math.PI; // look-down = positive
      const depth = Math.abs(frame.pose.dist || 0);
      const distRel = this.baselineDist ? (depth - this.baselineDist) / this.baselineDist : 0;
      this._poseLive = { yawDeg, pitchDeg, depth, distRel, inZone: this._poseReached(pose.key, yawDeg, pitchDeg, distRel) };
    } else {
      this._poseLive = { yawDeg: 0, pitchDeg: 0, depth: 0, distRel: 0, inZone: false };
    }

    if (this.poseSub === 'aim') {
      if (ok && this._poseLive.inZone) {
        if (this.poseHoldSince == null) this.poseHoldSince = tMs;
        if (tMs - this.poseHoldSince >= CALIBRATION.poseHoldMs) { this._beginPoseCapture(tMs); return; }
      } else {
        this.poseHoldSince = null;
      }
      if (tMs - this.poseStart >= CALIBRATION.poseTimeoutMs) this._beginPoseCapture(tMs); // never hang
      return;
    }
    if (this.poseSub === 'capture') {
      if (ok) this.poseBuf.push({ feature: frame.feature, pose: frame.pose, ir: frame.ir });
      if (tMs - this.poseCapStart >= CALIBRATION.poseCaptureMs) this._finishPose(tMs);
    }
  }

  _beginPoseCapture(tMs) {
    this.poseSub = 'capture';
    this.poseCapStart = tMs;
    this.poseBuf = [];
  }

  _finishPose(tMs) {
    const agg = aggregateFeatures(this.poseBuf);
    if (agg) {
      // Eyes are on the center target across this head pose. Add the row to the
      // training set but NOT to allPoseSamples (the drift baseline stays neutral).
      const cx = 0.5 * this.viewport.w;
      const cy = 0.5 * this.viewport.h;
      this.calRows.push({ f: agg.f, x: cx, y: cy, tag: 'pose:' + CALIBRATION.poses[this.poseIdx].key, eye: agg.eye || null });
      if (CALIBRATION.poses[this.poseIdx].key === 'center' && agg.f.dist != null) {
        this.baselineDist = Math.abs(agg.f.dist);
      }
    }
    this.poseIdx++;
    if (this.poseIdx >= CALIBRATION.poses.length) {
      if (this._shouldAugment()) { this._enterHeadPoseAugment(tMs); return; }
      if (this._shouldRotGrid()) { this._enterHeadRotGrid(tMs); return; }
      this._fit();
      if (this.state === 'failed') return;
      if (this.idx >= this.points.length) { this._complete(tMs); return; }
      this._enterPoint(tMs); // continue to the validation points
      return;
    }
    this._enterPose(tMs);
  }

  // ---- Head-pose-augment: off-center targets fixated at up/level/down pitch ----
  // Teaches the pitch / v*pitch terms to generalize off-center (fixes Q5 drift).
  _enterHeadPoseAugment(tMs) {
    this.state = 'headposeaugment';
    // The up/level/down pitch gates are RELATIVE to the user's natural resting head
    // pitch (median of the grid poses), NOT absolute against camera-level. This is
    // what makes the pass work for a child who naturally sits head-down — absolute
    // gates put their whole pitch range off-center, mislabeling rows and dragging
    // validation worse. Falls back to 0 (camera-level) if no grid pose was captured.
    const pitches = this.allPoseSamples.map((p) => p.pitch).filter(Number.isFinite);
    this.augBasePitchDeg = pitches.length ? (median(pitches) * 180) / Math.PI : 0;
    this.augPitchIdx = 0;
    this.augTargetIdx = 0;
    this.augLive = null;
    this._enterAugStep(tMs);
  }

  _enterAugStep(tMs) {
    this.augSub = 'aim'; // aim -> capture
    this.augHoldSince = null;
    this.augStart = tMs;
    this.augCapStart = null;
    this.augBuf = [];
  }

  _augPitchReached(key, pitchDeg) {
    const P = CALIBRATION.posePitchDeg;
    const rel = pitchDeg - (this.augBasePitchDeg || 0); // relative to the user's resting pitch
    if (key === 'up') return rel < -P; // look-down is +pitch (matches _poseReached)
    if (key === 'down') return rel > P;
    return Math.abs(rel) < P * 0.6; // 'neutral' = near the user's OWN resting pitch
  }

  _onHeadPoseAugmentFrame(frame, tMs) {
    const key = CALIBRATION.headPoseAugmentPitches[this.augPitchIdx];
    const ok = !!(frame && frame.ok && frame.feature && frame.pose && frame.pose.source === 'matrix');
    const pitchDeg = ok ? (frame.pose.pitch * 180) / Math.PI : 0;
    const inZone = ok && this._augPitchReached(key, pitchDeg);
    this.augLive = { pitchDeg, inZone };

    if (this.augSub === 'aim') {
      if (inZone) {
        if (this.augHoldSince == null) this.augHoldSince = tMs;
        if (tMs - this.augHoldSince >= CALIBRATION.poseHoldMs) { this._beginAugCapture(tMs); return; }
      } else {
        this.augHoldSince = null;
      }
      if (tMs - this.augStart >= CALIBRATION.poseTimeoutMs) this._beginAugCapture(tMs); // never hang
      return;
    }
    if (this.augSub === 'capture') {
      if (ok) this.augBuf.push({ feature: frame.feature, pose: frame.pose, ir: frame.ir });
      if (tMs - this.augCapStart >= CALIBRATION.poseCaptureMs) this._finishAugStep(tMs);
    }
  }

  _beginAugCapture(tMs) {
    this.augSub = 'capture';
    this.augCapStart = tMs;
    this.augBuf = [];
  }

  _finishAugStep(tMs) {
    const agg = aggregateFeatures(this.augBuf);
    if (agg) {
      const t = CALIBRATION.headPoseAugmentTargets[this.augTargetIdx];
      const px = { x: t[0] * this.viewport.w, y: t[1] * this.viewport.h };
      this.calRows.push({
        f: agg.f, x: px.x, y: px.y,
        tag: 'headpose-aug:' + CALIBRATION.headPoseAugmentPitches[this.augPitchIdx] + ':' + this.augTargetIdx,
        eye: agg.eye || null,
      });
      // Deliberately NOT added to allPoseSamples — drift baseline stays the neutral grid pose.
    }
    // inner loop = targets, outer loop = pitches (minimizes head re-positioning).
    this.augTargetIdx++;
    if (this.augTargetIdx >= CALIBRATION.headPoseAugmentTargets.length) {
      this.augTargetIdx = 0;
      this.augPitchIdx++;
    }
    if (this.augPitchIdx >= CALIBRATION.headPoseAugmentPitches.length) {
      if (this._shouldRotGrid()) { this._enterHeadRotGrid(tMs); return; }
      this._fit(); // single fit over grid + head-freedom + augmented rows
      if (this.state === 'failed') return;
      if (this.idx >= this.points.length) { this._complete(tMs); return; }
      this._enterPoint(tMs); // continue to the held-out validation points
      return;
    }
    this._enterAugStep(tMs);
  }

  _renderHeadPoseAugment(ctx, tMs) {
    const key = CALIBRATION.headPoseAugmentPitches[this.augPitchIdx];
    const t = CALIBRATION.headPoseAugmentTargets[this.augTargetIdx];
    const px = { x: t[0] * this.viewport.w, y: t[1] * this.viewport.h };
    const live = this.augLive || { pitchDeg: 0, inZone: false };
    const capturing = this.augSub === 'capture';
    const prog = capturing
      ? Math.min(1, (tMs - this.augCapStart) / CALIBRATION.poseCaptureMs)
      : this.augHoldSince ? Math.min(1, (tMs - this.augHoldSince) / CALIBRATION.poseHoldMs) : 0;
    const color = capturing ? '#7c5cff' : live.inZone ? '#2fd27b' : '#4dd2ff';

    this._drawGrid(ctx); // faint lattice for context (corners aren't grid points)
    drawCalibDot(ctx, px.x, px.y, prog, tMs, color);

    const pitchLabel = key === 'up' ? 'Tip your face UP'
      : key === 'down' ? 'Tip your face DOWN' : 'Keep your face LEVEL';
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText(`${pitchLabel} — keep your eyes on the glowing dot`, this.viewport.w / 2, this.viewport.h - 92);
    ctx.font = '14px system-ui, sans-serif';
    ctx.fillStyle = live.inZone ? '#2fd27b' : 'rgba(255,255,255,0.72)';
    ctx.fillText(
      `${capturing ? '● capturing…' : live.inZone ? '✓ hold it…' : 'tilt your face…'}    pitch ${Math.round(live.pitchDeg)}°`,
      this.viewport.w / 2, this.viewport.h - 64);
    const total = CALIBRATION.headPoseAugmentPitches.length * CALIBRATION.headPoseAugmentTargets.length;
    const done = this.augPitchIdx * CALIBRATION.headPoseAugmentTargets.length + this.augTargetIdx + 1;
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText(`Sharpening across head positions — ${done} of ${total}`, this.viewport.w / 2, this.viewport.h - 38);
  }

  // ---- Head-rotation pass: per-dot continuous head movement (experimental) ----
  // For each target the child fixates the dot and slowly moves the head all around;
  // we bin by head pose and add representative rows AT THAT dot. No pitch gating, so
  // it works regardless of the user's natural head posture.
  _enterHeadRotGrid(tMs) {
    this.state = 'rotgrid';
    this.rotIdx = 0;
    this._enterRotTarget(tMs);
  }

  _enterRotTarget(tMs) {
    this.rotStart = tMs;
    this.rotBuf = [];
    this.rotLive = null;
  }

  _onHeadRotGridFrame(frame, tMs) {
    if (frame && frame.ok && frame.feature && frame.pose) {
      this.rotBuf.push({ feature: frame.feature, pose: frame.pose, ir: frame.ir });
    }
    const yawDeg = frame && frame.pose ? Math.round((frame.pose.yaw * 180) / Math.PI) : 0;
    const pitchDeg = frame && frame.pose ? Math.round((frame.pose.pitch * 180) / Math.PI) : 0;
    this.rotLive = { n: this.rotBuf.length, yawDeg, pitchDeg };
    if (tMs - this.rotStart >= CALIBRATION.headRotGridMs) this._finishRotTarget(tMs);
  }

  _finishRotTarget(tMs) {
    const buf = this.rotBuf || [];
    const t = CALIBRATION.headRotGridTargets[this.rotIdx];
    const px = { x: t[0] * this.viewport.w, y: t[1] * this.viewport.h };
    if (buf.length >= CALIBRATION.headRotGridMinSamples) {
      const NB = CALIBRATION.headRotGridBins;
      const yaws = buf.map((s) => s.pose.yaw);
      const pitches = buf.map((s) => s.pose.pitch);
      const yMin = Math.min(...yaws); const yMax = Math.max(...yaws);
      const pMin = Math.min(...pitches); const pMax = Math.max(...pitches);
      const bins = new Map();
      for (const s of buf) {
        const by = yMax > yMin ? Math.min(NB - 1, Math.floor(((s.pose.yaw - yMin) / (yMax - yMin)) * NB)) : 0;
        const bp = pMax > pMin ? Math.min(NB - 1, Math.floor(((s.pose.pitch - pMin) / (pMax - pMin)) * NB)) : 0;
        const key = by * NB + bp;
        if (!bins.has(key)) bins.set(key, []);
        bins.get(key).push(s);
      }
      for (const arr of bins.values()) {
        if (arr.length < 3) continue;
        const use = keepFixatedSamples(arr); // drop frames where the eyes glanced off the dot
        const f = {};
        for (const k of FEATURE_KEYS) f[k] = median(use.map((s) => s.feature[k] || 0));
        // Eyes are on THIS dot across many head poses (don't touch the drift baseline).
        this.calRows.push({ f, x: px.x, y: px.y, tag: 'rotgrid:' + this.rotIdx, eye: aggregateEyes(use) });
      }
    }
    this.rotIdx++;
    if (this.rotIdx >= CALIBRATION.headRotGridTargets.length) {
      this._fit(); // single fit over grid + head-freedom + augment + rotation rows
      if (this.state === 'failed') return;
      if (this.idx >= this.points.length) { this._complete(tMs); return; }
      this._enterPoint(tMs);
      return;
    }
    this._enterRotTarget(tMs);
  }

  _renderHeadRotGrid(ctx, tMs) {
    const t = CALIBRATION.headRotGridTargets[this.rotIdx];
    const px = { x: t[0] * this.viewport.w, y: t[1] * this.viewport.h };
    const prog = Math.min(1, (tMs - this.rotStart) / CALIBRATION.headRotGridMs);
    this._drawGrid(ctx);
    drawCalibDot(ctx, px.x, px.y, prog, tMs, '#ffd166');
    const live = this.rotLive || { yawDeg: 0, pitchDeg: 0 };
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText('Keep your eyes on the dot — slowly roll your head all around 🙂', this.viewport.w / 2, this.viewport.h - 92);
    ctx.font = '14px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.fillText(`yaw ${live.yawDeg}°   pitch ${live.pitchDeg}°`, this.viewport.w / 2, this.viewport.h - 64);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText(`Head-rotation pass — dot ${this.rotIdx + 1} of ${CALIBRATION.headRotGridTargets.length}`, this.viewport.w / 2, this.viewport.h - 38);
  }

  _fit() {
    try {
      // Choose how much of the rotgrid to keep for the FIT, PER-DON, by cross-validation — a
      // fixed cap mis-serves most dons (the best amount swings drop↔keep-all). Quick mode has
      // no rotgrid, so it falls back to the fixed cap. this.calRows stays FULL for the export.
      this.chosenCap = this.quick
        ? CALIBRATION.headRotGridFitCapPerDot
        : pickRotgridCap(this.calRows, CALIBRATION.rotgridCapCandidates, CALIBRATION.lambda);
      const cappedRows = capRotgridRows(this.calRows, this.chosenCap);
      this.chosenLambda = this.quick ? CALIBRATION.quickLambda : pickLambda(cappedRows, CALIBRATION.lambdaCandidates);
      // Robust guard: drop gross-outlier rows (a poisoned one-eye capture, a glanced-away
      // rotgrid bin) before the final fit — see trimPoisonedRows. No-op on clean small sets.
      const { rows: fitRows, dropped } = trimPoisonedRows(cappedRows, this.chosenLambda);
      this.trimmedRows = dropped;
      this.model = GazeModel.fit(fitRows, this.chosenLambda, { prior: this.prior || undefined, poseScale: CALIBRATION.poseScale, local: CALIBRATION.localCorrection });
      // Baseline head pose = median over all calibration samples (drift detection).
      const baseline = {};
      for (const k of POSE_KEYS) baseline[k] = median(this.allPoseSamples.map((p) => p[k]));
      this.model.baselinePose = baseline;
      this.model.geom = this.geom;
      this.model.mode = this.mode; // tag RGB vs IR so the models stay separate
      this.provisionalModel = this.model; // the full model now drives the validation haze
    } catch (e) {
      this.state = 'failed';
      this.result = { error: e.message };
    }
  }

  _complete(tMs) {
    if (!this.model) {
      this.state = 'failed';
      this.result = { error: 'Calibration did not capture enough good data.' };
      if (this.onDone) this.onDone(this.model, this.result);
      return;
    }
    const v = this.model.validate(this.valRows, this.geom);
    const errorDeg = v ? v.errDeg : null;
    const passed = v && v.errDeg != null ? v.errDeg <= CALIBRATION.maxValidationErrorDeg : false;
    this.result = { errorDeg, errorPx: v ? v.errPx : null, passed, calPoints: this.calRows.length, rounds: this.round + 1 };

    // Keep refining until the gaze lands within target: re-run the grid (keeping all
    // prior rows so the fit only gets better), up to refineRounds passes.
    if (this.refine && errorDeg != null && !passed && this.round < CALIBRATION.refineRounds - 1) {
      this.round++;
      this.retrying = true;
      this.lastErrorDeg = errorDeg;
      this.state = 'refine';
      this.refineStart = tMs;
      return; // resumes in onFrame's 'refine' branch
    }

    this.state = 'done';
    if (this.onDone) this.onDone(this.model, this.result);
  }

  /** Toggle pause during calibration. On resume, the in-progress dot is re-done
   *  fresh (completed points are already saved). Returns the new paused state. */
  pauseToggle(tMs) {
    if (this.state === 'done' || this.state === 'failed') return false;
    this.userPaused = !this.userPaused;
    if (!this.userPaused) this._resumeCurrent(tMs);
    return this.userPaused;
  }

  _resumeCurrent(tMs) {
    if (this.state === 'poses') { this._enterPose(tMs); return; }
    if (this.state === 'headposeaugment') { this._enterAugStep(tMs); return; } // re-do current step fresh
    if (this.state === 'rotgrid') { this._enterRotTarget(tMs); return; } // re-do current dot fresh
    if (this.state === 'headfree') { this.headFreeStart = tMs; this.headFreeBuf = []; return; }
    if (this.state === 'neutral') { this.neutralStart = tMs; return; }
    if (this.state === 'refine') { this.refineStart = tMs; return; }
    if (this.idx >= 0 && this.idx < this.points.length) this._enterPoint(tMs); // re-do current grid point
  }

  /** The persistent grid we keep looking at (faint lattice + dots). */
  _drawGrid(ctx) {
    const cols = CALIBRATION.gridCols;
    const rows = CALIBRATION.gridRows;
    const gp = (c, r) => this._targetPx({ pos: CALIBRATION.points[r * cols + c] });
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = 1;
    for (let r = 0; r < rows; r++) {
      ctx.beginPath();
      for (let c = 0; c < cols; c++) {
        const p = gp(c, r);
        c === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
    for (let c = 0; c < cols; c++) {
      ctx.beginPath();
      for (let r = 0; r < rows; r++) {
        const p = gp(c, r);
        r === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    for (let i = 0; i < cols * rows; i++) {
      if (i === this.idx) continue; // the active grid point is drawn brightly below
      const p = this._targetPx({ pos: CALIBRATION.points[i] });
      ctx.beginPath();
      ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  _renderPoses(ctx, tMs) {
    const cx = 0.5 * this.viewport.w;
    const cy = 0.5 * this.viewport.h;
    const pose = CALIBRATION.poses[this.poseIdx];
    const live = this._poseLive || { yawDeg: 0, pitchDeg: 0, depth: 0, inZone: false };
    const capturing = this.poseSub === 'capture';
    const prog = capturing
      ? Math.min(1, (tMs - this.poseCapStart) / CALIBRATION.poseCaptureMs)
      : this.poseHoldSince ? Math.min(1, (tMs - this.poseHoldSince) / CALIBRATION.poseHoldMs) : 0;
    // teal = aim, green = in the target zone, purple = capturing
    const color = capturing ? '#7c5cff' : live.inZone ? '#2fd27b' : '#4dd2ff';
    drawCalibDot(ctx, cx, cy, prog, tMs, color);

    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText(pose.label, this.viewport.w / 2, this.viewport.h - 92);
    ctx.font = '14px system-ui, sans-serif';
    ctx.fillStyle = live.inZone ? '#2fd27b' : 'rgba(255,255,255,0.72)';
    ctx.fillText(
      `${capturing ? '● capturing…' : live.inZone ? '✓ hold it…' : 'aim your face…'}    yaw ${Math.round(live.yawDeg)}°   pitch ${Math.round(live.pitchDeg)}°   depth ${live.depth.toFixed(1)}`,
      this.viewport.w / 2, this.viewport.h - 64);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText(
      `Pose trainer — pose ${this.poseIdx + 1} of ${CALIBRATION.poses.length}  ·  keep your eyes on the dot`,
      this.viewport.w / 2, this.viewport.h - 38);
  }

  render(ctx, tMs) {
    clear(ctx);
    if (this.userPaused) {
      drawCenterMessage(ctx, '⏸ Paused', 'Take your time — tap Resume when you’re ready');
      return;
    }
    if (this.state === 'refine') {
      const e = this.lastErrorDeg != null ? this.lastErrorDeg.toFixed(1) : '?';
      drawCenterMessage(ctx, 'Let’s sharpen it ✨', `Accuracy ${e}° — aiming for ≤ ${CALIBRATION.maxValidationErrorDeg}°. One more quick pass.`);
      return;
    }
    if (this.state === 'neutral') {
      const hx = 0.5 * this.viewport.w;
      const hy = 0.5 * this.viewport.h;
      const prog = Math.min(1, (tMs - this.neutralStart) / CALIBRATION.neutralMs);
      drawCalibDot(ctx, hx, hy, prog, tMs, '#2fd27b');
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.font = '16px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Look straight at the center dot 👀', this.viewport.w / 2, this.viewport.h - 40);
      return;
    }
    if (this.state === 'poses') {
      this._renderPoses(ctx, tMs);
      return;
    }
    if (this.state === 'headposeaugment') {
      this._renderHeadPoseAugment(ctx, tMs);
      return;
    }
    if (this.state === 'rotgrid') {
      this._renderHeadRotGrid(ctx, tMs);
      return;
    }
    if (this.state === 'idle' || this.idx < 0) {
      drawCenterMessage(ctx, 'Get ready…', 'Look across the grid — keep your head still');
      return;
    }
    // Persistent grid we keep looking at.
    this._drawGrid(ctx);

    // Head-freedom pass: a center dot the child fixates while moving the head.
    if (this.state === 'headfree') {
      const hx = 0.5 * this.viewport.w;
      const hy = 0.5 * this.viewport.h;
      const prog = Math.min(1, (tMs - this.headFreeStart) / CALIBRATION.headFreedomMs);
      drawCalibDot(ctx, hx, hy, prog, tMs, '#ffd166');
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.font = '18px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Keep looking at the dot — slowly move your head all around, and lean in & back 🙂', this.viewport.w / 2, this.viewport.h - 48);
      ctx.fillStyle = 'rgba(255,255,255,0.6)';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('Teaching the tracker to follow your eyes through head turns AND distance changes', this.viewport.w / 2, this.viewport.h - 24);
      return;
    }

    if (this.idx >= this.points.length) return;
    const point = this.points[this.idx];
    const px = this._targetPx(point);

    // Live gaze haze: full while settling, dimmed during lock-in so the child
    // fixates the DOT rather than chasing the haze.
    if (this.hazePos && tMs - this.hazeSeenAt < 250) {
      if (this.state === 'settle') drawGazeHaze(ctx, this.hazePos.x, this.hazePos.y, 48, 1);
      else if (this.state === 'capture') drawGazeHaze(ctx, this.hazePos.x, this.hazePos.y, 48, 0.22);
    }

    let hint = '';
    if (this.state === 'blink') {
      // Gentle fade up+down per blink (no hard strobe; stays under the flash limit).
      const frac = ((tMs - this.pointStart) / CALIBRATION.blinkPeriodMs) % 1;
      drawCalibBlink(ctx, px.x, px.y, Math.sin(Math.PI * frac));
      hint = 'Look at the dot 👀';
    } else if (this.state === 'settle') {
      const prog = this.stableSince != null
        ? Math.min(1, (tMs - this.stableSince) / CALIBRATION.settleStableMs) : 0;
      drawCalibDot(ctx, px.x, px.y, prog, tMs, '#4dd2ff'); // teal = checking your eyes are still
      hint = 'Hold your eyes still…';
    } else if (this.state === 'capture') {
      const prog = Math.min(1, (tMs - this.captureStart) / this._captureMsFor(point));
      drawCalibDot(ctx, px.x, px.y, prog, tMs, '#7c5cff'); // purple = locking in
      hint = 'Locking in… stay still';
    }

    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = '16px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(hint, this.viewport.w / 2, this.viewport.h - 48);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText(
      `${point.kind === 'val' ? 'Checking accuracy' : 'Calibrating'} — point ${this.idx + 1} of ${this.points.length}`,
      this.viewport.w / 2,
      this.viewport.h - 24
    );
  }
}
