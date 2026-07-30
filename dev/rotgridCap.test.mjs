/**
 * Unit test for capRotgridRows (src/calibration.js) — caps the head-rotation grid's
 * contribution to the gaze fit (keep K most-reliable rows per dot) without touching
 * non-rotgrid rows or mutating the input. Run: node dev/rotgridCap.test.mjs
 */
import { capRotgridRows, pickRotgridCap } from '../src/calibration.js';

let failures = 0;
const check = (name, cond, detail = '') => { const ok = !!cond; if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const eye = (n) => ({ left: { n }, right: null });
const rot = (dot, n, id) => ({ tag: 'rotgrid:' + dot, id, eye: eye(n) });
const core = [{ tag: 'grid', id: 'g0' }, { tag: 'grid', id: 'g1' }, { tag: 'headfree', id: 'h0' }];

// --- Test 1: keep top-K per dot by frame count; core untouched -----------------
{
  const rows = [
    ...core,
    rot(0, 5, 'a'), rot(0, 10, 'b'), rot(0, 2, 'c'), rot(0, 8, 'd'), rot(0, 1, 'e'), // dot0: keep n=10,8,5
    rot(1, 3, 'f'), rot(1, 9, 'g'), // dot1: only 2 -> keep both
  ];
  const out = capRotgridRows(rows, 3);
  const ids = out.map((r) => r.id);
  check('T1 core rows all kept', ['g0', 'g1', 'h0'].every((i) => ids.includes(i)));
  const dot0 = out.filter((r) => r.tag === 'rotgrid:0');
  check('T1 dot0 capped to 3', dot0.length === 3, `got ${dot0.length}`);
  check('T1 dot0 kept the highest-n (b,d,a)', ['b', 'd', 'a'].every((i) => ids.includes(i)) && !ids.includes('c') && !ids.includes('e'));
  check('T1 dot1 (<K) keeps both', out.filter((r) => r.tag === 'rotgrid:1').length === 2);
  check('T1 total = 3 core + 3 + 2', out.length === 8, `got ${out.length}`);
  check('T1 every dot still represented', new Set(out.filter((r) => r.tag?.startsWith('rotgrid')).map((r) => r.tag)).size === 2);
}

// --- Test 2: input not mutated -------------------------------------------------
{
  const rows = [...core, rot(0, 5, 'a'), rot(0, 6, 'b'), rot(0, 7, 'c'), rot(0, 8, 'd')];
  const before = rows.length;
  capRotgridRows(rows, 2);
  check('T2 input array length unchanged', rows.length === before, `got ${rows.length}`);
  check('T2 input order/content unchanged', rows[3].id === 'a' && rows.at(-1).id === 'd');
}

// --- Test 3: no rotgrid rows -> unchanged set ---------------------------------
{
  const rows = [...core];
  const out = capRotgridRows(rows, 3);
  check('T3 no rotgrid -> same length', out.length === rows.length);
}

// --- Test 4: cap = 0 drops all rotgrid; <0 keeps all --------------------------
{
  const rows = [...core, rot(0, 5, 'a'), rot(1, 6, 'b')];
  check('T4 cap 0 drops rotgrid', capRotgridRows(rows, 0).filter((r) => r.tag?.startsWith('rotgrid')).length === 0);
  check('T4 cap 0 keeps core', capRotgridRows(rows, 0).length === 3);
  check('T4 cap -1 keeps all', capRotgridRows(rows, -1).length === 5);
  check('T4 cap NaN keeps all', capRotgridRows(rows, NaN).length === 5);
}

// --- Test 5: rows with no eye payload sort as 0 (no crash) --------------------
{
  const rows = [...core, { tag: 'rotgrid:0', id: 'x' }, { tag: 'rotgrid:0', id: 'y', eye: eye(4) }, { tag: 'rotgrid:0', id: 'z' }];
  const out = capRotgridRows(rows, 1);
  const dot0 = out.filter((r) => r.tag === 'rotgrid:0');
  check('T5 no-eye rows handled, keeps the one with frames', dot0.length === 1 && dot0[0].id === 'y');
}

// ---------------------------------------------------------------------------
// pickRotgridCap — auto-select the rotgrid FIT cap per-don by LOO over central rows.
// (On-rig validation lives in the export analysis; these cover the mechanics.)
// ---------------------------------------------------------------------------
const CANDS = [0, 1, 3, 10, Infinity];
const feat = (u, v, yaw = 0, pitch = 0) => ({ u, v, yaw, pitch, roll: 0, dist: -35, tx: 0, ty: 0 });
const MAP = (u, v) => ({ x: 1000 * u + 1200, y: 900 * v + 700 }); // clean feature→screen truth
const grid = (u, v) => { const p = MAP(u, v); return { f: feat(u, v), x: p.x, y: p.y, tag: 'grid' }; };
const rgrow = (dot, u, v, n, bias = { x: 0, y: 0 }) => {
  const p = MAP(u, v);
  return { f: feat(u, v), x: p.x + bias.x, y: p.y + bias.y, tag: 'rotgrid:' + dot, eye: { left: { n }, right: null } };
};
const GRID9 = [
  grid(-0.4, -0.4), grid(0, -0.4), grid(0.4, -0.4),
  grid(-0.4, 0), grid(0, 0), grid(0.4, 0),
  grid(-0.4, 0.4), grid(0, 0.4), grid(0.4, 0.4),
];

// --- T6: BIASED rotgrid (conflicts with the central mapping) -> drop it (cap 0) ---------
{
  const rot = [];
  for (let d = 0; d < 3; d++) for (const [u, v] of [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]])
    rot.push(rgrow(d, u, v, 10, { x: 500, y: 500 })); // +500px systematic bias
  const cap = pickRotgridCap([...GRID9, ...rot], CANDS, 0.01);
  check('T6 biased rotgrid -> cap 0 (dropped)', cap === 0, `picked ${cap}`);
}

// --- T7: data-STARVED central (6 rows) + CONSISTENT rotgrid -> keep some (cap != 0) ------
{
  const central6 = [grid(-0.4, -0.4), grid(0.4, -0.4), grid(-0.4, 0.4), grid(0.4, 0.4), grid(0, 0), grid(0.2, -0.2)];
  const rot = [];
  for (let d = 0; d < 3; d++) for (const [u, v] of [[-0.5, 0.1], [0.5, -0.1], [0.1, 0.5], [-0.1, -0.5]])
    rot.push(rgrow(d, u, v, 10)); // consistent with MAP -> adding it steadies the fit
  const cap = pickRotgridCap([...central6, ...rot], CANDS, 0.01);
  check('T7 consistent rotgrid + starved central -> keeps rotgrid (cap != 0)', cap !== 0, `picked ${cap}`);
}

// --- T8: no rotgrid rows -> keep-all fallback (Infinity) --------------------------------
check('T8 no rotgrid -> keep-all', pickRotgridCap([...GRID9], CANDS, 0.01) === Infinity);

// --- T9: too few central rows (<6) -> keep-all fallback --------------------------------
check('T9 <6 central -> keep-all', pickRotgridCap([grid(0, 0), grid(0.3, 0.3), rgrow(0, 0.1, 0.1, 5)], CANDS, 0.01) === Infinity);

// --- T10: always returns a member of the candidate set --------------------------------
{
  const cap = pickRotgridCap([...GRID9, rgrow(0, 0.1, 0.1, 5), rgrow(1, -0.1, -0.1, 5)], CANDS, 0.01);
  check('T10 returns a candidate', CANDS.includes(cap), `picked ${cap}`);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
