/**
 * accuracycheck.js — Measures the CURRENT gaze model's live accuracy at several
 * screen points and reports the offset in real degrees, plus whether the error is
 * a constant offset (which a one-click "re-center" can cancel) or varies across
 * the screen (which means recalibrating is the better fix).
 *
 * It does NOT refit anything — it just compares the live predicted gaze to each
 * known target. Lifecycle: start / onFrame / render, finishing via onDone.
 */

import { drawCalibDot, clear } from './overlay.js';
import { pxToDeg } from './geometry.js';
import { median } from './filters.js';

const POINTS = [
  [0.5, 0.5], [0.12, 0.12], [0.88, 0.12], [0.12, 0.88], [0.88, 0.88],
  [0.5, 0.12], [0.5, 0.88], [0.12, 0.5], [0.88, 0.5],
];
const PREROLL_MS = 550;
const CAPTURE_MS = 750;

export class AccuracyCheck {
  constructor({ viewport, geom, onDone }) {
    this.viewport = viewport;
    this.geom = geom;
    this.onDone = onDone;
    this.idx = -1;
    this.state = 'idle'; // idle | preroll | capture | done
    this.pointStart = 0;
    this.buf = [];
    this.results = [];
    this.result = null;
  }

  start(tMs) {
    this.idx = 0;
    this._enter(tMs);
  }
  _enter(tMs) {
    this.buf = [];
    this.pointStart = tMs;
    this.state = 'preroll';
  }
  _targetPx(i) {
    return { x: POINTS[i][0] * this.viewport.w, y: POINTS[i][1] * this.viewport.h };
  }
  progress() {
    return this.idx < 0 ? 0 : Math.min(1, this.idx / POINTS.length);
  }

  onFrame(frame, gaze, tMs) {
    if (this.state === 'preroll') {
      if (tMs - this.pointStart >= PREROLL_MS) {
        this.state = 'capture';
        this.pointStart = tMs;
      }
      return;
    }
    if (this.state === 'capture') {
      // Measure the TRUE model error, not the on-screen dot: use the UNCLAMPED
      // prediction (gaze.xRaw/yRaw) so corner overshoot isn't truncated by the
      // viewport clamp, and skip `predicted` (blink-held / coasted) samples so
      // stale frames can't flatter the accuracy median. See main.js onFrame.
      if (gaze && frame && frame.ok && !gaze.predicted) {
        this.buf.push({ x: gaze.xRaw ?? gaze.x, y: gaze.yRaw ?? gaze.y });
      }
      if (tMs - this.pointStart >= CAPTURE_MS) this._finishPoint(tMs);
    }
  }

  _finishPoint(tMs) {
    const tgt = this._targetPx(this.idx);
    if (this.buf.length >= 4) {
      const gx = median(this.buf.map((p) => p.x));
      const gy = median(this.buf.map((p) => p.y));
      const err = { x: gx - tgt.x, y: gy - tgt.y };
      this.results.push({ target: tgt, err, errDeg: pxToDeg(Math.hypot(err.x, err.y), this.geom) });
    }
    this.idx++;
    if (this.idx >= POINTS.length) {
      this._complete();
      return;
    }
    this._enter(tMs);
  }

  _complete() {
    this.state = 'done';
    const rs = this.results;
    if (!rs.length) {
      this.result = { ok: false };
    } else {
      const mean = {
        x: rs.reduce((s, r) => s + r.err.x, 0) / rs.length,
        y: rs.reduce((s, r) => s + r.err.y, 0) / rs.length,
      };
      const meanMag = Math.hypot(mean.x, mean.y);
      const spread = Math.sqrt(
        rs.reduce((s, r) => s + (r.err.x - mean.x) ** 2 + (r.err.y - mean.y) ** 2, 0) / rs.length
      );
      this.result = {
        ok: true,
        viewport: { w: this.viewport.w, h: this.viewport.h },
        points: rs.map((r) => ({ target: r.target, err: r.err, errDeg: +r.errDeg.toFixed(1) })),
        meanErrPx: mean,
        meanErrDeg: +pxToDeg(meanMag, this.geom).toFixed(1),
        spreadDeg: +pxToDeg(spread, this.geom).toFixed(1),
        maxErrDeg: +Math.max(...rs.map((r) => r.errDeg)).toFixed(1),
        // Errors are "constant" (a steady offset) when their scatter is small
        // relative to the average offset — then re-centering will cancel it.
        constant: meanMag > 0 && spread < meanMag * 0.6,
      };
    }
    if (this.onDone) this.onDone(this.result);
  }

  render(ctx, tMs) {
    clear(ctx);
    if (this.idx < 0 || this.idx >= POINTS.length) return;
    const tgt = this._targetPx(this.idx);
    const prog = this.state === 'capture' ? Math.min(1, (tMs - this.pointStart) / CAPTURE_MS) : 0;
    drawCalibDot(ctx, tgt.x, tgt.y, prog, tMs, '#2fd27b');
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = '16px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Look at the green dot', this.viewport.w / 2, this.viewport.h - 40);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText(`Accuracy check — point ${this.idx + 1} of ${POINTS.length}`, this.viewport.w / 2, this.viewport.h - 20);
  }
}
