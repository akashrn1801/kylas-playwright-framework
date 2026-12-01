/**
 * Offline check of BasePage's fail-fast waits (waitForRendered(), explainAppErrorPage(), click()) against a local
 * HTTP server and a real chromium: no Kylas environment, no login.
 *
 *   npm run check:fail-fast
 *
 * Each case reproduces a failure seen in the 2026-11-03 sandbox run (docs/known-issues, flaky-fix-3): a control that
 * can never appear because the app shows its error screen or a page-critical GET answered 429, and a click covered by
 * `<div class="app-error something-is-broken">`. They used to wait 120 s / the whole 480 s test timeout. Exit 1 on any
 * failed check.
 */
import * as http from 'http';
import { chromium, Locator } from '@playwright/test';
import { BasePage } from '../src/core/BasePage';
import { config, shortcutsMode, shortcutsOverride } from '../config/config';
import { SHORTCUTS_NOT_DEPLOYED_REASON, decideShortcutsRun, detectShortcutsFeature } from '../src/modules/shortcuts/shortcutsFeature';
import { dismissCtrlKAnnouncement, ensureIntroSeen, installIntroPopupGuard, introSeenProblem, releaseIntroPopupGuard } from '../src/utils/announcementPopup';

class Probe extends BasePage {
  rendered(locator: Locator, description: string, timeout?: number): Promise<void> {
    return this.waitForRendered(locator, description, timeout);
  }
  clicked(locator: Locator, description: string): Promise<void> {
    return this.click(locator, description);
  }
}

let failures = 0;
const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const check = (ok: boolean, what: string, detail = ''): void => {
  if (!ok) failures += 1;
  out(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && detail ? `  -> ${detail}` : ''}`);
};

const page = (body: string, script = ''): string => `<html><body>${body}<script>${script}</script></body></html>`;
const ctrlK = (title: string, delayMs = 0): string => {
  const html = `<div class="shortcuts-intro-layer" style="position:fixed;left:0;top:0;right:0;bottom:0;background:#fff"><div class="shortcuts-intro" role="dialog" aria-modal="true" aria-labelledby="shortcuts-intro-title"><h2 id="shortcuts-intro-title">${title}</h2><button class="shortcuts-intro__primary" onclick="window.tried=true">Try it now</button><button class="shortcuts-intro__later" onclick="document.querySelector('.shortcuts-intro-layer').remove()">Maybe later</button></div></div>`;
  return page('<button id="b" onclick="window.pressed=true">Type</button><div id="host"></div>', `setTimeout(function(){document.getElementById('host').innerHTML=${JSON.stringify(html)}},${delayMs})`);
};
const ROUTES: Record<string, string> = {
  '/ctrlk': ctrlK('Do almost anything in Kylas with Ctrl K'),
  '/ctrlk-late': ctrlK('Do almost anything in Kylas with Ctrl K', 1500),
  '/ctrlk-other': ctrlK('Something else entirely'),
  // piece 1b: the run-time probe for the Keyboard shortcuts feature (src/modules/shortcuts/shortcutsFeature.ts)
  '/sc-present': page('<input data-testid="global-search-box"><div id="h"></div>', "setTimeout(function(){document.getElementById('h').innerHTML='<button class=\"global-search__palette\">k</button>'},300)"),
  '/sc-absent': page('<input data-testid="global-search-box">'),
  '/sc-broken': page('<p>Something is broken here</p>'),
  '/ok': page('<input name="x">'),
  '/slow': page('<div id="m"></div>', "setTimeout(function(){document.getElementById('m').innerHTML='<input name=x>'},7000)"),
  '/broken': page('<div class="app-error something-is-broken">Something is broken here</div>'),
  '/skeleton': page('<div>skeleton</div>', "fetch('/v1/deals/1')"),
  '/plan': page('<div id="plan-upgrade-modal" class="modal show" role="dialog" style="display:block"><div class="modal-title">Upgrade your plan</div><p>Record limit reached</p></div>'),
  '/modal': page('<div class="modal show" role="dialog" style="display:block"><h5 class="modal-title">Confirm delete</h5></div>'),
  '/covered': page('<button id="b">Type</button><div class="app-error something-is-broken" style="position:fixed;left:0;top:0;right:0;bottom:0;background:#fff">Something is broken here</div>'),
};

async function main(): Promise<void> {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/v1/deals/1')) {
      res.statusCode = 429;
      res.end('{}');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(ROUTES[req.url ?? ''] ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  const pg = await browser.newPage();
  const probe = new Probe(pg);
  const input = pg.locator('input[name=x]');

  const timed = async (path: string, fn: () => Promise<void>): Promise<{ ms: number; error?: Error }> => {
    await pg.goto(base + path);
    const started = Date.now();
    try {
      await fn();
      return { ms: Date.now() - started };
    } catch (error) {
      return { ms: Date.now() - started, error: error as Error };
    }
  };

  let r = await timed('/ok', () => probe.rendered(input, 'present control'));
  check(!r.error && r.ms < 3000, 'a control that is there returns at once', `${r.ms} ms ${r.error?.message ?? ''}`);

  r = await timed('/slow', () => probe.rendered(input, 'slow control', 30000));
  check(!r.error && r.ms >= 6000 && r.ms < 12000, 'a control that renders after 7 s is still waited for (no false fail-fast)', `${r.ms} ms ${r.error?.message ?? ''}`);

  r = await timed('/broken', () => probe.rendered(input, 'form behind the error screen', 60000));
  check(!!r.error && /Something is broken/.test(r.error.message) && r.ms < 10000, 'the app error screen fails within seconds and names it', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  r = await timed('/skeleton', () => probe.rendered(input, 'form whose data GET answers 429', 60000));
  check(!!r.error && /GET \/v1\/deals\/\{id\} -> 429/.test(r.error.message) && r.ms < 25000, 'a 429 on the page\'s GET fails after the 15 s grace and names the request', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  r = await timed('/skeleton', () => probe.rendered(input, 'short budget', 8000));
  check(!!r.error && /Timeout 8000ms|Timeout \d+ms exceeded/.test(r.error.message), 'with a budget shorter than the grace the plain timeout error is unchanged', r.error?.message ?? 'no error');

  r = await timed('/covered', () => probe.clicked(pg.locator('#b'), 'type dropdown'));
  check(!!r.error && /error screen \("Something is broken"\)/.test(r.error.message) && r.ms < 25000, 'a click covered by the error screen fails in ~15 s (was 657 retries until the test timeout) and names it', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  // Plan-limit modal and other overlays (2026-11-26): named in the failure; a plain missing element stays plain.
  r = await timed('/plan', () => probe.rendered(input, 'Add form behind the plan modal', 60000));
  check(!!r.error && /Kylas showed 'Upgrade your plan' \(account plan limit reached\)/.test(r.error.message) && r.ms < 10000, 'the plan-upgrade modal fails within seconds and names its title', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  r = await timed('/modal', () => probe.rendered(input, 'form behind another modal', 6000));
  check(!!r.error && /a modal or overlay is open over the page \('Confirm delete'\)/.test(r.error.message) && !/plan limit/.test(r.error.message), 'another open modal is named by its title once the wait runs out, and is not called a plan limit', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  r = await timed('/ok', () => probe.rendered(pg.locator('input[name=absent]'), 'control that is not on the page', 6000));
  check(!!r.error && !/modal|overlay|plan limit/i.test(r.error.message), 'red sample: a normal missing element is reported as before, no modal or plan-limit wording', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  r = await timed('/plan', () => probe.clicked(pg.locator('#absent'), 'Add button behind the plan modal'));
  check(!!r.error && /account plan limit reached/.test(r.error.message), 'a click that fails behind the plan-upgrade modal names it', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  // Ctrl K announcement (2026-11-27): only that exact pop-up is dismissed, once, by "Maybe later"; nothing else is touched.
  const popupGone = (): Promise<boolean> => pg.locator('.shortcuts-intro').count().then((n) => n === 0);
  await pg.goto(base + '/ctrlk');
  let t0 = Date.now();
  let dismissed = await dismissCtrlKAnnouncement(pg);
  check(dismissed && (await popupGone()) && !(await pg.evaluate(() => (window as unknown as { tried?: boolean }).tried)), 'the Ctrl K pop-up is dismissed with "Maybe later" (never "Try it now")', `${Date.now() - t0} ms`);

  t0 = Date.now();
  await probe.navigateTo(base + '/ctrlk');
  check(await popupGone(), 'navigateTo() dismisses the Ctrl K pop-up that is already there', `${Date.now() - t0} ms`);

  r = await timed('/ctrlk-late', async () => {
    await pg.locator('.shortcuts-intro').waitFor({ state: 'visible', timeout: 5000 });
    await probe.clicked(pg.locator('#b'), 'Type button covered by the Ctrl K pop-up');
  });
  check(!r.error && (await popupGone()) && (await pg.evaluate(() => (window as unknown as { pressed?: boolean }).pressed === true)) && r.ms < 8000, 'a click covered by the Ctrl K pop-up dismisses it first (no 15 s click timeout) and then clicks the target', `${r.ms} ms ${r.error?.message ?? ''}`);

  await pg.goto(base + '/ok');
  t0 = Date.now();
  dismissed = await dismissCtrlKAnnouncement(pg);
  check(!dismissed && Date.now() - t0 < 500, 'the page-ready guard on a page without the pop-up returns at once (no waiting)', `${Date.now() - t0} ms`);

  await pg.goto(base + '/ctrlk-other');
  dismissed = await dismissCtrlKAnnouncement(pg);
  check(!dismissed && !(await popupGone()), 'red sample: a pop-up with the same container but another title is NOT dismissed');
  r = await timed('/ctrlk-other', () => probe.rendered(input, 'form behind a different announcement', 6000));
  check(!!r.error && /a modal or overlay is open over the page \('Something else entirely'\)/.test(r.error.message) && (await pg.locator('.shortcuts-intro').count()) === 1, 'red sample: a different overlay still fails by name and stays open', `${r.ms} ms ${r.error?.message ?? 'no error'}`);

  await pg.goto(base + '/plan');
  dismissed = await dismissCtrlKAnnouncement(pg);
  check(!dismissed && (await pg.locator('#plan-upgrade-modal').count()) === 1, 'red sample: the plan-upgrade modal is not touched by the guard');

  // KI-78 (qa run 46019807812): the context safety net is a locator handler on every page of the context, so a RAW
  // locator.click (what the page objects use) is covered too; a different overlay is not touched; the opt-out removes it.
  const wasPressed = (p: typeof pg): Promise<boolean> => p.evaluate(() => (window as unknown as { pressed?: boolean }).pressed === true);
  const wasTried = (p: typeof pg): Promise<boolean> => p.evaluate(() => (window as unknown as { tried?: boolean }).tried === true);
  const guarded = await browser.newContext();
  installIntroPopupGuard(guarded);
  const g1 = await guarded.newPage();
  await g1.goto(base + '/ctrlk');
  await g1.locator('#b').click({ timeout: 5000 });
  check((await g1.locator('.shortcuts-intro').count()) === 0 && (await wasPressed(g1)) && !(await wasTried(g1)), 'context safety net: a raw locator.click behind the Ctrl K pop-up dismisses it ("Maybe later", never "Try it now") and clicks');
  const g2 = await guarded.newPage();
  await g2.goto(base + '/ctrlk-late');
  // a page-level condition, not locator.waitFor: the handler also intercepts locator waits and would dismiss the pop-up first
  await g2.waitForFunction(() => !!document.querySelector('.shortcuts-intro'), undefined, { timeout: 5000 });
  await g2.locator('#b').click({ timeout: 5000 });
  check((await g2.locator('.shortcuts-intro').count()) === 0 && (await wasPressed(g2)), 'context safety net: a page opened later (context.newPage) is covered, also for a pop-up that shows after the load');
  const g3 = await guarded.newPage();
  await g3.goto(base + '/ctrlk-other');
  const blocked = await g3.locator('#b').click({ timeout: 1500 }).then(() => false, () => true);
  check(blocked && (await g3.locator('.shortcuts-intro').count()) === 1, 'red sample: the context safety net does not touch a pop-up with another title');
  await releaseIntroPopupGuard(guarded);
  const g4 = await guarded.newPage();
  await g4.goto(base + '/ctrlk');
  const releasedBlocked = await g4.locator('#b').click({ timeout: 1500 }).then(() => false, () => true);
  check(releasedBlocked && (await g4.locator('.shortcuts-intro').count()) === 1, 'opt-out: after releaseIntroPopupGuard the pop-up stays on the page');
  check((await g1.locator('.shortcuts-intro').count()) === 0 && !(await g1.locator('#b').click({ timeout: 1500 }).then(() => false, () => true)), 'opt-out: a page that existed before the release is unguarded but unaffected when no pop-up is there');
  await guarded.close();

  // a state may be saved only when the user is in `seen`; an environment without the feature is skipped, never failed
  check(!!introSeenProblem({ featurePresent: true, userId: '7', seen: false }) && /user 7/.test(introSeenProblem({ featurePresent: true, userId: '7', seen: false }) ?? ''), 'the state check refuses a page where the feature is present and the user is not in seen, naming the user');
  check(introSeenProblem({ featurePresent: true, userId: '7', seen: true }) === null && introSeenProblem({ featurePresent: false, userId: '7', seen: false }) === null, 'the state check passes when the user is in seen, and skips an environment without the feature');

  // ADR 0020: when the pop-up does not show within the wait, the login path writes the user into `seen` itself (the app's
  // value shape: numeric id, other keys kept); it throws only when the userId is unknown.
  const seenValue = (): Promise<string | null> => pg.evaluate(() => window.localStorage.getItem('kylas.keyboardShortcuts'));
  await pg.goto(base + '/ok');
  await pg.evaluate(() => {
    window.localStorage.clear();
    window.localStorage.setItem('userId', '7');
  });
  t0 = Date.now();
  await ensureIntroSeen(pg, 'check', 600);
  check((await seenValue()) === '{"seen":[7]}' && Date.now() - t0 >= 500 && Date.now() - t0 < 4000, 'no pop-up within the wait: the user is written into seen in the value shape the app writes ({"seen":[7]})', `${Date.now() - t0} ms ${await seenValue()}`);

  await pg.evaluate(() => window.localStorage.setItem('kylas.keyboardShortcuts', '{"7":{"preferences":{"enabled":true,"paletteKey":"k","singleKey":true,"defaultScope":"ALL"}},"seen":[3]}'));
  await ensureIntroSeen(pg, 'check', 300);
  check((await seenValue()) === '{"7":{"preferences":{"enabled":true,"paletteKey":"k","singleKey":true,"defaultScope":"ALL"}},"seen":[3,7]}', 'the write keeps the user\'s preferences and the other users in seen', `${await seenValue()}`);

  const before = await seenValue();
  t0 = Date.now();
  await ensureIntroSeen(pg, 'check', 5000);
  check((await seenValue()) === before && Date.now() - t0 < 1500, 'a user already in seen is left as is and nothing is waited for', `${Date.now() - t0} ms`);

  await pg.evaluate(() => {
    window.localStorage.clear();
  });
  const noUser = await ensureIntroSeen(pg, 'check', 300).then(() => null, (error: unknown) => String(error));
  check(!!noUser && /no userId/.test(noUser) && (await seenValue()) === null, 'without a userId it throws, naming the cause, and writes nothing', `${noUser}`);

  await pg.goto(base + '/ctrlk');
  await pg.evaluate(() => window.localStorage.setItem('userId', '7'));
  await ensureIntroSeen(pg, 'check', 3000);
  check((await popupGone()) && (await seenValue()) === '{"seen":[7]}' && !(await wasTried(pg)), 'a pop-up that is there is dismissed ("Maybe later") and the user ends up in seen');

  // Piece 1b: the feature is detected at run time. The absent branch cannot be proven live without a staging login, so it is
  // proven here: absent skips with the reason, a page that did not load FAILS, the override is respected.
  await pg.goto(base + '/sc-present');
  t0 = Date.now();
  const detectedPresent = await detectShortcutsFeature(pg, { appLoadedMs: 2000, hintMs: 2000 });
  check(detectedPresent === true && Date.now() - t0 >= 250, 'feature present: the header hint that shows up after 300 ms is waited for and detected', `${detectedPresent} ${Date.now() - t0} ms`);

  await pg.goto(base + '/sc-absent');
  t0 = Date.now();
  const detectedAbsent = await detectShortcutsFeature(pg, { appLoadedMs: 2000, hintMs: 600 });
  check(detectedAbsent === false && Date.now() - t0 >= 500 && Date.now() - t0 < 3000, 'feature absent: the search box is there, the hint never comes, detection answers "no" after the one bounded wait', `${detectedAbsent} ${Date.now() - t0} ms`);

  await pg.goto(base + '/sc-broken');
  t0 = Date.now();
  const notLoaded = await detectShortcutsFeature(pg, { appLoadedMs: 700, hintMs: 600 }).then(() => null, (error: unknown) => String(error));
  check(!!notLoaded && /did not load/.test(notLoaded) && /not an environment without the feature/.test(notLoaded) && Date.now() - t0 < 3000, 'app not loaded (no header search box): detection THROWS naming a broken page, it never answers "absent"', `${notLoaded ?? 'no error'}`);

  const closedForProbe = await browser.newPage();
  await closedForProbe.goto(base + '/sc-absent');
  await closedForProbe.close();
  const closedResult = await detectShortcutsFeature(closedForProbe, { appLoadedMs: 700, hintMs: 600 }).then(() => 'answered', () => 'threw');
  check(closedResult === 'threw', 'a page that closes under the probe throws; only a timeout of the hint wait counts as absent');

  let probeCalls = 0;
  const probeTrue = async (): Promise<boolean> => {
    probeCalls += 1;
    return true;
  };
  const probeFalse = async (): Promise<boolean> => {
    probeCalls += 1;
    return false;
  };
  const onDecision = await decideShortcutsRun('on', probeFalse);
  const offDecision = await decideShortcutsRun('off', probeTrue);
  check(onDecision.run && onDecision.how === 'forced' && !offDecision.run && offDecision.how === 'forced' && !!offDecision.reason && probeCalls === 0, 'override on runs and override off skips with a reason, neither probes the app', `${JSON.stringify({ onDecision, offDecision, probeCalls })}`);
  const autoYes = await decideShortcutsRun('auto', probeTrue);
  const autoNo = await decideShortcutsRun('auto', probeFalse);
  check(autoYes.run && autoYes.reason === null && !autoNo.run && autoNo.reason === SHORTCUTS_NOT_DEPLOYED_REASON && SHORTCUTS_NOT_DEPLOYED_REASON === 'Keyboard shortcuts not deployed on this environment', 'auto: detected runs; not detected skips with the reason "Keyboard shortcuts not deployed on this environment"', `${JSON.stringify({ autoYes, autoNo })}`);
  const probeThrows = await decideShortcutsRun('auto', async () => {
    throw new Error('the page is broken');
  }).then(() => 'decided', (error: unknown) => String(error));
  check(/the page is broken/.test(probeThrows), 'auto: a probe that throws (broken page) propagates, so the run fails instead of skipping', probeThrows);

  const savedOverride = process.env.SHORTCUTS_FEATURE;
  try {
    delete process.env.SHORTCUTS_FEATURE;
    const unset = shortcutsOverride();
    process.env.SHORTCUTS_FEATURE = ' ON ';
    const asOn = shortcutsOverride();
    process.env.SHORTCUTS_FEATURE = 'off';
    const asOff = shortcutsOverride();
    const modeOff = shortcutsMode();
    process.env.SHORTCUTS_FEATURE = '';
    const empty = shortcutsOverride();
    process.env.SHORTCUTS_FEATURE = 'maybe';
    const invalid = (() => {
      try {
        shortcutsOverride();
        return 'accepted';
      } catch (error) {
        return String(error);
      }
    })();
    check(unset === null && empty === null && asOn === 'on' && asOff === 'off' && modeOff === 'off' && /must be "on" or "off"/.test(invalid), 'SHORTCUTS_FEATURE: unset or empty = no override, on/off (any case, trimmed) respected and decides the mode, anything else throws', `${JSON.stringify({ unset, empty, asOn, asOff, modeOff, invalid })}`);
    delete process.env.SHORTCUTS_FEATURE;
    check(shortcutsMode() === 'auto' && config.shortcuts.mode.qa === 'auto' && config.shortcuts.mode.staging === 'auto' && config.shortcuts.mode.prod === 'auto', 'config.shortcuts is "auto" on qa, staging and prod (no hard-coded true/false)');
  } finally {
    if (savedOverride === undefined) delete process.env.SHORTCUTS_FEATURE;
    else process.env.SHORTCUTS_FEATURE = savedOverride;
  }

  const closed = await browser.newPage();
  await closed.close();
  check((await dismissCtrlKAnnouncement(closed)) === false, 'the guard never throws (closed page)');

  await browser.close();
  server.close();
  out(failures === 0 ? '\ncheck:fail-fast — all checks passed' : `\ncheck:fail-fast — ${failures} check(s) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  out(`check:fail-fast crashed: ${String(error)}`);
  process.exitCode = 1;
});
