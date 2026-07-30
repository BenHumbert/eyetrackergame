/**
 * tracking.js — Webcam capture + MediaPipe FaceLandmarker + eye feature extraction.
 *
 * This is the only module that talks to the camera and the (single) MediaPipe
 * dependency. Everything it produces — landmarks, gaze features, head pose — is
 * computed locally and never leaves the browser.
 *
 * Per frame it emits a FrameData object containing:
 *   - feature : head-pose-robust gaze proxy {u,v,uL,vL,uR,vR,yaw,pitch,roll,open}
 *   - eyes    : iris/pupil + corner/lid pixel positions (for the webcam overlay)
 *   - pose    : head pose proxy + face-box center/scale (for drift detection)
 *   - blink / faceFound / ok / confidence flags
 */

import { mediapipePaths, LM, GAZE_BLENDSHAPES, TRACKING } from './config.js';

function distN(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// ---------------------------------------------------------------------------
// Feature extraction from a 478-landmark array (normalized 0..1 coords)
// ---------------------------------------------------------------------------
function eyeFrame(lm, eye, irisCenter) {
  const outer = lm[eye.outer];
  const inner = lm[eye.inner];
  const top = lm[eye.top];
  const bottom = lm[eye.bottom];
  const iris = lm[irisCenter];

  // Eye-width vector sets local scale + in-plane orientation (cancels head roll).
  const wx = outer.x - inner.x;
  const wy = outer.y - inner.y;
  const W2 = wx * wx + wy * wy || 1e-9;
  // Orient the eye axis CONSISTENTLY for both eyes (+x in image space). The raw
  // outer→inner vector points in OPPOSITE image directions for the two eyes (mesh
  // topology: 33→133 vs 263→362), which sign-FLIPPED uL/uR (and vL/vR) between eyes —
  // the two-eye average then CANCELLED the gaze signal and the disagreement gate
  // flip-flopped between eyes off-center. Sign-normalizing the axis fixes both.
  // RGB-mode models fit before this fix are rejected on load (gaze.js eyeFrameRev);
  // IR mode is untouched (its u,v come from the IR pupil pipeline, not this frame).
  const s = wx < 0 ? -1 : 1;

  // Eye center = midpoint of the two corners (cancels image-plane translation).
  const cx = (outer.x + inner.x) / 2;
  const cy = (outer.y + inner.y) / 2;
  const dx = iris.x - cx;
  const dy = iris.y - cy;

  // Project iris offset onto the eye frame; divide by W² to cancel distance/scale.
  const u = (s * (dx * wx + dy * wy)) / W2; // horizontal gaze proxy
  const v = (s * (dx * -wy + dy * wx)) / W2; // vertical gaze proxy (perp axis)
  const open = (bottom.y - top.y) / Math.sqrt(W2); // palpebral fissure / eye width
  return { u, v, open };
}

function headPose(lm) {
  const leftOuter = lm[LM.leftEye.outer];
  const rightOuter = lm[LM.rightEye.outer];
  const nose = lm[LM.noseTip];
  const chin = lm[LM.chin];
  const cheekR = lm[234];
  const cheekL = lm[454];
  const innerL = lm[LM.leftEye.inner];
  const innerR = lm[LM.rightEye.inner];

  const roll = Math.atan2(rightOuter.y - leftOuter.y, rightOuter.x - leftOuter.x);
  const faceWidth = distN(cheekR, cheekL) || 1e-6;
  const eyeMid = { x: (innerL.x + innerR.x) / 2, y: (innerL.y + innerR.y) / 2 };
  const faceHeight = distN(eyeMid, chin) || 1e-6;

  // Yaw proxy: nose closer to one cheek than the other when the head turns.
  const yaw = (distN(nose, cheekL) - distN(nose, cheekR)) / faceWidth;
  // Pitch proxy: nose's vertical offset below the eye line, scaled by face height.
  const pitch = (nose.y - eyeMid.y) / faceHeight;

  // Face box (a few extent landmarks) for distance + drift detection.
  const top = lm[10].y; // forehead
  const left = cheekR.x;
  const right = cheekL.x;
  const faceBox = {
    x: Math.min(left, right),
    y: top,
    w: Math.abs(right - left),
    h: chin.y - top,
  };
  return {
    yaw,
    pitch,
    roll,
    faceScale: faceWidth,
    cx: faceBox.x + faceBox.w / 2,
    cy: faceBox.y + faceBox.h / 2,
    faceBox,
  };
}

/**
 * Real 3D head pose from MediaPipe's facial transformation matrix (P = [R|t],
 * canonical face -> camera space). Returns metric Euler angles + translation.
 * data is the flat 4x4 (column-major). We use this for the gaze features instead
 * of the crude 2D landmark proxies, which is the key to tolerating head movement.
 *
 * Note: only the *consistency* of these values matters for the regression — they
 * are used as features, not for geometric ray-casting — so the exact Euler
 * convention isn't critical.
 */
export function headPose3D(data) {
  // Column-major 4x4: column c, row r => data[c*4 + r].
  const R = [
    [data[0], data[4], data[8]],
    [data[1], data[5], data[9]],
    [data[2], data[6], data[10]],
  ];
  const tx = data[12];
  const ty = data[13];
  const tz = data[14];
  const sy = Math.hypot(R[0][0], R[1][0]);
  let pitch;
  let yaw;
  let roll;
  if (sy > 1e-6) {
    pitch = Math.atan2(R[2][1], R[2][2]);
    yaw = Math.atan2(-R[2][0], sy);
    roll = Math.atan2(R[1][0], R[0][0]);
  } else {
    pitch = Math.atan2(-R[1][2], R[1][1]);
    yaw = Math.atan2(-R[2][0], sy);
    roll = 0;
  }
  return { yaw, pitch, roll, tx, ty, tz };
}

function blendshapeBlink(categories) {
  if (!categories) return 0;
  const get = (name) => categories.find((c) => c.categoryName === name)?.score ?? 0;
  return (get(GAZE_BLENDSHAPES.blinkLeft) + get(GAZE_BLENDSHAPES.blinkRight)) / 2;
}

/**
 * Combine the two eyes' gaze proxies with a disagreement guard: if the eyes
 * disagree too much (glasses glare, partial occlusion, or one IR pupil lost),
 * trust the eye with the larger openness/confidence; otherwise average them.
 * Shared by the RGB feature extractor (extractFrame) and the IR fusion layer.
 */
export function mergeEyes(L, R) {
  // Gate BOTH axes: vertical is the noisier one (an eyelid/lash-dragged pupil shifts v
  // while u stays fine), and an unchecked bad v used to pass straight into the average.
  if (Math.abs(L.u - R.u) > TRACKING.eyeDisagreeMax || Math.abs(L.v - R.v) > TRACKING.eyeDisagreeMax) {
    const useL = (L.open ?? 1) >= (R.open ?? 1);
    return { u: useL ? L.u : R.u, v: useL ? L.v : R.v, reliable: false };
  }
  return { u: (L.u + R.u) / 2, v: (L.v + R.v) / 2, reliable: true };
}

/** Extract the full FrameData from a MediaPipe result. */
export function extractFrame(result, videoW, videoH, tMs) {
  const frame = {
    tMs,
    faceFound: false,
    ok: false,
    blink: false,
    feature: null,
    pose: null,
    eyes: null,
    faceBox: null,
    videoW,
    videoH,
    confidence: 0,
    flipH: false, // set by Tracker._tick from the camera's configured flip
    flipV: false,
  };
  if (!result.faceLandmarks || result.faceLandmarks.length === 0) return frame;

  const lm = result.faceLandmarks[0];
  frame.faceFound = true;

  const L = eyeFrame(lm, LM.leftEye, LM.leftIris.center);
  const R = eyeFrame(lm, LM.rightEye, LM.rightIris.center);
  const pose = headPose(lm);
  // Prefer MediaPipe's real 3D head pose (R|t) when available — this is what lets
  // the gaze model correct for head turns AND distance changes.
  const mtx = result.facialTransformationMatrixes && result.facialTransformationMatrixes[0];
  if (mtx && mtx.data && mtx.data.length >= 16) {
    const p3 = headPose3D(mtx.data);
    pose.yaw = p3.yaw;
    pose.pitch = p3.pitch;
    pose.roll = p3.roll;
    pose.tx = p3.tx;
    pose.ty = p3.ty;
    pose.tz = p3.tz;
    pose.dist = p3.tz; // metric depth
    pose.matrix = mtx.data; // raw column-major 4x4 (R|t) for the 3D Gaze Studio's geometry
    pose.source = 'matrix';
  } else {
    pose.dist = 1 / (pose.faceScale || 1e-3); // proxy: bigger face = closer
    pose.source = 'proxy';
  }
  frame.pose = pose;
  frame.faceBox = pose.faceBox;

  // Blink / closed-eye gate.
  const bsBlink = blendshapeBlink(result.faceBlendshapes?.[0]?.categories);
  const blink = L.open < TRACKING.minOpenness || R.open < TRACKING.minOpenness || bsBlink > 0.6;
  frame.blink = blink;

  // Eye-disagreement guard (glasses glare, partial occlusion): drop the bad eye.
  const merged = mergeEyes(L, R);
  const u = merged.u;
  const v = merged.v;
  const eyesReliable = merged.reliable;

  frame.feature = {
    u,
    v,
    uL: L.u,
    vL: L.v,
    uR: R.u,
    vR: R.v,
    open: (L.open + R.open) / 2,
    openL: L.open,
    openR: R.open,
    yaw: pose.yaw,
    pitch: pose.pitch,
    roll: pose.roll,
    dist: pose.dist,
    tx: pose.tx || 0, // head lateral position (free-space x), matrix mode only
    ty: pose.ty || 0, // head lateral position (free-space y)
  };

  // Pixel positions for the webcam overlay.
  const px = (i) => ({ x: lm[i].x * videoW, y: lm[i].y * videoH });
  frame.eyes = {
    left: {
      iris: px(LM.leftIris.center),
      ring: LM.leftIris.ring.map(px),
      outer: px(LM.leftEye.outer),
      inner: px(LM.leftEye.inner),
      top: px(LM.leftEye.top),
      bottom: px(LM.leftEye.bottom),
    },
    right: {
      iris: px(LM.rightIris.center),
      ring: LM.rightIris.ring.map(px),
      outer: px(LM.rightEye.outer),
      inner: px(LM.rightEye.inner),
      top: px(LM.rightEye.top),
      bottom: px(LM.rightEye.bottom),
    },
  };

  frame.ok = !blink;
  frame.confidence = blink ? 0.3 : eyesReliable ? 1.0 : 0.6;
  return frame;
}

/** Detect whether the head has drifted too far from the calibration baseline. */
export function poseDrift(baseline, pose) {
  if (!baseline || !pose) return { drifted: false, reason: null };
  const scaleRatio = Math.abs(pose.faceScale - baseline.faceScale) / (baseline.faceScale || 1);
  const centerDx = Math.abs(pose.cx - baseline.cx);
  const centerDy = Math.abs(pose.cy - baseline.cy);
  const rollDelta = Math.abs(pose.roll - baseline.roll);
  if (scaleRatio > TRACKING.headBoxScaleTol)
    return { drifted: true, reason: 'distance' };
  if (centerDx > TRACKING.headBoxCenterTol || centerDy > TRACKING.headBoxCenterTol)
    return { drifted: true, reason: 'position' };
  if (rollDelta > TRACKING.headRollTol) return { drifted: true, reason: 'tilt' };
  return { drifted: false, reason: null };
}

// ---------------------------------------------------------------------------
// Tracker — owns the camera, the model, and the per-frame loop.
// ---------------------------------------------------------------------------
export class Tracker {
  constructor() {
    this.faceLandmarker = null;
    this.video = null;
    this.stream = null;
    this.running = false;
    this.lastVideoTime = -1;
    this.onFrame = null;
    this._raf = null;
    this.lastFrame = null;
    this.status = 'idle';
    this.flipH = false; // mirror the input before detection (camera mounted mirrored)
    this.flipV = false; // flip vertically (camera mounted upside down)
    this._proc = null; // offscreen canvas used to feed flipped frames to MediaPipe
  }

  /** Load the MediaPipe FaceLandmarker model. Returns once ready. */
  async init() {
    if (this.faceLandmarker) return;
    this.status = 'loading-model';
    const paths = mediapipePaths();
    const vision = await import(/* @vite-ignore */ paths.bundle);
    const { FilesetResolver, FaceLandmarker } = vision;
    const fileset = await FilesetResolver.forVisionTasks(paths.wasm);
    this.faceLandmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: paths.model, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true, // real 3D head pose (R|t)
      minFaceDetectionConfidence: TRACKING.minConfidence,
      minFacePresenceConfidence: TRACKING.minConfidence,
      minTrackingConfidence: TRACKING.minConfidence,
    });
    this.status = 'model-ready';
  }

  /**
   * Request the webcam and bind it to a <video> element.
   * @param videoEl   the <video> to attach the stream to
   * @param deviceId  optional exact camera to open (the assigned face cam in IR mode)
   */
  async startCamera(videoEl, deviceId = null, flip = {}) {
    this.video = videoEl;
    this.flipH = !!flip.flipH;
    this.flipV = !!flip.flipV;
    this.status = 'requesting-camera';
    const video = deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
      : { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } };
    this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    videoEl.srcObject = this.stream;
    await videoEl.play();
    // Wait for real dimensions.
    if (!videoEl.videoWidth) {
      await new Promise((res) => videoEl.addEventListener('loadeddata', res, { once: true }));
    }
    this.lastVideoTime = -1; // force the next frame to be processed after a re-acquire
    this.status = 'camera-ready';
  }

  /**
   * Begin the detection loop. onFrame(frameData) is called on each new frame.
   * Pass { emit:false } to keep the loop running (so lastFrame stays fresh for a
   * fusion layer that samples it) without invoking onFrame itself.
   */
  start(onFrame, { emit = true } = {}) {
    this.onFrame = emit ? onFrame : null;
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      this._tick();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  _tick() {
    const v = this.video;
    if (!this.faceLandmarker || !v || v.readyState < 2) return;
    if (v.currentTime === this.lastVideoTime) return;
    this.lastVideoTime = v.currentTime;
    const tMs = performance.now();
    // If the camera is mounted flipped, feed MediaPipe a corrected (flipped) frame
    // so it still detects the face; otherwise pass the video directly.
    let src = v;
    if ((this.flipH || this.flipV) && v.videoWidth) {
      if (!this._proc) { this._proc = document.createElement('canvas'); this._procCtx = this._proc.getContext('2d'); }
      const pw = v.videoWidth;
      const ph = v.videoHeight;
      if (this._proc.width !== pw) this._proc.width = pw;
      if (this._proc.height !== ph) this._proc.height = ph;
      const c = this._procCtx;
      c.save();
      c.translate(this.flipH ? pw : 0, this.flipV ? ph : 0);
      c.scale(this.flipH ? -1 : 1, this.flipV ? -1 : 1);
      c.drawImage(v, 0, 0, pw, ph);
      c.restore();
      src = this._proc;
    }
    let result;
    try {
      result = this.faceLandmarker.detectForVideo(src, tMs);
    } catch (e) {
      return; // transient GPU/context hiccup; skip this frame
    }
    const frame = extractFrame(result, v.videoWidth, v.videoHeight, tMs);
    frame.flipH = this.flipH;
    frame.flipV = this.flipV;
    this.lastFrame = frame;
    if (this.onFrame) this.onFrame(frame);
  }

  /** Pause the detection loop without releasing the camera. */
  pauseLoop() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
  }

  /** Fully release the camera + loop. */
  stop() {
    this.pauseLoop();
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.video) this.video.srcObject = null;
    this.status = 'stopped';
  }
}
