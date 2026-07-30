/**
 * liveTracking.js — "Live tracking check" diagnostic screen.
 *
 * A passive (non-scored) view to VERIFY and TUNE tracking before/while playing:
 *   - head orientation readout (RGB head pose),
 *   - in IR mode: both IR camera feeds with the detected pupil ELLIPSE overlaid +
 *     per-eye confidence and the normalized (u,v) signal — so you can see detection
 *     quality and whether each eye is being found at all (works before calibration),
 *   - the fused gaze dot over a reference band, to confirm gaze follows the eyes.
 *
 * Lifecycle mirrors an exercise (begin/onFrame/render/isDone) but never finishes —
 * the user quits via the HUD. No samples, no scoring, no drift-pausing.
 */

import { drawGazeDot, clear } from './overlay.js';

export class LiveTracking {
  constructor({ viewport, geom, fusion, trackingMode }) {
    this.W = viewport.w;
    this.H = viewport.h;
    this.geom = geom;
    this.fusion = fusion; // null in RGB mode
    this.mode = trackingMode;
    this.startMs = null;
    this.totalMs = 0; // runs until the user quits
    this.lastFrame = null;
    this.lastGaze = null;
    this._affixMsg = null; // transient result line after an F-key affix/release
    this._affixMsgAt = 0;
    this._onKey = null;
  }

  begin(tMs) {
    this.startMs = tMs;
    // F = affix/release the eye spheres (the Orlosky workflow): converge the adaptive
    // model by looking around, then FREEZE it so the center/radius stop drifting.
    if (this.mode === 'ir' && this.fusion) {
      this._onKey = (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return; // don't hijack Ctrl+F / auto-repeat
        if (e.key === 'f' || e.key === 'F') this._toggleAffix();
      };
      window.addEventListener('keydown', this._onKey);
    }
  }

  /** Remove the keydown listener (called by main when leaving the mode). */
  destroy() {
    if (this._onKey) { window.removeEventListener('keydown', this._onKey); this._onKey = null; }
  }

  _anyFrozen() {
    return !!(this.fusion && (this.fusion.left.eyeModelFrozen || this.fusion.right.eyeModelFrozen));
  }

  _toggleAffix() {
    if (!this.fusion) return;
    if (this._anyFrozen()) {
      this.fusion.releaseEyeModel();
      this._affixMsg = 'Eye spheres released — adapting again.';
    } else {
      const r = this.fusion.affixEyeModel();
      const part = (side, res) => (res.ok
        ? `${side}: affixed ✓ conf ${Math.round(res.conf * 100)}% (${res.nRays} rays)`
        : `${side}: ✗ ${res.reason}`);
      this._affixMsg = `${part('Left', r.left)}    ${part('Right', r.right)}`;
    }
    this._affixMsgAt = performance.now();
  }

  elapsed(tMs) { return this.startMs == null ? 0 : tMs - this.startMs; }
  progress() { return 0; }
  isDone() { return false; } // manual quit only

  onFrame(frame, gaze) {
    this.lastFrame = frame;
    this.lastGaze = gaze;
  }

  render(ctx, tMs) {
    clear(ctx);
    const f = this.lastFrame;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = 'bold 22px system-ui, sans-serif';
    ctx.fillText('Live tracking check', this.W / 2, 40);
    ctx.font = '14px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText('Look around — the dot should follow your gaze. Cover one eye to test each IR camera.', this.W / 2, 64);

    this._drawHead(ctx, f);
    if (this.mode === 'ir' && this.fusion) this._drawEyes(ctx, f);
    this._drawGazeTest(ctx, f);
  }

  _drawHead(ctx, f) {
    const pose = f && f.faceFound && f.pose;
    ctx.textAlign = 'left';
    ctx.font = '14px system-ui, sans-serif';
    if (pose && pose.source === 'matrix') {
      const d = (r) => Math.round((r * 180) / Math.PI);
      const yaw = -d(pose.yaw); // negated to match the corrected HUD convention
      const pitch = d(pose.pitch);
      const roll = d(pose.roll);
      const h = yaw > 6 ? '▶' : yaw < -6 ? '◀' : '•';
      const v = pitch > 6 ? '▼' : pitch < -6 ? '▲' : '•';
      const depth = Number.isFinite(pose.dist) ? Math.abs(pose.dist) : null;
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText(
        `Head:  yaw ${h} ${Math.abs(yaw)}°   pitch ${v} ${Math.abs(pitch)}°   roll ⟳ ${roll}°   ·   depth ${depth != null ? depth.toFixed(1) : '?'} (lean in / out)`,
        24, 92);
    } else {
      ctx.fillStyle = 'rgba(255,176,32,0.95)';
      ctx.fillText('Head: no face detected — center your face for the RGB camera.', 24, 92);
    }
  }

  _drawEyes(ctx, f) {
    const panelW = Math.min(280, this.W * 0.32);
    const panelH = panelW * 0.75;
    const gap = 32;
    const x0 = (this.W - (panelW * 2 + gap)) / 2;
    const y0 = 116;
    const eyes = [
      { label: 'Left eye', src: this.fusion.left.canvas, res: f && f.ir && f.ir.left, trk: this.fusion.left },
      { label: 'Right eye', src: this.fusion.right.canvas, res: f && f.ir && f.ir.right, trk: this.fusion.right },
    ];
    eyes.forEach((e, i) => {
      const px = x0 + i * (panelW + gap);
      const py = y0;
      ctx.strokeStyle = 'rgba(255,255,255,0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(px, py, panelW, panelH);
      // Active detection region (inscribed circle) — keep the pupil inside this.
      ctx.save();
      ctx.strokeStyle = 'rgba(136,204,238,0.45)';
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(px + panelW / 2, py + panelH / 2, Math.min(panelW, panelH) / 2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      // Draw the capture canvas (already flip-corrected) so the pupil overlay aligns.
      const vw = e.src && e.src.width;
      const vh = e.src && e.src.height;
      if (vw && e.res) {
        try { ctx.drawImage(e.src, px, py, panelW, panelH); } catch (_) { /* not ready */ }
        if (e.res && e.res.found) {
          const sx = panelW / vw;
          const sy = panelH / vh;
          const cx = px + e.res.cx * sx;
          const cy = py + e.res.cy * sy;
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(e.res.angle || 0);
          ctx.strokeStyle = '#88CCEE'; // colorblind-safe cyan
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.ellipse(0, 0, (e.res.major / 2) * sx, (e.res.minor / 2) * sy, 0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
          ctx.fillStyle = '#88CCEE';
          ctx.beginPath();
          ctx.arc(cx, cy, 3, 0, Math.PI * 2);
          ctx.fill();
          // 3D eye-model (Phase 2a): estimated eyeball center + radius circle.
          // Orange while adapting; green once AFFIXED (frozen batch-fit sphere).
          // A frozen sphere is ALWAYS drawn — seeing where it landed is the point.
          if ((e.res.eyeConf > 0 || (e.trk && e.trk.eyeModelFrozen)) && e.res.eyeR > 0) {
            const ex = px + e.res.eyeCx * sx;
            const ey = py + e.res.eyeCy * sy;
            ctx.strokeStyle = e.trk && e.trk.eyeModelFrozen ? '#2fd27b' : '#EE7733'; // colorblind-safe
            ctx.lineWidth = e.trk && e.trk.eyeModelFrozen ? 2 : 1.5;
            ctx.beginPath();
            ctx.ellipse(ex, ey, e.res.eyeR * sx, e.res.eyeR * sy, 0, 0, Math.PI * 2);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(ex - 6, ey); ctx.lineTo(ex + 6, ey);
            ctx.moveTo(ex, ey - 6); ctx.lineTo(ex, ey + 6);
            ctx.stroke();
          }
        }
      } else {
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.textAlign = 'center';
        ctx.fillText('camera starting…', px + panelW / 2, py + panelH / 2);
      }
      ctx.textAlign = 'left';
      ctx.font = '13px system-ui, sans-serif';
      const found = e.res && e.res.found;
      ctx.fillStyle = found ? '#88CCEE' : '#DDCC77';
      const frozen = e.trk && e.trk.eyeModelFrozen;
      const eyeInfo = found && e.res.eyeConf > 0
        ? `   👁 ${frozen ? '🔒 affixed' : 'eye✓'} u3d=${e.res.u3d.toFixed(2)} v3d=${e.res.v3d.toFixed(2)}`
        : found ? (frozen ? '   👁 🔒 affixed' : '   👁 …') : '';
      const status = found
        ? `● pupil  conf ${Math.round(e.res.confidence * 100)}%   u=${e.res.u.toFixed(2)} v=${e.res.v.toFixed(2)}${eyeInfo}`
        : '△ searching for pupil…';
      ctx.fillText(`${e.label}:  ${status}`, px, py + panelH + 20);
    });
    // Affix workflow guidance + transient F-key result. Prominent by design: with cleaner
    // optics (bright-pupil removed) the affixed sphere is the stable per-don geometry.
    // Clamped above the gaze reference band so short windows don't overprint its label.
    ctx.textAlign = 'center';
    const hintY = Math.min(y0 + panelH + 48, this.H * 0.74 - 66);
    const fL = this.fusion.left.eyeModelFrozen;
    const fR = this.fusion.right.eyeModelFrozen;
    ctx.fillStyle = fL || fR ? '#2fd27b' : 'rgba(255,255,255,0.75)';
    ctx.font = 'bold 14px system-ui, sans-serif';
    const hint = fL && fR
      ? '🔒 Eye spheres AFFIXED — press F to release. Re-affix after any headset re-don.'
      : fL || fR
        ? `🔒 Only the ${fL ? 'LEFT' : 'RIGHT'} sphere is affixed (the other failed its quality gates) — press F to release it, look around, then F again to affix both.`
        : 'Look far left / right / up / down until the orange center marker is steady, then press F to AFFIX the eye spheres.';
    ctx.fillText(hint, this.W / 2, hintY);
    if (this._affixMsg && performance.now() - this._affixMsgAt < 6000) {
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText(this._affixMsg, this.W / 2, hintY + 22);
    }
  }

  _drawGazeTest(ctx, f) {
    const cy = this.H * 0.74;
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    for (const fx of [0.15, 0.325, 0.5, 0.675, 0.85]) {
      ctx.beginPath();
      ctx.arc(fx * this.W, cy, 8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.textAlign = 'center';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText('reference targets — glance across them', this.W / 2, cy - 22);

    if (this.lastGaze) {
      drawGazeDot(ctx, this.lastGaze.x, this.lastGaze.y, !!(f && f.ok));
    } else {
      ctx.fillStyle = 'rgba(255,176,32,0.95)';
      ctx.fillText(
        this.mode === 'ir'
          ? 'No placed gaze yet — calibrate in IR mode to position the gaze dot (pupil detection above still works without it).'
          : 'No gaze — calibrate first.',
        this.W / 2, cy + 40);
    }
  }
}
