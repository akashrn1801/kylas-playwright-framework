/**
 * Offline proof of the UI half of ADR 0030 in a REAL chromium against a local fake app (nothing touches Kylas):
 *   U1-U3  the app's 429 page: bounded refreshes with backoff, counted; a page that clears is recovered; a page that never clears fails by name
 *   U4-U7  a block with 0 elements: the failure names the failed or unanswered calls; a healthy page's failure is left exactly as it was
 *   X1-X6  a list skeleton that clears after the old fixed 15 s bound: stretched by recent latency and by a call still in flight, bounded by the cap and the test clock (run #272 NT3)
 *   W1-W6  an Add form whose own read answered 429 and opened EMPTY: reopened, on the 429 ladder, never when filled, a named failure when it never clears (run #272)
 *   V1-V5  a react-select menu that is re-rendered shut while an attempt waits: every attempt reopens it only when it is closed (run #272, call-logs:756)
 * Run: npm run check:ui-resilience
 */
process.env.ENV = 'qa';
for (const key of ['QA_APP_URL', 'QA_API_BASE_URL']) process.env[key] ||= 'http://127.0.0.1:1';
for (const key of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RESTRICTED_EMAIL', 'QA_RESTRICTED_PASSWORD']) process.env[key] ||= 'offline-check';

import * as http from 'http';
import { AddressInfo } from 'net';
import { chromium, Locator, Page, expect } from '@playwright/test';
import { BasePage } from '../src/core/BasePage';
import { RATE_LIMIT_PAGE } from '../src/auth/authManager';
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
  listLoaded(skeleton: Locator, baseMs: number, capMs: number): Promise<void> {
    return this.waitForListLoaded(skeleton, 'probe list should finish loading', { baseMs, capMs, inFlight: /\/v1\/notes\// });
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
let layoutLimited = 0; // how many of the next /v1/layout reads get a 429
let layoutStatus = 0; // when set, every /v1/layout read answers this status instead
const layoutHits = { n: 0 };
const hits = { items: 0 };
const server = http.createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0];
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
  if (url === '/list-skeleton') {
    // the list shows skeleton rows until its call answers; ?ms= is how long that call takes, ?path= which API path it uses
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body><div id="list"><div class="sk">loading</div></div><script>
      fetch('${q.get('path') ?? '/v1/notes/x'}?ms=${q.get('ms') ?? '0'}').then((r) => r.text()).then(() => { document.getElementById('list').innerHTML = ''; });
    </script></body>`);
    return;
  }
  if (url.startsWith('/v1/notes/') || url.startsWith('/v1/other/')) {
    const ms = Number(new URL(req.url ?? '', 'http://x').searchParams.get('ms') ?? '0');
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }, ms);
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
    check(/still showed its rate-limit page/.test(message) && /after 7 refreshes/.test(message) && /backend 429/.test(message), 'U4 a page that stays rate limited fails by name after the bounded refreshes', message.split('\n')[0]);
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
      check(/The Add Thing form never rendered its first field: a page read answered 429/.test(message) && /7 attempts/.test(message) && /failed reads: GET \/v1\/layout -> 429/.test(message), 'W3 a form that never renders fails by name: the 429, the 7 reopenings and the failed read', message.slice(0, 400));
      check(layoutHits.n === 3 + 7 && waits.length === 6 && waited <= 67000, 'W3 bounded: 3 plain attempts + 7 ladder attempts, 6 pauses, at most 67 s of waiting', JSON.stringify({ hits: layoutHits.n, waited: Math.round(waited / 1000) }));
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
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
  process.stdout.write(`\n${total - failed}/${total} checks passed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
