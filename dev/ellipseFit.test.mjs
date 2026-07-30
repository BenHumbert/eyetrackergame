// dev/ellipseFit.test.mjs
// Run: node dev/ellipseFit.test.mjs
//
// Proves the robust boundary ellipse fit (src/ellipseFit.js): the cubic/eigen core,
// conic→ellipse conversion, direct fit recovery, and — the point of roadmap #4 — that
// RANSAC recovers the TRUE pupil center from an eyelid-OCCLUDED arc + lid-edge outliers,
// where the moments centroid is biased. No rig needed; this is the offline proof.

import { cubicRealRoots, conicToEllipse, fitEllipseDirect, fitEllipseRANSAC, ellipseDist } from '../src/ellipseFit.js';

let pass = 0;
let fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e;
const angNear = (a, b, e = 0.03) => { let d = Math.abs(a - b) % Math.PI; if (d > Math.PI / 2) d = Math.PI - d; return d <= e; };

// Ground-truth conic A x²+B xy+C y²+D x+E y+F=0 for an ellipse (cx,cy,semiA,semiB,theta).
function genConic(cx, cy, a, b, th) {
  const c = Math.cos(th), s = Math.sin(th);
  const Ap = (c * c) / (a * a) + (s * s) / (b * b);
  const Bp = 2 * c * s * (1 / (a * a) - 1 / (b * b));
  const Cp = (s * s) / (a * a) + (c * c) / (b * b);
  return { A: Ap, B: Bp, C: Cp, D: -2 * Ap * cx - Bp * cy, E: -Bp * cx - 2 * Cp * cy, F: Ap * cx * cx + Bp * cx * cy + Cp * cy * cy - 1 };
}
// Boundary points along the arc t∈[t0,t1].
function genPts(cx, cy, a, b, th, t0, t1, count) {
  const c = Math.cos(th), s = Math.sin(th);
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = t0 + ((t1 - t0) * i) / (count - 1);
    out.push([cx + a * c * Math.cos(t) - b * s * Math.sin(t), cy + a * s * Math.cos(t) + b * c * Math.sin(t)]);
  }
  return out;
}
const centroid = (pts) => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];

// --- cubic solver ---
{
  const r = cubicRealRoots(1, -6, 11, -6).sort((a, b) => a - b); // (x-1)(x-2)(x-3)
  check('cubic 3 real roots', near(r[0], 1, 1e-6) && near(r[1], 2, 1e-6) && near(r[2], 3, 1e-6), r.join(','));
  const r2 = cubicRealRoots(1, 0, 1, 0); // x³+x → only x=0 real
  check('cubic 1 real root', r2.length === 1 && near(r2[0], 0, 1e-6), r2.join(','));
  const r3 = cubicRealRoots(1, -5, 8, -4).sort((a, b) => a - b); // (x-1)(x-2)²
  check('cubic repeated root', near(r3[0], 1, 1e-4) && near(r3[r3.length - 1], 2, 1e-4), r3.join(','));
}

// --- conic → ellipse round-trips ---
for (const [cx, cy, a, b, th] of [[10, 20, 8, 5, 0], [0, 0, 6, 6, 0], [-15, 7, 9, 4, 0.6], [100, 50, 5, 9, 1.2]]) {
  const k = genConic(cx, cy, a, b, th);
  const e = conicToEllipse(k.A, k.B, k.C, k.D, k.E, k.F);
  const okC = e && near(e.cx, cx, 1e-4) && near(e.cy, cy, 1e-4);
  const okAx = e && near(e.semiMajor, Math.max(a, b), 1e-3) && near(e.semiMinor, Math.min(a, b), 1e-3);
  const okAng = e && angNear(e.angle, a >= b ? th : th + Math.PI / 2);
  check(`conic→ellipse (${cx},${cy},${a},${b},${th})`, okC && okAx && okAng, e ? `got c(${e.cx.toFixed(2)},${e.cy.toFixed(2)}) ax(${e.semiMajor.toFixed(2)},${e.semiMinor.toFixed(2)}) ang${e.angle.toFixed(2)}` : 'null');
}
check('conicToEllipse rejects a hyperbola', conicToEllipse(1, 0, -1, 0, 0, -1) === null);

// --- direct fit from exact points (full + partial arc) ---
{
  const full = genPts(30, 40, 12, 7, 0.4, 0, 2 * Math.PI, 40);
  const e = fitEllipseDirect(full);
  check('direct fit: full ellipse recovered', e && near(e.cx, 30, 0.05) && near(e.cy, 40, 0.05) && near(e.semiMajor, 12, 0.05) && near(e.semiMinor, 7, 0.05), JSON.stringify(e));
  const arc = genPts(30, 40, 12, 7, 0.4, -1.1, 1.1, 25); // ~126° arc
  const e2 = fitEllipseDirect(arc);
  check('direct fit: partial arc extrapolates center', e2 && near(e2.cx, 30, 0.5) && near(e2.cy, 40, 0.5), JSON.stringify(e2));
}

// --- RANSAC: robust to outliers ---
{
  const pts = genPts(50, 60, 14, 9, 0, 0, 2 * Math.PI, 60);
  for (let i = 0; i < 20; i++) pts.push([50 + (i - 10) * 3, 20 + (i % 3)]); // junk cluster
  const e = fitEllipseRANSAC(pts, { inlierTolPx: 1.0 });
  check('RANSAC: ignores outliers', e && near(e.cx, 50, 0.6) && near(e.cy, 60, 0.6) && near(e.semiMajor, 14, 0.4), JSON.stringify(e && { cx: e.cx, cy: e.cy, a: e.semiMajor, b: e.semiMinor, inl: e.inlierFrac }));
}

// --- THE MONEY TEST: eyelid occlusion. True center = (80,100). Eyelid clips the TOP,
// leaving a ~250° lower arc, and leaves a horizontal lid-edge line of boundary points. ---
{
  const cx = 80, cy = 100, a = 15, b = 10, th = 0;
  const arc = genPts(cx, cy, a, b, th, 0.9, 2 * Math.PI + 0.5, 44); // omit the top wedge (eyelid)
  const lid = [];
  for (let i = 0; i < 16; i++) lid.push([cx - 13 + i * 1.7, cy - 7 + (i % 2) * 0.4]); // straight lid edge (outliers)
  const boundary = [...arc, ...lid];

  const naive = centroid(boundary); // what a moments-style centroid would report — biased DOWN
  const e = fitEllipseRANSAC(boundary, { inlierTolPx: 1.2, iters: 200 });
  check('RANSAC recovers TRUE center under eyelid occlusion',
    e && near(e.cx, cx, 1.0) && near(e.cy, cy, 1.0),
    e ? `got (${e.cx.toFixed(1)},${e.cy.toFixed(1)}) inl=${e.inlierFrac.toFixed(2)}` : 'null');
  check('...and beats the biased centroid on the vertical (the noisy channel)',
    e && Math.abs(e.cy - cy) < Math.abs(naive[1] - cy) - 1,
    `robust dy=${e ? (e.cy - cy).toFixed(1) : '—'}  centroid dy=${(naive[1] - cy).toFixed(1)}`);
}

// --- ellipseDist sanity ---
{
  const e = { cx: 0, cy: 0, semiMajor: 10, semiMinor: 5, angle: 0 };
  check('ellipseDist ~0 on the boundary', ellipseDist(e, 10, 0) < 1e-6 && ellipseDist(e, 0, 5) < 1e-6);
  check('ellipseDist ~radial outside', near(ellipseDist(e, 12, 0), 2, 1e-6));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
