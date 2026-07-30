/**
 * smoothPursuit.js — A single target glides along a path; the child tracks it
 * with the eyes only. Variants: horizontal, vertical, diagonal, circle.
 *
 * Target speed is sinusoidal (clinically standard). We keep peak speed at the
 * configured deg/s and cap excursion to the screen, then the scorer measures
 * pursuit gain, tracking error, lag, and catch-up saccades.
 */

import { EXERCISES } from '../config.js';
import { degToPx } from '../geometry.js';
import {
  drawTargetSprite, drawGazeDot, drawGazeToTargetLine, drawTrail,
  drawCenterMessage, clear,
} from '../overlay.js';
import { Exercise } from './base.js';

export class SmoothPursuit extends Exercise {
  _buildSchedule() {
    const d = this.settings; // { degPerSec, amplitudeDeg }
    const dur = EXERCISES.smoothPursuit.durationsSec;
    this.pxPerSec = degToPx(d.degPerSec, this.geom);

    // Per-axis amplitude, capped to the screen.
    const maxH = this.W * 0.85;
    const maxV = this.H * 0.85;
    const wantPx = degToPx(d.amplitudeDeg, this.geom);
    if (this.variant === 'vertical') {
      this.amp = Math.min(wantPx, maxV);
    } else if (this.variant === 'diagonal') {
      this.amp = Math.min(wantPx, Math.min(maxH, maxV));
    } else {
      this.amp = Math.min(wantPx, maxH);
    }
    this.radius = Math.min(wantPx / 2, Math.min(this.W, this.H) * 0.4);

    // Angular speed so peak path speed ~= pxPerSec.
    if (this.variant === 'circle') {
      this.omega = this.pxPerSec / Math.max(1, this.radius);
    } else if (this.variant === 'diagonal') {
      this.omega = this.pxPerSec / Math.max(1, (this.amp / 2) * Math.SQRT2);
    } else {
      this.omega = this.pxPerSec / Math.max(1, this.amp / 2);
    }

    // Bouts of tracking separated by short rests.
    this.segs = [];
    let t = 0;
    for (let i = 0; i < dur.bouts; i++) {
      this.segs.push({ type: 'track', start: t, end: t + dur.bout * 1000 });
      t += dur.bout * 1000;
      if (i < dur.bouts - 1) {
        this.segs.push({ type: 'rest', start: t, end: t + dur.rest * 1000 });
        t += dur.rest * 1000;
      }
    }
    this.totalMs = t;
    this.trail = [];
  }

  _phaseAt(elapsed) {
    for (const s of this.segs) {
      if (elapsed >= s.start && elapsed < s.end) {
        return { type: s.type, local: (elapsed - s.start) / 1000 };
      }
    }
    return { type: 'rest', local: 0 };
  }

  _targetAt(elapsed) {
    const ph = this._phaseAt(elapsed);
    if (ph.type === 'rest') return { x: this.cx, y: this.cy, moving: false };
    const a = this.omega * ph.local;
    const half = this.amp / 2;
    if (this.variant === 'vertical') return { x: this.cx, y: this.cy + half * Math.sin(a), moving: true };
    if (this.variant === 'diagonal') {
      const h = (this.amp / Math.SQRT2) / 2;
      return { x: this.cx + h * Math.sin(a), y: this.cy + h * Math.sin(a), moving: true };
    }
    if (this.variant === 'circle')
      return { x: this.cx + this.radius * Math.cos(a), y: this.cy + this.radius * Math.sin(a), moving: true };
    return { x: this.cx + half * Math.sin(a), y: this.cy, moving: true }; // horizontal
  }

  recordFrame(frame, gaze, tMs) {
    this.lastFrame = frame;
    this.lastGaze = gaze;
    if (this.paused) return;
    const elapsed = this.elapsed(tMs);
    const target = this._targetAt(elapsed);
    this.pushSample(frame, gaze, tMs, target);
    if (gaze) {
      this.trail.push({ x: gaze.x, y: gaze.y });
      if (this.trail.length > 24) this.trail.shift();
    }
  }

  render(ctx, tMs) {
    clear(ctx);
    const elapsed = this.elapsed(tMs);
    const ph = this._phaseAt(elapsed);
    const target = this._targetAt(elapsed);

    if (this.lastGaze) {
      drawTrail(ctx, this.trail);
      drawGazeToTargetLine(ctx, this.lastGaze, target);
    }
    drawTargetSprite(ctx, target.x, target.y, 28, this.sprite, tMs, ph.type === 'track');
    if (this.lastGaze) drawGazeDot(ctx, this.lastGaze.x, this.lastGaze.y, !!this.lastFrame?.ok);

    if (this.message) drawCenterMessage(ctx, this.message, 'Hold your head still');
    else if (ph.type === 'rest') drawCenterMessage(ctx, 'Rest your eyes 😌', 'Keep watching — it will move again');
  }
}
