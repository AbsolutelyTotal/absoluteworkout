// QA suite. Drives the real modules and the real DOM — no mocks, no test
// framework, no dependencies.
//
// Every case here corresponds to a bug that actually shipped, or to an
// invariant that would be expensive to get wrong (set logging, volume
// accounting, the constraint filter). Regression tests, not aspiration.
//
// SAFETY: the store reads and writes the same localStorage key the app uses, so
// the suite snapshots it up front and restores it in a finally block. Running
// these will not cost you your training log.

import * as store from '../src/store.js';
import { withUserPlans, outsideLibrary, starterPlansFor, readyForMore, demoFor, timedTarget, inSeconds } from '../src/data.js';
import { loadData, weekKey, addDays, groupByWeek, weekStreak, actualSets,
         plannedWeeklySets, tonnage, e1rm, personalRecords, prescriptionsOf,
         dayOf, visibleSplits, activeSplit, plannedSetCount } from '../src/data.js';
import { html, mount, safeImagePath, fmt } from '../src/ui.js';
import * as log from '../src/views/log.js';
import * as history from '../src/views/history.js';
import { initPicker } from '../src/views/picker.js';
import { initExerciseDetail } from '../src/views/exercise-detail.js';
import { chatConfigured, workoutContext, contextFor } from '../src/chat.js';
import { WORKOUT_CHAT_URL } from '../src/supabase-config.js';

const KEY = 'absoluteworkout.v1';
const results = [];
let currentGroup = '';

const group = (name) => { currentGroup = name; };
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ group: currentGroup, name, pass: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ group: currentGroup, name, pass: false, detail: err.message });
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    results.push({ group: currentGroup, name, pass: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ group: currentGroup, name, pass: false, detail: err.message });
  }
}

function eq(actual, expected, what = '') {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}expected ${b}, got ${a}`);
  return `${what}${b}`;
}
const ok = (cond, msg) => { if (!cond) throw new Error(msg); return msg; };
const wait = (ms = 0) => new Promise(r => setTimeout(r, ms));

/** Replace stored state and force the store to re-read it. */
function seed(state) {
  localStorage.setItem(KEY, JSON.stringify(state));
  return store.reload();
}
const baseSettings = { activeSplitId: 'core-3', unit: 'kg', weekStartsOn: 0, defaultSetTarget: [10, 20] };
const emptyState = () => ({ version: 1, settings: { ...baseSettings }, sessions: [] });

function session(date, dayId, entries, { completed = true } = {}) {
  return {
    id: `${date}-${dayId}`, date, splitId: 'core-3', dayId,
    startedAt: `${date}T10:00:00.000Z`,
    ...(completed ? { completedAt: `${date}T11:00:00.000Z` } : {}),
    entries
  };
}

export async function run(scratch) {
  const snapshot = localStorage.getItem(KEY);
  try {
    const db = await loadData();
    initPicker();
    initExerciseDetail();

    // ---------------------------------------------------------------- data
    group('Data integrity');

    check('every exercise muscle id exists', () => {
      const bad = db.exercises.flatMap(e =>
        [...(e.primaryMuscles ?? []), ...(e.secondaryMuscles ?? [])]
          .filter(id => !db.muscleById[id]).map(id => `${e.id}->${id}`));
      return eq(bad, [], 'dangling: ');
    });
    check('every alternative id exists', () => {
      const bad = db.exercises.flatMap(e =>
        (e.alternatives ?? []).filter(id => !db.exerciseById[id]).map(id => `${e.id}->${id}`));
      return eq(bad, [], 'dangling: ');
    });
    check('every prescription id exists', () => {
      const bad = db.splits.flatMap(s => s.days.flatMap(d => prescriptionsOf(d)
        .filter(p => !db.exerciseById[p.exerciseId]).map(p => `${s.id}/${d.id}->${p.exerciseId}`)));
      return eq(bad, [], 'dangling: ');
    });
    check('variants are well formed, and ids are unique', () => {
      const bad = db.exercises.filter(e => e.variants && (!e.variantLabel
        || new Set(e.variants.map(v => v.id)).size !== e.variants.length
        || e.variants.some(v => !v.id || !v.name))).map(e => e.id);
      eq(new Set(db.exercises.map(e => e.id)).size, db.exercises.length, 'unique exercise ids: ');
      return eq(bad, [], 'bad variants: ');
    });
    check('loader reports no issues', () => eq(db.issues, [], 'issues: '));
    check('every muscle and exercise entry has an id', () => {
      // Guards against documentation or comments being smuggled into a data
      // array, which would render as a nameless row and index under `undefined`.
      const bad = [
        ...db.muscles.filter(m => !m.id).map(() => 'muscle without id'),
        ...db.exercises.filter(e => !e.id).map(() => 'exercise without id')
      ];
      eq(bad, [], 'entries: ');
      return eq(db.muscleById['undefined'], undefined, 'undefined key: ');
    });
    check('every exercise renders something (image or icon/equipment fallback)', () => {
      // Not every exercise has generated art yet (newly-vetted ones fall back to
      // a line icon, same as the extended library). What must hold: nothing
      // renders blank — equipmentIcon needs an image, an icon key, or equipment.
      const blank = db.exercises
        .filter(e => !e.image && !e.icon && !(e.equipment && e.equipment.length))
        .map(e => e.id);
      return eq(blank, [], 'no visual affordance: ');
    });
    await checkAsync('every declared image actually resolves', async () => {
      // The previous version of this case only checked the field was present,
      // so a path pointing at a file that had never been generated passed.
      const results = await Promise.all(db.exercises.filter(e => e.image).map(async e => {
        const r = await fetch(e.image, { method: 'HEAD' }).catch(() => ({ ok: false }));
        return r.ok ? null : e.image;
      }));
      const missingMuscles = await Promise.all(db.muscles.map(async m => {
        if (!m.image) return null;
        const r = await fetch(m.image, { method: 'HEAD' }).catch(() => ({ ok: false }));
        return r.ok ? null : m.image;
      }));
      return eq([...results, ...missingMuscles].filter(Boolean), [], '404: ');
    });

    group('Plans and sessions');
    check('startSession carries supersetWith onto the entry (Log can show it)', () => {
      seed(emptyState());
      store.startSession('core-3', 'push', [{ exerciseId: 'cable-curl', sets: 3, supersetWith: 'tricep-pushdown' }]);
      const e = store.activeSession().entries.find(x => x.exerciseId === 'cable-curl');
      return eq(e.supersetWith, 'tricep-pushdown', 'superset kept: ');
    });
    check('outsideLibrary flags prescriptions not in the loaded library', () => {
      const fakeDb = { exerciseById: { squat: {}, row: {} } };
      const out = outsideLibrary(fakeDb, [{ exerciseId: 'squat' }, { exerciseId: 'deadlift' }, { exerciseId: 'row' }]);
      return eq(out.map(p => p.exerciseId), ['deadlift'], 'flagged: ');
    });
    check('starter plans seed as valid, deterministic-id plans', () => {
      seed(emptyState());
      const s = starterPlansFor(db);
      eq(s.length, db.splits.length, 'one per template: ');
      ok(s.every(p => p.id.startsWith('starter-') && p.id !== 'core-3'), 'starter- ids, no built-in collision');
      for (const p of s) store.savePlan(p);   // savePlan throws if invalid
      eq(store.getPlans().length, s.length, 'all seeded: ');
      for (const p of s) if (!store.getPlans().some(q => q.id === p.id)) store.savePlan(p);   // re-seed same ids
      return eq(store.getPlans().length, s.length, 'no duplicates on re-seed: ');
    });
    check('seedPlan never overwrites, and a re-seed cannot clobber a real edit', () => {
      seed(emptyState());
      const [s] = starterPlansFor(db);
      store.seedPlan(s);
      store.savePlan({ ...store.getPlans()[0], name: 'Edited' });   // user edit → newer updatedAt
      store.seedPlan(s);                                            // same-device re-seed → no-op
      eq(store.getPlans().find(p => p.id === s.id).name, 'Edited', 'same-device re-seed no-op: ');
      // another device re-seeds pristine (sentinel-old) via a pull
      store.mergePlans([{ ...s, deleted: false, updatedAt: '2000-01-01T00:00:00.000Z' }]);
      return eq(store.getPlans().find(p => p.id === s.id).name, 'Edited', 'edit survives cross-device re-seed: ');
    });
    // ------------------------------------------------------------- weeks
    group('Week bucketing (the Sunday bug)');

    check('Sunday and Tuesday share a Sunday-start week', () => {
      eq(weekKey('2026-08-16', 0), '2026-08-16', 'sun: ');
      return eq(weekKey('2026-08-18', 0), '2026-08-16', 'tue: ');
    });
    check('Monday-start would have split them (documents the old bug)', () =>
      ok(weekKey('2026-08-16', 1) !== weekKey('2026-08-18', 1),
         'Monday-start should put Sunday in the previous week'));
    check('Saturday is the last day of a Sunday-start week', () =>
      eq(weekKey('2026-08-22', 0), '2026-08-16'));
    check('the next Sunday starts a new week', () =>
      eq(weekKey('2026-08-23', 0), '2026-08-23'));
    check('groupByWeek counts both sessions in one week', () => {
      const ss = [session('2026-08-16', 'push', []), session('2026-08-18', 'pull', [])];
      const w = groupByWeek(ss, 0);
      eq(w.size, 1, 'weeks: ');
      return eq(w.get('2026-08-16').length, 2, 'sessions in week: ');
    });
    check('addDays crosses a month boundary', () => eq(addDays('2026-08-30', 7), '2026-09-06'));
    check('weekStreak counts consecutive weeks only', () => {
      const today = new Date();
      const k = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      const thisWeek = weekKey(k(today), 0);
      const ss = [session(thisWeek, 'push', []), session(addDays(thisWeek, -7), 'pull', []),
                  session(addDays(thisWeek, -28), 'legs', [])];   // gap
      return eq(weekStreak(ss, 0), 2, 'streak: ');
    });

    // ---------------------------------------------------------- accounting
    group('Volume accounting');

    check('primary counts 1.0, secondary 0.5', () => {
      // machine-chest-press: primary mid-chest, secondary front-delts + triceps
      const ss = [session('2026-08-16', 'push', [
        { exerciseId: 'machine-chest-press', sets: [
          { weight: 50, reps: 10, done: true }, { weight: 50, reps: 9, done: true }] }])];
      const v = actualSets(db, ss);
      eq(v['mid-chest'], 2, 'primary: ');
      return eq(v['front-delts'], 1, 'secondary (2 x 0.5): ');
    });
    check('unticked sets contribute no volume', () => {
      const ss = [session('2026-08-16', 'push', [
        { exerciseId: 'machine-chest-press', sets: [
          { weight: 50, reps: 10, done: true }, { weight: 50, reps: 9, done: false }] }])];
      return eq(actualSets(db, ss)['mid-chest'], 1, 'primary: ');
    });
    check('tonnage is weight x reps over done sets only', () => {
      const ss = [session('2026-08-16', 'push', [
        { exerciseId: 'machine-chest-press', sets: [
          { weight: 50, reps: 10, done: true }, { weight: 100, reps: 10, done: false }] }])];
      return eq(tonnage(ss), 500);
    });
    check('e1rm: a single is its own max', () => eq(e1rm(100, 1), 100));
    check('e1rm rises with reps (Epley)', () => ok(e1rm(100, 10) > 100, 'should exceed the load'));
    check('planned weekly sets are non-empty for the 3-day split', () => {
      const p = plannedWeeklySets(db, db.splitById['core-3']);
      return ok(Object.keys(p).length > 5, `got ${Object.keys(p).length} muscles`);
    });
    check('lower-back has no target (deliberately untrained)', () =>
      eq(db.muscleById['lower-back'].weeklySetTarget, null));
    check('personalRecords ignores in-progress sessions', () => {
      const ss = [session('2026-08-16', 'push', [
        { exerciseId: 'machine-chest-press', sets: [{ weight: 200, reps: 5, done: true }] }],
        { completed: false })];
      return eq(Object.keys(personalRecords(ss)), []);
    });

    // ------------------------------------------------------------- escaping
    group('Rendering safety');

    check('html tag escapes interpolated markup', () => {
      const el = mount(document.createElement('div'), html`<span>${'<img src=x onerror=alert(1)>'}</span>`);
      eq(el.querySelectorAll('img').length, 0, 'img injected: ');
      return ok(el.textContent.includes('<img'), 'should appear as literal text');
    });
    check('mount strips on* attributes from literal markup', () => {
      // `onclick` here is part of the static template, not an interpolation, so
      // escaping doesn't catch it — scrub() must.
      const el = mount(document.createElement('div'), html`<div onclick="x()">hi</div>`);
      return eq(el.querySelector('div')?.getAttribute('onclick'), null, 'onclick: ');
    });
    check('mount strips script tags', () => {
      const el = mount(document.createElement('div'), html`<div><script>window.x=1</script>hi</div>`);
      return eq(el.querySelectorAll('script').length, 0, 'scripts: ');
    });
    check('scrub blocks javascript: even with an embedded tab/newline', () => {
      // The URL parser ignores whitespace/C0 chars in the scheme, so
      // "java\tscript:" runs — the filter must collapse them before testing.
      const bad = [];
      for (const url of ['javascript:alert(1)', 'java\tscript:alert(1)', 'jav\nascript:alert(1)', '\u0001javascript:alert(1)', 'vbscript:x']) {
        const el = mount(document.createElement('div'), html`<a href="${url}">x</a>`);
        if (el.querySelector('a')?.getAttribute('href') != null) bad.push(url);
      }
      // a legitimate URL must survive
      const okEl = mount(document.createElement('div'), html`<a href="${'https://example.com/'}">x</a>`);
      ok(okEl.querySelector('a')?.getAttribute('href') === 'https://example.com/', 'real URL kept');
      return eq(bad, [], 'dangerous schemes that survived: ');
    });
    check('safeImagePath accepts relative and rejects off-origin/traversal', () => {
      const cases = [
        ['assets/exercises/x.jpg', 'assets/exercises/x.jpg'],
        ['//evil.com/x.jpg', ''],
        ['/etc/passwd', ''],
        ['http://evil/x.jpg', ''],
        ['../../secret.jpg', ''],
        ['x" onerror="y', '']
      ];
      const bad = cases
        .filter(([v, want]) => safeImagePath(v) !== want)
        .map(([v]) => `${v} -> ${JSON.stringify(safeImagePath(v))}`);
      return eq(bad, [], 'mismatches: ');
    });

    // --------------------------------------------------------------- store
    group('Session lifecycle');

    await checkAsync('start creates one entry per prescription with the right set count', async () => {
      seed(emptyState());
      const day = dayOf(db.splitById['core-3'], 'push');
      const ps = prescriptionsOf(day);
      const s = store.startSession('core-3', 'push', ps);
      eq(s.entries.length, ps.length, 'entries: ');
      return eq(s.entries.map(e => e.sets.length), ps.map(p => p.sets), 'set counts: ');
    });
    check('a second start does not create a second session', () => {
      const before = store.getSessions().length;
      store.startSession('core-3', 'pull', []);
      return eq(store.getSessions().length, before, 'sessions: ');
    });
    check('addSet appends exactly one and carries the weight forward', () => {
      const s = store.activeSession();
      const id = s.entries[0].exerciseId;
      store.updateSet(s.id, id, 0, { weight: 60, reps: 8, done: true });
      const before = s.entries[0].sets.length;
      store.addSet(s.id, id);
      eq(store.activeSession().entries[0].sets.length, before + 1, 'count: ');
      const last = store.activeSession().entries[0].sets.at(-1);
      return eq(last.weight, 60, 'carried weight: ');
    });
    check('addExercise refuses a duplicate', () => {
      const s = store.activeSession();
      store.addExercise(s.id, 'seated-calf-raise', 3);
      const n = store.activeSession().entries.length;
      store.addExercise(s.id, 'seated-calf-raise', 3);
      return eq(store.activeSession().entries.length, n, 'entries: ');
    });
    check('removeExercise refuses once a set is ticked', () => {
      const s = store.activeSession();
      store.updateSet(s.id, 'seated-calf-raise', 0, { weight: 40, reps: 12, done: true });
      const res = store.removeExercise(s.id, 'seated-calf-raise');
      eq(res.removed, false, 'removed: ');
      return eq(res.reason, 'has-logged-sets', 'reason: ');
    });
    check('removeExercise succeeds with no ticked sets', () => {
      const s = store.activeSession();
      store.addExercise(s.id, 'plank-placeholder-none', 1);   // unknown id is fine for store
      const res = store.removeExercise(s.id, 'plank-placeholder-none');
      return eq(res.removed, true);
    });
    check('substitute re-points the entry and records substitutedFor', () => {
      const s = store.activeSession();
      store.substitute(s.id, 'machine-chest-press', 'pec-deck-fly');
      const e = store.activeSession().entries.find(x => x.exerciseId === 'pec-deck-fly');
      ok(e, 'swapped entry should exist');
      return eq(e.substitutedFor, 'machine-chest-press', 'substitutedFor: ');
    });
    check('finish drops unticked sets and empty entries', () => {
      const s = store.activeSession();
      store.finishSession(s.id);
      const done = store.getSessions().find(x => x.id === s.id);
      ok(done.completedAt, 'should be completed');
      const anyUnticked = done.entries.some(e => e.sets.some(x => !x.done));
      eq(anyUnticked, false, 'unticked remaining: ');
      return eq(done.entries.every(e => e.sets.length > 0), true, 'no empty entries: ');
    });
    check('lastPerformance finds the most recent completed set', () => {
      const lp = store.lastPerformance('seated-calf-raise');
      ok(lp, 'should find history');
      return eq(lp.sets[0].weight, 40, 'weight: ');
    });
    check('export/import round-trips without duplicating', () => {
      const json = store.exportJSON();
      const n = store.getSessions().length;
      const r = store.importJSON(json, { merge: true });
      eq(store.getSessions().length, n, 'sessions after re-import: ');
      return eq(r.added, 0, 'added: ');
    });
    check('corrupt payload does not wipe state', () => {
      localStorage.setItem(KEY, '{not json');
      const st = store.reload();
      eq(st.sessions.length, 0, 'sessions: ');
      const quarantined = Object.keys(localStorage).some(k => k.startsWith(`${KEY}.corrupt.`));
      return ok(quarantined, 'a copy should be quarantined, not discarded');
    });

    // ---- ingest hardening: a malformed session must never reach a render ----
    check('mergeSessions drops malformed rows and does not throw', () => {
      seed(emptyState());
      // startedAt missing -> the old localeCompare sort threw here; splitId as a
      // prototype key -> a truthy Object.prototype that crashed the Plan view.
      const r = store.mergeSessions([
        { id: 'ok', startedAt: '2026-01-02T10:00:00Z', date: '2026-01-02', splitId: 'core-3', dayId: 'push', entries: [], completedAt: '2026-01-02T11:00:00Z' },
        { id: 'no-start', date: '2026-01-01', entries: [] },
        { id: 'no-entries', startedAt: '2026-01-01T00:00:00Z' },
        { id: 'proto', startedAt: '2026-01-01T00:00:00Z', splitId: '__proto__', entries: [] },
        { startedAt: '2026-01-01T00:00:00Z', entries: [] }
      ]);
      eq(store.getSessions().length, 1, 'only the valid row admitted: ');
      return eq(r.added, 1, 'added: ');
    });
    // ---- deletion tombstones: a deleted session must not resurrect via sync ----
    check('deleteSession drops it locally and records a tombstone', () => {
      seed({ ...emptyState(), sessions: [session('2026-02-01', 'push', []), session('2026-02-02', 'pull', [])] });
      store.deleteSession('2026-02-01-push');
      eq(store.getSessions().map(s => s.id), ['2026-02-02-pull'], 'remaining: ');
      return eq(store.getDeletedIds(), ['2026-02-01-push'], 'tombstones: ');
    });
    check('mergeSessions will not re-admit a tombstoned id (no resurrection)', () => {
      seed({ ...emptyState(), sessions: [session('2026-02-02', 'pull', [])], deletedIds: ['2026-02-01-push'] });
      // Exactly the bug: the deleted session comes back from a cloud pull.
      const r = store.mergeSessions([session('2026-02-01', 'push', []), session('2026-02-03', 'legs', [])]);
      ok(!store.getSessions().some(s => s.id === '2026-02-01-push'), 'tombstoned row stays out');
      return eq(r.added, 1, 'only the untombstoned new row added: ');
    });
    check('mergeTombstones purges a matching local session', () => {
      seed({ ...emptyState(), sessions: [session('2026-02-01', 'push', []), session('2026-02-02', 'pull', [])] });
      const r = store.mergeTombstones(['2026-02-01-push']);
      eq(r.added, 1, 'new tombstone: ');
      return eq(store.getSessions().map(s => s.id), ['2026-02-02-pull'], 'purged local copy: ');
    });
    // ---- plans: user-created plans, merged into db like built-in splits ----
    const plan = (id, name, updatedAt) => ({
      id, name, profileId: 'l5s1', cycle: ['d1'],
      days: [{ id: 'd1', name: 'Day 1', blocks: [{ name: '', items: [] }] }],
      updatedAt, deleted: false
    });
    check('savePlan stamps updatedAt and stores the plan', () => {
      seed(emptyState());
      const p = store.savePlan(plan('p1', 'My Plan'));
      ok(typeof p.updatedAt === 'string' && p.updatedAt, 'updatedAt stamped');
      ok(p.deleted === false, 'not deleted');
      return eq(store.getPlans().map(x => x.id), ['p1'], 'stored: ');
    });
    check('mergePlans is last-write-wins by updatedAt', () => {
      seed({ ...emptyState(), plans: [plan('p1', 'Old', '2026-01-01T00:00:00Z')] });
      store.mergePlans([plan('p1', 'New', '2026-02-01T00:00:00Z')]);
      eq(store.getPlans().find(p => p.id === 'p1').name, 'New', 'newer wins: ');
      store.mergePlans([plan('p1', 'Older', '2025-01-01T00:00:00Z')]);   // stale must not overwrite
      return eq(store.getPlans().find(p => p.id === 'p1').name, 'New', 'older ignored: ');
    });
    check('deletePlan soft-deletes so the removal can propagate', () => {
      seed({ ...emptyState(), plans: [plan('p1', 'X', '2026-01-01T00:00:00Z')] });
      store.deletePlan('p1');
      const p = store.getPlans().find(x => x.id === 'p1');
      ok(p && p.deleted === true, 'flagged deleted, still present for sync');
      return ok(p.updatedAt > '2026-01-01T00:00:00Z', 'updatedAt bumped');
    });
    check('isValidPlan rejects malformed plans', () => {
      const T = '2026-01-01T00:00:00Z';
      ok(!store.isValidPlan(null), 'null');
      ok(!store.isValidPlan({ id: '', updatedAt: T, name: 'n', cycle: [], days: [] }), 'empty id');
      ok(!store.isValidPlan({ id: '__proto__', updatedAt: T, name: 'n', cycle: [], days: [] }), 'proto id');
      ok(!store.isValidPlan({ id: 'p', updatedAt: T, name: 'n', cycle: [], days: [{}] }), 'day without id');
      ok(!store.isValidPlan({ id: 'p', updatedAt: T, name: 'n', days: [] }), 'missing cycle');
      ok(!store.isValidPlan({ id: 'p', updatedAt: 'not-a-date', name: 'n', cycle: [], days: [] }), 'non-date updatedAt');
      ok(!store.isValidPlan({ id: 'p', updatedAt: T, name: 'n', cycle: [], days: Array(31).fill({ id: 'd', blocks: [] }) }), 'too many days');
      ok(!store.isValidPlan({ id: 'p', updatedAt: T, name: 'n', cycle: [], days: [{ id: 'd', blocks: [{ items: [{ exerciseId: '__proto__' }] }] }] }), 'proto exerciseId');
      return ok(store.isValidPlan(plan('p', 'n', T)), 'a well-formed plan is accepted');
    });
    check('mergePlans: on an updatedAt tie a deletion wins (convergence)', () => {
      const T = '2026-03-01T00:00:00Z';
      seed({ ...emptyState(), plans: [plan('p1', 'Edited', T)] });   // local edit at T
      store.mergePlans([{ ...plan('p1', 'Edited', T), deleted: true }]);   // remote delete at same T
      return ok(store.getPlans().find(p => p.id === 'p1')?.deleted === true, 'delete wins the tie');
    });
    check('withUserPlans never lets a plan shadow a built-in split', () => {
      const db = { builtinSplits: [{ id: 'core-3', name: 'Built-in' }], splits: [{ id: 'core-3', name: 'Built-in' }], splitById: {} };
      withUserPlans(db, [plan('core-3', 'Evil', '2026-01-01T00:00:00Z')]);
      return eq(db.splitById['core-3'].name, 'Built-in', 'built-in is preserved: ');
    });
    check('getLivePlans returns only non-deleted valid plans', () => {
      seed({ ...emptyState(), plans: [
        plan('a', 'A', '2026-01-01T00:00:00Z'),
        { ...plan('b', 'B', '2026-01-01T00:00:00Z'), deleted: true },
        { id: 'c', updatedAt: 'nope' }                       // invalid
      ] });
      return eq(store.getLivePlans().map(p => p.id), ['a'], 'only the live valid one: ');
    });
    check('contextFor builds a context for every tab without throwing', () => {
      seed({ ...emptyState(), sessions: [{
        id: 's1', date: '2026-05-01', splitId: 'core-3', dayId: 'push',
        startedAt: '2026-05-01T10:00:00.000Z', completedAt: '2026-05-01T11:00:00.000Z',
        entries: [{ exerciseId: 'incline-db-press', sets: [{ weight: 40, reps: 8, done: true }] }]
      }] });
      for (const v of ['plan', 'log', 'history', 'library']) {
        ok(contextFor(v, db)?.view === v, `${v} context built`);
      }
      // Regressor: personalRecords returns an object keyed by id, not an array,
      // so the history summary used to throw on .slice().
      const hist = contextFor('history', db);
      return ok(Array.isArray(hist.history?.prs) && hist.history.prs.length >= 1, 'history PRs computed');
    });
    check('withUserPlans folds non-deleted plans into db.splits', () => {
      const db = { splits: [{ id: 'core-3', name: 'Built-in' }], splitById: { 'core-3': { id: 'core-3' } } };
      const merged = withUserPlans(db, [plan('p1', 'Mine', 'x')]);
      ok(merged.splitById['p1'], 'user plan reachable via splitById');
      return eq(merged.splits.map(s => s.id).sort(), ['core-3', 'p1'], 'splits: ');
    });
    check('withUserPlans rebuilds from built-ins so a removed plan drops out', () => {
      const db = { builtinSplits: [{ id: 'core-3' }], splits: [{ id: 'core-3' }], splitById: { 'core-3': { id: 'core-3' } } };
      withUserPlans(db, [plan('p1', 'Mine', 'x')]);
      ok(db.splitById['p1'], 'plan present after first apply');
      withUserPlans(db, []);                       // re-apply with it removed
      ok(!db.splitById['p1'], 'plan gone after re-apply without it');
      return eq(db.splits.map(s => s.id), ['core-3'], 'only the built-in remains: ');
    });
    check('a malformed active session cannot be imported (no boot brick)', () => {
      seed(emptyState());
      // An in-progress session (no completedAt) with no entries is exactly what
      // threw in the Log view during boot, before export was wired.
      const bad = JSON.stringify({ version: 1, settings: { ...baseSettings },
        sessions: [{ id: 'x', startedAt: '2026-01-01T00:00:00Z', date: '2026-01-01', splitId: 'core-3', dayId: 'push' }] });
      store.importJSON(bad, { merge: false });
      eq(store.getSessions().length, 0, 'malformed session rejected: ');
      return ok(store.activeSession() === null, 'no active session to brick on');
    });
    check('newer stored version boots fresh instead of blanking', () => {
      localStorage.setItem(KEY, JSON.stringify({ version: 999, sessions: [{ id: 'a' }] }));
      const st = store.reload();
      eq(st.sessions.length, 0, 'boots on defaults: ');
      const kept = Object.keys(localStorage).some(k => k.startsWith(`${KEY}.future.`));
      return ok(kept, 'newer data quarantined, not lost');
    });
    check('bodyweight and notes persist immediately', () => {
      seed(emptyState());
      const db2 = null; // not needed; use store directly
      const s0 = { id: 's', startedAt: '2026-01-01T00:00:00Z', date: '2026-01-01', splitId: 'core-3', dayId: 'push', entries: [] };
      store.mergeSessions([s0]);
      store.updateSessionMeta('s', { bodyweight: 78, notes: 'felt strong' });
      const st = store.reload();               // round-trip through localStorage
      const got = st.sessions.find(x => x.id === 's');
      eq(got.bodyweight, 78, 'bodyweight persisted: ');
      return eq(got.notes, 'felt strong', 'notes persisted: ');
    });

    // ------------------------------------------------------------- log view
    group('Log view interactions (the shipped bugs)');

    async function freshSession() {
      seed(emptyState());
      const ps = prescriptionsOf(dayOf(db.splitById['core-3'], 'push'));
      store.startSession('core-3', 'push', ps);
      log.render(scratch, db, { onFinish: () => {} });
      await wait(0);
      return scratch.querySelector('[data-exercise]');
    }

    await checkAsync('one click on + set adds exactly one set', async () => {
      let card = await freshSession();
      const before = card.querySelectorAll('input[data-field="weight"]').length;
      card.querySelector('[data-action="add-set"]').click();
      await wait(0);
      card = scratch.querySelector('[data-exercise]');
      return eq(card.querySelectorAll('input[data-field="weight"]').length, before + 1, 'rows: ');
    });

    await checkAsync('+ set still adds exactly one after five re-renders', async () => {
      await freshSession();
      for (let i = 0; i < 5; i++) { log.render(scratch, db, { onFinish: () => {} }); await wait(0); }
      const card = scratch.querySelector('[data-exercise]');
      const id = card.dataset.exercise;
      const before = store.activeSession().entries.find(e => e.exerciseId === id).sets.length;
      card.querySelector('[data-action="add-set"]').click();
      await wait(0);
      const after = store.activeSession().entries.find(e => e.exerciseId === id).sets.length;
      return eq(after - before, 1, 'sets added by one click: ');
    });

    await checkAsync('one click on the checkmark ticks exactly one set', async () => {
      const card = await freshSession();
      card.querySelector('[data-action="done"]').click();
      await wait(0);
      const id = card.dataset.exercise;
      return eq(store.activeSession().entries.find(e => e.exerciseId === id).sets[0].done, true);
    });

    await checkAsync('checkmark still works after five re-renders', async () => {
      await freshSession();
      for (let i = 0; i < 5; i++) { log.render(scratch, db, { onFinish: () => {} }); await wait(0); }
      const card = scratch.querySelector('[data-exercise]');
      const id = card.dataset.exercise;
      card.querySelector('[data-action="done"]').click();
      await wait(0);
      const stored = store.activeSession().entries.find(e => e.exerciseId === id).sets[0].done;
      const shown = scratch.querySelector('[data-exercise] [data-action="done"]').getAttribute('aria-pressed');
      eq(stored, true, 'stored: ');
      return eq(shown, 'true', 'aria-pressed: ');
    });

    await checkAsync('checkmark is idempotent per click (tick then untick)', async () => {
      const card = await freshSession();
      const btn = () => scratch.querySelector('[data-exercise] [data-action="done"]');
      btn().click(); await wait(0);
      btn().click(); await wait(0);
      const id = card.dataset.exercise;
      return eq(store.activeSession().entries.find(e => e.exerciseId === id).sets[0].done, false);
    });

    await checkAsync('typing a weight persists it', async () => {
      const card = await freshSession();
      const inp = card.querySelector('input[data-field="weight"]');
      inp.value = '72.5';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(0);
      const id = card.dataset.exercise;
      return eq(store.activeSession().entries.find(e => e.exerciseId === id).sets[0].weight, 72.5);
    });

    await checkAsync('a non-numeric weight is ignored rather than stored as NaN', async () => {
      const card = await freshSession();
      const inp = card.querySelector('input[data-field="weight"]');
      inp.value = 'abc';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(0);
      const id = card.dataset.exercise;
      const w = store.activeSession().entries.find(e => e.exerciseId === id).sets[0].weight;
      return ok(w === null || Number.isFinite(w), `got ${w}`);
    });

    await checkAsync('the per-set "last" column shows the previous session', async () => {
      seed({ version: 1, settings: { ...baseSettings }, sessions: [
        session('2026-08-16', 'push', [{ exerciseId: 'incline-db-press',
          sets: [{ weight: 30, reps: 8, done: true }] }]) ] });
      const ps = prescriptionsOf(dayOf(db.splitById['core-3'], 'push'));
      store.startSession('core-3', 'push', ps);
      log.render(scratch, db, { onFinish: () => {} });
      await wait(0);
      const card = [...scratch.querySelectorAll('[data-exercise]')]
        .find(c => c.dataset.exercise === 'incline-db-press');
      const prev = card.querySelector('.prev-set')?.textContent.trim();
      return eq(prev, '30kg×8');
    });

    await checkAsync('tapping the name opens the detail sheet with cues', async () => {
      await freshSession();
      const card = scratch.querySelector('[data-exercise]');
      card.querySelector('[data-action="detail"]').click();
      await wait(0);
      const d = document.getElementById('exercise-dialog');
      ok(d.open, 'dialog should be open');
      const cues = d.querySelectorAll('.cues li').length;
      d.close();
      return ok(cues > 0, `cues rendered: ${cues}`);
    });

    // --------------------------------------------------------------- picker
    group('Picker');

    await checkAsync('the picker excludes exercises already in the session', async () => {
      await freshSession();
      scratch.querySelector('[data-action="add-exercise"]').click();
      await wait(0);
      const d = document.getElementById('picker-dialog');
      const offered = [...d.querySelectorAll('[data-pick]')].map(b => b.dataset.pick);
      const present = store.activeSession().entries.map(e => e.exerciseId);
      const overlap = offered.filter(id => present.includes(id));
      d.close();
      return eq(overlap, [], 'overlap: ');
    });

    await checkAsync('the picker reaches every exercise, and no retired one', async () => {
      seed(emptyState());
      store.startSession('core-3', 'push', []);
      log.render(scratch, db, { onFinish: () => {} });
      scratch.querySelector('[data-action="add-exercise"]').click();
      await wait(0);
      const d = document.getElementById('picker-dialog');
      const seen = [...d.querySelectorAll('[data-pick]')].map(b => b.dataset.pick);
      d.close();
      eq(seen.includes('neutral-grip-pulldown'), false, 'retired offered: ');
      ok(['deadlift', 'back-squat', 'overhead-press'].every(id => seen.includes(id)), 'former restricted lifts offered');
      return eq(seen.length, db.exercises.length, 'offered: ');
    });

    await checkAsync('picker search preserves the caret (typing does not reverse)', async () => {
      await freshSession();
      scratch.querySelector('[data-action="add-exercise"]').click();
      await wait(0);
      const d = document.getElementById('picker-dialog');
      const type = async (val, caret) => {
        const inp = d.querySelector('[data-role="search"]');
        inp.value = val;
        inp.setSelectionRange(caret, caret);        // caret mid-string, as when typing
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(0);
      };
      // Simulate typing "row" then inserting 'w' after "ro": caret should land at 3,
      // not snap to 0 (which is what made real typing come out reversed).
      await type('row', 3);
      const after = d.querySelector('[data-role="search"]');
      const pos = after.selectionStart;
      d.close();
      return eq(pos, 3, 'caret after re-render: ');
    });

    await checkAsync('chat: hidden by default, context builder is compact and named', async () => {
      await freshSession();
      const sess = store.activeSession();
      const ctx = workoutContext(db, sess);
      eq(Object.keys(ctx).sort(), ['day','exercises','library','split'], 'context keys: ');
      ok(ctx.exercises.length > 0, 'context should list exercises');
      // Names must be the library display names, not the raw slug ids.
      const libNames = new Set(Object.values(db.exerciseById).map(e => e.name));
      const ids = new Set(Object.keys(db.exerciseById));
      const badName = ctx.exercises.find(x => !libNames.has(x.name) || ids.has(x.name));
      ok(!badName, `every exercise name resolved to a library name (offender: ${badName?.name})`);
      // Each exercise carries the muscles it trains (so swap-by-muscle works),
      // and sets carry only weight, reps (seconds when timed) and done.
      ok(ctx.exercises.every(x => Array.isArray(x.muscles)), 'every exercise lists muscles');
      const leaked = ctx.exercises.flatMap(x => x.sets.map(st => [x, st])).find(([x, st]) =>
        Object.keys(st).sort().join(',') !== (x.name === 'Pallof Press' ? 'done,seconds,weight' : 'done,reps,weight'));
      ok(!leaked, `set objects carry only weight/reps (or seconds)/done (offender: ${JSON.stringify(leaked)})`);
      // The library is sent whole, muscle-tagged, so a substitute can
      // be matched by muscle rather than limited to today's exercises.
      ok(ctx.library.length === db.exercises.length, 'library is complete');
      return ok(ctx.library.every(e => e.name && Array.isArray(e.muscles)),
                'library entries carry name + muscles');
    });

    // --------------------------------------------------------------- dialogs
    group('Dialogs');

    check('all dialogs are hidden while closed', () => {
      const bad = [];
      for (const id of ['picker-dialog', 'photo-dialog', 'backup-dialog', 'exercise-dialog']) {
        const d = document.getElementById(id);
        if (d.open) d.close();
        if (getComputedStyle(d).display !== 'none') bad.push(id);
      }
      return eq(bad, [], 'visible while closed: ');
    });
    check('no dialog text leaks into the page', () =>
      ok(!document.body.innerText.includes('Pick an exercise'),
         'the picker heading should not be on the page'));

    // --------------------------------------------------------------- history
    group('History view');

    await checkAsync('sessions this week counts a Sunday and a Tuesday as two', async () => {
      const today = new Date();
      const k = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      const sun = weekKey(k(today), 0);
      seed({ version: 1, settings: { ...baseSettings }, sessions: [
        session(sun, 'push', [{ exerciseId: 'machine-chest-press', sets: [{ weight: 50, reps: 10, done: true }] }]),
        session(addDays(sun, 2), 'pull', [{ exerciseId: 'lat-pulldown', sets: [{ weight: 50, reps: 10, done: true }] }])
      ]});
      history.render(scratch, db);
      await wait(0);
      const t = [...scratch.querySelectorAll('.tile')].find(x => x.textContent.includes('Sessions this week'));
      return eq(t.querySelector('.value').textContent.trim(), '2');
    });

    await checkAsync('the sessions tile is a button and expands the week', async () => {
      const t = [...scratch.querySelectorAll('.tile')].find(x => x.textContent.includes('Sessions this week'));
      eq(t.tagName, 'BUTTON', 'tag: ');
      t.click();
      await wait(0);
      return ok(scratch.textContent.includes('This week —'), 'week detail should open');
    });

    // ------------------------------------------------- data-safety regressions
    group('Data safety');

    check('a second user on the device never sees or inherits the first log', () => {
      localStorage.removeItem(`${KEY}.user.qa-A`); localStorage.removeItem(`${KEY}.user.qa-B`);
      seed({ ...emptyState(), sessions: [session('2026-08-16', 'push', [])] });
      store.claimFor('qa-A');                       // unowned data is adopted
      eq(store.getSessions().length, 1, 'A keeps the log: ');
      store.claimFor('qa-B');
      eq(store.getSessions().length, 0, 'B starts empty: ');
      store.claimFor('qa-A');
      eq(store.getSessions().length, 1, 'A gets it back: ');
      localStorage.removeItem(`${KEY}.user.qa-B`);
      return eq(store.reload().ownerId, 'qa-A', 'owner persisted: ');
    });
    check('a template refresh replaces an untouched starter but never an edit', () => {
      seed(emptyState());
      const [s] = starterPlansFor(db);
      store.seedPlan({ ...s, name: 'Old template' });
      const old = store.getPlans()[0];
      ok(store.refreshSeed(s, 2), 'untouched copy is refreshed');
      store.mergePlans([old]);                   // another device's older seed
      eq(store.getPlans()[0].name, s.name, 'refresh beats the old seed: ');
      store.savePlan({ ...s, name: 'Mine' });    // saved without a rev, as the old editor did
      eq(store.refreshSeed(s, 3), false, 'edited copy refreshed: ');
      return eq(store.getPlans()[0].name, 'Mine', 'edit survives: ');
    });
    check('swapping twice keeps the planned exercise, swapping back clears it', () => {
      seed(emptyState());
      const s = store.startSession('x', 'd', [
        { exerciseId: 'a', sets: 3, reps: '8', supersetWith: 'z' }, { exerciseId: 'z', sets: 3, reps: '8', supersetWith: 'a' }]);
      store.substitute(s.id, 'a', 'b');
      store.substitute(s.id, 'b', 'c');
      const [e, partner] = store.activeSession().entries;
      eq(e.substitutedFor, 'a', 'planned: ');
      eq(e.target.reps, '8', 'target kept: ');
      eq(partner.supersetWith, 'c', 'partner follows: ');
      store.substitute(s.id, 'c', 'a');
      return ok(!('substitutedFor' in e), 'no longer a swap');
    });
    check('a session keeps its names after its plan is gone', () => {
      seed(emptyState());
      const s = store.startSession('deadbeef0000', 'deadbeef', [], { splitName: 'My plan', dayName: 'Arms' });
      eq(store.sessionNames(db, s), { split: 'My plan', day: 'Arms' });
      return eq(store.sessionNames(db, { splitId: 'deadbeef0000', dayId: 'deadbeef' }).day, 'Deleted plan', 'older session: ');
    });
    await checkAsync('the service worker precaches every module the app imports', async () => {
      const sw = await fetch('sw.js', { cache: 'no-store' }).then(r => r.text());
      const seen = new Set(), queue = ['src/main.js'];
      while (queue.length) {
        const path = queue.pop();
        if (seen.has(path)) continue;
        seen.add(path);
        const src = await fetch(path, { cache: 'no-store' }).then(r => r.text());
        for (const [, rel] of src.matchAll(/^(?:import|\}).*?from '(\.[^']+)'/gm))
          queue.push(new URL(rel, `http://x/${path}`).pathname.slice(1));
      }
      ok(seen.size > 12, `walked ${seen.size} modules`);
      return eq([...seen].filter(p => !sw.includes(`'${p}'`)), [], 'not precached: ');
    });

    group('Forgotten workouts');
    const ago = (h) => new Date(Date.now() - h * 36e5);
    const open = (started, over = {}) => ({ ...session(store.localDate(started), 'push',
      [{ exerciseId: 'lat-pulldown', sets: [{ weight: 50, reps: 10, done: true }] }], { completed: false }),
      startedAt: started.toISOString(), ...over });
    check('stale means an earlier day AND hours without a tap', () => {
      const midnight = new Date(2026, 7, 17, 0, 30);
      eq(store.isStale(open(new Date(2026, 7, 16, 23, 30)), midnight), false, 'ran past midnight: ');
      eq(store.isStale(open(new Date(2026, 7, 16, 9, 0)), new Date(2026, 7, 16, 22, 0)), false, 'same day: ');
      const late = open(new Date(2026, 7, 16, 18, 0), { touchedAt: new Date(2026, 7, 16, 23, 50).toISOString() });
      eq(store.isStale(late, midnight), false, 'recently touched: ');
      return eq(store.isStale(late, new Date(2026, 7, 17, 9, 0)), true, 'next morning: ');
    });
    await checkAsync('the Log offers finish / continue / discard, and finishing keeps the day', async () => {
      const s = open(ago(30), { touchedAt: ago(29).toISOString() });
      seed({ ...emptyState(), sessions: [s] });
      const paint = () => log.render(scratch, db, { onFinish: () => {} });
      paint();
      const card = () => scratch.querySelector('[data-role="stale"]');
      ok(card(), 'prompt shown');
      card().querySelector('[data-action="resume"]').click();
      eq(card(), null, 'gone after Continue: ');
      seed({ ...emptyState(), sessions: [s] });
      paint();
      card().querySelector('[data-action="finish"]').click();
      const [saved] = store.getSessions();
      eq(saved.date, s.date, 'day: ');
      eq('touchedAt' in saved, false, 'bookkeeping kept: ');
      return eq(saved.completedAt, s.touchedAt, 'ended when last touched: ');
    });
    check('a workout can be moved to the day it was done, but not to the future', () => {
      seed({ ...emptyState(), sessions: [session('2026-08-18', 'pull', [])] });
      const s = store.startSession('core-3', 'push', []);
      eq(store.setSessionDate(s.id, addDays(store.localDate(), 1)), false, 'future: ');
      eq(store.setSessionDate(s.id, '2026-08-17'), true, 'past: ');
      eq(store.localDate(new Date(s.startedAt)), '2026-08-17', 'startedAt follows: ');
      return eq(store.getSessions().map(x => x.date), ['2026-08-17', '2026-08-18'], 'order: ');
    });

    group('Variants and progression');
    const pulldown = (date, variant, weight, exerciseId = 'lat-pulldown', reps = 10) => session(date, 'pull',
      [{ exerciseId, ...(variant ? { variant } : {}), sets: [1, 2, 3].map(() => ({ weight, reps, done: true })) }]);
    check('last time is per variant, and the last one used is preselected', () => {
      seed({ ...emptyState(), sessions: [pulldown('2026-08-10', null, 40), pulldown('2026-08-12', 'wide-bar', 60), pulldown('2026-08-14', 'single', 20)] });
      eq(store.lastPerformance('lat-pulldown', 'wide-bar').sets[0].weight, 60, 'wide: ');
      const vague = store.lastPerformance('lat-pulldown', 'underhand');
      eq([vague.sets[0].weight, vague.unspecified], [40, true], 'never used, falls back to unspecified: ');
      const s = store.startSession('core-3', 'pull', [{ exerciseId: 'lat-pulldown', sets: 3, reps: '8-10' }]);
      return eq(s.entries[0].variant, 'single', 'preselected: ');
    });
    check('neutral-grip pulldown history counts as the lat pulldown variant', () => {
      seed({ ...emptyState(), sessions: [pulldown('2026-08-10', null, 55, 'neutral-grip-pulldown')] });
      eq(store.lastPerformance('lat-pulldown', 'neutral-close').sets[0].weight, 55, 'as variant: ');
      eq(store.lastPerformance('neutral-grip-pulldown').sets[0].weight, 55, 'by old id: ');
      ok(db.exerciseById['neutral-grip-pulldown'], 'old id still loads');
      return eq(Object.keys(personalRecords(store.getSessions())), ['lat-pulldown|neutral-close'], 'record: ');
    });
    check('best sets are separate per variant', () => {
      const prs = personalRecords([pulldown('2026-08-10', 'wide-bar', 60), pulldown('2026-08-12', 'single', 25)]);
      return eq(Object.values(prs).map(p => [p.variant, p.weight]), [['wide-bar', 60], ['single', 25]]);
    });
    await checkAsync('choosing a variant in the Log saves it and updates "last"', async () => {
      seed({ ...emptyState(), sessions: [pulldown('2026-08-10', 'wide-bar', 60), pulldown('2026-08-12', 'single', 25)] });
      store.startSession('core-3', 'pull', [{ exerciseId: 'lat-pulldown', sets: 3, reps: '8-10' }]);
      log.render(scratch, db, { onFinish: () => {} });
      const select = () => scratch.querySelector('[data-role="variant"]');
      eq(select().value, 'single', 'shown: ');
      select().value = 'wide-bar';
      select().dispatchEvent(new Event('change', { bubbles: true }));
      eq(store.activeSession().entries[0].variant, 'wide-bar', 'saved: ');
      return eq(scratch.querySelector('.prev-set').textContent.trim(), '60kg×10', 'last: ');
    });
    check('the form demo follows the chosen variant', () => {
      const ex = db.exerciseById['lat-pulldown'];
      eq([demoFor(ex, 'wide-bar'), demoFor(ex), demoFor(undefined)], [ex.demoUrl, ex.demoUrl, undefined], 'default: ');
      return ok(demoFor(ex, 'neutral-close') !== ex.demoUrl, 'neutral has its own');
    });
    check('the add-weight hint needs two full sessions at the same weight', () => {
      const t = { sets: 3, reps: '8-10' };
      const s = (weight, reps = 10, n = 3) => Array.from({ length: n }, () => ({ weight, reps }));
      eq(readyForMore(t, [s(40), s(40)]), { weight: 40, reps: 10 }, 'ready: ');
      const no = [[s(40)], [s(40), s(37.5)], [s(40), s(40, 9)], [s(40), s(40, 10, 2)], [s(0), s(0)]];
      eq(no.map(x => readyForMore(t, x)), no.map(() => null), 'not ready: ');
      eq(readyForMore({ sets: 3, reps: '10-12 per side' }, [s(40, 12), s(40, 12)])?.reps, 12, 'per side: ');
      return eq(['30s', '20-30 s', 'AMRAP'].map(reps => readyForMore({ sets: 3, reps }, [s(40, 99), s(40, 99)])), [null, null, null], 'no rep target: ');
    });
    check('timed targets read in seconds', () => {
      eq(['10-12 per side', '12', '30', '20-40 per side', '30s', '1 min', 'AMRAP', undefined].map(timedTarget),
         ['20-30s per side', '20-30s', '30s', '20-40s per side', '30s', '1 min', 'AMRAP', ''], 'targets: ');
      eq(['30', '20-30', '30s', ''].map(inSeconds), ['30s', '20-30s', '30s', ''], 'typed: ');
      const s = (reps) => Array.from({ length: 3 }, () => ({ weight: 10, reps }));
      eq(readyForMore({ sets: 3, reps: '20-30s per side' }, [s(30), s(30)], true), { weight: 10, reps: 30 }, 'ready: ');
      const late = prescriptionsOf(db.splitById['core-3'].days[0]).find(p => p.exerciseId === 'pallof-press');
      eq(late.reps, '20-30s per side', 'template: ');
      const p = { id: 'x', name: 'x', cycle: ['d'], days: [{ id: 'd', name: 'D', blocks: [{ items: [
        { exerciseId: 'pallof-press', sets: 3, reps: '10-12 per side' }, { exerciseId: 'deadbug', sets: 3, reps: '10-12 per side' }] }] }] };
      return eq(prescriptionsOf(withUserPlans({ splits: [], builtinSplits: [] }, [p]).splitById.x.days[0]).map(i => i.reps),
        ['20-30s per side', '10-12 per side'], 'saved plan: ');
    });
    await checkAsync('a timed exercise logs seconds, and its old reps are not shown as seconds', async () => {
      seed({ ...emptyState(), sessions: [session('2026-08-10', 'push', [{ exerciseId: 'pallof-press', sets: [{ weight: 10, reps: 12, done: true }] }])] });
      eq(store.lastPerformance('pallof-press').sets[0], { weight: 10, reps: null, done: true }, 'old reps: ');
      const s = store.startSession('core-3', 'push', [{ exerciseId: 'pallof-press', sets: 1, reps: '20-30s per side' }, { exerciseId: 'plank', sets: 1, reps: '30s' }]);
      const paint = () => log.render(scratch, db, { onFinish: () => {} });
      paint();
      const card = (id) => scratch.querySelector(`[data-exercise="${id}"]`);
      eq([...card('pallof-press').querySelectorAll('.col-label')].map(x => x.textContent), ['kg', 'sec', 'last'], 'labels: ');
      eq(card('pallof-press').querySelector('.prev-set').textContent.trim(), '10kg', 'last: ');
      ok(/3 x|1 x 20-30s per side/.test(card('pallof-press').textContent), 'target');
      eq((card('pallof-press').textContent.match(/per side/g) ?? []).length, 1, 'says per side once: ');
      store.updateSet(s.id, 'pallof-press', 0, { weight: 10, reps: 30, done: true });
      store.updateSet(s.id, 'plank', 0, { reps: 45, done: true });
      store.finishSession(s.id);
      const now = store.getSessions().at(-1);
      eq(now.entries.map(e => e.timed), [true, true], 'marked: ');
      eq([personalRecords([now]), tonnage([now])], [{}, 0], 'no 1RM or volume: ');
      store.startSession('core-3', 'push', [{ exerciseId: 'plank', sets: 1, reps: '30s' }]);
      paint();
      eq(card('plank').querySelector('.prev-set').textContent.trim(), '45s', 'bodyweight hold: ');
      store.substitute(store.activeSession().id, 'plank', 'cable-crunch');
      paint();
      eq([store.activeSession().entries[0].timed, card('cable-crunch').querySelectorAll('.col-label')[1].textContent], [undefined, 'reps'], 'swapped to reps: ');
      return ok(!/30s/.test(card('cable-crunch').textContent), 'no seconds target on a counted exercise');
    });
    check('old limit notes disappear from plans, other notes stay', () => {
      const p = { id: 'x', name: 'x', cycle: ['d'], days: [{ id: 'd', name: 'D', notes: 'Leg press stops at 90° knee flexion — no exceptions.',
        blocks: [{ items: [{ exerciseId: 'seated-horizontal-leg-press', sets: 3, reps: '8', notes: 'Max 90° knee flexion.' }, { exerciseId: 'plank', sets: 3, reps: '30s', notes: 'Mine' }] }] }] };
      const day = withUserPlans({ splits: [], builtinSplits: [] }, [p]).splitById.x.days[0];
      return eq([day.notes, ...prescriptionsOf(day).map(i => i.notes)], [undefined, undefined, 'Mine']);
    });

    group('Display');
    check('rest times are exact', () =>
      eq([30, 60, 75, 90, 150, 120, 0, null].map(fmt.rest),
         ['30s rest', '1m rest', '1m 15s rest', '1m 30s rest', '2m 30s rest', '2m rest', '0s rest', '']));
    check('the streak survives the start of a new week', () => {
      const wk = weekKey(store.localDate(), 0);
      return eq(weekStreak([session(addDays(wk, -7), 'a', []), session(addDays(wk, -14), 'a', [])], 0), 2, 'streak: ');
    });
    await checkAsync("views list the user's own plans, not the templates", async () => {
      const d = withUserPlans(await loadData(), starterPlansFor(db));
      eq(visibleSplits(d).map(s => s.id), ['starter-core-3', 'starter-core-4', 'starter-noa-4']);
      eq(activeSplit(d, 'core-3').id, 'starter-core-3', 'stale active id: ');
      return eq(activeSplit(withUserPlans(d, []), 'core-3'), null, 'no plans: ');
    });
    await checkAsync('every tab renders when the user has no plans', async () => {
      seed({ ...emptyState(), sessions: [session(store.localDate(), 'push', [
        { exerciseId: 'lat-pulldown', sets: [{ weight: 1, reps: 1, done: true }] }])] });
      const d = withUserPlans(await loadData(), []);
      history.render(scratch, d);
      for (const v of ['plan', 'log', 'history', 'library']) contextFor(v, d);
      return ok(scratch.textContent.includes('1 / 0 sets'), 'history rendered');
    });
    check('planned sets count each set once', () => {
      const split = db.splitById['core-3'];
      return eq(plannedSetCount(split),
        split.days.flatMap(prescriptionsOf).reduce((a, p) => a + p.sets, 0), 'sets: ');
    });

    return results;
  } finally {
    // Always put the real log back, even if a case threw.
    if (snapshot === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, snapshot);
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(`${KEY}.corrupt.`)) localStorage.removeItem(k);
    }
    store.reload();
  }
}
