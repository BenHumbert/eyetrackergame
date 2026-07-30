# Phase 0a — Head-Pose-Augmented Calibration (Q5 drift fix)

**Status:** spec → implementation
**Scope:** `src/config.js`, `src/calibration.js`, `src/main.js` (comment), `dev/q5-headpose-invariance.test.mjs` (new)
**Migration:** none — no `MODEL_VERSION` / `DB_VERSION` bump; existing calibrations keep loading.

## Objective
Eliminate the vertical gaze drift that occurs when the head tilts while the eyes hold a
peripheral target ("Q5"). No change to the 17-term gaze basis.

## Root cause (verified)
`_addHeadFreeRows` (calibration.js:308) and `_finishPose` (calibration.js:406) push **every**
head-pose training row at screen center (`x: cx, y: cy`, calibration.js:334 and :413). So the
`pitch` and `v*pitch` terms in the basis (gaze.js:97) are estimated only from center fixations.
At center, the vertical eye feature `v` and head `pitch` are nearly collinear (holding center
while pitching forces a fixed VOR counter-rotation), so the fit cannot separate the `v`
coefficient from the `pitch`/`v*pitch` coefficients. Off-center under pitch, the wrong split
injects a vertical offset → drift.

## Fix
Add a short calibration pass that captures **off-center** fixations while the head is held at
**up / level / down** pitch, recording the **actual measured head pose** with each off-center
target. Those rows break the center-only collinearity so the existing terms identify correctly.

## Flow change
```
Full (normal):   grid -> head-freedom(center) -> head-pose-augment(off-center x pitch) -> FIT -> validation
Pose trainer:    grid -> poses(center)        -> head-pose-augment(off-center x pitch) -> FIT -> validation
Quick / refine:  unchanged (augment skipped, stays fast)
```

---

## Step 1 — config.js
Insert after `headFreedomMinSamples` (config.js:222), before `lambda`:
```js
  headPoseAugmentedEnabled: true,
  headPoseAugmentTargets: [
    [0.15, 0.15], [0.85, 0.15], [0.85, 0.85], [0.15, 0.85],
  ],
  headPoseAugmentPitches: ['up', 'neutral', 'down'],
```
Reuses existing `poseHoldMs` / `poseCaptureMs` / `poseTimeoutMs` / `posePitchDeg`.

## Step 2 — calibration.js
1. Constructor: add `augPitchIdx/augTargetIdx/augSub/augHoldSince/augStart/augCapStart/augBuf/augLive`.
2. `_shouldAugment()` = `headPoseAugmentedEnabled && !retrying && !quick`.
3. `onFrame`: route `state === 'headposeaugment'` to `_onHeadPoseAugmentFrame`.
4. Head-freedom completion + `_finishPoint` fallback + `_finishPose` end: insert
   `if (this._shouldAugment()) { this._enterHeadPoseAugment(tMs); return; }` before their `_fit()`.
5. New methods: `_enterHeadPoseAugment`, `_enterAugStep`, `_augPitchReached`,
   `_onHeadPoseAugmentFrame`, `_beginAugCapture`, `_finishAugStep`, `_renderHeadPoseAugment`.
6. `render`: route `state === 'headposeaugment'` to `_renderHeadPoseAugment`.
7. `_resumeCurrent`: `if (state === 'headposeaugment') { _enterAugStep(tMs); return; }`.

Key invariants:
- Each augment row carries the **actual measured pose**, an **off-center** target, and tag
  `headpose-aug:<pitch>:<idx>`.
- Augment rows are **not** added to `allPoseSamples` (drift baseline stays the neutral grid pose).
- Inner loop = targets, outer loop = pitches (minimizes head re-positioning).
- The single pre-validation `_fit()` runs at the end of the augment pass (grid + head-free + augment).
- Aim phase gates on head pitch with a `poseTimeoutMs` fallback so it never hangs; `aggregateFeatures`
  MAD-rejects fixation jitter during capture. No gaze haze drawn (would show the very drift we fix).

## Step 3 — main.js (doc-only)
Extend the tag-list comment in `_snapshotDataset` (main.js:118):
```js
      tag: r.tag || null, // 'grid' | 'pose:<dir>' | 'headfree' | 'headpose-aug:<pitch>:<idx>' | 'val'
```

## Step 4 — dev/q5-headpose-invariance.test.mjs (new)
Synthetic generative truth where the vertical eye feature couples with pitch in an
**eccentricity-dependent** way (`v = tyn/K - C*p - D*tyn*p`), invisible at center. Fit a
center-only model (A) and an augmented model (B); evaluate on held-out off-center points at
non-zero pitch. Assert B at least halves A's error, B's absolute error is small, and B's error
is pitch-symmetric.

## Acceptance criteria
1. `node dev/q5-headpose-invariance.test.mjs` exits 0.
2. Existing `dev/*.test.mjs` stay green (no basis/version change).
3. In-app: after a full calibration (new "Sharpening across head positions" pass appears), run
   Accuracy Check while tilting the head +/-10 deg at each point — mean error stays <= 2.5 deg
   (`maxValidationErrorDeg`) and per-point error no longer grows with tilt.
4. Live Tracking: fixate a fixed corner, tilt head up/down — the gaze dot stays put.
5. `headPoseAugmentedEnabled: false` restores the exact old flow (clean rollback).

## Risk & rollback
Low risk: reuses the pose-trainer pattern, `aggregateFeatures` MAD rejection, ridge LOO-CV; no
basis/version change; old calibrations still load. Cost: +~20-40s on a full calibration (gated by
the flag, skipped in quick + refine). Rollback: set `headPoseAugmentedEnabled: false`.
