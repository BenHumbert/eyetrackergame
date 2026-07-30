// dev/nystagmusTracker.test.mjs
// Run: node dev/nystagmusTracker.test.mjs
//
// End-to-end test of the recorder MODE (src/nystagmusTracker.js): drive it with
// synthetic per-eye IR frames where the pupil MOVES to each of the 5 fixation dots
// (so the px→degree scale can be derived from the sweep) and the LEFT eye oscillates
// ~4 Hz while the RIGHT eye is steady. Then confirm finish() → analyzeNystagmusSession
// derives degrees from the fixations, recovers the frequency, and flags the eye-vs-eye
// dissociation. (render() is skipped — it needs a canvas; the data path is verified.)

import { NystagmusTracker } from '../src/nystagmusTracker.js';

let pass = 0;
let fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const fps = 30;
const dtMs = 1000 / fps;
const geom = { pxPitchMm: 0.276, viewDistMm: 550 }; // real geom so pxToDeg works
const viewport = { w: 1000, h: 800 };

// Per-position pupil base (px): the eye rotates to each dot, so the pupil sweeps — cx for
// left/right, cy for up/down. This is what the tracker turns into a px→degree scale.
const BASE = {
  center: { cx: 160, cy: 120 },
  up: { cx: 160, cy: 85 },
  down: { cx: 160, cy: 155 },
  left: { cx: 120, cy: 120 },
  right: { cx: 200, cy: 120 },
};

function frameAt(t, key) {
  const b = BASE[key] || BASE.center;
  const leftOsc = 6 * Math.sin(2 * Math.PI * 4 * (t / 1000)); // ~1.6° half-amp horizontal @ 4 Hz
  return {
    tMs: t,
    ir: {
      left: { found: true, cx: b.cx + leftOsc, cy: b.cy, confidence: 0.9 },
      right: { found: true, cx: b.cx, cy: b.cy, confidence: 0.9 }, // steady
    },
  };
}

const m = new NystagmusTracker({ geom, viewport });
m.begin(0);
let t = 0;
let guard = 0;
while (!m.isDone(t) && guard++ < 6000) {
  const key = m.positions[Math.min(m.posIdx, m.positions.length - 1)].key;
  m.onFrame(frameAt(t, key), t);
  t += dtMs;
}

check('completes all 5 positions', m.isDone(t) && m.posIdx >= 5, `done=${m.isDone(t)} posIdx=${m.posIdx}`);

const res = m.finish().result;
check('derives degrees from the fixation sweep', res.positions[0].left.h.unit === 'deg' && res.summary.degScale === true);
check('left eye frequency ~4 Hz', res.perEye.left.medianFreqHz != null && Math.abs(res.perEye.left.medianFreqHz - 4) <= 0.6, `freq=${res.perEye.left.medianFreqHz}`);
check('left swing > right (asymmetric)', res.perEye.left.maxAmplitude > res.perEye.right.maxAmplitude, `L=${res.perEye.left.maxAmplitude} R=${res.perEye.right.maxAmplitude}`);
check('steady right eye does NOT read as oscillating', res.perEye.right.oscillatingPositions.length === 0, `osc=${res.perEye.right.oscillatingPositions}`);
check('session flags dissociation', res.summary.anyDissociation === true);
check('left oscillates across positions', res.perEye.left.oscillatingPositions.length >= 3, `osc=${res.perEye.left.oscillatingPositions}`);

// finish() also returns the raw per-frame series for opt-in export / future 3D replay.
const data = m.finish();
check('finish() returns the raw per-position series', Array.isArray(data.series) && data.series.length === 5 && data.series[0].left.length > 10);

// R3 Phase 1: a mid-run camera fault (markDegraded) permanently flags the RESULT — the object
// that persists to nystagmusLog / trend / export — so a gappy series is never read as calm.
check('clean run carries no degraded flag', data.result.degraded === undefined);
{
  m.markDegraded('left camera ended');
  m.markDegraded('right camera mute'); // later faults don't overwrite the first
  const d2 = m.finish();
  check('camera fault lands on result.degraded (first fault wins)', d2.result.degraded === 'left camera ended', `degraded=${d2.result.degraded}`);
}

// B1: the multi-point least-squares scale still derives px→deg from center + ONE extreme
// when the other extreme is flaky (too few frames). The old two-point secant returned null
// here because it required BOTH left AND right.
{
  const m2 = new NystagmusTracker({ geom, viewport });
  const idxOf = (k) => m2.positions.findIndex((p) => p.key === k);
  const fill = (k, cx, cy, nframes) => { for (let i = 0; i < nframes; i++) m2.buffers[idxOf(k)].left.push({ t: i * dtMs, x: cx, y: cy, conf: 0.9 }); };
  fill('center', 160, 120, 20);
  fill('left', 120, 120, 20);
  fill('right', 200, 120, 1); // flaky: <3 frames -> ignored by medAt
  const sc = m2._scaleFor('left');
  check('B1 horizontal scale survives a flaky extreme (center + left)', sc.h != null && sc.h > 0, `h=${sc.h}`);
  // And it matches the clean full-sweep slope (center anchors it; linear data -> same slope).
  fill('right', 200, 120, 20); // now give 'right' enough frames
  const scFull = m2._scaleFor('left');
  check('B1 3-point fit ≈ 2-point fit on linear data', Math.abs(scFull.h - sc.h) < 0.05 * sc.h, `2pt=${sc.h} 3pt=${scFull.h}`);
}

// T2: Fusion emits on ANY source advance, so the SAME IR pupil (unchanged e.tMs) can arrive
// on multiple fused frames. onFrame must buffer a side only when its IR frame time advanced,
// and stamp the sample with that IR frame time — so duplicate staircase points can't inflate
// the autocorrelation / swing, and the series is spaced by camera time.
{
  const md = new NystagmusTracker({ geom, viewport });
  md.begin(0);
  const f = (etMs) => ({ ir: { left: { found: true, cx: 160, cy: 120, confidence: 0.9, tMs: etMs }, right: { found: false } } });
  md.onFrame(f(1000), 1250); // dt >= acquireMs(1200) → flip to capture, no buffer yet
  md.onFrame(f(1000), 1300); // capture: new IR frame (e.tMs 1000) → buffer
  md.onFrame(f(1000), 1350); // same IR pupil re-delivered by the fused loop → skip
  md.onFrame(f(1000), 1400); // still the same IR frame → skip
  md.onFrame(f(1033), 1450); // next real IR frame (e.tMs 1033) → buffer
  md.onFrame(f(1033), 1500); // duplicate again → skip
  const buf = md.buffers[0].left;
  check('T2 de-dups a re-delivered IR frame (buffered once per e.tMs)', buf.length === 2, `len=${buf.length}`);
  check('T2 sample t is the IR frame time, not the fused loop time', buf[0].t === 1000 && buf[1].t === 1033, `t=${buf.map((s) => s.t)}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
