/**
 * ui.js — DOM rendering for the menu screens + small components. The live game
 * and webcam overlays are canvas-based and driven by main.js; everything here is
 * the surrounding chrome (home, dashboard, exercise picker, results, progress,
 * privacy). No framework — a tiny `h()` hyperscript helper keeps it readable.
 */

import { SCORE_BANDS, EXERCISES, SCORING } from './config.js';
import { MENU } from './exercises/index.js';

export function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return e;
}

export function mount(node) {
  const app = document.getElementById('app');
  app.replaceChildren(node);
  app.scrollTop = 0;
}

export function bandFor(optic) {
  if (optic == null) return { label: 'Not scored', kid: '—' };
  return SCORE_BANDS.find((b) => optic >= b.min) || SCORE_BANDS[SCORE_BANDS.length - 1];
}

export function stars(optic) {
  if (optic == null) return '';
  const n = Math.round(optic / 20);
  return '⭐'.repeat(n) + '☆'.repeat(5 - n);
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// ---------------------------------------------------------------------------
// Home / profile select
// ---------------------------------------------------------------------------
const AVATARS = ['🦊', '🐼', '🐯', '🦁', '🐸', '🐙', '🦄', '🐢', '🐝', '🦉', '🐶', '🐱'];

export function screenHome(profiles, handlers) {
  let chosenAvatar = AVATARS[0];

  const avatarRow = h('div', { class: 'avatar-row' },
    AVATARS.map((a) =>
      h('button', {
        class: 'avatar-pick' + (a === chosenAvatar ? ' selected' : ''),
        onClick: (e) => {
          chosenAvatar = a;
          [...avatarRow.children].forEach((c) => c.classList.remove('selected'));
          e.currentTarget.classList.add('selected');
        },
      }, a)
    )
  );

  const nameInput = h('input', { class: 'text-input', type: 'text', placeholder: "Child's name or nickname", maxlength: '24' });

  const createBtn = h('button', {
    class: 'btn primary',
    onClick: () => {
      const name = nameInput.value.trim();
      if (!name) {
        nameInput.focus();
        nameInput.classList.add('shake');
        setTimeout(() => nameInput.classList.remove('shake'), 500);
        return;
      }
      handlers.create({ displayName: name, avatar: chosenAvatar });
    },
  }, 'Create profile');

  return h('div', { class: 'screen home' },
    h('div', { class: 'hero' },
      h('h1', {}, '👁️ EyeScore Games'),
      h('p', { class: 'tagline' }, 'Vision-therapy eye exercises with webcam tracking — '),
      h('p', { class: 'privacy-pill' }, '🔒 100% on-device · no account · nothing uploaded'),
    ),
    profiles.length
      ? h('div', { class: 'card' },
          h('h2', {}, 'Who is training today?'),
          h('div', { class: 'profile-grid' },
            profiles.map((p) =>
              h('button', { class: 'profile-card', onClick: () => handlers.select(p) },
                h('span', { class: 'profile-avatar' }, p.avatar || '🙂'),
                h('span', { class: 'profile-name' }, p.displayName),
                h('span', { class: 'profile-sub' }, `${p.aggregates?.overall?.sessionCount || 0} sessions`),
              )
            )
          )
        )
      : null,
    h('div', { class: 'card' },
      h('h2', {}, profiles.length ? 'Add another profile' : 'Create your first profile'),
      h('label', { class: 'field-label' }, 'Pick an avatar'),
      avatarRow,
      h('label', { class: 'field-label' }, 'Name'),
      nameInput,
      createBtn,
    ),
    h('button', { class: 'link-btn', onClick: handlers.privacy }, 'Privacy & how this works'),
  );
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
export function screenDashboard(profile, status, handlers) {
  const o = profile.aggregates?.overall || {};
  const cal = profile.calibration || {};
  const calibrated = status.calibrated;
  const calNote = calibrated
    ? `Calibrated ${cal.lastCalibratedAt ? fmtDate(cal.lastCalibratedAt) : ''} · accuracy ~${cal.validationErrorDeg != null ? cal.validationErrorDeg.toFixed(1) : '?'}°`
    : 'Not calibrated yet — needed before exercises can be scored.';

  return h('div', { class: 'screen dashboard' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.switchProfile }, '← Switch profile'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'link-btn', onClick: handlers.privacy }, 'Privacy & Data'),
      h('button', { class: 'link-btn', onClick: handlers.dev }, '🛠 Dev'),
    ),
    h('div', { class: 'card greet' },
      h('span', { class: 'greet-avatar' }, profile.avatar || '🙂'),
      h('div', {},
        h('h1', {}, `Hi, ${profile.displayName}!`),
        h('p', { class: 'muted' },
          `🔥 ${o.streakDays || 0}-day streak · Best score ${o.bestSessionOptic ?? '—'} · ${o.sessionCount || 0} sessions`),
      ),
    ),
    h('div', { class: 'card cal-status ' + (calibrated ? 'ok' : 'warn') },
      h('span', { class: 'cal-icon' }, calibrated ? '🎯' : '⚠️'),
      h('div', {}, h('strong', {}, 'Eye-tracking calibration'), h('p', { class: 'muted' }, calNote)),
      h('div', { class: 'cal-actions' },
        status.hasPrior
          ? h('button', { class: 'btn ' + (calibrated ? 'ghost' : 'primary'), onClick: handlers.quickCalibrate }, '⚡ Quick calibrate')
          : null,
        h('button', { class: 'btn ' + (!calibrated && !status.hasPrior ? 'primary' : 'ghost'), onClick: handlers.calibrate },
          calibrated ? 'Recalibrate' : 'Full calibrate'),
      ),
    ),
    h('div', { class: 'inline-actions' },
      h('button', { class: 'link-btn', onClick: handlers.accuracy }, '🎯 Accuracy check'),
      h('button', { class: 'link-btn', onClick: handlers.displaySetup }, '📐 Screen size & distance'),
      h('button', { class: 'link-btn', onClick: handlers.cameras }, '📷 IR cameras'),
      h('button', { class: 'link-btn', onClick: handlers.liveTracking }, '🔬 Live tracking'),
      h('button', { class: 'link-btn', onClick: handlers.gazeStudio }, '🧊 3D Gaze Studio'),
      h('button', { class: 'link-btn', onClick: handlers.nystagmus }, '🩺 Nystagmus tracker'),
      h('button', { class: 'link-btn', onClick: handlers.poseTrainer }, '🧪 Pose trainer'),
      h('button', { class: 'link-btn', onClick: handlers.training }, '🎯 Eye training (record)'),
      h('label', { class: 'link-btn', style: 'cursor:pointer' }, '🧠 Import prior',
        h('input', {
          type: 'file', accept: 'application/json', style: 'display:none',
          onChange: (e) => { const f = e.target.files && e.target.files[0]; if (f) handlers.importPrior(f); },
        })),
    ),
    h('div', { class: 'big-actions' },
      h('button', { class: 'big-btn play' + (calibrated ? '' : ' disabled'), onClick: () => calibrated && handlers.play() },
        h('span', { class: 'big-emoji' }, '🎮'),
        h('span', {}, 'Play exercises'),
        !calibrated ? h('span', { class: 'big-sub' }, 'Calibrate first') : null,
      ),
      h('button', { class: 'big-btn', onClick: handlers.progress },
        h('span', { class: 'big-emoji' }, '📈'),
        h('span', {}, 'Progress & scores'),
      ),
      h('button', { class: 'big-btn explorer' + (calibrated ? '' : ' disabled'), onClick: () => calibrated && handlers.explorer() },
        h('span', { class: 'big-emoji' }, '🔬'),
        h('span', {}, 'Vision Explorer'),
        h('span', { class: 'big-sub' }, calibrated ? 'Experimental' : 'Calibrate first'),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Dev mode — the ordered export-testing sequence + a full data wipe. Reached via
// the top-right 🛠 Dev button on the dashboard. Each numbered step launches an
// existing flow; completed steps show a ✓ when you return here.
// ---------------------------------------------------------------------------
export function screenDev(info, handlers) {
  const modeUp = (info.mode || 'rgb').toUpperCase();
  const ds = info.datasetInfo;

  // One row of the sequence: a status pip, a label + hint, and its action button.
  const step = (n, title, sub, done, btnLabel, onClick, enabled = true) =>
    h('div', { class: 'dev-step' + (done ? ' done' : '') },
      h('span', { class: 'dev-step-n' }, done ? '✓' : String(n)),
      h('div', { class: 'dev-step-body' },
        h('div', { class: 'dev-step-title' }, title),
        sub ? h('div', { class: 'muted dev-step-sub' }, sub) : null,
      ),
      h('button', {
        class: 'btn ' + (!enabled ? 'disabled' : done ? 'ghost' : 'primary'),
        disabled: !enabled,
        onClick: enabled ? onClick : null,
      }, btnLabel),
    );

  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '🛠 Dev mode'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Export-testing sequence'),
      h('p', { class: 'muted' },
        'Run these in order to produce clean exports. Come back here (🛠 Dev) after each step — '
        + 'finished steps show a ✓. Send me the downloaded JSON files and I analyse them in order with '
        + 'dev/analyze-dataset.mjs (per-pass accuracy breakdown) and dev/buildPrior.mjs (build a prior).'),
      step(1, '📐 Screen size & distance', 'Real monitor diagonal + viewing distance — required, or every degree readout is wrong.',
        info.hasGeom, info.hasGeom ? 'Edit' : 'Set', handlers.displaySetup),
      step(2, '📷 IR cameras & tracking mode', `Assign Left / Right / Face and choose the mode. Current: ${modeUp}.`,
        info.hasCameras, info.hasCameras ? 'Edit' : 'Set up', handlers.cameras),
      step(3, `🎯 Full calibrate (${modeUp})`, 'Grid + head-freedom + rotgrid, and the median neutral (IR). Aim under 2.5°.',
        info.calibrated, info.calibrated ? 'Recalibrate' : 'Calibrate', handlers.calibrate),
      step(4, '⬇ Export calibration dataset',
        ds ? `Ready: ${ds.rows} rows · ${ds.mode.toUpperCase()} · ${ds.source}` : 'Calibrate (or record training) first to produce a dataset.',
        false, 'Export', handlers.exportDataset, info.hasDataset),
      step(5, '🎯 Eye training — dense recording (optional)',
        'Continuous follow-the-dot → far more labeled rows than a 16-point grid. Export from its results screen.',
        false, 'Record', handlers.training, info.mode === 'rgb' || info.hasCameras),
      step(6, '🩺 Nystagmus session (optional)',
        info.mode === 'ir' ? 'Five-position per-eye oscillation measurement.' : 'Switch to IR mode (step 2) to enable.',
        false, 'Run', handlers.nystagmus, info.mode === 'ir'),
      step(7, '⬇ Export nystagmus session',
        info.hasNystagmus ? 'Last session ready to export.' : 'Run a nystagmus session first.',
        false, 'Export', handlers.exportNystagmus, info.hasNystagmus),
    ),
    h('div', { class: 'card danger' },
      h('h2', {}, 'Danger zone'),
      h('p', { class: 'muted' },
        'Erase everything on this device — all profiles, calibrations, scores, nystagmus logs and imported priors. '
        + 'Use this to start a clean test run. Cannot be undone.'),
      h('button', { class: 'btn danger', onClick: handlers.clearData }, '🗑️ Clear all logged data'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Exercise picker
// ---------------------------------------------------------------------------
export function screenPicker(state, handlers) {
  let difficulty = state.difficulty || 'standard';
  const diffRow = h('div', { class: 'seg' },
    ['easy', 'standard', 'challenge'].map((d) =>
      h('button', {
        class: 'seg-btn' + (d === difficulty ? ' active' : ''),
        onClick: (e) => {
          difficulty = d;
          handlers.setDifficulty(d);
          [...diffRow.children].forEach((c) => c.classList.remove('active'));
          e.currentTarget.classList.add('active');
        },
      }, d[0].toUpperCase() + d.slice(1))
    )
  );

  return h('div', { class: 'screen picker' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, 'Choose an exercise'),
    ),
    h('div', { class: 'card' },
      h('label', { class: 'field-label' }, 'Difficulty'),
      diffRow,
    ),
    h('div', { class: 'exercise-grid' },
      MENU.map((m) =>
        h('button', { class: 'exercise-card', onClick: () => handlers.start(m, difficulty) },
          h('span', { class: 'ex-icon' }, m.icon),
          h('span', { class: 'ex-label' }, m.label),
          h('span', { class: 'ex-blurb' }, m.blurb),
        )
      )
    ),
    h('p', { class: 'muted center' }, '✏️ Pencil Pushups needs a real pencil or sticker held in your hand.'),
  );
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------
export function screenResults(payload, handlers) {
  const { item, result, isPb, prevBest } = payload;
  const optic = result.opticExercise;
  const band = bandFor(optic);
  const lowQuality = result.quality.qualityFlag !== 'ok' || optic == null;

  const metricRows = Object.entries(result.metrics).map(([key, m]) => {
    const cfg = SCORING.metrics[key] || {};
    const val = m.rawValue == null ? '—' : `${m.rawValue}${cfg.unit ? ' ' + cfg.unit : ''}`;
    return h('div', { class: 'metric-row' },
      h('span', { class: 'metric-name' }, prettyMetric(key)),
      h('span', { class: 'metric-val' }, val),
      h('div', { class: 'metric-bar' },
        h('div', {
          class: 'metric-fill' + (m.subscore == null ? ' muted' : ''),
          style: `width:${m.subscore ?? 0}%`,
        }),
      ),
      h('span', { class: 'metric-score' }, m.subscore == null ? '–' : m.subscore),
    );
  });

  return h('div', { class: 'screen results' },
    h('div', { class: 'score-hero ' + band.label.toLowerCase().replace(/\s/g, '-') },
      h('div', { class: 'score-emoji' }, item.icon),
      h('h1', {}, item.label),
      h('div', { class: 'optic-number' }, optic == null ? '—' : optic),
      h('div', { class: 'optic-label' }, 'Optic Score'),
      h('div', { class: 'stars' }, stars(optic)),
      h('div', { class: 'band' }, band.kid),
      isPb && optic != null ? h('div', { class: 'pb-badge' }, '🏆 New personal best!') : null,
      prevBest != null && !isPb ? h('div', { class: 'muted' }, `Best: ${prevBest}`) : null,
    ),
    lowQuality
      ? h('div', { class: 'notice warn' },
          '⚠️ Tracking quality was low this run, so the score may be unreliable. Try better lighting, sit still, and recalibrate if needed.')
      : null,
    h('div', { class: 'card' },
      h('h2', {}, 'Breakdown'),
      h('p', { class: 'muted' }, `Confidence ${Math.round((result.confidence || 0) * 100)}% · tracked ${Math.round((result.quality.validRatio || 0) * 100)}% of frames`),
      h('div', { class: 'metric-list' }, metricRows),
    ),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onClick: () => handlers.again(item) }, 'Play again'),
      h('button', { class: 'btn', onClick: handlers.pickAnother }, 'Another exercise'),
      h('button', { class: 'btn ghost', onClick: handlers.progress }, 'Progress'),
      h('button', { class: 'btn ghost', onClick: handlers.done }, 'Done'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Progress / leaderboard
// ---------------------------------------------------------------------------
export function screenProgress(profile, boards, handlers) {
  return h('div', { class: 'screen progress' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, `${profile.avatar || ''} ${profile.displayName} — Progress`),
    ),
    h('div', { class: 'board-grid' },
      boards.map((b) =>
        h('div', { class: 'card board' },
          h('div', { class: 'board-head' },
            h('span', { class: 'board-icon' }, b.icon || '👁️'),
            h('span', { class: 'board-label' }, b.label),
            b.count ? h('span', { class: 'trend ' + b.trendArrow }, arrowFor(b.trendArrow)) : null,
          ),
          b.count
            ? h('div', {},
                h('div', { class: 'board-stats' },
                  stat('Best', b.personalBest),
                  stat('Baseline', b.rollingBaseline),
                  stat('Last', b.lastOptic),
                ),
                sparkline(b.series),
                h('div', { class: 'runs' },
                  b.recent.map((r) =>
                    h('div', { class: 'run' + (r.quality !== 'ok' ? ' low' : '') },
                      h('span', { class: 'run-score' }, r.optic ?? '—'),
                      h('span', { class: 'run-date' }, fmtDate(r.startedAt)),
                      r.quality !== 'ok' ? h('span', { class: 'run-flag' }, '⚠️') : null,
                    )
                  )
                ),
              )
            : h('p', { class: 'muted' }, 'No runs yet — give it a try!'),
        )
      )
    ),
  );
}

// ---------------------------------------------------------------------------
// Screen size + viewing distance setup (makes degrees & exercise sizing real)
// ---------------------------------------------------------------------------
export function screenDisplaySetup(current, handlers) {
  const diagInput = h('input', { class: 'text-input', type: 'number', step: '0.1', min: '5', max: '120',
    placeholder: 'e.g. 15.6', value: current.diagonalIn != null ? String(current.diagonalIn) : '' });
  const autoCb = h('input', { type: 'checkbox', checked: current.autoDistance !== false });
  const distInput = h('input', { class: 'text-input', type: 'number', step: '1', min: '10', max: '200',
    placeholder: current.measuredCm != null ? `camera says ~${current.measuredCm}` : 'e.g. 55',
    value: current.distanceCm != null ? String(current.distanceCm) : '' });

  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '📐 Screen & distance'),
    ),
    h('div', { class: 'card' },
      h('p', {}, 'Tell EyeScore your real monitor SIZE (the camera can’t see that). The DISTANCE is now measured automatically from the camera’s head-tracking, so degrees and exercise sizing stay real even as your child leans in and out.'),
      h('p', { class: 'muted' }, `Detected resolution: ${current.detected || '—'}`),
      h('label', { class: 'field-label' }, 'Monitor diagonal (inches) — e.g. a 15.6" laptop, a 24" monitor'),
      diagInput,
      h('label', { class: 'cam-setup-mode' }, autoCb, ' 📷 Measure viewing distance automatically from the camera (recommended)'),
      current.measuredCm != null
        ? h('p', { class: 'muted' }, `The camera last measured ~${current.measuredCm} cm.`)
        : h('p', { class: 'muted' }, 'Distance will be measured the next time the camera runs (calibrate or play).'),
      h('label', { class: 'field-label' }, 'Distance (cm) — with auto ON: your real ruler-measured distance to fine-tune the camera (optional). With auto OFF: a fixed distance.'),
      distInput,
    ),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onClick: () => {
        const diagonalIn = parseFloat(diagInput.value);
        const distanceCm = parseFloat(distInput.value);
        const autoDistance = autoCb.checked;
        if (!(diagonalIn > 0)) { diagInput.classList.add('shake'); setTimeout(() => diagInput.classList.remove('shake'), 500); return; }
        if (!autoDistance && !(distanceCm > 0)) { distInput.classList.add('shake'); setTimeout(() => distInput.classList.remove('shake'), 500); return; }
        handlers.save({ diagonalIn, autoDistance, distanceCm: distanceCm > 0 ? distanceCm : null });
      } }, 'Save'),
      h('button', { class: 'btn ghost', onClick: handlers.back }, 'Cancel'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Accuracy check results
// ---------------------------------------------------------------------------
function errColor(deg) {
  return deg < 2 ? '#2fd27b' : deg < 5 ? '#ffb020' : '#ff5d6c';
}

function svgErrorPlot(result) {
  const ns = 'http://www.w3.org/2000/svg';
  const vw = result.viewport.w;
  const vh = result.viewport.h;
  const W = 240;
  const H = Math.round((W * vh) / vw);
  const sx = (px) => (px / vw) * W;
  const sy = (px) => (px / vw) * W;
  const mk = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
  const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, class: 'errplot' });
  svg.append(mk('rect', { x: 0, y: 0, width: W, height: H, fill: 'rgba(255,255,255,0.04)', stroke: 'rgba(255,255,255,0.12)' }));
  for (const p of result.points) {
    const tx = sx(p.target.x);
    const ty = sy(p.target.y);
    const ex = sx(p.target.x + p.err.x);
    const ey = sy(p.target.y + p.err.y);
    const col = errColor(p.errDeg);
    svg.append(mk('line', { x1: tx, y1: ty, x2: ex, y2: ey, stroke: col, 'stroke-width': 2 }));
    svg.append(mk('circle', { cx: tx, cy: ty, r: 3, fill: '#fff' }));
    svg.append(mk('circle', { cx: ex, cy: ey, r: 4, fill: col }));
  }
  return svg;
}

export function screenAccuracyResults(result, handlers) {
  if (!result || !result.ok) {
    return h('div', { class: 'screen' },
      h('div', { class: 'topbar' }, h('button', { class: 'link-btn', onClick: handlers.done }, '← Done'), h('h1', {}, '🎯 Accuracy check')),
      h('div', { class: 'notice warn' }, 'Couldn’t measure accuracy — tracking was too poor. Improve lighting, sit so your face fills the head box, and recalibrate.'),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', onClick: handlers.recalibrate }, 'Recalibrate'),
        h('button', { class: 'btn ghost', onClick: handlers.done }, 'Done'),
      ),
    );
  }
  const verdict = result.constant
    ? `Looks like a steady ~${result.meanErrDeg}° offset (often from head position). Re-centering can cancel most of it.`
    : `Error varies across the screen (average ${result.meanErrDeg}°, up to ${result.maxErrDeg}°). Recalibrating — and doing the head-movement step — will help more than re-centering.`;

  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' }, h('button', { class: 'link-btn', onClick: handlers.done }, '← Done'), h('h1', {}, '🎯 Accuracy check')),
    h('div', { class: 'card' },
      h('div', { class: 'compass-wrap' }, svgErrorPlot(result),
        h('div', { class: 'legend' }, legendItem('#2fd27b', '<2°'), legendItem('#ffb020', '2–5°'), legendItem('#ff5d6c', '>5°')),
      ),
      kv('Average offset', `${result.meanErrDeg}°`),
      kv('Largest offset', `${result.maxErrDeg}°`),
      kv('Varies across screen by', `${result.spreadDeg}°`),
      h('p', { class: result.constant ? 'muted' : 'notice warn' }, verdict),
      h('p', { class: 'muted' }, 'White dot = where you looked, colored dot = where it thought you looked.'),
    ),
    h('div', { class: 'btn-row' },
      result.constant ? h('button', { class: 'btn primary', onClick: handlers.recenter }, '✓ Re-center (cancel the offset)') : null,
      h('button', { class: 'btn' + (result.constant ? '' : ' primary'), onClick: handlers.recalibrate }, 'Recalibrate'),
      h('button', { class: 'btn ghost', onClick: handlers.again }, 'Re-check'),
      h('button', { class: 'btn ghost', onClick: handlers.done }, 'Done'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Vision Explorer (experimental)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Training recorder results
// ---------------------------------------------------------------------------
export function screenTrainingResults(stats, handlers) {
  const mean = stats.meanErrDeg != null ? `${stats.meanErrDeg}°` : '—';
  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.done }, '← Done'),
      h('h1', {}, '🎯 Eye training — recorded'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Recording summary'),
      h('div', { class: 'board-stats' },
        stat('Samples', stats.rows),
        stat('Mean error', mean),
        stat('On-target', `${stats.onTargetPct}%`),
        stat('Coverage', `${stats.coveragePct}%`),
      ),
      h('p', { class: 'muted' },
        'Each sample pairs your eye + head features with the dot’s known position (your ground-truth gaze). '
        + 'Export it and we can fit a smoother model from this dense data — far more than a 16-point calibration.'),
    ),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onClick: handlers.export }, '⬇ Export ML data'),
      h('button', { class: 'btn', onClick: handlers.again }, 'Record again'),
      h('button', { class: 'btn ghost', onClick: handlers.done }, 'Done'),
    ),
  );
}

export function screenExplorerIntro(handlers) {
  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '🔬 Vision Explorer'),
    ),
    h('div', { class: 'notice warn' },
      '⚠️ Experimental & exploratory — NOT a medical test or diagnosis. It looks for patterns (directions your child doesn’t glance toward, head-turning to see, or eye wobble) that may be worth mentioning to an eye-care professional.'),
    h('div', { class: 'card' },
      h('h2', {}, 'What happens'),
      h('p', {}, '1) Stare at the center +. A star pops up around the edges — glance at it when you spot it. We see which directions are quick, which need a head-turn, and which get missed.'),
      h('p', {}, '2) Then hold very still and keep staring at the + while we check for rhythmic eye wobble (nystagmus), horizontally and vertically.'),
      h('p', { class: 'muted' }, 'Best with good calibration, steady seating, and even lighting. Takes about a minute.'),
    ),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onClick: handlers.start }, 'Start'),
      h('button', { class: 'btn ghost', onClick: handlers.back }, 'Back'),
    ),
  );
}

function svgCompass(regions) {
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };
  const svg = mk('svg', { viewBox: '0 0 200 200', class: 'compass' });
  svg.append(mk('circle', { cx: 100, cy: 100, r: 72, fill: 'none', stroke: 'rgba(255,255,255,0.15)' }));
  svg.append(mk('line', { x1: 92, y1: 100, x2: 108, y2: 100, stroke: '#fff', 'stroke-width': 2 }));
  svg.append(mk('line', { x1: 100, y1: 92, x2: 100, y2: 108, stroke: '#fff', 'stroke-width': 2 }));
  const color = { ok: '#2fd27b', slow: '#ffb020', head: '#ff924d', missed: '#ff5d6c' };
  for (const r of regions) {
    const a = (r.angle * Math.PI) / 180;
    const x = 100 + 72 * Math.cos(a);
    const y = 100 + 72 * Math.sin(a);
    svg.append(mk('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 11, fill: color[r.status] || '#888' }));
    const t = mk('text', { x: x.toFixed(1), y: (y + 3.5).toFixed(1), 'text-anchor': 'middle', 'font-size': 8, fill: '#10122a', 'font-weight': 'bold' });
    t.textContent = r.dir;
    svg.append(t);
  }
  return svg;
}

const kv = (label, val, flag) =>
  h('div', { class: 'kv' + (flag ? ' flag' : '') }, h('span', {}, label), h('span', { class: 'kv-val' }, val));

export function screenExplorerResults(result, handlers) {
  const f = result.field;
  const fs = result.faceStats;
  const nh = result.nystagmus.horizontal;
  const nv = result.nystagmus.vertical;
  const flagged = f.regions.filter((r) => r.status !== 'ok');
  const oscillating = nh.isOscillating || nv.isOscillating;
  const nystVal = (n) => (n.freqHz != null ? `${n.freqHz} Hz · amp ${n.amplitude} · ${n.isOscillating ? '⚠ oscillation' : 'ok'}` : 'not enough data');

  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.done }, '← Done'),
      h('h1', {}, '🔬 Vision Explorer — results'),
    ),
    h('div', { class: 'notice warn' },
      '⚠️ Experimental screening, not a diagnosis. Webcam tracking is limited — share anything notable with an eye-care professional or OT rather than relying on this.'),
    h('div', { class: 'card' },
      h('h2', {}, 'Peripheral field & head movement'),
      h('div', { class: 'compass-wrap' },
        svgCompass(f.regions),
        h('div', { class: 'legend' },
          legendItem('#2fd27b', 'Quick (eyes)'),
          legendItem('#ffb020', 'Slow'),
          legendItem('#ff924d', 'Needed head turn'),
          legendItem('#ff5d6c', 'Missed'),
        ),
      ),
      h('p', {}, `${f.summary.detected}/${f.summary.total} directions spotted` + (f.summary.medianRtMs ? ` · median reaction ${f.summary.medianRtMs} ms` : '')),
      flagged.length
        ? h('p', { class: 'muted' }, 'Worth exploring: ' + flagged.map((r) => `${r.dir} (${r.status})`).join(', '))
        : h('p', { class: 'muted' }, 'No directions flagged — nice and even.'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Face & eye structure'),
      kv('Head-turn range (yaw)', String(fs.headYawRange)),
      kv('Head-tilt range (pitch)', String(fs.headPitchRange)),
      kv('Head-roll range', String(fs.headRollRange)),
      kv('Inter-pupil distance', `${fs.ipdMeanPx} px`),
      kv('Eye-openness asymmetry', `${fs.opennessAsymmetryPct} %`),
      h('p', { class: 'muted' }, `${fs.samples} frames analysed. Large head ranges can mean your child moved the head a lot to track — sometimes a sign of compensating for eye-movement effort.`),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Eye wobble (nystagmus) — experimental'),
      kv('Horizontal', nystVal(nh), nh.isOscillating),
      kv('Vertical', nystVal(nv), nv.isOscillating),
      oscillating
        ? h('p', { class: 'notice warn' }, '⚠️ A rhythmic oscillation was detected. This is a rough screen on a ~30 fps webcam — please have it checked by a professional.')
        : h('p', { class: 'muted' }, 'No clear oscillation detected (within webcam limits).'),
    ),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onClick: handlers.again }, 'Run again'),
      h('button', { class: 'btn ghost', onClick: handlers.done }, 'Done'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Nystagmus tracker (IR) — per-eye oscillation, logged over time.
// ---------------------------------------------------------------------------
export function screenNystagmusIntro(handlers) {
  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '🩺 Nystagmus tracker'),
    ),
    h('div', { class: 'notice warn' },
      '⚠️ A tracking aid to SHARE with your eye-care team — not a diagnosis or a clinical measurement. A ~30 fps camera has limits; use it to watch CHANGE over time, with a consistent setup.'),
    !handlers.isIr
      ? h('div', { class: 'card' },
          h('h2', {}, 'Needs the IR eye cameras'),
          h('p', {}, 'This measures each eye directly through the head-mounted IR cameras, so it only runs in IR mode. Set up the cameras and switch to IR first.'),
          h('div', { class: 'btn-row' },
            h('button', { class: 'btn primary', onClick: handlers.cameras }, '📷 Set up IR cameras'),
            h('button', { class: 'btn ghost', onClick: handlers.back }, 'Back'),
          ),
        )
      : h('div', {},
          h('div', { class: 'card' },
            h('h2', {}, 'What happens'),
            h('p', {}, 'Your child watches a butterfly 🦋 at five spots — center, up, down, left, right — about 5 seconds each. For each eye we measure the wobble (how fast = frequency, how big = angle), find the calmest direction, and compare the two eyes.'),
            h('p', { class: 'muted' }, 'No gaze calibration needed — it measures the eye itself. Keep the headset seated the same way and the lighting steady so readings compare over time. About 30 seconds.'),
          ),
          h('div', { class: 'btn-row' },
            h('button', { class: 'btn primary', onClick: handlers.start }, 'Start'),
            handlers.hasLog ? h('button', { class: 'btn', onClick: handlers.trend }, '📈 View log') : null,
            h('button', { class: 'btn ghost', onClick: handlers.back }, 'Back'),
          ),
        ),
  );
}

function nystUnit(result) {
  if (result && result.summary && typeof result.summary.degScale === 'boolean') return result.summary.degScale ? '°' : 'px';
  const p = result && result.positions && result.positions[0];
  return p && p.left && p.left.h && p.left.h.unit === 'deg' ? '°' : 'px';
}
function nystDominant(eye) {
  return (eye.h.amplitude || 0) >= (eye.v.amplitude || 0) ? { ...eye.h, axis: 'H' } : { ...eye.v, axis: 'V' };
}
function fmtNystAxis(a, unit) {
  if (!a) return '—';
  // Always show the swing VALUE (it's what's trended over time); add the frequency + the
  // ⚠ flag only when a genuine rhythm is detected. A small sub-flag rhythmic swing must
  // still be visible to the operator — don't blank it to '—'.
  const sw = `${a.amplitude}${unit}`;
  if (a.freqHz == null || !a.isOscillating) return a.amplitude > 0 ? `${a.axis} ${sw}` : '—';
  return `${a.axis} ${a.freqHz} Hz · ${sw} ⚠`;
}

export function screenNystagmusResults(result, handlers) {
  const unit = nystUnit(result);
  const unstableEyes = (result.summary && result.summary.unstableEyes) || [];
  const eyeSummary = (side, e) => {
    const unstable = unstableEyes.includes(side);
    return h('div', { class: 'card' },
      h('h2', {}, (side === 'left' ? 'Left eye' : 'Right eye') + (unstable ? ' ⚠ unstable detection' : '')),
      kv('Median frequency', e.medianFreqHz != null ? `${e.medianFreqHz} Hz` : '—'),
      kv('Max swing (top↔bottom)', `${e.maxAmplitude}${unit}${unstable ? ' (unreliable)' : ''}`),
      kv('Calmest direction (null)', e.nullPosition || '—'),
      kv('Oscillating at', e.oscillatingPositions.length ? e.oscillatingPositions.join(', ') : 'none detected'),
    );
  };
  const th = (t) => h('th', { style: 'padding:5px 9px;text-align:left;color:#c8cae6;border-bottom:1px solid rgba(255,255,255,0.2);' }, t);
  const td = (t, flag) => h('td', { style: `padding:5px 9px;border-bottom:1px solid rgba(255,255,255,0.08);${flag ? 'color:#ff924d;font-weight:600;' : ''}` }, t);
  const rows = result.positions.map((p) => h('tr', {},
    td(p.key),
    td(fmtNystAxis(nystDominant(p.left), unit)),
    td(fmtNystAxis(nystDominant(p.right), unit)),
    td(p.conjugacy.dissociated ? '⚠ differ' : '—', p.conjugacy.dissociated),
  ));
  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.done }, '← Done'),
      h('h1', {}, '🩺 Nystagmus — results'),
    ),
    h('div', { class: 'notice warn' },
      '⚠️ Screening / tracking aid — share with your eye-care team. Not a diagnosis.'
      + (result.degraded
          ? ` A camera fault interrupted this run (${result.degraded}) — the recording is INCOMPLETE; re-run before trusting these numbers.`
          : '')
      + (unstableEyes.length
          ? ` The ${unstableEyes.join(' & ')} ${unstableEyes.length > 1 ? 'cameras’' : 'camera’s'} pupil detection was UNSTABLE this run (jumpy tracking) — those numbers are not reliable. Check that camera’s focus / exposure / IR lighting and re-run.`
          : (result.summary.reliable ? '' : ' Tracking quality was low this run; treat the numbers cautiously.'))),
    h('div', { class: 'board-grid' },
      eyeSummary('left', result.perEye.left),
      eyeSummary('right', result.perEye.right),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'By gaze position'),
      h('table', { style: 'width:100%;border-collapse:collapse;font-size:14px;' },
        h('thead', {}, h('tr', {}, th('Position'), th('Left eye'), th('Right eye'), th('Eyes differ?'))),
        h('tbody', {}, rows),
      ),
      h('p', { class: 'muted' },
        `Quality: ${Math.round((result.summary.quality || 0) * 100)}% of frames tracked. `
        + (unit === 'px'
          ? 'Couldn’t set the degree scale (the eyes didn’t sweep enough between the dots) — swings are relative pixels, not degrees. Still useful for tracking change run-to-run with a consistent rig.'
          : 'Swings are the top-to-bottom eye movement in degrees.')),
    ),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onClick: handlers.again }, 'Run again'),
      h('button', { class: 'btn', onClick: handlers.replay }, '🧿 3D replay'),
      h('button', { class: 'btn', onClick: handlers.trend }, '📈 See trend'),
      h('button', { class: 'btn ghost', onClick: handlers.export }, '⬇ Export session'),
      h('button', { class: 'btn ghost', onClick: handlers.done }, 'Done'),
    ),
  );
}

// 3D eyeball replay screen. The <canvas id="nyst3d-canvas"> is driven by main's
// NystagmusReplay (WebGL2); controls call back into it. Self-contained inline styles so it
// doesn't depend on stylesheet classes that may not exist.
export function screenNystagmusReplay(session, handlers) {
  const result = session.result || {};
  const positions = result.positions || [];
  const summary = result.summary || {};
  const unit = nystUnit(result);
  const unstableEyes = summary.unstableEyes || [];

  const pillStyle = (active) => `padding:5px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);`
    + `cursor:pointer;color:#fff;font-size:13px;background:${active ? '#7c5cff' : 'rgba(255,255,255,0.06)'};`;
  const seg = (opts, onPick, activeVal) => h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' },
    ...opts.map((o) => h('button', {
      style: pillStyle(o.val === activeVal),
      onClick: (ev) => {
        onPick(o.val);
        [...ev.currentTarget.parentNode.children].forEach((b) => { b.style.background = 'rgba(255,255,255,0.06)'; });
        ev.currentTarget.style.background = '#7c5cff';
      },
    }, o.label)));

  const th = (t) => h('th', { style: 'padding:4px 8px;text-align:left;color:#c8cae6;border-bottom:1px solid rgba(255,255,255,0.18);' }, t);
  const td = (t, flag) => h('td', { style: `padding:4px 8px;border-bottom:1px solid rgba(255,255,255,0.07);${flag ? 'color:#ff924d;font-weight:600;' : ''}` }, t);
  const eyeCell = (e) => {
    if (!e) return '—';
    const dom = nystDominant(e);
    const v = dom && dom.amplitude != null ? `${dom.amplitude}${unit}` : '—';
    return v + (e.quality && e.quality.unstable ? ' ⚠' : '');
  };
  const rows = positions.map((p) => h('tr', {},
    td(p.key),
    td(eyeCell(p.left), p.left && p.left.quality && p.left.quality.unstable),
    td(eyeCell(p.right), p.right && p.right.quality && p.right.quality.unstable),
  ));

  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '🧿 Nystagmus — 3D replay'),
    ),
    h('div', { class: 'notice warn' },
      '⚠️ A replay of the recorded eye motion — a screening / tracking aid, not a diagnosis. '
      + 'The motion is AMPLIFIED for visibility; the swing numbers below are the measured values.'
      + (unstableEyes.length ? ` The ${unstableEyes.join(' & ')} ${unstableEyes.length > 1 ? 'cameras were' : 'camera was'} unstable this run — that eye's replay is not reliable.` : '')
      + (unit === 'px' ? ' (No degree scale this run — motion shown in relative pixels.)' : '')),
    h('div', { class: 'card', style: 'padding:8px;' },
      h('canvas', { id: 'nyst3d-canvas', style: 'width:100%;height:300px;display:block;border-radius:10px;background:#161a2e;' }),
    ),
    h('div', { class: 'card' },
      h('div', { style: 'display:flex;flex-wrap:wrap;gap:12px;align-items:center;' },
        h('button', { class: 'btn', onClick: handlers.togglePlay }, '⏯ Play / Pause'),
        seg([{ val: 'both', label: 'Both' }, { val: 'left', label: 'Left' }, { val: 'right', label: 'Right' }], handlers.selectEye, 'both'),
        seg([{ val: 0.5, label: '0.5×' }, { val: 1, label: '1×' }, { val: 2, label: '2×' }], handlers.setSpeed, 1),
        seg([{ val: 3, label: 'amp 1×' }, { val: 6, label: 'amp 2×' }, { val: 12, label: 'amp 4×' }], handlers.setAmplify, 6),
        h('label', { style: 'display:flex;gap:6px;align-items:center;color:#c8cae6;font-size:13px;' },
          h('input', { type: 'checkbox', checked: true, onChange: (e) => handlers.toggleLoop(e.target.checked) }), 'Loop'),
      ),
      h('input', {
        id: 'nyst3d-scrub', type: 'range', min: 0, max: 1000, value: 0,
        style: 'width:100%;margin-top:12px;',
        onInput: (e) => handlers.seek(Number(e.target.value) / 1000),
      }),
      h('p', { class: 'muted', style: 'margin-top:8px;' }, 'Gaze position:'),
      seg(positions.map((p, i) => ({ val: i, label: p.key })), handlers.selectPosition, 0),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Measured swing by position'),
      h('table', { style: 'width:100%;border-collapse:collapse;font-size:14px;' },
        h('thead', {}, h('tr', {}, th('Position'), th('Left eye'), th('Right eye'))),
        h('tbody', {}, rows),
      ),
      h('p', { class: 'muted' }, unit === 'px'
        ? 'Relative pixels — no degree scale this run (the eyes didn’t sweep enough between dots).'
        : 'Swing = top-to-bottom eye movement in degrees (dominant axis). ⚠ = unstable detection.'),
    ),
  );
}

export function screenNystagmusTrend(log, handlers) {
  const sorted = [...(log || [])].sort((a, b) => new Date(a.at) - new Date(b.at)); // oldest first
  // Per-reading unit + reliability — NEVER inherit one unit from the first session (that would
  // plot a later pixel-scale reading on a degree axis and print px as °), and never trend an
  // unstable-camera run as a clean point (its swing is inflated).
  const unitOf = (r) => nystUnit(r.result);
  const unstable = (r, side) => (r.result.summary.unstableEyes || []).includes(side);
  // A camera fault mid-run (result.degraded) means the series is INCOMPLETE — a partial
  // recording can read as a calm eye, so degraded runs are left off BOTH trend lines and
  // marked in the list, same policy as unstable runs.
  const degraded = (r) => !!r.result.degraded;
  // Swing is only comparable in degrees AND only from a stable, uninterrupted camera, so the
  // swing trend uses degree-scale, non-unstable, non-degraded runs; the rest are marked in the
  // list below and left off the swing line rather than mislabeled as degrees or spiking it.
  const ampOk = (r, side) => !!r.result.summary.degScale && !unstable(r, side) && !degraded(r);
  const ampSeries = (side) => sorted.filter((r) => ampOk(r, side))
    .map((r) => ({ t: new Date(r.at).getTime(), v: r.result.perEye[side].maxAmplitude }));
  // Frequency is Hz regardless of the px↔° scale, so it may include pixel-scale runs; only a
  // jumpy (unstable) camera's frequency is dropped.
  const freqSeries = (side) => sorted.filter((r) => !unstable(r, side) && !degraded(r) && r.result.perEye[side].medianFreqHz != null)
    .map((r) => ({ t: new Date(r.at).getTime(), v: r.result.perEye[side].medianFreqHz }));
  const eyeTrend = (side) => {
    const excluded = sorted.length - sorted.filter((r) => ampOk(r, side)).length;
    return h('div', { class: 'card' },
      h('h2', {}, side === 'left' ? 'Left eye over time' : 'Right eye over time'),
      h('p', { class: 'muted' }, 'Swing — top↔bottom (° · degree-scale, stable runs only)'),
      trendLine(ampSeries(side), '#ff924d'),
      excluded ? h('p', { class: 'muted' }, `${excluded} run${excluded > 1 ? 's' : ''} left off the swing trend (pixel-only scale or unstable detection — not comparable in degrees).`) : null,
      h('p', { class: 'muted' }, 'Frequency (Hz)'),
      trendLine(freqSeries(side), '#4dd2ff'),
    );
  };
  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '🩺 Nystagmus log'),
    ),
    h('div', { class: 'notice warn' },
      '⚠️ A home tracking aid to share with your eye-care team — not a diagnosis. Trends are most meaningful with a consistent rig, distance, and lighting. The swing trend is shown in degrees only for runs where the eyes swept enough to set the scale; pixel-only, unstable-camera, and camera-fault (incomplete) runs are marked below and left off the trend lines.'),
    !sorted.length
      ? h('div', { class: 'card' }, h('p', { class: 'muted' }, 'No readings yet — run the nystagmus tracker to start a log.'))
      : h('div', {},
          h('div', { class: 'board-grid' }, eyeTrend('left'), eyeTrend('right')),
          h('div', { class: 'card' },
            h('h2', {}, `Recent readings (${sorted.length})`),
            [...sorted].reverse().slice(0, 15).map((r) => {
              const u = unitOf(r);
              const un = r.result.summary.unstableEyes || [];
              const marks = [];
              if (r.result.degraded) marks.push('⚠ camera fault — incomplete run');
              if (un.length) marks.push(`⚠ ${un.join(' & ')} cam unstable`);
              else if (u === 'px') marks.push('relative px — no ° scale');
              if (r.result.summary.anyDissociation) marks.push('⚠ eyes differ');
              return h('div', { class: 'kv' + (r.result.degraded || un.length || r.result.summary.anyDissociation ? ' flag' : '') },
                h('span', {}, fmtDate(r.at)),
                h('span', { class: 'kv-val' },
                  `L ${r.result.perEye.left.maxAmplitude}${u}/${r.result.perEye.left.medianFreqHz ?? '–'}Hz · `
                  + `R ${r.result.perEye.right.maxAmplitude}${u}/${r.result.perEye.right.medianFreqHz ?? '–'}Hz`
                  + (marks.length ? ' · ' + marks.join(' · ') : '')));
            }),
          ),
          h('div', { class: 'card danger' },
            h('p', { class: 'muted' }, 'Clear all saved nystagmus readings for this profile. This cannot be undone.'),
            h('button', { class: 'btn danger', onClick: handlers.clear }, 'Clear logs'),
          ),
        ),
  );
}

/** Autoscaling line chart (y fit to the data range) for nystagmus trends. */
export function trendLine(series, color = '#7c5cff') {
  if (!series || series.length < 2) return h('div', { class: 'sparkline empty' });
  const w = 260;
  const ht = 48;
  const pad = 6;
  const ts = series.map((p) => p.t);
  const vs = series.map((p) => p.v);
  const tMin = Math.min(...ts);
  const tMax = Math.max(...ts);
  const vMin = Math.min(...vs);
  const vMax = Math.max(...vs);
  const xx = (t) => pad + ((t - tMin) / (tMax - tMin || 1)) * (w - 2 * pad);
  const yy = (v) => ht - pad - ((v - vMin) / (vMax - vMin || 1)) * (ht - 2 * pad);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${ht}`);
  svg.setAttribute('class', 'sparkline');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', series.map((p) => `${xx(p.t).toFixed(1)},${yy(p.v).toFixed(1)}`).join(' '));
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', color);
  poly.setAttribute('stroke-width', '2');
  svg.append(poly);
  const last = series[series.length - 1];
  const dotEl = document.createElementNS(ns, 'circle');
  dotEl.setAttribute('cx', xx(last.t));
  dotEl.setAttribute('cy', yy(last.v));
  dotEl.setAttribute('r', '3');
  dotEl.setAttribute('fill', color);
  svg.append(dotEl);
  return svg;
}

function legendItem(color, label) {
  return h('span', { class: 'leg' }, h('span', { class: 'leg-dot', style: `background:${color}` }), label);
}

// ---------------------------------------------------------------------------
// Privacy & data
// ---------------------------------------------------------------------------
export function screenPrivacy(handlers, hasProfile) {
  return h('div', { class: 'screen privacy' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, 'Privacy & how it works'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, '🔒 Your camera never leaves this device'),
      h('p', {}, 'All face and eye detection runs locally in your browser using on-device machine learning (Google MediaPipe, running as WebAssembly). Webcam frames are analysed and immediately discarded — they are never recorded, never uploaded, and there is no server, account, or analytics.'),
      h('p', {}, 'Scores and progress are stored only in this browser (IndexedDB) on this computer. Clearing them below permanently deletes them.'),
      h('h2', {}, '👁️ What it measures'),
      h('p', {}, 'It tracks your pupils and estimates where you look on screen to score eye-movement exercises (smooth pursuit, saccades, four-square, and convergence). It is a training and progress-tracking aid, not a medical device or diagnosis. Talk to an eye-care professional or occupational therapist about your child’s vision.'),
      h('h2', {}, '⚠️ Safety'),
      h('p', {}, 'Take a 20-second break every 20 minutes (look ~20 feet away). Stop if your child reports eye pain, persistent double vision, headache, or dizziness. Nothing in this app flashes faster than 3×/second.'),
    ),
    hasProfile
      ? h('div', { class: 'card danger' },
          h('h2', {}, 'Delete all data'),
          h('p', { class: 'muted' }, 'Removes every profile, session, and score from this browser. This cannot be undone.'),
          h('button', { class: 'btn danger', onClick: handlers.clearData }, 'Delete everything'),
        )
      : null,
  );
}

// ---------------------------------------------------------------------------
// Generic loading / message
// ---------------------------------------------------------------------------
export function screenLoading(title, sub) {
  return h('div', { class: 'screen loading' },
    h('div', { class: 'spinner' }),
    h('h2', {}, title),
    sub ? h('p', { class: 'muted' }, sub) : null,
  );
}

export function screenError(title, message, onRetry, onBack) {
  return h('div', { class: 'screen loading' },
    h('div', { class: 'error-emoji' }, '😕'),
    h('h2', {}, title),
    h('p', { class: 'muted' }, message),
    h('div', { class: 'btn-row center' },
      onRetry ? h('button', { class: 'btn primary', onClick: onRetry }, 'Try again') : null,
      onBack ? h('button', { class: 'btn ghost', onClick: onBack }, 'Back') : null,
    ),
  );
}

/** Step-by-step recovery screen for a blocked / unavailable camera. */
export function screenCameraBlocked(handlers) {
  const ua = navigator.userAgent || '';
  const isEdge = /Edg\//.test(ua);
  const inVSCode = /VSCode|Electron/i.test(ua); // VS Code's Simple Browser
  const settingsUrl = isEdge ? 'edge://settings/content/camera' : 'chrome://settings/content/camera';

  const ol = (...items) => h('ol', { class: 'help-steps' }, items.map((t) => h('li', {}, t)));

  return h('div', { class: 'screen' },
    h('div', { class: 'topbar' },
      h('button', { class: 'link-btn', onClick: handlers.back }, '← Back'),
      h('h1', {}, '📷 Let the camera in'),
    ),
    inVSCode
      ? h('div', { class: 'notice warn' },
          '⚠️ This looks like it’s running inside VS Code’s built-in browser, which can’t use a webcam. Open ',
          h('code', {}, 'http://localhost:8080'),
          ' in Chrome or Edge instead. (Running serve.ps1 now opens your real browser automatically.)')
      : null,
    h('div', { class: 'card' },
      h('h2', {}, 'In your browser'),
      ol(
        'Look at the LEFT end of the address bar (next to the web address) and click the lock / sliders / camera icon.',
        'Find "Camera" and switch it to Allow.',
        'Reload the page (press F5), then click "Try again" below.',
      ),
      h('p', { class: 'muted' },
        'No camera option there? Paste this into the address bar and press Enter: ',
        h('code', {}, settingsUrl),
        ' — then make sure ',
        h('code', {}, 'http://localhost:8080'),
        ' is NOT in the "Block" list (remove it), and reload.'),
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Still blocked? Check Windows'),
      ol(
        'Open Settings → Privacy & security → Camera.',
        'Turn on "Camera access" and "Let apps access your camera".',
        'Turn on "Let desktop apps access your camera" (this covers your browser).',
        'Close any other app using the camera (Zoom, Teams, etc.), then reload and try again.',
      ),
    ),
    h('div', { class: 'btn-row center' },
      h('button', { class: 'btn primary', onClick: handlers.retry }, 'Try again'),
      h('button', { class: 'btn ghost', onClick: handlers.back }, 'Back'),
    ),
  );
}

// ---------------------------------------------------------------------------
// small components
// ---------------------------------------------------------------------------
function stat(label, value) {
  return h('div', { class: 'stat' },
    h('span', { class: 'stat-val' }, value ?? '—'),
    h('span', { class: 'stat-label' }, label),
  );
}

function arrowFor(a) {
  return a === 'up' ? '▲ improving' : a === 'down' ? '▼ dipping' : '▬ steady';
}

function prettyMetric(key) {
  const map = {
    pursuitGain: 'Tracking gain', rmsTrackingError: 'Tracking error', crossCorrLag: 'Lag',
    catchUpRate: 'Catch-up saccades', pursuitOnTrackPct: 'On-target time',
    latency: 'Reaction time', amplitudeGain: 'Jump accuracy', percentOnTarget: 'Landed on target',
    correctiveSaccades: 'Corrections', directionErrorRate: 'Wrong direction',
    reactionTime: 'Reaction time', quadrantAccuracy: 'Correct corner', rtConsistency: 'Consistency',
    npcCm: 'Convergence point', convergenceSmoothness: 'Smoothness', interIrisTrend: 'Convergence trend',
    recoveryScore: 'Recovery',
  };
  return map[key] || key;
}

/** Tiny inline SVG sparkline of the optic-score series. */
export function sparkline(series) {
  if (!series || series.length < 2) return h('div', { class: 'sparkline empty' });
  const w = 260;
  const ht = 48;
  const ts = series.map((p) => p.t);
  const vs = series.map((p) => p.v);
  const tMin = Math.min(...ts);
  const tMax = Math.max(...ts);
  const pad = 4;
  const xx = (t) => pad + ((t - tMin) / (tMax - tMin || 1)) * (w - 2 * pad);
  const yy = (v) => ht - pad - (v / 100) * (ht - 2 * pad);
  const pts = series.map((p) => `${xx(p.t).toFixed(1)},${yy(p.v).toFixed(1)}`).join(' ');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${ht}`);
  svg.setAttribute('class', 'sparkline');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', pts);
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', '#7c5cff');
  poly.setAttribute('stroke-width', '2');
  svg.append(poly);
  const last = series[series.length - 1];
  const dotEl = document.createElementNS(ns, 'circle');
  dotEl.setAttribute('cx', xx(last.t));
  dotEl.setAttribute('cy', yy(last.v));
  dotEl.setAttribute('r', '3');
  dotEl.setAttribute('fill', '#7c5cff');
  svg.append(dotEl);
  return svg;
}
