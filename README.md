# 👁️ EyeScore Games

A **fully-local, privacy-first** webcam eye-tracking app for practicing and
tracking occupational-therapy / vision-therapy eye exercises — built for a child
to use at home. It watches the eyes through the webcam, draws the tracking
points/lines/pupils live, estimates where they're looking on screen, scores each
exercise into an **Optic Score**, and charts progress over time on a local
leaderboard.

> **Everything runs on this device.** Face/eye detection happens in your browser
> with on-device machine learning. Webcam frames are analysed and immediately
> discarded — never recorded, never uploaded. There is **no server, no account,
> no analytics**.

**Highlights**
- **7 vision-therapy exercises** (smooth pursuit, saccades, 4-square, pencil pushups) scored 0–100 against fixed clinical anchors
- **Personal gaze calibration** — 4×4 grid + head-freedom + head-rotation passes feeding a leave-one-out-tuned ridge model, validated in degrees
- **Optional head-mounted IR mode** — per-eye pupil tracking with a **nystagmus tracker** (per-eye oscillation metrics, 3D replay, long-term trend log). ⚠️ Needs extra hardware: a 3D-printed dual-IR headset + 2 IR cameras + your RGB webcam — see the bill of materials below
- **100% local & auditable** — no build step, one third-party dependency (hash-pinned + malware-scanned by the included vendoring scripts), fully-offline mode
- **Standalone Node unit tests** for all the pure math — no framework, no dev dependencies

---

## Quick start (Windows)

Webcams only work in a "secure context", which `http://localhost` satisfies, so
the app is served by a tiny built-in local web server (no dependencies):

```powershell
# from the project folder
powershell -ExecutionPolicy Bypass -File .\serve.ps1
```

Then open **http://localhost:8080** in **Chrome** or **Edge** and click *Allow*
when asked for the camera.

That's it — **the default mode needs nothing but a regular webcam.** (The
optional IR mode / nystagmus tracker needs a DIY headset — bill of materials in
its section below.) The first run downloads the ~4 MB face model once from
Google's official CDN; after that everything is local. To make it **fully offline with
zero network calls**, run the vendoring step below.

---

## 🔒 Privacy & supply-chain security

This was a hard requirement, so the architecture is built around it.

**One dependency, and it's audited.** The only third-party runtime code is
Google's official **`@mediapipe/tasks-vision`** (Apache-2.0, published by the
Google AI Edge team, **zero transitive npm dependencies**, no known CVEs).
*Everything else* — the gaze math, calibration, exercises, scoring, storage and
UI — is hand-written in this repo, so there is almost no supply-chain surface to
attack.

**Verify it yourself before trusting it.** Two PowerShell scripts handle this:

```powershell
# 1) Download the pinned library + model from their official origins,
#    hash every file, AND run a Microsoft Defender malware scan.
#    Also flips the app into fully-offline mode + tightens the CSP.
powershell -ExecutionPolicy Bypass -File .\vendor-deps.ps1

# 2) Re-verify the files are byte-for-byte unchanged + re-scan (use anytime / in CI)
powershell -ExecutionPolicy Bypass -File .\verify-deps.ps1
```

`vendor-deps.ps1` writes `vendor/mediapipe/checksums.json` with a SHA-256 of
every file. You can also confirm the package independently against the npm
registry:

```powershell
npm view @mediapipe/tasks-vision@0.10.35 dist.integrity
```

**After vendoring**, the app loads the library + model only from its own origin,
and a strict Content-Security-Policy (`connect-src 'self'`) makes any outbound
request impossible — open DevTools ▸ Network and confirm zero calls leave your
machine. ⚠️ Only ever use the package named **exactly** `@mediapipe/tasks-vision`
— typosquats with similar names are not from Google.

---

## How to use it

1. **Create a profile** for your child (just a name and an avatar — no personal
   details are collected).
2. **Calibrate**. **Full calibrate** (a few minutes): a **4×4 grid** stays on screen the whole time;
   the active dot **blinks 3×** to grab the eye, then waits until your eyes have
   **stopped moving** before locking in, and a translucent **haze shows where it
   thinks you're looking** so you can see the tracking working. The app fits a
   personal gaze model (with leave-one-out tuning) and reports accuracy in
   degrees — aim for **under 2.5°**. A short **head-freedom step** (keep looking at
   the dot while slowly moving your head) teaches it to tolerate head turns while
   you play. A final **head-rotation grid** pass (fixate each dot while slowly
   rotating your head) makes the fit robust across poses. With an imported prior,
   **⚡ Quick calibrate** (5 points, no head passes) takes well under a minute —
   built so a young child can skip the long flow.
   - **📐 Screen size & distance** (Dashboard) — enter your monitor's diagonal and
     viewing distance so the degree readout and exercise sizing are *real* instead
     of an assumed 96 DPI / 55 cm.
   - **🎯 Accuracy check** (Dashboard) — measures the live offset in degrees at
     several points and shows whether it's a *constant* offset (one-click
     **Re-center** cancels it) or *varies* across the screen (recalibrate).
3. **Play exercises.** Pick a difficulty (Easy / Standard / Challenge) and an
   exercise. Keep the head still inside the on-screen guide; the app pauses and
   says "re-center" if the head drifts.
4. **See the score.** Each run produces an **Optic Score (0–100)** with a
   breakdown of the underlying eye-movement metrics.
5. **Track progress** on the Progress screen: personal bests, recent runs, and a
   robust trend line per exercise.

### The 7 exercises
| Exercise | What it trains |
|---|---|
| Horizontal / Vertical / Diagonal **Smooth Pursuit** | Smooth, fluid eye tracking of a gliding target |
| Horizontal / Vertical **Saccades** | Fast, accurate jumps between two targets |
| **4-Square Saccades** | Large saccades + reading the symbol in the lit corner (Hart-chart style) |
| **Pencil Pushups** | Convergence / near-point training (coached + measured) |

### 🔬 Vision Explorer (experimental prototype)
A separate, clearly-labelled **exploratory** mode (Dashboard → Vision Explorer). It
is **not a medical test**: it stares at a central cross, flashes a star in 8
peripheral directions to see which the child spots quickly, which need a **head
turn**, and which are **missed** (a screen confrontation-field analog); records a
**face/eye structure** readout (head-movement range, inter-pupil distance,
eyelid-openness asymmetry); and runs a short steady-fixation **nystagmus** screen
(horizontal & vertical oscillation). Results are flagged "worth discussing with an
eye-care professional" — never presented as a diagnosis, and bounded by what a
~30 fps webcam can actually see.

### Optional: head-mounted IR camera mode & Nystagmus tracker

> **⚠️ Extra hardware required.** IR mode — and the 🩺 Nystagmus tracker, which
> only runs in IR mode — does **not** work with a webcam alone. It needs **all
> three at once**: the headset, **two** IR eye cameras, **and** your regular RGB
> webcam (which stays on the monitor for head pose).
>
> **Bill of materials**
>
> | Part | Notes |
> |---|---|
> | **3D-printed dual-IR-camera headset** | a modified [Pupil Labs](https://pupil-labs.com/) frame design |
> | **2× USB IR eye cameras** | inexpensive GC0308-based 320×240 modules (one per eye) |
> | **2× USB cable extensions** | the camera leads are short |
> | **Hot glue** | mounts the cameras to the frame |
> | **RGB webcam** | the one you already have — head pose + blink detection |

Besides the default RGB-webcam mode, the app supports this experimental
head-mounted rig of per-eye IR cameras (Dashboard → 📷 IR cameras) with its own
pupil-tracking pipeline; `dev/camera-spike.html` is the standalone tool for
aiming and exposure-tuning the cameras once assembled. The IR pupil detector is a
from-scratch JavaScript port of **Jason Orlosky's EyeTracker** algorithm (see
Acknowledgments). IR mode unlocks the 🩺 **Nystagmus tracker**: a standalone session
(fixation sprite at 5 gaze positions) that measures each eye's own oscillation —
independent of screen-gaze calibration — and logs it over time, with a 3D replay
and a trend view. Like everything here it is a screening/tracking aid to discuss
with a care team, not a diagnosis. The dashboard also has diagnostic tools
(🔬 Live tracking, 🧊 3D Gaze Studio, 🧪 Pose trainer) and a prior workflow: an
adult records a thorough calibration (🎯 Eye training), builds a prior with
`dev/buildPrior.mjs`, and 🧠 Import prior lets a child's ⚡ Quick calibrate
reuse it.

> **Pencil Pushups note:** a flat screen can't create real binocular convergence
> demand, so this exercise **coaches a *physical* pencil pushup** and measures
> the eyes converging through the webcam (inter-pupil distance). It's one
> component of vision therapy, not a cure on its own.

---

## How scoring works

For every frame the app logs `{ gaze, target, pupils, time }`. After a run it:

1. **Preprocesses** — drops blink/low-confidence frames, resamples to a uniform
   60 Hz grid (splitting at tracking gaps), and converts pixels to **degrees of
   visual angle** so scores are comparable across screens and seating distances.
2. **Computes clinical metrics** per exercise — e.g. smooth-pursuit *gain*, RMS
   tracking error, gaze-vs-target lag, catch-up saccades; saccade *latency*,
   amplitude accuracy, on-target %, corrective saccades; four-square reaction
   time + correct-corner %; convergence near-point (NPC) estimate.
3. **Normalizes** each metric to a 0–100 subscore against **fixed clinical
   anchors** (not per-session min/max), with reliability shrinkage so noisy short
   runs can't inflate the score and the *same performance always yields the same
   score over time*.
4. **Combines** the subscores into the per-exercise **Optic Score**.

Because webcam gaze is at best ~2–3° accurate — and in practice, with a moving
child, often several degrees worse — scoring deliberately relies on
**relative/dynamic** signals (velocity, timing, direction, gain) that survive a
constant offset — not pixel-perfect hit detection.

---

## ⚠️ Safety & medical disclaimer

- **Not a medical device.** This is a training and progress-tracking aid, not a
  diagnosis. Work with an eye-care professional or occupational therapist.
- **Breaks:** follow the 20-20-20 rule (every ~20 min, look ~20 ft away for ~20
  s). The app nudges you. Keep sessions to ~10–20 min for younger children.
- **Stop** if your child reports eye pain, a headache, persistent double vision,
  or dizziness.
- **Photosensitivity:** nothing in the app flashes faster than 3×/second (WCAG
  2.3.1); animations use smooth fades, not strobes.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Camera prompt never appears / "Camera unavailable" | Make sure you opened **http://localhost:8080** (not the file directly). Allow the camera in the address-bar icon. |
| "No face — center yourself" | Improve front lighting, face the camera, remove strongly reflective glasses. |
| Scores say "low tracking" | Sit still, even front lighting, recalibrate. |
| Tracking feels offset | Recalibrate; keep head position + lighting the same as during calibration. |
| Want it fully offline | Run `vendor-deps.ps1`. |

---

## Project structure

```
index.html            app shell + Content-Security-Policy
styles.css            theme
serve.ps1             zero-dependency local web server (secure context for the webcam)
vendor-deps.ps1       download + hash + Defender-scan + vendor MediaPipe offline
verify-deps.ps1       re-verify hashes + re-scan (tamper detection / CI)
src/
  config.js           all tunables: landmark indices, thresholds, scoring anchors
  geometry.js         pixel <-> degrees-of-visual-angle conversions
  filters.js          1-Euro / EMA / velocity helpers
  gaze.js             ridge-regression gaze model + hand-rolled linear solver
  tracking.js         webcam + MediaPipe FaceLandmarker + eye-feature extraction
  overlay.js          canvas drawing (pupils, iris rings, gaze dot, targets, lines)
  calibration.js      calibration passes (grid, head-freedom, head-rotation) + fit + validation
  accuracycheck.js    live accuracy measurement + one-click re-center
  scoring.js          metrics + normalization + Optic Score
  analysis.js         Vision Explorer + nystagmus analysis (field map, oscillation metrics)
  explorer.js         Vision Explorer flow
  leaderboard.js      personal bests, trends (Theil-Sen), streaks
  db.js               IndexedDB persistence (local only)
  ui.js               menu/results/progress screens
  main.js             controller: wires it all together
  exercises/          base + smoothPursuit, saccades, fourSquare, pencilPushups
  cameraSetup.js, irTracking.js, irPupil.js, glint.js, ellipseFit.js,
  occlusion.js, fusion.js                 optional head-mounted IR-camera pipeline
  nystagmusTracker.js, nystagmus3d.js     nystagmus session metrics + 3D replay (IR mode)
  gazeGeometry.js, gazeStabilizer.js      gaze math + on-screen gaze stabilization
  gazeStudio.js, liveTracking.js          diagnostic views (3D Gaze Studio, live tracking)
  trainingRecorder.js                     follow-the-dot recorder (labeled data for buildPrior)
dev/                  standalone Node unit tests + dataset tools + HTML spikes (camera-spike, theme-poc)
docs/                 design specs (nystagmus tracker, calibration phases, accessibility plan)
vendor/mediapipe/     (created by vendor-deps.ps1) offline library + model + checksums.json
```

## Accuracy & head movement
EyeScore uses **MediaPipe's real 3D head-pose matrix** (rotation + distance), not
just 2D guesses, so the gaze model can correct for head turns *and* leaning in/out
— important because kids don't hold still. The calibration's **head-freedom step**
(look at the dot while moving your head and leaning) is what teaches this; do it
properly for the best results. (Upgrading invalidates older calibrations, so
you'll be asked to recalibrate once.)

**Honest ceiling:** even so, a webcam tops out around **~2°** under ideal, still,
adult conditions; our own measured sessions typically land at **several degrees**
(use 🎯 Accuracy check to see your real number) — the
iris is only a few pixels and there's no true depth. "Perfect" eye-to-screen
mapping isn't possible from any webcam (this is true of every free tool we
evaluated). The genuine next step up in the *free* tier is
**[WebEyeTrack](https://github.com/RedForestAI/WebEyeTrack)** (MIT) — it adds a
small learned gaze CNN + few-shot personalization on top of MediaPipe. It's a real
new dependency (extra model weights to vendor + virus-scan) and a larger
integration, so it has **not** been integrated — noted here as the most promising
free upgrade path if webcam accuracy ever becomes the limiter. Beyond
free, a ~$200 IR eye tracker (Tobii) reaches ~0.5°.

## Tests

The pure math/logic (gaze model, calibration trimming, scoring, nystagmus metrics,
IR pupil fitting, …) has standalone Node unit tests in `dev/` — no framework,
no dependencies. Each prints PASS/FAIL lines and exits non-zero on failure:

```powershell
node dev/gaze.test.mjs                                             # one test
Get-ChildItem dev/*.test.mjs | ForEach-Object { node $_.FullName } # all tests
```

## Acknowledgments & prior art

This project stands on generous open work:

- **[JEOresearch/EyeTracker](https://github.com/JEOresearch/EyeTracker)** (Jason
  Orlosky, MIT) — the IR dark-pupil detector in `src/irPupil.js` is a
  dependency-free JavaScript **port of this project's detection algorithm**
  (darkest-region seed → adaptive multi-threshold → ellipse fit), and its 3D
  tracker ([`Orlosky3DEyeTrackerStereo.py`](https://github.com/JEOresearch/EyeTracker/blob/main/3DTracker/Orlosky3DEyeTrackerStereo.py))
  is the reference for our 3D eye-model: estimating the eyeball center from
  pupil-ellipse minor-axis rays, and the converge-then-affix ("fix the eye
  sphere") workflow. Algorithm only — no code from that repo is bundled or
  executed here.
- **[Pupil Labs](https://pupil-labs.com/)** — the head-mounted IR rig is a
  **modified Pupil Labs headset design**, re-cameraed with generic IR eye
  cameras. Their pioneering open eye-tracking work is what makes a DIY rig like
  this practical.
- **[MediaPipe](https://github.com/google-ai-edge/mediapipe)** (Google,
  Apache-2.0) — face landmarks + 3D head pose; the app's single third-party
  runtime dependency (see Privacy above).
- **1-€ filter** (Casiez, Roussel & Vogel, CHI 2012) — the gaze/pupil smoothing
  in `src/filters.js`.
- **Halíř & Flusser (1998)** — the numerically-stable direct least-squares
  ellipse fit in `src/ellipseFit.js`.
- **Paul Tol's colorblind-safe palette** — status colors in the diagnostic and
  nystagmus UI.

## License

MIT for the code in this repo (see `LICENSE`). The MediaPipe library + model are
**not** bundled — `vendor-deps.ps1` downloads them from Google's official origins
under their own Apache-2.0 license. The referenced projects above remain under
their own licenses.

## Tech notes
- Vanilla ES modules, **no build step** — just serve the folder.
- Best in a recent Chromium browser (Chrome/Edge) with WebGL (used by MediaPipe).
- Data lives in IndexedDB (`eyescoreDB`) on this device; the Privacy screen has a
  one-click "delete everything".
