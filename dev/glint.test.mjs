// dev/glint.test.mjs — Run: node dev/glint.test.mjs
// Proves the #2 PCCR glint detector (src/glint.js): finds the two IR-LED specular dots
// near the pupil, orders them nearest-first, rejects specks + big over-exposed regions +
// out-of-range + sub-threshold spots, and the reference is their midpoint.
import { detectGlints, glintReference } from '../src/glint.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const W = 64, H = 64;
// Draw filled disks of a given brightness onto a dim background.
function img(dots, bg = 30) {
  const g = new Uint8Array(W * H).fill(bg);
  for (const d of dots) {
    for (let y = -d.r; y <= d.r; y++) {
      for (let x = -d.r; x <= d.r; x++) {
        if (x * x + y * y > d.r * d.r) continue;
        const px = d.x + x, py = d.y + y;
        if (px < 0 || py < 0 || px >= W || py >= H) continue;
        g[py * W + px] = d.val;
      }
    }
  }
  return g;
}

// Two glints straddling a pupil centered at (32,32).
const two = img([{ x: 28, y: 30, r: 1, val: 255 }, { x: 36, y: 30, r: 1, val: 255 }]);
const gl = detectGlints(two, W, H, { searchCx: 32, searchCy: 32, searchRadius: 20, thresh: 200 });
check('detects two glints', gl.length === 2, `got ${gl.length}`);
check('glint centroids land on the dots', gl.every((g) => [28, 36].some((x) => Math.abs(g.x - x) < 1.5) && Math.abs(g.y - 30) < 1.5));
const ref = glintReference(gl);
check('reference is the midpoint of the two glints', Math.abs(ref.x - 32) < 1 && Math.abs(ref.y - 30) < 1 && ref.n === 2, `${ref.x.toFixed(1)},${ref.y.toFixed(1)}`);

// Nearest-first ordering: search centered on the RIGHT glint.
const gl2 = detectGlints(two, W, H, { searchCx: 36, searchCy: 30, searchRadius: 20, thresh: 200 });
check('nearest glint ranked first', Math.abs(gl2[0].x - 36) < 1.5, `first.x=${gl2[0].x.toFixed(1)}`);

// A big over-exposed region (area ≫ maxArea) is NOT a glint.
const blob = img([{ x: 32, y: 32, r: 8, val: 255 }]); // ~200 px
check('big over-exposed blob rejected (area > maxArea)', detectGlints(blob, W, H, { searchCx: 32, searchCy: 32, searchRadius: 30, thresh: 200, maxArea: 50 }).length === 0);

// A glint outside the search radius is ignored.
const far = img([{ x: 60, y: 60, r: 1, val: 255 }]);
check('glint outside searchRadius ignored', detectGlints(far, W, H, { searchCx: 32, searchCy: 32, searchRadius: 10, thresh: 200 }).length === 0);

// A dim (sub-threshold) spot is ignored.
const dim = img([{ x: 32, y: 32, r: 1, val: 150 }]);
check('sub-threshold spot ignored', detectGlints(dim, W, H, { searchCx: 32, searchCy: 32, searchRadius: 20, thresh: 200 }).length === 0);

// maxGlints cap: three bright dots → keep the 2 nearest the pupil.
const three = img([{ x: 30, y: 32, r: 1, val: 255 }, { x: 34, y: 32, r: 1, val: 255 }, { x: 32, y: 50, r: 1, val: 255 }]);
const cap = detectGlints(three, W, H, { searchCx: 32, searchCy: 32, searchRadius: 25, thresh: 200, maxGlints: 2 });
check('maxGlints keeps the 2 nearest the pupil', cap.length === 2 && cap.every((g) => Math.abs(g.y - 32) < 1.5), `n=${cap.length}`);

check('none → empty array + null reference', detectGlints(img([]), W, H, { searchCx: 32, searchCy: 32, searchRadius: 20, thresh: 200 }).length === 0 && glintReference([]) === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
