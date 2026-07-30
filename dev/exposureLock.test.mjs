// dev/exposureLock.test.mjs — Run: node dev/exposureLock.test.mjs
// Proves the #5 exposure-lock builder (irTracking.buildExposureLock): from a track's current
// getSettings() + getCapabilities() it freezes the auto MODES to 'manual' and pins the converged
// NUMERIC values, including only keys the camera actually supports.
import { buildExposureLock } from '../src/irTracking.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };

// A full-featured UVC camera: modes are arrays of allowed strings, numerics are {min,max}.
const caps = {
  exposureMode: ['continuous', 'manual'], whiteBalanceMode: ['continuous', 'manual'], focusMode: ['continuous', 'manual'],
  exposureTime: { min: 1, max: 2500 }, gain: { min: 0, max: 100 }, brightness: { min: -64, max: 64 },
};
const settings = { exposureMode: 'continuous', exposureTime: 312, gain: 8, brightness: -16, width: 320, height: 240 };
const lock = buildExposureLock(settings, caps);
check('freezes all three modes to manual', lock.exposureMode === 'manual' && lock.whiteBalanceMode === 'manual' && lock.focusMode === 'manual');
check('pins the converged numeric values', lock.exposureTime === 312 && lock.gain === 8 && lock.brightness === -16);
check('ignores non-lock settings (width/height)', !('width' in lock) && !('height' in lock));

// Camera exposing only the mode (no readable numeric) → still freezes the mode.
const lock2 = buildExposureLock({ exposureMode: 'continuous' }, { exposureMode: ['continuous', 'manual'] });
check('locks mode even when no numeric values readable', lock2.exposureMode === 'manual' && !('exposureTime' in lock2));

// Camera with NO controls → empty (applyCameraControls then no-ops).
check('no supported controls → empty object', Object.keys(buildExposureLock({}, {})).length === 0);

// A numeric in caps but ABSENT from settings must not be invented.
check('skips numeric present in caps but missing in settings',
  !('gain' in buildExposureLock({ exposureTime: 100 }, { exposureTime: { min: 1, max: 200 }, gain: { min: 0, max: 10 } })));

// Custom keys list is honoured.
const lock3 = buildExposureLock(settings, caps, ['exposureTime']);
check('honours a custom keys list', lock3.exposureTime === 312 && !('gain' in lock3) && !('brightness' in lock3));

// A camera that reports a mode NOT supporting 'manual' must not be locked to manual.
check('does not force manual when the camera lacks it', !('exposureMode' in buildExposureLock({}, { exposureMode: ['continuous'] })));

// Non-array truthy mode cap (defensive) is still handled.
check('handles non-array mode cap defensively', buildExposureLock({}, { exposureMode: true }).exposureMode === 'manual');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
