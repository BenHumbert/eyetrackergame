// dev/gazeGeometry.test.mjs
// Run: node dev/gazeGeometry.test.mjs
//
// Verifies the PURE geometry of the 3D Gaze Studio (src/gazeGeometry.js): vec/mat helpers,
// the eye direction<->angle round-trip, monitor placement, ray/plane casting, and — the real
// test — an END-TO-END synthetic look-at calibration. We plant a head pose + known per-eye
// gains, generate the IR (u,v) each fixation WOULD produce, and assert solveEyeCalib recovers
// the gains and the calibrated rays land back on the targets. The WebGL rendering is verified
// in-browser (it draws this same reconstructed scene).

import {
  vsub, vnorm, vlen, applyMat3, mat3T,
  rotFromMatrix, transFromMatrix,
  composeAxis, axisToAngles, eyeballCenterWorld, worldGazeDir, anglesFromWorldDir,
  screenRectFromGeom, rayPlaneZ, landingPoint, fitLinear, solveEyeCalib,
  EYE_OFFSETS,
} from '../src/gazeGeometry.js';

let pass = 0;
let fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`FAIL   ${n}   ${d}`); } };
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e;
const vnear = (a, b, e = 1e-6) => a && b && near(a[0], b[0], e) && near(a[1], b[1], e) && near(a[2], b[2], e);

// --- tiny row-major 3x3 rotation builders (world<-head), matching applyMat3 ---
const Rx = (a) => { const c = Math.cos(a); const s = Math.sin(a); return [1, 0, 0, 0, c, -s, 0, s, c]; };
const Ry = (a) => { const c = Math.cos(a); const s = Math.sin(a); return [c, 0, s, 0, 1, 0, -s, 0, c]; };
const Rz = (a) => { const c = Math.cos(a); const s = Math.sin(a); return [c, -s, 0, s, c, 0, 0, 0, 1]; };
const mul = (A, B) => { const o = new Array(9).fill(0); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) { let s = 0; for (let k = 0; k < 3; k++) s += A[r * 3 + k] * B[k * 3 + c]; o[r * 3 + c] = s; } return o; };

// --- vec/mat helpers ---
check('vsub/vlen', near(vlen(vsub([3, 4, 0], [0, 0, 0])), 5));
check('vnorm is unit', near(vlen(vnorm([2, 0, 0])), 1));
check('applyMat3 identity', vnear(applyMat3([1, 0, 0, 0, 1, 0, 0, 0, 1], [7, 8, 9]), [7, 8, 9]));
check('Ry(pi) maps +Z to -Z (head faces the screen)', vnear(applyMat3(Ry(Math.PI), [0, 0, 1]), [0, 0, -1]));
check('mat3T transposes', (() => { const R = Ry(0.3); const t = mat3T(R); return near(t[1], R[3]) && near(t[2], R[6]); })());

// --- matrix parsing (column-major 4x4 like MediaPipe) ---
{
  // column-major: data[c*4+r]. Put R=Rx(0)+known cols and t at col 3.
  const data = new Array(16).fill(0);
  // identity rotation
  data[0] = 1; data[5] = 1; data[10] = 1; data[15] = 1;
  data[12] = 1.5; data[13] = -2.5; data[14] = -37;
  check('rotFromMatrix reads identity', vnear(applyMat3(rotFromMatrix(data), [1, 2, 3]), [1, 2, 3]));
  check('transFromMatrix reads column 3', vnear(transFromMatrix(data), [1.5, -2.5, -37]));
}

// --- eye direction <-> angles round-trip ---
{
  const d = composeAxis(0.2, -0.1);
  check('composeAxis is unit', near(vlen(d), 1));
  const a = axisToAngles(d);
  check('axisToAngles inverts composeAxis', near(a.thetaX, 0.2) && near(a.thetaY, -0.1), `x=${a.thetaX} y=${a.thetaY}`);
  const R = mul(Ry(Math.PI + 0.12), Rx(-0.08));
  const wd = worldGazeDir(R, 0.15, 0.05);
  const back = anglesFromWorldDir(R, wd);
  check('worldGazeDir/anglesFromWorldDir round-trip', near(back.thetaX, 0.15) && near(back.thetaY, 0.05), `x=${back.thetaX} y=${back.thetaY}`);
}

// --- screen placement (camera at top-center, screen fills -Y in the Z=0 plane) ---
{
  const s = screenRectFromGeom({ screenWidthPx: 2560, screenHeightPx: 1440, pxPitchMm: 0.26458333 });
  check('screen width in cm', near(s.wCm, (2560 * 0.26458333) / 10, 1e-4));
  check('screen height in cm', near(s.hCm, (1440 * 0.26458333) / 10, 1e-4));
  check('top corners at camera height (y=0)', near(s.corners.tl[1], 0) && near(s.corners.tr[1], 0));
  check('screen drops in -Y', s.corners.bl[1] < 0 && near(s.corners.bl[1], -s.hCm));
  check('camera is top-center (tl.x = -tr.x)', near(s.corners.tl[0], -s.corners.tr[0]) && near(s.corners.center[0], 0));
  check('all corners in Z=0 plane', s.corners.tl[2] === 0 && s.corners.br[2] === 0);
}

// --- ray/plane casting ---
{
  check('rayPlaneZ hits Z=0 in front', vnear(rayPlaneZ([0, 0, 40], [0, 0, -1], 0), [0, 0, 0]));
  check('rayPlaneZ null when pointing away', rayPlaneZ([0, 0, 40], [0, 0, 1], 0) === null);
  check('rayPlaneZ null when parallel', rayPlaneZ([0, 0, 40], [1, 0, 0], 0) === null);
}

// ===========================================================================
// END-TO-END: synthetic look-at calibration for one eye.
// ===========================================================================
{
  // Head 40 cm in front (+Z), a touch up/right, facing the screen (base 180° about Y so
  // head-forward +Z maps toward -Z world) plus a small yaw/pitch/roll.
  const R = mul(mul(Ry(Math.PI + 0.15), Rx(-0.1)), Rz(0.05));
  const t = [1.5, -3, 40];
  const eyeOffset = EYE_OFFSETS.left;
  const eye = eyeballCenterWorld(R, t, eyeOffset);

  const screen = screenRectFromGeom({ screenWidthPx: 2560, screenHeightPx: 1440, pxPitchMm: 0.26458333 });
  const targets = [
    screen.cameraPoint, // look at the camera
    screen.corners.tl, screen.corners.tr, screen.corners.br, screen.corners.bl,
    screen.corners.center,
  ];

  // Ground-truth per-eye calibration we will try to recover.
  const TRUE = { gainX: 1.1, offX: 0.03, gainY: 0.9, offY: -0.02 };
  // For each fixation, the true eye angle to the target, then the IR (u,v) that WOULD produce
  // it under TRUE:  θ = gain·(measured) + off  →  measured = (θ - off) / gain.
  const fixations = targets.map((T) => {
    const a = anglesFromWorldDir(R, vnorm(vsub(T, eye)));
    return {
      R, t, target: T,
      u: (a.thetaX - TRUE.offX) / TRUE.gainX,
      v: (a.thetaY - TRUE.offY) / TRUE.gainY,
    };
  });

  const { calib, residuals } = solveEyeCalib(fixations, eyeOffset);
  check('recovers gainX', near(calib.gainX, TRUE.gainX, 1e-9), `got ${calib.gainX}`);
  check('recovers offX', near(calib.offX, TRUE.offX, 1e-9), `got ${calib.offX}`);
  check('recovers gainY', near(calib.gainY, TRUE.gainY, 1e-9), `got ${calib.gainY}`);
  check('recovers offY', near(calib.offY, TRUE.offY, 1e-9), `got ${calib.offY}`);
  check('fit rms ~ 0 on noiseless data', calib.rmsDeg < 1e-6, `rmsDeg=${calib.rmsDeg}`);
  check('every calibrated ray lands on its target', residuals.every((r) => r.errCm != null && r.errCm < 1e-6),
    `errs=${residuals.map((r) => r.errCm && r.errCm.toExponential(1))}`);
  check('the camera fixation lands at the origin', vnear(residuals[0].landing, [0, 0, 0], 1e-6), `got ${residuals[0].landing}`);

  // landingPoint directly, using the recovered calib, matches a corner.
  const land = landingPoint(calib, fixations[1].u, fixations[1].v, R, eye, 0);
  check('landingPoint reproduces the top-left corner', vnear(land.point, screen.corners.tl, 1e-6), `got ${land.point}`);
}

// --- fitLinear degenerates gracefully on a constant x ---
{
  const f = fitLinear([2, 2, 2], [5, 5, 5]);
  check('fitLinear constant-x → gain 0, off = mean y', near(f.gain, 0) && near(f.off, 5));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
