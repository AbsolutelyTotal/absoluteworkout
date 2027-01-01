// CI-only: drives the whole app (boot, login gate, sync, plan editor, offline)
// in Chromium against an in-memory stand-in for Supabase. tests/suite.js covers
// modules in isolation; the bugs here only show up when they run together.
//
// Needs the static server running (see .github/workflows/qa.yml).
// Run one case: node tests/e2e.mjs <part of its name>
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = process.env.APP_URL || 'http://127.0.0.1:8541/';
const KEY = 'absoluteworkout.v1';
const AUTH = 'sb-wmouolcpesvknqcjuqtq-auth-token';
const PK = {
  profiles: ['user_id'], sessions: ['user_id', 'id'],
  custom_plans: ['user_id', 'id'], deleted_sessions: ['user_id', 'session_id']
};
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };

const browser = await chromium.launch();

const authToken = (uid, ttl) => JSON.stringify({
  access_token: 'h.e30.s', refresh_token: 'r', token_type: 'bearer', expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + ttl,
  user: { id: uid, email: `${uid}@example.test`, aud: 'authenticated' }
});

/** A signed-in phone plus its backend. `seeded:false` gives a first-run user. */
async function device({ seeded = false, ttl = 3600, state, offline = false, sw = false } = {}) {
  const be = { uid: 'A', offline, hold: null, tables: { profiles: [], sessions: [], custom_plans: [], deleted_sessions: [] } };
  for (const uid of ['A', 'B']) be.tables.profiles.push({ user_id: uid, starters_seeded: seeded });
  const ctx = await browser.newContext({ serviceWorkers: sw ? 'allow' : 'block', viewport: { width: 390, height: 844 } });
  await ctx.route('**/*.supabase.co/**', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (be.offline) return route.abort('internetdisconnected');
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 200, headers: CORS });
    if (url.pathname.startsWith('/auth')) {
      return url.pathname.includes('logout')
        ? route.fulfill({ status: 204, headers: CORS })
        : route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: authToken(be.uid, 3600) });
    }
    const name = url.pathname.split('/').pop(), table = be.tables[name];
    if (req.method() === 'GET') {
      const body = JSON.stringify(table.filter(r => r.user_id === be.uid));
      if (be.hold && name === 'sessions') await be.hold;
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body });
    }
    if (req.method() === 'POST') {
      const ignore = (req.headers().prefer ?? '').includes('ignore');
      for (const row of [].concat(req.postDataJSON())) {
        const i = table.findIndex(r => PK[name].every(k => r[k] === row[k]));
        if (i < 0) table.push(row);
        else if (!ignore) table[i] = { ...table[i], ...row };
      }
      return route.fulfill({ status: 201, headers: CORS });
    }
    return route.fulfill({ status: 204, headers: CORS });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  await page.goto(`${BASE}robots.txt`);
  await page.evaluate(([a, t, k, s]) => {
    localStorage.setItem(a, t);
    if (s) localStorage.setItem(k, JSON.stringify(s));
  }, [AUTH, authToken('A', ttl), KEY, state]);
  const stored = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), KEY);
  return { be, ctx, page, errors, dialogs, stored };
}

const PLAN = '[data-action="plan-edit"]';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return;
  throw new Error(`timed out waiting for: ${what}`);
}
/** Key order carries no meaning in stored data, so don't compare it. */
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
function eq(got, want, what) {
  if (canon(got) !== canon(want)) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}
const plan = (id) => ({
  id, name: id, updatedAt: '2026-12-01T00:00:00Z', deleted: false, cycle: ['d'], daysPerWeek: 1,
  days: [{ id: 'd', name: 'D', blocks: [{ items: [{ exerciseId: 'lat-pulldown', sets: 3, reps: '8' }] }] }]
});
const withPlan = (sessions = []) => ({
  version: 1, settings: { activeSplitId: 'p1', startersSeeded: true },
  sessions, deletedIds: [], plans: [plan('p1')]
});
const itemsOf = (p) => p.days.flatMap(d => d.blocks.flatMap(b => b.items));

const cases = {
  async 'an edited starter plan survives a reload'({ page, be, stored }) {
    const get = async () => (await stored()).plans.find(p => p.id === 'starter-noa-4');
    await page.goto(BASE); await page.click('[data-role="split-picker"] [data-value="starter-noa-4"]');
    await page.click(PLAN);
    await page.fill('[data-role="name"]', 'My version');
    await page.click('[data-action="ex-remove"]');
    await page.click('[data-action="save"]');
    const n = itemsOf(await get()).length;
    const cloud = () => be.tables.custom_plans.find(p => p.id === 'starter-noa-4')?.payload.name;
    await until(() => cloud() === 'My version', 'edit to reach the cloud');
    await page.reload(); await page.waitForSelector(PLAN); await sleep(800);
    eq([(await get()).name, itemsOf(await get()).length, cloud()], ['My version', n, 'My version'], 'plan after reload');
  },

  async 'saving a plan without changes alters nothing'({ page, stored }) {
    await page.goto(BASE); await page.waitForSelector(PLAN);
    const get = async () => (await stored()).plans.find(p => p.id === 'starter-core-3').days;
    const before = await get();
    await page.click(PLAN); await page.click('[data-action="save"]');
    eq(await get(), before, 'days');
  },

  async 'moving an exercise across blocks does not split a block'({ page, stored }) {
    await page.goto(BASE); await page.waitForSelector(PLAN);
    const get = async () => (await stored()).plans.find(p => p.id === 'starter-core-3').days[0].blocks;
    const names = (await get()).map(b => b.name), firstLen = (await get())[0].items.length;
    await page.click(PLAN);
    await page.locator('[data-action="ex-down"]').nth(firstLen - 1).click();
    await page.click('[data-action="save"]');
    eq((await get()).map(b => b.name), names, 'block names');
  },

  async 'number fields: blank rest is unset, out-of-range shows what was kept'({ page, stored }) {
    await page.goto(BASE); await page.click(PLAN);
    await page.fill('[data-field="restSeconds"] >> nth=0', '');
    await page.fill('[data-field="sets"] >> nth=0', '20');
    await page.locator('[data-field="sets"]').first().blur();
    eq(await page.inputValue('[data-field="sets"] >> nth=0'), '10', 'clamped field');
    await page.click('[data-action="save"]');
    const it = itemsOf((await stored()).plans.find(p => p.id === 'starter-core-3'))[0];
    eq([it.sets, 'restSeconds' in it], [10, false], 'saved');
  },

  async 'two people sharing a phone keep separate logs'({ page, be, stored }) {
    await page.goto(BASE); await page.waitForSelector(PLAN);
    await until(() => be.tables.sessions.length === 1, "A's session to sync");
    await page.click('#account-btn'); await page.click('[data-action="signout"]');
    await page.waitForSelector('body.gated', { state: 'attached' });
    const as = async (uid) => {
      be.uid = uid;
      await page.evaluate(([a, t]) => localStorage.setItem(a, t), [AUTH, authToken(uid, 3600)]);
      await page.reload(); await page.waitForSelector('#tabs button');
      await until(async () => (await stored())?.ownerId === uid, `log to belong to ${uid}`); await sleep(800);
    };
    await as('B');
    eq([be.tables.sessions.filter(s => s.user_id === 'B').length, (await stored()).sessions.length], [0, 0], "A's sessions under B");
    eq(be.tables.custom_plans.filter(p => p.user_id === 'B' && p.id === 'p1').length, 0, "A's plans under B");
    be.tables.sessions.length = 0;      // so A's log can only come from the device
    await page.click('#account-btn'); await page.click('[data-action="signout"]');
    await page.waitForSelector('body.gated', { state: 'attached' });
    await as('A');
    eq((await stored()).sessions.length, 1, "A's log on return");
  },

  async 'opens offline with an expired login, and syncs on reconnect'({ page, be }) {
    await page.goto(BASE); await page.waitForSelector(PLAN, { timeout: 4000 });
    await page.click('[data-action="start"]');
    await page.fill('[data-field="reps"] >> nth=0', '8');
    await page.click('[data-action="done"] >> nth=0');
    await page.click('[data-action="finish"]');
    eq(await page.evaluate(() => document.body.classList.contains('gated')), false, 'gated');
    be.offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await until(() => be.tables.sessions.length === 1, 'workout to sync after reconnect', 45000);
  },

  async 'a rejected login still returns to the gate'({ page, ctx }) {
    await ctx.route('**/auth/v1/token**', r => r.fulfill({
      status: 400, headers: { ...CORS, 'content-type': 'application/json' },
      body: '{"code":"refresh_token_not_found","message":"Invalid Refresh Token"}'
    }));
    await page.goto(BASE);
    await page.waitForSelector('body.gated', { state: 'attached' });
    await page.waitForSelector('#auth-gate:not([hidden])');
  },

  async 'loads offline after a single visit'({ page, ctx }) {
    await page.goto(BASE);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await ctx.setOffline(true);
    await page.reload();
    await page.waitForSelector(PLAN);
  },

  async 'a background sync or tab change keeps an unsaved plan edit'({ page, be, stored, errors }) {
    await page.goto(BASE); await page.click('[data-action="start"]');   // a live Log view, too
    await page.click('[data-tab="plan"]'); await page.click(PLAN);
    await page.fill('[data-role="name"]', 'half typed');
    be.tables.custom_plans.push({ user_id: 'A', id: 'p2', payload: plan('p2') });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await until(async () => (await stored()).plans.length === 2, 'pull to land');
    eq(await page.inputValue('[data-role="name"]'), 'half typed', 'after sync');
    await page.click('[data-tab="log"]'); await page.click('[data-tab="plan"]');
    eq(await page.inputValue('[data-role="name"]'), 'half typed', 'after tab change');
    await page.fill('[data-field="reps"] >> nth=0', '9');
    await page.click('[data-action="save"]');
    eq(await page.locator('[data-role="split-picker"] .chip').count(), 2, 'pulled plan shows after saving');
    eq(errors, [], 'page errors');
  },

  async 'a workout finished during a sync is uploaded'({ page, be }) {
    await page.goto(BASE); await page.click('[data-action="start"]');
    await page.fill('[data-field="reps"] >> nth=0', '8');
    await page.click('[data-action="done"] >> nth=0');
    await sleep(500);
    let release; be.hold = new Promise(r => { release = r; });
    await page.click('#account-btn'); await page.click('[data-action="sync"]');
    await sleep(500);
    await page.click('[data-action="close-account"]');
    await page.click('[data-action="finish"]');
    be.hold = null; release();
    await until(() => be.tables.sessions.length === 1, 'upload');
  },

  async 'deleting the plan mid-workout does not strand the session'({ page, dialogs }) {
    await page.goto(BASE); await page.click('[data-action="start"]');
    await page.click('[data-tab="plan"]'); await page.click('[data-action="plan-delete"]');
    await page.click('[data-tab="log"]');
    await page.fill('[data-field="reps"] >> nth=0', '8');
    await page.click('[data-action="done"] >> nth=0');
    eq((await page.textContent('[data-role="finish-hint"]')).startsWith('Unticked'), true, 'hint updated');
    await page.fill('[data-field="reps"] >> nth=1', '8');
    await page.click('[data-action="finish"]');
    eq(dialogs.at(-1).includes("isn't ticked"), true, 'warned about the unticked set');
    await page.waitForSelector('[data-action="delete-session"]');
    eq(await page.textContent('tr:has([data-action="delete-session"]) td.name'), 'D', 'day name in history');
  },

  async 'a forgotten workout is offered on opening and saved to its own day'({ page, be, errors }) {
    await page.goto(BASE);
    await page.click('[data-role="stale"] [data-action="finish"]');
    await until(() => be.tables.sessions.length === 1, 'upload');
    eq(be.tables.sessions[0].payload.date, forgotten.date, 'day');
    eq(errors, [], 'page errors');
  }
};

const daysAgo = (n) => new Date(Date.now() - n * 864e5);
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const forgotten = {
  id: 'f1', date: localDay(daysAgo(2)), splitId: 'p1', dayId: 'd', startedAt: daysAgo(2).toISOString(),
  entries: [{ exerciseId: 'lat-pulldown', sets: [{ weight: 50, reps: 8, done: true }] }]
};
const done = [{
  id: 'a1', date: '2026-12-28', splitId: 'p1', dayId: 'd', startedAt: '2026-12-28T10:00:00Z',
  completedAt: '2026-12-28T11:00:00Z', entries: [{ exerciseId: 'lat-pulldown', sets: [{ weight: 1, reps: 1, done: true }] }]
}];
const setup = {
  'two people': { seeded: true, state: withPlan(done) },
  'opens offline': { seeded: true, state: withPlan(), offline: true, ttl: -60 },
  'a rejected login': { seeded: true, state: withPlan(), ttl: -60 },
  'loads offline': { seeded: true, state: withPlan(), sw: true },
  'a background sync': { seeded: true, state: withPlan() },
  'a workout finished': { seeded: true, state: withPlan() },
  'deleting the plan': { seeded: true, state: withPlan() },
  'a forgotten workout': { seeded: true, state: withPlan([forgotten]) }
};

// Every case has its own browser context and backend, so they run side by side.
const only = process.argv[2];
const names = Object.keys(cases).filter(n => !only || n.includes(only));
const failures = [];
const worker = async () => {
  for (let name; (name = names.shift());) {
    const d = await device(setup[Object.keys(setup).find(k => name.startsWith(k))]);
    try { await cases[name](d); console.log(`  ok    ${name}`); }
    catch (err) { failures.push(name); console.error(`  FAIL  ${name}\n        ${err.message}${d.errors.length ? `\n        page errors: ${d.errors}` : ''}`); }
    await d.ctx.close();
  }
};
await Promise.all([worker(), worker(), worker(), worker()]);
await browser.close();
console.log(`\nE2E ${failures.length ? `${failures.length} failing` : 'all passing'}`);
process.exit(failures.length ? 1 : 0);
