/**
 * saccades.js — Two fixed targets; the active one lights up and the child jumps
 * their gaze to it. Variants: horizontal, vertical. Each jump is a scored trial
 * (latency, amplitude accuracy, on-target, corrective saccades, direction).
 *
 * Hold durations carry mild jitter so the child cannot perfectly anticipate the
 * jump — that keeps the latency measurement honest. A number is shown at the
 * active target to encourage true foveation.
 */

import { EXERCISES } from '../config.js';
import { degToPx } from '../geometry.js';
import { drawFixedTarget, drawGazeDot, drawCenterMessage, clear } from '../overlay.js';
import { Exercise, seeded } from './base.js';

export class Saccades extends Exercise {
  _buildSchedule() {
    const d = this.settings; // { amplitudeDeg, holdMs, jumps }
    const cfg = EXERCISES.saccades;
    this.anticipatoryMs = cfg.anticipatoryMs;
    this.timeoutMs = cfg.timeoutMs;

    const want = degToPx(d.amplitudeDeg, this.geom);
    if (this.variant === 'vertical') {
      const amp = Math.min(want, this.H * 0.8);
      this.pos = [
        { x: this.cx, y: this.cy - amp / 2 },
        { x: this.cx, y: this.cy + amp / 2 },
      ];
    } else {
      const amp = Math.min(want, this.W * 0.8);
      this.pos = [
        { x: this.cx - amp / 2, y: this.cy },
        { x: this.cx + amp / 2, y: this.cy },
      ];
    }

    const rand = seeded(Math.floor(performance.now()) || 12345);
    const symPool = cfg.symbols;
    this.steps = []; // { start, end, index, symbol }
    let t = 0;
    const nSteps = d.jumps + 1; // initial fixation + jumps
    for (let i = 0; i < nSteps; i++) {
      const jitter = 0.7 + rand() * 0.6;
      const dur = d.holdMs * jitter;
      this.steps.push({
        start: t,
        end: t + dur,
        index: i % 2,
        symbol: symPool[Math.floor(rand() * symPool.length)],
      });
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

    // A jump just happened: record a trial (skip step 0, the initial fixation).
    if (step > this.lastStep) {
      if (step >= 1) {
        const from = this.pos[this.steps[step - 1].index];
        const to = this.pos[this.steps[step].index];
        this.trials.push({
          tAppear: tMs,
          fromX: from.x, fromY: from.y,
          toX: to.x, toY: to.y,
          axis: this.variant,
        });
      }
      this.lastStep = step;
    }

    const active = this.pos[this.steps[step].index];
    this.pushSample(frame, gaze, tMs, active);
  }

  render(ctx, tMs) {
    clear(ctx);
    const elapsed = this.elapsed(tMs);
    const step = this._stepAt(elapsed);
    const activeIdx = this.steps[step].index;
    const symbol = this.steps[step].symbol;

    this.pos.forEach((p, i) => {
      drawFixedTarget(ctx, p.x, p.y, 38, i === activeIdx ? symbol : '', i === activeIdx, tMs);
    });
    if (this.lastGaze) drawGazeDot(ctx, this.lastGaze.x, this.lastGaze.y, !!this.lastFrame?.ok);
    if (this.message) drawCenterMessage(ctx, this.message, 'Hold your head still');
  }
}
