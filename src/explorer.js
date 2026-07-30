/**
 * explorer.js — Vision Explorer (EXPERIMENTAL prototype).
 *
 * ⚠️ NOT a medical test. This is an exploratory tool that looks for patterns a
 * parent might want to raise with an eye-care professional. It runs three things,
 * reusing the same local webcam tracking as the exercises:
 *
 *  1. Face & eye structure — accumulates head pose, inter-pupil distance, and
 *     left/right eyelid openness across the session.
 *  2. Field / blind-spot probe — the child fixates a central cross; a target
 *     flashes in one of 8 peripheral directions; we detect whether (and how fast)
 *     the eyes move toward it, and how much the HEAD turns to find it. Directions
 *     that are missed or need a head-turn are flagged to "explore further".
 *  3. Nystagmus screen — a steady central fixation while we record horizontal and
 *     vertical eye position, then look for rhythmic oscillation.
 *
 * Lifecycle mirrors an exercise: begin / recordFrame / render / isDone / finish.
 * Unlike exercises we do NOT pause on head drift — head movement is a signal here.
 */

import { EXPLORER } from './config.js';
import { headMovementRange, fieldMap, nystagmus } from './analysis.js';
import { drawFixationCross, drawTargetSprite, drawGazeDot, clear } from './overlay.js';

export class VisionExplorer {
  constructor({ geom, viewport }) {
    this.geom = geom;
    this.viewport = viewport;
    this.cx = viewport.w / 2;
    this.cy = viewport.h / 2;
    this.R = (Math.min(viewport.w, viewport.h) / 2) * EXPLORER.eccentricity;
    this.startMs = null;
    this.totalMs = 0;
    this.faceSamples = [];
    this.nystU = [];
    this.nystV = [];
    this.trials = [];
    this.schedule = [];
    this._activeShow = -1;
    this.lastGaze = null;
    this.lastFrame = null;
    this.message = '';
  }

  begin(tMs) {
    this.startMs = tMs;
    let seed = Math.floor(tMs) || 12345;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const dirs = EXPLORER.directions.slice();
    for (let i = dirs.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [dirs[i], dirs[j]] = [dirs[j], dirs[i]];
    }
    this.trials = dirs.map((d) => ({
      dir: d.dir,
      angle: Math.round((Math.atan2(d.dy, d.dx) * 180) / Math.PI),
      dx: d.dx,
      dy: d.dy,
      targetX: this.cx + d.dx * this.R,
      targetY: this.cy + d.dy * this.R,
      detected: false,
      rt: null,
      headComp: 0,
      appearT: null,
      basePose: null,
    }));

    let t = 0;
    for (let i = 0; i < this.trials.length; i++) {
      const wait = EXPLORER.waitMsMin + rnd() * (EXPLORER.waitMsMax - EXPLORER.waitMsMin);
      this.schedule.push({ trialIndex: i, waitEnd: t + wait, showEnd: t + wait + EXPLORER.showMs });
      t += wait + EXPLORER.showMs;
    }
    this.fieldEnd = t;
    this.nystStart = t + 800;
    this.nystEnd = this.nystStart + EXPLORER.nystagmusMs;
    this.totalMs = this.nystEnd + 600;
  }

  elapsed(tMs) {
    return this.startMs == null ? 0 : tMs - this.startMs;
  }
  progress(tMs) {
    return this.totalMs ? Math.min(1, this.elapsed(tMs) / this.totalMs) : 0;
  }
  isDone(tMs) {
    return this.startMs != null && this.elapsed(tMs) >= this.totalMs;
  }

  _phase(el) {
    if (el < this.fieldEnd) return 'field';
    if (el < this.nystStart) return 'pause';
    if (el < this.nystEnd) return 'nystagmus';
    return 'done';
  }

  _activeSeg(el) {
    for (const s of this.schedule) {
      if (el < s.showEnd) return s;
    }
    return null;
  }

  recordFrame(frame, gaze, tMs) {
    this.lastFrame = frame;
    this.lastGaze = gaze;
    const el = this.elapsed(tMs);

    // Face / eye structure (any usable frame).
    if (frame && frame.ok && frame.pose && frame.feature) {
      const e = frame.eyes;
      this.faceSamples.push({
        yaw: frame.pose.yaw,
        pitch: frame.pose.pitch,
        roll: frame.pose.roll,
        ipd: e ? Math.hypot(e.left.iris.x - e.right.iris.x, e.left.iris.y - e.right.iris.y) : 0,
        openL: frame.feature.openL,
        openR: frame.feature.openR,
      });
    }

    const phase = this._phase(el);
    if (phase === 'field') {
      const seg = this._activeSeg(el);
      if (seg && el >= seg.waitEnd) {
        const tr = this.trials[seg.trialIndex];
        if (this._activeShow !== seg.trialIndex) {
          this._activeShow = seg.trialIndex;
          tr.appearT = tMs;
          tr.basePose = frame && frame.pose
            ? { yaw: frame.pose.yaw, pitch: frame.pose.pitch }
            : { yaw: 0, pitch: 0 };
        }
        if (frame && frame.ok) {
          if (frame.pose && tr.basePose) {
            const hc = Math.hypot(frame.pose.yaw - tr.basePose.yaw, frame.pose.pitch - tr.basePose.pitch);
            if (hc > tr.headComp) tr.headComp = hc;
          }
          if (gaze && !tr.detected) {
            const dx = gaze.x - this.cx;
            const dy = gaze.y - this.cy;
            const proj = dx * tr.dx + dy * tr.dy; // movement toward the target
            const mag = Math.hypot(dx, dy);
            const need = EXPLORER.detectFrac * this.R;
            if (proj > need && mag > need * 0.75) {
              tr.detected = true;
              tr.rt = tMs - tr.appearT;
            }
          }
        }
      } else {
        this._activeShow = -1;
      }
    } else if (phase === 'nystagmus') {
      if (frame && frame.ok && frame.feature) {
        this.nystU.push({ t: tMs, x: frame.feature.u });
        this.nystV.push({ t: tMs, x: frame.feature.v });
      }
    }
  }

  render(ctx, tMs) {
    clear(ctx);
    const el = this.elapsed(tMs);
    const phase = this._phase(el);
    drawFixationCross(ctx, this.cx, this.cy, 18);

    if (phase === 'field') {
      const seg = this._activeSeg(el);
      if (seg && el >= seg.waitEnd) {
        const tr = this.trials[seg.trialIndex];
        const fade = Math.min(1, (el - seg.waitEnd) / 200); // gentle fade-in (flash-safe)
        ctx.globalAlpha = fade;
        drawTargetSprite(ctx, tr.targetX, tr.targetY, 26, EXPLORER.targetSprite, tMs, true);
        ctx.globalAlpha = 1;
        this.message = 'Keep your eyes on the +, then glance at the star when you spot it';
      } else {
        this.message = 'Look at the center +';
      }
      if (this.lastGaze) drawGazeDot(ctx, this.lastGaze.x, this.lastGaze.y, !!(this.lastFrame && this.lastFrame.ok));
    } else if (phase === 'pause') {
      this.message = 'Nice! Now hold very still and keep staring at the +';
    } else if (phase === 'nystagmus') {
      const remaining = Math.max(0, Math.ceil((this.nystEnd - el) / 1000));
      this.message = `Stare at the + and hold completely still — ${remaining}s`;
      const prog = (el - this.nystStart) / (this.nystEnd - this.nystStart);
      ctx.strokeStyle = '#4dd2ff';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, 40, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, Math.min(1, prog)));
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = '18px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(this.message || '', this.cx, this.viewport.h - 50);
  }

  finish() {
    const poses = this.faceSamples;
    const headRange = headMovementRange(poses);
    const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const ipds = poses.map((p) => p.ipd).filter((v) => v > 0);
    const mOpenL = mean(poses.map((p) => p.openL).filter(Number.isFinite));
    const mOpenR = mean(poses.map((p) => p.openR).filter(Number.isFinite));
    const asym = mOpenL + mOpenR ? (Math.abs(mOpenL - mOpenR) / ((mOpenL + mOpenR) / 2)) * 100 : 0;

    return {
      at: new Date().toISOString(),
      faceStats: {
        headYawRange: +headRange.yaw.toFixed(3),
        headPitchRange: +headRange.pitch.toFixed(3),
        headRollRange: +headRange.roll.toFixed(3),
        ipdMeanPx: Math.round(mean(ipds)),
        opennessAsymmetryPct: Math.round(asym),
        samples: poses.length,
      },
      field: fieldMap(this.trials),
      // Experimental webcam screen on normalized gaze features (u/v, not px/deg). Use the
      // SAME strict rhythmicity gate as the clinical IR path so it doesn't cry wolf.
      nystagmus: {
        horizontal: nystagmus(this.nystU, { corrThresh: 0.5, minCycles: 2, ampThresh: 0.012, unit: 'rel' }),
        vertical: nystagmus(this.nystV, { corrThresh: 0.5, minCycles: 2, ampThresh: 0.012, unit: 'rel' }),
      },
    };
  }
}
