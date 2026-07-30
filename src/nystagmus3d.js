/**
 * nystagmus3d.js — 3D eyeball REPLAY of a recorded nystagmus session (WebGL2).
 *
 * Replays the stored per-frame IR pupil trace as a rotating 3D eyeball, per eye and
 * per gaze position, so an eye-care professional can SEE the recorded oscillation.
 * It runs PURELY off stored data — no camera, no MediaPipe, no network.
 *
 * Honesty contract (this is a screening/tracking aid, NOT a diagnosis):
 *  - Degrees are shown only when the session has a real px→degree scale (degScale);
 *    otherwise the motion is labeled "relative px" and NO degree number is invented.
 *  - The on-screen rotation is AMPLIFIED for visibility (a real nystagmus beat is only
 *    a few degrees). The amplification factor is shown; the QUANTITATIVE numbers
 *    (swing in deg/px, frequency) are the measured values from the results screen,
 *    never anything the animation makes up.
 *
 * The data prep + math below are pure and unit-tested in Node (dev/nystagmus3d.test.mjs);
 * only the GL plumbing needs a browser.
 */

import { median } from './filters.js';

const MIN_CONF = 0.3; // mirror analysis.js per-eye-sample confidence gate
const MAX_DISPLAY_DEG = 32; // clamp the amplified rotation so the iris stays on the sclera

// ---------------------------------------------------------------------------
// Data prep (pure)
// ---------------------------------------------------------------------------

/**
 * Turn a saved nystagmus session ({ at, result, series }) into per-eye/per-position
 * angle tracks ready to drive the eyeball.
 * @returns {{ positions: Array<{key, left:EyeTrack|null, right:EyeTrack|null}>, summary }}
 *   EyeTrack = { unit:'deg'|'px', frames:[{tMs, ax, ay}], durationMs, unstable,
 *               swing:{h,v}, freqHz } where ax=yaw (deg|px, +right), ay=pitch in IMAGE
 *               space (+down) — the renderer negates ay so screen-up = gaze-up.
 */
export function prepareReplay(session) {
  const result = (session && session.result) || {};
  const positions = result.positions || [];
  const series = session && session.series ? session.series : [];

  const eyeTrack = (pos, ser, side) => {
    const q = pos && pos[side] && pos[side].quality;
    const frames = (ser && ser[side]) || [];
    const valid = frames.filter(
      (f) => f && Number.isFinite(f.x) && Number.isFinite(f.y) && (f.conf == null || f.conf >= MIN_CONF)
    );
    if (!q || valid.length < 2) return null;
    // Median neutral — matches nystagmusTracker._scaleFor and survives blinks.
    const mx = median(valid.map((f) => f.x));
    const my = median(valid.map((f) => f.y));
    const deg = !!(q.degScale && q.pxPerDegH > 0 && q.pxPerDegV > 0);
    const t0 = valid[0].t;
    const fr = valid.map((f) => ({
      tMs: f.t - t0,
      ax: deg ? (f.x - mx) / q.pxPerDegH : f.x - mx, // yaw  (deg | px)
      ay: deg ? (f.y - my) / q.pxPerDegV : f.y - my, // pitch in image space (+down)
    }));
    const ax = pos[side].h || {};
    const ay = pos[side].v || {};
    return {
      unit: deg ? 'deg' : 'px',
      frames: fr,
      durationMs: fr.length ? fr[fr.length - 1].tMs : 0,
      unstable: !!q.unstable,
      swing: { h: ax.amplitude ?? null, v: ay.amplitude ?? null },
      freqHz: ax.freqHz ?? ay.freqHz ?? null,
    };
  };

  const out = positions.map((pos, i) => {
    const ser = series[i] && series[i].key === pos.key ? series[i] : series.find((s) => s && s.key === pos.key);
    return { key: pos.key, left: eyeTrack(pos, ser, 'left'), right: eyeTrack(pos, ser, 'right') };
  });
  return { positions: out, summary: result.summary || {} };
}

/** Linear-interpolate an angle track at a time (ms from the window start). Pure. */
export function sampleTrack(frames, tMs) {
  if (!frames || !frames.length) return { ax: 0, ay: 0 };
  if (tMs <= frames[0].tMs) return { ax: frames[0].ax, ay: frames[0].ay };
  const last = frames[frames.length - 1];
  if (tMs >= last.tMs) return { ax: last.ax, ay: last.ay };
  let lo = 0;
  let hi = frames.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].tMs <= tMs) lo = mid; else hi = mid;
  }
  const a = frames[lo];
  const b = frames[hi];
  const u = (tMs - a.tMs) / ((b.tMs - a.tMs) || 1);
  return { ax: a.ax + (b.ax - a.ax) * u, ay: a.ay + (b.ay - a.ay) * u };
}

/**
 * Map a track sample to eyeball Euler angles (radians) for the renderer, applying the
 * visibility AMPLIFICATION and the px→display mapping. Pure + clamped.
 * @param sample {ax, ay} from sampleTrack
 * @param unit 'deg'|'px'
 * @param amplify visibility gain on degrees (px units get amplify*pxPerDisplayDeg)
 * @returns {{ yaw, pitch }} radians (yaw +right, pitch +up on screen)
 */
export function sampleToEuler(sample, unit, amplify = 6) {
  // deg session: displayDeg = realDeg * amplify. px session: pixels are already coarse, so
  // scale by a small PX_BASE (with default amplify 6 → ~0.72 display-deg per pixel of travel),
  // and let the amplify control still work in both modes.
  const PX_BASE = 0.12;
  const k = unit === 'deg' ? amplify : amplify * PX_BASE;
  const clamp = (d) => Math.max(-MAX_DISPLAY_DEG, Math.min(MAX_DISPLAY_DEG, d));
  const yawDeg = clamp(sample.ax * k);
  const pitchDeg = clamp(sample.ay * k);
  // image y is +down and (post-flip) tracks gaze, so gaze-down → pupil-down → iris down.
  // (If it reads mirrored in-browser, this is the single sign to flip.)
  return { yaw: (yawDeg * Math.PI) / 180, pitch: (pitchDeg * Math.PI) / 180 };
}

// ---------------------------------------------------------------------------
// Tiny column-major mat4 helpers (pure, unit-tested) — no dependency.
// ---------------------------------------------------------------------------
export function m4identity() { const o = new Float32Array(16); o[0] = o[5] = o[10] = o[15] = 1; return o; }
export function m4mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
export function m4perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2); const nf = 1 / (near - far); const o = new Float32Array(16);
  o[0] = f / aspect; o[5] = f; o[10] = (far + near) * nf; o[11] = -1; o[14] = 2 * far * near * nf;
  return o;
}
export function m4translate(x, y, z) { const o = m4identity(); o[12] = x; o[13] = y; o[14] = z; return o; }
export function m4rotX(a) { const c = Math.cos(a); const s = Math.sin(a); const o = m4identity(); o[5] = c; o[6] = s; o[9] = -s; o[10] = c; return o; }
export function m4rotY(a) { const c = Math.cos(a); const s = Math.sin(a); const o = m4identity(); o[0] = c; o[2] = -s; o[8] = s; o[10] = c; return o; }
export function m3fromM4(m) { return new Float32Array([m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]]); }

/** Build a unit UV sphere (positions == normals). Pure. */
export function buildSphere(stacks = 48, slices = 64) {
  const pos = []; const idx = [];
  for (let i = 0; i <= stacks; i++) {
    const phi = (i / stacks) * Math.PI;
    for (let j = 0; j <= slices; j++) {
      const theta = (j / slices) * 2 * Math.PI;
      pos.push(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta));
    }
  }
  const row = slices + 1;
  for (let i = 0; i < stacks; i++) for (let j = 0; j < slices; j++) {
    const a = i * row + j; const b = a + row;
    idx.push(a, b, a + 1, a + 1, b, b + 1);
  }
  return { positions: new Float32Array(pos), indices: new Uint16Array(idx) };
}

// ---------------------------------------------------------------------------
// GLSL (exported so the offline-HTML export can reuse the exact same shaders).
// The iris/pupil are a cap around object-space +Z, so rotating the model swings the gaze.
// ---------------------------------------------------------------------------
export const VERT_SRC = `#version 300 es
in vec3 aPos;
uniform mat4 uModel, uView, uProj;
uniform mat3 uNormalMat;
out vec3 vWorldN;   // for lighting (rotated)
out vec3 vObjN;     // for iris mask (object space)
void main() {
  vObjN = aPos;                 // unit sphere: position == normal
  vWorldN = uNormalMat * aPos;
  gl_Position = uProj * uView * uModel * vec4(aPos, 1.0);
}`;

export const FRAG_SRC = `#version 300 es
precision mediump float;
in vec3 vWorldN;
in vec3 vObjN;
uniform vec3 uLightDir;
uniform vec3 uIris;
out vec4 frag;
void main() {
  vec3 N = normalize(vWorldN);
  float diff = max(dot(N, normalize(uLightDir)), 0.0);
  float lit = 0.42 + 0.7 * diff;
  vec3 o = normalize(vObjN);
  float f = o.z;                                   // forward-facing-ness (iris around +Z)
  vec3 sclera = vec3(0.97, 0.96, 0.93) * lit;
  vec3 col = sclera;
  float irisEdge = cos(radians(34.0));
  float pupilEdge = cos(radians(14.0));
  float iris = smoothstep(irisEdge, irisEdge + 0.04, f);
  col = mix(col, uIris * lit, iris);
  float pupil = smoothstep(pupilEdge, pupilEdge + 0.02, f);
  col = mix(col, vec3(0.04, 0.04, 0.05), pupil);
  vec3 H = normalize(normalize(uLightDir) + vec3(0.0, 0.0, 1.0));
  col += pow(max(dot(N, H), 0.0), 50.0) * 0.35;    // wet corneal highlight
  frag = vec4(col, 1.0);
}`;

// ---------------------------------------------------------------------------
// NystagmusReplay — owns a WebGL2 canvas + the playback loop. Browser-only.
// ---------------------------------------------------------------------------
export class NystagmusReplay {
  constructor({ canvas, session, onTick = null }) {
    this.canvas = canvas;
    this.onTick = onTick;
    this.data = prepareReplay(session);
    this.posIdx = 0;
    this.eye = 'both'; // 'left' | 'right' | 'both'
    this.speed = 1;
    this.amplify = 6;
    this.loop = true;
    this.playing = false;
    this.tMs = 0;
    this._raf = null;
    this._lastNow = null;
    this.supported = false;

    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false });
    if (!gl) return; // caller shows a "WebGL2 unavailable" message
    this.gl = gl;
    this.supported = true;
    this._initGL();
    this._onLost = (e) => { e.preventDefault(); this.pause(); };
    canvas.addEventListener('webglcontextlost', this._onLost, false);
  }

  _initGL() {
    const gl = this.gl;
    const compile = (type, src) => {
      const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('shader: ' + gl.getShaderInfoLog(sh));
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(prog));
    this.prog = prog;
    this.u = {
      model: gl.getUniformLocation(prog, 'uModel'),
      view: gl.getUniformLocation(prog, 'uView'),
      proj: gl.getUniformLocation(prog, 'uProj'),
      nmat: gl.getUniformLocation(prog, 'uNormalMat'),
      light: gl.getUniformLocation(prog, 'uLightDir'),
      iris: gl.getUniformLocation(prog, 'uIris'),
    };
    const sphere = buildSphere();
    this.count = sphere.indices.length;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, sphere.positions, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
    const ebo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, sphere.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0.09, 0.10, 0.18, 1);
    this._buffers = [vbo, ebo];
  }

  // ---- playback API ----
  currentPosition() { return this.data.positions[this.posIdx] || null; }
  positionKeys() { return this.data.positions.map((p) => p.key); }
  durationMs() {
    const p = this.currentPosition(); if (!p) return 0;
    return Math.max(p.left ? p.left.durationMs : 0, p.right ? p.right.durationMs : 0);
  }
  selectEye(e) { this.eye = e; this._renderOnce(); }
  selectPosition(i) { this.posIdx = Math.max(0, Math.min(this.data.positions.length - 1, i)); this.tMs = 0; this._renderOnce(); }
  setSpeed(s) { this.speed = s; }
  setAmplify(a) { this.amplify = a; this._renderOnce(); }
  setLoop(b) { this.loop = b; }
  seekFrac(f) { this.tMs = Math.max(0, Math.min(1, f)) * this.durationMs(); this._renderOnce(); }
  play() { if (!this.supported || this.playing) return; this.playing = true; this._lastNow = null; this._loop(); }
  pause() { this.playing = false; if (this._raf) cancelAnimationFrame(this._raf); this._raf = null; }
  togglePlay() { this.playing ? this.pause() : this.play(); }

  _loop() {
    if (!this.playing) return;
    this._raf = requestAnimationFrame((now) => {
      if (this._lastNow != null) {
        this.tMs += (now - this._lastNow) * this.speed;
        const dur = this.durationMs();
        if (this.tMs >= dur) { if (this.loop) this.tMs %= (dur || 1); else { this.tMs = dur; this.pause(); } }
      }
      this._lastNow = now;
      this._renderOnce();
      if (this.onTick) this.onTick(this.durationMs() ? this.tMs / this.durationMs() : 0);
      this._loop();
    });
  }

  _renderOnce() {
    if (!this.supported) return;
    const gl = this.gl;
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    const w = Math.round(this.canvas.clientWidth * dpr) || this.canvas.width;
    const h = Math.round(this.canvas.clientHeight * dpr) || this.canvas.height;
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.uniform3f(this.u.light, 0.35, 0.55, 0.9);

    const pos = this.currentPosition();
    const eyes = this.eye === 'both' ? ['left', 'right'] : [this.eye];
    const fullW = this.canvas.width; const fullH = this.canvas.height;
    eyes.forEach((side, slot) => {
      const track = pos && pos[side];
      const n = eyes.length;
      const vpW = Math.floor(fullW / n);
      const vx = slot * vpW;
      gl.viewport(vx, 0, vpW, fullH);
      const aspect = vpW / fullH;
      gl.uniformMatrix4fv(this.u.proj, false, m4perspective((34 * Math.PI) / 180, aspect, 0.1, 20));
      gl.uniformMatrix4fv(this.u.view, false, m4translate(0, 0, -3.2));
      // subject's-left eye warmer iris, right cooler — just to tell them apart.
      if (side === 'left') gl.uniform3f(this.u.iris, 0.42, 0.30, 0.18); else gl.uniform3f(this.u.iris, 0.20, 0.36, 0.52);
      let model = m4identity();
      if (track) {
        const e = sampleToEuler(sampleTrack(track.frames, this.tMs), track.unit, this.amplify);
        model = m4mul(m4rotY(e.yaw), m4rotX(e.pitch));
      }
      gl.uniformMatrix4fv(this.u.model, false, model);
      gl.uniformMatrix3fv(this.u.nmat, false, m3fromM4(model));
      if (track) gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    });
    gl.bindVertexArray(null);
  }

  destroy() {
    this.pause();
    if (this.canvas && this._onLost) this.canvas.removeEventListener('webglcontextlost', this._onLost);
    const gl = this.gl;
    if (gl) {
      try {
        (this._buffers || []).forEach((b) => gl.deleteBuffer(b));
        if (this.vao) gl.deleteVertexArray(this.vao);
        if (this.prog) gl.deleteProgram(this.prog);
        gl.getExtension('WEBGL_lose_context') && gl.getExtension('WEBGL_lose_context').loseContext();
      } catch (_) { /* best effort */ }
    }
    this.gl = null;
  }
}
