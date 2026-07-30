/**
 * nystagmusTracker.js — Per-eye nystagmus measurement (head-mounted IR cameras).
 *
 * ⚠️ Screening / tracking aid to SHARE with an eye-care professional — NOT a
 * diagnosis or a clinical measurement. Built to track CHANGE over time (e.g. a
 * child's response to treatment), so it favours frequency (robust at 30 fps) and
 * amplitude-in-degrees for relative comparison when the rig stays consistent.
 *
 * It measures the EYE'S OWN oscillation (degrees of eye rotation from the IR pupil,
 * scaled px→degrees from the KNOWN fixation-dot screen geometry — see _scaleFor),
 * NOT screen gaze — so it depends on neither the gaze model nor the 3D eye-model.
 * The child fixates an engaging sprite at five positions (center/up/down/left/
 * right, ~5 s each): this evokes gaze-direction-dependent nystagmus AND gives the
 * px-per-degree fit the pupil sweep it needs on each axis.
 *
 * Lifecycle mirrors the other modes (begin / onFrame / render / isDone / progress /
 * finish). IR-only: reads per-eye data from frame.ir.{left,right}.
 */

import { NYSTAGMUS } from './config.js';
import { analyzeNystagmusSession } from './analysis.js';
import { drawTargetSprite, clear } from './overlay.js';
import { median } from './filters.js';

export class NystagmusTracker {
  constructor({ geom, viewport }) {
    this.geom = geom;
    this.viewport = viewport;
    this.positions = NYSTAGMUS.positions;
    this.startMs = null;
    this.posIdx = 0;
    this.posStart = 0;
    this.state = 'idle'; // idle | acquire | capture | done
    this.buffers = this.positions.map(() => ({ left: [], right: [] }));
    this.live = { left: null, right: null };
    // Last buffered IR-frame time per side — Fusion emits when ANY source advances, so the
    // SAME IR pupil (unchanged tMs) can arrive on several fused frames; we buffer a side only
    // when its IR frame time advanced, so duplicate points can't bias the autocorrelation/swing.
    this._lastPushT = { left: null, right: null };
    this._done = false;
    this.degraded = null; // first mid-run acquisition fault (e.g. an IR camera died), or null
    this.perPosMs = NYSTAGMUS.acquireMs + NYSTAGMUS.captureMs;
    this.totalMs = this.positions.length * this.perPosMs;
  }

  /** Record a mid-run acquisition fault (e.g. an IR camera died/went silent). The run keeps
   *  going — the missing eye simply stops buffering — but the result is permanently flagged
   *  so a gap-riddled series is never read as a calm eye. First fault wins. */
  markDegraded(reason) {
    if (!this.degraded) this.degraded = reason;
  }

  begin(tMs) {
    this.startMs = tMs;
    this.posIdx = 0;
    this._enterPosition(tMs);
  }

  _enterPosition(tMs) {
    this.posStart = tMs;
    this.state = 'acquire';
    this._lastPushT = { left: null, right: null }; // fresh de-dup window per position
  }

  elapsed(tMs) { return this.startMs == null ? 0 : tMs - this.startMs; }
  isDone() { return this._done; }
  progress(tMs) {
    if (this._done) return 1;
    const within = Math.min(this.perPosMs, Math.max(0, tMs - this.posStart));
    return this.totalMs ? Math.min(1, (this.posIdx * this.perPosMs + within) / this.totalMs) : 0;
  }

  onFrame(frame, tMs) {
    const ir = frame && frame.ir;
    this.live = { left: ir && ir.left, right: ir && ir.right };
    if (this.state === 'idle' || this._done) return;
    const dt = tMs - this.posStart;
    if (this.state === 'acquire') {
      if (dt >= NYSTAGMUS.acquireMs) this.state = 'capture';
      return;
    }
    // capture: buffer the RAW (un-smoothed) pupil center — the 1-Euro smoothing on the IR
    // center attenuates the very oscillation we're measuring (fall back to smoothed if absent).
    // De-dup on the IR frame's OWN time (e.tMs): the fused loop can re-deliver an unchanged IR
    // pupil, and buffering it twice would add staircase duplicates that inflate the swing/rhythm.
    // Stamp the sample with the IR frame time too, so the series is spaced by camera time, not
    // the display-clock jitter of the fused loop.
    for (const side of ['left', 'right']) {
      const e = ir && ir[side];
      if (!(e && e.found)) continue;
      const et = Number.isFinite(e.tMs) ? e.tMs : tMs; // IR frame time; fall back to fused time
      if (et === this._lastPushT[side]) continue; // same IR frame re-delivered → skip
      this._lastPushT[side] = et;
      this.buffers[this.posIdx][side].push({ t: et, x: e.rawCx ?? e.cx, y: e.rawCy ?? e.cy, conf: e.confidence });
    }
    if (dt >= this.perPosMs) {
      this.posIdx++;
      if (this.posIdx >= this.positions.length) { this._done = true; this.state = 'done'; return; }
      this._enterPosition(tMs);
    }
  }

  render(ctx, tMs) {
    clear(ctx);
    const pos = this.positions[Math.min(this.posIdx, this.positions.length - 1)];
    const px = { x: pos.x * this.viewport.w, y: pos.y * this.viewport.h };
    const capturing = this.state === 'capture';
    const prog = capturing ? Math.min(1, (tMs - this.posStart - NYSTAGMUS.acquireMs) / NYSTAGMUS.captureMs) : 0;

    drawTargetSprite(ctx, px.x, px.y, 28, NYSTAGMUS.sprite, tMs, true);
    if (capturing) {
      ctx.strokeStyle = '#2fd27b';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(px.x, px.y, 44, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * prog);
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText(capturing ? 'Hold still — watch the butterfly 🦋' : 'Look at the butterfly 🦋',
      this.viewport.w / 2, this.viewport.h - 96);
    ctx.font = '14px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(`${pos.label || pos.key} — position ${Math.min(this.posIdx + 1, this.positions.length)} of ${this.positions.length}`,
      this.viewport.w / 2, this.viewport.h - 70);

    // Live per-eye chips so the operator can confirm both eyes are tracked in degrees.
    // Degrees are derived after the run from the 5-position pupil sweep (px→deg scale),
    // so the live chip just confirms each eye is being tracked; it doesn't claim degrees.
    const chip = (side, x) => {
      const e = this.live && this.live[side];
      const found = e && e.found;
      ctx.fillStyle = found ? '#88CCEE' : '#DDCC77';
      ctx.fillText(
        found ? `${side}: ● tracking ${Math.round((e.confidence || 0) * 100)}%` : `${side}: △ no pupil`,
        x, this.viewport.h - 44);
    };
    chip('left', this.viewport.w / 2 - 140);
    chip('right', this.viewport.w / 2 + 140);
  }

  // Pixels-per-degree of eye rotation for one eye, derived from the KNOWN fixation dots:
  // the pupil sweeps a known eye-rotation angle to each dot, so (pupil px) vs (eye angle)
  // has slope = px per degree. Fit by LEAST SQUARES across the collinear dots on each axis
  // (center + left + right for H, center + up + down for V) so one flaky position can't set
  // the scale and the center dot anchors the fit. Robust, and it does NOT depend on the flaky
  // 3D eye-model locking. null per axis if the child never swept enough between those dots
  // (that axis then falls back to relative px downstream). Reduces exactly to the old two-
  // point secant on symmetric linear data.
  _scaleFor(side) {
    // Median RAW pupil coordinate at a fixation position, along one axis (null if too few frames).
    const medAt = (key, axis) => {
      const i = this.positions.findIndex((p) => p.key === key);
      if (i < 0) return null;
      const vals = this.buffers[i][side].map((s) => (axis === 'y' ? s.y : s.x)).filter(Number.isFinite);
      return vals.length >= 3 ? median(vals) : null;
    };
    // True eye-rotation angle (deg) to fixate a dot at a signed screen offset (px) from center.
    const eyeAngleDeg = (offsetPx) =>
      (Math.atan((offsetPx * this.geom.pxPitchMm) / this.geom.viewDistMm) * 180) / Math.PI;
    const axisScale = (axis, keys) => {
      const pts = [];
      for (const key of keys) {
        const p = this.positions.find((q) => q.key === key);
        const pupil = medAt(key, axis);
        if (!p || pupil == null) continue;
        const offsetPx = axis === 'y' ? (p.y - 0.5) * this.viewport.h : (p.x - 0.5) * this.viewport.w;
        pts.push({ a: eyeAngleDeg(offsetPx), x: pupil });
      }
      if (pts.length < 2) return null; // need at least two dots to define a slope
      const n = pts.length;
      const ma = pts.reduce((s, q) => s + q.a, 0) / n;
      const mx = pts.reduce((s, q) => s + q.x, 0) / n;
      let saa = 0;
      let sax = 0;
      for (const q of pts) { saa += (q.a - ma) ** 2; sax += (q.a - ma) * (q.x - mx); }
      if (!(saa > 0)) return null;
      const slope = Math.abs(sax / saa); // px per degree of eye rotation
      // Require a real sweep (mirrors the old >2px guard: predicted px travel across the span).
      const angSpan = Math.max(...pts.map((q) => q.a)) - Math.min(...pts.map((q) => q.a));
      return slope * angSpan > 2 ? slope : null;
    };
    return { h: axisScale('x', ['left', 'center', 'right']), v: axisScale('y', ['up', 'center', 'down']) };
  }

  finish() {
    const scale = { left: this._scaleFor('left'), right: this._scaleFor('right') };
    const positions = this.positions.map((p, i) => ({ key: p.key, left: this.buffers[i].left, right: this.buffers[i].right }));
    const result = analyzeNystagmusSession({ scale, positions }, {
      dissocAmpDeg: NYSTAGMUS.dissocAmpDeg,
      ampThreshDeg: NYSTAGMUS.ampThreshDeg,
      maxSwingDeg: NYSTAGMUS.maxSwingDeg,
      minFreq: NYSTAGMUS.minFreq,
      maxFreq: NYSTAGMUS.maxFreq,
    });
    // Fault flag lives ON the result so it persists in nystagmusLog, the results screen,
    // the trend data, and the export — wherever the numbers go, the flag goes.
    if (this.degraded) result.degraded = this.degraded;
    // series = the raw per-frame pupil buffers — included for opt-in export (threshold
    // tuning + the future 3D replay). NOT stored in the in-app log (main keeps only result).
    return { at: new Date().toISOString(), result, series: positions };
  }
}
