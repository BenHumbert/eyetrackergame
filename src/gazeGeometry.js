/**
 * gazeGeometry.js — Pure 3D geometry for the "3D Gaze Studio" diagnostic.
 *
 * Reconstructs, in a single world frame anchored at the RGB camera (origin), a
 * scene of: the monitor rectangle (from the known physical screen), the head
 * (placed by MediaPipe's real 3D head matrix), each eyeball, and each eye's gaze
 * RAY — then intersects the rays with the screen plane so you can SEE whether the
 * geometry lands where you're actually looking.
 *
 * Roles (per the owner's design decision):
 *   - RGB face camera  → head 6DOF in world (the only camera that sees head-vs-monitor).
 *   - head-mounted IR  → eye rotation in the head (u,v), which composes cleanly onto
 *                        the head pose because the IR pupil is a pure eye-in-head signal.
 *
 * World frame: RGB camera at the origin, +X right, +Y up, +Z toward the user, so the
 * screen lies in the Z=0 plane (the webcam sits on the monitor) and the head is at +Z.
 * Head-forward is +Z in the head frame; the caller conditions the head rotation so that
 * holds (see the studio's forwardSign), which keeps this module unambiguous + testable.
 *
 * A short look-at calibration (camera → 4 corners → center) fits a per-eye linear map
 * (u,v) → eye angles (gain + kappa offset), so the drawn rays actually hit the monitor.
 * Everything here is pure + DOM-free and unit-tested in dev/gazeGeometry.test.mjs.
 */

const RAD2DEG = 180 / Math.PI;

// Approximate anatomical eyeball centers in the head/face frame (cm), matching the
// world convention (+X right, +Y up, +Z forward). Interpupillary ~6.3 cm; the eyeball
// center sits a little behind the face surface. These place the eyeballs sensibly on the
// head proxy; the calibration fits the gaze angles regardless of small offset error.
export const EYE_OFFSETS = {
  left: [-3.15, 2.8, -1.2], // subject's left eye
  right: [3.15, 2.8, -1.2],
};

// ---------------------------------------------------------------------------
// vec3 / mat3 helpers (row-major mat3 = [r0c0,r0c1,r0c2, r1c0,...]). Pure.
// ---------------------------------------------------------------------------
export const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const vscale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vlen = (a) => Math.hypot(a[0], a[1], a[2]);
export function vnorm(a) {
  const L = vlen(a) || 1e-9;
  return [a[0] / L, a[1] / L, a[2] / L];
}
export function applyMat3(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}
export function mat3T(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/**
 * Extract the 3x3 rotation (world←head) from MediaPipe's column-major 4x4 facial
 * transformation matrix (canonical face → camera space, same layout headPose3D parses).
 * data[c*4 + r] = column c, row r.
 */
export function rotFromMatrix(data) {
  return [
    data[0], data[4], data[8],
    data[1], data[5], data[9],
    data[2], data[6], data[10],
  ];
}

/** Head translation (world, cm-ish) from the same matrix — column 3. */
export function transFromMatrix(data) {
  return [data[12], data[13], data[14]];
}

// ---------------------------------------------------------------------------
// Eye direction <-> angles (head frame; forward = +Z, θx = yaw +right, θy = pitch +up)
// ---------------------------------------------------------------------------
/** Unit gaze axis in the head frame for eye angles (θx,θy) in radians. */
export function composeAxis(thetaX, thetaY) {
  const cy = Math.cos(thetaY);
  return [Math.sin(thetaX) * cy, Math.sin(thetaY), Math.cos(thetaX) * cy];
}
/** Inverse of composeAxis: a unit head-frame direction → (θx,θy) radians. */
export function axisToAngles(d) {
  const y = Math.max(-1, Math.min(1, d[1]));
  return { thetaX: Math.atan2(d[0], d[2]), thetaY: Math.asin(y) };
}

/** Eyeball center in world coords: t + R·eyeOffset. */
export function eyeballCenterWorld(R, t, eyeOffset) {
  return vadd(t, applyMat3(R, eyeOffset));
}

/** World gaze direction from head rotation + eye angles. */
export function worldGazeDir(R, thetaX, thetaY) {
  return vnorm(applyMat3(R, composeAxis(thetaX, thetaY)));
}

/** Eye angles (head frame) that a world gaze direction corresponds to under head R. */
export function anglesFromWorldDir(R, worldDir) {
  return axisToAngles(vnorm(applyMat3(mat3T(R), worldDir)));
}

// ---------------------------------------------------------------------------
// Screen geometry + ray casting
// ---------------------------------------------------------------------------
/**
 * Build the monitor rectangle in world coords (cm) from the known physical screen.
 * Camera at the origin (top-center of the screen); the screen fills the Z=0 plane,
 * spanning X∈[-W/2,W/2] and dropping down in -Y from the camera.
 * @param {object} o { screenWidthPx, screenHeightPx, pxPitchMm, camAboveMm=0, cameraOffset={x,y} }
 * @returns {{ wCm, hCm, corners:{tl,tr,br,bl,center}, cameraPoint:[0,0,0] }}
 */
export function screenRectFromGeom(o) {
  const wCm = (o.screenWidthPx * o.pxPitchMm) / 10;
  const hCm = (o.screenHeightPx * o.pxPitchMm) / 10;
  const ox = (o.cameraOffset && o.cameraOffset.x) || 0;
  const oy = (o.cameraOffset && o.cameraOffset.y) || 0;
  const topY = -((o.camAboveMm || 0) / 10) + oy; // screen top just below the camera
  const halfW = wCm / 2;
  const P = (x, y) => [x + ox, y, 0];
  return {
    wCm, hCm,
    cameraPoint: [0, 0, 0],
    corners: {
      tl: P(-halfW, topY),
      tr: P(halfW, topY),
      br: P(halfW, topY - hCm),
      bl: P(-halfW, topY - hCm),
      center: P(0, topY - hCm / 2),
    },
  };
}

/**
 * Intersect a ray (origin + s·dir, s>0) with the plane Z = zPlane.
 * Returns the world point, or null if the ray is parallel to / points away from the plane.
 */
export function rayPlaneZ(origin, dir, zPlane = 0) {
  const dz = dir[2];
  if (Math.abs(dz) < 1e-9) return null;
  const s = (zPlane - origin[2]) / dz;
  if (s <= 0) return null; // behind the eye
  return [origin[0] + dir[0] * s, origin[1] + dir[1] * s, origin[2] + dir[2] * s];
}

/** Where a calibrated eye's gaze lands on the screen plane, plus the world ray. */
export function landingPoint(calib, u, v, R, eyeCenter, zPlane = 0) {
  const thetaX = calib.gainX * u + calib.offX;
  const thetaY = calib.gainY * v + calib.offY;
  const dir = worldGazeDir(R, thetaX, thetaY);
  return { point: rayPlaneZ(eyeCenter, dir, zPlane), dir, thetaX, thetaY };
}

// ---------------------------------------------------------------------------
// Look-at calibration: fit (u,v) → eye angles from known fixation targets
// ---------------------------------------------------------------------------
/** 1-D least-squares fit y = gain·x + off. Falls back to (0, mean y) if x is constant. */
export function fitLinear(xs, ys) {
  const n = xs.length;
  if (!n) return { gain: 0, off: 0 };
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); }
  if (sxx < 1e-12) return { gain: 0, off: my };
  const gain = sxy / sxx;
  return { gain, off: my - gain * mx };
}

/**
 * Fit a per-eye linear calibration from paired (measured IR u,v) ↔ (true eye angles).
 * @param {Array<{u,v,thetaX,thetaY}>} rows
 * @returns {{ gainX, offX, gainY, offY, rmsDeg, n }}
 */
export function fitEyeCalib(rows) {
  const fx = fitLinear(rows.map((r) => r.u), rows.map((r) => r.thetaX));
  const fy = fitLinear(rows.map((r) => r.v), rows.map((r) => r.thetaY));
  let se = 0;
  for (const r of rows) {
    const px = fx.gain * r.u + fx.off;
    const py = fy.gain * r.v + fy.off;
    se += (px - r.thetaX) ** 2 + (py - r.thetaY) ** 2;
  }
  const rmsDeg = rows.length ? Math.sqrt(se / (2 * rows.length)) * RAD2DEG : 0;
  return { gainX: fx.gain, offX: fx.off, gainY: fy.gain, offY: fy.off, rmsDeg, n: rows.length };
}

/**
 * Solve a per-eye calibration end-to-end from raw look-at fixations. For each fixation we
 * know the head pose (R,t), the world target the eye was on, and the median IR (u,v); we
 * derive the true eye angle to that target and fit (u,v)→angle.
 * @param {Array<{R, t, target, u, v}>} fixations
 * @param {number[]} eyeOffset head-frame eyeball offset for THIS eye (EYE_OFFSETS.left/right)
 * @returns {{ calib, rows, residuals }} residuals[i] = {landing, target, errCm}
 */
export function solveEyeCalib(fixations, eyeOffset) {
  const rows = fixations.map((fx) => {
    const eye = eyeballCenterWorld(fx.R, fx.t, eyeOffset);
    const dir = vnorm(vsub(fx.target, eye));
    const a = anglesFromWorldDir(fx.R, dir);
    return { u: fx.u, v: fx.v, thetaX: a.thetaX, thetaY: a.thetaY };
  });
  const calib = fitEyeCalib(rows);
  const residuals = fixations.map((fx) => {
    const eye = eyeballCenterWorld(fx.R, fx.t, eyeOffset);
    const land = landingPoint(calib, fx.u, fx.v, fx.R, eye, fx.target[2]);
    const errCm = land.point ? vlen(vsub(land.point, fx.target)) : null;
    return { landing: land.point, target: fx.target, errCm };
  });
  return { calib, rows, residuals };
}
