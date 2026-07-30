/**
 * geometry.js — Viewing-geometry helpers to convert on-screen pixels to/from
 * degrees of visual angle. Webcam eye-tracking only has ~1.5–2.5° of absolute
 * accuracy, so all clinical metrics are computed in degrees, not raw pixels,
 * to stay comparable across screens and seating distances.
 */

import { GEOMETRY } from './config.js';
import { median } from './filters.js';

/** Best-effort physical pixel pitch (mm per CSS pixel) for the current screen. */
export function estimatePxPitchMm() {
  // devicePixelRatio maps CSS px to device px; without the real physical size we
  // approximate from a typical ~96 CSS-dpi panel. Profiles can override with a
  // measured value during the geometry setup step.
  return GEOMETRY.fallbackPxPitchMm;
}

/** Snapshot of the monitor / display: resolution, DPR, color depth, window size. */
export function getDisplayInfo() {
  const hasWin = typeof window !== 'undefined';
  const dpr = (hasWin && window.devicePixelRatio) || 1;
  const s = (hasWin && window.screen) || { width: 1920, height: 1080, availWidth: 1920, availHeight: 1080, colorDepth: 24 };
  return {
    screenWidthPx: s.width, // CSS pixels
    screenHeightPx: s.height,
    screenWidthDevicePx: Math.round(s.width * dpr), // physical device pixels
    screenHeightDevicePx: Math.round(s.height * dpr),
    availWidth: s.availWidth,
    availHeight: s.availHeight,
    devicePixelRatio: dpr,
    colorDepth: s.colorDepth,
    innerWidth: hasWin ? window.innerWidth : s.width,
    innerHeight: hasWin ? window.innerHeight : s.height,
  };
}

/**
 * Measure the monitor's refresh rate (Hz) by timing requestAnimationFrame.
 * Resolves with a rounded, clamped value (e.g. 60, 120, 144). Falls back to 60.
 */
export function measureRefreshRate(durationMs = 600) {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve(60);
      return;
    }
    const deltas = [];
    let last = null;
    let start = null;
    const step = (t) => {
      if (start == null) start = t;
      if (last != null && t > last) deltas.push(t - last);
      last = t;
      if (t - start < durationMs) {
        requestAnimationFrame(step);
      } else {
        if (!deltas.length) return resolve(60);
        deltas.sort((a, b) => a - b);
        const med = deltas[Math.floor(deltas.length / 2)];
        const hz = med > 0 ? Math.round(1000 / med) : 60;
        resolve(Math.max(24, Math.min(360, hz)));
      }
    };
    requestAnimationFrame(step);
  });
}

/**
 * True CSS-pixel pitch (mm) from the monitor's physical diagonal and its native
 * (device-pixel) resolution. This replaces the nominal 96-DPI guess so degrees
 * and exercise sizing are real.
 * @param diagonalIn  monitor diagonal in inches
 * @param info        getDisplayInfo() snapshot (uses device-pixel resolution + DPR)
 */
export function pxPitchFromDiagonal(diagonalIn, info) {
  const devDiagPx = Math.hypot(info.screenWidthDevicePx, info.screenHeightDevicePx) || 1;
  const pitchDevice = (diagonalIn * 25.4) / devDiagPx; // mm per physical device pixel
  return pitchDevice * (info.devicePixelRatio || 1); // mm per CSS pixel
}

/**
 * Build a geometry object for a profile/session.
 * If pxPitchMm/viewDistMm are unknown we still return usable values and callers
 * may fall back to screen-normalized units.
 */
export function makeGeometry(opts = {}) {
  const info = getDisplayInfo();
  const pitch = opts.pxPitchMm || estimatePxPitchMm();
  const dist = opts.viewDistMm || GEOMETRY.defaultViewDistMm;
  const w = opts.screenWidthPx || info.screenWidthPx;
  const h = opts.screenHeightPx || info.screenHeightPx;
  return {
    pxPitchMm: pitch,
    viewDistMm: dist,
    screenWidthPx: w,
    screenHeightPx: h,
    screenDiagPx: Math.hypot(w, h),
    devicePixelRatio: opts.devicePixelRatio || info.devicePixelRatio,
    refreshHz: opts.refreshHz || null,
    colorDepth: info.colorDepth,
    availWidth: info.availWidth,
    availHeight: info.availHeight,
  };
}

/** Convert a pixel distance to degrees of visual angle. */
export function pxToDeg(px, geom) {
  const mm = px * geom.pxPitchMm;
  return (2 * Math.atan(mm / 2 / geom.viewDistMm) * 180) / Math.PI;
}

/** Convert degrees of visual angle to a pixel distance. */
export function degToPx(deg, geom) {
  const mm = 2 * geom.viewDistMm * Math.tan((deg * Math.PI) / 180 / 2);
  return mm / geom.pxPitchMm;
}

/**
 * Viewing distance (mm) measured live from MediaPipe's head-pose translation-z.
 * The facial transformation matrix's tz is ~centimeters (the canonical face model is
 * metric), so mm = |tz| * 10 * scale. `scale` (per-profile, default 1) corrects the
 * residual face-size bias — MediaPipe assumes an adult face, so a child's smaller face
 * reads slightly off until a one-time real measurement calibrates it. Returns null for a
 * missing/non-finite tz (e.g. the 2D-landmark fallback pose, which isn't metric).
 * NB: this is eye-to-CAMERA; it equals the eye-to-SCREEN viewing distance only when the
 * (face) camera sits at the screen plane — true for a normal webcam and the rig's face cam.
 */
export function distMmFromPose(tz, scale = 1) {
  return Number.isFinite(tz) ? Math.abs(tz) * 10 * scale : null;
}

/** Euclidean distance between two {x,y} points. */
export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Session-representative viewing distance (mm) for px<->deg conversion, so a whole
 * session is scored/measured against ONE stable distance instead of whatever the final
 * frame happened to read (auto-distance mutates geom.viewDistMm live every frame). Takes
 * the MEDIAN of the session's per-frame raw tz->mm readings (robust to a bad last frame),
 * applies the per-profile scale, and rounds. Falls back to fallbackMm when no metric
 * (matrix-pose) readings were captured.
 * @param {number[]} rawMmList per-frame distMmFromPose(tz,1) readings for the session
 * @param {number} scale per-profile distanceScale (default 1)
 * @param {number|null} fallbackMm distance to use when the list is empty
 */
export function sessionViewDistMm(rawMmList, scale = 1, fallbackMm = null) {
  const vals = (rawMmList || []).filter(Number.isFinite);
  if (!vals.length) return fallbackMm;
  return Math.round(median(vals) * scale);
}
