// Log — the mid-workout view. Optimised for one-handed use on a phone between
// sets: big tap targets, numeric keypads, last session's numbers visible so you
// know what to beat. Every keystroke persists; there is no save button.

import { html, mount, fmt, setText, CHECK_SVG } from '../ui.js';
import { dayOf, prescriptionsOf, readyForMore, demoFor, isTimed, timedTarget } from '../data.js';
import { equipmentIcon } from '../icons/equipment.js';
import { openPicker } from './picker.js';
import { openExerciseDetail } from './exercise-detail.js';
import * as store from '../store.js';

// #view persists across renders — mount() only swaps its children — so
// listeners bound to it accumulate. An even number of handler copies made every
// done-tap toggle twice and land back on false, losing the set. One controller
// per render, aborted on the next, guarantees exactly one live set of handlers.
let wiring = null;

export function render(root, db, { onFinish }) {
  wiring?.abort();
  wiring = new AbortController();
  const signal = wiring.signal;

  const session = store.activeSession();
  const settings = store.getSettings();
  // Structural changes (+set, swap) re-render; typing and ticking are patched
  // in place so an input never loses focus mid-set.
  const rerender = () => {
    const y = window.scrollY;
    render(root, db, { onFinish });
    window.scrollTo({ top: y });
  };

  if (!session) {
    mount(root, html`<div class="empty">
      No session in progress.
      <div class="hint">Start one from the Plan tab.</div>
    </div>`);
    return;
  }

  // The plan may have been edited or deleted since this session started. It is
  // only a fallback (for sessions older than the snapshot), never a requirement.
  const names = store.sessionNames(db, session);
  const split = db.splitById[session.splitId];
  const day = split ? dayOf(split, session.dayId) : null;
  const byId = Object.fromEntries((day ? prescriptionsOf(day) : []).map(p => [p.exerciseId, p]));

  const totalSets = session.entries.reduce((a, e) => a + e.sets.length, 0);
  const doneSets = session.entries.reduce((a, e) => a + e.sets.filter(s => s.done).length, 0);

  mount(root, html`
    <div class="stack">
      ${store.isStale(session) ? staleCard(session, doneSets) : ''}
      <div class="card">
        <div class="spread">
          <div>
            <h2>${names.day}</h2>
            <div class="ex-sub">${`${names.split} · started ${startedAt(session)}`}</div>
          </div>
          <span class="badge" data-role="counter">${`${doneSets}/${totalSets} sets`}</span>
        </div>
      </div>

      ${session.entries.map(entry => entryCard(db, session, entry, entry.target ?? byId[entry.substitutedFor ?? entry.exerciseId], settings))}

      <button class="btn add-exercise" type="button" data-action="add-exercise">
        + Add an exercise
      </button>

      <div class="card">
        <div class="section-label">Finish</div>
        <label class="ex-sub session-date">Workout day
          <input class="field" type="date" data-role="session-date" value="${session.date}" max="${store.localDate()}">
        </label>
        <div class="row" style="margin-top:10px">
          <input class="bw field" type="number" inputmode="decimal" step="0.1"
                 placeholder="${`Bodyweight (${settings.unit})`}"
                 value="${session.bodyweight ?? ''}" style="flex:1 1 140px">
        </div>
        <div class="row" style="margin-top:8px">
          <input class="notes field" type="text" placeholder="Session notes (optional)"
                 value="${session.notes ?? ''}" style="flex:1 1 100%">
        </div>
        <div class="row" style="margin-top:12px">
          <button class="btn primary" data-action="finish" ${doneSets === 0 ? 'disabled' : ''}>
            Finish session
          </button>
          <button class="btn danger" data-action="discard">Discard</button>
        </div>
        <div class="ex-sub" data-role="finish-hint" style="margin-top:8px">${finishHint(doneSets)}</div>
      </div>
    </div>
  `);

  wire(root, db, session, onFinish, rerender, signal);
}

/** A workout left open on an earlier day. It already counts for that day. */
function staleCard(session, doneSets) {
  const day = new Date(`${session.date}T00:00:00`);
  const daysAgo = Math.round((new Date(`${store.localDate()}T00:00:00`) - day) / 864e5);
  const when = daysAgo < 7 ? `${day.toLocaleDateString(undefined, { weekday: 'long' })}'s` : `your ${fmt.date(session.date)}`;
  return html`<div class="card" data-role="stale">
    <h3>${`You didn't finish ${when} workout`}</h3>
    <div class="ex-sub" style="margin-top:4px">
      ${doneSets ? `It will be saved under ${fmt.date(session.date)}.` : 'No sets were ticked.'}
    </div>
    <div class="row" style="margin-top:12px">
      ${doneSets ? html`<button class="btn primary" type="button" data-action="finish">Finish it</button>` : ''}
      <button class="btn" type="button" data-action="resume">Continue</button>
      <button class="btn danger" type="button" data-action="discard">Discard</button>
    </div>
  </div>`;
}

const finishHint = (done) =>
  (done === 0 ? 'Tick at least one set to finish.' : 'Unticked sets are dropped on finish.');

/** Repaints only the bits that depend on how many sets are done. */
function syncChrome(root, session) {
  const total = session.entries.reduce((a, e) => a + e.sets.length, 0);
  const done = session.entries.reduce((a, e) => a + e.sets.filter(s => s.done).length, 0);

  const counter = root.querySelector('[data-role="counter"]');
  if (counter) counter.textContent = `${done}/${total} sets`;

  for (const finish of root.querySelectorAll('[data-action="finish"]')) finish.disabled = done === 0;

  const hint = root.querySelector('[data-role="finish-hint"]');
  if (hint) hint.textContent = finishHint(done);
}

/** What this set was last time, shown per row. A single summary line above the
 *  grid was too easy to miss when you're mid-set and looking at one row. */
function prevSet(last, i, unit, timed) {
  const s = last?.sets?.[i];
  if (!s || s.weight == null && s.reps == null) return '';
  return setText(s, unit, timed);
}

function startedAt(session) {
  return new Date(session.startedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// The info dot is bound to the final word so it can't be widowed onto a line of
// its own when the name wraps.
function nameHead(name) {
  const i = name.lastIndexOf(' ');
  return i === -1 ? '' : name.slice(0, i + 1);
}
function nameTail(name) {
  const i = name.lastIndexOf(' ');
  return i === -1 ? name : name.slice(i + 1);
}

function entryCard(db, session, entry, prescription, settings) {
  const ex = db.exerciseById[entry.exerciseId];
  const name = ex?.name ?? entry.exerciseId;
  const last = store.lastPerformance(entry.exerciseId, entry.variant);
  const more = readyForMore(prescription, store.pastSets(entry.exerciseId, entry.variant), !!entry.timed);
  const count = entry.timed ? 'seconds' : 'reps';

  // The exercise was removed from the library after this session started.
  if (!ex) {
    return html`<div class="ex" data-exercise="${entry.exerciseId}">
      <div class="ex-head">
        <div class="ex-titles">
          <div class="ex-name">${entry.exerciseId}</div>
          <div class="ex-sub">No longer in the exercise library.</div>
        </div>
      </div>
      <div class="banner warn" style="margin:0 14px 14px">
        <span class="icon">!</span>
        <div>
          Removed from <code>data/exercises.json</code> since this session started.
          Existing sets are kept for history, but you can't log more here.
        </div>
      </div>
    </div>`;
  }

  return html`<div class="ex" data-exercise="${entry.exerciseId}">
    <div class="ex-head">
      <div class="ex-icons">
        ${equipmentIcon(ex)}
      </div>
      <div class="ex-titles">
        <button class="ex-name tappable-name" type="button" data-action="detail">
          ${nameHead(name)}${html`<span class="name-tail">${nameTail(name)}<span class="info-dot">i</span></span>`}
        </button>
        <div class="ex-sub">
          ${prescription ? targetText(prescription, entry) : entry.addedDuringSession ? 'added' : ''}
          ${prescription?.tempo ? ` · ${prescription.tempo}` : ''}
          ${ex?.unilateral && !/per side/.test(prescription?.reps) ? ' · per side' : ''}
        </div>
        ${entry.substitutedFor
          ? html`<div class="ex-sub">${`swapped in for ${db.exerciseById[entry.substitutedFor]?.name ?? entry.substitutedFor}`}</div>`
          : ''}
        ${entry.supersetWith
          ? html`<div class="ex-sub">${`superset with ${db.exerciseById[entry.supersetWith]?.name ?? entry.supersetWith}`}</div>`
          : ''}
        ${last ? html`<div class="ex-sub">${lastLine(last, settings.unit, entry.timed)}</div>` : ''}
        ${more ? html`<div class="more-hint">${`↑ ${more.reps}+ ${count} on every set at ${more.weight}${settings.unit}, twice in a row. Ready for a small step up?`}</div>` : ''}
        ${entry.addedDuringSession ? html`<div class="ex-sub">added this session</div>` : ''}
        ${demoFor(ex, entry.variant)
          ? html`<a class="demo-link" href="${demoFor(ex, entry.variant)}" target="_blank" rel="noopener">▶ form demo</a>`
          : ''}
      </div>
      <span class="ex-tools">
        <button class="tool-btn" type="button" data-action="swap" title="Swap this exercise"
                aria-label="${`Swap ${name}`}">⇄</button>
        ${entry.addedDuringSession ? html`
          <button class="tool-btn danger" type="button" data-action="remove"
                  title="Remove this exercise" aria-label="${`Remove ${name}`}">×</button>` : ''}
      </span>
    </div>

    ${ex.variants?.length ? html`<label class="variant ex-sub">${ex.variantLabel}
      <select class="field" data-role="variant">
        <option value="">not set</option>
        ${ex.variants.map(v => (v.id === entry.variant
          ? html`<option value="${v.id}" selected>${v.name}</option>`
          : html`<option value="${v.id}">${v.name}</option>`))}
      </select>
    </label>` : ''}

    <div class="sets-grid">
      <div></div>
      <div class="col-label">${settings.unit}</div>
      <div class="col-label">${entry.timed ? 'sec' : 'reps'}</div>
      <div></div>
      <div class="col-label prev">last</div>
      ${entry.sets.map((set, i) => html`
        <div class="idx">${i + 1}</div>
        <input type="number" inputmode="decimal" step="0.5" data-field="weight" data-set="${i}"
               class="${set.done ? 'logged' : ''}"
               value="${set.weight ?? ''}" placeholder="${placeholderFor(last, i, 'weight')}"
               aria-label="${`Set ${i + 1} weight`}">
        <input type="number" inputmode="numeric" step="1" data-field="reps" data-set="${i}"
               class="${set.done ? 'logged' : ''}"
               value="${set.reps ?? ''}" placeholder="${placeholderFor(last, i, 'reps')}"
               aria-label="${`Set ${i + 1} ${count}`}">
        <button class="set-done" type="button" data-action="done" data-set="${i}"
                aria-pressed="${String(set.done)}" aria-label="${`Mark set ${i + 1} done`}">
          ${CHECK_SVG}
        </button>
        <div class="prev-set">${prevSet(last, i, settings.unit, entry.timed)}</div>
      `)}
    </div>

    <div style="padding:0 14px 12px">
      <button class="btn sm" data-action="add-set">+ set</button>
    </div>
  </div>`;
}

/** Last session's numbers become the placeholder, so repeating a load is one tap. */
function placeholderFor(last, i, field) {
  const set = last?.sets?.[i];
  return set?.[field] != null ? String(set[field]) : '';
}

/** The plan's target. After a swap between a timed and a counted exercise the
 *  number belongs to the other kind, so it's converted or left out. */
function targetText(target, entry) {
  if (entry.timed) return `${target.sets} x ${timedTarget(target.reps)}`;
  if (entry.substitutedFor && isTimed(entry.substitutedFor)) return `${target.sets} sets`;
  return `${target.sets} x ${target.reps}`;
}

function lastLine(last, unit, timed) {
  const summary = last.sets
    .map(s => (timed ? setText(s, unit, true) : s.weight != null && s.reps != null ? `${s.weight}${unit}x${s.reps}` : '—'))
    .join('  ');
  return `last ${fmt.date(last.date)}${last.unspecified ? ' (type not recorded)' : ''}: ${summary}`;
}

function wire(root, db, session, onFinish, rerender, signal) {
  // Persist on input rather than on blur — a phone that sleeps mid-set must not
  // lose the number that was just typed.
  root.addEventListener('input', (e) => {
    const input = e.target.closest('input[data-field]');
    if (input) {
      const exerciseId = input.closest('[data-exercise]').dataset.exercise;
      const raw = input.value.trim();
      const value = raw === '' ? null : Number(raw);
      if (raw !== '' && !Number.isFinite(value)) return;
      store.updateSet(session.id, exerciseId, Number(input.dataset.set), { [input.dataset.field]: value });
      return;
    }
    const bw = e.target.closest('input.bw');
    if (bw) {
      const v = bw.value === '' ? null : Number(bw.value);
      if (bw.value !== '' && !Number.isFinite(v)) return;
      store.updateSessionMeta(session.id, { bodyweight: v });
      return;
    }
    const notes = e.target.closest('input.notes');
    if (notes) store.updateSessionMeta(session.id, { notes: notes.value });
  }, { signal });

  root.addEventListener('change', (e) => {
    const variant = e.target.closest('[data-role="variant"]');
    if (variant) {
      store.setVariant(session.id, variant.closest('[data-exercise]').dataset.exercise, variant.value);
      rerender();   // "last time" belongs to the variant
      return;
    }
    const date = e.target.closest('[data-role="session-date"]');
    // No re-render: it would close the phone's date picker between taps.
    if (date && !store.setSessionDate(session.id, date.value)) date.value = session.date;
  }, { signal });

  root.addEventListener('click', (e) => {
    const doneBtn = e.target.closest('[data-action="done"]');
    if (doneBtn) {
      const card = doneBtn.closest('[data-exercise]');
      const exerciseId = card.dataset.exercise;
      const i = Number(doneBtn.dataset.set);
      const entry = session.entries.find(x => x.exerciseId === exerciseId);
      const next = !entry.sets[i].done;

      // Ticking a set with an empty weight is normal for bodyweight work, but an
      // empty rep count means nothing was recorded — fill it from the placeholder.
      const patch = { done: next };
      if (next && entry.sets[i].reps == null) {
        const ph = card.querySelector(`input[data-field="reps"][data-set="${i}"]`)?.placeholder;
        if (ph) patch.reps = Number(ph);
      }
      if (next && entry.sets[i].weight == null) {
        const ph = card.querySelector(`input[data-field="weight"][data-set="${i}"]`)?.placeholder;
        if (ph) patch.weight = Number(ph);
      }
      store.updateSet(session.id, exerciseId, i, patch);

      // Reflect it immediately — the store notify only refreshes the tab strip,
      // so without this a tap gives no feedback at all.
      doneBtn.setAttribute('aria-pressed', String(next));
      for (const field of ['weight', 'reps']) {
        const input = card.querySelector(`input[data-field="${field}"][data-set="${i}"]`);
        if (!input) continue;
        if (patch[field] != null) input.value = String(patch[field]);
        input.classList.toggle('logged', next);
      }
      syncChrome(root, session);
      return;
    }

    const addBtn = e.target.closest('[data-action="add-set"]');
    if (addBtn) {
      store.addSet(session.id, addBtn.closest('[data-exercise]').dataset.exercise);
      rerender();
      return;
    }

    if (e.target.closest('[data-action="finish"]')) {
      // Reps typed but never ticked usually means a forgotten tick, not a skipped set.
      const unticked = session.entries.flatMap(x => x.sets).filter(x => !x.done && x.reps != null).length;
      if (unticked && !confirm(
        `${unticked} set${unticked === 1 ? ' has' : 's have'} numbers filled in but ${unticked === 1 ? "isn't" : "aren't"} ticked, and will be dropped. Finish anyway?`
      )) return;
      store.finishSession(session.id, { notes: session.notes, bodyweight: session.bodyweight });
      onFinish();
      return;
    }

    if (e.target.closest('[data-action="resume"]')) {
      store.resumeSession(session.id);
      rerender();
      return;
    }

    if (e.target.closest('[data-action="discard"]')) {
      if (confirm('Discard this session? Logged sets will be lost.')) {
        store.discardSession(session.id);
        onFinish();
      }
    }
  }, { signal });

  root.addEventListener('click', (e) => {
    const swapBtn = e.target.closest('[data-action="swap"]');
    if (swapBtn) {
      const fromId = swapBtn.closest('[data-exercise]').dataset.exercise;
      const ex = db.exerciseById[fromId];
      // Default the filter to what this exercise actually trains, so the first
      // thing you see is a like-for-like replacement rather than the whole library.
      const group = db.muscleById[(ex?.primaryMuscles ?? [])[0]]?.group ?? 'all';
      openPicker({
        db,
        title: `Swap ${ex?.name ?? fromId}`,
        group,
        exclude: session.entries.map(x => x.exerciseId),
        onPick: (toId) => {
          const logged = session.entries
            .find(x => x.exerciseId === fromId)?.sets.some(sx => sx.done);
          if (logged && !confirm(
            'You have already logged sets here. Swapping re-attributes them to the new exercise. Continue?'
          )) return;
          store.substitute(session.id, fromId, toId);
          rerender();
        }
      }, { signal });
      return;
    }

    const addBtn = e.target.closest('[data-action="add-exercise"]');
    if (addBtn) {
      openPicker({
        db,
        title: 'Add an exercise',
        group: 'all',
        exclude: session.entries.map(x => x.exerciseId),
        onPick: (id) => { store.addExercise(session.id, id, 3); rerender(); }
      }, { signal });
      return;
    }

    const detailBtn = e.target.closest('[data-action="detail"]');
    if (detailBtn) {
      const id = detailBtn.closest('[data-exercise]').dataset.exercise;
      openExerciseDetail(db.exerciseById[id], db);
      return;
    }

    const removeBtn = e.target.closest('[data-action="remove"]');
    if (removeBtn) {
      const id = removeBtn.closest('[data-exercise]').dataset.exercise;
      const res = store.removeExercise(session.id, id);
      if (!res.removed && res.reason === 'has-logged-sets') {
        alert('This exercise has logged sets. Untick them first if you really want it gone.');
        return;
      }
      rerender();
    }
  }, { signal });
}
