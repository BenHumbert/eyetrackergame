/**
 * irTracking.js — One head-mounted IR camera → per-frame pupil signal.
 *
 * Mirrors the Tracker pattern but for a single IR eye camera: owns its
 * getUserMedia stream + a hidden <video>, draws each new frame to an offscreen
 * canvas, runs the dependency-free pupil detector (irPupil.js), and exposes the
 * latest pupil as a normalized eye-in-head signal (u,v) for the fusion layer.
 *
 * Detection is driven by Fusion's master loop calling tick() (one RAF, not three),
 * gated on video.currentTime so each frame is processed once.
 */

import { IR } from './config.js';
import { detectPupil } from './irPupil.js';
import { occlusionVerdict } from './occlusion.js';
import { OneEuro2D, median, mad } from './filters.js';

// How many recent plausible pupil centers to median over when capturing the neutral.
// ~0.5 s at 30 fps — long enough to reject a single noisy/half-blink frame, short enough
// to only include the current center fixation.
const NEUTRAL_SAMPLES = 15;

/**
 * Apply UVC camera controls (exposure/gain/brightness/etc.) to a video track to
 * reduce an over-sensitive IR image. Only applies keys the camera reports in
 * getCapabilities(), clamped to range; mode keys (exposureMode/whiteBalanceMode/
 * focusMode) are set first since values like exposureTime require manual mode.
 */
export async function applyCameraControls(track, controls) {
  if (!track || !controls || !track.applyConstraints) return;
  let caps = {};
  try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (_) { return; }
  const modeKeys = ['exposureMode', 'whiteBalanceMode', 'focusMode'];
  for (const k of modeKeys) {
    if (k in controls && k in caps) {
      try { await track.applyConstraints({ advanced: [{ [k]: controls[k] }] }); } catch (_) { /* unsupported */ }
    }
  }
  const advanced = [];
  for (const [k, v] of Object.entries(controls)) {
    if (modeKeys.includes(k) || !(k in caps)) continue;
    const c = caps[k];
    const val = c && typeof c === 'object' && 'min' in c ? Math.max(c.min, Math.min(c.max, v)) : v;
    advanced.push({ [k]: val });
  }
  if (advanced.length) {
    try { await track.applyConstraints({ advanced }); } catch (e) { console.warn('IR camera controls not fully applied:', e); }
  }
}

/**
 * Rig-aim sanity check on the freshly captured pupil NEUTRAL: if the pupil sits within
 * `frac` of a frame edge, the camera is mis-aimed — half its gaze range falls off-frame,
 * detections turn into low-confidence streaks, and the one-eye fallback can poison the
 * calibration. Real case (2026-07-15): right-eye neutral at x=57 of 320 (18% from the
 * edge) → right eye missing on half the calibration rows, one grid label ~2300px off.
 * Warning the user BEFORE the calibration proceeds saves the whole wasted sit. Pure.
 * @param {{x:number,y:number}} neutral  captured neutral (frame px)
 * @param {number} w  frame width   @param {number} h  frame height
 * @param {number} [frac] edge margin as a fraction of each dimension (default 0.2)
 * @returns {string|null} which edge the pupil is near ('left edge', 'top edge', …), or null if OK
 */
export function rigAimWarning(neutral, w, h, frac = 0.2) {
  if (!neutral || !Number.isFinite(neutral.x) || !Number.isFinite(neutral.y) || !w || !h) return null;
  if (neutral.x < w * frac) return 'left edge';
  if (neutral.x > w * (1 - frac)) return 'right edge';
  if (neutral.y < h * frac) return 'top edge';
  if (neutral.y > h * (1 - frac)) return 'bottom edge';
  return null;
}

/**
 * #5 exposure auto-lock. From a video track's current getSettings() + getCapabilities(),
 * build the controls that FREEZE the sensor at its settled auto values: switch the auto MODES
 * (exposure/whiteBalance/focus) to 'manual' so it stops adapting, and pin the converged NUMERIC
 * values (exposureTime/gain/brightness) it reports so they're explicit + reproducible. Only keys
 * the camera actually supports are included (modes appear in getCapabilities as arrays of allowed
 * strings; numerics as {min,max} with a current number in getSettings). Pure → unit-tested.
 * @param {object} settings track.getSettings()  @param {object} caps track.getCapabilities()
 * @param {string[]} [keys] numeric controls to pin
 * @returns {object} controls object for applyCameraControls (empty if nothing lockable)
 */
export function buildExposureLock(settings, caps, keys = ['exposureTime', 'gain', 'brightness']) {
  const out = {};
  for (const mode of ['exposureMode', 'whiteBalanceMode', 'focusMode']) {
    const c = caps[mode];
    if (Array.isArray(c) ? c.includes('manual') : !!c) out[mode] = 'manual';
  }
  for (const k of keys || ['exposureTime', 'gain', 'brightness']) {
    if (k in settings && k in caps && typeof settings[k] === 'number') out[k] = settings[k];
  }
  return out;
}

/** Perpendicular distance from point (cx,cy) to a ray's LINE (through px,py along unit dir dx,dy). */
function rayPerp(r, cx, cy) {
  const ex = cx - r.px, ey = cy - r.py;
  const along = ex * r.dx + ey * r.dy;
  return Math.hypot(ex - along * r.dx, ey - along * r.dy);
}

/** Weighted least-squares closest point to a set of ray lines + conditioning (λmin/λmax). Internal. */
function solveRayCenter(rays) {
  let a = 0, b = 0, c = 0, bx = 0, by = 0;
  for (const r of rays) {
    const w = r.w > 0 ? r.w : 0;
    if (!w) continue;
    const m00 = w * (1 - r.dx * r.dx);
    const m01 = w * (-r.dx * r.dy);
    const m11 = w * (1 - r.dy * r.dy);
    a += m00; b += m01; c += m11;
    bx += m00 * r.px + m01 * r.py;
    by += m01 * r.px + m11 * r.py;
  }
  const det = a * c - b * b;
  if (Math.abs(det) < 1e-9) return null;
  const tr = a + c;
  const disc = Math.sqrt(Math.max(0, (tr / 2) ** 2 - det));
  const l1 = tr / 2 + disc;
  return {
    cx: (c * bx - b * by) / det,
    cy: (a * by - b * bx) / det,
    conditioning: l1 > 1e-9 ? Math.max(0, tr / 2 - disc) / l1 : 0,
  };
}

/** Weighted-RMS perpendicular residual of the rays to a point — the "do the lines actually
 *  intersect?" fit quality (px) that the confidence gate needs. */
function rayResidual(rays, cx, cy) {
  let sw = 0, sse = 0;
  for (const r of rays) {
    const w = r.w > 0 ? r.w : 0;
    if (!w) continue;
    const d = rayPerp(r, cx, cy);
    sse += w * d * d; sw += w;
  }
  return sw > 0 ? Math.sqrt(sse / sw) : Infinity;
}

/**
 * Weighted closest-point to a set of ray-lines (each ray = point p + line direction d).
 * Locates the projected eyeball center from pupil-ellipse minor-axis lines: when the eye
 * rotates, the pupil ellipse's minor axis points toward the rotation center, so the lines
 * from many gaze directions intersect there. Minimizes Σ wᵢ·perpDist(c, lineᵢ)²  →
 * (Σ wᵢ Mᵢ) c = Σ wᵢ Mᵢ pᵢ  with  Mᵢ = I − dᵢdᵢᵀ. Runs ONE outlier-rejection pass (drops rays
 * whose perpendicular residual exceeds median + 3·MAD, then re-solves) so a few mislocated rays
 * (near-circular pupils, or a ray from before a headset slip) can't fling the center. Pure +
 * DOM-free (unit-testable).
 * @returns {{cx, cy, conditioning, residual}|null} conditioning = λmin/λmax of ΣwM (→0 when all
 *   rays are parallel = center unlocatable); residual = weighted-RMS perpendicular fit error (px).
 *   null if singular.
 */
export function estimateEyeCenter(rays) {
  if (!rays || rays.length < 2) return null;
  const est = solveRayCenter(rays);
  if (!est) return null;
  // Robust pass: DROP rays whose perpendicular residual is a gross outlier (> median +
  // 3·1.4826·MAD ≈ 3σ), then re-solve, so a few mislocated/leveraged rays can't fling the
  // center. Skipped for <6 rays; falls back to the full-set solve if dropping degenerates it.
  if (rays.length >= 6) {
    const ds = rays.map((r) => rayPerp(r, est.cx, est.cy));
    const thr = median(ds) + 3 * 1.4826 * (mad(ds) || 1e-6);
    const kept = rays.filter((_, i) => ds[i] <= thr);
    if (kept.length >= 2 && kept.length < rays.length) {
      const est2 = solveRayCenter(kept);
      if (est2) return { ...est2, residual: rayResidual(kept, est2.cx, est2.cy) };
    }
  }
  return { ...est, residual: rayResidual(rays, est.cx, est.cy) };
}

/**
 * Gaze-amplitude-INVARIANT eyeball radius from the minor-axis rays (Step 2): each sufficiently-
 * elliptical ray gives R = |pupil − center| / sinθ, sinθ = √(1 − (1−w)²) (w = 1 − 1/aspect). The
 * MEDIAN over rays is the physical radius (near-constant per don) — unlike the old percentile of
 * displacements, which tracked recent gaze amplitude. Only rays with aspect ≥ minAspect contribute
 * (sinθ safely away from 0). Pure. @returns median R, or null if no ray qualifies.
 */
export function geometricRadius(rays, center, minAspect = 1.2, minRays = 1) {
  const rs = [];
  for (const r of rays) {
    const inv = 1 - (r.w > 0 ? r.w : 0); // 1/aspect
    const sin2 = 1 - inv * inv;          // sin²θ
    if (inv <= 1e-6 || 1 / inv < minAspect || sin2 <= 1e-3) continue;
    rs.push(Math.hypot(r.px - center.x, r.py - center.y) / Math.sqrt(sin2));
  }
  return rs.length >= Math.max(1, minRays) ? median(rs) : null;
}

/**
 * "Affix the eye sphere" batch fit (the Orlosky affix workflow, done to our guardrails):
 * ONE joint solve over the current ray buffer — robust center (estimateEyeCenter) + geometric
 * radius derived from the SAME rays against THAT center — with explicit evidence gates, so a
 * frozen model can never come from a shaky buffer. Center and radius are never two independent
 * running estimates here by construction. Pure → unit-tested (dev/affixEyeModel.test.mjs).
 * @param {Array} rays  minor-axis ray buffer ({px,py,dx,dy,w})
 * @param {object} em   IR.eyeModel config
 * @returns {{ok:true,cx,cy,r,conf,conditioning,residual,nRays}|{ok:false,reason:string}}
 */
export function solveAffixedEyeModel(rays, em) {
  const n = rays ? rays.length : 0;
  if (n < em.minRays) return { ok: false, reason: `need ${em.minRays} good ellipse looks (have ${n}) — look around more` };
  const est = estimateEyeCenter(rays);
  if (!est) return { ok: false, reason: 'rays are degenerate — keep looking around' };
  if (est.conditioning < em.minConditioning) return { ok: false, reason: 'gaze range too narrow to place the center — sweep wider' };
  const r = geometricRadius(rays, { x: est.cx, y: est.cy }, em.radiusMinAspect, em.radiusMinRays);
  if (r == null) return { ok: false, reason: `need ${em.radiusMinRays} clearly-elliptical looks for the radius — glance far left/right/up/down` };
  const rc = Math.max(em.rMinPx, Math.min(em.rMaxPx, r));
  const condScore = Math.max(0, Math.min(1, (est.conditioning - em.condScoreMin) / em.condScoreSpan));
  const residScore = Math.max(0, Math.min(1, 1 - (est.residual / rc) / em.residualTol));
  const conf = condScore * residScore;
  // A frozen sphere is TRUSTED downstream — refuse a fit whose own confidence is zero
  // (marginal conditioning, or rays that don't actually intersect = slip-corrupted buffer).
  if (!(conf > 0)) return { ok: false, reason: 'fit quality too low (rays barely intersect) — look around more and retry' };
  return {
    ok: true, cx: est.cx, cy: est.cy, r: rc, conf,
    conditioning: est.conditioning, residual: est.residual, nRays: n,
  };
}

/** Nearest-rank percentile of a numeric array (p in 0..100). */
export function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}

export class IrEyeTracker {
  constructor(side, deviceId, flipH = false, flipV = false) {
    this.side = side; // 'left' | 'right' (subject's eye)
    this.deviceId = deviceId;
    this.flipH = flipH; // mirror horizontally (camera mounted mirrored)
    this.flipV = flipV; // flip vertically (camera mounted upside down)
    this.video = document.createElement('video');
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.muted = true;
    // Per-eye capture resolution + detector overrides (asymmetric route); fall back
    // to the global IR.captureWidth/Height + IR.detector.
    const pe = (IR.perEye && IR.perEye[side]) || {};
    this.capW = pe.captureWidth || IR.captureWidth;
    this.capH = pe.captureHeight || IR.captureHeight;
    this.detector = pe.detector ? { ...IR.detector, ...pe.detector } : IR.detector;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.capW;
    this.canvas.height = this.capH;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.stream = null;
    this.lastVideoTime = -1;
    // Neutral = pupil position while looking at screen center; cancels the rig's
    // fixed mounting offset. Defaults to frame center until setNeutral() runs.
    this.neutral = { x: this.canvas.width / 2, y: this.canvas.height / 2 };
    this.smooth = new OneEuro2D(IR.smooth); // 1-Euro on the pupil center (reduces jitter)
    this.result = { side, found: false, tMs: 0 };
    // Recent plausible pupil centers (smoothed), for a robust MEDIAN neutral capture — a
    // single-frame neutral can be poisoned by one noisy/half-blink frame and then offsets
    // the whole session's u,v origin. Ring buffer of the last NEUTRAL_SAMPLES found frames.
    this.recentCenters = [];
    // 3D eye-model state (Phase 2a): pupil-ellipse minor-axis rays → eyeball center.
    // computeEyeModel gates the per-frame ray solve + percentile: its output (u3d/v3d/
    // eyeCx…) is consumed ONLY by Live Tracking's overlay and the calibration dataset
    // export, so main turns it OFF for exercises + nystagmus. Defaults ON (fail-safe —
    // never silently drop the export payload if a mode forgets to set it).
    this.computeEyeModel = true;
    this.rays = [];
    this.eyeCenter = null;
    this.eyeRadius = 0;
    this.eyeModelConf = 0;
    // Affixed ("frozen") eye sphere: when true, eyeCenter/eyeRadius are a batch-fit
    // snapshot (solveAffixedEyeModel) and stop adapting until releaseEyeModel().
    this.eyeModelFrozen = false;
    this.status = 'idle';
    // Mid-session camera-loss DETECTION (no auto-reacquire: a reopen could disturb the
    // sibling camera on the shared USB bus and would need an eye-model/neutral flush).
    // onStreamDown(side, 'ended'|'mute') fires so the app can warn the operator and flag
    // an in-progress clinical run — without it a dead camera is silent: the eye just
    // reads "lost" (staleMs) for the rest of the session.
    this.onStreamDown = null;
    this.streamDown = null; // 'ended' | 'mute' | null (cleared on unmute)
  }

  async start() {
    this.status = 'requesting';
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: this.deviceId },
        width: { ideal: this.capW },
        height: { ideal: this.capH },
        frameRate: { ideal: IR.fps },
      },
      audio: false,
    });
    this.video.srcObject = this.stream;
    await this.video.play().catch(() => {});
    if (!this.video.videoWidth) {
      await new Promise((res) => this.video.addEventListener('loadeddata', res, { once: true }));
    }
    this.canvas.width = this.video.videoWidth || this.capW;
    this.canvas.height = this.video.videoHeight || this.capH;
    this.neutral = { x: this.canvas.width / 2, y: this.canvas.height / 2 };
    this.smooth.reset();
    this.recentCenters = [];
    this.rays = [];
    this.eyeCenter = null;
    this.eyeRadius = 0;
    this.eyeModelConf = 0;
    this.eyeModelFrozen = false; // a saved sphere is re-applied via setEyeSphere after start
    this.lastVideoTime = -1;
    this._lastGood = null; // last accepted raw pupil center (#7 temporal jump gate)
    // Report a track that dies or stops delivering mid-session ('ended' does not fire for
    // our own stop() — listeners are removed there anyway to guard teardown races).
    this.streamDown = null;
    this._streamTrack = this.stream.getVideoTracks()[0];
    this._onTrackDown = (ev) => {
      // Guard only our own teardown ('ended' never fires for our stop(), but belt-and-braces
      // against a queued event landing after it). A fault during the tail of start() — e.g.
      // a USB reset while applyCameraControls awaits — must still report: 'ended' fires only
      // once, so swallowing it here would leave the dead camera silent all session.
      if (this.status === 'stopped') return;
      this.streamDown = ev.type;
      if (this.onStreamDown) this.onStreamDown(this.side, ev.type);
    };
    this._onTrackUp = () => { this.streamDown = null; }; // transient mute recovered
    this._streamTrack.addEventListener('ended', this._onTrackDown);
    this._streamTrack.addEventListener('mute', this._onTrackDown);
    this._streamTrack.addEventListener('unmute', this._onTrackUp);
    // Tame the IR sensor (exposure/gain/brightness) if tuned values are configured.
    await applyCameraControls(this._streamTrack, IR.cameraControls);
    // #5 exposure auto-lock init: freeze the sensor once the pupil is reliably detected (below).
    // Skipped if manual exposure is already configured (hand-tuned) or the lock is disabled.
    const el = IR.exposureLock || {};
    this.exposureLocked = false;
    this._goodFrames = 0;
    this._shouldAutoLock = !!el.enabled && (IR.cameraControls || {}).exposureMode !== 'manual';
    this._autoLockAfter = el.settleFrames ?? 30;
    this.status = 'running';
  }

  /** Process the current frame if it is new; store the latest pupil result. */
  tick(now) {
    const v = this.video;
    if (!v || v.readyState < 2) return;
    if (v.currentTime === this.lastVideoTime) return;
    this.lastVideoTime = v.currentTime;
    const w = this.canvas.width;
    const h = this.canvas.height;
    // Draw with the configured flip so detection (and the pupil coords / u,v) come
    // out in the corrected, upright orientation regardless of how the camera is mounted.
    if (this.flipH || this.flipV) {
      this.ctx.save();
      this.ctx.translate(this.flipH ? w : 0, this.flipV ? h : 0);
      this.ctx.scale(this.flipH ? -1 : 1, this.flipV ? -1 : 1);
      this.ctx.drawImage(v, 0, 0, w, h);
      this.ctx.restore();
    } else {
      this.ctx.drawImage(v, 0, 0, w, h);
    }
    let img;
    try {
      img = this.ctx.getImageData(0, 0, w, h);
    } catch (e) {
      return; // transient draw/readback hiccup; keep the previous result
    }
    const p = detectPupil(img, this.detector);
    // #7 occlusion gate: drop blown-out / non-elliptical / blink-spike detections BEFORE they
    // reach gaze or calibration. Dropped → found:false → the eye reads not-found for that frame
    // (the gaze stabilizer's coastMs bridges the gap). Runs on the RAW detection (pre-smooth) so
    // blown-out geometry is caught early.
    const occ = p.found ? occlusionVerdict(p, IR.occlusion, this._lastGood, now) : { drop: true };
    if (p.found && !occ.drop) {
      const sc = this.smooth.filter({ x: p.cx, y: p.cy }, now); // smooth the center
      const cx = sc.x;
      const cy = sc.y;
      const u = (IR.gain * (cx - this.neutral.x)) / (w / 2);
      const vv = (IR.gain * (cy - this.neutral.y)) / (h / 2);
      // Reject implausible detections (latched onto eyelid/lashes/frame edge): low
      // goodness, or a normalized offset outside the plausible eye range.
      const plausible = p.confidence >= IR.minConfidence
        && Math.abs(u) <= IR.maxOffset && Math.abs(vv) <= IR.maxOffset;
      if (plausible) {
        const res = {
          side: this.side, found: true, cx, cy, rawCx: p.cx, rawCy: p.cy, u, v: vv,
          major: p.major, minor: p.minor, angle: p.angle, area: p.area,
          confidence: p.confidence, tMs: now,
          // #2 PCCR spike: raw glint reference (mean of the IR-LED reflections) + count, and the
          // per-frame pupil-minus-glint (PCCR) vector, so the export carries a median PCCR to
          // test offline against the pupil center. glint* are null / pccr* 0 when none found.
          glintX: p.glint ? p.glint.x : null, glintY: p.glint ? p.glint.y : null, glintN: p.glint ? p.glint.n : 0,
          pccrX: p.pccrX ?? null, pccrY: p.pccrY ?? null,
          // Boundary-support diagnostic (log-only; see irPupil.js boundaryBandFrac) — rides
          // the calibration export via EYE_GEOM_KEYS for the offline eyelid-clip A/B.
          boundarySupport: p.boundarySupport ?? null, boundaryN: p.boundaryN ?? 0,
        };
        // Phase 2a: estimate the eyeball center + a self-calibrated u3d/v3d alongside
        // u,v (diagnostics + Live Tracking overlay only until IR.eyeModel.enabled in 2b).
        this._updateEyeModel(res, p, cx, cy);
        this.result = res;
        this._lastGood = { cx: p.cx, cy: p.cy, tMs: now }; // raw center for the #7 jump gate
        // Feed the robust-neutral window (smoothed center, matching what u,v subtracts).
        this.recentCenters.push({ x: cx, y: cy });
        if (this.recentCenters.length > NEUTRAL_SAMPLES) this.recentCenters.shift();
        // #5: once settleFrames plausible pupil detections have ACCUMULATED (cumulative — bad
        // frames don't reset the count), FREEZE the sensor so its auto-exposure stops drifting —
        // removing a real source of run-to-run + within-session pupil-contrast variance.
        if (this._shouldAutoLock && !this.exposureLocked) {
          this._goodFrames++;
          if (this._goodFrames >= this._autoLockAfter) { this.exposureLocked = true; this._lockExposure(); }
        }
      } else {
        this.result = { side: this.side, found: false, tMs: now };
      }
    } else {
      this.result = { side: this.side, found: false, tMs: now };
    }
  }

  /** #5: freeze the IR sensor at its settled auto exposure (see buildExposureLock). Fire-and-forget;
   *  called once after the pupil has been reliably detected, so we lock to a well-exposed eye. */
  async _lockExposure() {
    const track = this.stream && this.stream.getVideoTracks ? this.stream.getVideoTracks()[0] : null;
    if (!track || !track.applyConstraints) return;
    let caps = {}; let settings = {};
    try { caps = track.getCapabilities ? track.getCapabilities() : {}; settings = track.getSettings ? track.getSettings() : {}; } catch (_) { return; }
    const lock = buildExposureLock(settings, caps, (IR.exposureLock || {}).keys);
    if (Object.keys(lock).length) { await applyCameraControls(track, lock); console.log('[IR] exposure locked after settle:', lock); }
  }

  /**
   * Phase 2a 3D eye-model: collect a minor-axis ray from a clearly-elliptical pupil,
   * (re)estimate the projected eyeball center + radius, and attach a self-calibrated
   * u3d/v3d to the result. Diagnostics only here — u,v are unchanged until 2b.
   */
  _updateEyeModel(res, p, cx, cy) {
    if (!this.computeEyeModel) return; // skipped during exercises + nystagmus (output unused there)
    const em = IR.eyeModel;
    if (!em) return;
    // AFFIXED: the sphere is a batch-fit snapshot — no ray collection, no re-solve, no EMA.
    // u3d/v3d become outputs of a FIXED model (what the offline stable-geometry win used).
    if (this.eyeModelFrozen) {
      if (this.eyeCenter && this.eyeRadius > 1) {
        res.eyeCx = this.eyeCenter.x;
        res.eyeCy = this.eyeCenter.y;
        res.eyeR = this.eyeRadius;
        res.eyeConf = this.eyeModelConf;
        res.u3d = (cx - this.eyeCenter.x) / this.eyeRadius;
        res.v3d = (cy - this.eyeCenter.y) / this.eyeRadius;
        res.eyeFrozen = 1;
      }
      return;
    }
    const aspect = p.major / (p.minor || 1e-6);
    // A near-circular pupil's orientation is meaningless, so only an elliptical pupil
    // contributes a ray. The ray runs along the MINOR axis (= angle + 90°), which
    // points toward the projected eyeball center; weight by ellipticity.
    if (p.confidence >= em.minConfidence && aspect >= em.minAspect) {
      const a = p.angle + Math.PI / 2;
      this.rays.push({ px: cx, py: cy, dx: Math.cos(a), dy: Math.sin(a), w: 1 - 1 / aspect });
      if (this.rays.length > em.maxRays) this.rays.shift();
    }
    if (this.rays.length < em.minRays) { this.eyeModelConf = 0; return; }
    const est = estimateEyeCenter(this.rays);
    if (!est || est.conditioning < em.minConditioning) { this.eyeModelConf = 0; return; }
    // The eyeball center is near-stationary on the headset — smooth heavily.
    if (!this.eyeCenter) this.eyeCenter = { x: est.cx, y: est.cy };
    else {
      this.eyeCenter.x += em.centerEmaAlpha * (est.cx - this.eyeCenter.x);
      this.eyeCenter.y += em.centerEmaAlpha * (est.cy - this.eyeCenter.y);
    }
    // Step 2: gaze-amplitude-INVARIANT geometric radius (EMA-smoothed + clamped), so
    // u3d/v3d = (pupil - center)/eyeR stay bounded to ~[-1,1] instead of dividing by a
    // recent-gaze-amplitude quantity. Keeps the previous radius if no ray qualifies.
    const rNew = geometricRadius(this.rays, this.eyeCenter, em.radiusMinAspect, em.radiusMinRays);
    if (rNew != null) {
      const clamped = Math.max(em.rMinPx, Math.min(em.rMaxPx, rNew));
      this.eyeRadius = this.eyeRadius > 0
        ? this.eyeRadius + em.radiusEmaAlpha * (clamped - this.eyeRadius)
        : clamped;
    }
    // Step 3: discriminative confidence = conditioning (no early saturation) × fit-residual
    // quality, so a well-conditioned but non-intersecting (slip-corrupted) center scores low.
    const condScore = Math.max(0, Math.min(1, (est.conditioning - em.condScoreMin) / em.condScoreSpan));
    const residScore = this.eyeRadius > 0
      ? Math.max(0, Math.min(1, 1 - (est.residual / this.eyeRadius) / em.residualTol))
      : 0;
    this.eyeModelConf = condScore * residScore;
    if (this.eyeRadius > 1) {
      res.eyeCx = this.eyeCenter.x;
      res.eyeCy = this.eyeCenter.y;
      res.eyeR = this.eyeRadius;
      res.eyeConf = this.eyeModelConf;
      res.u3d = (cx - this.eyeCenter.x) / this.eyeRadius;
      res.v3d = (cy - this.eyeCenter.y) / this.eyeRadius;
      // Per-frame diagnostics for the offline validation (exported via EYE_GEOM_KEYS).
      res.eyeCond = est.conditioning;
      res.eyeResid = est.residual;
      res.eyeNRays = this.rays.length;
      res.eyeFrozen = 0;
    }
  }

  /** Affix (freeze) this eye's sphere from the current ray buffer via ONE joint batch fit
   *  (solveAffixedEyeModel — evidence gates included). Returns that result for UI feedback. */
  affixEyeModel() {
    const res = solveAffixedEyeModel(this.rays, IR.eyeModel);
    if (res.ok) {
      this.eyeCenter = { x: res.cx, y: res.cy };
      this.eyeRadius = res.r;
      this.eyeModelConf = res.conf;
      this.eyeModelFrozen = true;
    }
    return res;
  }

  /** Release an affixed sphere: resume adaptive estimation. The ray buffer is FLUSHED so a
   *  re-affix (the re-don workflow) must be earned from fresh post-release evidence — an old
   *  don's retained rays would otherwise re-fit the old geometry and pass every gate. */
  releaseEyeModel() {
    this.eyeModelFrozen = false;
    this.rays = [];
    this.eyeModelConf = 0;
  }

  /** The affixed sphere (for carrying across mode switches within a sitting), or null. */
  getEyeSphere() {
    return this.eyeModelFrozen && this.eyeCenter
      ? { cx: this.eyeCenter.x, cy: this.eyeCenter.y, r: this.eyeRadius, conf: this.eyeModelConf }
      : null;
  }

  /** Re-apply a sphere affixed earlier this sitting (after a camera restart). */
  setEyeSphere(s) {
    if (s && Number.isFinite(s.cx) && Number.isFinite(s.cy) && s.r > 1) {
      this.eyeCenter = { x: s.cx, y: s.cy };
      this.eyeRadius = s.r;
      this.eyeModelConf = s.conf || 0;
      this.eyeModelFrozen = true;
    }
  }

  latest() {
    return this.result;
  }

  /** Capture the neutral ("looking at center") reference from the recent fixation window.
   *  Uses the MEDIAN of the last plausible pupil centers so one noisy/half-blink frame can't
   *  offset the whole session's u,v origin; falls back to the latest found frame if the
   *  window is too short (e.g. neutral captured immediately after acquisition). */
  setNeutral() {
    if (this.recentCenters.length >= 3) {
      this.neutral = {
        x: median(this.recentCenters.map((c) => c.x)),
        y: median(this.recentCenters.map((c) => c.y)),
      };
    } else if (this.result && this.result.found) {
      this.neutral = { x: this.result.cx, y: this.result.cy };
    }
  }

  stop() {
    if (this._streamTrack && this._onTrackDown) {
      this._streamTrack.removeEventListener('ended', this._onTrackDown);
      this._streamTrack.removeEventListener('mute', this._onTrackDown);
      this._streamTrack.removeEventListener('unmute', this._onTrackUp);
    }
    this._streamTrack = null;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.video) this.video.srcObject = null;
    this.status = 'stopped';
  }
}
