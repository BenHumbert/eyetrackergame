/**
 * cameraSetup.js — One-time camera rig assignment for IR eye tracking.
 *
 * The two GC0308 IR cameras are physically identical (same USB vendor/product id
 * and label), so the browser can only tell them apart by deviceId — which is not
 * human-meaningful. This screen shows a LIVE preview of every camera and lets the
 * operator assign each one a role (Left eye / Right eye / Face) by sight — the
 * reliable trick is to cover one eye and watch which preview's pupil disappears.
 *
 * The assignment is persisted on the profile as `cameraRig` (deviceId + groupId +
 * label per role). deviceId is stable per physical port on this origin, so once
 * assigned it resolves automatically on later sessions; if a camera is replugged
 * to a different port we fall back to matching (groupId,label) and, failing that,
 * re-prompt. No tracking behavior changes here — this only configures the rig.
 */

import { h } from './ui.js';
import { IR } from './config.js';

const RIG_VERSION = 1;
const ROLE_OPTIONS = [
  { key: '', label: 'Unused' },
  { key: 'face', label: '👤 Face (RGB head pose)' },
  { key: 'left', label: '👁️ Left eye (IR)' },
  { key: 'right', label: '👁️ Right eye (IR)' },
];

/**
 * Resolve a stored rig against the currently-connected devices.
 * Tries the exact deviceId first, then falls back to (groupId,label) if a
 * deviceId has rotated. Returns { face, left, right, ok }.
 */
export function resolveRig(rig, devices) {
  if (!rig) return { face: null, left: null, right: null, ok: false };
  const out = {};
  for (const role of ['face', 'left', 'right']) {
    const want = rig[role];
    if (!want) { out[role] = null; continue; }
    let dev = devices.find((d) => d.deviceId === want.deviceId);
    if (!dev) dev = devices.find((d) => d.groupId === want.groupId && d.label === want.label);
    out[role] = dev ? { deviceId: dev.deviceId, flipH: !!want.flipH, flipV: !!want.flipV } : null;
  }
  out.ok = !!(out.face && out.left && out.right);
  return out;
}

export class CameraSetup {
  constructor({ existingRig, onSave, onCancel, useIr = true }) {
    this.existingRig = existingRig || null;
    this.onSave = onSave;
    this.onCancel = onCancel;
    this.initialUseIr = useIr;
    this.cards = []; // { device, video, select, stream }
    this.el = h('div', { class: 'screen' });
    this._status = h('p', { class: 'muted' }, 'Requesting camera access…');
    this._grid = h('div', { class: 'cam-setup-grid' });
    this._useIrEl = h('input', { type: 'checkbox', checked: this.initialUseIr });
  }

  async start() {
    this.el.replaceChildren(
      h('div', { class: 'topbar' },
        h('button', { class: 'link-btn', onClick: () => this.onCancel() }, '← Back'),
        h('h1', {}, '📷 IR camera setup'),
      ),
      h('div', { class: 'card' },
        h('p', {}, 'Assign each camera below. Tip: ', h('b', {}, 'cover one eye'),
          ' and watch which preview’s pupil disappears — that’s the camera for that eye.'),
        this._status,
      ),
      this._grid,
      h('div', { class: 'card' },
        h('label', { class: 'cam-setup-mode' }, this._useIrEl,
          ' Use these IR cameras to track the eyes during exercises (otherwise the RGB webcam is used).'),
      ),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', onClick: () => this._save() }, 'Save assignment'),
        h('button', { class: 'btn ghost', onClick: () => this.onCancel() }, 'Cancel'),
      ),
    );

    try {
      // One-time grant so device labels/ids are visible, then release immediately.
      const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      s.getTracks().forEach((t) => t.stop());
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      if (!devices.length) { this._status.textContent = 'No cameras found. Plug in the rig and reopen this screen.'; return; }
      this._status.textContent = `${devices.length} camera(s) found. Live previews below.`;
      await this._buildCards(devices);
      this._autoAssign();
    } catch (e) {
      this._status.textContent = 'Could not access cameras: ' + (e.name || e.message);
    }
  }

  async _buildCards(devices) {
    for (const device of devices) {
      const video = h('video', { autoplay: true, playsinline: true, muted: true, class: 'cam-setup-video' });
      const select = h('select', { class: 'cam-setup-role' },
        ROLE_OPTIONS.map((r) => h('option', { value: r.key }, r.label)));
      select.addEventListener('change', () => this._onRoleChange(device.deviceId, select.value));
      const note = h('div', { class: 'cam-setup-note' }, '');
      // Seed flips from an existing rig (match this device across roles).
      const prevRole = this.existingRig && ['face', 'left', 'right'].find((r) =>
        this.existingRig[r] && (this.existingRig[r].deviceId === device.deviceId
          || (this.existingRig[r].groupId === device.groupId && this.existingRig[r].label === device.label)));
      const seed = prevRole ? this.existingRig[prevRole] : {};
      const card = { device, video, select, stream: null, note, flipH: !!seed.flipH, flipV: !!seed.flipV };
      this.cards.push(card);
      const applyFlipCss = () => { video.style.transform = `scaleX(${card.flipH ? -1 : 1}) scaleY(${card.flipV ? -1 : 1})`; };
      const fH = h('button', { class: 'cam-flip' + (card.flipH ? ' on' : ''), onClick: () => { card.flipH = !card.flipH; fH.classList.toggle('on', card.flipH); applyFlipCss(); } }, '↔ Flip H');
      const fV = h('button', { class: 'cam-flip' + (card.flipV ? ' on' : ''), onClick: () => { card.flipV = !card.flipV; fV.classList.toggle('on', card.flipV); applyFlipCss(); } }, '↕ Flip V');
      applyFlipCss();
      this._grid.append(
        h('div', { class: 'cam-setup-card' },
          video,
          h('div', { class: 'cam-setup-label' }, device.label || 'Camera'),
          select,
          h('div', { class: 'cam-flip-row' }, fH, fV),
          note,
        ),
      );
      // Open a low-res preview (capture resolution) so all cameras fit the bus.
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: device.deviceId }, width: { ideal: IR.captureWidth }, height: { ideal: IR.captureHeight } },
          audio: false,
        });
        card.stream = stream;
        video.srcObject = stream;
        await video.play().catch(() => {});
      } catch (e) {
        note.textContent = `preview unavailable (${e.name || 'error'})`;
        note.classList.add('warn');
      }
    }
  }

  // Pre-select roles: from an existing rig if present, else best-guess by label
  // (Logitech/C920e → Face, the two GC0308 "USB Camera" → Left/Right in order).
  _autoAssign() {
    const setRole = (deviceId, role) => {
      const c = this.cards.find((x) => x.device.deviceId === deviceId);
      if (c) c.select.value = role;
    };
    if (this.existingRig) {
      for (const role of ['face', 'left', 'right']) {
        const want = this.existingRig[role];
        if (!want) continue;
        let c = this.cards.find((x) => x.device.deviceId === want.deviceId);
        if (!c) c = this.cards.find((x) => x.device.groupId === want.groupId && x.device.label === want.label);
        if (c) c.select.value = role;
      }
      return;
    }
    const face = this.cards.find((c) => /c920|046d:08b6|logi|webcam/i.test(c.device.label));
    if (face) setRole(face.device.deviceId, 'face');
    const ir = this.cards.filter((c) => /0c45:6366|usb camera/i.test(c.device.label) && c !== face);
    if (ir[0]) setRole(ir[0].device.deviceId, 'left');
    if (ir[1]) setRole(ir[1].device.deviceId, 'right');
  }

  // Each role is unique: assigning it to one camera clears it from any other.
  _onRoleChange(deviceId, role) {
    if (!role) return;
    for (const c of this.cards) {
      if (c.device.deviceId !== deviceId && c.select.value === role) c.select.value = '';
    }
  }

  _save() {
    const pick = (role) => this.cards.find((c) => c.select.value === role);
    const face = pick('face');
    const left = pick('left');
    const right = pick('right');
    if (!face || !left || !right) {
      this._status.textContent = '⚠️ Assign all three roles: one Face, one Left eye, one Right eye.';
      this._status.classList.add('warn');
      return;
    }
    const rec = (c) => ({ deviceId: c.device.deviceId, groupId: c.device.groupId, label: c.device.label, flipH: c.flipH, flipV: c.flipV });
    const rig = {
      face: rec(face),
      left: rec(left),
      right: rec(right),
      captureWidth: IR.captureWidth,
      captureHeight: IR.captureHeight,
      fps: IR.fps,
      rigVersion: RIG_VERSION,
      savedAt: new Date().toISOString(),
    };
    const useIr = !!(this._useIrEl && this._useIrEl.checked);
    this.destroy();
    this.onSave(rig, useIr);
  }

  /** Stop every preview stream. Call before leaving the screen. */
  destroy() {
    for (const c of this.cards) {
      if (c.stream) c.stream.getTracks().forEach((t) => t.stop());
      if (c.video) c.video.srcObject = null;
    }
    this.cards = [];
  }
}
