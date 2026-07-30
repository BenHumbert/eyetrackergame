# Phase 2 — 3D eye-model (geometric eyeball center) for IR gaze

**Status:** spec → (2a plumbing, off by default) → validate → (2b activate)
**Mode:** IR only (RGB iris path unchanged)
**Reference:** JEOresearch/EyeTracker `3DTracker/Orlosky3DEyeTracker.py` (MIT) — algorithm only, reimplemented.

## The key idea (what we actually port)
The portable, valuable mechanism in the JEOresearch 3D tracker is **estimating the projected
eyeball center**, NOT a full optical-axis solve. When the eyeball rotates, the pupil disc tilts
and its image is an ellipse whose **minor axis points toward the eyeball's rotation center**.
Intersecting the minor-axis lines from many gaze directions triangulates that center. Then the
eye-in-head signal is simply:

```
u3d = (pupil_cx - eyeCenter.x) / eyeRadius
v3d = (pupil_cy - eyeCenter.y) / eyeRadius
```

This **replaces the single "look-at-center" neutral** (irTracking.js:125-126), which is the root
cause of the offset blowups we saw (the 12-13° runs): a manual neutral is wrong the moment the
headset shifts. A geometric eyeball center is continuously re-estimated, self-calibrating, and
**robust to headset shift**. It also finally USES the pupil ellipse `major/minor/angle` we
currently discard (the Q1 goal).

Crucially: it feeds the SAME `u,v` model slots, so **the 17-term basis does not change**. (But the
u,v origin/scale semantics change, so existing IR calibrations must be invalidated — see 2b.)

## Honest expectation
Certain win: kills the fragile-neutral offset blowups + self-calibrates + uses ellipse shape.
Likely: equal-or-modestly-better accuracy. NOT guaranteed sub-3° — the IR vertical-signal noise
(`v` ~1.6-3x `u`) remains the floor; that needs a true optical-axis solve, a later step.

## Our angle convention (verified)
`detectPupil` returns `angle` = **major-axis orientation in radians** (irPupil.js:206). The
eyeball-center ray direction is the **minor axis**: `d = (-sin(angle), cos(angle))`.
Near-circular pupils (eye looking at the camera) have an ill-defined angle → those rays must be
down-weighted / rejected (gate on aspect `major/minor`).

---

## Stage 2a — estimator + diagnostics (off by default, NO model change)
Safe to ship; still feeds the old neutral-relative `u,v` to the model. Adds the estimator + a
Live-Tracking overlay so we can SEE the eyeball model before trusting it.

### config.js (IR block)
```js
eyeModel: {
  enabled: false,            // 2b switch (2a leaves the model on the old u,v)
  minAspect: 1.08,           // reject near-circular pupils as eyeball-center rays
  minConfidence: 0.6,        // ellipse goodness gate for rays
  maxRays: 120,              // ring buffer of recent good ellipses
  minSpreadDeg: 8,           // require this much minor-axis direction spread before trusting center
  radiusPctl: 90,            // eyeRadius = this percentile of |pupil - eyeCenter|
  centerEmaAlpha: 0.05,      // heavy smoothing on the (near-stationary) eyeball center
},
```

### irTracking.js
- Ring buffer of recent good rays: each `{ px, py, dx, dy, w }` where `(dx,dy) = (-sin angle, cos angle)`
  and `w = (1 - minor/major)` (ellipticity weight); only push when `confidence ≥ minConfidence`
  and `major/minor ≥ minAspect`.
- `_estimateEyeCenter()`: closest point to all ray-lines (weighted least squares).
  For each ray, normal projector `M_i = [[1-dx², -dx·dy], [-dx·dy, 1-dy²]]`. Solve
  `(Σ wᵢ Mᵢ) c = Σ wᵢ Mᵢ pᵢ` (2×2). Reject if direction spread < `minSpreadDeg` (ill-conditioned)
  → keep previous estimate. Smooth `c` with `centerEmaAlpha`.
- `eyeRadius` = `radiusPctl` percentile of `|pupilCenter - eyeCenter|` over the buffer.
- Compute `u3d = (cx-eyeCenter.x)/eyeRadius`, `v3d = (cy-eyeCenter.y)/eyeRadius`; attach
  `eyeCenter`, `eyeRadius`, `eyeModelConfidence` to `result`. **Do NOT change `u,v` yet.**

### fusion.js
- Pass `eyeCenter/eyeRadius/u3d/v3d/eyeModelConfidence` through on `frame.ir.{left,right}`.

### liveTracking.js
- On each IR panel, draw the estimated eyeball center marker + radius circle + print `u3d,v3d`
  and confidence, so we can confirm a stable center + sensible radius on the real rig.

### Test: dev/q1-eyeball-center.test.mjs
Synthesize a true eyeball center + radius; for a set of gaze angles generate the projected pupil
ellipse (center offset from eyeCenter by radius·sin(gaze); minor-axis points back toward eyeCenter;
aspect = 1/cos(gaze)). Feed to `_estimateEyeCenter`. Assert recovered center within a few px and
`u3d/v3d` recover the gaze direction. (Validates the minor-axis convention end-to-end.)

**2a acceptance:** synthetic test passes; in-app Live Tracking shows a stable eyeball-center marker
(drift < ~5px) with confidence > 0.6 after looking around; model behavior unchanged (still old u,v).

---

## Stage 2b — activate (breaking; A/B then commit)
- irTracking.js: when `IR.eyeModel.enabled` AND `eyeModelConfidence` is high, set the result's
  `u,v = u3d,v3d`; fall back to the neutral-relative `u,v` during cold start / low confidence.
- gaze.js: bump `MODEL_VERSION` 4→5, and make `fromJSON` also reject on `obj.version !== MODEL_VERSION`
  (currently only checks `wx.length` — gaze.js:243), so old IR calibrations are cleanly invalidated.
- main.js: IR neutral capture becomes a fallback (the eye model self-calibrates); keep it for cold start.
- Validate with `dev/analyze-dataset.mjs` A/B (eyeModel off vs on): expect val equal-or-better,
  AND — the real test — deliberately nudge the headset after calibrating: eyeModel-on should
  self-recenter (small error growth) where eyeModel-off blows up (the old failure).

**2b acceptance:** recalibrated eyeModel-on val ≤ eyeModel-off; offset-blowup under a headset nudge
is largely gone; no regression in `dev/*.test.mjs` (basis unchanged; only MODEL_VERSION gate added).

---

## Risks
- Near-circular pupils → noisy rays (gated by `minAspect` + ellipticity weight).
- Needs gaze variation to converge (the calibration grid provides it; cold start falls back to neutral).
- Radius estimate noisy → scale drift (use percentile + smoothing; consider freezing radius after calibration).
- Vertical IR noise still caps vertical accuracy — this step improves robustness/self-calibration more than the floor.

## Files
2a: `src/config.js`, `src/irTracking.js`, `src/fusion.js`, `src/liveTracking.js`, `dev/q1-eyeball-center.test.mjs` (new).
2b: `src/irTracking.js`, `src/gaze.js` (MODEL_VERSION + version gate), `src/main.js`.

---

## Guardrails (added 2026-07-27, from the Orlosky stereo-tracker review)

Reviewing the reference's stereo evolution (`Orlosky3DEyeTrackerStereo.py`) corroborated the
converge-then-freeze SHAPE of 2b — his "affix eyeball sphere" toggle adapts while evidence
accumulates, then holds the model fixed, which is our "fit once per don, held fixed" plan.
Corroboration ONLY: the reference's eye-model implementation has verified defects (a
non-functional contour-convexity filter, a broken ≥5-point fit guard, an amplitude-based
radius re-anchored per frame). It must never be cited to relax the 2b cross-don go/no-go bar.

1. **The radius needs its own evidence gate.** `minRays` (16) gates only the CENTER solve; the
   geometric-radius median is fragile over few qualifying rays. The 2b per-don batch fit must
   require a minimum count of radius-qualifying rays (aspect ≥ `radiusMinAspect`) before
   trusting the radius — below it, no model (fall back to neutral u,v), never a shaky scale.
2. **Center + radius from ONE joint batch fit — never two independent running estimates.** The
   2a live EMAs (`centerEmaAlpha` / `radiusEmaAlpha`) can drift apart; the reference's
   per-frame radius "re-anchoring" (of an amplitude quantity) is the cautionary example. A
   batch-per-don 2b satisfies this by construction; any future incremental variant must
   re-derive the radius from the stored rays against the updated center (`geometricRadius`),
   or not adapt at all.
3. **Status note:** the 2a radius mechanism in code has moved past the spec above: `radiusPctl`
   (percentile of displacements = recent gaze AMPLITUDE — the definitional 2a flaw) was
   replaced by the geometric radius R = |p−c|/sinθ median (`irTracking.js geometricRadius`;
   config `radiusMinAspect`/`radiusEmaAlpha`/`rMinPx`/`rMaxPx`). Where they disagree, the code
   + this section are current.

### Affix mechanism (shipped 2026-07-29, ahead of 2b)
The freeze itself now exists in code, per the guardrails above: `solveAffixedEyeModel`
(irTracking.js) does ONE joint batch fit over the ray buffer — robust center + geometric
radius from the same rays against that center — gated by `minRays`, `minConditioning`, and
the new `radiusMinRays` evidence gate (also applied to the adaptive radius path). Live
Tracking's **F key** affixes/releases both eyes (status + guidance drawn on-screen; the
eye-model circle turns green when affixed). An affixed sphere is carried across mode
switches within a sitting (`main.js this._eyeSphere`, restored in `_ensureReadyIr`) but is
deliberately NOT persisted to the profile — a re-donned headset moves the eyeball center in
camera coordinates. Dataset-export rows are stamped `eyeFrozen` 0/1 so the offline
frozen-vs-adaptive A/B (the 2b go/no-go evidence) can key on it. Motivation: the upcoming
optics change removing most of the bright-pupil (red-eye) effect should yield cleaner
ellipses → trustworthy rays → the affixed sphere becomes the stable per-don geometry.
