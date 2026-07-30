/**
 * filters.js — Lightweight signal filters.
 *
 * The 1-Euro filter is the workhorse for live gaze smoothing: it suppresses
 * landmark jitter when the eye is still but adapts (low lag) when the eye moves
 * fast — exactly what we want so we don't smear out saccade onsets.
 *
 * Reference: Casiez, Roussel & Vogel, "1€ Filter" (CHI 2012).
 */

export class OneEuroFilter {
  constructor({ minCutoff = 1.0, beta = 0.0, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  _alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(x, tMs) {
    if (this.xPrev == null) {
      this.xPrev = x;
      this.tPrev = tMs;
      return x;
    }
    let dt = (tMs - this.tPrev) / 1000;
    if (!(dt > 0)) dt = 1 / 60; // guard against zero / out-of-order timestamps
    this.tPrev = tMs;

    const dx = (x - this.xPrev) / dt;
    const aD = this._alpha(this.dCutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    this.dxPrev = dxHat;

    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const a = this._alpha(cutoff, dt);
    const xHat = a * x + (1 - a) * this.xPrev;
    this.xPrev = xHat;
    return xHat;
  }

  reset() {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }
}

/** Pairs two 1-Euro filters for a 2D point {x,y}. */
export class OneEuro2D {
  constructor(opts) {
    this.fx = new OneEuroFilter(opts);
    this.fy = new OneEuroFilter(opts);
  }
  filter(p, tMs) {
    return { x: this.fx.filter(p.x, tMs), y: this.fy.filter(p.y, tMs) };
  }
  reset() {
    this.fx.reset();
    this.fy.reset();
  }
}

/** Simple exponential moving average for scalar signals. */
export class EMA {
  constructor(alpha = 0.3) {
    this.alpha = alpha;
    this.value = null;
  }
  push(x) {
    this.value = this.value == null ? x : this.alpha * x + (1 - this.alpha) * this.value;
    return this.value;
  }
  reset() {
    this.value = null;
  }
}

/** Centered moving average over a numeric array (odd window). NaN-safe. */
export function movingAverage(arr, window = 5) {
  const half = Math.floor(window / 2);
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let sum = 0;
    let n = 0;
    for (let k = -half; k <= half; k++) {
      const j = i + k;
      if (j >= 0 && j < arr.length && Number.isFinite(arr[j])) {
        sum += arr[j];
        n++;
      }
    }
    out[i] = n ? sum / n : arr[i];
  }
  return out;
}

/**
 * Central-difference velocity of a series sampled on a uniform time grid.
 * Returns an array the same length (endpoints use forward/backward differences).
 * dt is in seconds.
 */
export function centralDiff(values, dt) {
  const n = values.length;
  const v = new Array(n).fill(0);
  if (n < 2) return v;
  v[0] = (values[1] - values[0]) / dt;
  v[n - 1] = (values[n - 1] - values[n - 2]) / dt;
  for (let i = 1; i < n - 1; i++) {
    v[i] = (values[i + 1] - values[i - 1]) / (2 * dt);
  }
  return v;
}

/** Median of a numeric array (robust aggregate). Returns NaN for empty input. */
export function median(arr) {
  const a = arr.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return NaN;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/** Median absolute deviation — robust spread measure. */
export function mad(arr) {
  const m = median(arr);
  return median(arr.map((x) => Math.abs(x - m)));
}

/** Interquartile range. */
export function iqr(arr) {
  const a = arr.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (a.length < 4) return 0;
  const q = (p) => {
    const idx = (a.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return a[lo] + (a[hi] - a[lo]) * (idx - lo);
  };
  return q(0.75) - q(0.25);
}
