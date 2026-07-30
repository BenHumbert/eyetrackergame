/**
 * gazeStudio.js — "3D Gaze Studio" (diagnostic, IR mode).
 *
 * A live, orbitable 3rd-person view of the real geometry: the RGB camera at the world
 * origin, your monitor placed at its true physical size, your head (from MediaPipe's 3D
 * head matrix), both eyeballs, and each eye's gaze RAY landing on the screen plane. A short
 * look-at calibration — camera → 4 corners → center — fits each eye's (u,v)→angle map (the
 * verified math in gazeGeometry.js) so the rays actually hit what you're looking at.
 *
 * Head placement = RGB (the only camera that sees head-vs-monitor); eye rotation = the
 * head-mounted IR pupils (a pure eye-in-head signal that composes onto the head pose).
 *
 * Self-contained: it does NOT change how the exercises track your eyes. The 3D scene is
 * WebGL2 (reusing nystagmus3d.js's mat4/sphere helpers); the 2D HUD + look-at targets are
 * drawn on the shared top overlay canvas (ctx2d). Sign conventions that can only be resolved
 * on the real rig are exposed as live key toggles (x/y/z), mirroring the repo's approach.
 *
 * Lifecycle mirrors the other modes: begin / onFrame / render / isDone (manual quit).
 */

import {
  m4identity, m4mul, m4perspective, m4translate, m4rotX, m4rotY,
} from './nystagmus3d.js';
import {
  rotFromMatrix, transFromMatrix, eyeballCenterWorld, worldGazeDir,
  screenRectFromGeom, rayPlaneZ, solveEyeCalib, EYE_OFFSETS, vadd, vscale,
} from './gazeGeometry.js';

const ACQUIRE_MS = 700; // let the eyes land on the look-at target before sampling
const CAPTURE_MS = 800; // sampling window per fixation
const DEFAULT_CALIB = { gainX: 1.0, offX: 0, gainY: 1.0, offY: 0 }; // rough until calibrated

// The six look-at fixations. `frac` is the on-screen target (viewport fraction); the camera
// fixation has no on-screen dot (you look up at the lens) and its world target is the origin.
const FIXATIONS = [
  { key: 'camera', frac: null, label: 'Look straight at the camera lens 📷' },
  { key: 'tl', frac: [0.06, 0.06], label: 'Top-left corner' },
  { key: 'tr', frac: [0.94, 0.06], label: 'Top-right corner' },
  { key: 'br', frac: [0.94, 0.94], label: 'Bottom-right corner' },
  { key: 'bl', frac: [0.06, 0.94], label: 'Bottom-left corner' },
  { key: 'center', frac: [0.5, 0.5], label: 'Dead center' },
];

const m4scale = (s) => { const o = m4identity(); o[0] = s; o[5] = s; o[10] = s; return o; };
// 3x3 (row-major) product, matching gazeGeometry's applyMat3 convention.
function mat3mul(A, B) {
  const o = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) { let s = 0; for (let k = 0; k < 3; k++) s += A[r * 3 + k] * B[k * 3 + c]; o[r * 3 + c] = s; }
  return o;
}

const FLAT_VERT = `#version 300 es
in vec3 aPos;
uniform mat4 uModel, uView, uProj;
void main() { gl_Position = uProj * uView * uModel * vec4(aPos, 1.0); }`;
const FLAT_FRAG = `#version 300 es
precision mediump float;
uniform vec4 uColor;
out vec4 frag;
void main() { frag = uColor; }`;

export class GazeStudio {
  /** @param {object} o { canvas (WebGL2), ctx2d (2D overlay), geom, display, viewport } */
  constructor(o) {
    this.canvas = o.canvas;
    this.ctx2d = o.ctx2d;
    this.viewport = o.viewport;
    this.screen = screenRectFromGeom({
      screenWidthPx: o.display.screenWidthPx,
      screenHeightPx: o.display.screenHeightPx,
      pxPitchMm: o.geom.pxPitchMm,
      camAboveMm: 12, // the webcam sits ~1.2 cm above the top edge of the screen
    });
    // Live orbit camera.
    this.az = 0.55;
    this.el = -0.30;
    this.orbitDist = Math.max(70, this.screen.hCm * 1.6);
    this.sceneCenter = [0, -this.screen.hCm / 2, 18];
    // World axis signs converting MediaPipe camera space → studio world (resolved live on the
    // rig). Default flips Z so the head sits IN FRONT of the monitor (MediaPipe puts it at -Z),
    // and X so it stays a proper, non-mirrored rotation with +Y up. X/Y/Z keys flip each axis
    // for the WHOLE scene (head + eyes + gaze together), relative to the fixed monitor.
    this.sign = { x: -1, y: 1, z: -1 };

    this.calib = { left: { ...DEFAULT_CALIB }, right: { ...DEFAULT_CALIB } };
    this.calibrated = false;
    this.lastResiduals = null;
    this.state = 'live'; // 'live' | 'calib'
    this.fixIdx = 0;
    this.fixPhase = 'acquire';
    this.fixStart = 0;
    this._buf = { left: [], right: [] };
    this._captured = { left: [], right: [] }; // per-fixation {R,t,target,u,v}
    this.live = null; // latest reconstructed frame data
    this.startMs = null;

    this._onKey = (e) => this._key(e);
    this._onDown = (e) => this._down(e);
    this._onMove = (e) => this._move(e);
    this._onUp = () => { this._drag = null; };
    this._onWheel = (e) => { e.preventDefault(); this.orbitDist = Math.max(25, Math.min(300, this.orbitDist * (e.deltaY > 0 ? 1.1 : 0.9))); };

    this.supported = false;
    const gl = this.canvas.getContext('webgl2', { antialias: true, alpha: false });
    if (!gl) return;
    this.gl = gl;
    this.supported = true;
    this._initGL();
    window.addEventListener('keydown', this._onKey);
    this.canvas.addEventListener('pointerdown', this._onDown);
    window.addEventListener('pointermove', this._onMove);
    window.addEventListener('pointerup', this._onUp);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
  }

  begin(tMs) { this.startMs = tMs; }
  isDone() { return false; } // manual quit via the HUD
  progress() { return this.state === 'calib' ? this.fixIdx / FIXATIONS.length : 0; }

  // ---- input ----
  _key(e) {
    const k = e.key.toLowerCase();
    if (k === 'c') this._startCalibration();
    else if (k === 'x') this.sign.x *= -1;
    else if (k === 'y') this.sign.y *= -1;
    else if (k === 'z') this.sign.z *= -1;
    else if (k === 'r') { this.az = 0.55; this.el = -0.30; this.orbitDist = Math.max(70, this.screen.hCm * 1.6); }
  }
  _down(e) { this._drag = { x: e.clientX, y: e.clientY }; }
  _move(e) {
    if (!this._drag) return;
    this.az += (e.clientX - this._drag.x) * 0.008;
    this.el = Math.max(-1.4, Math.min(1.4, this.el + (e.clientY - this._drag.y) * 0.008));
    this._drag = { x: e.clientX, y: e.clientY };
  }

  // ---- head/eye reconstruction from a fused frame ----
  // MediaPipe camera space → studio world (camera at origin, +Y up, screen in the Z=0 plane,
  // head IN FRONT at +Z). B = diag(sign) is a change of basis: a point maps p → B·p and the head
  // rotation maps R → B·R·B. Everything downstream (eyeballs, gaze, calibration) then lives in one
  // consistent world with the monitor, so a sign toggle flips the WHOLE scene, not just the head.
  _worldPose(matrix) {
    const s = this.sign;
    const B = [s.x, 0, 0, 0, s.y, 0, 0, 0, s.z];
    const R = mat3mul(mat3mul(B, rotFromMatrix(matrix)), B);
    const t = transFromMatrix(matrix);
    return { R, t: [t[0] * s.x, t[1] * s.y, t[2] * s.z] };
  }

  onFrame(frame, gaze, tMs) {
    const pose = frame && frame.faceFound && frame.pose;
    if (!pose || pose.source !== 'matrix' || !pose.matrix) { this.live = { hasHead: false }; return; }
    const { R, t } = this._worldPose(pose.matrix);
    const ir = frame.ir || {};
    const eyeUV = (side) => (ir[side] && ir[side].found) ? { u: ir[side].u, v: ir[side].v } : null;
    const uvL = eyeUV('left');
    const uvR = eyeUV('right');

    const perEye = (side, uv, calib, offset) => {
      const center = eyeballCenterWorld(R, t, offset);
      if (!uv) return { center, dir: null, land: null, found: false };
      const dir = worldGazeDir(R, calib.gainX * uv.u + calib.offX, calib.gainY * uv.v + calib.offY);
      return { center, dir, land: rayPlaneZ(center, dir, 0), found: true, uv };
    };
    this.live = {
      hasHead: true, R, t,
      left: perEye('left', uvL, this.calib.left, EYE_OFFSETS.left),
      right: perEye('right', uvR, this.calib.right, EYE_OFFSETS.right),
    };
    // Keep the orbit target following the head so it stays framed.
    this.sceneCenter = [t[0] * 0.5, (t[1] - this.screen.hCm / 2) * 0.5, t[2] * 0.5];

    if (this.state === 'calib') this._calibFrame(tMs);
  }

  // ---- look-at calibration ----
  _startCalibration() {
    if (this.state === 'calib') return;
    this.state = 'calib';
    this.fixIdx = 0;
    this._captured = { left: [], right: [] };
    this._enterFixation(performance.now());
  }
  _enterFixation(tMs) { this.fixPhase = 'acquire'; this.fixStart = tMs; this._buf = { left: [], right: [] }; }

  _worldTarget(fix) {
    if (fix.frac == null) return [0, 0, 0]; // the camera lens
    const [fx, fy] = fix.frac;
    const c = this.screen.corners;
    return [c.tl[0] + (c.tr[0] - c.tl[0]) * fx, c.tl[1] + (c.bl[1] - c.tl[1]) * fy, 0];
  }

  _calibFrame(tMs) {
    if (this.fixPhase === 'acquire') {
      if (tMs - this.fixStart >= ACQUIRE_MS) { this.fixPhase = 'capture'; this.fixStart = tMs; }
      return;
    }
    const L = this.live;
    if (L && L.hasHead) {
      if (L.left.found) this._buf.left.push(L.left.uv);
      if (L.right.found) this._buf.right.push(L.right.uv);
      this._lastR = L.R; this._lastT = L.t;
    }
    if (tMs - this.fixStart >= CAPTURE_MS) this._finishFixation();
  }

  _finishFixation() {
    const fix = FIXATIONS[this.fixIdx];
    const target = this._worldTarget(fix);
    const med = (arr, key) => {
      const xs = arr.map((s) => s[key]).sort((a, b) => a - b);
      return xs.length ? xs[xs.length >> 1] : null;
    };
    for (const side of ['left', 'right']) {
      const buf = this._buf[side];
      if (buf.length >= 4 && this._lastR) {
        this._captured[side].push({ R: this._lastR, t: this._lastT, target, u: med(buf, 'u'), v: med(buf, 'v') });
      }
    }
    this.fixIdx++;
    if (this.fixIdx >= FIXATIONS.length) { this._solve(); return; }
    this._enterFixation(performance.now());
  }

  _solve() {
    this.state = 'live';
    const res = {};
    for (const side of ['left', 'right']) {
      const fx = this._captured[side];
      if (fx.length >= 4) {
        const out = solveEyeCalib(fx, EYE_OFFSETS[side]);
        this.calib[side] = out.calib;
        res[side] = out;
      }
    }
    this.calibrated = !!(res.left || res.right);
    this.lastResiduals = res;
  }

  // ---- rendering ----
  render() {
    if (this.supported) this._render3D();
    this._render2D(); // HUD + look-at targets on the shared overlay
  }

  _initGL() {
    const gl = this.gl;
    const compile = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, FLAT_VERT));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, FLAT_FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.u = { model: gl.getUniformLocation(p, 'uModel'), view: gl.getUniformLocation(p, 'uView'), proj: gl.getUniformLocation(p, 'uProj'), color: gl.getUniformLocation(p, 'uColor') };
    // Low-poly unit sphere (positions only) for eyeballs / head / dots.
    const { positions, indices } = buildLowSphere(16, 24);
    this.sphereCount = indices.length;
    this.sphereVAO = gl.createVertexArray();
    gl.bindVertexArray(this.sphereVAO);
    const vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, 'aPos'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
    const ebo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    // Dynamic line VAO (rays, gizmo, screen border).
    this.lineVAO = gl.createVertexArray();
    gl.bindVertexArray(this.lineVAO);
    this.lineVBO = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVBO);
    const lloc = gl.getAttribLocation(p, 'aPos'); gl.enableVertexAttribArray(lloc); gl.vertexAttribPointer(lloc, 3, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0.06, 0.07, 0.12, 1);
    this._glCleanup = [vbo, ebo];
  }

  _view() {
    const c = this.sceneCenter;
    return m4mul(m4translate(0, 0, -this.orbitDist), m4mul(m4rotX(this.el), m4mul(m4rotY(this.az), m4translate(-c[0], -c[1], -c[2]))));
  }
  _sphere(center, radius, color) {
    const gl = this.gl;
    gl.bindVertexArray(this.sphereVAO);
    gl.uniformMatrix4fv(this.u.model, false, m4mul(m4translate(center[0], center[1], center[2]), m4scale(radius)));
    gl.uniform4fv(this.u.color, color);
    gl.drawElements(gl.TRIANGLES, this.sphereCount, gl.UNSIGNED_SHORT, 0);
  }
  _lines(segs, color) {
    const gl = this.gl;
    gl.bindVertexArray(this.lineVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVBO);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(segs), gl.DYNAMIC_DRAW);
    gl.uniformMatrix4fv(this.u.model, false, m4identity());
    gl.uniform4fv(this.u.color, color);
    gl.drawArrays(gl.LINES, 0, segs.length / 3);
  }
  _polys(verts, color) {
    const gl = this.gl;
    gl.bindVertexArray(this.lineVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVBO);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
    gl.uniformMatrix4fv(this.u.model, false, m4identity());
    gl.uniform4fv(this.u.color, color);
    gl.drawArrays(gl.TRIANGLES, 0, verts.length / 3);
  }

  _render3D() {
    const gl = this.gl;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(this.canvas.clientWidth * dpr) || this.canvas.width;
    const h = Math.round(this.canvas.clientHeight * dpr) || this.canvas.height;
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(this.u.proj, false, m4perspective((42 * Math.PI) / 180, w / h || 1, 1, 600));
    gl.uniformMatrix4fv(this.u.view, false, this._view());

    // Monitor as a filled panel with a bright TOP edge, and the webcam floating just above its
    // top-center (a short stalk makes "camera sits on top of the screen" unmistakable).
    const c = this.screen.corners;
    this._polys([...c.tl, ...c.tr, ...c.br, ...c.tl, ...c.br, ...c.bl], [0.12, 0.15, 0.25, 1]); // screen fill
    this._lines([...c.tr, ...c.br, ...c.br, ...c.bl, ...c.bl, ...c.tl], [0.4, 0.45, 0.62, 1]);   // sides + bottom
    this._lines([...c.tl, ...c.tr], [0.95, 0.97, 1, 1]);                                          // TOP edge (bright)
    const topMid = [(c.tl[0] + c.tr[0]) / 2, c.tl[1], 0];
    this._lines([...topMid, 0, 0, 0], [0.9, 0.9, 0.35, 1]);  // stalk from the screen top up to the webcam
    this._sphere([0, 0, 0], 1.1, [0.95, 0.9, 0.2, 1]);       // the webcam, at the world origin
    this._lines([0, 0, 0, 5, 0, 0], [0.9, 0.3, 0.3, 1]);     // +X red
    this._lines([0, 0, 0, 0, 5, 0], [0.3, 0.9, 0.3, 1]);     // +Y green (up)
    this._lines([0, 0, 0, 0, 0, 5], [0.3, 0.5, 0.9, 1]);     // +Z blue (toward the user)

    // Look-at targets (small white dots), nudged just in front of the panel so they read clearly.
    for (const f of FIXATIONS) { const T = this._worldTarget(f); if (f.frac) this._sphere([T[0], T[1], 0.4], 0.6, [1, 1, 1, 1]); }

    const L = this.live;
    if (L && L.hasHead) {
      this._sphere(L.t, 8, [0.22, 0.24, 0.34, 1]); // head proxy
      const eye = (e, col, ray) => {
        this._sphere(e.center, 1.25, [0.95, 0.95, 0.98, 1]);
        if (e.dir) {
          const pupil = vadd(e.center, vscale(e.dir, 1.15));
          this._sphere(pupil, 0.5, [0.05, 0.05, 0.08, 1]);
          const end = e.land || vadd(e.center, vscale(e.dir, 45));
          this._lines([...e.center, ...end], ray);
          if (e.land) this._sphere([e.land[0], e.land[1], 0.4], 0.8, col); // where the gaze hits the screen
        }
      };
      eye(L.left, [0.53, 0.8, 0.93, 1], [0.53, 0.8, 0.93, 1]);  // left cyan
      eye(L.right, [0.93, 0.47, 0.2, 1], [0.93, 0.47, 0.2, 1]); // right orange
    }
    gl.bindVertexArray(null);
  }

  _render2D() {
    const ctx = this.ctx2d;
    if (!ctx) return;
    const W = this.viewport.w;
    const H = this.viewport.h;
    ctx.clearRect(0, 0, W, H);

    if (this.state === 'calib') {
      const fix = FIXATIONS[this.fixIdx];
      const capturing = this.fixPhase === 'capture';
      if (fix.frac) {
        const px = fix.frac[0] * W;
        const py = fix.frac[1] * H;
        const prog = capturing ? Math.min(1, (performance.now() - this.fixStart) / CAPTURE_MS) : 0;
        ctx.beginPath(); ctx.arc(px, py, 26, 0, Math.PI * 2); ctx.fillStyle = 'rgba(47,210,123,0.18)'; ctx.fill();
        ctx.beginPath(); ctx.arc(px, py, 18, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * prog); ctx.strokeStyle = capturing ? '#2fd27b' : '#4dd2ff'; ctx.lineWidth = 4; ctx.stroke();
        ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
      }
      ctx.fillStyle = 'rgba(255,255,255,0.92)'; ctx.font = 'bold 22px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(fix.label, W / 2, fix.frac && fix.frac[1] < 0.5 ? H - 80 : 70);
      ctx.font = '14px system-ui, sans-serif'; ctx.fillStyle = 'rgba(255,255,255,0.7)';
      ctx.fillText(`Look-at calibration — ${this.fixIdx + 1} of ${FIXATIONS.length}${capturing ? '  ● holding…' : ''}`, W / 2, fix.frac && fix.frac[1] < 0.5 ? H - 56 : 94);
      return;
    }

    // Live HUD panel (head xyz + status) top-left.
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(10,12,24,0.55)'; ctx.fillRect(12, 12, 340, 132);
    ctx.fillStyle = 'rgba(255,255,255,0.92)'; ctx.font = 'bold 15px system-ui, sans-serif';
    ctx.fillText('🧊 3D Gaze Studio', 24, 34);
    ctx.font = '13px system-ui, sans-serif'; ctx.fillStyle = 'rgba(255,255,255,0.8)';
    const L = this.live;
    if (L && L.hasHead) {
      ctx.fillText(`Head vs camera:  x ${L.t[0].toFixed(1)}  y ${L.t[1].toFixed(1)}  z ${L.t[2].toFixed(1)} cm`, 24, 56);
      ctx.fillText(`Eyes:  L ${L.left.found ? '●' : '△'}   R ${L.right.found ? '●' : '△'}    Monitor ${this.screen.wCm.toFixed(0)}×${this.screen.hCm.toFixed(0)} cm`, 24, 76);
    } else {
      ctx.fillStyle = 'rgba(255,176,32,0.95)'; ctx.fillText('No face — center yourself for the RGB camera.', 24, 56);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
    }
    if (this.calibrated && this.lastResiduals) {
      const rms = (s) => this.lastResiduals[s] ? `${this.lastResiduals[s].calib.rmsDeg.toFixed(1)}°` : '—';
      ctx.fillText(`Calibrated ✓   fit L ${rms('left')}  R ${rms('right')}`, 24, 96);
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.fillText('Not calibrated — rays are approximate.', 24, 96);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
    }
    ctx.fillStyle = 'rgba(255,255,255,0.6)'; ctx.font = '12px system-ui, sans-serif';
    ctx.fillText('C calibrate · drag orbit · wheel zoom · R reset · X/Y/Z flip world axis' +
      `   signs [x${this.sign.x > 0 ? '+' : '−'} y${this.sign.y > 0 ? '+' : '−'} z${this.sign.z > 0 ? '+' : '−'}]`, 24, 120);
    ctx.fillText('cyan = left eye · orange = right eye · yellow = camera · dots = gaze landing', 24, 138);
  }

  destroy() {
    window.removeEventListener('keydown', this._onKey);
    this.canvas.removeEventListener('pointerdown', this._onDown);
    window.removeEventListener('pointermove', this._onMove);
    window.removeEventListener('pointerup', this._onUp);
    this.canvas.removeEventListener('wheel', this._onWheel);
    const gl = this.gl;
    if (gl) {
      try {
        (this._glCleanup || []).forEach((b) => gl.deleteBuffer(b));
        if (this.lineVBO) gl.deleteBuffer(this.lineVBO);
        if (this.sphereVAO) gl.deleteVertexArray(this.sphereVAO);
        if (this.lineVAO) gl.deleteVertexArray(this.lineVAO);
        if (this.prog) gl.deleteProgram(this.prog);
        const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
      } catch (_) { /* best effort */ }
    }
    this.gl = null;
  }
}

/** Unit UV sphere, positions + indices (Uint16). Local copy so eyeballs/head/dots share one VAO. */
function buildLowSphere(stacks, slices) {
  const pos = []; const idx = [];
  for (let i = 0; i <= stacks; i++) {
    const phi = (i / stacks) * Math.PI;
    for (let j = 0; j <= slices; j++) {
      const th = (j / slices) * 2 * Math.PI;
      pos.push(Math.sin(phi) * Math.cos(th), Math.cos(phi), Math.sin(phi) * Math.sin(th));
    }
  }
  const row = slices + 1;
  for (let i = 0; i < stacks; i++) for (let j = 0; j < slices; j++) { const a = i * row + j; const b = a + row; idx.push(a, b, a + 1, a + 1, b, b + 1); }
  return { positions: new Float32Array(pos), indices: new Uint16Array(idx) };
}
