/**
 * fusion.js — Combines the RGB face camera (head pose) with the two IR eye
 * cameras (per-eye pupil) into a single `frame` of the SAME shape the rest of the
 * app already consumes, so calibration, the GazeModel, exercises and scoring all
 * run unchanged.
 *
 * Roles (per the owner's design):
 *   - RGB webcam  → primary FACE/HEAD tracker (yaw/pitch/roll + distance).
 *   - dual IR cams → primary IRIS/EYE tracker (the gaze signal u,v,uL/R,vL/R).
 *
 * Key decisions:
 *   - frame.feature's eye signal comes from the IR pupils; the head-pose terms
 *     come from the RGB MediaPipe pose. The GazeModel then learns eye-in-head +
 *     head-pose → screen during the existing calibration.
 *   - frame.eyes and frame.pose are copied from the RGB frame, so convergence
 *     (pencil pushups) and the webcam overlay keep working in one shared frame.
 *   - A single master rAF loop samples the latest of each async source; the RGB
 *     Tracker runs with { emit:false } so its lastFrame stays fresh without it
 *     driving onFrame directly.
 */

import { mergeEyes } from './tracking.js';
import { IR } from './config.js';
import { IrEyeTracker } from './irTracking.js';

export class Fusion {
  /**
   * @param tracker      the shared RGB Tracker (owns MediaPipe + the face cam)
   * @param rigResolved  { face, left, right } resolved deviceIds (see resolveRig)
   */
  constructor(tracker, rigResolved) {
    this.tracker = tracker;
    this.rig = rigResolved;
    this.left = new IrEyeTracker('left', rigResolved.left.deviceId, rigResolved.left.flipH, rigResolved.left.flipV);
    this.right = new IrEyeTracker('right', rigResolved.right.deviceId, rigResolved.right.flipH, rigResolved.right.flipV);
    this.onFrame = null;
    this.running = false;
    this._raf = null;
    // Surface a mid-session IR camera death/silence to the app (banner + run flagging).
    this.onStreamDown = null;
    this.left.onStreamDown = (side, kind) => { if (this.onStreamDown) this.onStreamDown(side, kind); };
    this.right.onStreamDown = (side, kind) => { if (this.onStreamDown) this.onStreamDown(side, kind); };
  }

  async init(faceVideoEl) {
    if (!this.tracker.faceLandmarker) await this.tracker.init();
    if (!this.tracker.stream) {
      await this.tracker.startCamera(faceVideoEl, this.rig.face.deviceId, { flipH: this.rig.face.flipH, flipV: this.rig.face.flipV });
    }
    await this.left.start();
    await this.right.start();
  }

  start(onFrame) {
    this.onFrame = onFrame;
    this.running = true;
    // RGB Tracker keeps its own loop running (lastFrame stays fresh) but does NOT
    // emit — the master loop below is the single source of fused frames.
    this.tracker.start(() => {}, { emit: false });
    this._lastEmit = { rgb: null, left: null, right: null }; // source refs at the last emit (dedupe)
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      this.left.tick(now);
      this.right.tick(now);
      const rgb = this.tracker.lastFrame;
      const eL = this.left.latest();
      const eR = this.right.latest();
      // The master loop runs at the DISPLAY rate (~60Hz+) but the RGB + IR cameras each
      // deliver ~30fps and only replace their latest-result OBJECT when a new camera frame
      // is processed. Emit a fused frame only when at least one source advanced since the
      // last emit — otherwise we'd re-run predict/stabilize/record on identical data (~2x
      // waste) and log duplicate samples. Staleness is still recomputed against `now` on
      // every emit, and the RGB cam advancing ~30fps keeps emits flowing (so a briefly-lost
      // IR pupil, or the face leaving frame, is still delivered promptly).
      if (rgb !== this._lastEmit.rgb || eL !== this._lastEmit.left || eR !== this._lastEmit.right) {
        this._lastEmit = { rgb, left: eL, right: eR };
        const frame = this._assemble(rgb, eL, eR, now);
        if (this.onFrame && frame) this.onFrame(frame);
      }
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  /** Capture both eyes' current pupil as the neutral reference (calibration start). */
  setNeutral() {
    this.left.setNeutral();
    this.right.setNeutral();
  }

  /** The per-eye neutral, to persist with the calibration model. */
  getNeutral() {
    return { left: { ...this.left.neutral }, right: { ...this.right.neutral } };
  }

  /** Restore a persisted neutral so later sessions match the calibration baseline. */
  setNeutralValues(n) {
    if (n && n.left) this.left.neutral = { x: n.left.x, y: n.left.y };
    if (n && n.right) this.right.neutral = { x: n.right.x, y: n.right.y };
  }

  /** Toggle the per-eye 3D eye-model diagnostics on both IR trackers (E2). Its output is
   *  used only by Live Tracking's overlay + the calibration dataset export, so main leaves it
   *  ON for those and turns it OFF for exercises + nystagmus to skip the idle per-frame solve. */
  setEyeModel(on) {
    this.left.computeEyeModel = on;
    this.right.computeEyeModel = on;
  }

  /** Affix (freeze) both eye spheres via a joint batch fit; per-eye result for UI feedback. */
  affixEyeModel() { return { left: this.left.affixEyeModel(), right: this.right.affixEyeModel() }; }

  /** Release both affixed spheres (resume adaptive estimation). */
  releaseEyeModel() { this.left.releaseEyeModel(); this.right.releaseEyeModel(); }

  /** Affixed spheres for carrying across mode switches within a sitting (null if none). */
  getEyeSphere() {
    const left = this.left.getEyeSphere();
    const right = this.right.getEyeSphere();
    return left || right ? { left, right } : null;
  }

  /** Re-apply spheres affixed earlier this sitting (after the per-mode camera restart). */
  setEyeSphereValues(s) {
    if (s && s.left) this.left.setEyeSphere(s.left);
    if (s && s.right) this.right.setEyeSphere(s.right);
  }

  _fresh(eye, now) {
    return !!(eye && eye.found && now - eye.tMs <= IR.staleMs);
  }

  _assemble(rgb, eL, eR, now) {
    const freshL = this._fresh(eL, now);
    const freshR = this._fresh(eR, now);
    const frame = {
      tMs: now,
      faceFound: false,
      ok: false,
      blink: false,
      feature: null,
      pose: null,
      eyes: null,
      faceBox: null,
      videoW: rgb ? rgb.videoW : 0,
      videoH: rgb ? rgb.videoH : 0,
      flipH: rgb ? rgb.flipH : false, // face-cam flip, for the webcam overlay
      flipV: rgb ? rgb.flipV : false,
      confidence: 0,
      ir: { left: eL, right: eR },
    };

    // Head pose from RGB is required to map eye-in-head onto the screen.
    if (!rgb || !rgb.faceFound || !rgb.pose) {
      frame.blink = !(freshL || freshR);
      return frame; // upstream pauses on !faceFound
    }
    frame.faceFound = true;
    frame.pose = rgb.pose;
    frame.faceBox = rgb.faceBox;
    frame.eyes = rgb.eyes; // RGB-sourced (keeps convergence + overlay working)

    if (!freshL && !freshR) {
      // Both IR pupils lost. Distinguish a real BLINK (eyelid down — the RGB face cam sees
      // it) from the eye simply being OPEN but the pupil out of view (looking far up/down):
      // blink → the gaze stabilizer HOLDS; pupil-lost-but-open → it COASTS (predicts forward).
      frame.blink = !!rgb.blink;
      return frame; // feature stays null / ok false either way
    }

    const L = freshL ? { u: eL.u, v: eL.v, open: eL.confidence } : null;
    const R = freshR ? { u: eR.u, v: eR.v, open: eR.confidence } : null;
    let u;
    let v;
    let reliable;
    if (L && R) {
      const m = mergeEyes(L, R);
      u = m.u; v = m.v; reliable = m.reliable;
    } else {
      const e = L || R;
      u = e.u; v = e.v; reliable = false;
    }
    frame.feature = {
      u, v,
      uL: freshL ? eL.u : u, vL: freshL ? eL.v : v,
      uR: freshR ? eR.u : u, vR: freshR ? eR.v : v,
      yaw: rgb.pose.yaw, pitch: rgb.pose.pitch, roll: rgb.pose.roll, dist: rgb.pose.dist,
      tx: rgb.pose.tx || 0, ty: rgb.pose.ty || 0, // head free-space position (RGB)
      open: 1, openL: freshL ? 1 : 0, openR: freshR ? 1 : 0,
    };
    frame.ok = true;
    frame.confidence = freshL && freshR ? (reliable ? 1.0 : 0.6) : 0.6;
    // The RGB face cam sees the eyelid: if it says the eye is closing, don't trust a
    // partly-occluded IR pupil (a half-blink often yields a garbage pupil that would
    // otherwise fling the gaze). Gate it as a blink so the stabilizer holds.
    if (rgb.blink) { frame.blink = true; frame.ok = false; frame.feature = null; }
    return frame;
  }

  stop() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
    this.left.stop();
    this.right.stop();
    if (this.tracker.stream) this.tracker.stop();
  }
}
