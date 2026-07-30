/**
 * fourSquare.js — Four corner targets (a screen Hart-chart). One lights up at a
 * time in a random order; the child jumps their gaze to it and reads its symbol.
 * Forces horizontal, vertical AND diagonal saccades. Each appearance is a scored
 * trial (reaction time + which quadrant the gaze landed in first).
 *
 * Hit regions are the four screen quadrants — deliberately generous, because
 * webcam gaze is only ~2° accurate, so we score WHICH quadrant, not pixels.
 */

import { EXERCISES } from '../config.js';
import { drawFixedTarget, drawGazeDot, drawCenterMessage, clear } from '../overlay.js';
import { Exercise, seeded } from './base.js';

export class FourSquare extends Exercise {
  _buildSchedule() {
    const d = this.settings; // { holdMs, jumps }
    const cfg = EXERCISES.fourSquare;
    const inset = cfg.inset;
    const W = this.W;
    const H = this.H;

    // Quadrant order: 0 TL, 1 TR, 2 BL, 3 BR.
    this.targets = [
      { x: W * inset, y: H * inset },
      { x: W * (1 - inset), y: H * inset },
      { x: W * inset, y: H * (1 - inset) },
      { x: W * (1 - inset), y: H * (1 - inset) },
    ];
    this.boxes = [
      { x: 0, y: 0, w: W / 2, h: H / 2 },
      { x: W / 2, y: 0, w: W / 2, h: H / 2 },
      { x: 0, y: H / 2, w: W / 2, h: H / 2 },
      { x: W / 2, y: H / 2, w: W / 2, h: H / 2 },
    ];

    const rand = seeded(Math.floor(performance.now()) || 24681);
    const pool = cfg.symbols.slice();
    // One fixed symbol per quadrant (like reading a chart).
    this.symbols = [0, 1, 2, 3].map(() => pool[Math.floor(rand() * pool.length)]);

    this.steps = [];
    let t = 0;
    let prev = -1;
    const nSteps = d.jumps + 1;
    for (let i = 0; i < nSteps; i++) {
      let q = Math.floor(rand() * 4);
      if (q === prev) q = (q + 1 + Math.floor(rand() * 3)) % 4;
      prev = q;
      const jitter = 0.8 + rand() * 0.4;
      const dur = d.holdMs * jitter;
      this.steps.push({ start: t, end: t + dur, quadrant: q });
      t += dur;
    }
    this.totalMs = t;
    this.lastStep = -1;
  }

  _stepAt(elapsed) {
    for (let i = 0; i < this.steps.length; i++) {
      if (elapsed >= this.steps[i].start && elapsed < this.steps[i].end) return i;
    }
    return this.steps.length - 1;
  }

  recordFrame(frame, gaze, tMs) {
    this.lastFrame = frame;
    this.lastGaze = gaze;
    if (this.paused) return;
    const elapsed = this.elapsed(tMs);
    const step = this._stepAt(elapsed);

    if (step > this.lastStep) {
      const q = this.steps[step].quadrant;
      this.trials.push({
        tAppear: tMs,
        quadrant: q,
        boxes: this.boxes,
        symbol: this.symbols[q],
      });
      this.lastStep = step;
    }

    const active = this.targets[this.steps[step].quadrant];
    this.pushSample(frame, gaze, tMs, active);
  }

  render(ctx, tMs) {
    clear(ctx);
    const elapsed = this.elapsed(tMs);
    const activeQ = this.steps[this._stepAt(elapsed)].quadrant;
    this.targets.forEach((p, q) => {
      drawFixedTarget(ctx, p.x, p.y, 40, this.symbols[q], q === activeQ, tMs);
    });
    if (this.lastGaze) drawGazeDot(ctx, this.lastGaze.x, this.lastGaze.y, !!this.lastFrame?.ok);
    if (this.message) drawCenterMessage(ctx, this.message, 'Hold your head still');
  }
}
