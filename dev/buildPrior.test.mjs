/**
 * End-to-end test for the prior-builder: synthesize an exported dataset, run
 * dev/buildPrior.mjs on it, and confirm the resulting prior.json loads into a
 * ready GazeModel. Run: node dev/buildPrior.test.mjs
 */
import { execSync } from 'node:child_process';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { GazeModel } from '../src/gaze.js';

let failures = 0;
const check = (name, cond, detail = '') => { const ok = !!cond; if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

let s = 99;
const rnd = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
const rand = (a, b) => a + (b - a) * rnd();

const W = 1920, H = 1080;
const rows = [];
for (let i = 0; i < 40; i++) {
  const f = { u: rand(-1, 1), v: rand(-1, 1), yaw: rand(-0.3, 0.3), pitch: rand(-0.3, 0.3), dist: rand(40, 60) };
  const x = 960 + 700 * f.u + 80 * f.yaw + 6 * (f.u * f.dist);
  const y = 540 + 700 * f.v + 80 * f.pitch + 6 * (f.v * f.dist);
  rows.push({ f, x: +x.toFixed(1), y: +y.toFixed(1), nx: +(x / W).toFixed(4), ny: +(y / H).toFixed(4), tag: i < 16 ? 'grid' : 'pose:center' });
}
const dataset = { schema: 'eyescore-gaze-dataset/v1', mode: 'ir', viewport: { w: W, h: H }, rows, validation: [] };

const dsPath = 'dev/_sample-dataset.json';
const priorPath = 'dev/_prior.json';
writeFileSync(dsPath, JSON.stringify(dataset));

try {
  const out = execSync(`node dev/buildPrior.mjs ${priorPath} ${dsPath}`, { encoding: 'utf8' });
  check('buildPrior ran', /Wrote/.test(out), out.trim().split('\n').pop());
  const prior = JSON.parse(readFileSync(priorPath, 'utf8'));
  check('prior schema + mode', prior.schema === 'eyescore-gaze-prior/v1' && prior.mode === 'ir');
  check('prior has samples count', prior.nSamples === rows.length, `nSamples=${prior.nSamples}`);
  const m = GazeModel.fromJSON(prior);
  check('prior loads into a ready GazeModel', m && m.isReady && m.wx.length === 17);
  // Sanity: prior predicts near the synthetic mapping it was built from.
  const f = { u: 0.5, v: -0.3, yaw: 0.1, pitch: 0.05, dist: 50 };
  const p = m.predict(f);
  const tx = 960 + 700 * f.u + 80 * f.yaw + 6 * (f.u * f.dist);
  check('prior predicts in the right ballpark', Math.abs(p.x - tx) < 40, `pred ${p.x.toFixed(0)} vs ${tx.toFixed(0)}`);
} finally {
  try { rmSync(dsPath); } catch (_) {}
  try { rmSync(priorPath); } catch (_) {}
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
