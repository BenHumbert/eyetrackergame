/**
 * exercises/base.js — Shared lifecycle for every exercise.
 *
 * The play screen drives an exercise like this:
 *   ex.begin(now)                       // build the schedule
 *   // on each NEW webcam frame:
 *   ex.recordFrame(frame, gazePoint, now)   // logs one sample, advances trials
 *   // on each animation frame:
 *   ex.render(ctx, now)                 // draws target + gaze + overlay
 *   if (ex.isDone(now)) { data = ex.finish() }  // -> scoring
 *
 * Pausing (head drift / face lost) freezes the schedule clock and stops logging,
 * which naturally creates a gap the scorer splits on — no bad samples get in.
 *
 * Coordinate space is window CSS pixels, the same space the gaze model predicts
 * in and that calibration used, so gaze and target are directly comparable.
 */

export const SAMPLE_FIELDS = [
  // ts is absolute performance.now() (full precision in-memory); tRel is ms from
  // session start — small enough to keep ~0.004ms precision when stored as Float32,
  // which the velocity/frequency post-processing metrics depend on.
  'ts', 'tRel', 'gazeX', 'gazeY', 'targetX', 'targetY',
  'irisLX', 'irisLY', 'irisRX', 'irisRY',
  'targetDistCm', 'confidence', 'trackingLost',
  // Per-eye IR pupil (head-mounted cameras). 0 in RGB-only mode. Pupil center is in
  // IR-camera pixels; axes in px; angle in degrees; conf 0..100. These feed the
  // future diagnostics metrics (vergence, BCEA, pupillometry, asymmetry).
  'pupLX', 'pupLY', 'pupRX', 'pupRY',
  'axMajL', 'axMinL', 'axMajR', 'axMinR',
  'angL', 'angR', 'areaL', 'areaR', 'confL', 'confR',
  // RGB head pose in degrees (matrix mode) for post-processing.
  'hYaw', 'hPitch', 'hRoll', 'hDist',
];

const RAD2DEG = 180 / Math.PI;

export class Exercise {
  constructor({ engine, variant, sprite, geom, difficulty, settings, viewport }) {
    this.engine = engine;
    this.variant = variant;
    this.sprite = sprite;
    this.geom = geom;
    this.difficulty = difficulty;
    this.settings = settings;
    this.W = viewport.w;
    this.H = viewport.h;
    this.cx = viewport.w / 2;
    this.cy = viewport.h / 2;

    this.samples = [];
    this.trials = [];
    this.startMs = null;
    this.totalMs = 0;
    this.paused = false;
    this.pausedMs = 0;
    this._pauseStart = null;
    this.message = null; // overlay coaching text (e.g. "Re-center")
    this.lastGaze = null;
    this.lastFrame = null;
  }

  begin(tMs) {
    this.startMs = tMs;
    this._buildSchedule();
  }

  /** Elapsed exercise time excluding paused intervals. */
  elapsed(tMs) {
    if (this.startMs == null) return 0;
    const extraPause = this.paused && this._pauseStart != null ? tMs - this._pauseStart : 0;
    return Math.max(0, tMs - this.startMs - this.pausedMs - extraPause);
  }

  progress(tMs) {
    return this.totalMs ? Math.min(1, this.elapsed(tMs) / this.totalMs) : 0;
  }

  pause(tMs, message) {
    if (!this.paused) {
      this.paused = true;
      this._pauseStart = tMs;
    }
    if (message !== undefined) this.message = message;
  }

  resume(tMs) {
    if (this.paused) {
      this.pausedMs += tMs - this._pauseStart;
      this.paused = false;
      this._pauseStart = null;
      this.message = null;
    }
  }

  isDone(tMs) {
    return this.startMs != null && this.elapsed(tMs) >= this.totalMs;
  }

  /** Append one data sample for the current frame. */
  pushSample(frame, gaze, tMs, target, distCm = 0) {
    const eyes = frame && frame.eyes;
    const valid = !!(frame && frame.faceFound && !frame.blink && gaze);
    const ir = frame && frame.ir;
    const irL = ir && ir.left;
    const irR = ir && ir.right;
    const okL = !!(irL && irL.found);
    const okR = !!(irR && irR.found);
    const pose = frame && frame.pose;
    const poseMtx = pose && pose.source === 'matrix';
    this.samples.push({
      ts: tMs,
      tRel: this.startMs != null ? +(tMs - this.startMs).toFixed(3) : 0,
      gazeX: gaze ? gaze.x : 0,
      gazeY: gaze ? gaze.y : 0,
      targetX: target ? target.x : 0,
      targetY: target ? target.y : 0,
      irisLX: eyes ? eyes.left.iris.x : 0,
      irisLY: eyes ? eyes.left.iris.y : 0,
      irisRX: eyes ? eyes.right.iris.x : 0,
      irisRY: eyes ? eyes.right.iris.y : 0,
      targetDistCm: distCm,
      confidence: Math.round((frame ? frame.confidence : 0) * 100),
      trackingLost: valid ? 0 : 1,
      // Per-eye IR pupil (0 when not in IR mode / pupil not found).
      pupLX: okL ? irL.cx : 0,
      pupLY: okL ? irL.cy : 0,
      pupRX: okR ? irR.cx : 0,
      pupRY: okR ? irR.cy : 0,
      axMajL: okL ? irL.major : 0,
      axMinL: okL ? irL.minor : 0,
      axMajR: okR ? irR.major : 0,
      axMinR: okR ? irR.minor : 0,
      angL: okL ? irL.angle * RAD2DEG : 0,
      angR: okR ? irR.angle * RAD2DEG : 0,
      areaL: okL ? irL.area : 0,
      areaR: okR ? irR.area : 0,
      confL: okL ? Math.round((irL.confidence || 0) * 100) : 0,
      confR: okR ? Math.round((irR.confidence || 0) * 100) : 0,
      // RGB head pose in degrees (only when MediaPipe's 3D matrix is available).
      hYaw: poseMtx ? pose.yaw * RAD2DEG : 0,
      hPitch: poseMtx ? pose.pitch * RAD2DEG : 0,
      hRoll: poseMtx ? pose.roll * RAD2DEG : 0,
      hDist: pose && Number.isFinite(pose.dist) ? pose.dist : 0,
    });
  }

  finish() {
    return {
      engine: this.engine,
      variant: this.variant,
      samples: this.samples,
      trials: this.trials,
      settings: { ...this.settings, variant: this.variant, difficulty: this.difficulty },
    };
  }

  // Subclasses override:
  _buildSchedule() {}
  recordFrame(/* frame, gaze, tMs */) {}
  render(/* ctx, tMs */) {}
}

/** Deterministic pseudo-random in [0,1) from an integer seed (for repeatable jitter). */
export function seeded(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}
