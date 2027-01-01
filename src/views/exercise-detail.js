// Exercise detail sheet — the big picture plus the cues, opened from the Log
// view by tapping an exercise name.
//
// This exists because mid-session is exactly when you need the setup reminder,
// and the Log view is deliberately stripped down to sets and numbers. Rather
// than crowd every card with cues, they live one tap away.

import { html, mount, prescriptionLine, safeImagePath } from '../ui.js';
import { daysTraining } from '../data.js';

/** Variants with a demo of their own, grouped by video: [url, [names]]. */
function variantDemos(ex) {
  const byUrl = new Map();
  for (const v of ex.variants ?? []) {
    if (v.demoUrl) byUrl.set(v.demoUrl, [...(byUrl.get(v.demoUrl) ?? []), v.name]);
  }
  return [...byUrl];
}

export function initExerciseDetail() {
  const d = document.getElementById('exercise-dialog');
  d.addEventListener('click', (e) => {
    if (e.target === d || e.target.closest('[data-action="close-detail"]')) d.close();
  });
}

export function openExerciseDetail(ex, db) {
  if (!ex) return;
  const d = document.getElementById('exercise-dialog');
  const muscleName = (id) => db.muscleById[id]?.name ?? id;
  const days = daysTraining(db, ex.id);

  mount(d.querySelector('[data-role="body"]'), html`
    <div class="spread" style="align-items:flex-start">
      <div style="min-width:0">
        <h3>${ex.name}</h3>
        <div class="ex-sub">
          ${(ex.primaryMuscles ?? []).map(muscleName).join(', ')}${ex.unilateral ? ' · per side' : ''}
        </div>
      </div>
      <button class="tool-btn" type="button" data-action="close-detail" aria-label="Close">×</button>
    </div>

    ${safeImagePath(ex.image)
      ? html`<img class="detail-photo" src="${safeImagePath(ex.image)}" alt="${ex.name}" loading="lazy">`
      : ''}

    ${ex.cues?.length ? html`
      <div class="section-label" style="margin-top:14px">Cues</div>
      <ul class="cues" style="padding:6px 0 0 20px">${ex.cues.map(c => html`<li>${c}</li>`)}</ul>` : ''}

    ${ex.setupNotes ? html`
      <div class="section-label" style="margin-top:14px">Setup</div>
      <div class="note" style="padding:4px 0 0">${ex.setupNotes}</div>` : ''}

    ${(ex.secondaryMuscles ?? []).length ? html`
      <div class="section-label" style="margin-top:14px">Also works</div>
      <div class="row" style="margin-top:6px">
        ${ex.secondaryMuscles.map(id => html`<span class="badge">${muscleName(id)}</span>`)}
      </div>` : ''}

    ${ex.variants?.length ? html`
      <div class="section-label" style="margin-top:14px">${ex.variantLabel}</div>
      <div class="note" style="padding:4px 0 0">${ex.variants.map(v => v.name).join(' · ')}</div>` : ''}

    ${ex.demoUrl
      ? html`<div style="margin-top:14px">
          <a class="demo-link" href="${ex.demoUrl}" target="_blank" rel="noopener">▶ form demo</a>
        </div>`
      : ''}
    ${variantDemos(ex).map(([url, names]) => html`<div style="margin-top:8px">
      <a class="demo-link" href="${url}" target="_blank" rel="noopener">▶ form demo: ${names.join(', ')}</a>
    </div>`)}

    ${days.length ? html`
      <div class="section-label" style="margin-top:14px">Programmed on</div>
      <table class="data" style="margin-top:6px">
        <tbody>
          ${days.map(({ split, day, prescription }) => html`<tr>
            <td class="name">${`${split.name} · ${day.name}`}</td>
            <td>${prescriptionLine(prescription)}</td>
          </tr>`)}
        </tbody>
      </table>` : ''}
  `);

  if (!d.open) d.showModal();
}
