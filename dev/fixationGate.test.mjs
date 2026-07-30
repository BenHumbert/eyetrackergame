/**
 * Unit test for keepFixatedSamples (src/calibration.js) — the fixation-consistency gate for
 * the head-motion calibration passes. Within a head-pose bin the eyes hold ONE dot, so a
 * glanced-away frame is a (u,v) outlier; the gate MAD-rejects those, adapts to the natural
 * VOR spread (no false rejection), and falls back to all samples on a thin bin.
 * Run: node dev/fixationGate.test.mjs
 */
import { keepFixatedSamples } from '../src/calibration.js';

let failures = 0;
const check = (name, cond, detail = '') => { const ok = !!cond; if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const mk = (u, v) => ({ feature: { u, v } });

// --- Test 1: reject clear look-away outliers, keep the fixating cluster ----------
{
  const fixate = [];
  for (let i = 0; i < 12; i++) fixate.push(mk(0.20 + ((i % 3) - 1) * 0.01, 0.10 + ((i % 3) - 1) * 0.01)); // u,v ~ 0.19..0.21 / 0.09..0.11
  const away = [mk(0.90, -0.40), mk(-0.60, 0.50), mk(0.85, 0.60)]; // glanced at a toy: far off in u AND v
  const bin = [...fixate, ...away];
  const kept = keepFixatedSamples(bin);
  check('T1 all 3 look-aways dropped', kept.length === 12, `kept ${kept.length}`);
  check('T1 no far-off sample survived', !kept.some((s) => Math.abs(s.feature.u) > 0.5 || Math.abs(s.feature.v) > 0.4));
  check('T1 every fixating sample survived', fixate.every((s) => kept.includes(s)));
  check('T1 input not mutated', bin.length === 15);
}

// --- Test 2: does NOT over-reject a legitimate VOR spread (no outliers) ----------
// Holding one dot while the head turns across the bin makes u,v ramp smoothly — this is
// the compensatory eye rotation, not a wander, and must be kept.
{
  const bin = [];
  for (let i = 0; i < 10; i++) { const t = i / 9; bin.push(mk(0.10 + 0.20 * t, 0.05 + 0.20 * t)); } // u 0.10..0.30
  const kept = keepFixatedSamples(bin);
  check('T2 clean VOR spread fully kept', kept.length === 10, `kept ${kept.length}`);
}

// --- Test 3: thin bin (<4) falls back to all — can't estimate spread reliably ----
{
  const thin = [mk(0.20, 0.10), mk(0.90, -0.40), mk(-0.30, 0.50)];
  const kept = keepFixatedSamples(thin);
  check('T3 thin bin returns all samples', kept.length === 3, `kept ${kept.length}`);
}

// --- Test 4: kept<3 after rejection falls back to all (never returns a nub) ------
// Two-vs-two split: rejection can't leave a trustworthy >=3 subset, so return all.
{
  const bin = [mk(0.20, 0.10), mk(0.21, 0.11), mk(0.90, -0.40), mk(0.91, -0.41)];
  const kept = keepFixatedSamples(bin);
  check('T4 ambiguous split falls back to all', kept.length === 4, `kept ${kept.length}`);
  check('T4 kept is a subset of input', kept.every((s) => bin.includes(s)));
}

// --- Test 5: guards on empty / undefined ----------------------------------------
{
  check('T5 empty -> empty', keepFixatedSamples([]).length === 0);
  check('T5 undefined -> empty', keepFixatedSamples(undefined).length === 0);
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
