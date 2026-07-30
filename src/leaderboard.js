/**
 * leaderboard.js — Local, per-profile progress views. There is no online ranking;
 * "leaderboard" here means motivational + clinical progress tracking:
 *   - Personal best per exercise (only from trustworthy sessions)
 *   - Recent-runs ranking
 *   - Trend over time (robust Theil-Sen slope + rolling baseline)
 *   - Day streaks
 *
 * Only sessions that actually tracked well count toward records and trends; low-
 * tracking sessions are kept but flagged, never silently dropped.
 */

import { getSessionsByExercise, getSessions, getMetrics } from './db.js';
import { MENU, exerciseKey } from './exercises/index.js';
import { median } from './filters.js';
import { rescoreFromMetrics } from './scoring.js';
import { SCORING_VERSION } from './config.js';

// Session 'confidence' here is the 0..1 session RELIABILITY (mean shrinkage reliability),
// NOT the 0..100 per-frame validity gated in scoring.js. A session counts toward records
// and trends only if it tracked well enough.
const MIN_SESSION_RELIABILITY = 0.5;

// Re-level sessions scored under an OLDER SCORING_VERSION to the CURRENT anchors by
// re-deriving opticExercise from each session's stored per-metric rawValues — so an
// anchor change shifts the WHOLE history together instead of stepping the trend line.
// Current-version (and unscored) sessions pass straight through and cost no extra read.
async function withCurrentScoring(sessions) {
  return Promise.all(
    sessions.map(async (s) => {
      if (s.opticExercise == null || s.scoringVersion === SCORING_VERSION) return s;
      const rec = await getMetrics(s.id);
      if (!rec || !rec.metrics) return s; // metrics record gone → keep the stored score
      const re = rescoreFromMetrics(s.exerciseType, rec.metrics, s.quality ? s.quality.validRatio : 0);
      return re && re.opticExercise != null ? { ...s, opticExercise: re.opticExercise } : s;
    })
  );
}

export function sessionExKey(s) {
  return exerciseKey(s.exerciseType, s.variant);
}

export function labelFor(exKey) {
  const item = MENU.find((m) => exerciseKey(m.engine, m.variant) === exKey);
  return item ? item.label : exKey;
}

export function qualifies(s) {
  return (
    s.opticExercise != null &&
    (!s.quality || s.quality.qualityFlag === 'ok') &&
    (s.confidence ?? 0) >= MIN_SESSION_RELIABILITY
  );
}

/** Theil–Sen slope (optic points per day) — robust to outliers. */
function theilSen(pts) {
  if (pts.length < 2) return 0;
  const slopes = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dt = pts[j].t - pts[i].t;
      if (Math.abs(dt) > 1e-9) slopes.push((pts[j].v - pts[i].v) / dt);
    }
  }
  return slopes.length ? median(slopes) : 0;
}

function dayNumber(iso) {
  const d = new Date(iso);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}

/**
 * Recompute a profile's aggregates after a new session has been scored.
 * Returns the updated aggregates object (to pass to db.saveSession).
 * @param {object} profile current profile
 * @param {object} newSession the about-to-be-saved session record (has opticExercise, quality, confidence, startedAt, exerciseType, variant)
 */
export async function updateAggregates(profile, newSession) {
  const agg = JSON.parse(JSON.stringify(profile.aggregates || { perExercise: {}, overall: {} }));
  if (!agg.perExercise) agg.perExercise = {};
  if (!agg.overall) agg.overall = {};
  const exKey = sessionExKey(newSession);

  // Prior sessions for this exact exercise+variant (re-leveled to the current anchors).
  const prior = await withCurrentScoring(
    (await getSessionsByExercise(profile.id, newSession.exerciseType)).filter(
      (s) => sessionExKey(s) === exKey
    )
  );
  const all = [newSession, ...prior];
  const goodOptics = all.filter(qualifies).map((s) => s.opticExercise);

  const per = agg.perExercise[exKey] || {
    personalBestOptic: null,
    personalBestSessionId: null,
    personalBestAt: null,
    rollingBaseline: null,
    lastOptic: null,
    sessionCount: 0,
  };
  per.sessionCount = all.length;
  per.lastOptic = newSession.opticExercise;
  if (qualifies(newSession) && (per.personalBestOptic == null || newSession.opticExercise > per.personalBestOptic)) {
    per.personalBestOptic = newSession.opticExercise;
    per.personalBestSessionId = newSession.id || null;
    per.personalBestAt = newSession.startedAt;
  }
  per.rollingBaseline = goodOptics.length ? Math.round(median(goodOptics.slice(0, 5))) : null;
  agg.perExercise[exKey] = per;

  // Overall.
  const overall = agg.overall;
  overall.sessionCount = (overall.sessionCount || 0) + 1;
  overall.lastSessionOptic = newSession.opticExercise;
  if (qualifies(newSession) && (overall.bestSessionOptic == null || newSession.opticExercise > overall.bestSessionOptic)) {
    overall.bestSessionOptic = newSession.opticExercise;
  }
  // Streak.
  const today = dayNumber(newSession.startedAt);
  const lastDay = overall.lastPlayedAt ? dayNumber(overall.lastPlayedAt) : null;
  if (lastDay == null) overall.streakDays = 1;
  else if (today === lastDay) overall.streakDays = overall.streakDays || 1;
  else if (today === lastDay + 1) overall.streakDays = (overall.streakDays || 0) + 1;
  else overall.streakDays = 1;
  overall.lastPlayedAt = newSession.startedAt;

  return agg;
}

/** Build the full set of progress boards for a profile. */
export async function buildBoards(profileId) {
  const sessions = await withCurrentScoring(await getSessions(profileId)); // newest first, re-leveled to current anchors
  const byKey = new Map();
  for (const s of sessions) {
    const k = sessionExKey(s);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(s);
  }

  const boards = [];
  for (const m of MENU) {
    const k = exerciseKey(m.engine, m.variant);
    const list = byKey.get(k) || [];
    if (!list.length) {
      boards.push({ exKey: k, label: m.label, icon: m.icon, count: 0 });
      continue;
    }
    const good = list.filter(qualifies);
    const optics = good.map((s) => s.opticExercise);
    const pts = good
      .map((s) => ({ t: new Date(s.startedAt).getTime() / 86400000, v: s.opticExercise }))
      .sort((a, b) => a.t - b.t);
    const slopePerDay = theilSen(pts);
    const arrow = slopePerDay > 0.3 ? 'up' : slopePerDay < -0.3 ? 'down' : 'flat';
    boards.push({
      exKey: k,
      label: m.label,
      icon: m.icon,
      count: list.length,
      personalBest: optics.length ? Math.max(...optics) : null,
      rollingBaseline: optics.length ? Math.round(median(optics.slice(0, 5))) : null,
      lastOptic: list[0].opticExercise,
      trendSlope: +slopePerDay.toFixed(2),
      trendArrow: arrow,
      recent: list.slice(0, 8).map((s) => ({
        id: s.id,
        startedAt: s.startedAt,
        optic: s.opticExercise,
        quality: s.quality ? s.quality.qualityFlag : 'ok',
        confidence: s.confidence,
        difficulty: s.settings ? s.settings.difficulty : null,
      })),
      best5: [...good]
        .sort((a, b) => b.opticExercise - a.opticExercise)
        .slice(0, 5)
        .map((s) => ({ id: s.id, startedAt: s.startedAt, optic: s.opticExercise })),
      // Chronological series for the trend chart.
      series: pts.map((p) => ({ t: p.t, v: p.v })),
    });
  }

  return boards;
}
