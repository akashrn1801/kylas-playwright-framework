/**
 * Offline proof of the UI half of ADR 0030 in a REAL chromium against a local fake app (nothing touches Kylas):
 *   U1-U3  the app's 429 page: bounded refreshes with backoff, counted; a page that clears is recovered; a page that never clears fails by name
 *   U4-U7  a block with 0 elements: the failure names the failed or unanswered calls; a healthy page's failure is left exactly as it was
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
import { retryClock, retryLedger } from '../src/utils/pressure';
import { ErrorCollector } from '../src/error-collector/ErrorCollector';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total += 1;
  if (!ok) failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}\n`);
};

class Probe extends BasePage {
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
    check(/still showed its rate-limit page/.test(message) && /after 4 refreshes/.test(message) && /backend 429/.test(message), 'U4 a page that stays rate limited fails by name after the bounded refreshes', message.split('\n')[0]);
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
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
  process.stdout.write(`\n${total - failed}/${total} checks passed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
