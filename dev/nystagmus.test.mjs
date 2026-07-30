// dev/nystagmus.test.mjs
// Run: node dev/nystagmus.test.mjs
//
// Verifies the rebuilt per-eye nystagmus math (src/analysis.js): a synthetic eye
// oscillation of KNOWN frequency + swing is recovered in degrees (swing = peak-to-peak,
// p95−p5); swing scales correctly with the px→degree scale; a STEADY eye — including a
// NOISY one and a slowly DRIFTING one — reads as NOT oscillating (the false-positive
// fix); and the eye-vs-eye difference (dissociation) is detected. Clinical core → tight.

import { analyzeEyeWindow, analyzeNystagmusSession } from '../src/analysis.js';

let pass = 0;
let fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

// Per-eye px-per-degree scale, the way nystagmusTracker derives it from the 5 fixations.
const scaleFor = (eyeR) => ({ h: (eyeR * Math.PI) / 180, v: (eyeR * Math.PI) / 180 });

// Deterministic RNG for the noise test.
let seed = 12345;
const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };

// Synthesize a per-eye pupil series: a clean sine of half-amplitude `ampDeg` at `f` Hz on
// one axis, optionally + uniform pixel noise + a slow linear drift. Pixel oscillation is
// derived from `eyeRadius` so the deg conversion has a known target.
function synth({ f = 4, ampDeg = 1, eyeRadius = 100, n = 150, fps = 30, axis = 'h', mean = 70, noisePx = 0, driftPx = 0 }) {
  const apx = eyeRadius * Math.tan((ampDeg * Math.PI) / 180);
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = (i * 1000) / fps;
    const osc = apx * Math.sin(2 * Math.PI * f * (t / 1000));
    const noise = noisePx ? (rnd() - 0.5) * 2 * noisePx : 0;
    const drift = driftPx ? (driftPx * i) / n : 0;
    const val = mean + osc + noise + drift;
    out.push({ t, x: axis === 'h' ? val : mean, y: axis === 'v' ? val : mean, conf: 1 });
  }
  return out;
}

// --- Frequency + swing recovery (the core) ---
const s = synth({ f: 4, ampDeg: 1, eyeRadius: 100, axis: 'h' });
const w = analyzeEyeWindow(s, scaleFor(100));
check('recovers frequency ~4 Hz', w.h.freqHz != null && Math.abs(w.h.freqHz - 4) <= 0.5, `freq=${w.h.freqHz}`);
// half-amplitude 1° sine → peak-to-peak swing ≈ 2°.
check('recovers peak-to-peak swing (~2°)', w.h.amplitude > 1.6 && w.h.amplitude < 2.3, `swing=${w.h.amplitude}`);
check('reports degrees + flags oscillation', w.h.unit === 'deg' && w.h.isOscillating === true);
check('quiet axis (V) reads as NOT oscillating', w.v.isOscillating === false, `vSwing=${w.v.amplitude}`);

// --- Steady eye → no oscillation (these are the false-positive fixes) ---
const flat = analyzeEyeWindow(synth({ ampDeg: 0, eyeRadius: 100 }), scaleFor(100));
check('flat steady eye → not oscillating', flat.h.isOscillating === false && flat.h.amplitude < 0.3, `swing=${flat.h.amplitude}`);

const noisy = analyzeEyeWindow(synth({ ampDeg: 0, eyeRadius: 100, noisePx: 3 }), scaleFor(100));
check('NOISY steady eye → not oscillating (rhythmicity gate)', noisy.h.isOscillating === false, `strength=${noisy.h.strength} swing=${noisy.h.amplitude}`);

const drifting = analyzeEyeWindow(synth({ ampDeg: 0, eyeRadius: 100, driftPx: 30 }), scaleFor(100));
check('slow-drifting steady eye → not oscillating (high-pass)', drifting.h.isOscillating === false, `strength=${drifting.h.strength} swing=${drifting.h.amplitude}`);

// --- Swing scales inversely with the px→degree scale (bigger eye = smaller angle per px) ---
const a100 = analyzeEyeWindow(s, scaleFor(100));
const a200 = analyzeEyeWindow(s, scaleFor(200));
check('swing halves when eyeball radius doubles', Math.abs(a200.h.amplitude - a100.h.amplitude / 2) < 0.2,
  `r100=${a100.h.amplitude} r200=${a200.h.amplitude}`);

// --- No scale → relative (pixel) units, not faked degrees ---
const px = analyzeEyeWindow(s, null);
check('no scale → relative pixel units', px.h.unit === 'px' && px.quality.degScale === false);

// --- Eye-vs-eye: dissociation detected; conjugate (equal) not flagged ---
const dissoc = analyzeNystagmusSession({
  scale: { left: scaleFor(100), right: scaleFor(100) },
  positions: [{ key: 'center', left: synth({ f: 4, ampDeg: 1, axis: 'h' }), right: synth({ f: 4, ampDeg: 0.05, axis: 'h' }) }],
});
check('dissociation flagged (one eye oscillates, other quiet)', dissoc.positions[0].conjugacy.dissociated === true);
check('session summary reports dissociation + larger left swing',
  dissoc.summary.anyDissociation === true && dissoc.perEye.left.maxAmplitude > dissoc.perEye.right.maxAmplitude);

const conj = analyzeNystagmusSession({
  scale: { left: scaleFor(100), right: scaleFor(100) },
  positions: [{ key: 'center', left: synth({ f: 4, ampDeg: 1, axis: 'h' }), right: synth({ f: 4, ampDeg: 1, axis: 'h' }) }],
});
check('conjugate (equal) eyes → not dissociated', conj.positions[0].conjugacy.dissociated === false);

// --- Dissociation only flagged in real degrees: with NO scale (px), don't claim it ---
const pxDissoc = analyzeNystagmusSession({
  scale: { left: null, right: null },
  positions: [{ key: 'center', left: synth({ f: 4, ampDeg: 1, axis: 'h' }), right: synth({ f: 4, ampDeg: 0.05, axis: 'h' }) }],
});
check('px-only session does not claim dissociation', pxDissoc.summary.anyDissociation === false && pxDissoc.summary.degScale === false);

// --- "Null" position = least oscillation across positions ---
const sweep = analyzeNystagmusSession({
  scale: { left: scaleFor(100), right: scaleFor(100) },
  positions: [
    { key: 'center', left: synth({ f: 4, ampDeg: 0.1, axis: 'h' }), right: synth({ f: 4, ampDeg: 0.1, axis: 'h' }) },
    { key: 'left', left: synth({ f: 4, ampDeg: 2, axis: 'h' }), right: synth({ f: 4, ampDeg: 2, axis: 'h' }) },
    { key: 'right', left: synth({ f: 4, ampDeg: 1.5, axis: 'h' }), right: synth({ f: 4, ampDeg: 1.5, axis: 'h' }) },
  ],
});
check('finds the null (quietest) gaze position', sweep.perEye.left.nullPosition === 'center', `null=${sweep.perEye.left.nullPosition}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
