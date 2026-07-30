# Nystagmus Tracker — spec

**Purpose:** longitudinally track a child's nystagmus (per eye + eye-vs-eye) over time, so a
care team gets a consistent home record. **Screening / tracking aid to share with the
care team — not a diagnosis, not a clinical measurement.**

**Mode:** IR only (needs the per-eye cameras + the 3D eye-model for px→degrees). Measures the
EYE'S OWN oscillation, not screen gaze — so it does NOT depend on the screen-gaze calibration.

## Protocol
A standalone Dashboard mode. Five gaze positions — **center, up, down, left, right** — each
fixated ~5 s on an engaging sprite (young-child compliance). Per position, per eye, record the IR
pupil center `{t, cx, cy, conf}`. The 5 positions do double duty: (a) evoke gaze-direction-
dependent nystagmus and reveal the quiet "null" direction, (b) provide the gaze variation the
eye-model needs to fit each eye's eyeball center + radius (the px→degrees scale).

## Metrics (verified core — `src/analysis.js`, `dev/nystagmus.test.mjs` 11/11)
Per eye, per position, per axis (H/V): **frequency (Hz)** + **amplitude (degrees)** + oscillating flag
(via `analyzeEyeWindow` → `nystagmus` on the angular signal from `pupilAxisToDeg`).
- **Per-eye summary:** median frequency, max amplitude, the **null position** (least oscillation),
  which positions oscillate.
- **Eye-vs-eye (conjugacy):** amplitude difference + frequency difference per position; a
  `dissociated` flag when the eyes differ by ≥ ~1° (asymmetric/dissociated nystagmus).
- **Quality:** per-window valid-frame fraction + a session `reliable` flag; degrees require the
  eye-model lock (else falls back to relative pixel units, clearly labeled).

Honest limits surfaced on results: 30 fps → only ~1.5–12 Hz; amplitude limited by pupil/eye-model
noise; absolute degrees carry rig-bias uncertainty — **relative change over time** (same rig) is the
trustworthy signal.

## Build stages
- **A — analysis core: DONE.** `pupilAxisToDeg`, `analyzeEyeWindow`, `analyzeNystagmusSession` in
  `src/analysis.js`; test `dev/nystagmus.test.mjs`. Also fixed the autocorrelation octave/harmonic
  bug (was halving frequency for non-integer-period signals).
- **B — recorder mode** (`src/nystagmusTracker.js`, like `explorer.js`/`accuracycheck.js`): runs the
  5-position protocol, segments per-eye `frame.ir.{left,right}` (cx,cy,conf) by position, captures
  each eye's eyeball radius from the eye-model, calls `analyzeNystagmusSession` on finish.
- **C — storage + clear logs:** append each session to `profile.nystagmusLog` (date + result + quality)
  via `saveProfile` (no DB migration). A "Clear logs" control (confirm-gated).
- **D — UI:** the run screen (engaging dot + position progress), a results screen (per-eye/per-position
  table + conjugacy + the share-with-your-doctor framing), and a **day-by-day trend view**
  (each eye's amplitude/frequency over sessions, with the null direction).
- **E — wiring:** `main.js` controller + Dashboard button + `config.js` params (positions, durations,
  thresholds: `ampThreshDeg`, `dissocAmpDeg`, freq range).

## Accuracy notes
- Use the higher-resolution IR camera (asymmetric route) — a sharper pupil = finer angle.
- Keep rig, distance, and lighting consistent between sessions so day-to-day amplitude is comparable.
- Record quality with every session; down-weight/flag low-quality readings in the trend.
