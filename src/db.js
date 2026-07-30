/**
 * db.js — Local persistence (IndexedDB). Nothing here ever touches a network.
 *
 * Stores:
 *   profiles    { id, displayName, avatar, calibration, settings, aggregates, ... }
 *   sessions    { id, profileId, exerciseType, startedAt, endedAt, settings, quality,
 *                 opticExercise, confidence, scoringVersion, metricsId, hasRawSamples }
 *   rawSamples  { sessionId, profileId, fs, fields, buffers:{...columnar typed arrays...} }
 *   metrics     { id, sessionId, profileId, exerciseType, opticExercise, confidence, metrics{} }
 *
 * The session write is transactional: raw + metrics + session + profile-aggregate
 * update all land in one readwrite transaction so a leaderboard never sees a
 * half-written session.
 */

import { SCORING_VERSION } from './config.js';

const DB_NAME = 'eyescoreDB';
const DB_VERSION = 2; // v2 adds the device-shared 'priors' store (population calibration priors)
const RAW_RETENTION_PER_PROFILE = 20; // keep raw sample blobs for the last N sessions

let _dbPromise = null;

export function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (!db.objectStoreNames.contains('profiles')) {
        db.createObjectStore('profiles', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('sessions')) {
        const s = db.createObjectStore('sessions', { keyPath: 'id' });
        s.createIndex('by_profile', 'profileId', { unique: false });
        s.createIndex('by_profile_exercise', ['profileId', 'exerciseType'], { unique: false });
      }
      if (!db.objectStoreNames.contains('rawSamples')) {
        db.createObjectStore('rawSamples', { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains('metrics')) {
        const m = db.createObjectStore('metrics', { keyPath: 'id' });
        m.createIndex('by_session', 'sessionId', { unique: false });
      }
      // v2: device-shared calibration priors, keyed by tracking mode ('rgb'|'ir').
      if (!db.objectStoreNames.contains('priors')) {
        db.createObjectStore('priors', { keyPath: 'mode' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _dbPromise;
}

function tx(db, stores, mode) {
  const t = db.transaction(stores, mode);
  const done = new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
  return { t, done };
}

function reqAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function uid(prefix = 'id') {
  const rand =
    (crypto && crypto.randomUUID && crypto.randomUUID()) ||
    Math.random().toString(36).slice(2);
  return `${prefix}_${rand}`;
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------
export function emptyAggregates() {
  return {
    perExercise: {}, // [exerciseType]: { personalBestOptic, personalBestSessionId, personalBestAt, rollingBaseline, lastOptic, sessionCount }
    overall: {
      bestSessionOptic: null,
      lastSessionOptic: null,
      streakDays: 0,
      lastPlayedAt: null,
      sessionCount: 0,
    },
  };
}

export async function getProfiles() {
  const db = await openDB();
  const { t } = tx(db, ['profiles'], 'readonly');
  return reqAsPromise(t.objectStore('profiles').getAll());
}

export async function getProfile(id) {
  const db = await openDB();
  const { t } = tx(db, ['profiles'], 'readonly');
  return reqAsPromise(t.objectStore('profiles').get(id));
}

export async function saveProfile(profile) {
  const db = await openDB();
  const now = new Date().toISOString();
  const rec = {
    avatar: '🙂',
    settings: { defaultDifficulty: 'standard' },
    aggregates: emptyAggregates(),
    createdAt: now,
    ...profile,
    updatedAt: now,
  };
  if (!rec.id) rec.id = uid('profile');
  const { t, done } = tx(db, ['profiles'], 'readwrite');
  t.objectStore('profiles').put(rec);
  await done;
  return rec;
}

export async function deleteProfile(id) {
  const db = await openDB();
  // Gather sessions to also remove their raw + metrics.
  const sessions = await getSessions(id);
  const { t, done } = tx(db, ['profiles', 'sessions', 'rawSamples', 'metrics'], 'readwrite');
  t.objectStore('profiles').delete(id);
  for (const s of sessions) {
    t.objectStore('sessions').delete(s.id);
    t.objectStore('rawSamples').delete(s.id);
    if (s.metricsId) t.objectStore('metrics').delete(s.metricsId);
  }
  await done;
}

// ---------------------------------------------------------------------------
// Sessions / metrics / raw samples
// ---------------------------------------------------------------------------
export async function getSessions(profileId) {
  const db = await openDB();
  const { t } = tx(db, ['sessions'], 'readonly');
  const idx = t.objectStore('sessions').index('by_profile');
  const out = await reqAsPromise(idx.getAll(IDBKeyRange.only(profileId)));
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)); // newest first
}

export async function getSessionsByExercise(profileId, exerciseType) {
  const db = await openDB();
  const { t } = tx(db, ['sessions'], 'readonly');
  const idx = t.objectStore('sessions').index('by_profile_exercise');
  const out = await reqAsPromise(idx.getAll(IDBKeyRange.only([profileId, exerciseType])));
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
}

export async function getMetrics(sessionId) {
  const db = await openDB();
  const { t } = tx(db, ['metrics'], 'readonly');
  const idx = t.objectStore('metrics').index('by_session');
  const all = await reqAsPromise(idx.getAll(IDBKeyRange.only(sessionId)));
  return all[0] || null;
}

export async function getRawSamples(sessionId) {
  const db = await openDB();
  const { t } = tx(db, ['rawSamples'], 'readonly');
  return reqAsPromise(t.objectStore('rawSamples').get(sessionId));
}

/**
 * Convert an array of plain sample objects into a compact columnar blob.
 * fields is the ordered list of numeric keys present on each sample.
 */
export function toColumnar(samples, fields) {
  const n = samples.length;
  const buffers = {};
  const u8Fields = new Set(['confidence', 'trackingLost', 'confL', 'confR']); // 0..100 / 0|1
  for (const f of fields) {
    const arr = u8Fields.has(f) ? new Uint8Array(n) : new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = samples[i][f];
      arr[i] = v == null ? (f === 'trackingLost' ? 1 : 0) : v;
    }
    buffers[f] = arr;
  }
  return { fields, buffers, count: n };
}

/** Rebuild an array of sample objects from a columnar blob. */
export function fromColumnar(raw) {
  if (!raw || !raw.buffers) return [];
  const { fields, buffers, count } = raw;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const o = {};
    for (const f of fields) o[f] = buffers[f][i];
    out[i] = o;
  }
  return out;
}

/**
 * Atomically persist a finished session.
 * @param {object} args
 *   profile        the full profile record (will have aggregates updated)
 *   session        session record WITHOUT id/metricsId (we fill them in)
 *   metrics        metrics record body { opticExercise, confidence, metrics, perTrial }
 *   rawSamples     { fields, buffers, count } columnar blob (or null to skip raw)
 *   updatedAggregates  the recomputed profile.aggregates object
 * @returns {object} { session, metrics, profile } — the records as persisted
 */
export async function saveSession({ profile, session, metrics, rawSamples, updatedAggregates }) {
  const db = await openDB();
  const sessionId = session.id || uid('session');
  const metricsId = uid('metrics');

  const metricsRec = {
    id: metricsId,
    sessionId,
    profileId: profile.id,
    exerciseType: session.exerciseType,
    computedAt: new Date().toISOString(),
    scoringVersion: SCORING_VERSION,
    ...metrics,
  };

  const sessionRec = {
    ...session,
    id: sessionId,
    profileId: profile.id,
    metricsId,
    scoringVersion: SCORING_VERSION,
    opticExercise: metrics.opticExercise ?? null,
    confidence: metrics.confidence ?? null,
    hasRawSamples: !!rawSamples,
  };

  const profileRec = { ...profile, aggregates: updatedAggregates, updatedAt: new Date().toISOString() };

  const { t, done } = tx(db, ['sessions', 'rawSamples', 'metrics', 'profiles'], 'readwrite');
  if (rawSamples) {
    t.objectStore('rawSamples').put({
      sessionId,
      profileId: profile.id,
      fs: rawSamples.fs || 0,
      ...rawSamples,
      createdAt: new Date().toISOString(),
    });
  }
  t.objectStore('metrics').put(metricsRec);
  t.objectStore('sessions').put(sessionRec);
  t.objectStore('profiles').put(profileRec);
  await done;

  // Best-effort raw retention prune (separate tx, non-critical).
  pruneRawSamples(profile.id).catch(() => {});

  return { session: sessionRec, metrics: metricsRec, profile: profileRec };
}

async function pruneRawSamples(profileId) {
  const sessions = await getSessions(profileId); // newest first
  const toPrune = sessions.filter((s) => s.hasRawSamples).slice(RAW_RETENTION_PER_PROFILE);
  if (!toPrune.length) return;
  const db = await openDB();
  const { t, done } = tx(db, ['rawSamples', 'sessions'], 'readwrite');
  for (const s of toPrune) {
    t.objectStore('rawSamples').delete(s.id);
    t.objectStore('sessions').put({ ...s, hasRawSamples: false });
  }
  await done;
}

/** Wipe everything (used by the "delete all my data" privacy control). */
export async function clearAllData() {
  const db = await openDB();
  const stores = ['profiles', 'sessions', 'rawSamples', 'metrics', 'priors'];
  const { t, done } = tx(db, stores, 'readwrite');
  for (const name of stores) t.objectStore(name).clear();
  await done;
}

// ---------------------------------------------------------------------------
// Calibration priors (device-shared; built offline from exported datasets).
// ---------------------------------------------------------------------------
/** Store a population prior (keyed by its mode 'rgb'|'ir'). */
export async function savePrior(prior) {
  const db = await openDB();
  const { t, done } = tx(db, ['priors'], 'readwrite');
  t.objectStore('priors').put(prior); // keyPath: 'mode'
  await done;
  return prior;
}

/** Load the prior for a tracking mode, or null. */
export async function getPrior(mode) {
  const db = await openDB();
  const { t } = tx(db, ['priors'], 'readonly');
  return reqAsPromise(t.objectStore('priors').get(mode));
}
