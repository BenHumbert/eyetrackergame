/**
 * overlay.js — All canvas rendering.
 *
 * Two surfaces:
 *   1. The webcam preview canvas — draws the tracking points, lines, iris rings
 *      and pupils on top of the live video (the "show me the tracking" view).
 *   2. The game canvas — draws the moving target sprite, the predicted gaze dot,
 *      the gaze→target tracking line, and the fixation "pinpoints" where the
 *      eyes stopped.
 *
 * The webcam canvas is drawn in raw video-pixel coordinates; CSS mirrors the
 * whole preview (video + canvas together) for a natural selfie view, so there
 * is no mirroring math here.
 */

export const SPRITES = {
  butterfly: '🦋',
  star: '⭐',
  rocket: '🚀',
  balloon: '🎈',
  frog: '🐸',
  fish: '🐠',
  bee: '🐝',
  comet: '☄️',
};

const COLORS = {
  pupil: '#ff4d6d',
  iris: '#4dd2ff',
  corner: '#ffd166',
  lid: '#7bed9f',
  headBox: 'rgba(255,255,255,0.85)',
  gaze: '#7c5cff',
  line: 'rgba(124,92,255,0.55)',
  fixation: '#ff924d',
  target: '#ffffff',
};

export function clear(ctx) {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
}

// ---------------------------------------------------------------------------
// Webcam overlay
// ---------------------------------------------------------------------------
export function drawWebcamOverlay(ctx, frame) {
  clear(ctx);
  if (!frame || !frame.faceFound) return;

  // Landmarks are in the (flipped) space MediaPipe ran on; map them back so they
  // align with the raw <video> element the CSS preview transform displays.
  const flipped = frame.flipH || frame.flipV;
  if (flipped) {
    ctx.save();
    ctx.translate(frame.flipH ? frame.videoW : 0, frame.flipV ? frame.videoH : 0);
    ctx.scale(frame.flipH ? -1 : 1, frame.flipV ? -1 : 1);
  }

  // Head box.
  if (frame.faceBox) {
    const b = frame.faceBox;
    ctx.strokeStyle = COLORS.headBox;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 5]);
    ctx.strokeRect(b.x * frame.videoW, b.y * frame.videoH, b.w * frame.videoW, b.h * frame.videoH);
    ctx.setLineDash([]);
  }

  if (frame.eyes) for (const side of ['left', 'right']) {
    const e = frame.eyes[side];

    // Eyelid + corner tracking lines.
    ctx.strokeStyle = COLORS.lid;
    ctx.lineWidth = 1.5;
    line(ctx, e.outer, e.inner);
    line(ctx, e.top, e.bottom);

    // Iris ring.
    ctx.strokeStyle = COLORS.iris;
    ctx.lineWidth = 2;
    ctx.beginPath();
    e.ring.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();

    // Corner + lid landmark dots.
    ctx.fillStyle = COLORS.corner;
    for (const p of [e.outer, e.inner, e.top, e.bottom]) dot(ctx, p, 2.2);

    // Pupil (iris center) — emphasised, blinks grey when the eye is closed.
    ctx.fillStyle = frame.blink ? '#888' : COLORS.pupil;
    dot(ctx, e.iris, 4.5);
  }

  if (flipped) ctx.restore();
}

// ---------------------------------------------------------------------------
// Game overlay primitives
// ---------------------------------------------------------------------------

/** Animated emoji/shape target. phaseMs drives a gentle pulse so it feels alive. */
export function drawTargetSprite(ctx, x, y, r, spriteName, tMs, active = true) {
  const pulse = 1 + 0.08 * Math.sin((tMs || 0) / 260);
  const size = r * 2 * pulse;

  // Soft glow halo (more prominent when active).
  const grad = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 1.8);
  grad.addColorStop(0, active ? 'rgba(124,92,255,0.45)' : 'rgba(255,255,255,0.12)');
  grad.addColorStop(1, 'rgba(124,92,255,0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, r * 1.8, 0, Math.PI * 2);
  ctx.fill();

  const emoji = SPRITES[spriteName];
  if (emoji) {
    ctx.font = `${size}px serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.globalAlpha = active ? 1 : 0.5;
    ctx.fillText(emoji, x, y);
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = active ? COLORS.target : 'rgba(255,255,255,0.4)';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** A labelled fixed target (saccades / four-square) with an optional symbol. */
export function drawFixedTarget(ctx, x, y, r, symbol, active, tMs) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = active ? 'rgba(124,92,255,0.9)' : 'rgba(255,255,255,0.15)';
  ctx.fill();
  ctx.lineWidth = active ? 4 : 2;
  ctx.strokeStyle = active ? '#fff' : 'rgba(255,255,255,0.5)';
  if (active) {
    const pulse = 1 + 0.12 * Math.sin((tMs || 0) / 180);
    ctx.beginPath();
    ctx.arc(x, y, r * pulse + 4, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.stroke();
  if (symbol) {
    ctx.fillStyle = '#fff';
    ctx.font = `bold ${Math.round(r * 1.1)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(symbol, x, y);
  }
}

export function drawGazeDot(ctx, x, y, valid = true) {
  ctx.beginPath();
  ctx.arc(x, y, 9, 0, Math.PI * 2);
  ctx.fillStyle = valid ? COLORS.gaze : 'rgba(150,150,150,0.7)';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
}

export function drawGazeToTargetLine(ctx, gaze, target) {
  ctx.strokeStyle = COLORS.line;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  line(ctx, gaze, target);
  ctx.setLineDash([]);
}

/** Recent gaze trail — visualises pursuit smoothness. */
export function drawTrail(ctx, points, color = COLORS.gaze) {
  if (!points || points.length < 2) return;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (!a || !b) continue;
    ctx.globalAlpha = i / points.length;
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    line(ctx, a, b);
  }
  ctx.globalAlpha = 1;
}

/** A "pinpoint" marking where the eyes stopped/fixated. */
export function drawFixationPin(ctx, x, y, strength = 1) {
  const r = 6 + 10 * Math.min(1, strength);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,146,77,0.25)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y, 4, 0, Math.PI * 2);
  ctx.fillStyle = COLORS.fixation;
  ctx.fill();
}

/** Calibration dot with a progress ring (progress 0..1). color tints halo+ring. */
export function drawCalibDot(ctx, x, y, progress, tMs, color = '#7c5cff') {
  const pulse = 1 + 0.15 * Math.sin((tMs || 0) / 150);
  ctx.beginPath();
  ctx.arc(x, y, 22 * pulse, 0, Math.PI * 2);
  ctx.fillStyle = hexA(color, 0.18);
  ctx.fill();
  // Progress ring.
  ctx.beginPath();
  ctx.arc(x, y, 18, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, Math.min(1, progress)));
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.stroke();
  // Inner fixation dot.
  ctx.beginPath();
  ctx.arc(x, y, 5, 0, Math.PI * 2);
  ctx.fillStyle = '#fff';
  ctx.fill();
}

/** A soft translucent "where it thinks you're looking" haze. alpha scales it down. */
export function drawGazeHaze(ctx, x, y, radius = 48, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  const g = ctx.createRadialGradient(x, y, 2, x, y, radius);
  g.addColorStop(0, 'rgba(77,210,255,0.32)');
  g.addColorStop(0.6, 'rgba(77,210,255,0.12)');
  g.addColorStop(1, 'rgba(77,210,255,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(77,210,255,0.5)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.42, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/** A gently blinking calibration dot (alpha 0..1) — used to grab attention. */
export function drawCalibBlink(ctx, x, y, alpha) {
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  const grad = ctx.createRadialGradient(x, y, 2, x, y, 30);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.45, '#7c5cff');
  grad.addColorStop(1, 'rgba(124,92,255,0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, 30, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.arc(x, y, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// Convert a #rrggbb hex to an rgba() string with the given alpha.
function hexA(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** A central fixation cross (used by the Vision Explorer). */
export function drawFixationCross(ctx, x, y, size = 16) {
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(x - size, y);
  ctx.lineTo(x + size, y);
  ctx.moveTo(x, y - size);
  ctx.lineTo(x, y + size);
  ctx.stroke();
  ctx.fillStyle = '#7c5cff';
  ctx.beginPath();
  ctx.arc(x, y, 4, 0, Math.PI * 2);
  ctx.fill();
}

export function drawCenterMessage(ctx, text, sub) {
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  ctx.fillStyle = 'rgba(10,12,24,0.6)';
  ctx.fillRect(0, h / 2 - 60, w, sub ? 120 : 90);
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.fillText(text, w / 2, h / 2 - (sub ? 16 : 0));
  if (sub) {
    ctx.font = '18px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.fillText(sub, w / 2, h / 2 + 22);
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function line(ctx, a, b) {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}
function dot(ctx, p, r) {
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  ctx.fill();
}
