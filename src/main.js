// Bootstrap: load data, wire the tabs, own the backup dialog.

import { loadData, withUserPlans, outsideLibrary, starterPlansFor } from './data.js';
import { html, mount, issuesBanner, safeImagePath } from './ui.js';
import * as store from './store.js';
import * as plan from './views/plan.js';
import * as log from './views/log.js';
import * as history from './views/history.js';
import * as library from './views/library.js';
import { isEditing, resumeEditor, setEditorDb } from './views/plan-editor.js';
import { initPicker } from './views/picker.js';
import { initExerciseDetail } from './views/exercise-detail.js';
import { initChatBubble } from './views/chat-bubble.js';
import * as sync from './sync.js';

const VIEWS = {
  plan: (root, db) => plan.render(root, db, { onStartSession: startSession, onPlansChanged: repaintPlan }),
  log: (root, db) => log.render(root, db, { onFinish: () => show('history') }),
  history: (root, db) => history.render(root, db),
  library: (root, db) => library.render(root, db)
};

let db = null;
let current = 'plan';

const tabsEl = document.getElementById('tabs');
const viewEl = document.getElementById('view');
const bannerEl = document.getElementById('banner');

let appStarted = false;
let appUserId = null;
async function startApp(user) {
  if (appStarted) return;
  appStarted = true;
  appUserId = user.id;
  document.body.classList.remove('gated');
  try {
    // Before anything reads the log: make sure it's this person's.
    store.claimFor(user.id);
    // Boot fail-closed on the mirrored per-user profile (defaults to the
    // restrictive l5s1 until the authoritative value is confirmed below), so a
    // restricted user never briefly loads the extended library.
    db = await loadData(store.getSettings().profileId);
    // Fold in the user's own plans (validated, non-deleted) so they show and
    // behave like the built-in splits.
    db = withUserPlans(db, store.getLivePlans());
  } catch (err) {
    mount(viewEl, html`<div class="banner warn">
      <span class="icon">!</span>
      <div>
        <strong>Couldn't start the app.</strong>
        If you're offline, reconnect and reload. When running it locally: this page has to be served over HTTP — ES modules and fetch both refuse
        <code>file://</code>. From the project root run
        <code>python3 -m http.server 8080</code> and open
        <code>http://localhost:8080</code>.
        <div style="margin-top:6px;opacity:0.8">${String(err.message ?? err)}</div>
      </div>
    </div>`);
    return;
  }

  mount(bannerEl, issuesBanner(db.issues));

  store.subscribe((_state, reason) => {
    if (reason === 'save-failed') {
      alert('Could not save to this browser\'s storage. Export your log from the ⋯ menu before continuing.');
    }
    // A sync PULL merged plans/sessions ('import'). db.splits was folded before
    // the pull, so re-fold the plans in and repaint the Plan tab if it's showing
    // — otherwise a fresh device's just-pulled plans stay invisible until reload.
    // Never over an open editor: that would throw away the unsaved edit.
    if (reason === 'import') {
      db = withUserPlans(db, store.getLivePlans());
      if (current === 'plan' && !isEditing()) { show('plan'); return; }
    }
    // Re-render the set counter in the tab strip without rebuilding the view,
    // so typing in an input doesn't lose focus.
    renderTabs();
  });

  // Wire the chrome — export/import above all — BEFORE the first view render.
  // If a view ever throws while rendering (e.g. a malformed session that got
  // past the guards), the export dialog must still be reachable so the log can
  // be rescued. Wiring after render was how a bad session bricked the app.
  renderTabs();
  wireBackup();
  wireAccount();
  wirePhotoLightbox();
  wireImageFallback();
  initPicker();
  initExerciseDetail();
  // Global chat bubble — reads the live current tab + db at send time, so each
  // question carries context for whatever screen the user is on.
  initChatBubble({ getView: () => current, getDb: () => db });
  sync.init();
  // Confirm the authoritative per-user constraint profile and reload the library
  // if it differs from the fail-closed boot assumption.
  resolveUserProfile();

  // Land on the session if one is open — that's where you'd want to be.
  if (store.activeSession()) current = 'log';
  try {
    show(current);
  } catch (err) {
    console.error('View render failed', err);
    mount(viewEl, html`<div class="banner warn">
      <span class="icon">!</span>
      <div>
        <strong>Something went wrong rendering this view.</strong>
        Your log is safe — open the ⤓ menu to export a backup, then reload.
        <div style="margin-top:6px;opacity:0.8">${String(err.message ?? err)}</div>
      </div>
    </div>`);
  }
}

/**
 * An `image` path that 404s must not leave a broken-image glyph in the row.
 * Falls the whole photo button back to nothing, so the layout stays clean and
 * the exercise still reads by name.
 *
 * Uses a capture-phase listener rather than an inline onerror: `error` does not
 * bubble, and ui.js's scrub() strips on* attributes by design.
 */
function wireImageFallback() {
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG' || img.dataset.failed) return;
    img.dataset.failed = '1';
    const holder = img.closest('.ex-photo');
    if (holder) {
      holder.remove();
      console.warn(`Missing image, falling back: ${img.getAttribute('src')}`);
    }
  }, true);
}

/**
 * The constraint profile is per-USER now (Supabase profiles.profile_id), not
 * per-split. Boot loads the library fail-closed on the mirrored profile; this
 * confirms the authoritative one and, only if it differs, reloads the correct
 * library. The generation guard means a slow reload can't land after a newer
 * one — loading the extended set under a restricted profile is the one unsafe
 * direction the whole model exists to prevent.
 */
let loadSeq = 0;
async function resolveUserProfile() {
  const row = await sync.loadUserProfile();   // { profileId, seeded } | null
  if (!row) return;                           // unknown → keep the fail-closed restrictive library
  let changed = false;
  if (row.profileId && row.profileId !== db.profile?.id) {
    const seq = ++loadSeq;
    let next;
    try { next = await loadData(row.profileId); } catch { return; }
    if (seq !== loadSeq) return;
    db = withUserPlans(next, store.getLivePlans());
    setEditorDb(db);
    changed = true;
  }
  // One-time: seed the profile's starter plans into the user's own plans, so
  // the built-ins become editable and new users have something to start from.
  // OR-merged flag (local + remote) so it never repeats.
  if (!row.seeded && !store.getSettings().startersSeeded) {
    seedStarters();
    db = withUserPlans(db, store.getLivePlans());
    store.updateSettings({ startersSeeded: true });
    sync.markStartersSeeded().catch(() => {});
    changed = true;
  }
  if (migrateSeededPlans()) changed = true;
  if (changed) {
    mount(bannerEl, issuesBanner(db.issues));
    if (!(current === 'plan' && isEditing())) show(current);
  }
}

// Content refresh for a starter that shipped before it was final. seedPlan is
// one-shot (it never overwrites an existing copy), so a user who already seeded
// an early version is stuck on it. This pushes the current template onto that
// copy — but only while it's untouched. A plan the user has edited is theirs,
// whatever its rev says (see store.refreshSeed).
const STARTER_REVS = { 'starter-noa-4': 2 };
function migrateSeededPlans() {
  let changed = false;
  for (const [id, rev] of Object.entries(STARTER_REVS)) {
    const tpl = starterPlansFor(db).find(p => p.id === id);
    if (tpl && store.refreshSeed(tpl, rev)) changed = true;
  }
  if (changed) db = withUserPlans(db, store.getLivePlans());
  return changed;
}

/** Seed the user's profile-appropriate starter plans (deterministic ids, so a
 *  double-seed converges). Lands the active split on one if the remembered id
 *  is a built-in that's no longer offered. */
function seedStarters() {
  const starters = starterPlansFor(db);
  for (const p of starters) store.seedPlan(p);   // skips existing ids; sentinel-old timestamp
  const active = store.getSettings().activeSplitId;
  if (starters[0] && !store.getLivePlans().some(p => p.id === active)) {
    store.updateSettings({ activeSplitId: starters[0].id });
  }
}

// Delegated so it survives every re-render, in any view.
function wirePhotoLightbox() {
  const dialog = document.getElementById('photo-dialog');
  const img = dialog.querySelector('img');
  const name = dialog.querySelector('[data-role="name"]');

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-photo]');
    if (btn) {
      const path = safeImagePath(btn.dataset.photo);
      if (!path) return;                 // never fetch an off-origin/rejected path
      img.src = path;
      name.textContent = btn.dataset.photoName ?? '';
      dialog.showModal();
      return;
    }
    // Click anywhere outside the figure closes it.
    if (dialog.open && e.target === dialog) dialog.close();
  });
}

function renderTabs() {
  const active = store.activeSession();
  const tabs = [
    ['plan', 'Plan'],
    ['log', active ? 'Log ●' : 'Log'],
    ['history', 'History'],
    ['library', 'Library']
  ];
  mount(tabsEl, html`${tabs.map(([id, label]) =>
    html`<button type="button" data-tab="${id}" role="tab"
                 aria-selected="${String(id === current)}">${label}</button>`
  )}`);
}

function show(name) {
  current = name;
  renderTabs();
  // Each view gets its own container, so the listeners it binds there go away with
  // it instead of staying live on #view and firing on other tabs.
  const root = document.createElement('div');
  viewEl.replaceChildren(root);
  if (name === 'plan' && isEditing()) resumeEditor(root);
  else VIEWS[name](root, db);
  window.scrollTo({ top: 0 });
}

/** Plans were saved or deleted in the Plan tab: fold them in and repaint. */
function repaintPlan() {
  db = withUserPlans(db, store.getLivePlans());
  show('plan');
}

function startSession(splitId, dayId, prescriptions, names) {
  // Defence-in-depth for the constraint model: never start a session from a plan
  // that prescribes a movement outside the currently loaded (permitted) library.
  // The Plan view already disables the button; this refuses if it's reached anyway.
  if (outsideLibrary(db, prescriptions).length) {
    alert('This plan has exercises outside your current restrictions. Edit it before starting.');
    return;
  }
  store.startSession(splitId, dayId, prescriptions, names);
  show('log');
}

/** Change the user's constraint profile (from the account dialog) and reload the
 *  correct library under the generation guard, then repaint. */
async function changeProfile(profileId) {
  await sync.setProfile(profileId);
  const seq = ++loadSeq;
  const next = await loadData(profileId);
  if (seq !== loadSeq) return;
  db = withUserPlans(next, store.getLivePlans());
  setEditorDb(db);
  mount(bannerEl, issuesBanner(db.issues));
  show(current);
}

tabsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tab]');
  if (btn) show(btn.dataset.tab);
});

// --- Backup ---------------------------------------------------------------
// localStorage is one cleared-cache from gone, and the log is the only data
// here that can't be regenerated from data/.

function wireBackup() {
  const dialog = document.getElementById('backup-dialog');
  const textarea = dialog.querySelector('textarea');

  document.getElementById('backup-btn').addEventListener('click', () => {
    textarea.value = store.exportJSON();
    dialog.showModal();
    // showModal autofocuses the textarea, and focus puts the caret at the end
    // of its value — so the dialog opened scrolled to the tail of the JSON.
    textarea.setSelectionRange(0, 0);
    textarea.scrollTop = 0;
  });

  dialog.querySelector('[data-action="download"]').addEventListener('click', () => {
    const blob = new Blob([store.exportJSON()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `absoluteworkout-${store.localDate()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  dialog.querySelector('[data-action="import"]').addEventListener('click', () => {
    try {
      const { added, skipped } = store.importJSON(textarea.value, { merge: true });
      alert(`Imported ${added} session${added === 1 ? '' : 's'}${skipped ? `, skipped ${skipped} already present` : ''}.`);
      dialog.close();
      show(current);
    } catch (err) {
      alert(`Import failed: ${err.message}`);
    }
  });

  dialog.querySelector('[data-action="close"]').addEventListener('click', () => dialog.close());
}

// --- Account: app-bar chip + its own dialog ---------------------------------
// The chip's dot mirrors auth/sync state at a glance; the words live in the
// dialog. Sign-out stays here too — rare actions don't earn app-bar space.

function wireAccount() {
  const dialog = document.getElementById('account-dialog');
  const chip = document.getElementById('account-btn');
  const dot = chip.querySelector('[data-role="sync-dot"]');
  const accountBody = dialog.querySelector('[data-role="account-body"]');

  async function renderChip() {
    const { syncing, lastError } = sync.status();
    const u = sync.available() ? await sync.user() : null;
    dot.hidden = false;
    dot.className = 'sync-dot'
      + (u ? ' on' : '')
      + (syncing ? ' busy' : '')
      + (lastError ? ' err' : '');
    chip.title = !sync.available() ? 'Cloud sync unavailable'
      : lastError ? `Sync error — tap for details`
      : syncing ? 'Syncing…'
      : u ? `Signed in as ${u.email}`
      : 'Cloud sync — signed out';
    chip.setAttribute('aria-label', chip.title);
  }

  async function renderAccount() {
    if (!sync.available()) {
      mount(accountBody, html`<div class="note">Sync unavailable — the client library didn't load.</div>`);
      return;
    }
    const u = await sync.user();
    const { syncing, lastSync, lastError } = sync.status();
    const cur = store.getSettings().profileId;

    mount(accountBody, u
      ? html`
        <div class="note">${`Signed in as ${u.email}. Completed sessions back up automatically; the in-progress session stays on this device.`}</div>
        ${lastError ? html`<div class="limit" style="margin-top:8px">${`⚠ ${lastError}`}</div>` : ''}
        ${lastSync ? html`<div class="note" style="margin-top:6px">${`Last sync ${new Date(lastSync).toLocaleTimeString()}`}</div>` : ''}
        <div class="dialog-actions" style="margin-top:10px">
          <button class="btn" data-action="signout" type="button">Sign out</button>
          <button class="btn primary" data-action="sync" type="button" ${syncing ? 'disabled' : ''}>
            ${syncing ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
        <div class="section-label" style="margin-top:16px">Training restrictions</div>
        <div class="note" style="margin:4px 0 8px">Limits your exercise library and the assistant to movements safe for you.</div>
        <div class="row" data-role="profile-picker">
          <button class="chip" type="button" data-profile="unrestricted" aria-pressed="${String(cur === 'unrestricted')}">No restrictions</button>
          <button class="chip" type="button" data-profile="l5s1" aria-pressed="${String(cur === 'l5s1')}">L5-S1</button>
        </div>`
      : html`
        <div class="note">Optional. Sign in to back up completed sessions and share history between devices.</div>
        ${lastError ? html`<div class="limit" style="margin-top:8px">${`⚠ ${lastError}`}</div>` : ''}
        <form data-role="signin" style="margin-top:10px">
          <input class="field" name="email" type="email" required autocomplete="email"
                 placeholder="you@example.com" aria-label="Email for login link">
          <div class="dialog-actions" style="margin-top:10px">
            <button class="btn primary" type="submit">Send login link</button>
          </div>
        </form>`);

    accountBody.querySelector('[data-role="signin"]')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = new FormData(e.target).get('email');
      try {
        await sync.signIn(email);
        mount(accountBody, html`<div class="note">${`Login link sent to ${email}. Open it on this device.`}</div>`);
      } catch (err) {
        alert(`Could not send the link: ${err.message}`);
      }
    });
    accountBody.querySelector('[data-action="signout"]')?.addEventListener('click', async () => {
      try {
        await sync.signOut();
        renderAccount();
      } catch (err) {
        alert(`Could not sign out: ${err.message}`);
      }
    });
    accountBody.querySelector('[data-action="sync"]')?.addEventListener('click', async () => {
      try {
        const r = await sync.syncNow();
        if (r) alert(`Synced. ${r.added} new session${r.added === 1 ? '' : 's'} pulled down.`);
        show(current);
      } catch (err) {
        alert(`Sync failed: ${err.message}`);
      } finally {
        renderAccount();
      }
    });
    accountBody.querySelector('[data-role="profile-picker"]')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-profile]');
      if (!btn || btn.dataset.profile === store.getSettings().profileId) return;
      try {
        await changeProfile(btn.dataset.profile);   // reloads the library + repaints
        dialog.close();
      } catch (err) {
        alert(`Could not update restrictions: ${err.message}`);
      }
    });
  }

  chip.addEventListener('click', () => { renderAccount(); dialog.showModal(); });
  dialog.querySelector('[data-action="close-account"]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

  sync.onChange(() => { renderChip(); if (dialog.open) renderAccount(); });
  renderChip();
}


// ---------------------------------------------------------------------------
// Login gate (soft). No session => the app isn't started; only the gate shows.
// A signed-in device keeps its session (persisted), so it still works offline —
// only signed-out/new devices hit the wall. Fails closed: if the auth library
// didn't load, stay gated with a retry rather than exposing the app.
// ---------------------------------------------------------------------------

function showGate(message) {
  const gate = document.getElementById('auth-gate');
  const statusEl = gate.querySelector('[data-role="gate-status"]');
  const form = gate.querySelector('[data-role="gate-form"]');
  document.body.classList.add('gated');
  gate.hidden = false;

  if (message) { statusEl.textContent = message; return; }

  if (!form.dataset.wired) {
    form.dataset.wired = '1';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = new FormData(form).get('email');
      statusEl.textContent = 'Sending…';
      try {
        await sync.signIn(email);
        form.hidden = true;
        statusEl.textContent = `Sign-in link sent to ${email}. Open it on this device to continue.`;
      } catch (err) {
        statusEl.textContent = `Could not send the link: ${err.message ?? err}`;
      }
    });
  }
}

// Register the service worker (offline + always-fresh-online). Independent of
// auth, best-effort: a failure just means no offline, never a broken app. We do
// NOT force a reload when a new worker takes over — a reload mid-set would lose
// the user's place; network-first already keeps content current.
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

async function boot() {
  registerServiceWorker();
  sync.init();
  if (!sync.available()) {
    // Auth library failed to load — do not expose the app. Offer a reload.
    showGate('Sign-in is unavailable (the auth library did not load). Reload to try again.');
    return;
  }
  // React to auth changes: a landing magic link starts the app; a sign-out, or a
  // different person signing in, reloads for a clean teardown of the running one.
  // Registered before the first check so nothing that happens during boot is missed.
  const check = async () => {
    const u = await sync.user();
    if (appStarted) {
      if (u?.id !== appUserId) location.reload();
    } else if (u) {
      document.getElementById('auth-gate').hidden = true;
      await startApp(u);
    } else {
      showGate();
    }
  };
  sync.onChange(check);
  await check();
}

boot();
