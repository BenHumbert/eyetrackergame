/**
 * trainingRecorder.js — "Follow the dot" continuous data recorder.
 *
 * A target glides smoothly across the whole screen (slow Lissajous). The user
 * tracks it with the eyes; because the target's position is KNOWN every frame, it
 * is the ground-truth gaze label. Each valid frame becomes a dense training row
 * {f: eye+head features, x, y: target} — the same shape calibration produces, but
 * continuous (hundreds of labeled points instead of ~16). It also keeps the rich
 * per-frame samples (IR pupils, head pose) via the shared Exercise.pushSample.
 *
 * Output (via main.finishTraining) is an `eyescore-gaze-dataset/v1` file that
 * buildPrior.mjs can fit a model/prior from — so a clean recording from a perfect-
 * vision user becomes the dataset that smooths everyone's tracking.
 *
 * Lifecycle mirrors an exercise (begin/recordFrame/render/isDone/finish) and reuses
 * Exercise pause/resume; it does NOT score.
 */

import { Exercise } from './exercises/base.js';
import { pxToDeg, dist } from './geometry.js';
import { TRAINING } from './config.js';
import { drawTargetSprite, drawGazeDot, drawGazeToTargetLine, drawTrail, drawCenterMessage, clear } from './overlay.js';

const FEATURE_KEYS = ['u', 'v', 'yaw', 'pitch', 'roll', 'dist', 'tx', 'ty'];

export class TrainingRecorder extends Exercise {
  _buildSchedule() {
    this.totalMs = TRAINING.durationSec * 1000;
    this.ax = (this.W * TRAINING.amplitudeFrac) / 2;
    this.ay = (this.H * TRAINING.amplitudeFrac) / 2;
    this.w1 = 2 * Math.PI * TRAINING.freqX;
    this.w2 = 2 * Math.PI * TRAINING.freqY;
    this.rows = []; // dense {f, x, y} training rows (ground-truth = the target)
    this.trail = [];
    this._errSum = 0;
    this._errN = 0;
    this._onTarget = 0;
    this._lastErr = null;
    this._covered = new Set(); // 6x6 grid cells the target has visited
  }

  _targetAt(elapsedMs) {
    const t = elapsedMs / 1000;
    const ph = TRAINING.phase + TRAINING.phaseDriftRadPerSec * t;
    return {
      x: this.cx + this.ax * Math.sin(this.w1 * t),
      y: this.cy + this.ay * Math.sin(this.w2 * t + ph),
    };
  }

  recordFrame(frame, gaze, tMs) {
    this.lastFrame = frame;
    this.lastGaze = gaze;
    if (this.paused) return;
    const elapsed = this.elapsed(tMs);
    const target = this._targetAt(elapsed);
    this.pushSample(frame, gaze, tMs, target); // rich per-frame raw (eyes/face/screen)

    if (frame && frame.ok && frame.feature) {
      const f = {};
      for (const k of FEATURE_KEYS) f[k] = frame.feature[k];
      this.rows.push({ f, x: target.x, y: target.y }); // dense labeled example
    }
    // Coverage of the screen by the target (for feedback).
    this._covered.add(Math.min(5, (target.y / this.H * 6) | 0) * 6 + Math.min(5, (target.x / this.W * 6) | 0));
    // Live tracking error (how well the current model's gaze follows the target).
    if (gaze && frame && frame.ok) {
      const e = pxToDeg(dist(gaze, target), this.geom);
      this._errSum += e;
      this._errN += 1;
      if (e < TRAINING.onTargetDeg) this._onTarget += 1;
      this._lastErr = e;
      this.trail.push({ x: gaze.x, y: gaze.y });
      if (this.trail.length > 30) this.trail.shift();
    }
  }

  stats() {
    return {
      rows: this.rows.length,
      meanErrDeg: this._errN ? +(this._errSum / this._errN).toFixed(2) : null,
      onTargetPct: this._errN ? Math.round((100 * this._onTarget) / this._errN) : 0,
      coveragePct: Math.round((100 * this._covered.size) / 36),
    };
  }

  render(ctx, tMs) {
    clear(ctx);
    const elapsed = this.elapsed(tMs);
    const target = this._targetAt(elapsed);
    if (this.lastGaze) {
      drawTrail(ctx, this.trail);
      drawGazeToTargetLine(ctx, this.lastGaze, target);
    }
    drawTargetSprite(ctx, target.x, target.y, 26, this.sprite, tMs, true);
    if (this.lastGaze) drawGazeDot(ctx, this.lastGaze.x, this.lastGaze.y, !!(this.lastFrame && this.lastFrame.ok));

    if (this.message) { drawCenterMessage(ctx, this.message, 'Tap Resume when ready'); return; }

    const remain = Math.max(0, Math.ceil((this.totalMs - elapsed) / 1000));
    const s = this.stats();
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 16px system-ui, sans-serif';
    ctx.fillText(`Follow the dot with your eyes — and slowly move your head around too · ${remain}s`, this.W / 2, 30);
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    const live = this._lastErr != null ? `${this._lastErr.toFixed(1)}°` : '—';
    const mean = s.meanErrDeg != null ? `${s.meanErrDeg}°` : '—';
    ctx.fillText(
      `live ${live} · mean ${mean} · on-target ${s.onTargetPct}% · coverage ${s.coveragePct}% · ${s.rows} samples`,
      this.W / 2, 50);
  }

  finish() {
    const base = super.finish();
    base.rows = this.rows;
    base.stats = this.stats();
    return base;
  }
}
