/**
 * occlusion.js — IR-native bad-detection / occlusion gate (roadmap #7).
 *
 * The existing plausibility gate (IR.minConfidence + IR.maxOffset) still lets through
 * two failure modes seen in real recordings:
 *   1. BLOWN-OUT blobs — the eyelid / lashes / brow merge with the pupil into one big dark
 *      region, so major-axis and area balloon far past a real pupil (a grid recording had
 *      13.7% of per-eye detections with major > 60px vs a normal ~30px pupil, many at
 *      confidence 0.5-0.8 — well above minConfidence 0.3).
 *   2. BLINK / LOSS spikes — the center jumps for a frame or two then returns (~8% of a
 *      follow-the-dot run). Optional temporal gate (off by default; see maxJumpPx).
 * Dropping these returns found:false — the eye reads not-found for that frame (Fusion requires
 * eye.found) — so the garbage never reaches gaze OR calibration; the gaze stabilizer's coastMs
 * bridges the brief on-screen gap.
 *
 * A near-circular, normal-sized, elliptical pupil is never rejected by the geometry checks,
 * so nystagmus (which oscillates POSITION, not pupil shape) is unaffected by them. Pure +
 * DOM-free → unit-tested in dev/occlusion.test.mjs.
 */

/**
 * Decide whether a pupil detection should be dropped as occluded / implausible.
 * @param {object} p pupil result from detectPupil ({found, major, minor, area, cx, cy, inlierFrac?})
 * @param {object} o thresholds (IR.occlusion); a threshold of 0/undefined disables that check
 * @param {{cx,cy,tMs}|null} last last ACCEPTED raw center (for the temporal jump check)
 * @param {number} now current time (ms), paired with last.tMs
 * @returns {{drop:boolean, reason:string}}
 */
export function occlusionVerdict(p, o = {}, last = null, now = 0) {
  if (!p || !p.found) return { drop: true, reason: 'not-found' };
  const minor = p.minor > 0 ? p.minor : 1e-6;
  const aspect = p.major / minor;
  if (o.maxMajorPx > 0 && p.major > o.maxMajorPx) return { drop: true, reason: 'major' };
  if (o.maxAreaPx > 0 && p.area > o.maxAreaPx) return { drop: true, reason: 'area' };
  if (o.maxAspect > 0 && aspect > o.maxAspect) return { drop: true, reason: 'aspect' };
  // Robust-fit quality (only present when IR.detector.robustEllipse is on): a boundary that
  // isn't elliptical enough (eyelid clipping a big chunk) shows up as a low inlier fraction.
  if (o.minInlierFrac > 0 && p.inlierFrac != null && p.inlierFrac < o.minInlierFrac) {
    return { drop: true, reason: 'inlier' };
  }
  // Temporal spike (OFF by default): a raw-center jump beyond maxJumpPx within jumpWindowMs of
  // the last good frame = blink/loss, not a saccade (a saccade moves and STAYS). Left off by
  // default so it can never clip a fast saccade / nystagmus beat until tuned on the rig.
  if (o.maxJumpPx > 0 && last && last.tMs != null && now - last.tMs <= (o.jumpWindowMs ?? 200)) {
    if (Math.hypot(p.cx - last.cx, p.cy - last.cy) > o.maxJumpPx) return { drop: true, reason: 'jump' };
  }
  return { drop: false, reason: '' };
}
