/**
 * analysis.js — Experimental vision-exploration analytics (prototype).
 *
 * ⚠️ EXPERIMENTAL / NOT DIAGNOSTIC. These functions look for *patterns* that may
 * be worth discussing with an eye-care professional — e.g. screen regions a child
 * doesn't look toward, or rhythmic eye oscillation. They are screening-style
 * heuristics on noisy ~30 fps webcam data, not measurements of a medical device.
 *
 * Inspired by what better eye-tracking software does (head-pose modelling,
 * confrontation-style field probes, nystagmus waveform analysis), adapted to a
 * webcam + the head-pose-robust gaze features we already extract.
 *
 * All functions are pure and unit-tested in Node.
 */

import { median } from './filters.js';

/** Range (max-min) of head-pose proxies over a set of pose samples. */
export function headMovementRange(poses) {
  if (!poses || !poses.length) return { yaw: 0, pitch: 0, roll: 0 };
  const range = (k) => {
    const xs = poses.map((p) => p[k]).filter(Number.isFinite);
    return xs.length ? Math.max(...xs) - Math.min(...xs) : 0;
  };
  return { yaw: range('yaw'), pitch: range('pitch'), roll: range('roll') };
}

/**
 * Build a peripheral "field" map from probe trials.
 * Each trial: { dir, angle, detected, rt(ms), headComp } where headComp is how
 * much the head turned (pose proxy) to acquire the target.
 *  - missed         : gaze never moved toward the target  -> region to explore
 *  - head           : needed a head turn to find it       -> peripheral weakness?
 *  - slow           : found it, but slowly
 *  - ok             : found quickly with eyes alone
 */
export function fieldMap(trials, opts = {}) {
  const headThresh = opts.headThresh ?? 0.08; // pose-proxy units ~ a noticeable head turn
  const slowMs = opts.slowMs ?? 600;
  const regions = (trials || []).map((t) => {
    let status;
    if (!t.detected) status = 'missed';
    else if ((t.headComp ?? 0) >= headThresh) status = 'head';
    else if (t.rt > slowMs) status = 'slow';
    else status = 'ok';
    return {
      dir: t.dir,
      angle: t.angle,
      detected: !!t.detected,
      rt: Number.isFinite(t.rt) ? Math.round(t.rt) : null,
      headComp: +(t.headComp ?? 0).toFixed(3),
      status,
    };
  });
  const detectedRts = regions.filter((r) => r.detected && r.rt != null).map((r) => r.rt);
  return {
    regions,
    summary: {
      total: regions.length,
      detected: regions.filter((r) => r.detected).length,
      missed: regions.filter((r) => r.status === 'missed').length,
      headCompensated: regions.filter((r) => r.status === 'head').length,
      slow: regions.filter((r) => r.status === 'slow').length,
      medianRtMs: detectedRts.length ? Math.round(median(detectedRts)) : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Nystagmus (experimental) — rhythmic eye oscillation during steady fixation.
// ---------------------------------------------------------------------------
function resampleUniform(series, fs) {
  const s = [...series].sort((a, b) => a.t - b.t);
  if (s.length < 8) return null;
  const t0 = s[0].t;
  const t1 = s[s.length - 1].t;
  const step = 1000 / fs;
  if (t1 - t0 < step * 12) return null;
  const out = [];
  let j = 0;
  for (let t = t0; t <= t1; t += step) {
    while (j < s.length - 2 && s[j + 1].t < t) j++;
    const a = s[j];
    const b = s[Math.min(j + 1, s.length - 1)];
    const span = b.t - a.t || 1;
    const frac = Math.max(0, Math.min(1, (t - a.t) / span));
    out.push(a.x + (b.x - a.x) * frac);
  }
  return out;
}

function detrendLinear(arr) {
  const n = arr.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += arr[i];
    sxx += i * i;
    sxy += i * arr[i];
  }
  const denom = n * sxx - sx * sx || 1;
  const slope = (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  return arr.map((v, i) => v - (slope * i + intercept));
}

/** Nearest-rank percentile of a numeric array (p in 0..100). */
function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  const i = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[i];
}

/** Replace isolated pupil-detector jumps (|x−median| > k·1.4826·MAD) with the median,
 *  so a glitch frame cannot masquerade as oscillation. Does NOT smooth the real signal. */
function rejectOutliers(arr, k = 4) {
  if (arr.length < 6) return arr.slice();
  const med = percentile(arr, 50);
  const madv = percentile(arr.map((x) => Math.abs(x - med)), 50);
  if (madv <= 0) return arr.slice();
  const lim = k * 1.4826 * madv; // 1.4826·MAD ≈ σ for normal noise
  return arr.map((x) => (Math.abs(x - med) > lim ? med : x));
}

/** High-pass by subtracting a centered moving average of width `win` — removes slow
 *  fixation drift (period > win) that would otherwise autocorrelate into a fake low-
 *  frequency oscillation, while preserving the nystagmus band. */
function highpass(arr, win) {
  const n = arr.length;
  if (win < 2 || n < win) return detrendLinear(arr);
  const half = Math.floor(win / 2);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) { s += arr[j]; c++; }
    out[i] = arr[i] - s / c;
  }
  return out;
}

/**
 * Detect rhythmic oscillation in a 1D fixation series via autocorrelation, and report
 * its peak-to-peak amplitude ("swing").
 * @param series [{t(ms), x}] eye position in the unit named by opts.unit ('deg'|'px').
 * @returns { freqHz, amplitude, std, strength, cycles, isOscillating, samples, unit, note }
 *   amplitude = robust peak-to-peak excursion (p95−p5) = the clinical "swing height"
 *   (top-to-bottom of the beat), in the series' unit.
 *
 * A STEADY eye must read as NOT oscillating, so the false-positive defenses are strict:
 *   - rejectOutliers drops isolated pupil-detector jumps,
 *   - highpass removes slow fixation drift (a big source of spurious autocorrelation),
 *   - flagging requires genuine rhythmicity (corr ≥ corrThresh) AND ≥ minCycles cycles
 *     AND a peak-to-peak swing above ampThresh.
 * Limits: a ~30 fps webcam resolves only ~1.5–12 Hz and is blind to tiny fast nystagmus.
 * Treat positives as "worth a proper clinical look", never confirmation.
 */
export function nystagmus(series, opts = {}) {
  const fs = opts.fs ?? 30;
  const minFreq = opts.minFreq ?? 2;
  const maxFreq = opts.maxFreq ?? 10;
  const ampThresh = opts.ampThresh ?? 0.012; // min peak-to-peak swing to flag
  const corrThresh = opts.corrThresh ?? 0.35; // rhythmicity gate
  const minCycles = opts.minCycles ?? 1; // need at least this many cycles in the window
  const unit = opts.unit || 'px';

  const r = resampleUniform(series || [], fs);
  if (!r) return { freqHz: null, amplitude: 0, std: 0, strength: 0, cycles: 0, isOscillating: false, samples: 0, unit, note: 'not enough steady data' };

  const x = highpass(rejectOutliers(r), Math.round(fs / minFreq)); // clean jumps, kill drift
  const n = x.length;
  const std = Math.sqrt(x.reduce((s, v) => s + v * v, 0) / n);
  const amplitude = percentile(x, 95) - percentile(x, 5); // robust peak-to-peak (the swing)

  const minLag = Math.max(2, Math.floor(fs / maxFreq));
  const maxLag = Math.min(n - 2, Math.floor(fs / minFreq));
  let c0 = 0;
  for (let i = 0; i < n; i++) c0 += x[i] * x[i];
  c0 = c0 || 1e-9;
  const corr = [];
  for (let lag = minLag; lag <= maxLag + 1; lag++) {
    let c = 0;
    for (let i = 0; i < n - lag; i++) c += x[i] * x[i + lag];
    corr[lag] = c / c0;
  }
  // First prominent local peak = fundamental. The global max can lock onto a harmonic
  // (2× the period → HALF the true frequency) for non-integer-sample periods (e.g. 4 Hz
  // at 30 fps = 7.5 samples). NB: no fall-back-to-strongest-lag — if nothing clears
  // corrThresh there is no rhythm, so we report none. Parabolic-interpolate for sub-Hz.
  let bestLag = 0;
  let bestCorr = 0;
  for (let lag = minLag + 1; lag <= maxLag; lag++) {
    if (corr[lag] > corr[lag - 1] && corr[lag] >= corr[lag + 1] && corr[lag] > corrThresh) {
      const a = corr[lag - 1];
      const b = corr[lag];
      const cc = corr[lag + 1];
      const denom = a - 2 * b + cc;
      const delta = denom ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - cc)) / denom)) : 0;
      bestLag = lag + delta;
      bestCorr = b;
      break;
    }
  }
  const freqHz = bestLag ? fs / bestLag : null;
  const cycles = freqHz ? freqHz * (n / fs) : 0;
  const isOscillating = !!(freqHz && bestCorr > corrThresh && cycles >= minCycles && amplitude > ampThresh);
  return {
    freqHz: freqHz ? +freqHz.toFixed(1) : null,
    amplitude: +amplitude.toFixed(3),
    std: +std.toFixed(3),
    strength: +bestCorr.toFixed(2),
    cycles: +cycles.toFixed(1),
    isOscillating,
    samples: n,
    unit,
    note: isOscillating ? 'rhythmic oscillation detected (experimental)' : 'no clear rhythmic oscillation',
  };
}

// ---------------------------------------------------------------------------
// Per-eye nystagmus tracking (head-mounted IR cameras).
//
// Measures the EYE'S OWN oscillation (degrees of eye rotation), not screen gaze —
// per eye, at several gaze positions (center/up/down/left/right), plus the eye-vs-
// eye difference (conjugacy). Built for LONGITUDINAL tracking of change over time,
// so it favours frequency (robust at 30 fps) and amplitude-in-degrees (good for
// relative change when the rig/distance stay constant). Amplitude-in-degrees uses a
// px-per-degree scale fit from the KNOWN fixation-dot positions (nystagmusTracker._scaleFor).
//
// ⚠️ Screening / tracking aid only — to SHARE with an eye-care professional. A 30 fps
// camera resolves only ~1.5–12 Hz and is amplitude-limited by pupil-detection noise;
// it is NOT a clinical measurement and never a diagnosis.
// ---------------------------------------------------------------------------

/** Convert one axis of a per-eye pupil-pixel series to an oscillation series in the
 *  target unit: degrees of eye rotation when pxPerDeg is known (from the 5 fixation
 *  positions), else relative pixels. Centered on the window mean (only the wiggle matters). */
function toAxisSeries(series, key, pxPerDeg) {
  const vals = (series || []).map((s) => (key === 'y' ? s.y : s.x));
  const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
  const div = pxPerDeg && pxPerDeg > 0 ? pxPerDeg : 1;
  return (series || []).map((s, i) => ({ t: s.t, x: (vals[i] - mean) / div }));
}

/**
 * Analyze one eye over one fixation window: horizontal & vertical nystagmus + quality.
 * @param pupilSeries [{t,x,y,conf}] RAW per-frame pupil center (px) at this gaze position.
 * @param scale { h, v } pixels-per-degree per axis, derived from the 5 KNOWN fixation
 *   positions (see nystagmusTracker) — robust, and independent of the 3D eye-model lock.
 *   A missing/zero axis falls back to relative px (unit:'px') instead of faking degrees.
 */
export function analyzeEyeWindow(pupilSeries, scale, opts = {}) {
  // minConf gates per-eye samples by s.conf = the IR pupil-detection goodness on a
  // 0..1 scale (ir.confidence). NOTE: a different quantity from the 0..100 per-frame
  // validity gated in scoring.js and the 0..1 session reliability in leaderboard.js —
  // don't cross the scales.
  const minConf = opts.minConf ?? 0.3;
  const all = pupilSeries || [];
  const valid = all.filter((s) => s && Number.isFinite(s.x) && Number.isFinite(s.y) && (s.conf == null || s.conf >= minConf));
  const durS = valid.length ? (valid[valid.length - 1].t - valid[0].t) / 1000 : 0;
  const sh = scale && scale.h > 0 ? scale.h : null;
  const sv = scale && scale.v > 0 ? scale.v : null;
  // ALL-OR-NOTHING units per window: report degrees only if BOTH axes have a real scale,
  // else BOTH axes fall back to px. Mixing deg on one axis and px on the other would make
  // the per-eye max/null and the longitudinal trend silently compare and jump between units.
  const degScale = !!(sh && sv);
  const quality = {
    n: valid.length,
    validFrac: all.length ? +(valid.length / all.length).toFixed(2) : 0,
    durationS: +durS.toFixed(1),
    pxPerDegH: degScale ? +sh.toFixed(2) : null,
    pxPerDegV: degScale ? +sv.toFixed(2) : null,
    degScale,
  };
  // The rhythmicity gate (corrThresh) is the real defense against noise; the amplitude
  // gate is a low secondary floor at the webcam noise level — kept low so genuinely small
  // (but rhythmic) nystagmus still flags. minCycles 2 so a slow beat in a short/blinky
  // window isn't dropped. Both, plus ampThreshDeg, are conservative defaults to TUNE on-rig.
  const run = (key, pxPerDeg) => nystagmus(toAxisSeries(valid, key, pxPerDeg), {
    ...opts,
    unit: pxPerDeg ? 'deg' : 'px',
    ampThresh: pxPerDeg ? (opts.ampThreshDeg ?? 0.3) : (opts.ampThreshPx ?? 1.5),
    minFreq: opts.minFreq ?? 1.5,
    maxFreq: opts.maxFreq ?? 12,
    corrThresh: opts.corrThresh ?? 0.5,
    minCycles: opts.minCycles ?? 2,
  });
  const hRes = run('x', degScale ? sh : null);
  const vRes = run('y', degScale ? sv : null);
  // UNSTABLE-detection flag: a steady fixation that "swings" more than maxSwingDeg is far
  // beyond real fixational eye movement — it's a jumpy pupil detector (poor camera/exposure/
  // focus). Mark it so the numbers aren't trusted (excluded from dissociation; surfaced in UI).
  quality.unstable = degScale && Math.max(hRes.amplitude || 0, vRes.amplitude || 0) > (opts.maxSwingDeg ?? 6);
  return { quality, h: hRes, v: vRes };
}

/**
 * Analyze a full nystagmus session: per-eye, per-gaze-position swing (peak-to-peak
 * degrees) + the eye-vs-eye difference (conjugacy), and per-eye + overall summaries.
 * @param session { scale:{left:{h,v},right:{h,v}}, positions:[{key,left:[{t,x,y,conf}],right:[...]}] }
 *   scale = per-eye px-per-degree from the 5 fixation positions (nystagmusTracker).
 * @returns { positions, perEye:{left,right}, summary }
 */
export function analyzeNystagmusSession(session, opts = {}) {
  const positions = session.positions || [];
  const scale = session.scale || { left: null, right: null };
  const dissocAmpDeg = opts.dissocAmpDeg ?? 1.0; // eye-vs-eye SWING difference (deg) → dissociation

  const out = { positions: [], perEye: { left: null, right: null }, summary: null };
  const diff = (a, b) => ({
    ampDiff: +Math.abs((a.amplitude || 0) - (b.amplitude || 0)).toFixed(2),
    freqDiffHz: a.freqHz != null && b.freqHz != null ? +Math.abs(a.freqHz - b.freqHz).toFixed(1) : null,
    bothOscillating: !!(a.isOscillating && b.isOscillating),
  });
  for (const pos of positions) {
    const L = analyzeEyeWindow(pos.left, scale.left, opts);
    const R = analyzeEyeWindow(pos.right, scale.right, opts);
    const conjugacy = { h: diff(L.h, R.h), v: diff(L.v, R.v) };
    // Dissociation is only meaningful when (a) both eyes are in real degrees, (b) both
    // eyes had STABLE detection here (a jumpy camera otherwise fakes a huge swing diff),
    // and (c) at least one eye actually OSCILLATES on that axis — there is no
    // "dissociated nystagmus" without nystagmus.
    const ok = L.quality.degScale && R.quality.degScale && !L.quality.unstable && !R.quality.unstable;
    const axisDissoc = (d, a, b) => (a.isOscillating || b.isOscillating) && d.ampDiff >= dissocAmpDeg;
    conjugacy.dissociated = ok && (axisDissoc(conjugacy.h, L.h, R.h) || axisDissoc(conjugacy.v, L.v, R.v));
    out.positions.push({ key: pos.key, left: L, right: R, conjugacy });
  }

  const eyeSummary = (side) => {
    const rows = out.positions.map((p) => ({ key: p.key, ...p[side] }));
    const oscAxes = rows.flatMap((r) => [r.h, r.v]).filter((a) => a.isOscillating && a.freqHz != null);
    const freqs = oscAxes.map((a) => a.freqHz);
    let nullPos = null;
    let nullAmp = Infinity;
    let maxAmp = 0;
    for (const r of rows) {
      const a = Math.max(r.h.amplitude || 0, r.v.amplitude || 0);
      if (a > maxAmp) maxAmp = a;
      if (a < nullAmp) { nullAmp = a; nullPos = r.key; }
    }
    return {
      medianFreqHz: freqs.length ? +median(freqs).toFixed(1) : null,
      maxAmplitude: +maxAmp.toFixed(2),
      nullPosition: nullPos,
      oscillatingPositions: rows.filter((r) => r.h.isOscillating || r.v.isOscillating).map((r) => r.key),
    };
  };
  out.perEye.left = eyeSummary('left');
  out.perEye.right = eyeSummary('right');

  const quals = out.positions.flatMap((p) => [p.left.quality.validFrac, p.right.quality.validFrac]);
  const meanQual = quals.length ? quals.reduce((a, b) => a + b, 0) / quals.length : 0;
  // degReady = every window has a real px→deg scale for both eyes; otherwise the swing
  // numbers are relative pixels and must not be read as absolute degrees.
  const degReady = positions.length > 0 && out.positions.every((p) => p.left.quality.degScale && p.right.quality.degScale);
  const unstableEyes = [
    out.positions.some((p) => p.left.quality.unstable) ? 'left' : null,
    out.positions.some((p) => p.right.quality.unstable) ? 'right' : null,
  ].filter(Boolean);
  out.summary = {
    quality: +meanQual.toFixed(2),
    reliable: meanQual >= 0.6 && degReady && unstableEyes.length === 0,
    degScale: degReady,
    unstableEyes, // e.g. ['right'] when a camera's pupil detection was jumping — numbers unreliable
    anyDissociation: out.positions.some((p) => p.conjugacy.dissociated),
    leftMaxAmpDeg: out.perEye.left.maxAmplitude,
    rightMaxAmpDeg: out.perEye.right.maxAmplitude,
    note: 'Screening / tracking aid — share with your eye-care professional. Not a diagnosis.',
  };
  return out;
}
