/**
 * config.js — Central configuration for EyeScore Games.
 *
 * Everything that another module might want to tune lives here: where to load
 * the (single) MediaPipe dependency from, the face/iris landmark indices, the
 * tracking thresholds, the calibration grid, the clinical scoring anchors, and
 * the per-exercise defaults.
 *
 * No other module hard-codes a magic number that belongs here.
 */

// ---------------------------------------------------------------------------
// MediaPipe dependency — the ONE third-party runtime library.
// ---------------------------------------------------------------------------
// 'local' = load the vendored copy under /vendor/mediapipe (run vendor-deps.ps1
//           first; this is the privacy-first, fully-offline, zero-network mode).
// 'cdn'   = load Google's official package from jsDelivr (convenient for a first
//           run; still processes everything locally — only the library/model
//           files are downloaded, never any webcam or user data).
//
// The vendor-deps.ps1 script flips this to 'local' automatically once the files
// are downloaded and virus-scanned.
export const MEDIAPIPE_SOURCE = 'cdn'; // ⚠️ supply-chain: loads from the CDN until you run vendor-deps.ps1 (which vendors + Defender-scans + flips this to 'local'). vendor/ is currently absent.

// Pinned exact version — never use @latest (breaks reproducibility + vendoring).
export const MEDIAPIPE_VERSION = '0.10.35';

const CDN_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`;
const LOCAL_BASE = './vendor/mediapipe';

export const MEDIAPIPE_PATHS = {
  cdn: {
    bundle: `${CDN_BASE}/vision_bundle.mjs`,
    wasm: `${CDN_BASE}/wasm`,
    model:
      'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  },
  local: {
    bundle: `${LOCAL_BASE}/vision_bundle.mjs`,
    wasm: `${LOCAL_BASE}/wasm`,
    model: `${LOCAL_BASE}/face_landmarker.task`,
  },
};

export function mediapipePaths() {
  return MEDIAPIPE_SOURCE === 'local' ? MEDIAPIPE_PATHS.local : MEDIAPIPE_PATHS.cdn;
}

// ---------------------------------------------------------------------------
// Face / iris landmark indices (MediaPipe FaceLandmarker, refined iris = 478 pts)
// NOTE: MediaPipe names eyes in the FACE's anatomical frame, so the model's
// "left" is the subject's left eye (visually on the right of an un-mirrored feed).
// ---------------------------------------------------------------------------
export const LM = {
  // Iris: center + 4 ring points per eye.
  leftIris: { center: 468, ring: [469, 470, 471, 472] },
  rightIris: { center: 473, ring: [474, 475, 476, 477] },

  // Per-eye corners and lid extremes used for eye-frame normalization + EAR.
  leftEye: { outer: 33, inner: 133, top: 159, bottom: 145 },
  rightEye: { outer: 263, inner: 362, top: 386, bottom: 374 },

  // Stable points for a rough head-pose estimate.
  noseTip: 1,
  chin: 152,
};

// Eye-blendshape category names (ARKit-style). Only the blink scores are consumed
// (tracking.js blendshapeBlink → the blink gate). The per-direction look* categories that
// once lived here were never wired into any gaze cross-check, so they were removed as dead.
export const GAZE_BLENDSHAPES = {
  blinkLeft: 'eyeBlinkLeft',
  blinkRight: 'eyeBlinkRight',
};

// ---------------------------------------------------------------------------
// Tracking thresholds
// ---------------------------------------------------------------------------
export const TRACKING = {
  minOpenness: 0.15, // eye-openness ratio below which we treat the frame as a blink
  minConfidence: 0.5, // detection confidence gate
  eyeDisagreeMax: 0.12, // |uL-uR| OR |vL-vR| above this => one eye is unreliable, use the other (v is the eyelid-noise axis)
  // Head-pose drift tolerances from the calibration baseline (pause + re-center).
  // Relaxed so moderate head TURNS don't pause play — the model now learns to
  // correct head pose via the head-freedom calibration pass. We still pause on big
  // DISTANCE changes (scale), which the model can't correct for.
  headDriftYawDeg: 12,
  headDriftPitchDeg: 12,
  // The 3D head-pose model now corrects for head turns AND distance, so these are
  // generous — we only pause on EXTREME movement (face nearly leaving the frame).
  headBoxScaleTol: 0.45, // fractional change in face-box size (distance) before we pause
  headBoxCenterTol: 0.28, // fractional change in face-box center (of frame width)
  headRollTol: 0.5, // radians of head roll before we pause
  resampleHz: 60, // uniform grid for scoring
  maxGapMs: 100, // don't interpolate gaze across gaps longer than this
};

// 1-Euro filter defaults (light smoothing that preserves saccades).
export const ONE_EURO = { minCutoff: 1.2, beta: 0.02, dCutoff: 1.0 };

// Gaze stabilizer — stops the on-screen gaze FLYING on blinks / bad pupil detections and
// VANISHING the moment the pupil is briefly lost (looking up/down). See gazeStabilizer.js.
export const GAZE_STABILIZER = {
  maxSpeedDegPerSec: 900, // reject single-frame jumps faster than this (real saccades peak ~700)
  coastMs: 200,           // when the pupil is lost, predict on last velocity for up to this long
  velEmaAlpha: 0.4,       // smoothing of the gaze velocity used for coasting
};

// ---------------------------------------------------------------------------
// IR eye tracking — head-mounted dual GC0308 (one camera per eye), with the RGB
// webcam providing head pose. The IR pupil becomes the gaze source that drives
// the exercises (see fusion.js); the RGB face stays the source of frame.eyes so
// convergence/overlay keep working.
//
// Capture config was fixed empirically by the USB-bandwidth spike (dev/camera-
// spike.html): two uncompressed-YUYV streams + the RGB webcam exceed one USB 2.0
// bus, and these GC0308s reserve isochronous bandwidth PER RESOLUTION (lowering
// the requested fps does NOT lower the reservation), so 320x240 is the largest
// resolution that coexists with the face cam on a single controller. Reaching
// 640x480 requires putting one IR camera on a SEPARATE USB controller — then
// only captureWidth/captureHeight below change.
// ---------------------------------------------------------------------------
export const IR = {
  captureWidth: 320,
  captureHeight: 240,
  fps: 30,
  // Per-eye capture-resolution + detector override (the "asymmetric route"): run ONE
  // IR camera hotter than the other to fit USB 2.0 bandwidth — e.g. left at 640x480,
  // right at 320x240. u,v and the eye-model normalize by each camera's OWN frame size,
  // so mixed resolutions combine fine. ⚠️ Two uncompressed 640x480 streams won't fit one
  // USB 2.0 controller — verify the combo negotiates in dev/camera-spike.html first. The
  // detector is resolution-dependent: scale roiSize ~2x and minArea ~4x for a 640 frame.
  // Empty = both eyes use captureWidth/Height + the detector below.
  perEye: {
    // left:  { captureWidth: 640, captureHeight: 480, detector: { roiSize: 320, minArea: 1000 } },
    // right: { captureWidth: 320, captureHeight: 240 },
  },
  // Pupil-detector overrides for a close-up single-eye 320x240 frame (see irPupil.js
  // PUPIL_DEFAULTS, which are tuned for 640x480). roiSize/minArea scale down with
  // the smaller frame; all are live-tunable on the real rig.
  detector: {
    addedThresholds: [5, 15, 25],
    roiSize: 160,
    minArea: 250, // ~1/4 of the 640x480 default (1000) for the quarter-area frame
    maxAspect: 3,
    dilateIters: 1,
    circleMask: true, // ignore the frame corners/edges (eye corner, lashes, shadow)
    circleRadiusFrac: 1.0, // inscribed circle; lower (e.g. 0.9) to trim more edge
    // IR-LED glint suppression (irPupil.suppressSpecular): the two diodes leave bright
    // specular spots that corrupt the dark-pupil blob. Pixels >= specularThresh are in-painted
    // from surrounding tissue before detection. ⚠ TUNE ON THE RIG via dev/camera-spike.html /
    // Live Tracking: lower specularThresh if glints aren't fully saturated; raise specularRadius
    // if they bloom; specularThresh:0 disables. If the PUPIL ITSELF glows (bright-pupil/red-eye),
    // this can't help — move the IR LEDs OFF-AXIS or switch to a bright-pupil detector.
    specularThresh: 240,
    specularRadius: 4,
    specularMaxFrac: 0.06,
    // Robust boundary ellipse fit (roadmap #4 — see irPupil.js / ellipseFit.js). The moments
    // ellipse is biased when the eyelid clips the pupil top (→ the noisy VERTICAL channel); this
    // fits the pupil BOUNDARY with RANSAC and rejects the clipped edge. Off = current moments path.
    // ⚠ ON-RIG A/B RESULT (2026-07-10): true made the HORIZONTAL pupil center 2.7× noisier
    // (same-target u repeatability 0.021→0.057, grid train 1.9°→13.7°) and roughly DOUBLED
    // gaze error. Real IR pupils are small (~30px) + jagged, so the moments centroid (averages
    // ALL blob pixels) beats a RANSAC fit of ~90 noisy boundary points. Kept as a flag (the
    // algorithm is proven for heavy occlusion in ellipseFit.test) but DEFAULT OFF — do not
    // re-enable without a tol/inlier retune that beats moments on same-target repeatability.
    robustEllipse: false,
    ransac: { iters: 120, inlierTolPx: 1.5, minInlierFrac: 0.45, minBoundary: 14 },
    // #2 PCCR glint spike — KILLED 2026-07-13 (held-out proof on the 20-46 cal). Glints DETECT
    // reliably (97% ≥1, 83% ≥2 of eye-obs) but pupil-minus-glint is a 3× WORSE gaze signal than
    // the pupil center (grid-LOO 3.5°→12.2°, 5-fold 4.3°→12.3°, cross-pose 8.3°→23.6°): the close
    // head-mounted glint moves only ~½ as far as the pupil per degree (halved amplitude), the
    // 320×240 centroid is ±1-2px (large relative noise), and the corneal reflection is more
    // nonlinear than the quadratic mapper fits — against an already-excellent pupil-center + per-
    // subject calibration. Detection code (glint.js) is kept but OFF (null) to save the per-frame
    // cost. Re-enable {thresh,searchRadius,minArea,maxArea,maxGlints} only with a higher-res
    // sensor + sub-pixel per-LED tracking + a 3D corneal model (#3), not this coarse centroid.
    glint: null,
  },
  // Scales the normalized IR pupil offset into the same band the RGB iris proxy
  // occupies, so the calibration settle/disagreement thresholds need no change.
  // Tune once on the rig (Risk R2 in the plan).
  gain: 1.0,
  staleMs: 120, // an IR pupil result older than this (ms) is treated as not-found
  // Reject implausible pupil detections so the detector latching onto a non-pupil
  // dark region (eyelid / lashes / brow / frame edge) can't poison the gaze signal
  // or calibration. minConfidence drops low-goodness blobs (edge/eyelid artifacts
  // touch the frame border → low goodness); maxOffset drops a normalized pupil
  // offset beyond the plausible eye range (a stuck/edge detection blows past ±1).
  minConfidence: 0.3,
  maxOffset: 1.2,
  // #7 IR-native occlusion / bad-detection gate (see occlusion.js). The confidence+offset gate
  // above still passes BLOWN-OUT blobs (eyelid/lash/brow merged with the pupil into one big dark
  // region — a real grid recording had 13.7% of detections with major > 60px vs a normal ~30px
  // pupil, many at confidence 0.5-0.8). Geometry bounds drop the physically-impossible ones; when
  // robustEllipse is on, a low RANSAC inlier fraction flags a non-elliptical (occluded) boundary.
  // Dropped frames → found:false → the eye reads not-found for that frame (the gaze stabilizer's
  // coastMs bridges the on-screen gap), keeping garbage out of gaze AND calibration. Bounds are
  // for 320x240 capture — SCALE with resolution.
  // ⚠ Geometry/inlier checks are safe for nystagmus (they reject SHAPE, not position). maxJumpPx
  // is a temporal blink gate left OFF (0) by default so it can never clip a fast saccade/beat;
  // enable it (e.g. 40) on-rig only after confirming nystagmus is unaffected. Disable a check
  // by zeroing its threshold.
  occlusion: {
    maxMajorPx: 60,      // real IR pupil major ~26-40px @320x240; larger = merged eyelid/lash blob
    maxAreaPx: 1400,     // real pupil area ~300-900px; larger = blown-out detection
    maxAspect: 2.6,      // an extreme streak = lid-clipped/smeared, not a pupil
    minInlierFrac: 0.4,  // robustEllipse only: RANSAC inliers below this = non-elliptical boundary
    maxJumpPx: 0,        // OFF: raw-center jump (px) within jumpWindowMs that flags a blink/loss
    jumpWindowMs: 200,
  },
  // Light 1-Euro smoothing on the per-eye pupil CENTER to reduce frame-to-frame jitter
  // (esp. vertical, where eyelid occlusion makes the blob center wander). This runs BEFORE
  // the gaze-output filter (gazeStabilizer, ONE_EURO 1.2/0.02), so the LIVE IR gaze is
  // smoothed TWICE in series — a cascade that cumulatively LAGS fast eye movements and
  // inflates the scored saccade latency (A1). minCutoff governs fixation (still) smoothness;
  // beta governs how much the filter opens up during fast motion. We raised beta 0.01 -> 0.04
  // to cut the saccade lag while LEAVING minCutoff at 1.0, so fixation smoothness is unchanged
  // by construction (beta only acts while the pupil is MOVING). Nystagmus is unaffected — it
  // reads the PRE-smooth rawCx/rawCy. ⚠ TUNE ON-RIG: if saccades still lag, raise beta toward
  // 0.06-0.1; if the fixation dot gets jittery, raise minCutoff. One-line revert to the old
  // cascade behaviour: { minCutoff: 1.0, beta: 0.01, dCutoff: 1.0 }.
  smooth: { minCutoff: 1.0, beta: 0.04, dCutoff: 1.0 },
  // UVC camera controls applied to each IR stream to tame an over-bright / over-
  // sensitive sensor (the GC0308 + IR LEDs can wash out, killing pupil contrast).
  // Lower exposureTime / gain / brightness darkens the image so the pupil stays the
  // darkest region. Only keys the camera actually supports are applied, each clamped
  // to its reported range (see applyCameraControls). Tune live in
  // dev/camera-spike.html, then paste the values that work here. {} = leave on auto.
  cameraControls: {
    // exposureMode: 'manual',
    // exposureTime: 156,   // smaller = darker
    // gain: 0,
    // brightness: -32,
  },
  // #5 exposure auto-lock. Webcam auto-exposure keeps ADAPTING (frame-to-frame and session-to-
  // session), which varies pupil contrast — a real source of the run-to-run accuracy variance a
  // monitoring tool cares about. This leaves the sensor on auto until `settleFrames` plausible
  // pupil detections have ACCUMULATED since camera start (a cumulative count — bad frames don't
  // reset it; subject positioned + eye well-lit), then FREEZES it:
  // switches exposure/whiteBalance/focus to 'manual' and pins the converged numeric values it
  // reports (see buildExposureLock). It can only remove drift — locking a well-detected frame's
  // exposure can't be worse than letting it fluctuate. Auto-skipped when cameraControls already
  // sets exposureMode:'manual' (you've hand-tuned it). enabled:false = leave on auto (old
  // behaviour). ⚠ On-rig: if a session's lighting changes a lot mid-run the locked exposure won't
  // adapt — raise settleFrames or disable. settleFrames 30 ≈ 1s at 30fps.
  exposureLock: { enabled: true, settleFrames: 30, keys: ['exposureTime', 'gain', 'brightness'] },
  // 3D eye-model (Phase 2). Estimates the projected eyeball center by intersecting
  // the pupil-ellipse MINOR-axis lines across gaze directions, then derives a self-
  // calibrated u3d/v3d = (pupil - eyeCenter)/eyeRadius. Phase 2a computes + overlays
  // this for validation but the model still runs on the neutral-relative u,v; flip
  // `enabled` (Phase 2b) to feed u3d/v3d into the gaze model (forces recalibration).
  eyeModel: {
    enabled: false,        // 2b switch; 2a leaves the model on the old u,v
    minAspect: 1.05,       // reject near-circular pupils (their angle is meaningless) as rays
    minConfidence: 0.6,    // ellipse goodness gate for rays
    maxRays: 120,          // ring buffer of recent good ellipses
    minRays: 16,           // need this many before trusting a center
    minConditioning: 0.06, // λmin/λmax of the ray-normal matrix; below this the rays are too parallel to locate the center
    centerEmaAlpha: 0.05,  // heavy smoothing on the (near-stationary) eyeball center
    // --- Phase-2a STABILIZATION (Steps 2+3, diagnostics-only; `enabled` stays false) ---
    // Step 2 — GEOMETRIC radius (replaces the old radiusPctl percentile-of-displacements, which
    // measured recent GAZE AMPLITUDE = R·sin(θ_p90) and made u3d = sinθ_now/sinθ_p90 UNBOUNDED).
    // Each elliptical ray gives R = |pupil-center| / sinθ, sinθ = √(1-(1-w)²); the MEDIAN over
    // rays is a gaze-amplitude-INVARIANT physical radius. EMA-smoothed + clamped.
    radiusMinAspect: 1.2,  // only rays this elliptical give a stable per-ray R (sinθ safely > 0)
    radiusMinRays: 8,      // evidence gate: the radius median needs at least this many qualifying
                           // rays (guardrail from the Orlosky review — a few-ray median is fragile)
    radiusEmaAlpha: 0.05,  // EMA on the (physical, near-constant per don) eyeball radius
    rMinPx: 30,            // clamp eyeRadius to a plausible px range — TUNE ON-RIG once it converges
    rMaxPx: 250,
    // Step 3 — DISCRIMINATIVE confidence (was conditioning-only and saturated at 1.0 by 0.12):
    // eyeConf = condScore · residScore, so a well-CONDITIONED but non-INTERSECTING (e.g. slip-
    // corrupted) center scores low. This is the reliability signal a future 2b flip must gate on.
    condScoreMin: 0.10,    // conditioning at/below this -> score 0 (no early saturation)
    condScoreSpan: 0.30,   // conditioning reaches full score at condScoreMin + this
    residualTol: 0.25,     // fit residual as a fraction of eyeRadius; at this the residual score hits 0
  },
};

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------
export const CALIBRATION = {
  // A clean 4x4 grid (16 points) the child looks across. More points than the
  // old 13 => better-conditioned polynomial fit => better accuracy. Row-major,
  // evenly spaced and inset so the corners (worst-error region) are covered.
  // Outer ring at 0.05 (was 0.08) so the calibrated hull REACHES the assessment/play
  // boundary (the follow-dot sweeps 0.05–0.95): the quadratic model interpolates well
  // but extrapolates badly, and the outer band beyond the old hull measured 6.7–8.5°
  // vs 4.7–6.2° just inside it (2 sessions, 2026-07-14 edge audit — ~600 follow-dot
  // samples/session live out there). Calibrating to the boundary converts that band
  // from extrapolation to interpolation. ⚠ A/B on-rig: corner dots now demand ~38°
  // eccentricity (vs 37°) — revert to 0.08 if corner fixation quality drops.
  gridCols: 4,
  gridRows: 4,
  points: [
    [0.05, 0.05], [0.35, 0.05], [0.65, 0.05], [0.95, 0.05],
    [0.05, 0.35], [0.35, 0.35], [0.65, 0.35], [0.95, 0.35],
    [0.05, 0.65], [0.35, 0.65], [0.65, 0.65], [0.95, 0.65],
    [0.05, 0.95], [0.35, 0.95], [0.65, 0.95], [0.95, 0.95],
  ],
  // Candidate ridge strengths; the best is chosen by leave-one-out CV at fit time.
  lambdaCandidates: [0.003, 0.01, 0.03, 0.1],
  // Per-point flow: the dot BLINKS a few times to draw the eye, then we wait for
  // the eyes to STOP MOVING (fixation), and only THEN lock in / capture samples.
  blinkCount: 3, // number of attention-grabbing blinks before settling
  blinkPeriodMs: 450, // one blink (gentle fade up+down) — 3 blinks ~1.35s, < 3 Hz (flash-safe)
  settleWindowMs: 300, // rolling window used to judge fixation stability
  settleMinSamples: 6, // need at least this many good frames in the window
  settleStableMs: 250, // eyes must stay still this long to count as "stopped"
  settleTimeoutMs: 3000, // if they never fully settle, capture anyway after this
  stabilityThreshold: 0.02, // max gaze-feature spread (std) to call the eyes "still" — tune per setup
  captureMs: 700, // sampling window once locked in
  // CORNER dots (both coords extreme) capture longer: they're the measured-worst cells
  // (grid-LOO up to 12–16° vs 1–3° interior; lowest detector confidence; one eye drops
  // more often at ~38° eccentricity), and a longer window steadies the median exactly
  // where noise is highest. 1.6 ≈ +420ms × 4 corners ≈ +1.7s total sit. 1 = off.
  cornerCaptureBoost: 1.6,
  neutralMs: 900, // IR mode only: brief "look at center" pre-roll to capture the per-eye pupil neutral
  // "Pose trainer" (structured head-freedom): instead of free-form movement, guide
  // the user through explicit face directions + distances while the eyes stay on a
  // CENTER dot. Each pose yields a center-target training row at a known head pose —
  // exactly the signal that trains the model's head-pose & distance interaction
  // terms (u·yaw, v·pitch, u·dist, v·dist) for accurate gaze across head turns.
  poseHoldMs: 350, // head must hold the target pose this long before capture starts
  poseCaptureMs: 700, // center-fixation sampling window per pose
  poseTimeoutMs: 6000, // if the pose is never hit, capture whatever pose after this
  poseYawDeg: 12, // |yaw| (deg) that counts as a left/right turn
  posePitchDeg: 10, // |pitch| (deg) that counts as an up/down tilt
  poseDistRel: 0.12, // fractional depth change vs center that counts as nearer/farther
  poses: [
    { key: 'center', label: 'Face the screen — keep your eyes on the dot' },
    { key: 'up', label: 'Tip your face UP — keep your eyes on the dot' },
    { key: 'down', label: 'Tip your face DOWN — keep your eyes on the dot' },
    { key: 'left', label: 'Turn your face LEFT — keep your eyes on the dot' },
    { key: 'right', label: 'Turn your face RIGHT — keep your eyes on the dot' },
    { key: 'near', label: 'Lean a little CLOSER — keep your eyes on the dot' },
    { key: 'far', label: 'Lean a little FARTHER back — keep your eyes on the dot' },
  ],
  // Head-freedom pass: after the grid, the child keeps looking at a center dot
  // while moving the head around. This feeds the model head-pose variation so it
  // can CORRECT for head turns later (the main reason gaze drifts when you move).
  headFreedomEnabled: true,
  headFreedomMs: 5500,
  headFreedomBins: 4, // yaw/pitch bins -> representative rows added at center
  headFreedomMinSamples: 12,
  // Head-pose-augmented grid: after the head-freedom pass, the child looks at a few
  // OFF-CENTER targets while holding the face tilted UP / LEVEL / DOWN. This gives the
  // model labeled off-center fixations under head pitch, so the pitch / v*pitch terms
  // generalize across the screen (fixes vertical drift when the head tilts while the eyes
  // hold a peripheral target). Each row stores the ACTUAL measured head pose with its
  // off-center target. Reuses poseHoldMs / poseCaptureMs / poseTimeoutMs / posePitchDeg.
  // Skipped in quick + refinement passes.
  headPoseAugmentedEnabled: false, // Q5 augment pass — OFF. On-rig A/B (2026-06-29) showed it ADDS ~0.4° error on this head-mounted IR rig (FULL 7.28° vs grid+headfree 6.86°), confirming the 2026-06-24 finding. The relative-pitch-gating fix in calibration.js is kept but inert while this is off. The real vertical-drift fix is Phase 2 (3D eye-model), not this pass.
  headPoseAugmentTargets: [
    [0.15, 0.15], [0.85, 0.15], [0.85, 0.85], [0.15, 0.85], // corners (worst-error region)
  ],
  headPoseAugmentPitches: ['up', 'neutral', 'down'],
  // Head-rotation GRID: for each dot in a full screen-spanning grid, the user fixates
  // the dot and slowly rolls/turns the head all around while we capture continuously,
  // then bin by head pose and add representative rows AT THAT dot. Dense
  // (gaze-point x head-pose) coverage with NO pitch gating (works regardless of the
  // user's natural head posture) — the strongest data for head/gaze decoupling, and the
  // backbone of a head-robust per-rig model/prior. Heavy (~headRotGridMs per dot), so it
  // is SKIPPED in quick + refinement passes: an adult captures this thorough grid once to
  // build the prior; the child's Quick calibrate then leans on it without sitting through it.
  headRotGridEnabled: true,
  // Full 4x4 grid (16 dots) in serpentine order so consecutive dots are adjacent (no big
  // gaze jumps between them). Trim rows / lower headRotGridMs to shorten the sit.
  // Outer ring at 0.05/0.95 to match the main grid (see `points` above): the rotgrid is
  // the fit's backbone, so its pose-varied rows must reach the play boundary too.
  headRotGridTargets: [
    [0.05, 0.05], [0.35, 0.05], [0.65, 0.05], [0.95, 0.05],
    [0.95, 0.35], [0.65, 0.35], [0.35, 0.35], [0.05, 0.35],
    [0.05, 0.65], [0.35, 0.65], [0.65, 0.65], [0.95, 0.65],
    [0.95, 0.95], [0.65, 0.95], [0.35, 0.95], [0.05, 0.95],
  ],
  headRotGridMs: 4000, // head-rotation capture window per dot (16 dots x 4s ~= 64s)
  headRotGridBins: 4, // yaw/pitch bins -> representative rows per dot
  headRotGridMinSamples: 12,
  // The rotgrid emits ~15 pose-binned rows PER DOT (~230 total) and is the BACKBONE of the
  // fit: cross-recording follow-dot on 2 real sessions (2026-07-13) showed grid-only at
  // 12-24° vs ~5-6.6° with the rotgrid — and KEEP-ALL beat every partial cap on both.
  // The old per-don fine-grained cap picker (LOO over central rows) systematically UNDER-
  // kept on clean data (picked cap=1 / cap=0, costing +0.3° / +0.95° real follow-dot error)
  // because central LOO sees only the rotgrid's harm to central rows, never its edge benefit.
  // pickRotgridCap is now a binary CORRUPTION GUARD: keep ALL rotgrid rows unless keeping
  // them makes central LOO worse than dropping them by more than rotgridDropGuardRatio —
  // which only happens when the rotgrid systematically conflicts with the central fixations
  // (headset slipped between passes: measured ratio ≈580 vs 1.4-1.6 on clean sessions).
  // ALL rows are still EXPORTED regardless (the prior wants full pose diversity).
  rotgridCapCandidates: [0, 1, 3, 10, Infinity], // kept for compat; the picker uses the 0 / keep-all anchors
  rotgridDropGuardRatio: 3, // drop rotgrid only if centralLOO(all) > this × centralLOO(drop); clean ≈1.5, slipped ≈580
  // Fallback cap, used only when the fit can't auto-pick (quick calibration / no rotgrid rows).
  headRotGridFitCapPerDot: 3,
  // Robust fit guard (trimPoisonedRows): fit once, drop rows whose residual exceeds
  // max(floorPx, median + k·1.4826·MAD) — worst first, at most maxFrac of rows — then refit.
  // Defends against POISONED rows: on-rig 2026-07-15 a mis-aimed right camera + one-eye
  // fallback landed one grid row ~2300px off-label and wrecked the fit (grid-LOO 12.3°).
  // Cross-session A/B on 3 real sessions: helped ALL THREE follow-dots (12.87→11.92°,
  // 6.56→5.85°, 5.18→4.98°), never hurt. minRows skips quick mode. null = off.
  fitTrim: { floorPx: 200, k: 4, maxFrac: 0.1, minRows: 30 },
  lambda: 0.01, // ridge regularization strength
  // #9 EXTRA ridge applied to the HEAD-pose terms ONLY (yaw/pitch/dist/tx/ty + every
  // eye×head interaction; the pure-eye u,v terms keep plain lambda — see EYE_TERM_IDX
  // in gaze.js). The eye-in-head u,v signal is already head-invariant, so free pose
  // terms mostly MEMORIZE calibration pose that happens to correlate with gaze (grid-only
  // val 11° while train 1.8°). Shrinking them fixes it: on a clean gated grid the grid-only
  // overfit fell 11.1°→7.0° and the FULL calibration 5.45°→~4.9° (best near eye-only).
  // 15 kills the overfit while keeping a sliver of head-adaptation as insurance against
  // pupil slip / kappa. Applied to every fit AND the LOO/cap selection so they stay
  // consistent. Tune on-rig: raise toward eye-only (e.g. 1e6) on a clean signal; lower
  // toward 1 only if a genuine head-dependence of u,v shows up. poseScale:1 = legacy.
  poseScale: 15,
  // #9 hybrid mapper (LOCAL residual corrector, gaze.js buildLocalCorrector) — DISABLED
  // 2026-07-13 after a cross-SESSION A/B killed it. It looked like a win on ONE session
  // (cal→follow-dot 6.57→5.19°) but on an independent fresh session it HURT by the same
  // margin (5.18→6.50°, +26%). A full h/ridge sweep confirmed NO setting helps both: every
  // setting that helps session 1 hurts session 2 nearly equally, and damping it (h≥2.5) just
  // drives both deltas to ~0. The corrector fits the calibration's residual NOISE, which
  // transfers to the follow-dot unpredictably — pure session-specific variance, no robust
  // gain. Unacceptable ±25% swing for a nystagmus-monitoring tool. Code kept (isolated,
  // tested via explicit config in gaze.test) for a possible future ROBUST variant (e.g. only
  // apply when cross-recording CV, not just within-cal CV, confirms it helps). null = pure
  // polynomial (the shipped default). Lesson: within-cal CV (grid-LOO/5-fold) did NOT predict
  // cross-recording transfer — always A/B on an independent session before trusting a mapper.
  localCorrection: null,
  validationPoints: [
    [0.2, 0.2], [0.8, 0.2], [0.5, 0.55], [0.2, 0.8], [0.8, 0.8],
  ],
  maxValidationErrorDeg: 2.5, // gate exercises until calibration validates below this
  // Iterative refinement: if a calibration pass doesn't validate within
  // maxValidationErrorDeg, automatically re-run (re-capturing the grid, keeping all
  // prior rows) and refit — up to refineRounds passes — until the gaze lands on the
  // dots. Stops early once it passes.
  refineRounds: 3,
  refineMessageMs: 1600, // how long the "let's sharpen it" message shows before a refine pass
  // Quick calibration (~15–20s): a handful of points fit TOWARD a population prior
  // (see gaze.js fit opts.prior). Only meaningful when a prior is loaded — without
  // one, 5 points can't determine the 17-term model (use full calibration instead).
  quickPoints: [
    [0.5, 0.5], [0.12, 0.12], [0.88, 0.12], [0.12, 0.88], [0.88, 0.88],
  ],
  quickValidationPoints: [
    [0.5, 0.16], [0.84, 0.5], [0.16, 0.84],
  ],
  quickLambda: 0.05, // trusts the prior more than 5 noisy points (vs the LOO-tuned full λ)
};

// ---------------------------------------------------------------------------
// Viewing geometry defaults (used to convert pixels <-> degrees of visual angle).
// Overridable per profile. If unknown we fall back to screen-normalized units.
// ---------------------------------------------------------------------------
export const GEOMETRY = {
  defaultViewDistMm: 550, // ~55 cm typical seated distance for a child
  // pxPitchMm is derived at runtime from the actual screen; this is a fallback
  // (~96 dpi => 25.4/96 mm per CSS px).
  fallbackPxPitchMm: 25.4 / 96,
};

// ---------------------------------------------------------------------------
// Exercise defaults. Difficulty maps to target speed / amplitude / pacing.
// degPerSec / amplitudeDeg are converted to pixels at runtime using geometry.
// ---------------------------------------------------------------------------
export const EXERCISES = {
  smoothPursuit: {
    name: 'Smooth Pursuit',
    durationsSec: { bout: 22, rest: 6, bouts: 2 },
    difficulty: {
      easy: { degPerSec: 8, amplitudeDeg: 22 },
      standard: { degPerSec: 15, amplitudeDeg: 26 },
      challenge: { degPerSec: 24, amplitudeDeg: 28 },
    },
  },
  saccades: {
    name: 'Saccades',
    difficulty: {
      easy: { amplitudeDeg: 12, holdMs: 1500, jumps: 12 },
      standard: { amplitudeDeg: 20, holdMs: 1000, jumps: 16 },
      challenge: { amplitudeDeg: 28, holdMs: 700, jumps: 20 },
    },
    anticipatoryMs: 80, // reject faster-than-this as a guess
    timeoutMs: 800, // reject slower-than-this as a miss
    symbols: ['2', '3', '5', '7', '8', '9'], // shown at the active target to encourage true foveation
  },
  fourSquare: {
    name: 'Four-Square',
    difficulty: {
      easy: { holdMs: 1600, jumps: 14 },
      standard: { holdMs: 1100, jumps: 18 },
      challenge: { holdMs: 800, jumps: 24 },
    },
    symbols: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', '2', '3', '5', '7', '8', '9'],
    inset: 0.12, // quadrant target inset from screen edge (fraction)
    dwellMs: 100, // gaze must dwell this long inside a quadrant to count as "entered"
  },
  pencilPushups: {
    name: 'Pencil Pushups',
    difficulty: {
      easy: { reps: 5, approachCmPerSec: 2 },
      standard: { reps: 7, approachCmPerSec: 1.5 },
      challenge: { reps: 10, approachCmPerSec: 1 },
    },
    startCm: 45, // arm's length start distance
    minCm: 2, // closest the target should approach the nose
    breakThresholdPx: 3, // inter-iris increase that flags a convergence break
    breakHoldMs: 150, // divergence must persist this long to count as a break
  },
};


// ---------------------------------------------------------------------------
// Training recorder — a continuously moving target the user follows with the eyes.
// The target position is the GROUND-TRUTH gaze label every frame, so each frame is
// a labeled example (eye+head features → screen point). Produces a dense dataset
// (same schema as the calibration export) that buildPrior.mjs can fit a model from.
// A slow Lissajous with incommensurate X/Y frequencies + a drifting phase sweeps
// the whole screen over time for good 2D coverage at a comfortable pursuit speed.
// ---------------------------------------------------------------------------
export const TRAINING = {
  durationSec: 60,
  amplitudeFrac: 0.9,   // target sweep spans this fraction of the screen
  freqX: 0.07,          // Hz
  freqY: 0.11,          // Hz (incommensurate with freqX)
  phase: Math.PI / 2,
  phaseDriftRadPerSec: 0.05, // slowly precess the figure to fill coverage gaps
  onTargetDeg: 3,       // gaze within this of the target counts as "on target" (feedback)
  sprite: 'butterfly',
};

// ---------------------------------------------------------------------------
// Vision Explorer (EXPERIMENTAL prototype) — peripheral field / blind-spot probe,
// head-compensation, face-structure readout, and a nystagmus screen.
// ---------------------------------------------------------------------------
export const EXPLORER = {
  // 8 compass directions (screen coords, y down). dx/dy are unit vectors.
  directions: [
    { dir: 'E', dx: 1, dy: 0 }, { dir: 'SE', dx: 0.707, dy: 0.707 },
    { dir: 'S', dx: 0, dy: 1 }, { dir: 'SW', dx: -0.707, dy: 0.707 },
    { dir: 'W', dx: -1, dy: 0 }, { dir: 'NW', dx: -0.707, dy: -0.707 },
    { dir: 'N', dx: 0, dy: -1 }, { dir: 'NE', dx: 0.707, dy: -0.707 },
  ],
  eccentricity: 0.72, // fraction of half-min-screen-dimension from center
  waitMsMin: 900,
  waitMsMax: 1500,
  showMs: 1500, // how long each peripheral target stays up to be spotted
  detectFrac: 0.4, // gaze must move this fraction of the radius toward the target
  nystagmusMs: 8000, // steady-fixation window for the oscillation screen
  targetSprite: 'star',
};

// ---------------------------------------------------------------------------
// Nystagmus Tracker — standalone per-eye nystagmus measurement (IR mode).
// Measures the EYE'S OWN oscillation (degrees, via the fixation-dot px→deg scale) at 5 gaze
// positions, per eye + eye-vs-eye, logged over time. Screening / tracking aid to
// share with an eye-care professional — NOT a diagnosis. See docs/nystagmus-tracker-spec.md.
// ---------------------------------------------------------------------------
export const NYSTAGMUS = {
  positions: [
    { key: 'center', x: 0.5, y: 0.5, label: 'Center' },
    { key: 'up', x: 0.5, y: 0.12, label: 'Up' },
    { key: 'down', x: 0.5, y: 0.88, label: 'Down' },
    { key: 'left', x: 0.12, y: 0.5, label: 'Left' },
    { key: 'right', x: 0.88, y: 0.5, label: 'Right' },
  ],
  acquireMs: 1200, // let the eyes land on the dot before measuring
  captureMs: 5000, // measurement window per position
  sprite: 'butterfly',
  ampThreshDeg: 0.3, // min peak-to-peak SWING (degrees) to flag as nystagmus — a low floor near the webcam noise level (rhythmicity does the real gating); TUNE on-rig
  dissocAmpDeg: 1.0, // eye-vs-eye peak-to-peak SWING difference (degrees) flagged as dissociation; TUNE on-rig
  maxSwingDeg: 6, // a FIXED fixation that "swings" more than this is almost certainly a jumpy pupil detector (bad camera/exposure/focus), not real eye movement → that eye-window is flagged UNSTABLE (excluded from dissociation, surfaced in the UI). TUNE on-rig.
  minFreq: 1.5, // Hz — autocorrelation search bounds (30 fps caps the top end ~12-15 Hz)
  maxFreq: 12,
  logRetention: 300, // keep the most recent N sessions in profile.nystagmusLog
};

// ---------------------------------------------------------------------------
// Scoring — versioned anchor table. Bump SCORING_VERSION whenever anchors change
// so older sessions stay comparable (and can be recomputed from stored rawValues).
// ---------------------------------------------------------------------------
export const SCORING_VERSION = 'v1';

// mapping: 'exp'  => 100*exp(-err/scale)        (unbounded, lower err better)
//          'lin'  => 100*(1 - clamp(err/maxErr)) (bounded)
//          'direct' => raw value already 0..100 (optionally re-anchored by floorPct)
// dir:     'ideal1' => err=|raw-1|; 'lower' => err=max(0, raw-floor); 'higher' => direct
export const SCORING = {
  kTrials: 4, // shrinkage strength toward the prior
  priorScore: 50,
  minValidRatio: 0.6, // below this, an exercise is unscored (quality flag)
  minSubscores: 2, // need at least this many valid subscores for a composite

  metrics: {
    pursuitGain: { dir: 'ideal1', mapping: 'exp', scale: 0.2 },
    rmsTrackingError: { dir: 'lower', mapping: 'exp', floor: 0.5, scale: 2.0, unit: 'deg' },
    crossCorrLag: { dir: 'lower', mapping: 'exp', floor: 80, scale: 120, unit: 'ms' },
    catchUpRate: { dir: 'lower', mapping: 'exp', floor: 0.2, scale: 1.0, unit: '/s' },
    pursuitOnTrackPct: { dir: 'higher', mapping: 'direct' },

    latency: { dir: 'lower', mapping: 'exp', floor: 150, scale: 120, unit: 'ms' },
    amplitudeGain: { dir: 'ideal1', mapping: 'exp', scale: 0.15 },
    percentOnTarget: { dir: 'higher', mapping: 'direct' },
    correctiveSaccades: { dir: 'lower', mapping: 'lin', floor: 0, maxErr: 3, unit: '/trial' },
    directionErrorRate: { dir: 'lower', mapping: 'lin', floor: 0, maxErr: 50, unit: '%' },

    reactionTime: { dir: 'lower', mapping: 'exp', floor: 300, scale: 250, unit: 'ms' },
    quadrantAccuracy: { dir: 'higher', mapping: 'direct', floorPct: 25 },
    rtConsistency: { dir: 'higher', mapping: 'direct' },

    npcCm: { dir: 'lower', mapping: 'exp', floor: 5, scale: 6, unit: 'cm' },
    convergenceSmoothness: { dir: 'higher', mapping: 'direct' },
    interIrisTrend: { dir: 'higher', mapping: 'direct' },
    recoveryScore: { dir: 'higher', mapping: 'direct' },
  },

  // Within-exercise metric weights (re-normalized over present metrics).
  exerciseWeights: {
    smoothPursuit: {
      pursuitGain: 0.35, rmsTrackingError: 0.3, crossCorrLag: 0.15,
      catchUpRate: 0.1, pursuitOnTrackPct: 0.1,
    },
    saccades: {
      latency: 0.25, amplitudeGain: 0.25, percentOnTarget: 0.25,
      correctiveSaccades: 0.15, directionErrorRate: 0.1,
    },
    fourSquare: { reactionTime: 0.4, quadrantAccuracy: 0.4, rtConsistency: 0.2 },
    pencilPushups: {
      npcCm: 0.5, convergenceSmoothness: 0.25, interIrisTrend: 0.15, recoveryScore: 0.1,
    },
  },

  // Cross-exercise weights for the per-session optic score.
  sessionWeights: {
    smoothPursuit: 0.3, saccades: 0.3, fourSquare: 0.2, pencilPushups: 0.2,
  },
};

export const SCORE_BANDS = [
  { min: 85, label: 'Excellent', kid: 'Eagle Eyes! 🦅' },
  { min: 70, label: 'Good', kid: 'Sharp Shooter! 🎯' },
  { min: 50, label: 'Developing', kid: 'Getting Stronger! 💪' },
  { min: 0, label: 'Needs Focus', kid: 'Keep Training! 🌱' },
];

// ---------------------------------------------------------------------------
// Safety (children, screen-based vision games)
// ---------------------------------------------------------------------------
export const SAFETY = {
  maxFlashHz: 3, // WCAG 2.3.1 design limit, honored by construction in each animation (e.g. CALIBRATION.blinkPeriodMs) — documented here, NOT enforced by a runtime check
  breakReminderMin: 20, // 20-20-20 rule
};
