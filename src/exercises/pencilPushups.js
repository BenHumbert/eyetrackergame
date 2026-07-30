/**
 * pencilPushups.js — Convergence training.
 *
 * IMPORTANT: a flat 2D screen cannot create a real binocular convergence demand,
 * so this exercise COACHES a *physical* pencil pushup and MEASURES it through the
 * webcam: as the child slowly brings a real pencil/sticker toward the bridge of
 * the nose, both eyes adduct and the two iris centers move together. We track the
 * inter-iris distance to estimate the near point of convergence (NPC) break.
 *
 * The on-screen sprite is a PACING guide only (it grows to cue the approach
 * speed). The distance value is derived from that pacing, not measured from the
 * camera — this is a coached estimate, framed as one component of vision therapy,
 * not a clinical diagnosis.
 */

import { EXERCISES } from '../config.js';
import { drawCenterMessage, clear } from '../overlay.js';
import { Exercise } from './base.js';

const REST_MS = 1500;

export class PencilPushups extends Exercise {
  _buildSchedule() {
    const d = this.settings; // { reps, approachCmPerSec }
    const cfg = EXERCISES.pencilPushups;
    this.startCm = cfg.startCm;
    this.minCm = cfg.minCm;
    this.approachSec = (this.startCm - this.minCm) / d.approachCmPerSec;
    this.cmPerSec = d.approachCmPerSec;
    this.repMs = (this.approachSec * 2) * 1000 + REST_MS;
    this.totalMs = this.repMs * d.reps;
    this.reps = d.reps;
    this.lastKey = '';
  }

  _state(elapsed) {
    const rep = Math.min(this.reps - 1, Math.floor(elapsed / this.repMs));
    const local = elapsed - rep * this.repMs;
    const approachMs = this.approachSec * 1000;
    let phase;
    let distCm;
    if (local < approachMs) {
      phase = 'approach';
      distCm = this.startCm - (local / 1000) * this.cmPerSec;
    } else if (local < approachMs * 2) {
      phase = 'retreat';
      distCm = this.minCm + ((local - approachMs) / 1000) * this.cmPerSec;
    } else {
      phase = 'rest';
      distCm = this.startCm;
    }
    return { rep, phase, distCm: Math.max(this.minCm, Math.min(this.startCm, distCm)) };
  }

  recordFrame(frame, gaze, tMs) {
    this.lastFrame = frame;
    this.lastGaze = gaze;
    if (this.paused) return;
    const elapsed = this.elapsed(tMs);
    const { rep, phase, distCm } = this._state(elapsed);
    const key = `${rep}:${phase}`;

    if (key !== this.lastKey) {
      const cur = this.trials[rep];
      if (phase === 'approach' && !cur) {
        this.trials[rep] = { index: rep, approachStart: tMs, approachEnd: null, retreatEnd: null };
      } else if (phase === 'retreat' && cur && !cur.approachEnd) {
        cur.approachEnd = tMs;
      } else if (phase === 'rest' && cur && !cur.retreatEnd) {
        cur.retreatEnd = tMs;
      }
      this.lastKey = key;
    }
    // Close out the final rep if it ends in approach/retreat without a rest phase.
    this.pushSample(frame, gaze, tMs, { x: this.cx, y: this.cy }, distCm);
  }

  finish() {
    // Make sure the last rep's retreatEnd is stamped.
    const last = this.trials[this.trials.length - 1];
    if (last && !last.retreatEnd && this.samples.length) {
      last.retreatEnd = this.samples[this.samples.length - 1].ts;
      if (!last.approachEnd) last.approachEnd = last.retreatEnd;
    }
    const base = super.finish();
    base.settings.startCm = this.startCm;
    return base;
  }

  _interIris() {
    const e = this.lastFrame && this.lastFrame.eyes;
    if (!e) return null;
    return Math.hypot(e.left.iris.x - e.right.iris.x, e.left.iris.y - e.right.iris.y);
  }

  render(ctx, tMs) {
    clear(ctx);
    const elapsed = this.elapsed(tMs);
    const { rep, phase, distCm } = this._state(elapsed);

    // Pacing sprite — grows as the pencil should be getting closer.
    const closeness = (this.startCm - distCm) / (this.startCm - this.minCm); // 0..1
    const r = 26 + closeness * 120;
    const grad = ctx.createRadialGradient(this.cx, this.cy, r * 0.2, this.cx, this.cy, r * 1.6);
    grad.addColorStop(0, 'rgba(124,92,255,0.5)');
    grad.addColorStop(1, 'rgba(124,92,255,0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, r * 1.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = `${r}px serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('✏️', this.cx, this.cy);

    // Distance readout.
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 22px system-ui, sans-serif';
    ctx.fillText(`~${distCm.toFixed(0)} cm from nose`, this.cx, this.cy + r * 1.6 + 28);
    ctx.font = '16px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.fillText(`Rep ${rep + 1} of ${this.reps}`, this.cx, this.cy + r * 1.6 + 54);

    // Live convergence meter (inter-iris distance, smaller = more converged).
    const ii = this._interIris();
    if (ii != null) {
      const meterW = 220;
      const x0 = this.cx - meterW / 2;
      const y0 = 40;
      ctx.fillStyle = 'rgba(255,255,255,0.15)';
      ctx.fillRect(x0, y0, meterW, 14);
      const frac = Math.max(0, Math.min(1, ii / (this.W * 0.15)));
      ctx.fillStyle = '#7bed9f';
      ctx.fillRect(x0, y0, meterW * frac, 14);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('eyes converging →', this.cx, y0 + 30);
    }

    const msg =
      phase === 'approach' ? 'Slowly bring the pencil toward your nose 👃'
      : phase === 'retreat' ? 'Now slowly move it back out'
      : 'Relax and blink 😌';
    if (this.message) drawCenterMessage(ctx, this.message, 'Hold your head still');
    else {
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 24px system-ui, sans-serif';
      ctx.fillText(msg, this.cx, this.H - 60);
    }
  }
}
