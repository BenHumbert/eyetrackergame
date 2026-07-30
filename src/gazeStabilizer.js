/**
 * gazeStabilizer.js — Turns the raw per-frame gaze prediction into a stable on-screen
 * gaze that doesn't FLY on blinks / bad pupil detections and doesn't VANISH the instant
 * the pupil is briefly lost (e.g. looking far up/down). Per frame it decides between:
 *
 *   - BLINK  (eyelid down): HOLD the last position at zero confidence — the eye is behind
 *            the lid, so there is nothing to track and nowhere sensible to coast to.
 *   - LOST   (pupil gone but eye open): COAST on the last velocity, confidence decaying
 *            1→0 over `coastMs`, then fade out — "predict where it's going, at reduced
 *            confidence", exactly as asked.
 *   - OUTLIER (a jump faster than a real eye can move in one frame): reject it and coast
 *            this frame; the next real frame re-locks. Kills the "gaze flies across screen".
 *   - LIVE   (a normal measurement): 1-Euro smooth it and track velocity for future coasts.
 *
 * The returned `confidence` (0..1) + `predicted` flag let callers dim the dot and keep
 * predicted/held frames out of scoring (the scorer already drops low-confidence frames).
 *
 * Pure (no DOM) so it can be unit-tested in Node (dev/gazeStabilizer.test.mjs).
 */

import { OneEuro2D } from './filters.js';
import { degToPx, dist } from './geometry.js';

export class GazeStabilizer {
  constructor(opts = {}) {
    this.oneEuro = new OneEuro2D(opts.oneEuro || { minCutoff: 1.2, beta: 0.02, dCutoff: 1.0 });
    // A move faster than this in one frame is a bad detection, not a real eye movement.
    // Physiological saccades peak ~700°/s, so 900 leaves real saccades untouched.
    this.maxSpeedDegPerSec = opts.maxSpeedDegPerSec ?? 900;
    this.coastMs = opts.coastMs ?? 200; // predict on last velocity for up to this long
    this.velAlpha = opts.velEmaAlpha ?? 0.4; // smoothing of the velocity used for coasting
    this.reset();
  }

  reset() {
    this.oneEuro.reset();
    this.last = null; // last emitted point {x,y}
    this.vel = { x: 0, y: 0 }; // px/s, for coasting
    this.lastGoodMs = null; // time of the last real (accepted) measurement
    this.lastMs = null;
    this.interrupted = false; // true after a blink/coast/reject — next good frame re-locks
  }

  /**
   * @param raw   {x,y} raw model prediction (UNclamped), or null when there is no measurement
   * @param blink true when the eyelid is down (hold, don't coast)
   * @param tMs   frame time (performance.now())
   * @param geom  geometry for the deg→px jump gate
   * @returns { x, y, confidence, predicted, state } or null when there is nothing to show
   */
  update(raw, blink, tMs, geom) {
    const dt = this.lastMs != null ? Math.max(1e-3, (tMs - this.lastMs) / 1000) : 1 / 60;
    this.lastMs = tMs;

    if (blink) {
      // Eye closed — freeze at the last spot so the dot neither flies nor flickers out.
      this.interrupted = true;
      return this.last ? { x: this.last.x, y: this.last.y, confidence: 0, predicted: true, state: 'blink' } : null;
    }

    if (!raw) return this._coast(dt, tMs); // pupil lost but eye open → predict forward

    // Re-acquiring after a blink/coast/reject, or the very first frame: jump straight to the
    // measurement and drop any carried momentum (the eye may have moved during the gap).
    if (this.interrupted || !this.last) {
      this._relock(raw, tMs);
      return { x: this.last.x, y: this.last.y, confidence: 1, predicted: false, state: 'reacquire' };
    }

    // Outlier gate: too far to be a real eye move in one frame → coast, don't fly.
    const maxStep = degToPx(this.maxSpeedDegPerSec * dt, geom);
    if (geom && Number.isFinite(maxStep) && dist(raw, this.last) > maxStep) {
      return this._coast(dt, tMs); // sets interrupted; next real frame re-locks
    }

    // Live: smooth + update velocity for future coasting.
    const sm = this.oneEuro.filter(raw, tMs);
    this.vel.x += this.velAlpha * ((sm.x - this.last.x) / dt - this.vel.x);
    this.vel.y += this.velAlpha * ((sm.y - this.last.y) / dt - this.vel.y);
    this.last = { x: sm.x, y: sm.y };
    this.lastGoodMs = tMs;
    return { x: sm.x, y: sm.y, confidence: 1, predicted: false, state: 'live' };
  }

  _relock(raw, tMs) {
    this.oneEuro.reset();
    const sm = this.oneEuro.filter(raw, tMs); // first sample seeds at raw
    this.last = { x: sm.x, y: sm.y };
    this.vel = { x: 0, y: 0 };
    this.lastGoodMs = tMs;
    this.interrupted = false;
  }

  _coast(dt, tMs) {
    this.interrupted = true;
    if (!this.last || this.lastGoodMs == null) return null;
    const since = tMs - this.lastGoodMs;
    if (since > this.coastMs) return null; // coasted long enough with no pupil → fade out
    this.last = { x: this.last.x + this.vel.x * dt, y: this.last.y + this.vel.y * dt };
    return { x: this.last.x, y: this.last.y, confidence: Math.max(0, 1 - since / this.coastMs), predicted: true, state: 'coast' };
  }
}
