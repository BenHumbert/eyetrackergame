/**
 * dev/calibRetry.test.mjs — Run: node dev/calibRetry.test.mjs
 * Proves the calibration point-retry fix (2026-07-14 audit): a dot whose capture window
 * yielded too few usable frames (blink burst / IR pupil loss) is RETRIED once instead of
 * silently skipped — a lost corner dot costs accuracy exactly where it's worst, and a
 * lost validation dot weakens the accuracy gate. A second failure advances (no stall).
 */
import { Calibration } from '../src/calibration.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const cal = new Calibration({
  geom: { pxPitchMm: 0.27, viewDistMm: 450 },
  viewport: { w: 1000, h: 800 },
  onDone: () => {},
  mode: 'ir',
});
cal.idx = 0;
cal.state = 'capture';
cal.buffer = []; // empty capture window → aggregateFeatures returns null

cal._finishPoint(1000);
check('failed dot is retried (idx unchanged)', cal.idx === 0, `idx=${cal.idx}`);
check('retry re-enters the point flow (blink state)', cal.state === 'blink', cal.state);
check('retry flag set on the point', cal.points[0].retriedOnce === true);
check('no row was recorded for the failed capture', cal.calRows.length === 0);

cal.state = 'capture';
cal.buffer = []; // fails AGAIN → must advance, not stall
cal._finishPoint(2000);
check('second failure advances to the next dot', cal.idx === 1, `idx=${cal.idx}`);
check('still no phantom row recorded', cal.calRows.length === 0);

// A successful dot must not consume the retry machinery of later dots.
check('next point has no retry flag yet', !cal.points[1].retriedOnce);

// --- corner capture boost (2026-07-14 edge audit) --------------------------------------
import { CALIBRATION } from '../src/config.js';
const base = CALIBRATION.captureMs;
const boost = CALIBRATION.cornerCaptureBoost || 1;
check('corner dot gets the boosted capture window',
  cal._captureMsFor({ pos: [0.05, 0.05] }) === base * boost && cal._captureMsFor({ pos: [0.95, 0.95] }) === base * boost);
check('edge-mid dot (one axis extreme) is NOT boosted', cal._captureMsFor({ pos: [0.35, 0.05] }) === base);
check('interior dot is NOT boosted', cal._captureMsFor({ pos: [0.35, 0.65] }) === base);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
