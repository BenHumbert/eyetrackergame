/**
 * dev/rigHealth.test.mjs — Run: node dev/rigHealth.test.mjs
 * Proves the rig-aim sanity check (irTracking.rigAimWarning): a pupil NEUTRAL captured
 * near a camera frame edge flags the camera as mis-aimed. Calibrated against the real
 * 2026-07-15 failure (right neutral x=57 of 320 → garbage session) and the healthy
 * 2026-07-13 rigs (neutrals well inside the frame → no warning).
 */
import { rigAimWarning } from '../src/irTracking.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

const W = 320, H = 240;

// the real failure case: right-eye neutral from the 2026-07-15 session
check('real bad rig (x=57) → left-edge warning', rigAimWarning({ x: 56.8, y: 139.1 }, W, H) === 'left edge');
// the healthy rigs from 2026-07-13 must NOT warn (no false alarms on good sessions)
check('healthy s2 right neutral (148.7,137.0) → ok', rigAimWarning({ x: 148.65, y: 137.02 }, W, H) === null);
check('healthy s2 left neutral (157.3,155.9) → ok', rigAimWarning({ x: 157.28, y: 155.86 }, W, H) === null);
check('healthy 07-15 left neutral (163.1,164.6) → ok', rigAimWarning({ x: 163.12, y: 164.59 }, W, H) === null);

// each edge is detected
check('right edge', rigAimWarning({ x: 300, y: 120 }, W, H) === 'right edge');
check('top edge', rigAimWarning({ x: 160, y: 20 }, W, H) === 'top edge');
check('bottom edge', rigAimWarning({ x: 160, y: 230 }, W, H) === 'bottom edge');
check('dead center → ok', rigAimWarning({ x: 160, y: 120 }, W, H) === null);

// exact boundary behaviour + custom margin
check('exactly at the 20% line is OK (strict <)', rigAimWarning({ x: 64, y: 120 }, W, H) === null);
check('custom frac: a 15% margin does not flag x=57 (56.8 > 48)', rigAimWarning({ x: 56.8, y: 139.1 }, W, H, 0.15) === null);

// degenerate inputs never warn (defensive)
check('missing neutral → null', rigAimWarning(null, W, H) === null);
check('NaN neutral → null', rigAimWarning({ x: NaN, y: 120 }, W, H) === null);
check('zero dims → null', rigAimWarning({ x: 10, y: 10 }, 0, 0) === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
