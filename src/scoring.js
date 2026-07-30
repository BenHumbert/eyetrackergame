/**
 * scoring.js — Turns a session's raw (gaze, target, iris) time series + discrete
 * trial events into clinically-meaningful metrics, normalizes them to stable
 * 0–100 subscores against fixed clinical anchors, and combines them into the
 * per-exercise "Optic Score".
 *
 * Design notes baked in from the research:
 *  - Webcam absolute gaze accuracy is only ~2°, so we score RELATIVE/DYNAMIC
 *    signals (velocity, timing, direction, gain) that survive a constant offset.
 *  - Everything is computed in degrees of visual angle (via geometry) so scores
 *    are comparable across screens and seating distances.
 *  - Normalization uses fixed clinical anchors (NOT per-session min/max) plus
 *    reliability shrinkage, so the same performance yields the same score over
 *    time and noisy short trials can't produce inflated extremes.
 */

import { SCORING, TRACKING } from './config.js';
import { median, mad, iqr, centralDiff, movingAverage } from './filters.js';
import { pxToDeg, degToPx, dist } from './geometry.js';

// Per-FRAME tracking validity, stored 0..100 = round(frame.confidence*100). A frame is
// usable for scoring at/above this. NOTE: distinct quantity+scale from the 0..1 session
// reliability (leaderboard.js MIN_SESSION_RELIABILITY) and the 0..1 IR pupil goodness
// (analysis.js minConf) — don't cross the scales.
const MIN_SAMPLE_VALIDITY = 50;

// ---------------------------------------------------------------------------
// Preprocessing: validity + resampling to a uniform grid, split at gaps.
// ---------------------------------------------------------------------------
function resampleSegments(samples, fields, fs = TRACKING.resampleHz, maxGapMs = TRACKING.maxGapMs) {
  const total = samples.length;
  const valid = samples.filter((s) => s.confidence >= MIN_SAMPLE_VALIDITY && !s.trackingLost);
  const validRatio = total ? valid.length / total : 0;

  // Split valid samples into contiguous segments (gap-aware).
  const groups = [];
  let cur = [];
  let gapCount = 0;
  for (let i = 0; i < valid.length; i++) {
    if (cur.length && valid[i].ts - cur[cur.length - 1].ts > maxGapMs) {
      groups.push(cur);
      cur = [];
      gapCount++;
    }
    cur.push(valid[i]);
  }
  if (cur.length) groups.push(cur);

  const stepMs = 1000 / fs;
  const segments = [];
  for (const g of groups) {
    if (g.length < 3) continue;
    const t0 = g[0].ts;
    const t1 = g[g.length - 1].ts;
    if (t1 - t0 < 2 * stepMs) continue;
    const grid = { t: [] };
    for (const f of fields) grid[f] = [];
    let j = 0;
    for (let tg = t0; tg <= t1; tg += stepMs) {
      while (j < g.length - 2 && g[j + 1].ts < tg) j++;
      const a = g[j];
      const b = g[Math.min(j + 1, g.length - 1)];
      const span = b.ts - a.ts || 1;
      const frac = Math.max(0, Math.min(1, (tg - a.ts) / span));
      grid.t.push(tg);
      for (const f of fields) grid[f].push(a[f] + (b[f] - a[f]) * frac);
    }
    segments.push(grid);
  }
  return { segments, validRatio, gapCount, sampleCount: total, fs };
}

// ---------------------------------------------------------------------------
// Smooth pursuit
// ---------------------------------------------------------------------------
function crossCorrLagSamples(g, t, maxLag) {
  const n = Math.min(g.length, t.length);
  if (n < 8) return 0;
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const mg = mean(g);
  const mt = mean(t);
  let bestLag = 0;
  let best = -Infinity;
  for (let k = -maxLag; k <= maxLag; k++) {
    let num = 0;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      const ti = i - k;
      if (ti < 0 || ti >= n) continue;
      num += (g[i] - mg) * (t[ti] - mt);
      cnt++;
    }
    if (cnt > 4 && num / cnt > best) {
      best = num / cnt;
      bestLag = k;
    }
  }
  return bestLag; // positive => gaze lags target
}

function computePursuit(samples, geom) {
  const { segments, validRatio, gapCount, sampleCount, fs } =
    resampleSegments(samples, ['gazeX', 'gazeY', 'targetX', 'targetY']);
  const dt = 1 / fs;
  const tgtSpeedGate = degToPx(1.5, geom); // ignore turnarounds
  const catchSpeedGate = degToPx(30, geom);
  const onTrackGate = degToPx(3, geom);
  const maxLag = Math.round(0.3 * fs);

  const gains = [];
  const errsPx = [];
  let onTrack = 0;
  let totalPts = 0;
  let catchEvents = 0;
  let trackSec = 0;
  let lagWeighted = 0;
  let lagWeight = 0;

  for (const seg of segments) {
    const n = seg.t.length;
    if (n < 8) continue;
    trackSec += (seg.t[n - 1] - seg.t[0]) / 1000;

    const gvx = centralDiff(seg.gazeX, dt);
    const gvy = centralDiff(seg.gazeY, dt);
    const tvx = centralDiff(seg.targetX, dt);
    const tvy = centralDiff(seg.targetY, dt);

    // Cross-correlation lag on the axis with the larger target excursion.
    const tRangeX = Math.max(...seg.targetX) - Math.min(...seg.targetX);
    const tRangeY = Math.max(...seg.targetY) - Math.min(...seg.targetY);
    const lag =
      tRangeX >= tRangeY
        ? crossCorrLagSamples(seg.gazeX, seg.targetX, maxLag)
        : crossCorrLagSamples(seg.gazeY, seg.targetY, maxLag);
    lagWeighted += Math.abs(lag) * n;
    lagWeight += n;

    let inCatch = false;
    for (let i = 0; i < n; i++) {
      const gSpeed = Math.hypot(gvx[i], gvy[i]);
      const tSpeed = Math.hypot(tvx[i], tvy[i]);

      if (tSpeed > tgtSpeedGate) gains.push(gSpeed / tSpeed);

      // Position error, lag-corrected.
      const ti = i - lag;
      if (ti >= 0 && ti < n) {
        const e = Math.hypot(seg.gazeX[i] - seg.targetX[ti], seg.gazeY[i] - seg.targetY[ti]);
        errsPx.push(e);
        totalPts++;
        if (e < onTrackGate) onTrack++;
      }

      // Catch-up saccade detection.
      const fast = gSpeed > catchSpeedGate && gSpeed > 3 * Math.max(tSpeed, 1e-6);
      if (fast && !inCatch) {
        catchEvents++;
        inCatch = true;
      } else if (!fast) {
        inCatch = false;
      }
    }
  }

  const lagMs = lagWeight ? (lagWeighted / lagWeight) * (1000 / fs) : NaN;
  const metrics = {
    pursuitGain: { rawValue: gains.length ? median(gains) : NaN, unit: '', nTrialsUsed: gains.length, nTrialsRejected: 0 },
    rmsTrackingError: {
      rawValue: errsPx.length ? pxToDeg(Math.sqrt(errsPx.reduce((s, e) => s + e * e, 0) / errsPx.length), geom) : NaN,
      unit: 'deg', nTrialsUsed: errsPx.length, nTrialsRejected: 0,
    },
    crossCorrLag: { rawValue: lagMs, unit: 'ms', nTrialsUsed: segments.length, nTrialsRejected: 0 },
    catchUpRate: { rawValue: trackSec ? catchEvents / trackSec : NaN, unit: '/s', nTrialsUsed: Math.round(trackSec), nTrialsRejected: 0 },
    pursuitOnTrackPct: { rawValue: totalPts ? (100 * onTrack) / totalPts : NaN, unit: '%', nTrialsUsed: totalPts, nTrialsRejected: 0 },
  };
  return { metrics, perTrial: [], quality: { validRatio, gapCount, sampleCount } };
}

// ---------------------------------------------------------------------------
// Saccades
// ---------------------------------------------------------------------------
function analyzeSaccadeTrial(win, trial, geom, cfg) {
  // win: raw valid samples between this jump and the next.
  const onsetGate = degToPx(30, geom); // px/s speed threshold for saccade onset
  const settleGate = degToPx(2, geom);
  const to = { x: trial.toX, y: trial.toY };
  const from = { x: trial.fromX, y: trial.fromY };
  const required = dist(from, to) || 1;
  const dirReq = { x: to.x - from.x, y: to.y - from.y };

  // Find onset: first sample whose instantaneous speed crosses threshold AND
  // moves toward the target.
  let onsetIdx = -1;
  for (let i = 1; i < win.length; i++) {
    const ddt = (win[i].ts - win[i - 1].ts) / 1000 || 1 / 30;
    const vx = (win[i].gazeX - win[i - 1].gazeX) / ddt;
    const vy = (win[i].gazeY - win[i - 1].gazeY) / ddt;
    const speed = Math.hypot(vx, vy);
    const toward = vx * dirReq.x + vy * dirReq.y > 0;
    if (speed > onsetGate && toward) {
      onsetIdx = i;
      break;
    }
  }
  if (onsetIdx < 0) return { rejected: true, reason: 'no-onset' };
  const latency = win[onsetIdx].ts - trial.tAppear;
  if (latency < cfg.anticipatoryMs) return { rejected: true, reason: 'anticipatory', latency };
  if (latency > cfg.timeoutMs) return { rejected: true, reason: 'timeout', latency };

  // Primary saccade: advance while speed stays high; landing = where it settles.
  let i = onsetIdx;
  for (; i < win.length - 1; i++) {
    const ddt = (win[i + 1].ts - win[i].ts) / 1000 || 1 / 30;
    const vx = (win[i + 1].gazeX - win[i].gazeX) / ddt;
    const vy = (win[i + 1].gazeY - win[i].gazeY) / ddt;
    if (Math.hypot(vx, vy) < onsetGate) break;
  }
  const landing = { x: win[i].gazeX, y: win[i].gazeY };
  const primaryAmp = dist(from, landing);
  const amplitudeGain = primaryAmp / required;
  const directionOk = (landing.x - from.x) * dirReq.x + (landing.y - from.y) * dirReq.y > 0;

  // Settle window: does gaze stabilise within 2° of target within 400 ms?
  const settleEnd = win[i].ts + 400;
  let settledErr = dist(landing, to);
  let corrective = 0;
  let prevFast = false;
  for (let k = i; k < win.length && win[k].ts <= settleEnd; k++) {
    settledErr = Math.min(settledErr, dist({ x: win[k].gazeX, y: win[k].gazeY }, to));
    if (k > i) {
      const ddt = (win[k].ts - win[k - 1].ts) / 1000 || 1 / 30;
      const vx = (win[k].gazeX - win[k - 1].gazeX) / ddt;
      const vy = (win[k].gazeY - win[k - 1].gazeY) / ddt;
      const fast = Math.hypot(vx, vy) > onsetGate;
      if (fast && !prevFast) corrective++;
      prevFast = fast;
    }
  }
  const onTarget = settledErr < settleGate;
  return {
    rejected: false,
    latency,
    amplitudeGain,
    onTarget,
    corrective,
    directionOk,
    finalAccuracyDeg: pxToDeg(settledErr, geom),
  };
}

function computeSaccades(samples, trials, geom, cfg) {
  const valid = samples.filter((s) => s.confidence >= MIN_SAMPLE_VALIDITY && !s.trackingLost);
  const validRatio = samples.length ? valid.length / samples.length : 0;
  const used = [];
  const perTrial = [];
  let rejected = 0;

  for (let t = 0; t < trials.length; t++) {
    const trial = trials[t];
    const tEnd = t + 1 < trials.length ? trials[t + 1].tAppear : trial.tAppear + 1500;
    const win = valid.filter((s) => s.ts >= trial.tAppear && s.ts <= tEnd);
    if (win.length < 3) {
      rejected++;
      perTrial.push({ index: t, rejected: true, reason: 'no-data' });
      continue;
    }
    const r = analyzeSaccadeTrial(win, trial, geom, cfg);
    perTrial.push({ index: t, ...r });
    if (r.rejected) rejected++;
    else used.push(r);
  }

  const lat = used.map((r) => r.latency);
  const ampErr = used.map((r) => Math.abs(r.amplitudeGain - 1));
  const onTargetPct = used.length ? (100 * used.filter((r) => r.onTarget).length) / used.length : NaN;
  const dirErrPct = used.length ? (100 * used.filter((r) => !r.directionOk).length) / used.length : NaN;
  const corr = used.map((r) => r.corrective);

  const metrics = {
    latency: { rawValue: lat.length ? median(lat) : NaN, unit: 'ms', nTrialsUsed: lat.length, nTrialsRejected: rejected },
    amplitudeGain: { rawValue: used.length ? median(used.map((r) => r.amplitudeGain)) : NaN, unit: '', nTrialsUsed: used.length, nTrialsRejected: rejected },
    percentOnTarget: { rawValue: onTargetPct, unit: '%', nTrialsUsed: used.length, nTrialsRejected: rejected },
    correctiveSaccades: { rawValue: corr.length ? median(corr) : NaN, unit: '/trial', nTrialsUsed: corr.length, nTrialsRejected: rejected },
    directionErrorRate: { rawValue: dirErrPct, unit: '%', nTrialsUsed: used.length, nTrialsRejected: rejected },
  };
  return { metrics, perTrial, quality: { validRatio, gapCount: 0 /* trial-windowed scoring: no continuous-gap splitting */, sampleCount: samples.length } };
}

// ---------------------------------------------------------------------------
// Four-square
// ---------------------------------------------------------------------------
function inBox(p, box) {
  return p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h;
}

function computeFourSquare(samples, trials, geom, cfg) {
  const valid = samples.filter((s) => s.confidence >= MIN_SAMPLE_VALIDITY && !s.trackingLost);
  const validRatio = samples.length ? valid.length / samples.length : 0;
  const dwellMs = cfg.dwellMs;
  const rts = [];
  const perTrial = [];
  let hits = 0;
  let misdirects = 0;
  let usedCount = 0;
  let rejected = 0;

  for (let t = 0; t < trials.length; t++) {
    const trial = trials[t];
    const tEnd = t + 1 < trials.length ? trials[t + 1].tAppear : trial.tAppear + 2500;
    const win = valid.filter((s) => s.ts >= trial.tAppear && s.ts <= tEnd);
    if (win.length < 3) {
      rejected++;
      perTrial.push({ index: t, rejected: true });
      continue;
    }
    // At trial start the gaze is still resting in the PREVIOUSLY-lit corner, so
    // ignore that starting quadrant and measure the first NEW quadrant entered.
    const quadrantOf = (s) => {
      const p = { x: s.gazeX, y: s.gazeY };
      for (let qi = 0; qi < trial.boxes.length; qi++) if (inBox(p, trial.boxes[qi])) return qi;
      return -1;
    };
    const startQ = quadrantOf(win[0]);
    // If the gaze already happens to rest in the target quadrant we cannot time
    // a saccade to it — skip the trial rather than score it as instant.
    if (startQ === trial.quadrant) {
      rejected++;
      perTrial.push({ index: t, rejected: true, reason: 'already-on-target' });
      continue;
    }
    let firstQuadrant = -1;
    let rt = NaN;
    let dwellStart = null;
    let dwellQ = -1;
    for (const s of win) {
      const q = quadrantOf(s);
      if (q === -1 || q === startQ) {
        dwellStart = null;
        dwellQ = -1;
        continue;
      }
      if (q !== dwellQ) {
        dwellQ = q;
        dwellStart = s.ts;
      } else if (s.ts - dwellStart >= dwellMs) {
        firstQuadrant = q;
        rt = dwellStart - trial.tAppear;
        break;
      }
    }
    if (firstQuadrant === -1) {
      rejected++;
      perTrial.push({ index: t, rejected: true, reason: 'no-fixation' });
      continue;
    }
    usedCount++;
    const hit = firstQuadrant === trial.quadrant;
    if (hit) {
      hits++;
      if (rt >= 0) rts.push(rt);
    } else {
      misdirects++;
    }
    perTrial.push({ index: t, rejected: false, quadrant: trial.quadrant, landed: firstQuadrant, hit, rt });
  }

  const medRt = rts.length ? median(rts) : NaN;
  const rtIqr = iqr(rts);
  const metrics = {
    reactionTime: { rawValue: medRt, unit: 'ms', nTrialsUsed: rts.length, nTrialsRejected: rejected },
    quadrantAccuracy: { rawValue: usedCount ? (100 * hits) / usedCount : NaN, unit: '%', nTrialsUsed: usedCount, nTrialsRejected: rejected },
    rtConsistency: {
      rawValue: rts.length >= 3 && medRt ? 100 * Math.max(0, 1 - rtIqr / medRt) : NaN,
      unit: '', nTrialsUsed: rts.length, nTrialsRejected: rejected,
    },
  };
  return { metrics, perTrial, quality: { validRatio, gapCount: 0 /* trial-windowed scoring: no continuous-gap splitting */, sampleCount: samples.length, misdirects } };
}

// ---------------------------------------------------------------------------
// Pencil pushups / convergence
// ---------------------------------------------------------------------------
function pearson(xs, ys) {
  const n = xs.length;
  if (n < 4) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  const d = Math.sqrt(sxx * syy) || 1e-9;
  return sxy / d;
}

function computePencil(samples, trials, geom, cfg, startCm) {
  const valid = samples.filter(
    (s) => s.confidence >= MIN_SAMPLE_VALIDITY && !s.trackingLost && s.irisLX && s.irisRX
  );
  const validRatio = samples.length ? valid.length / samples.length : 0;

  const npcs = [];
  const recoveries = [];
  const trends = [];
  const smooths = [];
  const perTrial = [];

  // Each "trial" is one rep with an approach phase and a retreat phase.
  for (let t = 0; t < trials.length; t++) {
    const rep = trials[t];
    const approach = valid.filter((s) => s.ts >= rep.approachStart && s.ts <= rep.approachEnd);
    if (approach.length < 5) {
      perTrial.push({ index: t, rejected: true });
      continue;
    }
    const interIris = approach.map((s) => Math.hypot(s.irisLX - s.irisRX, s.irisLY - s.irisRY));
    const distCm = approach.map((s) => s.targetDistCm);
    const smoothIris = movingAverage(interIris, 5);

    // Convergence trend: as the target nears (distCm down), inter-iris should
    // drop. r between interIris and distCm is high positive for good convergence.
    const r = pearson(smoothIris, distCm);
    trends.push(Math.max(0, r) * 100);

    // Break detection: walk inward; flag first sustained reversal (eyes diverge).
    let breakCm = cfg ? cfg.minCm : 2;
    let broke = false;
    let minSeen = Infinity;
    let divergeStart = null;
    for (let i = 1; i < smoothIris.length; i++) {
      minSeen = Math.min(minSeen, smoothIris[i]);
      if (smoothIris[i] - minSeen > cfg.breakThresholdPx) {
        if (divergeStart == null) divergeStart = approach[i].ts;
        else if (approach[i].ts - divergeStart >= cfg.breakHoldMs) {
          breakCm = distCm[i];
          broke = true;
          break;
        }
      } else {
        divergeStart = null;
      }
    }
    npcs.push(breakCm);

    // Smoothness from normalised jerk of the inter-iris signal.
    const v = centralDiff(smoothIris, 1 / 30);
    const a = centralDiff(v, 1 / 30);
    const j = centralDiff(a, 1 / 30);
    const jerkRms = Math.sqrt(j.reduce((s, x) => s + x * x, 0) / j.length) || 0;
    const range = Math.max(...smoothIris) - Math.min(...smoothIris) || 1;
    const smooth = 100 * Math.max(0, 1 - Math.min(1, jerkRms / (range * 30)));
    smooths.push(smooth);

    // Recovery: on retreat, distance where inter-iris returns toward converged.
    const retreat = valid.filter((s) => s.ts > rep.approachEnd && s.ts <= rep.retreatEnd);
    let recoveryCm = NaN;
    if (retreat.length > 3) {
      const converged = Math.min(...smoothIris);
      for (const s of retreat) {
        const ii = Math.hypot(s.irisLX - s.irisRX, s.irisLY - s.irisRY);
        if (ii <= converged + cfg.breakThresholdPx) {
          recoveryCm = s.targetDistCm;
          break;
        }
      }
    }
    if (Number.isFinite(recoveryCm)) recoveries.push(recoveryCm);
    perTrial.push({ index: t, rejected: false, npcCm: breakCm, broke, recoveryCm });
  }

  const recoveryScore = recoveries.length
    ? 100 * Math.max(0, Math.min(1, 1 - (median(recoveries) - 5) / 15))
    : NaN;

  const metrics = {
    npcCm: { rawValue: npcs.length ? median(npcs) : NaN, unit: 'cm', nTrialsUsed: npcs.length, nTrialsRejected: trials.length - npcs.length },
    convergenceSmoothness: { rawValue: smooths.length ? median(smooths) : NaN, unit: '', nTrialsUsed: smooths.length, nTrialsRejected: 0 },
    interIrisTrend: { rawValue: trends.length ? median(trends) : NaN, unit: '', nTrialsUsed: trends.length, nTrialsRejected: 0 },
    recoveryScore: { rawValue: recoveryScore, unit: '', nTrialsUsed: recoveries.length, nTrialsRejected: 0 },
  };
  return { metrics, perTrial, quality: { validRatio, gapCount: 0 /* trial-windowed scoring: no continuous-gap splitting */, sampleCount: samples.length } };
}

// ---------------------------------------------------------------------------
// Normalization + composite
// ---------------------------------------------------------------------------
export function normalizeMetric(key, rawValue) {
  const cfg = SCORING.metrics[key];
  if (!cfg || !Number.isFinite(rawValue)) return null;
  if (cfg.mapping === 'direct') {
    let v = Math.max(0, Math.min(100, rawValue));
    if (cfg.floorPct != null) v = Math.max(0, (100 * (v - cfg.floorPct)) / (100 - cfg.floorPct));
    return Math.max(0, Math.min(100, v));
  }
  let err;
  if (cfg.dir === 'ideal1') err = Math.abs(rawValue - 1);
  else if (cfg.dir === 'lower') err = Math.max(0, rawValue - (cfg.floor ?? 0));
  else err = 0;

  if (cfg.mapping === 'exp') return 100 * Math.exp(-err / cfg.scale);
  if (cfg.mapping === 'lin') return 100 * Math.max(0, 1 - Math.min(1, err / cfg.maxErr));
  return null;
}

function shrink(subscoreRaw, validRatio, nTrialsUsed) {
  if (subscoreRaw == null) return { reliability: 0, subscore: null };
  const reliability =
    Math.max(0, Math.min(1, validRatio)) * (nTrialsUsed / (nTrialsUsed + SCORING.kTrials));
  const subscore = reliability * subscoreRaw + (1 - reliability) * SCORING.priorScore;
  return { reliability, subscore: Math.round(Math.max(0, Math.min(100, subscore))) };
}

/**
 * Compose the per-exercise Optic Score + per-metric subscores from a map of metric
 * records under the CURRENT SCORING anchors. Each metric record needs only
 * { rawValue, unit, nTrialsUsed, nTrialsRejected }. Shared by computeSession (live
 * scoring) and rescoreFromMetrics (re-leveling stored sessions after an anchor
 * change) so the two can never drift apart.
 * @returns { opticExercise, confidence, metrics, qualityFlag }
 */
function composeOptic(exerciseType, metrics, validRatio) {
  const weights = SCORING.exerciseWeights[exerciseType];
  const lowTracking = validRatio < SCORING.minValidRatio;

  const out = {};
  const reliabilities = [];
  let wSum = 0;
  let wScore = 0;
  let validSubscores = 0;

  for (const key of Object.keys(weights)) {
    const m = metrics[key];
    if (!m) continue;
    const subscoreRaw = normalizeMetric(key, m.rawValue);
    const { reliability, subscore } = shrink(subscoreRaw, validRatio, m.nTrialsUsed);
    const insufficient = m.nTrialsUsed < 1 || subscoreRaw == null;
    const qualityFlag = insufficient ? 'insufficient_trials' : lowTracking ? 'low_tracking' : 'ok';
    const usable = qualityFlag === 'ok' && subscore != null;

    out[key] = {
      rawValue: Number.isFinite(m.rawValue) ? +m.rawValue.toFixed(3) : null,
      unit: m.unit,
      weight: weights[key],
      subscoreRaw: subscoreRaw == null ? null : Math.round(subscoreRaw),
      subscore: usable ? subscore : null,
      reliability: +reliability.toFixed(2),
      nTrialsUsed: m.nTrialsUsed,
      nTrialsRejected: m.nTrialsRejected,
      qualityFlag,
    };
    if (usable) {
      wSum += weights[key];
      wScore += weights[key] * subscore;
      reliabilities.push(reliability);
      validSubscores++;
    }
  }

  let opticExercise = null;
  let qualityFlag = lowTracking ? 'low_tracking' : 'ok';
  if (validSubscores < SCORING.minSubscores || validRatio < SCORING.minValidRatio) {
    opticExercise = null;
    if (qualityFlag === 'ok') qualityFlag = 'insufficient_trials';
  } else {
    opticExercise = Math.round(wScore / wSum);
  }
  const confidence = reliabilities.length
    ? +(reliabilities.reduce((a, b) => a + b, 0) / reliabilities.length).toFixed(2)
    : 0;

  return { opticExercise, confidence, metrics: out, qualityFlag };
}

/**
 * Public entry point.
 * @param exerciseType  'smoothPursuit'|'saccades'|'fourSquare'|'pencilPushups'
 * @param ctx { samples, trials, geom, cfg, startCm }
 * @returns full metrics record { opticExercise, confidence, quality, metrics, perTrial }
 */
export function computeSession(exerciseType, { samples, trials = [], geom, cfg, startCm }) {
  let result;
  if (exerciseType === 'smoothPursuit') result = computePursuit(samples, geom);
  else if (exerciseType === 'saccades') result = computeSaccades(samples, trials, geom, cfg);
  else if (exerciseType === 'fourSquare') result = computeFourSquare(samples, trials, geom, cfg);
  else if (exerciseType === 'pencilPushups') result = computePencil(samples, trials, geom, cfg, startCm);
  else throw new Error(`Unknown exercise type: ${exerciseType}`);

  const { metrics, perTrial, quality } = result;
  const validRatio = quality.validRatio;
  const composed = composeOptic(exerciseType, metrics, validRatio);

  return {
    opticExercise: composed.opticExercise,
    confidence: composed.confidence,
    quality: { ...quality, validRatio: +validRatio.toFixed(2), qualityFlag: composed.qualityFlag },
    metrics: composed.metrics,
    perTrial,
  };
}

/**
 * Recompute a STORED session's Optic Score under the CURRENT anchors from its saved
 * per-metric rawValues — the "recompute on read" half of the SCORING_VERSION contract.
 * An anchor change + version bump then re-levels historical sessions instead of leaving
 * a step in the trend line. Pure: rawValues + nTrialsUsed live in the metrics record;
 * validRatio in the session quality. Returns null for an unknown exercise type / no metrics.
 * @param {string} exerciseType
 * @param {object} storedMetrics  metricsRecord.metrics — { [key]: { rawValue, nTrialsUsed, ... } }
 * @param {number} validRatio     session.quality.validRatio (0..1)
 * @returns {{ opticExercise, confidence, metrics, qualityFlag }|null}
 */
export function rescoreFromMetrics(exerciseType, storedMetrics, validRatio) {
  if (!SCORING.exerciseWeights[exerciseType] || !storedMetrics) return null;
  return composeOptic(exerciseType, storedMetrics, Number.isFinite(validRatio) ? validRatio : 0);
}

/** Per-session optic score from several per-exercise scores. */
export function sessionOptic(exerciseScores) {
  // exerciseScores: [{ exerciseType, opticExercise }]
  let wSum = 0;
  let wScore = 0;
  for (const e of exerciseScores) {
    if (e.opticExercise == null) continue;
    const w = SCORING.sessionWeights[e.exerciseType] ?? 0;
    wSum += w;
    wScore += w * e.opticExercise;
  }
  return wSum ? Math.round(wScore / wSum) : null;
}
