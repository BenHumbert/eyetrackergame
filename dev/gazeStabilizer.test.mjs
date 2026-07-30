// Unit test for src/gazeStabilizer.js — blink-hold, outlier reject, coast-on-loss,
// and clean re-lock. Run: node dev/gazeStabilizer.test.mjs
import { GazeStabilizer } from '../src/gazeStabilizer.js';
import { degToPx } from '../src/geometry.js';

let failures = 0;
const check = (n, c, d = '') => { const ok = !!c; if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const near = (a, b, t) => Math.abs(a - b) <= t;

const geom = { pxPitchMm: 0.276, viewDistMm: 550 };
const DT = 1000 / 60; // 60 fps

function feedLive(s, pt, frames, t0) {
  let t = t0; let out;
  for (let i = 0; i < frames; i++) { out = s.update({ ...pt }, false, t, geom); t += DT; }
  return { out, t };
}

// --- T1: steady live passes through, high confidence, not predicted ------------
{
  const s = new GazeStabilizer();
  const { out } = feedLive(s, { x: 500, y: 400 }, 10, 0);
  check('T1 live tracks the point', near(out.x, 500, 3) && near(out.y, 400, 3), `(${out.x.toFixed(1)},${out.y.toFixed(1)})`);
  check('T1 live confidence 1, not predicted', out.confidence === 1 && out.predicted === false);
}

// --- T2: blink HOLDS the last position at zero confidence ----------------------
{
  const s = new GazeStabilizer();
  const { out: live, t } = feedLive(s, { x: 500, y: 400 }, 10, 0);
  const b = s.update(null, true, t, geom); // eyelid down
  check('T2 blink holds last xy', near(b.x, live.x, 0.01) && near(b.y, live.y, 0.01), `(${b.x.toFixed(1)},${b.y.toFixed(1)})`);
  check('T2 blink confidence 0, predicted', b.confidence === 0 && b.predicted === true && b.state === 'blink');
}

// --- T3: a single fly-away outlier is REJECTED (coasts, does not jump to it) ----
{
  const s = new GazeStabilizer();
  const { t } = feedLive(s, { x: 500, y: 400 }, 10, 0);
  const jump = s.update({ x: 1400, y: 400 }, false, t, geom); // ~900px in one frame >> physiological
  check('T3 outlier not shown at the jumped spot', jump.x < 700, `x=${jump.x.toFixed(1)}`);
  check('T3 outlier frame is predicted (coast)', jump.predicted === true);
  // A real move (the point PERSISTS) re-locks on the next frame.
  const back = s.update({ x: 1400, y: 400 }, false, t + DT, geom);
  check('T3 sustained move re-locks to new spot', near(back.x, 1400, 3) && back.predicted === false, `x=${back.x.toFixed(1)}`);
}

// --- T4: real saccade-speed move is NOT rejected (kept live) --------------------
{
  const s = new GazeStabilizer();
  const { t } = feedLive(s, { x: 500, y: 400 }, 10, 0);
  const step = degToPx(600 * (DT / 1000), geom); // 600°/s < 900 gate
  const mv = s.update({ x: 500 + step, y: 400 }, false, t, geom);
  check('T4 saccade-speed move stays live (not coasted)', mv.predicted === false && near(mv.x, 500 + step, step * 0.5), `x=${mv.x.toFixed(1)} step=${step.toFixed(0)}`);
}

// --- T5: pupil lost WHILE MOVING -> coasts forward, decays, then fades ----------
{
  const s = new GazeStabilizer();
  // Build rightward velocity.
  let t = 0; let out;
  for (let i = 0; i < 8; i++) { out = s.update({ x: 500 + i * 40, y: 400 }, false, t, geom); t += DT; }
  const xAtLoss = out.x;
  const c1 = s.update(null, false, t, geom); t += DT; // pupil lost, eye open
  const c2 = s.update(null, false, t, geom); t += DT;
  check('T5 coasts forward in the direction of motion', c1.x > xAtLoss && c2.x > c1.x, `${xAtLoss.toFixed(0)}→${c1.x.toFixed(0)}→${c2.x.toFixed(0)}`);
  check('T5 coast is predicted with <1 confidence', c1.predicted === true && c1.confidence < 1 && c1.confidence > 0);
  // Keep losing the pupil beyond coastMs -> fades out (null).
  let faded = null; for (let i = 0; i < 40; i++) { faded = s.update(null, false, t, geom); t += DT; }
  check('T5 fades out after coastMs of no pupil', faded === null);
}

// --- T6: reset clears all state ------------------------------------------------
{
  const s = new GazeStabilizer();
  feedLive(s, { x: 500, y: 400 }, 5, 0);
  s.reset();
  check('T6 after reset, blink with no history returns null', s.update(null, true, 0, geom) === null);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
