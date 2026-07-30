/**
 * Node unit test for the IR pupil detector (src/irPupil.js).
 * Run:  node dev/irPupil.test.mjs
 * No framework — synthesizes grayscale images with a known dark ellipse and
 * checks the moment-fit recovers center / axes / angle and rejects tiny blobs.
 */
import { detectPupil } from '../src/irPupil.js';
import { IR } from '../src/config.js';

let failures = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

/** Build a grayscale image with a filled (optionally rotated) dark ellipse. */
function ellipseImage(w, h, cx, cy, ra, rb, angleDeg = 0, bg = 200, fg = 20) {
  const gray = new Uint8ClampedArray(w * h).fill(bg);
  const t = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const xr = dx * cos + dy * sin;
      const yr = -dx * sin + dy * cos;
      if ((xr * xr) / (ra * ra) + (yr * yr) / (rb * rb) <= 1) gray[y * w + x] = fg;
    }
  }
  return { gray, width: w, height: h };
}

const W = 640;
const H = 480;

// --- Test 1: axis-aligned ellipse, center + axes + high confidence -----------
{
  const cx = 320, cy = 240, ra = 40, rb = 28;
  const r = detectPupil(ellipseImage(W, H, cx, cy, ra, rb, 0));
  check('T1 found', r.found);
  check('T1 center x', near(r.cx, cx, 2), `cx=${r.cx?.toFixed(1)} exp ${cx}`);
  check('T1 center y', near(r.cy, cy, 2), `cy=${r.cy?.toFixed(1)} exp ${cy}`);
  check('T1 major≈2·ra', near(r.major, 2 * ra, 0.15 * 2 * ra), `major=${r.major?.toFixed(1)} exp ${2 * ra}`);
  check('T1 minor≈2·rb', near(r.minor, 2 * rb, 0.15 * 2 * rb), `minor=${r.minor?.toFixed(1)} exp ${2 * rb}`);
  check('T1 confidence high', r.confidence > 0.8, `conf=${r.confidence}`);
  check('T1 area>minArea', r.area > 1000, `area=${r.area}`);
}

// --- Test 2: rotated ellipse, geometry preserved, angle ~30° -----------------
{
  const cx = 300, cy = 250, ra = 45, rb = 25, ang = 30;
  const r = detectPupil(ellipseImage(W, H, cx, cy, ra, rb, ang));
  check('T2 found', r.found);
  check('T2 center', near(r.cx, cx, 2.5) && near(r.cy, cy, 2.5), `(${r.cx?.toFixed(1)},${r.cy?.toFixed(1)}) exp (${cx},${cy})`);
  check('T2 major≈2·ra', near(r.major, 2 * ra, 0.18 * 2 * ra), `major=${r.major?.toFixed(1)} exp ${2 * ra}`);
  check('T2 minor≈2·rb', near(r.minor, 2 * rb, 0.18 * 2 * rb), `minor=${r.minor?.toFixed(1)} exp ${2 * rb}`);
  // Orientation modulo 180°, allowing the y-down sign ambiguity (30° or 150°).
  let deg = ((r.angle * 180) / Math.PI) % 180;
  if (deg < 0) deg += 180;
  check('T2 angle ~30°/150°', near(deg, 30, 12) || near(deg, 150, 12), `angle=${deg.toFixed(1)}°`);
}

// --- Test 3: blob below minArea is rejected ----------------------------------
{
  const r = detectPupil(ellipseImage(W, H, 320, 240, 10, 10, 0)); // area ~314 px < 1000
  check('T3 tiny blob rejected', r.found === false, `found=${r.found} area=${r.area ?? 'n/a'}`);
}

// --- Test 4: lite mode (single threshold) still works ------------------------
{
  const r = detectPupil(ellipseImage(W, H, 350, 200, 36, 30, 0), { addedThresholds: [15] });
  check('T4 lite found + centered', r.found && near(r.cx, 350, 2) && near(r.cy, 200, 2), `(${r.cx?.toFixed(1)},${r.cy?.toFixed(1)})`);
}

// --- Test 5: locked 320x240 capture size with the real IR.detector config ----
{
  const r = detectPupil(ellipseImage(320, 240, 150, 120, 26, 20, 0), IR.detector);
  check('T5 320x240 (IR.detector) found + centered',
    r.found && near(r.cx, 150, 2) && near(r.cy, 120, 2),
    `(${r.cx?.toFixed(1)},${r.cy?.toFixed(1)}) conf=${r.confidence} area=${r.area}`);
}

// --- Test 6: circle mask prefers the in-circle pupil over a darker corner artifact -
{
  const W = 320; const H = 240;
  const gray = new Uint8ClampedArray(W * H).fill(200);
  const draw = (cx, cy, ra, rb, val) => {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const dx = x - cx; const dy = y - cy;
      if ((dx * dx) / (ra * ra) + (dy * dy) / (rb * rb) <= 1) gray[y * W + x] = val;
    }
  };
  draw(30, 28, 16, 16, 10);   // corner artifact in the top-left (darker than the pupil)
  draw(160, 120, 22, 20, 30); // the actual pupil, centered
  const img = { gray, width: W, height: H };
  const opts = { minArea: 250, roiSize: 160 };
  // Without the mask, the darker corner artifact wins (off-center detection).
  const noMask = detectPupil(img, opts);
  check('T6 without mask, corner artifact wins', noMask.found && noMask.cx < 100, `cx=${noMask.cx?.toFixed(1)}`);
  // With the mask, the corner is excluded and the centered pupil is found.
  const masked = detectPupil(img, { ...opts, circleMask: true });
  check('T6 circle mask picks the centered pupil', masked.found && near(masked.cx, 160, 4) && near(masked.cy, 120, 4), `(${masked.cx?.toFixed(1)},${masked.cy?.toFixed(1)})`);
}

// --- Test 7: IR-LED specular glints on the pupil are in-painted before detection ---
{
  const w = 320; const h = 240;
  // A dark pupil with bright (near-saturated) IR-LED glint dots clustered on its LEFT.
  const img = ellipseImage(w, h, 160, 120, 24, 20, 0); // bg 200, pupil 20
  const dot = (cx, cy, rad, val) => {
    for (let yy = -rad; yy <= rad; yy++) for (let xx = -rad; xx <= rad; xx++) {
      if (xx * xx + yy * yy <= rad * rad) img.gray[(cy + yy) * w + (cx + xx)] = val;
    }
  };
  dot(146, 116, 3, 255); dot(148, 122, 3, 255); dot(151, 119, 3, 255); dot(144, 120, 3, 255); // glints, left of center
  const supp = detectPupil(img);                       // default specularThresh 240 → in-paints
  const raw = detectPupil(img, { specularThresh: 0 });  // suppression OFF (shows the corruption)
  check('T7 in-painted: pupil center accurate', supp.found && near(supp.cx, 160, 2) && near(supp.cy, 120, 2),
    `(${supp.cx?.toFixed(1)},${supp.cy?.toFixed(1)})`);
  check('T7 in-paint fills the glint holes (area > un-suppressed)', supp.area > raw.area, `supp=${supp.area} raw=${raw.area}`);
  check('T7 glints biased the un-suppressed center rightward', raw.cx > supp.cx + 0.4, `raw.cx=${raw.cx?.toFixed(1)} supp.cx=${supp.cx?.toFixed(1)}`);
  check('T7 in-paint keeps confidence high', supp.confidence > 0.8, `conf=${supp.confidence}`);
}

// --- Test 8: #2 PCCR spike — glints located on the RAW image + PCCR vector -----
{
  const w = 320; const h = 240;
  const img = ellipseImage(w, h, 160, 120, 24, 20, 0); // dark pupil at (160,120), bg 200
  const dot = (cx, cy, rad, val) => {
    for (let yy = -rad; yy <= rad; yy++) for (let xx = -rad; xx <= rad; xx++) {
      if (xx * xx + yy * yy <= rad * rad) img.gray[(cy + yy) * w + (cx + xx)] = val;
    }
  };
  dot(148, 116, 1, 255); dot(152, 116, 1, 255); // two clean, separated LED glints on the pupil
  // Explicit glint config: the detector still works and stays tested even though IR.detector.glint
  // is null (PCCR #2 killed on-rig 2026-07-13 — pupil−glint was 3× worse than the pupil center).
  const r = detectPupil(img, { glint: { thresh: 230, searchRadius: 50, minArea: 1, maxArea: 50, maxGlints: 2 } });
  check('T8 pupil still found with glints present', r.found && near(r.cx, 160, 2) && near(r.cy, 120, 2), `(${r.cx?.toFixed(1)},${r.cy?.toFixed(1)})`);
  check('T8 detects the two glints on the raw image', Array.isArray(r.glints) && r.glints.length === 2, `n=${r.glints?.length}`);
  check('T8 glint reference at the glint midpoint', r.glint && near(r.glint.x, 150, 1.5) && near(r.glint.y, 116, 1.5) && r.glint.n === 2, `ref=(${r.glint?.x.toFixed(1)},${r.glint?.y.toFixed(1)})`);
  check('T8 PCCR vector = pupil − glint (≈10,4)', near(r.pccrX, 10, 2) && near(r.pccrY, 4, 2), `pccr=(${r.pccrX?.toFixed(1)},${r.pccrY?.toFixed(1)})`);
  check('T8 glint detection OFF by default (no config → no glints)', detectPupil(img).glints === undefined);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
