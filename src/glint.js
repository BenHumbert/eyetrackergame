/**
 * glint.js — IR-LED corneal-reflection (glint) detection for PCCR (roadmap #2 spike).
 *
 * The head-mounted IR diodes leave small near-saturated specular dots on the cornea near
 * the pupil. irPupil.suppressSpecular currently ERASES them (they punch holes in the dark
 * pupil blob). For pupil-center-corneal-reflection (PCCR) tracking we instead want to
 * LOCATE them: as the eye rotates the pupil moves far but the corneal glint barely moves,
 * so the pupil-minus-glint vector encodes eye rotation while cancelling head/camera
 * translation — a more accurate, slip-robust gaze signal than the pupil center alone.
 *
 * This finds the bright specular blobs within a search radius of the pupil center (on the
 * RAW gray, before suppression), returns their centroids, and is the instrumentation for
 * the offline PCCR feasibility proof (does pupil-minus-glint beat pupil-center?).
 * Detection-only — it does NOT change gaze; the exported PCCR vector is analysed offline.
 * Pure + DOM-free → unit-tested in dev/glint.test.mjs.
 */

/**
 * Detect IR-LED glints near the pupil.
 * @param {Uint8Array|Uint8ClampedArray} gray grayscale image (RAW, pre-suppression)
 * @param {number} width @param {number} height
 * @param {object} o { thresh, searchCx, searchCy, searchRadius, minArea, maxArea, maxGlints }
 * @returns {Array<{x:number, y:number, area:number}>} up to maxGlints, NEAREST the pupil first
 */
export function detectGlints(gray, width, height, o = {}) {
  const thresh = o.thresh ?? 230;
  const cx = o.searchCx ?? width / 2;
  const cy = o.searchCy ?? height / 2;
  const R = o.searchRadius ?? 50;
  const minArea = o.minArea ?? 1;
  const maxArea = o.maxArea ?? 50;
  const maxGlints = o.maxGlints ?? 2;
  // Local window = bounding box of the search circle, clamped to the image.
  const lx0 = Math.max(0, Math.floor(cx - R));
  const ly0 = Math.max(0, Math.floor(cy - R));
  const lx1 = Math.min(width - 1, Math.ceil(cx + R));
  const ly1 = Math.min(height - 1, Math.ceil(cy + R));
  const lw = lx1 - lx0 + 1;
  const lh = ly1 - ly0 + 1;
  if (lw <= 0 || lh <= 0) return [];
  const R2 = R * R;
  const mask = new Uint8Array(lw * lh);
  for (let y = 0; y < lh; y++) {
    const gy = ly0 + y;
    for (let x = 0; x < lw; x++) {
      const gx = lx0 + x;
      const dx = gx - cx;
      const dy = gy - cy;
      if (dx * dx + dy * dy > R2) continue; // circular search
      if (gray[gy * width + gx] >= thresh) mask[y * lw + x] = 1;
    }
  }
  // Flood-fill (8-connected — glints are tiny) every bright blob; keep centroid + area.
  const label = new Int32Array(lw * lh);
  const blobs = [];
  const stack = [];
  let cur = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || label[i]) continue;
    cur++;
    let area = 0;
    let sx = 0;
    let sy = 0;
    stack.push(i);
    label[i] = cur;
    while (stack.length) {
      const p = stack.pop();
      area++;
      const px = p % lw;
      const py = (p / lw) | 0;
      sx += px;
      sy += py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= lh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = px + dx;
          if (nx < 0 || nx >= lw) continue;
          const q = ny * lw + nx;
          if (mask[q] && !label[q]) { label[q] = cur; stack.push(q); }
        }
      }
    }
    if (area < minArea || area > maxArea) continue; // reject specks + big over-exposed regions
    blobs.push({ x: lx0 + sx / area, y: ly0 + sy / area, area });
  }
  // Nearest the pupil first (the on-cornea glints), so slice(maxGlints) keeps the real ones.
  blobs.sort((a, b) => ((a.x - cx) ** 2 + (a.y - cy) ** 2) - ((b.x - cx) ** 2 + (b.y - cy) ** 2));
  return blobs.slice(0, maxGlints);
}

/**
 * PCCR reference point = MEAN of the detected glints (null if none). Averaging both LED
 * reflections is steadier than a single glint. The pupil-minus-reference vector is the PCCR signal.
 * @param {Array<{x,y}>} glints
 * @returns {{x:number, y:number, n:number}|null}
 */
export function glintReference(glints) {
  if (!glints || !glints.length) return null;
  let x = 0;
  let y = 0;
  for (const g of glints) { x += g.x; y += g.y; }
  return { x: x / glints.length, y: y / glints.length, n: glints.length };
}
