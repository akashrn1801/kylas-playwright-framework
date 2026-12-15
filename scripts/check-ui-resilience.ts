/**
 * Offline proof of the UI half of ADR 0030 in a REAL chromium against a local fake app (nothing touches Kylas):
 *   U1-U3  the app's 429 page: bounded refreshes with backoff, counted; a page that clears is recovered; a page that never clears fails by name
 *   U4-U7  a block with 0 elements: the failure names the failed or unanswered calls; a healthy page's failure is left exactly as it was
 *   L1-L6  the Company live search behind a lookup GET that answers the premature-close 400 (ADR 0014 exception; run #273, deals.rbac:593)
 *   N1-N5  the Notes panel's tab and chip waits extend while a notes or tenants/usage call is still in flight (run #273, deals.rbac:565)
 *   R1-R4  the relation-targets build notice: a WARN only when a page object builds them inside a test, an INFO when the fixture builds them before the test clock
 *   K1-K6  the shortcuts intro open: start-up 429 + Forbidden page recovered on the module's ladder, bounded failure by name, healthy open untouched (run #273, KS11a)
 *   T1-T4  a wait that starts on the sign-in page recovers the session at once instead of waiting 16 s there (run #273, deals.rbac:212)
 *   S1-S3  an entity GET answered before the wait was armed is not lost (run #273, deals.rbac:1107: 15 s and a reload)
 *   Y1-Y6  the Leads list cached on the board (Kanban) view: the cached preference is cleared and the page reloaded on the page ladder, never a write (runs #271/#272)
 *   Z1-Z5  the report baseline: API read, report read, API read back to back until the API reads are equal and the report equals them (run #272 R65)
 *   X1-X6  a list skeleton that clears after the old fixed 15 s bound: stretched by recent latency and by a call still in flight, bounded by the cap and the test clock (run #272 NT3)
 *   W1-W6  an Add form whose own read answered 429 and opened EMPTY: reopened, on the 429 ladder, never when filled, a named failure when it never clears (run #272)
 *   V1-V5  a react-select menu that is re-rendered shut while an attempt waits: every attempt reopens it only when it is closed (run #272, call-logs:756)
 *   B1-B10 a list page the app never rendered anything on: fails by name after ONE full wait (not three), counted as an environment event; slow, 429, Forbidden, sign-in and transport-failure pages keep their recovery (run #274)
 * Run: npm run check:ui-resilience
 */
process.env.ENV = 'qa';
for (const key of ['QA_APP_URL', 'QA_API_BASE_URL']) process.env[key] ||= 'http://127.0.0.1:1';
for (const key of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RESTRICTED_EMAIL', 'QA_RESTRICTED_PASSWORD']) process.env[key] ||= 'offline-check';

import * as http from 'http';
import { AddressInfo } from 'net';
import { chromium, Locator, Page, expect } from '@playwright/test';
import { BasePage } from '../src/core/BasePage';
import { describeStableReadings, floorToReportMinute, readReportAgainstStableApi } from '../src/modules/reports/ReportsPage';
import { AuthManager, RATE_LIMIT_PAGE, registerPageForRecovery } from '../src/auth/authManager';
import { INTRO_USER_WAIT, ShortcutsPage } from '../src/modules/shortcuts/ShortcutsPage';
import { getTaskRelationTargets, relationTargetsBuildNotice } from '../src/modules/tasks/TaskRelationTargets';
import { logger } from '../src/utils/logger';
import { forgetTestRateLimitBudget } from '../src/modules/shortcuts/ShortcutsApi';
import { config } from '../config/config';
import { retryClock, retryLedger, latencyWindow } from '../src/utils/pressure';
import { ErrorCollector } from '../src/error-collector/ErrorCollector';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total += 1;
  if (!ok) failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}\n`);
};

interface MenuOpts {
  reopen?: { isOpen: () => Promise<boolean>; open: () => Promise<void> };
  actionTimeoutMs?: number;
}

class Probe extends BasePage {
  searchLookup(): Promise<void> {
    return this.fillSearchAndWaitForOptions(this.page.locator('#q'), this.page.locator('.opt'), 'acme', 'probe search');
  }
  /** one pass only, with no retry around it (what fillSearchAndWaitForOptions was before the exception) */
  searchLookupOnePass(): Promise<{ ok: boolean; error: string; premature: string | null }> {
    return this['searchOnceForOptions'](this.page.locator('#q'), this.page.locator('.opt'), 'acme', 'probe search');
  }
  panelEnabled(chip: Locator, baseMs: number, capMs: number): Promise<void> {
    return this.waitWhileCallsInFlight((timeoutMs) => expect(chip, 'Notes panel tabs should be enabled').toBeEnabled({ timeout: timeoutMs }), 'Notes panel tabs should be enabled', {
      baseMs,
      capMs,
      inFlight: BasePage.NOTES_PANEL_CALLS,
    });
  }
  listLoaded(skeleton: Locator, baseMs: number, capMs: number): Promise<void> {
    return this.waitForListLoaded(skeleton, 'probe list should finish loading', { baseMs, capMs, inFlight: /\/v1\/notes\// });
  }
  detailPage(): Promise<string> {
    return this.waitForEntityDetailPage(
      /\/details\/\d+/,
      (res) => res.request().method() === 'GET' && /\/v1\/things\/\d+$/.test(new URL(res.url()).pathname),
      'probe details'
    ).then((res) => res.url());
  }
  /** the wait the shared helper used before: armed only now, after the navigation */
  lateArmedDetailWait(timeoutMs: number): Promise<string> {
    return this.armResponseWaitWithRecovery(
      (res) => res.request().method() === 'GET' && /\/v1\/things\/\d+$/.test(new URL(res.url()).pathname),
      'old late-armed wait',
      timeoutMs
    ).then((res) => res.url());
  }
  recoverBoard(): Promise<void> {
    return this.recoverFromCachedBoardView({ description: 'Fake Leads', table: this.page.locator('.rt-table'), board: this.page.locator('.kanban-board') });
  }
  openForm(waitMs = 700): Promise<void> {
    return this.openFormWithRecovery({
      description: 'Add Thing',
      firstInput: this.page.locator('input[name="first"]'),
      isShellOpen: () => this.page.locator('#modal:not([hidden])').isVisible(),
      clickOpen: () => this.page.locator('#add').click({ timeout: 3000 }),
      closeShell: () => this.page.evaluate(() => (window as unknown as { closeModal: () => void }).closeModal()),
      waitMs,
    });
  }
  // the loop this replaced (Contacts/Companies before run #272): re-click only when no modal is open, 3 bounded waits on the first input
  async openFormOld(waitMs = 700): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!(await this.page.locator('#modal:not([hidden])').isVisible().catch(() => false))) await this.page.locator('#add').click({ timeout: 3000 });
      if (await this.page.locator('input[name="first"]').waitFor({ state: 'visible', timeout: waitMs }).then(() => true, () => false)) return;
    }
    await expect(this.page.locator('input[name="first"]')).toBeVisible({ timeout: waitMs });
  }
  pickRandom(options: Locator, opts: MenuOpts): Promise<string> {
    return this.selectRandomOptionWithRetry(options, 'probe select', { force: true, ...opts });
  }
  entityList(): Promise<void> {
    return this.waitForEntityListPage((res) => /\/v1\/things-list/.test(res.url()), this.page.locator('.rt-table'), 'Probe');
  }
  /** the guard switched off: what waitForEntityListPage was before run #274 (the mutation for B2) */
  entityListWithoutGuard(): Promise<void> {
    this.readAppRenderedNothing = async () => ({ blank: false, why: 'guard switched off (mutation)' });
    return this.entityList();
  }
  rendered(locator: Locator, timeout = 12000): Promise<void> {
    return this.waitForRendered(locator, 'probe block', timeout);
  }
  count(locator: Locator, n: number, timeout = 1500): Promise<void> {
    return this.withSessionExpiryRecovery(() => expect(locator, `The block should show ${n} items`).toHaveCount(n, { timeout }));
  }
}

// ── the fake app ───────────────────────────────────────────────────────────────────────────────────────────────
let limitedLoads = 0; // how many of the next /list loads get a 429 from /v1/items
let itemsStatus = 200;
let hangPath = false;
const blankLoads: Record<string, number> = {}; // page loads of /list-blank per mode
let blankRateLimited = 0; // how many of the next /list-blank?mode=limited loads show the 429 page
let nextFakeUserId = 100; // /v1/users/me of the fake app answers a new id each time, so the relation targets cache never hits
const ks = { remaining429: 0, loadIs429: false, loads: 0, usersMe: 'ok' as 'ok' | '401', usersMeDelayMs: 0 }; // the fake shortcuts start-up
const lookupModes: string[] = []; // what the next /v1/companies/lookup answers: 'ok' | 'premature' | 'other400'
const lookupCalls: string[] = []; // the methods of the lookups the fake app got
const prefState = { kanbanFor: 0, hits: 0, writes: 0, loads: 0 }; // /leads: the next `kanbanFor` preference reads answer Kanban
const apiQueue: number[] = []; // what the next /v1/api-count reads answer
const reportQueue: number[] = []; // what the next /v1/report-total reads answer
let layoutLimited = 0; // how many of the next /v1/layout reads get a 429
let layoutStatus = 0; // when set, every /v1/layout read answers this status instead
const layoutHits = { n: 0 };
const hits = { items: 0 };
const server = http.createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'OPTIONS' && req.method !== 'HEAD') prefState.writes += 1;
  if (url === '/list') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="app"></div><script>
      const app = document.getElementById('app');
      fetch('/v1/items').then(async (r) => {
        if (r.status === 429) { app.innerHTML = '<h1>Whoa! Too many requests at once!</h1><button onclick="location.reload()">Refresh</button>'; return; }
        if (r.status >= 400) { app.innerHTML = '<div id="block"></div>'; return; }
        const items = await r.json();
        app.innerHTML = '<div id="block">' + items.map((i) => '<div class="item">' + i + '</div>').join('') + '</div>';
      });
      fetch('/v1/hang').catch(() => undefined);
    </script></body>`);
    return;
  }
  if (/^\/details\/\d+$/.test(url)) {
    const id = url.split('/').pop();
    const ms = new URL(req.url ?? '', 'http://x').searchParams.get('ms') ?? '0';
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="d">details</div><script>fetch('/v1/things/${id}?ms=${ms}').then((r) => r.text()).then((x) => { document.getElementById('d').textContent = x; });</script></body>`);
    return;
  }
  if (/^\/v1\/things\/\d+$/.test(url)) {
    const ms = Number(new URL(req.url ?? '', 'http://x').searchParams.get('ms') ?? '0');
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    }, ms);
    return;
  }
  if (url === '/leads') {
    prefState.loads += 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="app"></div><script>
      // the app's own cache: IndexedDB kylasStorage > user > preferredSmartlist; the server is asked only when the key is absent
      const open = indexedDB.open('kylasStorage', 1);
      open.onupgradeneeded = () => { open.result.createObjectStore('user'); open.result.createObjectStore('layoutCache'); };
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction('user').objectStore('user').get('preferredSmartlist');
        read.onsuccess = async () => {
          let pref = read.result;
          if (!pref) {
            pref = await (await fetch('/v1/search-lists/preferred')).json();
            db.transaction('user', 'readwrite').objectStore('user').put(pref, 'preferredSmartlist');
          }
          document.getElementById('app').innerHTML = pref.view === 'kanban' ? '<div class="kanban-board">board</div>' : '<div class="rt-table">table</div>';
        };
      };
    </script></body>`);
    return;
  }
  if (url === '/v1/search-lists/preferred') {
    prefState.hits += 1;
    const view = prefState.kanbanFor > 0 ? 'kanban' : 'list';
    if (prefState.kanbanFor > 0) prefState.kanbanFor -= 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ view }));
    return;
  }
  if (url === '/v1/api-count' || url === '/v1/report-total') {
    const value = (url === '/v1/api-count' ? apiQueue : reportQueue).shift() ?? -1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
    return;
  }
  if (url === '/work') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><script>
      if (!document.cookie.includes('sess=ok')) location.replace('/signIn');
      else document.body.innerHTML = '<div id="control">the control</div>';
    </script></body>`);
    return;
  }
  if (url === '/signIn') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><body><h1>Sign In</h1></body>');
    return;
  }
  if (url === '/list-skeleton') {
    // the list shows skeleton rows until its call answers; ?ms= is how long that call takes, ?path= which API path it uses
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="list"><div class="sk">loading</div></div><script>
      fetch('${q.get('path') ?? '/v1/notes/x'}?ms=${q.get('ms') ?? '0'}').then((r) => r.text()).then(() => { document.getElementById('list').innerHTML = ''; });
    </script></body>`);
    return;
  }
  if (url.startsWith('/v1/notes/') || url.startsWith('/v1/other/') || url.startsWith('/v1/tenants/')) {
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    const ms = Number(q.get('ms') ?? '0');
    const status = Number(q.get('status') ?? '200');
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    }, ms);
    return;
  }
  if (url === '/v1/users/me' && req.headers.authorization) {
    nextFakeUserId += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: nextFakeUserId }));
    return;
  }
  if (url === '/v1/leads/has-duplicates') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"duplicate":false}');
    return;
  }
  if (url === '/v1/leads' && req.method === 'POST') {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"code":"000001","message":"fake: the build stops here"}');
    return;
  }
  if (url === '/ks') {
    ks.loads += 1;
    ks.loadIs429 = ks.remaining429 > 0;
    if (ks.loadIs429) ks.remaining429 -= 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="app">Loading</div><script>
      Promise.all([fetch('/v1/entities/label'), fetch('/v1/users/me/settings'), fetch('/v1/users/me/permissions')]).then(async (rs) => {
        if (rs.some((r) => r.status === 429)) { document.body.innerHTML = '<h1>Forbidden</h1><a>Home</a>'; return; }
        const me = await fetch('/v1/users/me');
        if (!me.ok) return;
        setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<div role="dialog" class="shortcuts-intro">intro</div>'), 300);
      });
    </script></body>`);
    return;
  }
  if (url === '/v1/entities/label' || url === '/v1/users/me/settings' || url === '/v1/users/me/permissions' || url === '/v1/users/me') {
    const isMe = url === '/v1/users/me';
    setTimeout(() => {
      if (ks.loadIs429) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
      } else if (isMe && ks.usersMe === '401') {
        res.writeHead(401, { 'content-type': 'application/json' });
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
      }
      res.end('{}');
    }, isMe ? ks.usersMeDelayMs : 0);
    return;
  }
  if (url === '/typeahead') {
    const method = new URL(req.url ?? '', 'http://x').searchParams.get('method') ?? 'GET';
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><input id="q"><div id="out"></div><script>
      document.getElementById('q').addEventListener('input', async (e) => {
        const r = await fetch('/v1/companies/lookup?q=name:' + encodeURIComponent(e.target.value), { method: '${method}' });
        if (r.ok) document.getElementById('out').innerHTML = '<div class="opt">Acme</div>';
      });
    </script></body>`);
    return;
  }
  if (url === '/v1/companies/lookup') {
    lookupCalls.push(req.method ?? '?');
    const mode = lookupModes.shift() ?? 'ok';
    const premature = mode === 'premature';
    res.writeHead(mode === 'ok' ? 200 : 400, { 'content-type': 'application/json' });
    res.end(mode === 'ok' ? '[]' : JSON.stringify({ code: mode === 'other400' ? '000001' : '000000', message: premature ? 'Connection prematurely closed BEFORE response' : 'Bad lookup', fieldErrors: null }));
    return;
  }
  if (url === '/panel') {
    // the Notes panel's chips stay disabled until the call that fills it answers 200; ?path= and ?ms= and ?status= describe that call
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><button class="chip" disabled>Deals</button><script>
      fetch('${q.get('path') ?? '/v1/notes/relation'}?ms=${q.get('ms') ?? '0'}&status=${q.get('status') ?? '200'}').then((r) => { if (r.ok) document.querySelector('.chip').disabled = false; });
    </script></body>`);
    return;
  }
  if (url === '/form') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><button id="add">Add</button><div id="modal" hidden></div><script>
      window.addClicks = 0;
      const modal = document.getElementById('modal');
      window.closeModal = () => { modal.hidden = true; modal.innerHTML = ''; };
      document.getElementById('add').onclick = async () => {
        window.addClicks += 1;
        modal.hidden = false;
        modal.innerHTML = '<div class="shell">loading</div>';
        const r = await fetch('/v1/layout');
        if (r.status >= 400) return;
        modal.innerHTML = '<input name="first">';
      };
    </script></body>`);
    return;
  }
  if (url === '/v1/layout') {
    layoutHits.n += 1;
    if (layoutStatus) {
      res.writeHead(layoutStatus, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (layoutLimited > 0) {
      layoutLimited -= 1;
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
    return;
  }
  if (url === '/select') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="ctl" style="padding:8px">Select</div><div id="host"></div><div id="val"></div><script>
      window.ctlClicks = 0; window.neverOpens = false;
      const host = document.getElementById('host');
      const openMenu = () => {
        host.innerHTML = '<div class="is-invalid__menu">' + [0,1,2,3,4].map((i) => '<div class="is-invalid__option">Option ' + i + '</div>').join('') + '</div>';
        host.querySelectorAll('.is-invalid__option').forEach((o) => { o.onclick = () => { document.getElementById('val').textContent = o.textContent; host.innerHTML = ''; }; });
      };
      window.dropMenu = () => { host.innerHTML = ''; };
      document.getElementById('ctl').onclick = () => { window.ctlClicks += 1; if (window.neverOpens) return; if (host.firstChild) host.innerHTML = ''; else openMenu(); };
    </script></body>`);
    return;
  }
  if (url === '/v1/items') {
    hits.items += 1;
    if (limitedLoads > 0) {
      limitedLoads -= 1;
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(itemsStatus, { 'content-type': 'application/json' });
    res.end(itemsStatus === 200 ? '["a","b"]' : '{"code":"x"}');
    return;
  }
  if (url === '/list-blank') {
    const mode = new URL(req.url ?? '', 'http://x').searchParams.get('mode') ?? 'blank';
    blankLoads[mode] = (blankLoads[mode] ?? 0) + 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    const table = "document.body.insertAdjacentHTML('beforeend', '<table class=\"rt-table\"><tr><td>row</td></tr></table>');";
    const script: Record<string, string> = {
      // run #274: the app's start-up calls answer, then nothing is ever drawn
      blank: "fetch('/v1/ui/apps/settings').catch(() => undefined);",
      healthy: `fetch('/v1/things-list').then(() => { ${table} });`,
      slow: `fetch('/v1/things-list?ms=2200').then(() => { ${table} });`,
      forbidden: "document.body.innerHTML = '<h1>Forbidden</h1>'; fetch('/v1/ui/apps/settings').catch(() => undefined);",
      broken: "fetch('/v1/things-broken').catch(() => undefined);",
    };
    if (mode === 'limited' && blankRateLimited > 0) {
      blankRateLimited -= 1;
      res.end(`<!doctype html><body><h1>Whoa! Too many requests at once!</h1><button onclick="location.reload()">Refresh</button></body>`);
      return;
    }
    res.end(`<!doctype html><body><script>${script[mode === 'limited' ? 'healthy' : mode]}</script></body>`);
    return;
  }
  if (url === '/v1/things-list') {
    const ms = Number(new URL(req.url ?? '', 'http://x').searchParams.get('ms') ?? '0');
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    }, ms);
    return;
  }
  if (url === '/v1/ui/apps/settings') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
    return;
  }
  if (url === '/v1/things-broken') {
    req.socket.destroy(); // a transport failure (not an abort by the page)
    return;
  }
  if (url === '/v1/hang') {
    if (hangPath) return; // never answered
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
    return;
  }
  res.writeHead(404);
  res.end();
});

async function main(): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await chromium.launch();
  const waits: number[] = [];
  retryClock.wait = async (ms) => void waits.push(ms);
  retryClock.random = () => 0.5;
  RATE_LIMIT_PAGE.settleMs = 1200;
  const events: Array<{ kind: string; outcome: string }> = [];
  const original = ErrorCollector.recordRecoveryEvent.bind(ErrorCollector);
  ErrorCollector.recordRecoveryEvent = (e) => {
    events.push({ kind: e.kind, outcome: e.outcome });
    original(e);
  };
  const open = async (): Promise<{ page: Page; probe: Probe }> => {
    const page = await (await browser.newContext()).newPage();
    const probe = new Probe(page);
    await page.goto(`${base}/list`);
    return { page, probe };
  };
  try {
    // U1: two limited loads, then fine
    retryLedger.beginTest();
    waits.length = 0;
    events.length = 0;
    limitedLoads = 2;
    let { page, probe } = await open();
    await probe.rendered(page.locator('#block .item').first());
    check((await page.locator('#block .item').count()) === 2, 'U1 the app answers 429 twice: the wait refreshes with backoff and the block renders (2 items)');
    check(waits.length >= 1 && waits.every((w) => w >= 2000), 'U2 the pauses between refreshes are the scaled backoff, 2 s or more, never zero', String(waits));
    check(events.some((e) => e.kind === 'api-retry' && e.outcome === 'retrying') && events.some((e) => e.kind === 'rate-limit-page' && e.outcome === 'recovered'), 'U3 the refreshes and the recovery are counted', JSON.stringify(events));
    await page.context().close();

    // U4: never clears
    retryLedger.beginTest();
    waits.length = 0;
    events.length = 0;
    limitedLoads = 999;
    ({ page, probe } = await open());
    let message = '';
    const startedAt = Date.now();
    try {
      await probe.rendered(page.locator('#block .item').first(), 30000);
    } catch (error) {
      message = String(error);
    }
    check(/still showed its rate-limit page/.test(message) && /after 8 refreshes/.test(message) && /backend 429/.test(message), 'U4 a page that stays rate limited fails by name after the bounded refreshes', message.split('\n')[0]);
    check(Date.now() - startedAt < 25000 && events.some((e) => e.kind === 'rate-limit-page' && e.outcome === 'failed') && events.some((e) => e.kind === 'api-retry' && e.outcome === 'failed'), 'U5 it stops within bounds and the give-up is counted');
    await page.context().close();

    // U6: an empty block because the read failed (500)
    limitedLoads = 0;
    itemsStatus = 500;
    ({ page, probe } = await open());
    await page.locator('#block').waitFor({ state: 'attached' });
    message = '';
    try {
      await probe.count(page.locator('#block .item'), 2);
    } catch (error) {
      message = String(error);
    }
    check(/\[page calls: failed reads: GET \/v1\/items.*500/.test(message) && /received|Expected/.test(message), 'U6 an empty block names the failed read (GET /v1/items 500) and keeps the original assertion text', message.slice(0, 400));
    await page.context().close();

    // U7: an empty block because a call never answered
    itemsStatus = 200;
    hangPath = true;
    ({ page, probe } = await open());
    await page.locator('#block').waitFor({ state: 'attached' });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 5300)));
    message = '';
    try {
      await probe.count(page.locator('#block .item'), 5);
    } catch (error) {
      message = String(error);
    }
    check(/unanswered: GET \/v1\/hang sent \d+s ago/.test(message), 'U7 a call that never answered is named with its age', JSON.stringify(message.slice(-400))); process.stdout.write('      U7 text: ' + JSON.stringify(message.slice(message.indexOf('[page calls'))));
    await page.context().close();

    // U8: a healthy page fails as before: no appended text
    hangPath = false;
    ({ page, probe } = await open());
    await page.locator('#block .item').first().waitFor();
    message = '';
    try {
      await probe.count(page.locator('#block .item'), 7);
    } catch (error) {
      message = String(error);
    }
    check(message !== '' && !/\[page calls:/.test(message), 'U8 a failing assertion on a healthy page is left exactly as it was (nothing appended)');
    await page.context().close();
    // L1-L6: the live search whose lookup GET answers the premature-close 400 (sandbox #273, deals.rbac:593: GET /v1/companies/lookup 400 {"code":"000000","message":"Connection prematurely closed BEFORE response"})
    {
      const openTypeahead = async (method: string, modes: string[]): Promise<{ page: Page; probe: Probe }> => {
        retryLedger.beginTest();
        waits.length = 0;
        events.length = 0;
        lookupModes.length = 0;
        lookupModes.push(...modes);
        lookupCalls.length = 0;
        const page = await (await browser.newContext()).newPage();
        const probe = new Probe(page);
        await page.goto(`${base}/typeahead?method=${method}`);
        return { page, probe };
      };
      // L1: the premature close once, then the answer: the search is repeated and passes, counted as a transient
      let { page, probe } = await openTypeahead('GET', ['premature', 'ok']);
      let message = '';
      try {
        await probe.searchLookup();
      } catch (error) {
        message = String(error);
      }
      check(message === '' && lookupCalls.length === 2 && (await page.locator('.opt').isVisible()), 'L1 the exact 400 once, then 200: the lookup GET is repeated once and the option appears', JSON.stringify({ message: message.slice(0, 120), calls: lookupCalls }));
      check(events.some((e) => e.kind === 'api-retry' && e.outcome === 'retrying') && events.some((e) => e.kind === 'api-retry' && e.outcome === 'recovered'), 'L1 the repeat is counted as a transient (retrying, recovered) in the pressure data');
      await page.context().close();
      // L2: mutation: one pass only (the old code) fails on the same answer
      ({ page, probe } = await openTypeahead('GET', ['premature', 'ok']));
      const pass = await probe.searchLookupOnePass();
      check(!pass.ok && /000000/.test(pass.premature ?? '') && lookupCalls.length === 1, 'L2 mutation: a single pass (the old code) fails on the premature-close 400 and goes no further', JSON.stringify(pass).slice(0, 160));
      await page.context().close();
      // L3: any other 400 is definitive: one lookup, the loud original failure
      ({ page, probe } = await openTypeahead('GET', ['other400', 'ok']));
      message = '';
      try {
        await probe.searchLookup();
      } catch (error) {
        message = String(error);
      }
      check(/returned no options after 1 attempt\(s\)/.test(message) && lookupCalls.length === 1 && waits.length === 0, 'L3 a 400 with another code is not retried: one lookup, no pause, the original failure', JSON.stringify({ message: message.slice(0, 120), calls: lookupCalls }));
      await page.context().close();
      // L4: the same 400 on a POST is not retried
      ({ page, probe } = await openTypeahead('POST', ['premature', 'ok']));
      message = '';
      try {
        await probe.searchLookup();
      } catch (error) {
        message = String(error);
      }
      check(message !== '' && lookupCalls.length === 1 && lookupCalls[0] === 'POST' && waits.length === 0, 'L4 the same 400 on a POST is not retried', JSON.stringify({ message: message.slice(0, 100), calls: lookupCalls }));
      await page.context().close();
      // L5: endless premature closes: a named failure after the policy's attempts
      ({ page, probe } = await openTypeahead('GET', Array(20).fill('premature')));
      message = '';
      try {
        await probe.searchLookup();
      } catch (error) {
        message = String(error);
      }
      check(/live search for "acme" kept answering HTTP 400 000000 "Connection prematurely closed BEFORE response" on GET \/v1\/companies\/lookup/.test(message) && /after 4 attempts/.test(message) && lookupCalls.length === 4, 'L5 endless premature closes fail by name after 4 lookups', JSON.stringify({ message: message.slice(0, 260), calls: lookupCalls.length }));
      await page.context().close();
    }

    // N1-N5: the Notes panel's chips stay disabled until its call answers (sandbox #273, deals.rbac:565: notes/relation and tenants/usage sent 09:00:21.5/22.6 and still in flight when the fixed 15 s ended). Scaled 1:10 (base 1.5 s, cap 4.5 s).
    {
      const openPanel = async (query: string): Promise<{ page: Page; probe: Probe }> => {
        const page = await (await browser.newContext()).newPage();
        const probe = new Probe(page); // before the page loads: the in-flight record sees the call the page sends at start-up
        const sent = page.waitForRequest((request) => /\/v1\/(notes|tenants|other)\//.test(request.url()), { timeout: 10000 });
        await page.goto(`${base}/panel?${query}`);
        await sent;
        return { page, probe };
      };
      const run = async (probe: Probe, page: Page): Promise<{ ok: boolean; seconds: number; message: string }> => {
        const t0 = Date.now();
        try {
          await probe.panelEnabled(page.locator('.chip'), 1500, 4500);
          return { ok: true, seconds: (Date.now() - t0) / 1000, message: '' };
        } catch (error) {
          return { ok: false, seconds: (Date.now() - t0) / 1000, message: String(error) };
        }
      };
      latencyWindow['samples'].length = 0; // recent calls were fast: no adaptive stretch
      retryLedger.beginTest();
      let { page, probe } = await openPanel('path=/v1/notes/relation&ms=3000');
      let r = await run(probe, page);
      check(r.ok && r.seconds >= 2.5 && r.seconds < 4.5, 'N1 chips still disabled at the base wait with notes/relation in flight: the wait continues and the chips enable when it answers (recent calls were fast)', JSON.stringify(r));
      await page.context().close();
      ({ page, probe } = await openPanel('path=/v1/tenants/usage&ms=3000'));
      r = await run(probe, page);
      check(r.ok && r.seconds >= 2.5 && r.seconds < 4.5, 'N2 the same for GET /v1/tenants/usage', JSON.stringify(r));
      await page.context().close();
      ({ page, probe } = await openPanel('path=/v1/notes/relation&ms=3000'));
      const t0 = Date.now();
      let old = '';
      try {
        await expect(page.locator('.chip'), 'old fixed wait').toBeEnabled({ timeout: 1500 });
      } catch (error) {
        old = String(error);
      }
      check(/toBeEnabled/.test(old) && Date.now() - t0 < 2600, 'N3 mutation: the old fixed wait gives up on the same page at the base time (what the 15 s did)', old.slice(0, 110));
      await page.context().close();
      ({ page, probe } = await openPanel('path=/v1/notes/relation&ms=5&status=500'));
      r = await run(probe, page);
      check(!r.ok && r.seconds >= 1.4 && r.seconds < 2.6, 'N4 a call that already FAILED (500) is not in flight: no extension, the wait ends at the base time', JSON.stringify({ ...r, message: r.message.slice(0, 80) }));
      await page.context().close();
      ({ page, probe } = await openPanel('path=/v1/notes/relation&ms=60000'));
      r = await run(probe, page);
      check(!r.ok && r.seconds >= 4.2 && r.seconds < 5.6, 'N5 a call that never answers is waited for only up to the cap (4.5 s here, 30 s in the suite)', JSON.stringify({ ...r, message: r.message.slice(0, 80) }));
      await page.context().close();
    }

    // R1-R4: the build notice of the task relation targets. The REAL getTaskRelationTargets runs against the fake app up to its first create (which the fake refuses), so the notice is
    // what is observed; nothing is built.
    {
      const realApi = config.apiBaseUrl;
      config.apiBaseUrl = base;
      const lines: Array<{ level: string; text: string }> = [];
      const original = { warn: logger.warn.bind(logger), info: logger.info.bind(logger) };
      logger.warn = ((text: string) => void lines.push({ level: 'warn', text: String(text) })) as typeof logger.warn;
      logger.info = ((text: string) => void lines.push({ level: 'info', text: String(text) })) as typeof logger.info;
      try {
        const page = await (await browser.newContext()).newPage();
        await page.goto(`${base}/signIn`);
        const payload = Buffer.from(JSON.stringify({ data: { accessToken: 'fake-access-token' } })).toString('base64');
        await page.evaluate((jwt) => window.localStorage.setItem('token', jwt), `h.${payload}.s`);
        const noticeFor = async (fromFixture: boolean): Promise<Array<{ level: string; text: string }>> => {
          lines.length = 0;
          await getTaskRelationTargets(page, fromFixture ? { fromFixture: true } : {}).catch(() => undefined);
          return lines.filter((l) => /relation targets/i.test(l.text));
        };
        const lazy = await noticeFor(false);
        check(lazy.some((l) => l.level === 'warn' && /INSIDE this test's time budget/.test(l.text)), 'R1 a set built from a page object inside a test logs the WARN that names the hidden cost', JSON.stringify(lazy).slice(0, 220));
        const fixture = await noticeFor(true);
        check(!fixture.some((l) => l.level === 'warn') && fixture.some((l) => l.level === 'info' && /in the fixture, before the test clock starts/.test(l.text)), 'R2 a set built by the fixture logs no WARN, only an INFO saying it is built before the test clock starts', JSON.stringify(fixture).slice(0, 220));
        // R3: mutation: the previous rule (a WARN on every build, the fixture path included) would fail R2
        const previousRule = (): Array<{ level: string; text: string }> => [{ level: 'warn', text: relationTargetsBuildNotice(1, false).text }];
        check(previousRule().some((l) => l.level === 'warn' && /INSIDE this test's time budget/.test(l.text)), 'R3 mutation: the previous rule (the same WARN for the fixture path) is exactly what R2 rejects');
        check(relationTargetsBuildNotice(7, true).level === 'info' && relationTargetsBuildNotice(7, false).level === 'warn', 'R4 the notice level follows the flag: fixture = info, in-test = warn');
        await page.context().close();
      } finally {
        logger.warn = original.warn as typeof logger.warn;
        logger.info = original.info as typeof logger.info;
        config.apiBaseUrl = realApi;
      }
    }

    // K1-K6: the shortcuts intro open (sandbox #273, KS11a: three start-up calls 429, the app showed Forbidden, users/me never sent, a 120 s wait). Waits scaled: 1.5 s base, 3 s cap; Retry-After 1 s.
    {
      const realApp = config.appUrl;
      const realApi = config.apiBaseUrl;
      const savedWait = { ...INTRO_USER_WAIT };
      config.appUrl = base;
      config.apiBaseUrl = base;
      INTRO_USER_WAIT.baseMs = 1500;
      INTRO_USER_WAIT.capMs = 3000;
      const openIntro = async (remaining429: number, usersMe: 'ok' | '401' = 'ok', delay = 0): Promise<{ page: Page; sp: ShortcutsPage }> => {
        forgetTestRateLimitBudget();
        ks.remaining429 = remaining429;
        ks.loads = 0;
        ks.usersMe = usersMe;
        ks.usersMeDelayMs = delay;
        const page = await (await browser.newContext()).newPage();
        const sp = new ShortcutsPage(page);
        await sp.openWithoutDismissal('/ks');
        return { page, sp };
      };
      try {
        // K1: the first load is a start-up 429 burst and Forbidden; the reload is fine and the intro opens
        let { page, sp } = await openIntro(1);
        let message = '';
        let t0 = Date.now();
        try {
          await sp.expectIntroOpen();
        } catch (error) {
          message = String(error);
        }
        check(message === '' && ks.loads === 2 && (await page.locator('[role="dialog"].shortcuts-intro').isVisible()), 'K1 three start-up calls answer 429 and the page shows Forbidden: one reload (after the 1 s Retry-After) and the intro opens', JSON.stringify({ message: message.slice(0, 200), loads: ks.loads, ms: Date.now() - t0 }));
        await page.context().close();
        // K2: it never recovers: a named failure inside the bound, nowhere near 120 s
        ({ page, sp } = await openIntro(99));
        message = '';
        t0 = Date.now();
        try {
          await sp.expectIntroOpen();
        } catch (error) {
          message = String(error);
        }
        const took = Date.now() - t0;
        check(/The app's start-up calls answered 429 and the page showed Forbidden after 5 reloads/.test(message) && /\/v1\/users\/me\/permissions 429/.test(message) && /\[page calls: failed reads: GET \/v1\/\S+ -> 429/.test(message) && ks.loads === 6 && took < 40000, 'K2 a page that never recovers fails by name after 5 reloads, with the 429 endpoints and the page calls, inside the bound', JSON.stringify({ message: message.slice(0, 420), loads: ks.loads, ms: took }));
        await page.context().close();
        // K3: a healthy open is untouched
        ({ page, sp } = await openIntro(0));
        t0 = Date.now();
        await sp.expectIntroOpen();
        check(ks.loads === 1 && (await page.locator('[role="dialog"].shortcuts-intro').isVisible()) && Date.now() - t0 < 4000, 'K3 a healthy open is untouched: one load, no reload, no wait', JSON.stringify({ loads: ks.loads, ms: Date.now() - t0 }));
        await page.context().close();
        // K4: mutation: the old open path (a plain wait for users/me OK) never finishes on the same page (3 s here stands for the 120 s)
        ks.remaining429 = 99;
        ks.loads = 0;
        const oldPage = await (await browser.newContext()).newPage();
        const oldWait = oldPage.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/users/me' && r.ok(), { timeout: 3000 });
        oldWait.catch(() => undefined);
        await oldPage.goto(`${base}/ks`, { waitUntil: 'domcontentloaded' });
        message = '';
        try {
          await oldWait;
        } catch (error) {
          message = String(error);
        }
        check(/Timeout 3000ms exceeded/.test(message) && ks.loads === 1, 'K4 mutation: the old open path (a plain wait for users/me OK, no Forbidden detection) hangs on the same page until its timeout, with no reload', message.slice(0, 100));
        await oldPage.context().close();
        // K5: users/me answered 401 (the start-up calls are fine): not a 429, no reload, the failure names it
        ({ page, sp } = await openIntro(0, '401'));
        message = '';
        try {
          await sp.expectIntroOpen();
        } catch (error) {
          message = String(error);
        }
        check(/GET \/v1\/users\/me was not answered OK on a Kylas host/.test(message) && !/answered 429/.test(message) && ks.loads === 1, 'K5 a users/me that answers 401 is not treated as a 429: one load, no reload, the original failure by name', JSON.stringify({ message: message.slice(0, 200), loads: ks.loads }));
        await page.context().close();
        // K6: users/me still in flight when the base wait ends (2.2 s against 1.5 s): the wait is extended while the call is in flight, no reload
        ({ page, sp } = await openIntro(0, 'ok', 2200));
        message = '';
        try {
          await sp.expectIntroOpen();
        } catch (error) {
          message = String(error);
        }
        check(message === '' && ks.loads === 1, 'K6 a users/me still in flight at the base wait is waited for (up to the cap), with no reload', JSON.stringify({ message: message.slice(0, 160), loads: ks.loads }));
        await page.context().close();
      } finally {
        config.appUrl = realApp;
        config.apiBaseUrl = realApi;
        INTRO_USER_WAIT.baseMs = savedWait.baseMs;
        INTRO_USER_WAIT.capMs = savedWait.capMs;
        forgetTestRateLimitBudget();
      }
    }

    // T1-T4: the app signed the user out just before the wait started (sandbox #273, deals.rbac:212: a 400 001002 at 08:43:15.207, the sign-in page at 08:43:15.83, the wait at 08:43:15.94)
    {
      let reauthCalls = 0;
      const makeManager = (behaviour: 'works' | 'fails'): AuthManager =>
        ({
          reauthenticatePage: async (page: Page) => {
            reauthCalls += 1;
            if (behaviour === 'fails') throw new Error('login failed (fake)');
            await page.context().addCookies([{ name: 'sess', value: 'ok', url: base }]);
            return undefined;
          },
          reauthenticatePageViaUI: async () => {
            throw new Error('the UI login was not expected here');
          },
        }) as unknown as AuthManager;
      const openSignedOut = async (behaviour: 'works' | 'fails' | 'none'): Promise<{ page: Page; probe: Probe }> => {
        reauthCalls = 0;
        retryLedger.beginTest();
        const context = await browser.newContext();
        const page = await context.newPage();
        const probe = new Probe(page);
        if (behaviour !== 'none') registerPageForRecovery(page, 'admin', makeManager(behaviour));
        await context.addCookies([{ name: 'sess', value: 'ok', url: base }]);
        await page.goto(`${base}/work`);
        await page.locator('#control').waitFor();
        await context.clearCookies(); // the sign-out
        await page.goto(`${base}/signIn`);
        return { page, probe };
      };
      // T1: already on /signIn when the wait arms: the session is recovered once, the page goes back to /work and the control renders
      let { page, probe } = await openSignedOut('works');
      let message = '';
      try {
        await probe.rendered(page.locator('#control'), 8000);
      } catch (error) {
        message = String(error);
      }
      check(message === '' && reauthCalls === 1 && page.url().endsWith('/work') && (await page.locator('#control').isVisible()), 'T1 a wait that starts on /signIn recovers the session once, returns to the last page and the control renders', JSON.stringify({ message: message.slice(0, 160), reauthCalls, url: page.url() }));
      await page.context().close();
      // T2: mutation: the old behaviour (no recovery when the page is already on /signIn): the control never renders
      ({ page, probe } = await openSignedOut('works'));
      message = '';
      try {
        await page.locator('#control').waitFor({ state: 'visible', timeout: 1500 });
      } catch (error) {
        message = String(error);
      }
      check(/Timeout 1500ms exceeded/.test(message) && reauthCalls === 0 && page.url().endsWith('/signIn'), 'T2 mutation: without the recovery the wait sits on the sign-in page and the control never renders', message.slice(0, 100));
      await page.context().close();
      // T3: a recovery that fails: the failure says the page was on the sign-in page, recovery ran once (no loop)
      ({ page, probe } = await openSignedOut('fails'));
      message = '';
      try {
        await probe.rendered(page.locator('#control'), 8000);
      } catch (error) {
        message = String(error);
      }
      check(/login failed \(fake\)/.test(message) && /was already on the sign-in page when this wait started/.test(message) && reauthCalls === 1, 'T3 a recovery that fails ends the wait by name (the page was already on the sign-in page), after one attempt', message.slice(0, 260));
      await page.context().close();
      // T4: a healthy page is not touched
      ({ page, probe } = await openSignedOut('works'));
      await page.context().addCookies([{ name: 'sess', value: 'ok', url: base }]);
      await page.goto(`${base}/work`);
      reauthCalls = 0;
      await probe.rendered(page.locator('#control'), 8000);
      check(reauthCalls === 0 && page.url().endsWith('/work'), 'T4 a page that is not on a sign-in page is waited on exactly as before: no recovery', String(reauthCalls));
      await page.context().close();
    }

    // S1-S3: the entity GET answered between the navigation and the moment the wait is armed (sandbox #273, deals.rbac:1107 attempt 1: GET answered 09:35:44.687, wait armed 09:35:45.161)
    {
      const openDetails = async (id: number, ms = 0): Promise<{ page: Page; probe: Probe }> => {
        const page = await (await browser.newContext()).newPage();
        const probe = new Probe(page);
        await page.goto(`${base}/details/${id}?ms=${ms}`, { waitUntil: 'load' });
        await page.locator('#d').filter({ hasText: /ok/ }).waitFor({ timeout: 5000 }).catch(() => undefined);
        return { page, probe };
      };
      // S1: the GET is long answered when the wait starts: the helper returns it at once
      let { page, probe } = await openDetails(1);
      const t0 = Date.now();
      const url = await probe.detailPage();
      check(/\/v1\/things\/1(\?|$)/.test(url) && Date.now() - t0 < 1500, 'S1 an entity GET answered before the wait was armed is found in the page\'s own record of responses: no wait, no reload', `${url} after ${Date.now() - t0} ms`);
      await page.context().close();
      // S2: mutation: the wait armed only now (the old helper) never sees it
      ({ page, probe } = await openDetails(1));
      let message = '';
      try {
        await probe.lateArmedDetailWait(1500);
      } catch (error) {
        message = String(error);
      }
      check(/no matching response within/.test(message), 'S2 mutation: a wait armed after the response (the old helper) times out on the same page', message.slice(0, 140));
      await page.context().close();
      // S3: a response from BEFORE the last navigation is not accepted: the second page answers 700 ms later, the helper waits for that one
      ({ page, probe } = await openDetails(1));
      await page.goto(`${base}/details/2?ms=700`, { waitUntil: 'domcontentloaded' });
      const t1 = Date.now();
      const second = await probe.detailPage();
      check(/\/v1\/things\/2(\?|$)/.test(second) && Date.now() - t1 >= 400, 'S3 the earlier page\'s response (things/1) is not taken for the new navigation: the helper waits for things/2', `${second} after ${Date.now() - t1} ms`);
      await page.context().close();
    }

    // Y1-Y6: the Leads list on a cached board (Kanban) view (sandbox #271/#272: L68's window, then the cache kept the board for minutes)
    {
      const openLeads = async (kanbanFor: number): Promise<{ page: Page; probe: Probe }> => {
        prefState.kanbanFor = kanbanFor;
        prefState.hits = 0;
        prefState.writes = 0;
        prefState.loads = 0;
        waits.length = 0;
        retryLedger.beginTest();
        const page = await (await browser.newContext()).newPage();
        const probe = new Probe(page);
        await page.goto(`${base}/leads`);
        return { page, probe };
      };
      // Y1: the context cached the board while L68's view was on; the server is back on the list view; the next load of the page still shows the board
      let { page, probe } = await openLeads(1);
      await page.locator('.kanban-board').waitFor({ state: 'visible' });
      prefState.kanbanFor = 0;
      await page.goto(`${base}/leads`);
      await page.locator('.kanban-board').waitFor({ state: 'visible' });
      check(prefState.hits === 1, 'Y1 setup: the second load is served from the cache (no second preference read) and still shows the board');
      await probe.recoverBoard();
      check((await page.locator('.rt-table').isVisible()) && !(await page.locator('.kanban-board').isVisible()), 'Y1 the cached preference is cleared, the page reloaded and the table appears', JSON.stringify(prefState));
      check(prefState.hits === 2 && prefState.loads === 3 && prefState.writes === 0 && waits.length === 0, 'Y1 one clear + one reload (the preference was read again once), nothing written to the server, no pause needed', JSON.stringify({ ...prefState, waits }));
      await page.context().close();

      // Y2: the server's saved view stays Kanban for the next 2 reads: the ladder pauses, then the table
      ({ page, probe } = await openLeads(3));
      await page.locator('.kanban-board').waitFor({ state: 'visible' });
      await probe.recoverBoard();
      check((await page.locator('.rt-table').isVisible()) && prefState.hits === 4 && prefState.writes === 0, 'Y2 a board that persists on the server for 2 reloads is cleared and reloaded 3 times, then the table appears', JSON.stringify(prefState));
      check(waits.length === 2 && waits[0] >= 2550 && waits[0] <= 3450 && waits[1] >= 4250 && waits[1] <= 5750, 'Y2 the pauses are the first two rungs of the page ladder (3 s, 5 s)', String(waits));
      await page.context().close();

      // Y3: never restores: a named failure after the ladder, bounded, still nothing written
      ({ page, probe } = await openLeads(999));
      await page.locator('.kanban-board').waitFor({ state: 'visible' });
      let message = '';
      try {
        await probe.recoverBoard();
      } catch (error) {
        message = String(error);
      }
      const waitedMs = waits.reduce((a, b) => a + b, 0);
      check(/The Fake Leads list still shows the board \(Kanban\) view after 8 reload\(s\) with the cached list preference cleared/.test(message) && /nothing was written to the account/.test(message), 'Y3 a board that never goes away fails by name after the ladder', message.slice(0, 300));
      check(prefState.writes === 0 && waits.length === 7 && waitedMs <= 84000 && prefState.hits === 9, 'Y3 bounded (8 reloads, 7 pauses, at most 84 s) and nothing written', JSON.stringify({ ...prefState, waited: Math.round(waitedMs / 1000) }));
      await page.context().close();

      // Y4: the list view is already showing: nothing cleared, no reload
      ({ page, probe } = await openLeads(0));
      await page.locator('.rt-table').waitFor({ state: 'visible' });
      await probe.recoverBoard();
      check(prefState.hits === 1 && prefState.loads === 1 && waits.length === 0, 'Y4 a list that shows its table is not touched: no clear, no reload, no pause', JSON.stringify(prefState));
      await page.context().close();

      // Y5: mutation: without the recovery the table wait fails on the cached board (what #271/#272 showed, at 120 s there)
      ({ page, probe } = await openLeads(1));
      await page.locator('.kanban-board').waitFor({ state: 'visible' });
      prefState.kanbanFor = 0;
      await page.goto(`${base}/leads`);
      message = '';
      try {
        await expect(page.locator('.rt-table'), 'Leads list table should be visible').toBeVisible({ timeout: 1500 });
      } catch (error) {
        message = String(error);
      }
      check(/Leads list table should be visible/.test(message) && !(await page.locator('.rt-table').isVisible()), 'Y5 mutation: the old table wait fails on the cached board while the server is already back on the list view', message.slice(0, 120));
      await page.context().close();

      // Y6: a table that is only slow to appear is waited for, not "recovered"
      ({ page, probe } = await openLeads(0));
      await page.evaluate(() => {
        const app = document.getElementById('app');
        if (app) app.innerHTML = '';
        setTimeout(() => {
          if (app) app.innerHTML = '<div class="rt-table">table</div>';
        }, 1800);
      });
      await probe.recoverBoard();
      check((await page.locator('.rt-table').isVisible()) && prefState.hits === 1 && prefState.loads === 1, 'Y6 a table that appears after 1.8 s is waited for: no clear, no reload', JSON.stringify(prefState));
      await page.context().close();
    }

    // Z1-Z5: the R65 baseline (sandbox #272: API 5, report 7, API 4 with the reads 47 s apart). The counts come from the fake app over real fetches.
    {
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${base}/select`);
      const readApi = (): Promise<number> => page.evaluate(() => fetch('/v1/api-count').then((r) => r.json()));
      const readReport = (): Promise<number> => page.evaluate(() => fetch('/v1/report-total').then((r) => r.json()));
      const feed = (tries: Array<[number, number, number]>): void => {
        apiQueue.length = 0;
        reportQueue.length = 0;
        for (const [before, report, after] of tries) {
          apiQueue.push(before, after);
          reportQueue.push(report);
        }
      };
      // the code this replaces: ONE bracket [min, max] of two API reads around a report read (the reads were 47 s apart in #272)
      const oldSingleRead = async (): Promise<boolean> => {
        const before = await readApi();
        const report = await readReport();
        const after = await readApi();
        return report >= Math.min(before, after) && report <= Math.max(before, after);
      };

      feed([[4, 4, 4]]);
      let r = await readReportAgainstStableApi(readApi, readReport);
      check(r.ok && r.readings.length === 1 && r.report === 4 && r.api === 4, 'Z1 a count that does not move around the report is settled on the first pair', JSON.stringify(r));

      feed([[5, 7, 4], [4, 5, 6], [6, 6, 6]]);
      r = await readReportAgainstStableApi(readApi, readReport);
      check(r.ok && r.readings.length === 3 && r.report === 6, 'Z2 a window that moves twice (5 -> 4, then 4 -> 6) is settled on the third pair, with the report equal to the stable count', JSON.stringify(r));

      feed([[5, 7, 4], [4, 5, 6], [6, 3, 6], [3, 3, 2], [2, 7, 2]]);
      r = await readReportAgainstStableApi(readApi, readReport);
      check(!r.ok && r.readings.length === 5, 'Z3 a baseline that never settles (moving, then a stable count the report does not match) stops after 5 tries without accepting any', JSON.stringify(r));
      check(
        describeStableReadings(r.readings) === '#1 API 5 -> report 7 -> API 4; #2 API 4 -> report 5 -> API 6; #3 API 6 -> report 3 -> API 6; #4 API 3 -> report 3 -> API 2; #5 API 2 -> report 7 -> API 2',
        'Z3 the failure message carries every reading',
        describeStableReadings(r.readings)
      );

      // Z4: mutation: the old single bracket rejects the very first (moving) pair of Z2, which the stability loop reads past
      feed([[5, 7, 4], [4, 4, 4]]);
      check(!(await oldSingleRead()), 'Z4 mutation: the old single read fails on the moving count (API 5, report 7, API 4), the same numbers as run #272');
      feed([[5, 7, 4], [4, 4, 4]]);
      r = await readReportAgainstStableApi(readApi, readReport);
      check(r.ok && r.readings.length === 2 && r.report === 4, 'Z4 and the stability loop settles on the same moving count at the second pair', JSON.stringify(r));

      // Z5: a report that lags a stable count is never accepted, even once (report 7 against a stable 4 in every pair)
      feed([[4, 7, 4], [4, 7, 4], [4, 7, 4], [4, 7, 4], [4, 7, 4]]);
      r = await readReportAgainstStableApi(readApi, readReport);
      check(!r.ok && r.readings.every((x) => x.before === x.after && x.report === 7), 'Z5 a report that stays 7 against a stable API count of 4 fails: the strict comparison is kept', JSON.stringify(r));
      await page.context().close();

      // Z6: the window start the report really uses (staging 2026-12-10: the API started at 07:10:49.068 and missed the lead of 07:10:21.393 that the report counted)
      const apiStart = new Date('2026-12-10T07:10:49.068Z');
      const lead = new Date('2026-12-10T07:10:21.393Z');
      const aligned = floorToReportMinute(apiStart);
      check(aligned.toISOString() === '2026-12-10T07:10:00.000Z' && apiStart.toISOString() === '2026-12-10T07:10:49.068Z', 'Z6 the report minute start drops seconds and milliseconds and does not change its input', aligned.toISOString());
      check(lead < apiStart && lead >= aligned, 'Z6 mutation: the lead the old exact-seconds window missed (07:10:21) lies inside the aligned window, which is the one the report counts');
    }

    // X1-X6: the list skeleton behind a slow call (sandbox #272 NT3: 12.9 s and 14.9 s answers, a fixed 15 s wait). Times are scaled 1:10 (base 1.5 s, cap 4.5 s).
    {
      const openSkeleton = async (ms: number, path = '/v1/notes/x'): Promise<{ page: Page; probe: Probe }> => {
        const page = await (await browser.newContext()).newPage();
        const probe = new Probe(page); // before the page loads: the tracker sees the call the page sends at start-up
        const callSent = page.waitForRequest((request) => new URL(request.url()).pathname === path, { timeout: 10000 });
        await page.goto(`${base}/list-skeleton?ms=${ms}&path=${path}`);
        await callSent; // the page has sent the call that fills the list (the tracker saw it first: it listens from the Probe's constructor)
        await page.locator('#list .sk').waitFor({ state: 'visible', timeout: 10000 });
        return { page, probe };
      };
      const outcome = async (probe: Probe, page: Page): Promise<{ ok: boolean; seconds: number; message: string }> => {
        const t0 = Date.now();
        try {
          await probe.listLoaded(page.locator('#list .sk'), 1500, 4500);
          return { ok: true, seconds: (Date.now() - t0) / 1000, message: '' };
        } catch (error) {
          return { ok: false, seconds: (Date.now() - t0) / 1000, message: String(error) };
        }
      };
      latencyWindow['samples'].length = 0;
      retryLedger.beginTest();
      // X1: the call answers after 3.0 s (twice the base): still in flight at the base deadline, so the wait continues and succeeds
      let { page, probe } = await openSkeleton(3000);
      let r = await outcome(probe, page);
      check(r.ok && r.seconds >= 2.5 && r.seconds < 4.5, 'X1 a skeleton whose notes call is still in flight at the base wait keeps waiting and clears when the call answers', JSON.stringify(r));
      await page.context().close();
      // X2: mutation: the old fixed bound (the base only) fails on the same page
      ({ page, probe } = await openSkeleton(3000));
      const t0 = Date.now();
      let old = '';
      try {
        await expect(page.locator('#list .sk'), 'old fixed wait').toHaveCount(0, { timeout: 1500 });
      } catch (error) {
        old = String(error);
      }
      check(/Expected: 0|toHaveCount/.test(old) && Date.now() - t0 < 2500, 'X2 mutation: the old fixed wait gives up on the same page 1.5 s in (what NT3 showed at 15 s)', old.slice(0, 120));
      await page.context().close();
      // X3: a skeleton with nothing in flight (the call is not a notes call) fails at the base wait, as before
      ({ page, probe } = await openSkeleton(3000, '/v1/other/x'));
      r = await outcome(probe, page);
      check(!r.ok && r.seconds >= 1.4 && r.seconds < 2.6, 'X3 a skeleton whose in-flight call is not a notes call is not extended: it fails at the base wait', JSON.stringify(r));
      await page.context().close();
      // X4: a call that never answers: bounded by the cap
      ({ page, probe } = await openSkeleton(60000));
      r = await outcome(probe, page);
      check(!r.ok && r.seconds >= 4.2 && r.seconds < 5.6 && /Expected: 0|toHaveCount/.test(r.message), 'X4 a notes call that never answers fails at the cap (4.5 s here, 30 s in the suite) with the original assertion', JSON.stringify({ ...r, message: r.message.slice(0, 100) }));
      await page.context().close();
      // X5: the test clock bounds the stretch: 22 s left (reserve 20 s) leaves no room, so the wait stays at the base
      retryLedger.beginTest(() => 22_000);
      ({ page, probe } = await openSkeleton(3000));
      r = await outcome(probe, page);
      check(!r.ok && r.seconds < 2.6, 'X5 with 22 s of the test left the stretch is refused (the last 20 s are kept): the wait stays at the base', JSON.stringify(r));
      await page.context().close();
      retryLedger.beginTest();
      // X6: latency-aware: ten recent slow calls stretch the base itself (x3 here), so a clear at 4.0 s with nothing in flight still passes
      for (let i = 0; i < 10; i += 1) latencyWindow.record(9000);
      ({ page, probe } = await openSkeleton(3600, '/v1/other/x'));
      r = await outcome(probe, page);
      check(r.ok && r.seconds >= 3.0 && r.seconds <= 4.5, 'X6 after slow calls the base wait itself stretches (1.5 s -> 4.5 s): a list that clears at 3.6 s with nothing in flight passes', JSON.stringify(r));
      await page.context().close();
      latencyWindow['samples'].length = 0;
    }

    // W1-W6: the Add form whose own read answered 429 and opened empty (sandbox #272, contacts.spec.ts:244, FFRC16)
    {
      const openFormPage = async (): Promise<{ page: Page; probe: Probe }> => {
        const page = await (await browser.newContext()).newPage();
        await page.goto(`${base}/form`);
        return { page, probe: new Probe(page) };
      };
      const addClicks = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { addClicks: number }).addClicks);
      const begin = (limited: number, status = 0): void => {
        retryLedger.beginTest();
        waits.length = 0;
        events.length = 0;
        layoutLimited = limited;
        layoutStatus = status;
        layoutHits.n = 0;
      };

      // W1: one 429, the empty form is closed and opened again by attempt 2: no waiting
      begin(1);
      let { page, probe } = await openFormPage();
      await probe.openForm();
      check((await page.locator('input[name="first"]').isVisible()) && (await addClicks(page)) === 2 && layoutHits.n === 2 && waits.length === 0, 'W1 an empty form (layout answered 429) is closed and opened again, and the input renders on the second open', JSON.stringify({ clicks: await addClicks(page), hits: layoutHits.n, waits }));
      await page.context().close();

      // W2: five 429s: the 3 plain attempts are used up, the 429 ladder takes over (waits 3 s and 5 s), the 6th open renders
      begin(5);
      ({ page, probe } = await openFormPage());
      await probe.openForm();
      check((await page.locator('input[name="first"]').isVisible()) && layoutHits.n === 6, 'W2 five 429s in a row: the form renders on the 6th open, after the plain attempts and the ladder', JSON.stringify({ hits: layoutHits.n }));
      check(waits.length === 2 && waits[0] >= 2550 && waits[0] <= 3450 && waits[1] >= 4250 && waits[1] <= 5750, 'W2 the ladder pauses are its first two rungs (3 s, 5 s, +-15%)', String(waits));
      check(events.some((e) => e.kind === 'api-retry' && e.outcome === 'retrying') && events.some((e) => e.kind === 'api-retry' && e.outcome === 'recovered'), 'W2 the reopenings are counted (retrying, recovered)');
      await page.context().close();

      // W3: never clears: a named failure after the plain attempts and the whole ladder, bounded
      begin(9999);
      ({ page, probe } = await openFormPage());
      let message = '';
      try {
        await probe.openForm();
      } catch (error) {
        message = String(error);
      }
      const waited = waits.reduce((a, b) => a + b, 0);
      check(/The Add Thing form never rendered its first field: a page read answered 429/.test(message) && /8 attempts/.test(message) && /failed reads: GET \/v1\/layout -> 429/.test(message), 'W3 a form that never renders fails by name: the 429, the 8 reopenings and the failed read', message.slice(0, 400));
      check(layoutHits.n === 3 + 8 && waits.length === 7 && waited <= 84000, 'W3 bounded: 3 plain attempts + 8 ladder attempts, 7 pauses, at most 84 s of waiting', JSON.stringify({ hits: layoutHits.n, waited: Math.round(waited / 1000) }));
      await page.context().close();

      // W4: a form that is open and filled is never touched
      begin(0);
      ({ page, probe } = await openFormPage());
      await probe.openForm();
      await page.locator('input[name="first"]').fill('typed by the test');
      await probe.openForm();
      check((await page.locator('input[name="first"]').inputValue()) === 'typed by the test' && (await addClicks(page)) === 1 && layoutHits.n === 1, 'W4 a form that is open and filled is not closed, reopened or re-clicked', JSON.stringify({ value: await page.locator('input[name="first"]').inputValue(), clicks: await addClicks(page) }));
      await page.context().close();

      // W5: mutation: the old loop (re-click only when no modal is open) never rebuilds the empty form
      begin(5);
      ({ page, probe } = await openFormPage());
      message = '';
      try {
        await probe.openFormOld();
      } catch (error) {
        message = String(error);
      }
      check(message !== '' && (await addClicks(page)) === 1 && layoutHits.n === 1, 'W5 mutation: the old loop waits on the empty form three times and fails (1 click, 1 layout read)', JSON.stringify({ clicks: await addClicks(page), hits: layoutHits.n }));
      await page.context().close();

      // W6: a failed read that is not a 429 gets no ladder: the 3 plain attempts, then the loud original failure
      begin(0, 500);
      ({ page, probe } = await openFormPage());
      message = '';
      try {
        await probe.openForm();
      } catch (error) {
        message = String(error);
      }
      check(message !== '' && !/never rendered its first field/.test(message) && waits.length === 0 && layoutHits.n === 3, 'W6 a 500 on the form read gets the 3 plain attempts and no ladder', JSON.stringify({ hits: layoutHits.n, waits }));
      await page.context().close();
      layoutStatus = 0;
    }

    // V1-V5: the react-select menu that is shut under an attempt (sandbox #272, call-logs.spec.ts:756)
    {
      const openPage = async (): Promise<{ page: Page; probe: Probe }> => {
        const page = await (await browser.newContext()).newPage();
        await page.goto(`${base}/select`);
        return { page, probe: new Probe(page) };
      };
      const reopen = (page: Page): MenuOpts['reopen'] => ({
        isOpen: () => page.locator('.is-invalid__menu').first().isVisible(),
        open: () => page.locator('#ctl').click({ timeout: 3000 }),
      });
      // `options.count()` answers, then the app re-renders the menu shut (what the slow answers did in #272); once
      const dropAfterFirstCount = (page: Page, locator: Locator): Locator => {
        let dropped = false;
        return new Proxy(locator, {
          get(target, prop) {
            if (prop === 'count') {
              return async () => {
                const n = await target.count();
                if (!dropped) {
                  dropped = true;
                  await page.evaluate(() => (window as unknown as { dropMenu: () => void }).dropMenu());
                }
                return n;
              };
            }
            const value = (target as unknown as Record<string | symbol, unknown>)[prop];
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      };
      const clicks = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { ctlClicks: number }).ctlClicks);

      // V1: closed under attempt 1, reopened for attempt 2, selected
      let { page, probe } = await openPage();
      await page.locator('#ctl').click();
      let options = dropAfterFirstCount(page, page.locator('.is-invalid__option'));
      let text = '';
      let message = '';
      try {
        text = await probe.pickRandom(options, { reopen: reopen(page), actionTimeoutMs: 1200 });
      } catch (error) {
        message = String(error);
      }
      check(/^Option \d$/.test(text) && message === '' && (await page.locator('#val').textContent()) === text, 'V1 a menu shut under attempt 1 is reopened for attempt 2 and the option is selected', message || text);
      check((await clicks(page)) === 2, 'V1 the control was clicked exactly twice: once by the test to open it, once to reopen it', String(await clicks(page)));
      await page.context().close();

      // V2: the same fake app without `reopen` (the old behaviour) fails all 3 attempts on the closed menu
      ({ page, probe } = await openPage());
      await page.locator('#ctl').click();
      options = dropAfterFirstCount(page, page.locator('.is-invalid__option'));
      message = '';
      const startedAt = Date.now();
      try {
        await probe.pickRandom(options, { actionTimeoutMs: 700 });
      } catch (error) {
        message = String(error);
      }
      check(/failed to select any of 5 options after 3 attempts/.test(message) && (await clicks(page)) === 1, 'V2 mutation: without reopening, all 3 attempts hit the closed menu (the #272 failure)', message.slice(0, 200));
      check(Date.now() - startedAt < 10000, 'V2 and it is still bounded (3 attempts of 0.7 s)');
      await page.context().close();

      // V3: an open menu is never toggled shut: attempt 1 fails for another reason (the read times out once), the menu is still open for attempt 2
      ({ page, probe } = await openPage());
      await page.locator('#ctl').click();
      let failOnce = true;
      const flaky = new Proxy(page.locator('.is-invalid__option'), {
        get(target, prop) {
          if (prop === 'nth') {
            return (i: number) => {
              const real = target.nth(i);
              if (!failOnce) return real;
              failOnce = false;
              return new Proxy(real, { get: (t, p) => (p === 'textContent' ? () => Promise.reject(new Error('TimeoutError: textContent')) : bindOf(t, p)) });
            };
          }
          return bindOf(target, prop);
        },
      });
      function bindOf(t: object, p: string | symbol): unknown {
        const v = (t as Record<string | symbol, unknown>)[p];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      }
      message = '';
      try {
        text = await probe.pickRandom(flaky, { reopen: reopen(page), actionTimeoutMs: 1200 });
      } catch (error) {
        message = String(error);
      }
      check(/^Option \d$/.test(text) && message === '' && (await clicks(page)) === 1, 'V3 an attempt that fails while the menu is still open does not click the control again (it would shut the menu)', `${message} clicks=${await clicks(page)}`);
      await page.context().close();

      // V4: a control that never opens the menu: the failure names it after 3 bounded attempts
      ({ page, probe } = await openPage());
      await page.evaluate(() => {
        (window as unknown as { neverOpens: boolean }).neverOpens = true;
      });
      await page.evaluate(() => (window as unknown as { dropMenu: () => void }).dropMenu());
      await page.evaluate(() => {
        const host = document.getElementById('host')!;
        host.innerHTML = '<div class="is-invalid__menu"><div class="is-invalid__option">Option 0</div></div>';
      });
      options = dropAfterFirstCount(page, page.locator('.is-invalid__option'));
      message = '';
      const t0 = Date.now();
      try {
        await probe.pickRandom(options, { reopen: reopen(page), actionTimeoutMs: 700 });
      } catch (error) {
        message = String(error);
      }
      check(/failed to select any of 1 options after 3 attempts/.test(message) && /could not|shows no options|waitFor|Timeout/.test(message) && Date.now() - t0 < 15000, 'V4 a menu that cannot be reopened fails by name after 3 bounded attempts', message.slice(0, 240));
      check((await clicks(page)) === 3, 'V4 it tried to reopen once per attempt, no more', String(await clicks(page)));
      await page.context().close();
    }

    // B1-B10: a list page the app never rendered anything on (run #274: 3 x 120 s per test, here with a 1.5 s navigation timeout)
    {
      const realNavigation = config.timeouts.navigation;
      (config.timeouts as { navigation: number }).navigation = 1500;
      const listEvents = (): Array<{ kind: string; outcome: string }> => events.filter((e) => e.kind === 'blank-app-page');
      const openList = async (mode: string, query = ''): Promise<{ page: Page; probe: Probe }> => {
        retryLedger.beginTest();
        events.length = 0;
        blankLoads[mode] = 0;
        const page = await (await browser.newContext()).newPage();
        const probe = new Probe(page);
        await page.goto(`${base}/list-blank?mode=${mode}${query}`);
        return { page, probe };
      };
      const run = async (fn: () => Promise<void>): Promise<{ message: string; ms: number }> => {
        const t0 = Date.now();
        let message = '';
        try {
          await fn();
        } catch (error) {
          message = String(error);
        }
        return { message, ms: Date.now() - t0 };
      };
      try {
        // B1: the signature fails by name after the first wait, with the page state in the message, one page load only (no reload retry)
        let { page, probe } = await openList('blank');
        const blank = await run(() => probe.entityList());
        check(/Probe list: the app rendered nothing for \d+ms/.test(blank.message) && /\[page state\]/.test(blank.message) && /\.rt-table=0/.test(blank.message), 'B1 the blank-page signature fails by name with the page state in the message', blank.message.slice(0, 300));
        check(blank.ms < 3300 && blankLoads.blank === 1, 'B2 it fails after ONE wait (about 1.5 s here), and the table wait and the reload retry are not repeated (1 page load)', `${blank.ms} ms, loads ${blankLoads.blank}`);
        check(listEvents().length === 1 && listEvents()[0].outcome === 'failed', 'B3 it is counted once as an environment event (kind blank-app-page)', JSON.stringify(events));
        await page.context().close();

        // B4: mutation: the guard switched off = the old code: three waits and a reload, no name
        ({ page, probe } = await openList('blank'));
        const old = await run(() => probe.entityListWithoutGuard());
        check(old.ms >= 4200 && blankLoads.blank === 2 && !/rendered nothing/.test(old.message) && /list table should be visible/.test(old.message), 'B4 mutation: without the guard the same page takes 3 waits (about 4.5 s) and a reload, and fails unnamed', `${old.ms} ms, loads ${blankLoads.blank}, ${old.message.slice(0, 160)}`);
        check(listEvents().length === 0, 'B4 mutation: and nothing is counted');
        await page.context().close();

        // B5: never a pass or a skip: the call rejects with an Error and nothing is annotated as skipped
        ({ page, probe } = await openList('blank'));
        let resolved = false;
        let rejection: unknown = null;
        try {
          await probe.entityList();
          resolved = true;
        } catch (error) {
          rejection = error;
        }
        check(!resolved && rejection instanceof Error, 'B5 the wait rejects with an Error: it is never a pass and never a skip');
        await page.context().close();

        // B6: a healthy list returns at once and is not counted
        ({ page, probe } = await openList('healthy'));
        const healthy = await run(() => probe.entityList());
        check(healthy.message === '' && healthy.ms < 1400 && listEvents().length === 0, 'B6 a healthy list is untouched and not counted', `${healthy.ms} ms ${healthy.message.slice(0, 120)}`);
        await page.context().close();

        // B7: slow but answering: the call is still unanswered at the end of the first wait, so the existing wait runs on and the table arrives
        ({ page, probe } = await openList('slow'));
        const slow = await run(() => probe.entityList());
        check(slow.message === '' && listEvents().length === 0 && (await page.locator('.rt-table').count()) === 1, 'B7 a slow but answering list keeps the existing wait and renders (no guard)', `${slow.ms} ms ${slow.message.slice(0, 160)}`);
        await page.context().close();

        // B8: the app's 429 page keeps its recovery (Refresh), then the list renders
        blankRateLimited = 2;
        ({ page, probe } = await openList('limited'));
        const limited = await run(() => probe.entityList());
        check(limited.message === '' && listEvents().length === 0 && (await page.locator('.rt-table').count()) === 1, 'B8 the 429 page is recovered by the existing refreshes and the list renders (no guard)', limited.message.slice(0, 200));
        await page.context().close();

        // B9: a Forbidden page and the sign-in page are not the signature: the old sequence still runs (reload and a second wait), never named "rendered nothing"
        ({ page, probe } = await openList('forbidden'));
        const forbidden = await run(() => probe.entityList());
        check(!/rendered nothing/.test(forbidden.message) && blankLoads.forbidden === 2 && listEvents().length === 0, 'B9 a Forbidden page keeps the existing path (reload, second wait) and is not counted as blank', `loads ${blankLoads.forbidden} ${forbidden.message.slice(0, 120)}`);
        await page.context().close();
        retryLedger.beginTest();
        events.length = 0;
        blankLoads.signin = 0;
        const signedOut = await (await browser.newContext()).newPage();
        const signedOutProbe = new Probe(signedOut);
        await signedOut.goto(`${base}/signIn`);
        const signIn = await run(() => signedOutProbe.entityList());
        check(!/rendered nothing/.test(signIn.message) && /list table should be visible/.test(signIn.message) && listEvents().length === 0, 'B9 the sign-in page keeps the existing path and is not counted as blank', signIn.message.slice(0, 160));
        await signedOut.context().close();

        // B10: a /v1/ call that failed at transport level (not an abort) is not the signature: the reload retry that may fix it still runs
        ({ page, probe } = await openList('broken'));
        const broken = await run(() => probe.entityList());
        check(!/rendered nothing/.test(broken.message) && blankLoads.broken === 2 && listEvents().length === 0, 'B10 a transport failure keeps the existing reload retry and is not counted as blank', `loads ${blankLoads.broken} ${broken.message.slice(0, 120)}`);
        await page.context().close();
      } finally {
        (config.timeouts as { navigation: number }).navigation = realNavigation;
      }
    }
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
  process.stdout.write(`\n${total - failed}/${total} checks passed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
