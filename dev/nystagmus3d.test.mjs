// dev/nystagmus3d.test.mjs
// Run: node dev/nystagmus3d.test.mjs
//
// Verifies the PURE math of the 3D nystagmus replay (src/nystagmus3d.js) — the parts
// that don't need a browser: the px→degree angle prep, conf gating + median neutral,
// the deg-vs-px honesty (NEVER fabricate degrees on a px-only session), linear sampling,
// the sample→eyeball-Euler mapping (amplify + clamp + sign), and the mat4/sphere helpers.
// The GLSL/WebGL rendering itself is verified in-browser (it replays stored data).

import {
  prepareReplay, sampleTrack, sampleToEuler,
  m4identity, m4mul, m4rotY, buildSphere,
} from '../src/nystagmus3d.js';

let pass = 0;
let fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e;

// Synthetic session in the real export shape: a DEG-scale left eye and a PX-only right eye.
const session = {
  at: '2026-06-30T00:00:00Z',
  result: {
    positions: [{
      key: 'center',
      left: {
        quality: { degScale: true, pxPerDegH: 3, pxPerDegV: 3, unstable: false },
        h: { amplitude: 1.0, freqHz: 4 }, v: { amplitude: 0.5, freqHz: null },
      },
      right: {
        quality: { degScale: false, pxPerDegH: null, pxPerDegV: null, unstable: true },
        h: { amplitude: 5, freqHz: null }, v: { amplitude: 5, freqHz: null },
      },
    }],
    summary: { degScale: true, unstableEyes: ['right'], reliable: false },
  },
  series: [{
    key: 'center',
    // left: one conf=0.2 frame must be dropped; median x of the 3 valid = 103.
    left: [
      { t: 1000, x: 100, y: 50, conf: 0.9 },
      { t: 1033, x: 103, y: 50, conf: 0.9 },
      { t: 1066, x: 999, y: 50, conf: 0.2 }, // dropped (low conf)
      { t: 1099, x: 106, y: 50, conf: 0.9 },
    ],
    right: [ { t: 1000, x: 200, y: 80, conf: 0.9 }, { t: 1033, x: 260, y: 80, conf: 0.9 } ],
  }],
};

const prep = prepareReplay(session);
const L = prep.positions[0].left;
const R = prep.positions[0].right;

check('deg eye: unit deg', L.unit === 'deg');
check('deg eye: low-conf frame dropped (3 valid)', L.frames.length === 3, `len=${L.frames.length}`);
check('deg eye: ax = (x-medianX)/pxPerDeg', near(L.frames[0].ax, -1) && near(L.frames[1].ax, 0) && near(L.frames[2].ax, 1), `ax=${L.frames.map((f) => f.ax)}`);
check('deg eye: tMs relative to window start', near(L.frames[0].tMs, 0) && near(L.frames[2].tMs, 99), `t=${L.frames.map((f) => f.tMs)}`);
check('deg eye: carries measured swing + freq', L.swing.h === 1.0 && L.freqHz === 4 && L.unstable === false);

check('px eye: unit px (NEVER fabricates degrees)', R.unit === 'px');
check('px eye: ax in relative px (median 230)', near(R.frames[0].ax, -30) && near(R.frames[1].ax, 30), `ax=${R.frames.map((f) => f.ax)}`);
check('px eye: unstable flag carried', R.unstable === true);
check('summary passes through', prep.summary.unstableEyes[0] === 'right' && prep.summary.reliable === false);

// --- sampleTrack: endpoints + linear interpolation ---
check('sample at start', (() => { const s = sampleTrack(L.frames, 0); return near(s.ax, -1); })());
check('sample past end clamps', (() => { const s = sampleTrack(L.frames, 99999); return near(s.ax, 1); })());
check('sample interpolates mid', (() => { const s = sampleTrack(L.frames, 16.5); return near(s.ax, -0.5, 1e-3); })(), 'between -1 and 0 at half');

// --- sampleToEuler: amplify, clamp, sign ---
const e1 = sampleToEuler({ ax: 1, ay: 1 }, 'deg', 6);
check('euler: yaw = ax*amplify deg → rad', near(e1.yaw, (6 * Math.PI) / 180));
check('euler: pitch = +ay (gaze-down → iris-down, not negated)', near(e1.pitch, (6 * Math.PI) / 180));
const e2 = sampleToEuler({ ax: 100, ay: -100 }, 'deg', 6);
check('euler: clamps to ±32° so iris stays on the sclera', near(e2.yaw, (32 * Math.PI) / 180) && near(e2.pitch, (-32 * Math.PI) / 180));
const e3 = sampleToEuler({ ax: 5, ay: 0 }, 'px', 6);
check('euler: px units use a px→display-degree mapping (smaller than deg)', e3.yaw > 0 && e3.yaw < sampleToEuler({ ax: 5, ay: 0 }, 'deg', 6).yaw);

// --- matrix + geometry helpers ---
check('m4mul identity is a no-op', (() => { const r = m4rotY(0.3); const o = m4mul(m4identity(), r); for (let i = 0; i < 16; i++) if (!near(o[i], r[i])) return false; return true; })());
const sph = buildSphere(8, 12);
check('buildSphere vertex/index counts', sph.positions.length === (8 + 1) * (12 + 1) * 3 && sph.indices.length === 8 * 12 * 6);
check('buildSphere is a UNIT sphere', (() => { for (let i = 0; i < sph.positions.length; i += 3) { const r = Math.hypot(sph.positions[i], sph.positions[i + 1], sph.positions[i + 2]); if (!near(r, 1, 1e-5)) return false; } return true; })());

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
