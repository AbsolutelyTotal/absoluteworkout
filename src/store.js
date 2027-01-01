// Persistence. Logged sessions are the only data here that can't be regenerated
// from the JSON files, so: version the shape, migrate explicitly, and always
// offer an export.

import { canonical, isTimed } from './data.js';

const KEY = 'absoluteworkout.v1';
const VERSION = 1;

const DEFAULTS = {
  version: VERSION,
  settings: {
    activeSplitId: 'core-3',   // must match an id in data/splits.json
    // Whether this account's starter plans have been seeded (monotonic; also
    // tracked on the synced profiles row — OR-merge, so never re-seeds).
    startersSeeded: false,
    unit: 'kg',
    // 0 = Sunday. Israel and the US start the week on Sunday; ISO/Europe on
    // Monday. This drives every weekly bucket in the History view.
    weekStartsOn: 0,
    defaultSetTarget: [10, 20]
  },
  sessions: [],
  // Tombstones: ids of sessions the user deleted. Sync is union-by-id and never
  // removes, so a delete has to be remembered here — otherwise the next push
  // (this device) or pull (another device) resurrects it. Additive default, so
  // older stored blobs heal to [] through the migrate() spread; no version bump.
  deletedIds: [],
  // User-created/edited workout plans (see the Plans section below). Additive
  // default, heals the same way.
  plans: [],
  // Supabase user id this log belongs to. Everything here syncs to whoever is
  // signed in, so a device shared by two people must never hand one person's
  // log to the other — see claimFor().
  ownerId: null
};

let state = load();
const listeners = new Set();

function load() {
  let raw;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    // Private browsing / storage disabled. Run in-memory rather than dying.
    return structuredClone(DEFAULTS);
  }
  if (!raw) return structuredClone(DEFAULTS);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Corrupt payload. Keep a copy under a dated key instead of overwriting it —
    // the user may be able to recover sets by hand.
    try { localStorage.setItem(`${KEY}.corrupt.${Date.now()}`, raw); } catch {}
    return structuredClone(DEFAULTS);
  }
  try {
    return migrate(parsed);
  } catch {
    // migrate() refuses data from a NEWER build. Don't let that throw at module
    // scope — it would abort the whole import graph and blank the app with no
    // way to export. Preserve the newer data under a dated key and boot fresh.
    try { localStorage.setItem(`${KEY}.future.${Date.now()}`, raw); } catch {}
    return structuredClone(DEFAULTS);
  }
}

// Add a case per version bump. Never reinterpret an old shape in place.
function migrate(data) {
  const v = data?.version ?? 0;
  if (v > VERSION) {
    // Written by a newer build. Don't downgrade — refuse and keep it intact.
    throw new Error(
      `Stored data is version ${v}, this build understands ${VERSION}. ` +
      `Update the app rather than losing the log.`
    );
  }
  if (v === VERSION) {
    return { ...structuredClone(DEFAULTS), ...data, settings: { ...DEFAULTS.settings, ...data.settings } };
  }
  // v === 0: no stored data worth migrating yet.
  return structuredClone(DEFAULTS);
}

function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch (err) {
    // Quota exceeded or storage blocked. Surface it — silent data loss is worse.
    console.error('Could not save. Export your log as a backup.', err);
    notify('save-failed');
    return false;
  }
  return true;
}

function notify(reason) {
  for (const fn of listeners) fn(state, reason);
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Re-read from localStorage. Exists for the QA suite, which seeds state
 *  directly and needs the module to pick it up without a page reload. */
export function reload() {
  state = load();
  notify('reload');
  return state;
}

const stashKey = (userId) => `${KEY}.user.${userId}`;
export const getOwnerId = () => state.ownerId;

/**
 * Make the stored log the given user's, before anything renders or syncs.
 * A log with no owner yet (signed-out use, or data from before ownership was
 * tracked) is adopted. Someone else's is parked under its own key — intact,
 * including any in-progress session — and this user's own is brought back.
 * Throws rather than continue with the wrong person's data.
 */
export function claimFor(userId) {
  if (!userId || state.ownerId === userId) return;
  if (state.ownerId) {
    const mine = JSON.stringify(state);
    let theirs = null;
    try {
      theirs = localStorage.getItem(stashKey(userId));
      // Free the main slot first so parking a large log can't trip the quota.
      localStorage.removeItem(KEY);
      localStorage.setItem(stashKey(state.ownerId), mine);
    } catch {
      try { localStorage.setItem(KEY, mine); } catch {}
      throw new Error("Could not set aside the previous user's log on this device.");
    }
    if (theirs) localStorage.setItem(KEY, theirs);
    state = load();
    if (theirs) { try { localStorage.removeItem(stashKey(userId)); } catch {} }
  }
  state.ownerId = userId;
  persist();
  notify('owner-change');
}

export const getSettings = () => state.settings;
export const getSessions = () => state.sessions;

export function updateSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  persist();
  notify('settings');
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Local calendar date, not UTC — a 9pm workout must not land on tomorrow. */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function activeSession() {
  return state.sessions.find(s => !s.completedAt) ?? null;
}

/** An open session from an earlier day that nobody has touched for hours: almost
 *  certainly a forgotten Finish. The gap keeps a workout that runs past midnight
 *  from being interrupted. */
const IDLE_MS = 3 * 60 * 60 * 1000;
export function isStale(session, now = new Date()) {
  return session.date < localDate(now)
    && now - Date.parse(session.touchedAt ?? session.startedAt) > IDLE_MS;
}

/** The user chose to carry on with a stale session. */
export function resumeSession(sessionId) {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;
  session.touchedAt = new Date().toISOString();
  persist();
}

/** Move the open session to the day it was really done. startedAt moves along
 *  (same time of day) because history and the rotation are ordered by it. */
export function setSessionDate(sessionId, date) {
  const session = activeSession();
  if (session?.id !== sessionId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date > localDate()) return false;
  const [y, m, d] = date.split('-').map(Number);
  const at = new Date(session.startedAt);
  at.setFullYear(y, m - 1, d);
  session.date = date;
  session.startedAt = at.toISOString();
  session.touchedAt = new Date().toISOString();
  sortSessions();
  persist();
  return true;
}

// Plain `<` on ISO strings, not localeCompare: it sorts identically, is far
// faster, and — unlike a method call on a field — can't throw.
function sortSessions() {
  state.sessions.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
}

/** The bar/grip/equipment used last time, so it's preselected. */
function lastVariant(exerciseId) {
  const entry = pastEntries(exerciseId).find(p => p.variant);
  return entry ? { variant: entry.variant } : {};
}

/** Marks an entry whose sets hold seconds. */
const timedMark = (exerciseId) => (isTimed(exerciseId) ? { timed: true } : {});

/** `names` ({ splitName, dayName }) and each entry's `target` are snapshots: the
 *  plan can be edited or deleted mid-workout, or any time later, and neither the
 *  session in progress nor its history may depend on it still existing. */
export function startSession(splitId, dayId, prescriptions, names = {}) {
  const existing = activeSession();
  if (existing) return existing;

  const now = new Date();
  const session = {
    id: `${now.toISOString()}-${dayId}`,
    date: localDate(now),
    splitId,
    dayId,
    ...(names.splitName ? { splitName: names.splitName } : {}),
    ...(names.dayName ? { dayName: names.dayName } : {}),
    startedAt: now.toISOString(),
    entries: prescriptions.map(p => ({
      exerciseId: p.exerciseId,
      ...lastVariant(p.exerciseId),
      ...timedMark(p.exerciseId),
      ...(p.supersetWith ? { supersetWith: p.supersetWith } : {}),   // keep the pairing so the Log can show it
      target: { sets: p.sets, reps: p.reps, ...(p.tempo ? { tempo: p.tempo } : {}) },
      sets: Array.from({ length: p.sets }, () => ({ weight: null, reps: null, done: false }))
    }))
  };
  state.sessions.push(session);
  persist();
  notify('session-start');
  return session;
}

export function updateSet(sessionId, exerciseId, setIndex, patch) {
  const session = state.sessions.find(s => s.id === sessionId);
  const entry = session?.entries.find(e => e.exerciseId === exerciseId);
  if (!entry?.sets[setIndex]) return;
  Object.assign(entry.sets[setIndex], patch);
  session.touchedAt = new Date().toISOString();
  persist();
  notify('set');
}

export function addSet(sessionId, exerciseId) {
  const session = state.sessions.find(s => s.id === sessionId);
  const entry = session?.entries.find(e => e.exerciseId === exerciseId);
  if (!entry) return;
  // Carry the last KNOWN weight forward, not the last array slot's — adding a
  // set before every prescribed row is filled would otherwise give a blank
  // field even though you've been lifting the same load all session.
  const carried = [...entry.sets].reverse().find(s => s.weight != null)?.weight ?? null;
  entry.sets.push({ weight: carried, reps: null, done: false });
  persist();
  notify('set');
}

/** Which bar, grip or equipment an exercise is being done with ('' = not said). */
export function setVariant(sessionId, exerciseId, variant) {
  const session = state.sessions.find(s => s.id === sessionId);
  const entry = session?.entries.find(e => e.exerciseId === exerciseId);
  if (!entry) return;
  if (variant) entry.variant = variant;
  else delete entry.variant;
  persist();
  notify('variant');
}

/** Add an exercise mid-session. */
export function addExercise(sessionId, exerciseId, sets = 3) {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;
  if (session.entries.some(e => e.exerciseId === exerciseId)) return;   // already there
  session.entries.push({
    exerciseId,
    ...lastVariant(exerciseId),
    ...timedMark(exerciseId),
    addedDuringSession: true,
    sets: Array.from({ length: sets }, () => ({ weight: null, reps: null, done: false }))
  });
  persist();
  notify('exercise-add');
}

/** Remove an exercise from the session. Refuses once sets are logged, so a
 *  mis-tap can't silently delete work. */
export function removeExercise(sessionId, exerciseId) {
  const session = state.sessions.find(s => s.id === sessionId);
  const entry = session?.entries.find(e => e.exerciseId === exerciseId);
  if (!entry) return { removed: false, reason: 'not-found' };
  if (entry.sets.some(s => s.done)) return { removed: false, reason: 'has-logged-sets' };
  session.entries = session.entries.filter(e => e !== entry);
  persist();
  notify('exercise-remove');
  return { removed: true };
}

export function substitute(sessionId, fromExerciseId, toExerciseId) {
  const session = state.sessions.find(s => s.id === sessionId);
  const entry = session?.entries.find(e => e.exerciseId === fromExerciseId);
  if (!entry) return;
  // Keep pointing at what the plan prescribed, however many swaps deep.
  const planned = entry.substitutedFor ?? fromExerciseId;
  entry.exerciseId = toExerciseId;
  delete entry.variant;
  delete entry.timed;
  Object.assign(entry, lastVariant(toExerciseId), timedMark(toExerciseId));
  if (planned === toExerciseId) delete entry.substitutedFor;   // swapped back
  else entry.substitutedFor = planned;
  // A superset partner follows the swap rather than naming a movement that's gone.
  for (const e of session.entries) if (e.supersetWith === fromExerciseId) e.supersetWith = toExerciseId;
  persist();
  notify('substitute');
}

/** Persist bodyweight / notes as they're typed. The Log view previously wrote
 *  these straight onto the session object with no persist(), so they survived
 *  only if a later set-tick happened to serialise state — losing them if the
 *  tab dropped first. Looked up by id, not a render-time capture, so it's safe
 *  after an import replaces state. */
export function updateSessionMeta(sessionId, patch) {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;
  if ('bodyweight' in patch) session.bodyweight = patch.bodyweight;
  if ('notes' in patch) session.notes = patch.notes;
  persist();
}

export function finishSession(sessionId, { notes, bodyweight } = {}) {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;
  // Finishing yesterday's workout today: it ended when it was last touched.
  session.completedAt = isStale(session) ? session.touchedAt ?? session.startedAt : new Date().toISOString();
  delete session.touchedAt;
  if (notes) session.notes = notes;
  if (bodyweight != null) session.bodyweight = bodyweight;
  // Drop sets that were never performed so they don't skew volume.
  for (const entry of session.entries) {
    entry.sets = entry.sets.filter(s => s.done);
  }
  session.entries = session.entries.filter(e => e.sets.length > 0);
  persist();
  notify('session-finish');
}

export function discardSession(sessionId) {
  state.sessions = state.sessions.filter(s => s.id !== sessionId);
  persist();
  notify('session-discard');
}

/** Delete a COMPLETED session for good: drop it locally and tombstone its id so
 *  sync removes the cloud row and no device (or later pull) brings it back.
 *  Unlike discardSession (an in-progress abort), this must survive sync. */
export function deleteSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  state.sessions = state.sessions.filter(s => s.id !== sessionId);
  if (!state.deletedIds.includes(sessionId)) state.deletedIds.push(sessionId);
  persist();
  notify('session-delete');
}

export const getDeletedIds = () => state.deletedIds;

/** Absorb tombstones pulled from the cloud: record any new ids and purge the
 *  local sessions they name. A tombstone always wins over a stored copy. */
export function mergeTombstones(ids) {
  const have = new Set(state.deletedIds);
  const fresh = (ids ?? []).filter(id => typeof id === 'string' && id && !have.has(id));
  if (!fresh.length) return { added: 0 };
  state.deletedIds.push(...fresh);
  const tomb = new Set(state.deletedIds);
  state.sessions = state.sessions.filter(s => !tomb.has(s.id));
  persist();
  notify('import');
  return { added: fresh.length };
}

/** Display names for a session's split and day: the live plan, else a deleted
 *  plan's retained row, else the names snapshotted when it started. */
export function sessionNames(db, session) {
  const split = db.splitById[session.splitId] ?? state.plans.find(p => p.id === session.splitId);
  const day = split?.days?.find(d => d.id === session.dayId);
  // Editor-made ids are random hex, which means nothing to a reader.
  const readable = (id) => (/^[0-9a-f]{8,12}$/.test(id ?? '') ? 'Deleted plan' : id);
  return {
    split: session.splitName ?? split?.name ?? readable(session.splitId),
    day: session.dayName ?? day?.name ?? readable(session.dayId)
  };
}

/** Completed entries for an exercise, newest first: [{ date, variant, sets }].
 *  Reps logged before it became timed say nothing about seconds, so only their
 *  weight is kept. */
function pastEntries(exerciseId) {
  const id = canonical(exerciseId).exerciseId;
  const out = [];
  for (const s of state.sessions) {
    if (!s.completedAt) continue;
    for (const e of s.entries) {
      const c = canonical(e.exerciseId, e.variant);
      if (c.exerciseId === id && e.sets.length) {
        const sets = isTimed(id) && !e.timed ? e.sets.map(x => ({ ...x, reps: null })) : e.sets;
        out.unshift({ date: s.date, variant: c.variant, sets });
      }
    }
  }
  return out;
}

/** Last completed sets for an exercise — powers the "last time" hint. Weights
 *  differ between bars, so with a variant it's that variant's last time; failing
 *  that, the last one logged without saying which (`unspecified: true`). */
export function lastPerformance(exerciseId, variant) {
  const past = pastEntries(exerciseId), want = canonical(exerciseId, variant).variant;
  if (!want) return past[0] ?? null;
  const same = past.find(p => p.variant === want);
  if (same) return same;
  const vague = past.find(p => !p.variant);
  return vague ? { ...vague, unspecified: true } : null;
}

/** Sets of every past session with exactly this variant, newest first. */
export function pastSets(exerciseId, variant) {
  const want = canonical(exerciseId, variant).variant;
  return pastEntries(exerciseId).filter(p => p.variant === want).map(p => p.sets);
}

// ---------------------------------------------------------------------------
// Backup — localStorage is one cleared-cache away from gone
// ---------------------------------------------------------------------------

export function exportJSON() {
  return JSON.stringify(state, null, 2);
}

/**
 * A session is safe to admit only if the render paths can walk it without
 * throwing. Import files and synced jsonb rows are both attacker-shaped data
 * (a corrupt paste, or a row written by another/older client), and one bad
 * object reaching the Log view throws during boot — before the export dialog
 * is wired — which strands the log with no way out. So we validate at the door.
 *
 * `splitId`/`dayId` are checked for prototype-key strings too: `db.splitById`
 * is a plain object, so "__proto__"/"constructor" would resolve to a truthy
 * Object.prototype and then throw on `.days`.
 */
const BAD_KEY = new Set(['__proto__', 'constructor', 'prototype']);
export function isValidSession(s) {
  if (!s || typeof s !== 'object') return false;
  if (typeof s.id !== 'string' || !s.id) return false;
  if (typeof s.startedAt !== 'string' || !s.startedAt) return false;
  if (!Array.isArray(s.entries)) return false;
  for (const e of s.entries) {
    if (!e || typeof e !== 'object' || !Array.isArray(e.sets)) return false;
  }
  for (const k of ['splitId', 'dayId']) {
    if (s[k] != null && (typeof s[k] !== 'string' || BAD_KEY.has(s[k]))) return false;
  }
  return true;
}

/** Union by id — the same semantics as importJSON's merge path. Used by sync. */
export function mergeSessions(sessions) {
  // A tombstoned id is never re-admitted, however it arrives (pull or import).
  const tomb = new Set(state.deletedIds);
  const incoming = (sessions ?? []).filter(isValidSession).filter(s => !tomb.has(s.id));
  const seen = new Set(state.sessions.map(s => s.id));
  const added = incoming.filter(s => !seen.has(s.id));
  if (added.length) {
    // Rows without startedAt are already filtered out above.
    state.sessions = [...state.sessions, ...added];
    sortSessions();
    persist();
    notify('import');
  }
  // skipped counts everything not added: duplicates AND malformed rows.
  return { added: added.length, skipped: (sessions?.length ?? 0) - added.length };
}

export function importJSON(text, { merge = true } = {}) {
  const incoming = migrate(JSON.parse(text));
  if (merge) {
    const r = mergeSessions(incoming.sessions);
    mergePlans(incoming.plans);       // plans ride along in the same backup file
    return r;
  }
  // Replace mode: keep only sessions/plans the app can render, so a hand-edited
  // file can't wholesale-replace state with something that bricks on next boot.
  incoming.sessions = (incoming.sessions ?? []).filter(isValidSession);
  incoming.plans = (incoming.plans ?? []).filter(isValidPlan);
  incoming.ownerId = state.ownerId;   // a backup never changes whose log this is
  state = incoming;
  persist();
  notify('import');
  return { added: incoming.sessions.length, skipped: 0 };
}

// ---------------------------------------------------------------------------
// Plans — user-created/edited workout plans, same shape as a data/splits.json
// entry plus updatedAt + deleted. Merged into db.splits at boot (see
// data.js#withUserPlans) so Plan/Log/History render them unchanged. Mutable,
// unlike sessions: sync is last-write-wins by updatedAt, and a delete is a
// propagating `deleted` flag rather than a hard removal.
// ---------------------------------------------------------------------------

export const getPlans = () => state.plans;

/** Non-deleted, valid plans — what folds into db.splits and renders. */
export const getLivePlans = () => state.plans.filter(p => !p.deleted && isValidPlan(p));

// Bounds for attacker-shaped plans (sync/import bypass the editor's own clamps).
const MAX_STR = 80, MAX_DAYS = 30, MAX_BLOCKS = 20, MAX_ITEMS = 60;
const isDateString = (v) => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));

/** Shape guard — plans arrive attacker-shaped from sync/import; one bad one can
 *  throw in the Plan view at boot. Mirrors isValidSession. The render paths are
 *  null-safe on blocks/items, so we require the structural spine (and the
 *  `cycle` the Plan header reads on the active split), reject prototype-key
 *  strings on every id/exerciseId, insist updatedAt is a real date (LWW orders
 *  by it), and cap sizes so a crafted row can't freeze render or blow quota. */
export function isValidPlan(p) {
  if (!p || typeof p !== 'object') return false;
  if (typeof p.id !== 'string' || !p.id || p.id.length > MAX_STR || BAD_KEY.has(p.id)) return false;
  if (!isDateString(p.updatedAt)) return false;
  if (p.deleted === true) return true;   // a tombstoned plan carries no more shape
  if (typeof p.name !== 'string' || p.name.length > MAX_STR) return false;
  if (p.profileId != null && (typeof p.profileId !== 'string' || BAD_KEY.has(p.profileId))) return false;
  if (!Array.isArray(p.cycle) || !Array.isArray(p.days) || p.days.length > MAX_DAYS) return false;
  for (const d of p.days) {
    if (!d || typeof d !== 'object') return false;
    if (typeof d.id !== 'string' || !d.id || d.id.length > MAX_STR || BAD_KEY.has(d.id)) return false;
    if (!Array.isArray(d.blocks) || d.blocks.length > MAX_BLOCKS) return false;
    for (const b of d.blocks) {
      if (!b || typeof b !== 'object' || !Array.isArray(b.items) || b.items.length > MAX_ITEMS) return false;
      for (const it of b.items) {
        if (!it || typeof it !== 'object') return false;
        if (typeof it.exerciseId !== 'string' || BAD_KEY.has(it.exerciseId)) return false;
      }
    }
  }
  return true;
}

/** Create or update a plan. Stamps updatedAt so sync's last-write-wins can order
 *  it and clears any prior `deleted`. Returns the stored plan. */
export function savePlan(plan) {
  const stamped = { ...plan, deleted: false, updatedAt: new Date().toISOString() };
  if (!isValidPlan(stamped)) throw new Error('invalid plan shape');
  state.plans = [...state.plans.filter(p => p.id !== stamped.id), stamped];
  persist();
  notify('plan-change');
  return stamped;
}

// Starter plans get the OLDEST possible timestamp: if a second device ever
// re-seeds (a dropped starters_seeded flag), its pristine copy is older than any
// real edit/delete, so last-write-wins keeps the user's change, not the re-seed.
const SEED_TIME = '2000-01-01T00:00:00.000Z';

/** Seed a starter plan without overwriting an existing one (deterministic id) and
 *  with the sentinel-old updatedAt, so a re-seed can never clobber a real edit. */
export function seedPlan(plan) {
  if (state.plans.some(p => p.id === plan.id)) return;   // never overwrite (edited/deleted) copy
  const stamped = { ...plan, deleted: false, updatedAt: SEED_TIME };
  if (!isValidPlan(stamped)) return;
  state.plans = [...state.plans, stamped];
  persist();
  notify('plan-change');
}

/** True for a starter the user has never edited: every real edit or delete is
 *  stamped with the actual time. */
export const isPristineSeed = (p) => Date.parse(p.updatedAt) < Date.parse('2001-01-01');

/** Push a newer template revision onto an UNTOUCHED seeded copy. Still stamped
 *  sentinel-old (but later than the previous revision), so it replaces the older
 *  seed everywhere yet always loses to a real edit, including one made on another
 *  device that this one hasn't pulled yet. */
export function refreshSeed(plan, rev) {
  const cur = state.plans.find(p => p.id === plan.id);
  if (!cur || cur.deleted || !isPristineSeed(cur) || (cur.rev ?? 0) >= rev) return false;
  const stamped = {
    ...plan, rev, deleted: false,
    updatedAt: new Date(Date.parse(SEED_TIME) + rev * 1000).toISOString()
  };
  if (!isValidPlan(stamped)) return false;
  state.plans = [...state.plans.filter(p => p.id !== plan.id), stamped];
  persist();
  notify('plan-change');
  return true;
}

/** Soft-delete a user plan: keep the row, flag it deleted, bump updatedAt — so
 *  the deletion propagates through sync (LWW) instead of a pull resurrecting it.
 *  Built-ins aren't in state.plans, so this is a no-op for them. */
export function deletePlan(id) {
  const cur = state.plans.find(p => p.id === id);
  if (!cur) return;
  const stamped = { ...cur, deleted: true, updatedAt: new Date().toISOString() };
  state.plans = [...state.plans.filter(p => p.id !== id), stamped];
  persist();
  notify('plan-change');
}

/** Merge plans from sync/import: last-write-wins by updatedAt per id (plans are
 *  mutable, so this replaces rather than union-by-id like sessions). A newer
 *  `deleted` flag wins too, so deletions converge. Returns how many were
 *  applied (new or replaced). */
export function mergePlans(plans) {
  const valid = (plans ?? []).filter(isValidPlan);
  const byId = new Map(state.plans.map(p => [p.id, p]));
  let applied = 0;
  for (const p of valid) {
    const cur = byId.get(p.id);
    if (!cur || winsLWW(p, cur)) { byId.set(p.id, p); applied++; }
  }
  if (applied) {
    state.plans = [...byId.values()];
    persist();
    notify('import');
  }
  return { applied };
}

/** Last-write-wins order: newer updatedAt wins; on an exact tie a deletion wins,
 *  so a delete and a concurrent edit at the same instant converge identically on
 *  every device. Numeric (Date.parse) compare, not string — isValidPlan already
 *  guarantees both are real dates, and this can't be fooled by a non-ISO stamp. */
function winsLWW(incoming, cur) {
  const a = Date.parse(incoming.updatedAt), b = Date.parse(cur.updatedAt ?? '');
  if (a !== b) return a > b;
  return incoming.deleted === true && cur.deleted !== true;
}
