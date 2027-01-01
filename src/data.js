// Loads the JSON files, indexes them, and derives the cross-references the
// views need. All read-only — nothing here touches stored state.

/**
 * Loads the data set for one constraint profile.
 *
 * Safety design: this filters by *loading*, not by filtering. The extended
 * library — squats, deadlifts, RDLs, standing presses, anything a restricted
 * profile bans — is only fetched when the profile explicitly allows it. So for
 * the l5s1 profile those exercises never enter memory at all, and every
 * downstream consumer (picker, alternatives, swap, Library) is safe without
 * knowing profiles exist.
 *
 * A tagged single library filtered at render time would be the obvious
 * alternative, but it inverts the guarantee: safety would depend on the filter
 * being correct everywhere, and one missed call site offers you an RDL. This
 * way the worst case of a bug is a missing exercise, not a contraindicated one.
 */
export async function loadData(profileId) {
  const noCache = { cache: 'no-store' };
  const get = (path) => fetch(path, noCache).then(r => {
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r.json();
  });

  const [muscles, baseExercises, splits, profiles] = await Promise.all([
    get('data/muscles.json'),
    get('data/exercises.json'),
    get('data/splits.json'),
    get('data/profiles.json')
  ]);

  const profileById = Object.fromEntries(profiles.map(p => [p.id, p]));
  const requested = profileId || splits[0]?.profileId;   // || so an empty string also falls through
  // Fail closed: an unknown/empty profile resolves to the most restrictive one
  // explicitly (a profile that does NOT allow the extended library), not just
  // profiles[0] — which is safe only by file order.
  const profile = profileById[requested]
    ?? profiles.find(p => p.allowExtendedLibrary !== true)
    ?? profiles[0] ?? null;

  // Absent or unknown profile => most restrictive. Never open by default.
  let exercises = baseExercises;
  if (profile?.allowExtendedLibrary === true) {
    const extended = await get('data/exercises-extended.json').catch(() => []);
    const seen = new Set(baseExercises.map(e => e.id));
    exercises = [...baseExercises, ...extended.filter(e => !seen.has(e.id))];
  }

  const db = {
    muscles,
    exercises,
    splits,
    profiles,
    profile,
    profileById,
    muscleById: Object.fromEntries(muscles.map(m => [m.id, m])),
    exerciseById: Object.fromEntries(exercises.map(e => [e.id, e])),
    splitById: Object.fromEntries(splits.map(s => [s.id, s])),
    // The read-only JSON splits, kept aside so withUserPlans can rebuild
    // db.splits idempotently (re-applying a smaller list drops deleted plans).
    builtinSplits: splits
  };

  db.issues = validate(db);
  return db;
}

/** The profile a split runs under, defaulting to the most restrictive. */
export function profileOfSplit(db, split) {
  return db.profileById[split?.profileId] ?? db.profiles?.[0] ?? null;
}

/** Prescriptions whose exercise isn't in the loaded (permitted) library. A plan
 *  authored under a looser profile can prescribe a now-banned movement; this is
 *  the gate that stops it being copied into a logged session. */
export function outsideLibrary(db, prescriptions) {
  return (prescriptions ?? []).filter(p => !db.exerciseById[p.exerciseId]);
}

/** The starter plans to seed for the user's profile — the built-in templates
 *  under their profile, as editable plan objects. Deterministic `starter-<id>`
 *  ids (NOT random) so a multi-device/offline double-seed collides and LWW
 *  converges to one; the `starter-` prefix avoids colliding with a built-in id. */
export function starterPlansFor(db) {
  // Match by CAPABILITY (does the profile allow the extended library?), not by
  // exact id, so aliases like 'noa' still seed the unrestricted templates and a
  // restricted profile never seeds a template with extended-only exercises.
  const allow = db.profile?.allowExtendedLibrary === true;
  return (db.builtinSplits ?? [])
    .filter(s => (db.profileById[s.profileId]?.allowExtendedLibrary === true) === allow)
    .map(t => ({
      id: `starter-${t.id}`, profileId: db.profile.id, name: t.name,
      daysPerWeek: t.daysPerWeek, cycle: t.cycle, days: t.days
    }));
}

/** Fold user-created plans into db.splits so they render exactly like built-ins.
 *  Caller passes already-validated, non-deleted plans (store.getPlans filtered
 *  through store.isValidPlan). A user plan wins an id collision — but forks keep
 *  their own id, so in practice this just appends. Rebuilds splitById to match. */
export function withUserPlans(db, plans) {
  // Rebuild from the built-ins each time (not db.splits), so calling this again
  // with a plan removed actually drops it — a plain merge would only ever add.
  const base = db.builtinSplits ?? db.splits;
  const byId = new Map(base.map(s => [s.id, s]));
  const builtin = new Set(base.map(s => s.id));
  // A user/synced plan must never shadow a built-in split (a crafted row with
  // id "core-3" would otherwise replace it in the picker).
  for (const p of (plans ?? [])) if (!builtin.has(p.id)) byId.set(p.id, p);
  db.ownSplits = (plans ?? []).filter(p => !builtin.has(p.id));
  db.splits = [...byId.values()];
  db.splitById = Object.fromEntries(db.splits.map(s => [s.id, s]));
  return db;
}


/** Dangling ids are the failure mode of hand-curated cross-referenced JSON.
 *  Surfaced in the UI rather than thrown, so a typo doesn't blank the app. */
function validate(db) {
  const issues = [];

  for (const ex of db.exercises) {
    for (const id of [...(ex.primaryMuscles ?? []), ...(ex.secondaryMuscles ?? [])]) {
      if (!db.muscleById[id]) issues.push(`exercise "${ex.id}" → unknown muscle "${id}"`);
    }
    for (const id of ex.alternatives ?? []) {
      if (!db.exerciseById[id]) issues.push(`exercise "${ex.id}" → unknown alternative "${id}"`);
    }
    if (!ex.primaryMuscles?.length) issues.push(`exercise "${ex.id}" has no primaryMuscles`);
  }

  const norm = (t) => (t ?? '').toLowerCase().split(/\s+/).join(' ').replace(/\.$/, '');

  for (const split of db.splits) {
    if (split.profileId && !db.profileById?.[split.profileId]) {
      issues.push(`split "${split.id}" → unknown profileId "${split.profileId}"`);
    }
    const dayIds = new Set(split.days.map(d => d.id));
    for (const id of split.cycle) {
      if (!dayIds.has(id)) issues.push(`split "${split.id}" cycle → unknown day "${id}"`);
    }
    // A split under a DIFFERENT profile references exercises that are
    // deliberately not loaded right now (see the safety note in profiles.json),
    // so its prescriptions can't be checked from here. Structural checks above
    // still apply; the exercise refs get validated whenever that profile loads.
    const splitProfile = split.profileId ?? db.profiles?.[0]?.id;
    if (db.profile && splitProfile !== db.profile.id) continue;
    for (const day of split.days) {
      for (const p of prescriptionsOf(day)) {
        if (!db.exerciseById[p.exerciseId]) {
          issues.push(`split "${split.id}"/${day.id} → unknown exercise "${p.exerciseId}"`);
        }
        if (p.supersetWith && !db.exerciseById[p.supersetWith]) {
          issues.push(`split "${split.id}"/${day.id} → unknown supersetWith "${p.supersetWith}"`);
        }
        // A prescription note repeating the exercise's own setupNotes or a cue
        // renders the same sentence twice in the session view.
        const ex = db.exerciseById[p.exerciseId];
        if (p.notes && ex) {
          const n = norm(p.notes);
          if (n === norm(ex.setupNotes) || (ex.cues ?? []).some(c => norm(c) === n)) {
            issues.push(
              `split "${split.id}"/${day.id} → note on "${p.exerciseId}" duplicates its own text`
            );
          }
        }
      }
    }
  }
  return issues;
}

/** Flattens a day's blocks into a single ordered prescription list. */
export function prescriptionsOf(day) {
  return (day.blocks ?? []).flatMap(b => b.items ?? []);
}

/** The plans to show someone: their own, not the built-in templates those were
 *  seeded from (which would list each starter twice, plus other people's).
 *  Falls back to everything before any plans have been folded in. */
export const visibleSplits = (db) => db.ownSplits ?? db.splits;

/** The plan in use, or null if the user has none. */
export function activeSplit(db, activeId) {
  const own = visibleSplits(db);
  return own.find(s => s.id === activeId) ?? own[0] ?? null;
}

/** Sets actually performed in one full rotation. Distinct from summing
 *  plannedWeeklySets, which counts a set once per muscle it works. */
export function plannedSetCount(split) {
  return (split?.cycle ?? []).reduce((total, id) => {
    const day = dayOf(split, id);
    return total + (day ? prescriptionsOf(day) : []).reduce((a, p) => a + (p.sets ?? 0), 0);
  }, 0);
}

export function dayOf(split, dayId) {
  return split.days.find(d => d.id === dayId) ?? null;
}

// ---------------------------------------------------------------------------
// Volume accounting
// ---------------------------------------------------------------------------

// Primary movers get a full set, secondary a half — the conventional way to
// count indirect work without ignoring it.
const PRIMARY_WEIGHT = 1.0;
const SECONDARY_WEIGHT = 0.5;

/** Planned weekly sets per muscle id for a split, assuming the full cycle is
 *  completed once per week. Answers "does this split actually hit rear delts?". */
export function plannedWeeklySets(db, split) {
  const totals = {};
  for (const dayId of split.cycle) {
    const day = dayOf(split, dayId);
    if (!day) continue;
    for (const p of prescriptionsOf(day)) {
      addSetsToMuscles(db, totals, p.exerciseId, p.sets);
    }
  }
  return totals;
}

/** Completed sets per muscle id across the given sessions. */
export function actualSets(db, sessions) {
  const totals = {};
  for (const session of sessions) {
    for (const entry of session.entries) {
      const done = entry.sets.filter(s => s.done).length;
      if (done) addSetsToMuscles(db, totals, entry.exerciseId, done);
    }
  }
  return totals;
}

function addSetsToMuscles(db, totals, exerciseId, sets) {
  const ex = db.exerciseById[exerciseId];
  if (!ex) return;
  for (const id of ex.primaryMuscles ?? []) {
    totals[id] = (totals[id] ?? 0) + sets * PRIMARY_WEIGHT;
  }
  for (const id of ex.secondaryMuscles ?? []) {
    totals[id] = (totals[id] ?? 0) + sets * SECONDARY_WEIGHT;
  }
}

/** Which days of which splits train this exercise — the reverse cross-reference. */
export function daysTraining(db, exerciseId) {
  const out = [];
  for (const split of visibleSplits(db)) {
    for (const day of split.days) {
      const p = prescriptionsOf(day).find(x => x.exerciseId === exerciseId);
      if (p) out.push({ split, day, prescription: p });
    }
  }
  return out;
}

/** Which exercises hit this muscle, split by primary vs secondary. */
export function exercisesForMuscle(db, muscleId) {
  return {
    primary: db.exercises.filter(e => e.primaryMuscles?.includes(muscleId)),
    secondary: db.exercises.filter(e => e.secondaryMuscles?.includes(muscleId))
  };
}

// ---------------------------------------------------------------------------
// Weeks, tonnage, PRs
// ---------------------------------------------------------------------------

/**
 * The date a week starts, as "YYYY-MM-DD", used as the bucket key.
 *
 * Deliberately NOT ISO week numbers. ISO weeks are Monday-based, which put a
 * Sunday session in the *previous* week — so a Sunday + Tuesday week counted as
 * one session, not two. Israel (and the US) start the week on Sunday. Keying by
 * the week's actual start date supports any weekStartsOn without a second
 * numbering scheme to get wrong.
 *
 * @param {string} dateStr  "YYYY-MM-DD" (local date)
 * @param {number} startsOn 0 = Sunday, 1 = Monday, … 6 = Saturday
 */
export function weekKey(dateStr, startsOn = 0) {
  const d = new Date(`${dateStr}T00:00:00`);
  const shift = (d.getDay() - startsOn + 7) % 7;
  d.setDate(d.getDate() - shift);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Adds `days` to a "YYYY-MM-DD" key, staying in local time. */
export function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function groupByWeek(sessions, startsOn = 0) {
  const weeks = new Map();
  for (const s of sessions) {
    const k = weekKey(s.date, startsOn);
    if (!weeks.has(k)) weeks.set(k, []);
    weeks.get(k).push(s);
  }
  return weeks;
}

export function tonnage(sessions) {
  let total = 0;
  for (const s of sessions) {
    for (const e of s.entries) {
      for (const set of e.sets) {
        if (set.done && set.weight && set.reps) total += set.weight * set.reps;
      }
    }
  }
  return total;
}

/** Epley estimate. Only meaningful in the 1-12 rep range; above that it
 *  overstates, so the UI labels it an estimate. */
export function e1rm(weight, reps) {
  if (!weight || !reps) return 0;
  return reps === 1 ? weight : weight * (1 + reps / 30);
}

/** Best e1RM per exercise, with the set that produced it. */
export function personalRecords(sessions) {
  const best = {};
  for (const s of sessions) {
    if (!s.completedAt) continue;
    for (const e of s.entries) {
      for (const set of e.sets) {
        if (!set.done || !set.weight || !set.reps) continue;
        const est = e1rm(set.weight, set.reps);
        if (!best[e.exerciseId] || est > best[e.exerciseId].e1rm) {
          best[e.exerciseId] = { e1rm: est, weight: set.weight, reps: set.reps, date: s.date };
        }
      }
    }
  }
  return best;
}

/** Consecutive weeks containing >= 1 session. The current week extends the streak
 *  once trained but doesn't break it before then — it isn't over yet. */
export function weekStreak(sessions, startsOn = 0) {
  const done = sessions.filter(s => s.completedAt);
  const weeks = new Set([...groupByWeek(done, startsOn).keys()]);
  if (!weeks.size) return 0;

  const today = new Date();
  let cursor = weekKey(
    `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`,
    startsOn
  );
  if (!weeks.has(cursor)) cursor = addDays(cursor, -7);
  let streak = 0;
  while (weeks.has(cursor)) {
    streak++;
    cursor = addDays(cursor, -7);
  }
  return streak;
}

/** Next day in the rotation after the last completed session. */
export function suggestNextDay(split, sessions) {
  const last = [...sessions].reverse().find(s => s.completedAt && s.splitId === split.id);
  if (!last) return split.cycle[0];
  const i = split.cycle.indexOf(last.dayId);
  return split.cycle[(i + 1) % split.cycle.length];
}
