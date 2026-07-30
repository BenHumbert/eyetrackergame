/**
 * main.js — Application controller. Owns the shared Tracker + GazeModel, routes
 * webcam frames to whatever is active (calibration or an exercise), runs the
 * render loop, scores and saves finished sessions, and handles navigation +
 * safety reminders.
 */

import { EXERCISES, ONE_EURO, GAZE_STABILIZER, GEOMETRY, SAFETY, TRAINING, NYSTAGMUS } from './config.js';
import {
  openDB, getProfiles, saveProfile, saveSession, toColumnar, uid, clearAllData,
  savePrior, getPrior,
} from './db.js';
import { Tracker, poseDrift } from './tracking.js';
import { Fusion } from './fusion.js';
import { rigAimWarning } from './irTracking.js';
import { drawWebcamOverlay } from './overlay.js';
import { GazeModel } from './gaze.js';
import { makeGeometry, getDisplayInfo, measureRefreshRate, pxPitchFromDiagonal, distMmFromPose, sessionViewDistMm } from './geometry.js';
import { GazeStabilizer } from './gazeStabilizer.js';
import { EMA } from './filters.js';
import { Calibration } from './calibration.js';
import { VisionExplorer } from './explorer.js';
import { NystagmusTracker } from './nystagmusTracker.js';
import { NystagmusReplay } from './nystagmus3d.js';
import { AccuracyCheck } from './accuracycheck.js';
import { CameraSetup, resolveRig } from './cameraSetup.js';
import { LiveTracking } from './liveTracking.js';
import { GazeStudio } from './gazeStudio.js';
import { TrainingRecorder } from './trainingRecorder.js';
import { createExercise, exerciseKey } from './exercises/index.js';
import { SAMPLE_FIELDS } from './exercises/base.js';
import { computeSession } from './scoring.js';
import { updateAggregates, buildBoards } from './leaderboard.js';
import * as ui from './ui.js';

class App {
  constructor() {
    this.tracker = new Tracker();
    this.profile = null;
    this.model = null;
    this.difficulty = 'standard';
    this.display = getDisplayInfo(); // resolution, DPR, color depth (refreshHz filled at boot)
    this.geom = makeGeometry({ devicePixelRatio: this.display.devicePixelRatio });
    this.viewport = { w: window.innerWidth, h: window.innerHeight };

    this.active = null; // { type:'calib'|'play'|'explore'|'accuracy'|'live'|'train', obj }
    this._busy = false; // guards async mode launches against double-start races
    this.rafActive = false;
    this.gazeStabilizer = new GazeStabilizer({ oneEuro: ONE_EURO, ...GAZE_STABILIZER });
    // Webcam-measured viewing distance: the head-pose matrix gives a metric depth, so the
    // camera tells us how far the face is instead of relying on a hand-typed number. liveRawMm
    // is the unscaled (tz→mm) reading, slow-smoothed so the degree readout doesn't jitter.
    this.liveRawMm = null;
    this._distEma = new EMA(0.06);
    // Per-session raw tz->mm distance readings (null except during a scored exercise /
    // nystagmus run); their median is the stable px<->deg distance for that session (F2).
    this._sessionRawMm = null;
    // Eye spheres AFFIXED via Live Tracking's F key, carried across mode switches within
    // this sitting (Fusion is re-created per mode). Never persisted — a new sitting means
    // a re-donned headset, which moves the eyeball center in camera coordinates.
    this._eyeSphere = null;
    this.currentGaze = null;
    this.currentFrame = null;
    this.playLayerVisible = false;
    this.playStartedAtMs = null;
    this.lastBreakNudgeMin = 0;

    // DOM refs.
    this.playLayer = document.getElementById('play-layer');
    this.gameCanvas = document.getElementById('game');
    this.gameCtx = this.gameCanvas.getContext('2d');
    this.calibCanvas = document.getElementById('calib-canvas'); // top layer for calibration
    this.calibCtx = this.calibCanvas.getContext('2d');
    this.studioCanvas = document.getElementById('studio3d'); // WebGL2 layer for the 3D Gaze Studio
    this.video = document.getElementById('webcam');
    this.webcamCanvas = document.getElementById('webcam-overlay');
    this.webcamCtx = this.webcamCanvas.getContext('2d');
    this.webcamPreview = document.getElementById('webcam-preview');
    this.banner = document.getElementById('banner');

    this._buildHud();
    window.addEventListener('resize', () => this._resize());
  }

  async boot() {
    try {
      await openDB();
    } catch (e) {
      ui.mount(ui.screenError('Storage unavailable', 'This browser blocked local storage (IndexedDB). EyeScore needs it to save progress. Try a normal (non-private) window.', null, null));
      return;
    }
    // Measure the monitor's refresh rate once and fold all display info into geom.
    try {
      this.display = getDisplayInfo();
      this.display.refreshHz = await measureRefreshRate();
    } catch (e) {
      this.display.refreshHz = 60;
    }
    this.geom = makeGeometry({ devicePixelRatio: this.display.devicePixelRatio, refreshHz: this.display.refreshHz });
    await this.showHome();
  }

  // -------------------------------------------------------------------------
  // Tracking mode ('rgb' = RGB webcam iris; 'ir' = head-mounted IR cameras)
  // -------------------------------------------------------------------------
  get trackingMode() {
    return (this.profile && this.profile.settings && this.profile.settings.trackingMode) || 'rgb';
  }

  /** The model is usable only if it's ready AND calibrated under the active mode. */
  _modelUsable() {
    return !!(this.model && this.model.isReady && (this.model.mode || 'rgb') === this.trackingMode);
  }

  // Viewing-distance measurement (webcam). Auto by default; a manual entry / fixed distance
  // turns it off. distanceScale corrects the tz→mm face-size bias once measured against a
  // real ruler reading (default 1 = trust tz's centimetre scale directly).
  _autoDistance() { return !this.profile || this.profile.autoDistance !== false; }
  _distanceScale() { return (this.profile && this.profile.distanceScale) || 1; }
  /** Latest webcam-measured viewing distance (mm, scaled), or null if not measured yet. */
  measuredViewDistMm() { return this.liveRawMm != null ? this.liveRawMm * this._distanceScale() : null; }

  /** Session-stable viewing distance (mm) for scoring / nystagmus px<->deg: the MEDIAN of
   *  this session's per-frame camera readings (auto mode), so the whole run is converted
   *  against one distance instead of the noisy final frame (F2). Manual mode keeps the fixed
   *  hand-entered distance; falls back to the current geom distance if nothing was measured. */
  _sessionViewDistMm() {
    if (!this._autoDistance()) return this.geom.viewDistMm; // fixed hand-entered distance
    return sessionViewDistMm(this._sessionRawMm || [], this._distanceScale(), this.geom.viewDistMm);
  }

  /** Update the live webcam-measured viewing distance from the head-pose depth, and (when
   *  auto-distance is on) drive geom.viewDistMm from it so degrees + exercise sizing use the
   *  REAL distance instead of a typed guess. No-op without a metric (matrix) head pose. */
  _updateViewDistance(frame) {
    const pose = frame && frame.faceFound && frame.pose;
    if (!pose || pose.source !== 'matrix') return;
    const rawMm = distMmFromPose(pose.dist, 1);
    if (rawMm == null) return;
    if (this._sessionRawMm) this._sessionRawMm.push(rawMm); // accumulate for the session median
    this.liveRawMm = this._distEma.push(rawMm);
    if (this._autoDistance()) this.geom.viewDistMm = Math.round(this.liveRawMm * this._distanceScale());
  }

  /** Persist the current model into the per-mode slot (+ legacy field for RGB). */
  _persistModel() {
    if (!this.model) return;
    const json = this.model.toJSON();
    this.profile.gazeModelByMode = this.profile.gazeModelByMode || {};
    this.profile.gazeModelByMode[this.trackingMode] = json;
    if (this.trackingMode === 'rgb') this.profile.gazeModel = json; // back-compat
  }

  // Snapshot the calibration's labeled training rows (anonymous features + exact
  // head angle/distance + known on-screen target) so they can be EXPORTED to build
  // a shared pretraining dataset. Local + opt-in only — nothing is uploaded.
  _snapshotDataset(model, result) {
    const cal = this._calibration;
    if (!cal) { this._lastDataset = null; return; }
    const vw = this.viewport.w;
    const vh = this.viewport.h;
    const norm = (rows) => (rows || []).map((r) => ({
      f: r.f,
      x: +r.x.toFixed(1), y: +r.y.toFixed(1),
      nx: +(r.x / vw).toFixed(4), ny: +(r.y / vh).toFixed(4), // resolution-independent target
      tag: r.tag || null, // 'grid' | 'pose:<dir>' | 'headfree' | 'headpose-aug:<pitch>:<idx>' | 'val'
      eye: r.eye || null, // per-eye pupil geometry + 3D eye-model estimate (IR only; null otherwise)
    }));
    const cr = this.profile.cameraRig;
    this._lastDataset = {
      schema: 'eyescore-gaze-dataset/v1',
      note: 'Anonymous eye-tracking FEATURES (no images, no name). Mildly biometric — treat as sensitive if shared.',
      createdAt: new Date().toISOString(),
      mode: this.trackingMode,
      modelVersion: model.toJSON().version,
      validationErrorDeg: result.errorDeg ?? null,
      irNeutral: (model && model.irNeutral) || null, // per-don per-eye pupil neutral (offset anchor); pairs with rows[].eye

      display: {
        screenWidthPx: this.display.screenWidthPx, screenHeightPx: this.display.screenHeightPx,
        devicePixelRatio: this.display.devicePixelRatio, refreshHz: this.display.refreshHz, colorDepth: this.display.colorDepth,
      },
      geom: { pxPitchMm: this.geom.pxPitchMm, viewDistMm: this.geom.viewDistMm, screenDiagPx: this.geom.screenDiagPx },
      screenDiagonalIn: this.profile.screenDiagonalIn ?? null,
      rig: cr ? { captureWidth: cr.captureWidth, captureHeight: cr.captureHeight, fps: cr.fps } : null,
      viewport: { w: vw, h: vh },
      rows: norm(cal.calRows),
      validation: norm(cal.valRows),
    };
  }

  /** Download the last calibration's labeled dataset as a local JSON file (opt-in, no upload). */
  exportDataset() {
    const d = this._lastDataset;
    if (!d) { this._showBanner('No calibration data to export yet — calibrate first.', 'info'); return; }
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `eyescore-gaze-${d.mode}-${d.createdAt.replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    this._showBanner(`✓ Exported ${d.rows.length} labeled samples to a local file. Nothing was uploaded.`, 'info');
  }

  // -------------------------------------------------------------------------
  // Navigation
  // -------------------------------------------------------------------------
  async showHome() {
    this._leaveLive();
    const profiles = await getProfiles();
    ui.mount(ui.screenHome(profiles, {
      select: (p) => this.selectProfile(p),
      create: (data) => this.createProfile(data),
      privacy: () => this.showPrivacy(),
    }));
  }

  async createProfile(data) {
    const p = await saveProfile({
      ...data,
      calibration: { ...this.geom, display: this.display, lastCalibratedAt: null, validationErrorDeg: null },
    });
    this.selectProfile(p);
  }

  async selectProfile(p) {
    this.profile = p;
    // A profile change means a (potentially) different wearer: any eye sphere affixed
    // this sitting belongs to the PREVIOUS head and must never freeze onto the new one.
    this._eyeSphere = null;
    this.model = this._loadModelForMode(p);
    if (p.calibration && p.calibration.viewDistMm) this.geom = p.calibration;
    await this._loadPriors();
    this.showDashboard();
  }

  // Load device-shared calibration priors (built offline from exported datasets)
  // into GazeModel instances, keyed by mode. Used by the quick-calibrate flow.
  async _loadPriors() {
    this._priors = { rgb: null, ir: null };
    try {
      for (const mode of ['rgb', 'ir']) {
        const rec = await getPrior(mode);
        const m = rec ? GazeModel.fromJSON(rec) : null; // null if stale/incompatible version
        if (m && m.isReady) this._priors[mode] = m;
      }
    } catch (e) {
      console.warn('Could not load calibration priors:', e);
    }
  }

  _priorForMode() {
    return (this._priors && this._priors[this.trackingMode]) || null;
  }

  // Import a population prior (prior.json built by dev/buildPrior.mjs). Local file
  // chosen by the user; stored device-wide so quick calibration can use it.
  async importPrior(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const rec = JSON.parse(text);
      if (rec.schema !== 'eyescore-gaze-prior/v1' || !Array.isArray(rec.wx)) {
        this._showBanner('That file is not a valid EyeScore calibration prior.', 'warn');
        return;
      }
      if (!GazeModel.fromJSON(rec)) {
        this._showBanner('Prior is from an older model version — rebuild it from current data.', 'warn');
        return;
      }
      rec.mode = rec.mode || 'rgb';
      await savePrior(rec);
      await this._loadPriors();
      this._showBanner(`✓ Imported a ${rec.mode.toUpperCase()} calibration prior (${rec.nSamples || '?'} samples). Quick calibrate is now available.`, 'info');
      this.showDashboard();
    } catch (e) {
      this._showBanner('Could not read that prior file.', 'warn');
    }
  }

  // Load the gaze model calibrated under the profile's active tracking mode.
  // Legacy profiles only have `gazeModel` (always RGB) — honor it in RGB mode.
  _loadModelForMode(p) {
    const mode = (p.settings && p.settings.trackingMode) || 'rgb';
    const byMode = p.gazeModelByMode || {};
    const stored = byMode[mode] || (mode === 'rgb' ? p.gazeModel : null);
    return stored ? GazeModel.fromJSON(stored) : null;
  }

  showDashboard() {
    this._leaveLive();
    const calibrated = this._modelUsable();
    ui.mount(ui.screenDashboard(this.profile, { calibrated, hasPrior: !!this._priorForMode() }, {
      switchProfile: () => { this.profile = null; this.model = null; this.showHome(); },
      privacy: () => this.showPrivacy(),
      calibrate: () => this.startCalibration(),
      quickCalibrate: () => this.showQuickCalibrate(),
      importPrior: (file) => this.importPrior(file),
      play: () => this.showPicker(),
      progress: () => this.showProgress(),
      explorer: () => this.showExplorerIntro(),
      nystagmus: () => this.showNystagmusIntro(),
      accuracy: () => this.startAccuracyCheck(),
      displaySetup: () => this.showDisplaySetup(),
      cameras: () => this.showCameraSetup(),
      liveTracking: () => this.showLiveTracking(),
      gazeStudio: () => this.showGazeStudio(),
      poseTrainer: () => this.showPoseTrainer(),
      training: () => this.showTrainingRecorder(),
      dev: () => this.showDev(),
    }));
  }

  // Dev mode: the ordered export-testing sequence + a full data wipe. Each step
  // launches an existing flow and returns via the dashboard; re-open Dev to see
  // the ✓ progress. Status is derived live from profile/app state.
  showDev() {
    this._leaveLive();
    const ds = this._lastDataset;
    const info = {
      mode: this.trackingMode,
      hasGeom: !!(this.profile && this.profile.screenDiagonalIn != null),
      hasCameras: !!(this.profile && this.profile.cameraRig),
      calibrated: this._modelUsable(),
      hasDataset: !!ds,
      datasetInfo: ds ? { rows: (ds.rows || []).length, mode: ds.mode || this.trackingMode, source: ds.source || 'calibration' } : null,
      hasNystagmus: !!this._lastNystagmus,
    };
    ui.mount(ui.screenDev(info, {
      back: () => this.showDashboard(),
      displaySetup: () => this.showDisplaySetup(),
      cameras: () => this.showCameraSetup(),
      calibrate: () => this.startCalibration(),
      training: () => this.showTrainingRecorder(),
      exportDataset: () => this.exportDataset(),
      nystagmus: () => this.startNystagmus(),
      exportNystagmus: () => this.exportNystagmus(),
      clearData: () => this.confirmClearData(),
    }));
  }

  // Advanced calibration: the normal grid PLUS a guided face-direction/distance pass
  // (eyes on a center dot) that trains the head-pose & distance decoupling.
  showPoseTrainer() {
    this.startCalibration({ structured: true });
  }

  // Short, prior-assisted calibration ("put it on and go"). Needs a prior for the mode.
  showQuickCalibrate() {
    if (!this._priorForMode()) {
      this._showBanner('Quick calibrate needs a calibration prior for this mode — import one (🧠) or do a full calibration once.', 'info');
      return;
    }
    this.startCalibration({ quick: true });
  }

  // Continuous "follow the dot" recorder → dense labeled dataset (eyes+head→screen).
  async showTrainingRecorder() {
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, 'Eye training');
    this.hudPause.hidden = false; // pause/resume available while recording
    this.hudPause.textContent = '⏸ Pause';
    this._resize();
    this.gazeStabilizer.reset();
    const rec = new TrainingRecorder({
      engine: 'train', variant: 'pursuit', sprite: TRAINING.sprite,
      geom: this.geom, difficulty: this.difficulty, settings: {}, viewport: this.viewport,
    });
    this.active = { type: 'train', obj: rec };
    rec.begin(performance.now());
    this._startRaf();
  }

  finishTraining() {
    const rec = this.active && this.active.obj;
    this.rafActive = false;
    this.active = null;
    if (!rec) { this.showDashboard(); return; }
    const data = rec.finish();
    this._leaveLive();
    // Build a dense dataset (same schema buildPrior.mjs consumes) from the labeled rows.
    const vw = this.viewport.w;
    const vh = this.viewport.h;
    const cr = this.profile.cameraRig;
    this._lastDataset = {
      schema: 'eyescore-gaze-dataset/v1',
      note: 'Continuous follow-the-dot recording — the target is the ground-truth gaze label each frame. Anonymous features only.',
      createdAt: new Date().toISOString(),
      mode: this.trackingMode,
      source: 'training-recorder',
      modelVersion: this.model ? this.model.toJSON().version : null,
      display: {
        screenWidthPx: this.display.screenWidthPx, screenHeightPx: this.display.screenHeightPx,
        devicePixelRatio: this.display.devicePixelRatio, refreshHz: this.display.refreshHz, colorDepth: this.display.colorDepth,
      },
      geom: { pxPitchMm: this.geom.pxPitchMm, viewDistMm: this.geom.viewDistMm, screenDiagPx: this.geom.screenDiagPx },
      screenDiagonalIn: this.profile.screenDiagonalIn ?? null,
      rig: cr ? { captureWidth: cr.captureWidth, captureHeight: cr.captureHeight, fps: cr.fps } : null,
      viewport: { w: vw, h: vh },
      stats: data.stats,
      rows: data.rows.map((r) => ({
        f: r.f, x: +r.x.toFixed(1), y: +r.y.toFixed(1),
        nx: +(r.x / vw).toFixed(4), ny: +(r.y / vh).toFixed(4), tag: 'track',
      })),
      validation: [],
    };
    ui.mount(ui.screenTrainingResults(data.stats, {
      export: () => this.exportDataset(),
      again: () => this.showTrainingRecorder(),
      done: () => this.showDashboard(),
    }));
  }

  // Passive diagnostic: see head pose + IR pupil detection + the fused gaze dot.
  // Works before calibration (the IR pupil overlays don't need a gaze model).
  async showLiveTracking() {
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, 'Live tracking');
    this._resize();
    this.gazeStabilizer.reset();
    if (this.fusion) this.fusion.setEyeModel(true); // Live Tracking overlays the eye-model (E2)
    const lt = new LiveTracking({
      viewport: this.viewport,
      geom: this.geom,
      fusion: this.fusion,
      trackingMode: this.trackingMode,
    });
    this.active = { type: 'live', obj: lt };
    lt.begin(performance.now());
    this._startRaf();
  }

  // 3D Gaze Studio: a live 3rd-person reconstruction (head + eyes + monitor + gaze rays) with
  // its own look-at (camera → corners → center) geometric calibration. Diagnostic only — it does
  // NOT change exercise tracking. IR mode: RGB places the head, the IR pupils supply eye rotation.
  async showGazeStudio() {
    if (this.trackingMode !== 'ir') {
      this._showBanner('The 3D Gaze Studio uses the head-mounted IR cameras for the eyes — set them up and switch to IR first.', 'warn');
      this.showCameraSetup();
      return;
    }
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, '3D Gaze Studio');
    this.calibCanvas.hidden = false; // shared 2D overlay: HUD + look-at targets
    this.studioCanvas.hidden = false;
    this.studioCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;';
    this._resize();
    this.gazeStabilizer.reset();
    if (this.fusion) this.fusion.setEyeModel(false); // studio uses the raw IR u,v, not the eye-model
    const studio = new GazeStudio({
      canvas: this.studioCanvas, ctx2d: this.calibCtx,
      geom: this.geom, display: this.display, viewport: this.viewport,
    });
    this._studio = studio;
    this.active = { type: 'studio', obj: studio };
    studio.begin(performance.now());
    if (!studio.supported) this._showBanner('This browser can’t do WebGL2 — the 3D studio needs a recent Chrome or Edge.', 'warn');
    this._startRaf();
  }

  _destroyStudio() { if (this._studio) { this._studio.destroy(); this._studio = null; } }

  // -------------------------------------------------------------------------
  // IR camera rig setup (assign which physical camera is Left / Right / Face)
  // -------------------------------------------------------------------------
  showCameraSetup() {
    this._leaveLive();
    const setup = new CameraSetup({
      existingRig: this.profile.cameraRig || null,
      useIr: this.trackingMode === 'ir',
      onSave: (rig, useIr) => this.saveCameraRig(rig, useIr),
      onCancel: () => this.showDashboard(),
    });
    this._cameraSetup = setup;
    ui.mount(setup.el);
    setup.start();
  }

  async saveCameraRig(rig, useIr) {
    this._destroyCameraSetup();
    // The affixed sphere lives in the flip-corrected pixel frame of the specific camera
    // it was fit on — any rig change (device swap, flips, resolution) invalidates it.
    this._eyeSphere = null;
    this.profile.cameraRig = rig;
    this.profile.settings = { ...(this.profile.settings || {}), trackingMode: useIr ? 'ir' : 'rgb' };
    // Switching mode changes which calibration applies — reload the model for it.
    this.model = this._loadModelForMode(this.profile);
    await saveProfile(this.profile);
    this._showBanner(useIr
      ? '✓ IR cameras assigned — eye tracking will use the IR cameras. Calibrate in IR mode next.'
      : '✓ IR cameras assigned (currently using the RGB webcam for tracking).', 'info');
    this.showDashboard();
  }

  _destroyCameraSetup() {
    if (this._cameraSetup) { this._cameraSetup.destroy(); this._cameraSetup = null; }
  }

  showDisplaySetup() {
    this._leaveLive();
    const cal = this.profile.calibration || {};
    const measured = this.measuredViewDistMm();
    const measuredCm = measured != null ? Math.round(measured / 10)
      : (this.profile.lastMeasuredRawMm ? Math.round((this.profile.lastMeasuredRawMm * this._distanceScale()) / 10) : null);
    ui.mount(ui.screenDisplaySetup({
      diagonalIn: this.profile.screenDiagonalIn ?? null,
      autoDistance: this._autoDistance(),
      measuredCm,
      distanceCm: cal.viewDistMm ? Math.round(cal.viewDistMm / 10) : null,
      detected: `${this.display.screenWidthPx}×${this.display.screenHeightPx} @${this.display.devicePixelRatio}× · ${this.display.refreshHz || '?'}Hz`,
    }, {
      back: () => this.showDashboard(),
      save: (v) => this.saveDisplay(v),
    }));
  }

  async saveDisplay({ diagonalIn, autoDistance, distanceCm }) {
    const pxPitchMm = pxPitchFromDiagonal(diagonalIn, this.display);
    this.profile.screenDiagonalIn = diagonalIn;
    this.profile.autoDistance = autoDistance;
    // Best-effort distance to store now (a fallback for when no face is tracked). When
    // auto-distance is on, _updateViewDistance overrides this live from the webcam each frame.
    const refRaw = this.liveRawMm ?? this.profile.lastMeasuredRawMm ?? null;
    let viewDistMm;
    if (autoDistance) {
      // A typed real (ruler) distance calibrates the tz→mm scale against the last webcam
      // reading, so future live measurements match reality (fixes the child's face-size bias).
      if (distanceCm > 0 && refRaw > 0) this.profile.distanceScale = (distanceCm * 10) / refRaw;
      const scale = this._distanceScale();
      viewDistMm = refRaw != null ? Math.round(refRaw * scale)
        : (distanceCm > 0 ? distanceCm * 10 : GEOMETRY.defaultViewDistMm);
    } else {
      viewDistMm = (distanceCm > 0 ? distanceCm : 55) * 10; // fixed, hand-entered distance
    }
    this.geom = makeGeometry({ pxPitchMm, viewDistMm, refreshHz: this.display.refreshHz, devicePixelRatio: this.display.devicePixelRatio });
    this.profile.calibration = { ...(this.profile.calibration || {}), ...this.geom, display: this.display };
    // If a model exists, keep its stored geom in sync for accurate degree readouts.
    if (this.model) { this.model.geom = this.geom; this._persistModel(); }
    await saveProfile(this.profile);
    this._showBanner(autoDistance
      ? '✓ Saved. The camera now measures your viewing distance automatically — degrees & exercise sizing track it live.'
      : '✓ Screen size & fixed distance saved.', 'info');
    this.showDashboard();
  }

  showPicker() {
    this._leaveLive();
    ui.mount(ui.screenPicker({ difficulty: this.difficulty }, {
      back: () => this.showDashboard(),
      setDifficulty: (d) => { this.difficulty = d; },
      start: (item, difficulty) => this.startExercise(item, difficulty),
    }));
  }

  async showProgress() {
    this._leaveLive();
    ui.mount(ui.screenLoading('Loading progress…'));
    const boards = await buildBoards(this.profile.id);
    ui.mount(ui.screenProgress(this.profile, boards, { back: () => this.showDashboard() }));
  }

  showExplorerIntro() {
    this._leaveLive();
    ui.mount(ui.screenExplorerIntro({
      start: () => this.startExplorer(),
      back: () => this.showDashboard(),
    }));
  }

  async startExplorer() {
    if (!this._modelUsable()) {
      this._showBanner('Calibrate first to use Vision Explorer.', 'info');
      this.startCalibration();
      return;
    }
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, 'Vision Explorer');
    this._resize();
    this.gazeStabilizer.reset();
    const ex = new VisionExplorer({ geom: this.geom, viewport: this.viewport });
    this.active = { type: 'explore', obj: ex };
    ex.begin(performance.now());
    this._startRaf();
  }

  async finishExplorer() {
    const ex = this.active && this.active.obj;
    this.rafActive = false;
    this.active = null;
    if (!ex) return;
    const result = ex.finish();
    ui.mount(ui.screenLoading('Analysing…'));
    this._showPlayLayer(false);
    try {
      const list = this.profile.explorations || [];
      list.unshift({
        at: result.at,
        faceStats: result.faceStats,
        field: result.field.summary,
        nystagmus: { h: result.nystagmus.horizontal.isOscillating, v: result.nystagmus.vertical.isOscillating },
      });
      this.profile.explorations = list.slice(0, 10);
      await saveProfile(this.profile);
    } catch (e) {
      console.warn('Could not save exploration:', e);
    }
    this._leaveLive();
    ui.mount(ui.screenExplorerResults(result, {
      again: () => this.startExplorer(),
      done: () => this.showDashboard(),
    }));
  }

  // -------------------------------------------------------------------------
  // Nystagmus tracker (IR) — per-eye oscillation measured in degrees, logged over
  // time. Screening/tracking aid to share with a clinician — not a diagnosis.
  // -------------------------------------------------------------------------
  showNystagmusIntro() {
    this._leaveLive();
    ui.mount(ui.screenNystagmusIntro({
      isIr: this.trackingMode === 'ir',
      hasLog: (this.profile.nystagmusLog || []).length > 0,
      start: () => this.startNystagmus(),
      trend: () => this.showNystagmusTrend(),
      cameras: () => this.showCameraSetup(),
      back: () => this.showDashboard(),
    }));
  }

  async startNystagmus() {
    if (this.trackingMode !== 'ir') {
      this._showBanner('The nystagmus tracker needs the head-mounted IR cameras — set them up and switch to IR first.', 'warn');
      this.showCameraSetup();
      return;
    }
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, 'Nystagmus tracker');
    this._resize();
    this._sessionRawMm = []; // accumulate distance readings for a stable px->deg scale (F2)
    if (this.fusion) this.fusion.setEyeModel(false); // nystagmus uses rawCx, not the eye-model (E2)
    const m = new NystagmusTracker({ geom: this.geom, viewport: this.viewport });
    this.active = { type: 'nystagmus', obj: m };
    m.begin(performance.now());
    this._startRaf();
  }

  async finishNystagmus() {
    const m = this.active && this.active.obj;
    this.rafActive = false;
    this.active = null;
    if (!m) { this.showDashboard(); return; }
    // Derive the px->deg scale from ONE stable session distance, not the final-frame
    // geom.viewDistMm (F2) — the clinical swing-in-degrees shared with the care team
    // depends on this distance, so a bad last frame must not skew it.
    m.geom = { ...m.geom, viewDistMm: this._sessionViewDistMm() };
    const data = m.finish(); // { at, result, series } — series is kept only for opt-in export
    this._lastNystagmus = data;
    this._leaveLive();
    try {
      const rec = {
        id: uid('nyst'),
        at: data.at,
        result: data.result,
        deviceContext: {
          mode: this.trackingMode,
          rig: this.profile.cameraRig
            ? { captureWidth: this.profile.cameraRig.captureWidth, captureHeight: this.profile.cameraRig.captureHeight }
            : null,
        },
      };
      this.profile.nystagmusLog = [rec, ...(this.profile.nystagmusLog || [])].slice(0, NYSTAGMUS.logRetention);
      await saveProfile(this.profile);
    } catch (e) {
      console.warn('Could not save nystagmus session:', e);
    }
    this._mountNystagmusResults();
  }

  _mountNystagmusResults() {
    const data = this._lastNystagmus;
    if (!data) { this.showDashboard(); return; }
    ui.mount(ui.screenNystagmusResults(data.result, {
      again: () => this.startNystagmus(),
      trend: () => this.showNystagmusTrend(),
      export: () => this.exportNystagmus(),
      replay: () => this.showNystagmusReplay(),
      done: () => this.showDashboard(),
    }));
  }

  // 3D eyeball replay (WebGL2) of the just-finished session — runs purely off the stored
  // per-frame pupil series; no camera, no MediaPipe, no network.
  showNystagmusReplay() {
    const data = this._lastNystagmus;
    if (!data || !data.series) { this._showBanner('No replay data — run a nystagmus session first.', 'info'); return; }
    this._destroyReplay();
    ui.mount(ui.screenNystagmusReplay(data, {
      back: () => { this._destroyReplay(); this._mountNystagmusResults(); },
      selectEye: (e) => this._replay && this._replay.selectEye(e),
      selectPosition: (i) => this._replay && this._replay.selectPosition(i),
      togglePlay: () => this._replay && this._replay.togglePlay(),
      seek: (f) => this._replay && this._replay.seekFrac(f),
      setSpeed: (s) => this._replay && this._replay.setSpeed(s),
      setAmplify: (a) => this._replay && this._replay.setAmplify(a),
      toggleLoop: (b) => this._replay && this._replay.setLoop(b),
    }));
    const canvas = document.getElementById('nyst3d-canvas');
    this._replay = new NystagmusReplay({
      canvas,
      session: data,
      onTick: (f) => {
        const s = document.getElementById('nyst3d-scrub');
        if (s && document.activeElement !== s) s.value = String(Math.round(f * 1000));
      },
    });
    if (!this._replay.supported) {
      this._showBanner('This browser can’t do WebGL2 — the 3D replay needs a recent Chrome or Edge.', 'warn');
    } else {
      this._replay.play();
    }
  }

  _destroyReplay() { if (this._replay) { this._replay.destroy(); this._replay = null; } }

  exportNystagmus() {
    const d = this._lastNystagmus;
    if (!d) { this._showBanner('No nystagmus session to export yet.', 'info'); return; }
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `eyescore-nystagmus-${d.at.replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    this._showBanner('✓ Exported this nystagmus session to a local file. Nothing was uploaded.', 'info');
  }

  showNystagmusTrend() {
    this._leaveLive();
    ui.mount(ui.screenNystagmusTrend(this.profile.nystagmusLog || [], {
      back: () => this.showNystagmusIntro(),
      clear: () => this.confirmClearNystagmus(),
    }));
  }

  async confirmClearNystagmus() {
    if (!window.confirm('Clear ALL saved nystagmus readings for this profile? This cannot be undone.')) return;
    this.profile.nystagmusLog = [];
    await saveProfile(this.profile);
    this.showNystagmusTrend();
  }

  // -------------------------------------------------------------------------
  // Accuracy check + re-center
  // -------------------------------------------------------------------------
  async startAccuracyCheck() {
    if (!this._modelUsable()) {
      this._showBanner('Calibrate first to run an accuracy check.', 'info');
      this.startCalibration();
      return;
    }
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, 'Accuracy check');
    this.calibCanvas.hidden = false;
    this._resize();
    this.gazeStabilizer.reset();
    const ac = new AccuracyCheck({
      viewport: this.viewport,
      geom: this.geom,
      onDone: (r) => this.onAccuracyDone(r),
    });
    this.active = { type: 'accuracy', obj: ac };
    this._startRaf();
    ac.start(performance.now());
  }

  onAccuracyDone(result) {
    this.rafActive = false;
    this.active = null;
    this._accuracyResult = result;
    this._leaveLive();
    ui.mount(ui.screenAccuracyResults(result, {
      recenter: () => this.applyRecenter(),
      recalibrate: () => this.startCalibration(),
      again: () => this.startAccuracyCheck(),
      done: () => this.showDashboard(),
    }));
  }

  async applyRecenter() {
    const r = this._accuracyResult;
    if (!r || !r.ok || !this.model) { this.showDashboard(); return; }
    this.model.recenter(r.meanErrPx);
    this._persistModel();
    await saveProfile(this.profile);
    this._showBanner('✓ Re-centered — the steady offset has been cancelled.', 'info');
    this.startAccuracyCheck(); // re-check so they can see the improvement
  }

  showPrivacy() {
    this._leaveLive();
    ui.mount(ui.screenPrivacy({
      back: () => (this.profile ? this.showDashboard() : this.showHome()),
      clearData: () => this.confirmClearData(),
    }, !!this.profile));
  }

  async confirmClearData() {
    if (!window.confirm('Delete EVERYTHING from this browser — all profiles, calibrations, scores, nystagmus logs and imported priors? This cannot be undone.')) return;
    await clearAllData();
    this.profile = null;
    this.model = null;
    this._eyeSphere = null;
    this._priors = { rgb: null, ir: null };
    this.showHome();
  }

  // -------------------------------------------------------------------------
  // Camera / model lifecycle
  // -------------------------------------------------------------------------
  async ensureReady() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      ui.mount(ui.screenError('No camera support', 'This browser cannot access a webcam. Please use a recent Chrome or Edge, served over http://localhost or https.', null, () => this.showDashboard()));
      return false;
    }
    try {
      if (this.trackingMode === 'ir') return await this._ensureReadyIr();
      if (!this.tracker.faceLandmarker) {
        ui.mount(ui.screenLoading('Loading the eye tracker…', 'First run downloads a small on-device model (~4 MB). It then runs entirely on your computer.'));
        await this.tracker.init();
      }
      if (!this.tracker.stream) {
        ui.mount(ui.screenLoading('Starting your camera…', 'Please click “Allow” when your browser asks for the camera.'));
        await this.tracker.startCamera(this.video);
        this._setupWebcamCanvas();
        this._setWebcamTransform(false, false); // RGB webcam: default selfie mirror
        this.tracker.start((f) => this.onFrame(f));
      }
      return true;
    } catch (e) {
      const n = e && e.name;
      if (n === 'NotAllowedError' || n === 'SecurityError') {
        ui.mount(ui.screenCameraBlocked({ retry: () => this._retryReady(), back: () => this.showDashboard() }));
      } else {
        ui.mount(ui.screenError('Camera unavailable', this._cameraErrorText(e), () => this._retryReady(), () => this.showDashboard()));
      }
      return false;
    }
  }

  // IR mode: open the face cam (head pose) + both IR eye cams via the Fusion layer.
  async _ensureReadyIr() {
    if (this.fusion && this.fusion.running) return true;
    const rig = this.profile.cameraRig;
    if (!rig) {
      this._showBanner('Set up your IR cameras first.', 'info');
      this.showCameraSetup();
      return false;
    }
    if (!this.tracker.faceLandmarker) {
      ui.mount(ui.screenLoading('Loading the eye tracker…', 'First run downloads a small on-device model (~4 MB). It then runs entirely on your computer.'));
      await this.tracker.init();
    }
    ui.mount(ui.screenLoading('Starting your cameras…', 'Opening the two IR eye cameras and the face camera. Click “Allow” if your browser asks.'));
    // Prime permission so device labels/ids resolve, then map saved roles to live devices.
    const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    probe.getTracks().forEach((t) => t.stop());
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const resolved = resolveRig(rig, devices);
    if (!resolved.ok) {
      this._showBanner('A camera moved or was unplugged — please re-assign the IR cameras.', 'warn');
      this.showCameraSetup();
      return false;
    }
    this.fusion = new Fusion(this.tracker, resolved);
    this.fusion.onStreamDown = (side, kind) => this._onIrStreamDown(side, kind);
    await this.fusion.init(this.video);
    // Restore the calibrated per-eye neutral (calibration re-captures its own).
    if (this.model && this.model.mode === 'ir' && this.model.irNeutral) {
      this.fusion.setNeutralValues(this.model.irNeutral);
    }
    // Restore eye spheres AFFIXED earlier this sitting (Live Tracking's F key): every mode
    // entry re-creates Fusion, and a frozen sphere must survive that. Deliberately NOT
    // persisted to the profile — a new sitting means a re-donned headset = a new sphere.
    if (this._eyeSphere) this.fusion.setEyeSphereValues(this._eyeSphere);
    this._setupWebcamCanvas();
    this._setWebcamTransform(resolved.face.flipH, resolved.face.flipV);
    this.fusion.start((f) => this.onFrame(f));
    return true;
  }

  // An IR eye camera died or went silent mid-session. Previously invisible — the eye just
  // read "lost" until the mode was re-entered. Detection only (no auto-reacquire); an
  // in-progress nystagmus run is flagged so a gappy series is never read as a calm eye.
  _onIrStreamDown(side, kind) {
    const what = kind === 'ended' ? 'was disconnected' : 'stopped sending frames';
    this._showBanner(`⚠️ The ${side} IR eye camera ${what} — that eye is not being tracked. Check its cable, then leave and re-enter this screen.`, 'warn', 12000);
    const m = this.active && this.active.type === 'nystagmus' ? this.active.obj : null;
    if (m && m.markDegraded) m.markDegraded(`${side} camera ${kind}`);
  }

  _retryReady() {
    // Force a fresh camera request.
    if (this.fusion) { this.fusion.stop(); this.fusion = null; }
    this.tracker.stop();
    this.startCalibrationOrResume();
  }

  startCalibrationOrResume() {
    if (this._pendingExercise) {
      const { item, difficulty } = this._pendingExercise;
      this.startExercise(item, difficulty);
    } else {
      this.startCalibration();
    }
  }

  _cameraErrorText(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError')
      return 'Camera permission was blocked. Click the camera icon in your browser’s address bar to allow it, then try again.';
    if (n === 'NotFoundError' || n === 'OverconstrainedError')
      return 'No webcam was found. Please connect a camera and try again.';
    if (n === 'NotReadableError')
      return 'Your camera is in use by another app. Close other apps using the camera and try again.';
    return (e && e.message) || 'Something went wrong starting the camera.';
  }

  // -------------------------------------------------------------------------
  // Calibration
  // -------------------------------------------------------------------------
  async startCalibration(opts = {}) {
    this._pendingExercise = null;
    const ok = await this.ensureReady();
    if (!ok) return;
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    this._showPlayLayer(true, 'Calibrating');
    this.calibCanvas.hidden = false; // bring the top calibration layer up
    this.hudPause.hidden = false; // pause/resume available during calibration
    this.hudPause.textContent = '⏸ Pause';
    this._resize();
    this.gazeStabilizer.reset();
    if (this.fusion) this.fusion.setEyeModel(true); // calibration EXPORT carries the eye-model payload (E2)

    const cal = new Calibration({
      geom: this.geom,
      viewport: this.viewport,
      mode: this.trackingMode,
      structured: !!opts.structured,
      quick: !!opts.quick,
      prior: opts.quick ? this._priorForMode() : null,
      refine: !opts.quick, // full + Pose Trainer keep refining until accurate; quick stays fast
      onNeutral: this.trackingMode === 'ir' && this.fusion ? () => this._captureIrNeutral() : null,
      onDone: (model, result) => this.onCalibrationDone(model, result),
    });
    this.active = { type: 'calib', obj: cal };
    this._calibration = cal; // kept so its labeled training rows can be exported as a dataset
    this._startRaf();
    cal.start(performance.now());
  }

  /** Capture the IR pupil neutral, then sanity-check the rig aim: a neutral near a frame
   *  edge means that camera is mis-aimed (half its gaze range falls off-frame) — warn NOW,
   *  before a whole calibration is wasted on garbage detections (seen on-rig 2026-07-15:
   *  right neutral at x=57/320 → right eye lost on half the rows, one poisoned grid label). */
  _captureIrNeutral() {
    this.fusion.setNeutral();
    const n = this.fusion.getNeutral();
    const warns = [];
    for (const side of ['left', 'right']) {
      const t = this.fusion[side];
      const w = rigAimWarning(n[side], t.capW, t.capH);
      if (w) warns.push(`${side} eye camera: pupil near the ${w} of the frame`);
    }
    if (warns.length) {
      this._showBanner(`⚠ IR camera aim — ${warns.join('; ')}. Results will be degraded: re-aim so the pupil sits near frame center (Camera Setup), then recalibrate.`, 'warn');
    }
  }

  async onCalibrationDone(model, result) {
    this.rafActive = false;
    this.active = null;
    this._pendingExercise = null;
    if (model && result && !result.error) {
      this.model = model;
      // Persist the IR per-eye neutral so later sessions match the calibration baseline.
      if (this.fusion && this.trackingMode === 'ir') this.model.irNeutral = this.fusion.getNeutral();
      this._persistModel();
      this._snapshotDataset(model, result);
      this.profile.calibration = {
        ...this.geom,
        display: this.display,
        lastCalibratedAt: new Date().toISOString(),
        validationErrorDeg: result.errorDeg,
        viewport: this.viewport,
      };
      // Remember the unscaled webcam distance so Screen Setup can calibrate the scale later.
      if (this.liveRawMm != null) this.profile.lastMeasuredRawMm = this.liveRawMm;
      await saveProfile(this.profile);
    }
    this._leaveLive();
    this._showCalibrationResult(result);
  }

  _showCalibrationResult(result) {
    const ok = result && !result.error && result.passed;
    const okIsh = result && !result.error && result.errorDeg != null;
    const deg = okIsh ? result.errorDeg.toFixed(1) : '?';
    ui.mount(ui.h('div', { class: 'screen results' },
      ui.h('div', { class: 'score-hero ' + (ok ? 'good' : 'developing') },
        ui.h('div', { class: 'score-emoji' }, ok ? '🎯' : '🙃'),
        ui.h('h1', {}, ok ? 'Calibration complete!' : 'Calibration done — a bit rough'),
        okIsh ? ui.h('div', { class: 'optic-number' }, `${deg}°`) : null,
        okIsh ? ui.h('div', { class: 'optic-label' }, 'average accuracy') : null,
      ),
      ui.h('div', { class: 'card' },
        ui.h('p', {}, result && result.error
          ? `We couldn't fit the tracker: ${result.error} Make sure your face is well-lit and centered, then try again.`
          : ok
            ? 'Accuracy is good. You’re ready to play! For best results keep your head still and the lighting the same.'
            : 'Accuracy is a little low (aim for under 2.5°). You can still play, but recalibrating with steady head position and even, front lighting will score more reliably.'),
        ui.h('p', { class: 'muted' },
          `🖥️ Display: ${this.display.screenWidthPx}×${this.display.screenHeightPx}` +
          (this.display.devicePixelRatio && this.display.devicePixelRatio !== 1 ? ` @${this.display.devicePixelRatio}× (${this.display.screenWidthDevicePx}×${this.display.screenHeightDevicePx} real px)` : '') +
          ` · ${this.display.refreshHz || '?'} Hz refresh · ${this.display.colorDepth}-bit color`),
        ui.h('p', { class: 'muted' },
          `📏 Viewing distance ${this._autoDistance() && this.measuredViewDistMm() != null ? `~${Math.round(this.measuredViewDistMm() / 10)} cm (measured live by the camera)` : `${Math.round(this.geom.viewDistMm / 10)} cm (manual)`}` +
          (this.profile.screenDiagonalIn ? ` · ${this.profile.screenDiagonalIn}" screen` : ' · screen size not set — degrees are approximate')),
      ),
      ui.h('div', { class: 'btn-row' },
        ui.h('button', { class: 'btn primary', onClick: () => this.showPicker() }, 'Play exercises'),
        ui.h('button', { class: 'btn', onClick: () => this.startCalibration() }, 'Recalibrate'),
        okIsh ? ui.h('button', { class: 'btn ghost', onClick: () => this.exportDataset() }, '⬇ Export data') : null,
        ui.h('button', { class: 'btn ghost', onClick: () => this.showDashboard() }, 'Done'),
      ),
    ));
  }

  // -------------------------------------------------------------------------
  // Exercise play
  // -------------------------------------------------------------------------
  async startExercise(item, difficulty) {
    this.difficulty = difficulty || this.difficulty;
    if (!this._modelUsable()) {
      this._pendingExercise = { item, difficulty: this.difficulty };
      this.startCalibration();
      return;
    }
    if (this._busy) return; // ignore a second launch while a mode is still starting up
    this._busy = true;
    try {
      this._pendingExercise = null;
      const ok = await this.ensureReady();
      if (!ok) { this._pendingExercise = { item, difficulty: this.difficulty }; return; }

      this.viewport = { w: window.innerWidth, h: window.innerHeight };
      this._showPlayLayer(true, item.label);
      this._resize();
      this.gazeStabilizer.reset();
      this._sessionRawMm = []; // start accumulating this run's distance readings (F2)
      if (this.fusion) this.fusion.setEyeModel(false); // eye-model diagnostics unused during play (E2)
      if (this.playStartedAtMs == null) this.playStartedAtMs = performance.now();

      const ex = createExercise(item, { geom: this.geom, difficulty: this.difficulty, viewport: this.viewport });
      this._currentItem = item;
      this.active = { type: 'play', obj: ex };
      ex.begin(performance.now());
      this._startRaf();
    } finally {
      this._busy = false;
    }
  }

  async finishExercise() {
    const ex = this.active && this.active.obj;
    this.rafActive = false;
    this.active = null;
    if (!ex) return;

    const data = ex.finish();
    const exKey = exerciseKey(data.engine, data.variant);
    const priorBest = this.profile.aggregates?.perExercise?.[exKey]?.personalBestOptic ?? null;

    ui.mount(ui.screenLoading('Scoring your run…'));
    this._showPlayLayer(false);

    const cfg = EXERCISES[data.engine];
    // Score against ONE stable viewing distance for the whole run (the session median),
    // not the noisy final-frame geom.viewDistMm that live auto-distance leaves behind, so
    // px<->deg is consistent across the session (F2).
    const scoringGeom = { ...this.geom, viewDistMm: this._sessionViewDistMm() };
    const result = computeSession(data.engine, {
      samples: data.samples,
      trials: data.trials,
      geom: scoringGeom,
      cfg,
      startCm: data.settings.startCm,
    });

    const sessionId = uid('session');
    const startedAtIso = new Date(performance.timeOrigin + ex.startMs).toISOString();
    const sessionRec = {
      id: sessionId,
      exerciseType: data.engine,
      variant: data.variant,
      startedAt: startedAtIso,
      endedAt: new Date().toISOString(),
      durationMs: Math.round(ex.elapsed(performance.now())),
      settings: { ...data.settings, settingsHash: `${data.engine}:${data.variant}:${this.difficulty}` },
      deviceContext: {
        ua: navigator.userAgent,
        screenDiagPx: this.geom.screenDiagPx,
        viewDistMm: scoringGeom.viewDistMm, // record the distance scoring actually used (F2)
        resolution: `${this.display.screenWidthPx}x${this.display.screenHeightPx}`,
        resolutionDevicePx: `${this.display.screenWidthDevicePx}x${this.display.screenHeightDevicePx}`,
        devicePixelRatio: this.display.devicePixelRatio,
        refreshHz: this.display.refreshHz,
        colorDepth: this.display.colorDepth,
        viewportPx: `${this.viewport.w}x${this.viewport.h}`,
      },
      quality: result.quality,
      opticExercise: result.opticExercise,
      confidence: result.confidence,
    };

    const raw = toColumnar(data.samples, SAMPLE_FIELDS);
    raw.fs = 0;
    let updatedAggregates;
    try {
      updatedAggregates = await updateAggregates(this.profile, sessionRec);
      const saved = await saveSession({
        profile: this.profile,
        session: sessionRec,
        metrics: { opticExercise: result.opticExercise, confidence: result.confidence, metrics: result.metrics, perTrial: result.perTrial },
        rawSamples: raw,
        updatedAggregates,
      });
      this.profile = saved.profile;
    } catch (e) {
      // Saving failed (e.g. storage full) — still show the result.
      console.warn('Save failed:', e);
    }

    const isPb = result.opticExercise != null && (priorBest == null || result.opticExercise > priorBest);
    this._leaveLive();
    ui.mount(ui.screenResults({ item: this._currentItem, result, isPb, prevBest: priorBest }, {
      again: (item) => this.startExercise(item, this.difficulty),
      pickAnother: () => this.showPicker(),
      progress: () => this.showProgress(),
      done: () => this.showDashboard(),
    }));
    this._maybeBreakNudge();
  }

  quitExercise() {
    this.rafActive = false;
    this.active = null;
    this._leaveLive();
    this.showPicker();
  }

  // -------------------------------------------------------------------------
  // Frame loop
  // -------------------------------------------------------------------------
  onFrame(frame) {
    this.currentFrame = frame;
    if (this.playLayerVisible) drawWebcamOverlay(this.webcamCtx, frame);

    // Raw model prediction only on a usable frame; the stabilizer turns it into a steady
    // on-screen gaze (holds on blink, rejects fly-away jumps, coasts through brief pupil
    // loss with decaying confidence) instead of letting a bad frame fling the dot.
    const raw = (this._modelUsable() && frame.ok && frame.feature) ? this.model.predict(frame.feature) : null;
    const out = this.gazeStabilizer.update(raw, !!(frame && frame.blink), frame.tMs, this.geom);
    let gaze = null;
    if (out) {
      gaze = {
        x: Math.max(0, Math.min(this.viewport.w, out.x)),
        y: Math.max(0, Math.min(this.viewport.h, out.y)),
        xRaw: out.x, // unclamped prediction — the accuracy check measures TRUE model error from these
        yRaw: out.y,
        confidence: out.confidence,
        predicted: out.predicted,
      };
    }
    this.currentGaze = gaze;

    if (this.active && this.active.type === 'calib') {
      this.active.obj.onFrame(frame, frame.tMs);
    } else if (this.active && this.active.type === 'play') {
      const ex = this.active.obj;
      if (this.model && this.model.baselinePose && frame.pose) {
        if (!frame.faceFound) ex.pause(frame.tMs, 'Where did you go? 👀');
        else {
          const d = poseDrift(this.model.baselinePose, frame.pose);
          if (d.drifted) ex.pause(frame.tMs, this._driftMsg(d.reason));
          else if (ex.paused) ex.resume(frame.tMs);
        }
      } else if (!frame.faceFound) {
        ex.pause(frame.tMs, 'Where did you go? 👀');
      } else if (ex.paused) {
        ex.resume(frame.tMs);
      }
      ex.recordFrame(frame, gaze, frame.tMs);
    } else if (this.active && this.active.type === 'explore') {
      // No drift-pause here — head movement is part of what we measure.
      this.active.obj.recordFrame(frame, gaze, frame.tMs);
    } else if (this.active && this.active.type === 'accuracy') {
      this.active.obj.onFrame(frame, gaze, frame.tMs);
    } else if (this.active && this.active.type === 'nystagmus') {
      // Measures the eye's own oscillation (per-eye IR) — no drift-pause, no gaze needed.
      this.active.obj.onFrame(frame, frame.tMs);
    } else if (this.active && this.active.type === 'live') {
      this.active.obj.onFrame(frame, gaze, frame.tMs);
    } else if (this.active && this.active.type === 'studio') {
      // Reconstructs head + eyes + monitor in 3D; head movement is the point, so no drift-pause.
      this.active.obj.onFrame(frame, gaze, frame.tMs);
    } else if (this.active && this.active.type === 'train') {
      // No drift-pause — natural head movement is useful training data.
      this.active.obj.recordFrame(frame, gaze, frame.tMs);
    }
    this._updateViewDistance(frame);
    this._updateStatus(frame);
    this._updateHeadPose(frame);
  }

  _driftMsg(reason) {
    if (reason === 'distance') return 'Sit back to your starting distance';
    if (reason === 'tilt') return 'Keep your head level';
    return 'Re-center your head';
  }

  _startRaf() {
    if (this.rafActive) return;
    this.rafActive = true;
    const loop = () => {
      if (!this.rafActive) return;
      const now = performance.now();
      if (this.active && this.active.type === 'calib') {
        this.active.obj.render(this.calibCtx, now); // draw on the top layer
      } else if (this.active && this.active.type === 'accuracy') {
        this.active.obj.render(this.calibCtx, now); // top layer too
      } else if (this.active && this.active.type === 'play') {
        const ex = this.active.obj;
        ex.render(this.gameCtx, now);
        this._setProgress(ex.progress(now));
        if (ex.isDone(now)) { this.finishExercise(); return; }
      } else if (this.active && this.active.type === 'explore') {
        const ex = this.active.obj;
        ex.render(this.gameCtx, now);
        this._setProgress(ex.progress(now));
        if (ex.isDone(now)) { this.finishExplorer(); return; }
      } else if (this.active && this.active.type === 'nystagmus') {
        const m = this.active.obj;
        m.render(this.gameCtx, now);
        this._setProgress(m.progress(now));
        if (m.isDone(now)) { this.finishNystagmus(); return; }
      } else if (this.active && this.active.type === 'live') {
        this.active.obj.render(this.gameCtx, now); // passive diagnostic; quit via HUD
      } else if (this.active && this.active.type === 'studio') {
        this.active.obj.render(); // WebGL 3D scene + its own 2D overlay; quit via HUD
      } else if (this.active && this.active.type === 'train') {
        const rec = this.active.obj;
        rec.render(this.gameCtx, now);
        this._setProgress(rec.progress(now));
        if (rec.isDone(now)) { this.finishTraining(); return; }
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  // -------------------------------------------------------------------------
  // Live (camera) teardown helper — stops camera when leaving play/calib.
  // -------------------------------------------------------------------------
  _leaveLive() {
    this.rafActive = false;
    if (this.active && this.active.type === 'live' && this.active.obj && this.active.obj.destroy) {
      this.active.obj.destroy(); // Live Tracking owns a window keydown listener (F = affix)
    }
    this.active = null;
    this._sessionRawMm = null; // stop accumulating distance readings between sessions (F2)
    this._destroyCameraSetup();
    this._destroyReplay();
    this._destroyStudio();
    this._showPlayLayer(false);
    if (this.fusion) {
      // Carry any AFFIXED eye spheres across the mode switch (Fusion is re-created per mode).
      // Only from a fusion that actually RAN: a half-initialized one (init threw before the
      // sphere restore) reads null and would silently wipe a sphere saved earlier.
      if (this.fusion.running) this._eyeSphere = this.fusion.getEyeSphere();
      this.fusion.stop(); // also stops the RGB tracker
      this.fusion = null;
    } else if (this.tracker.stream) this.tracker.stop();
  }

  // -------------------------------------------------------------------------
  // HUD / layout
  // -------------------------------------------------------------------------
  _buildHud() {
    const hud = document.getElementById('hud');
    this.hudTitle = ui.h('span', { class: 'hud-title' }, '');
    this.hudHeadPose = ui.h('span', { class: 'hud-headpose' }, ''); // live head orientation readout
    this.hudStatus = ui.h('span', { class: 'hud-status' }, 'Starting…');
    this.hudProgressFill = ui.h('div', { class: 'hud-progress-fill' });
    this.hudPause = ui.h('button', { class: 'hud-quit', onClick: () => this._onPause() }, '⏸ Pause');
    this.hudPause.hidden = true; // shown only during calibration
    const quit = ui.h('button', { class: 'hud-quit', onClick: () => this._onQuit() }, '✕ Quit');
    hud.replaceChildren(
      ui.h('div', { class: 'hud-top' }, this.hudTitle, this.hudHeadPose, this.hudStatus, this.hudPause, quit),
      ui.h('div', { class: 'hud-progress' }, this.hudProgressFill),
    );
  }

  _onQuit() {
    if (this.active && this.active.type === 'play') this.quitExercise();
    else if (this.active && this.active.type === 'train') this.finishTraining(); // keep what was recorded
    else { this._leaveLive(); this.showDashboard(); } // any other mode (calib/live/studio/explore/nystagmus/accuracy) -> dashboard
  }

  // Pause/resume calibration or the training recorder (break mid-way without losing data).
  _onPause() {
    if (!this.active) return;
    const obj = this.active.obj;
    let paused;
    if (this.active.type === 'calib') {
      paused = obj.pauseToggle(performance.now());
    } else if (this.active.type === 'train') {
      const now = performance.now();
      if (obj.paused) obj.resume(now); else obj.pause(now, '⏸ Paused');
      paused = obj.paused;
    } else {
      return;
    }
    this.hudPause.textContent = paused ? '▶ Resume' : '⏸ Pause';
  }

  _setProgress(p) {
    this.hudProgressFill.style.width = `${Math.round(p * 100)}%`;
  }

  _updateStatus(frame) {
    if (!this.hudStatus) return;
    let text;
    let cls = 'hud-status';
    if (!frame || !frame.faceFound) { text = '🙈 No face — center yourself'; cls += ' bad'; }
    else if (frame.blink) { text = '😉 Blink'; cls += ' warn'; }
    else if (frame.confidence < 1) { text = '👓 Tracking (one eye)'; cls += ' warn'; }
    else { text = '👁️ Tracking'; cls += ' ok'; }
    this.hudStatus.textContent = text;
    this.hudStatus.className = cls;
  }

  // Surface the RGB webcam's real 3D head orientation (which way the head faces).
  // pose.yaw/pitch/roll are radians when MediaPipe's transformation matrix is
  // present (pose.source === 'matrix'); the 2D-landmark fallback is unitless, so
  // we only show a numeric readout in matrix mode.
  _updateHeadPose(frame) {
    if (!this.hudHeadPose) return;
    const pose = frame && frame.faceFound && frame.pose;
    if (!pose || pose.source !== 'matrix') { this.hudHeadPose.textContent = ''; return; }
    const a = (r) => Math.round((r * 180) / Math.PI);
    // MediaPipe's yaw reads mirrored for a face-on readout, so negate it: now
    // positive yaw = head turned to the child's right (▶), matching reality.
    const yaw = -a(pose.yaw);
    const pitch = a(pose.pitch);
    const roll = a(pose.roll);
    const T = 6; // degrees of dead-zone before we call it a turn
    const h = yaw > T ? '▶' : yaw < -T ? '◀' : '•';
    const v = pitch > T ? '▼' : pitch < -T ? '▲' : '•';
    const distMm = this.measuredViewDistMm();
    const dist = distMm != null ? `  📏 ${Math.round(distMm / 10)}cm` : '';
    this.hudHeadPose.textContent = `🧭 ${h} ${Math.abs(yaw)}°  ${v} ${Math.abs(pitch)}°  ⟳ ${roll}°${dist}`;
  }

  _showPlayLayer(show, title) {
    this.playLayerVisible = show;
    this.playLayer.hidden = !show;
    this.webcamPreview.hidden = !show;
    if (title && this.hudTitle) this.hudTitle.textContent = title;
    // Pause applies only to calibration / training, which re-show it right after this.
    if (this.hudPause) this.hudPause.hidden = true;
    if (!show) {
      this._setProgress(0);
      this.calibCanvas.hidden = true; // top layer — used by calibration AND the accuracy check
      this.calibCtx.clearRect(0, 0, this.calibCanvas.width, this.calibCanvas.height);
      this.studioCanvas.hidden = true; // WebGL 3D Gaze Studio layer
    }
  }

  _setupWebcamCanvas() {
    this.webcamCanvas.width = this.video.videoWidth || 640;
    this.webcamCanvas.height = this.video.videoHeight || 480;
  }

  // Webcam preview display transform. Base is the selfie mirror (scaleX(-1)); a
  // configured face-cam flip composes with it so the preview shows upright.
  _setWebcamTransform(flipH = false, flipV = false) {
    this.webcamPreview.style.transform = `scaleX(${flipH ? 1 : -1}) scaleY(${flipV ? -1 : 1})`;
  }

  _resize() {
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    const dpr = window.devicePixelRatio || 1;
    for (const [cv, cx] of [[this.gameCanvas, this.gameCtx], [this.calibCanvas, this.calibCtx]]) {
      cv.width = Math.round(this.viewport.w * dpr);
      cv.height = Math.round(this.viewport.h * dpr);
      cv.style.width = this.viewport.w + 'px';
      cv.style.height = this.viewport.h + 'px';
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  // -------------------------------------------------------------------------
  // Safety: 20-20-20 break nudge
  // -------------------------------------------------------------------------
  _maybeBreakNudge() {
    if (this.playStartedAtMs == null) return;
    const mins = (performance.now() - this.playStartedAtMs) / 60000;
    if (mins >= SAFETY.breakReminderMin && mins - this.lastBreakNudgeMin >= SAFETY.breakReminderMin) {
      this.lastBreakNudgeMin = mins;
      this._showBanner('👀 Time for a 20-second eye break — look at something ~20 feet away.', 'info', 8000);
    }
  }

  _showBanner(text, kind = 'info', timeout = 6000) {
    const b = ui.h('div', { class: 'banner-inner ' + kind },
      ui.h('span', {}, text),
      ui.h('button', { class: 'banner-close', onClick: () => this.banner.replaceChildren() }, '✕'));
    this.banner.replaceChildren(b);
    if (timeout) setTimeout(() => { if (this.banner.contains(b)) this.banner.replaceChildren(); }, timeout);
  }
}

const app = new App();
window.__eyescore = app; // handy for debugging in DevTools
app.boot();
