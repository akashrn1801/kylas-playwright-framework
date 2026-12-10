/**
 * ADDITIONS TO src/fixtures/index.ts
 *
 * Add this import at the top of the existing fixtures/index.ts:
 * import { ErrorCollector } from '../error-collector/ErrorCollector';
 *
 * Then replace the adminPage fixture with the version below that includes
 * error listener attachment. Do the same for restrictedPage.
 *
 * The key additions per page fixture are:
 * 1. ErrorCollector.setCurrentTest(testInfo.title, testInfo.file)
 * 2. attachErrorListeners(page) call
 * 3. ErrorCollector.clearCurrentTest() in the use() callback
 */

import { test as base, Page, BrowserContext, Browser, TestInfo } from '@playwright/test';
import { config } from '../../config/config';
import * as path from 'path';
import { ErrorCollector } from '../error-collector/ErrorCollector';
import { AuthManager, registerPageForRecovery, isSessionExpiryPage } from '../auth/authManager';
import { logger } from '../utils/logger';
import { beginPressureTest, latencyWindow, observePressure } from '../utils/pressure';
import { SLOW_CALL_MS } from '../utils/transientPolicy';
import { isThirdPartyUrl } from '../error-collector/errorFilters';
import { safeWaitForURL } from '../utils/navigation';
import { redactTokens } from '../utils/apiClient';
import { LeadApi, readAccessToken, deleteLeadAndConversion, reportLeadConversion, ListPreferences } from '../utils/leadApi';
import { reportCreatedRecord } from '../utils/createdRecords';
import { installIntroPopupGuard } from '../utils/announcementPopup';
import { ShareRuleApi } from '../utils/shareRuleApi';
import { ensureTaskRelationTargetsForRole, RELATION_TARGETS_FIXTURE_TIMEOUT_MS } from '../modules/tasks/TaskRelationTargets';
import type { ShareEntityType } from '../core/sharePermissions';

const stateFor = (role: string) =>
  path.join(__dirname, '../auth/storageStates', config.env, `${role}.json`);

// ── Session expiry detection ─────────────────────────────────────────────────

function attachSessionExpiryListener(page: Page, role: 'admin' | 'restricted', authManager: AuthManager): void {
  // WHY: a 401 or a sign-out redirect says THIS page lost its session; the saved file is shared by every worker,
  // so it is cleared only when the backend rejects the saved token (ADR 0017, B5). One 401 on one endpoint, or
  // an app-side sign-out while the token is still accepted, no longer makes every worker log in again.
  page.on('response', async (response) => {
    if (response.status() === 401) {
      const url = response.url();
      if (url.includes('/v1/') || url.includes('/api/')) {
        logger.warn(`Session expiry suspected for ${role} — 401 on ${url}`);
        await authManager.clearStorageStateIfRejected(role, `401 on ${new URL(url).pathname}`).catch(() => false);
      }
    }
  });

  // WHY: Watch for navigation to /signIn mid-test
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      const url = frame.url();
      if (url.includes('/signIn') || url.includes('/login')) {
        logger.warn(`Session expiry suspected for ${role} — redirected to ${url}`);
        authManager.clearStorageStateIfRejected(role, 'redirect to sign-in').catch(() => false);
      }
    }
  });
}

// ── Error listener attachment ─────────────────────────────────────────────────

function attachErrorListeners(page: Page): void {
  // WHY: pageerror — uncaught JS exceptions in the browser (e.g. ReferenceError)
  page.on('pageerror', (err: Error) => {
    ErrorCollector.capture({
      type: 'pageerror',
      message: err.message || String(err),
      url: err.stack?.split('\n')[1]?.trim(),
    });
  });

  // WHY: console — captures console.error() calls from app code
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      ErrorCollector.capture({
        type: 'console-error',
        message: msg.text(),
        url: msg.location()?.url,
      });
    }
  });

  // WHY: requestfailed — DNS failures, connection refused, request aborted
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    const method = request.method();
    const resourceType = request.resourceType();
    ErrorCollector.capture({
      type: 'requestfailed',
      message: failure?.errorText || 'Request failed',
      url: request.url(),
      method,
      responseBody: `Resource type: ${resourceType} | Failure: ${failure?.errorText || 'unknown'}`,
    });
  });

  // ADR 0030 (environment pressure): a Kylas API call that took SLOW_CALL_MS or longer is counted (layer "page"); its 429/5xx answers
  // are counted by the response listener below. Third-party hosts (Sentry and the like) are ignored.
  page.on('requestfinished', (request) => {
    try {
      const type = request.resourceType();
      if (type !== 'xhr' && type !== 'fetch') return;
      const url = new URL(request.url());
      if (!/^\/v\d\//.test(url.pathname) || isThirdPartyUrl(request.url())) return;
      const ms = request.timing().responseEnd;
      if (ms > 0) latencyWindow.record(ms);
      if (ms >= SLOW_CALL_MS) observePressure({ type: 'slow', layer: 'page', label: `${request.method()} ${url.pathname}`, durationMs: Math.round(ms) });
    } catch {
      /* counting must never break a test */
    }
  });

  // WHY: response — captures 4xx/5xx HTTP errors from the CRM API
  // Captures method, response body and API error message for full context
  page.on('response', async (response) => {
    const status = response.status();
    if (status >= 400) {
      const method = response.request().method();
      let responseBody: string | undefined;
      let apiErrorMessage: string | undefined;
      let apiErrorCode: string | undefined;
      try {
        const text = await response.text();
        responseBody = text.substring(0, 500);
        // WHY: Try to extract error message from JSON response body
        // Kylas API returns { message: '...' } or { error: '...' } on failures
        try {
          const json = JSON.parse(text);
          apiErrorMessage =
            json?.message || json?.error || json?.errorMessage || json?.details || undefined;
          if (apiErrorMessage) apiErrorMessage = String(apiErrorMessage).substring(0, 300);
          // WHY captured separately from apiErrorMessage (2026-08-11): Kylas's
          // own error-code field is inconsistently named across modules
          // (`errorCode` on most, but literally `code` on Products &
          // Services's 403 RBAC response — confirmed live via
          // assertForbiddenOnRestrictedEdit()'s own body.code check) and was
          // never captured into anything before this — isExpectedRbacError()
          // could only ever pattern-match the human-readable message text,
          // never the actual machine-readable code, no matter how the
          // RBAC_EXPECTED_ERROR_CODES allowlist was configured.
          apiErrorCode = json?.errorCode || json?.code || undefined;
          if (apiErrorCode) apiErrorCode = String(apiErrorCode);
        } catch {
          // not JSON — use raw text as error message if short
          if (text.length < 200) apiErrorMessage = text;
        }
      } catch {
        responseBody = undefined;
      }
      ErrorCollector.capture({
        type: 'response-error',
        message: `HTTP ${status} [${method}] ${response.url()}`,
        url: response.url(),
        method,
        statusCode: status,
        responseBody,
        apiErrorMessage,
        apiErrorCode,
      });
    }
  });
}

// ── Role page lifecycle (shared by adminPage + restrictedPage) ────────────────

// WHY 'wrongPage' as its own named outcome, not folded into 'timeout'
// (2026-09-09 — see docs/known-issues/ci-pipelines.md for the full
// investigation and reasoning): this used to be a strict two-outcome race
// (sales / signIn) where ANYTHING else silently became 'timeout' — correct
// for a genuinely hung/unresponsive load, but WRONG for a page that loaded
// successfully and is genuinely authenticated, just not on /sales/ (real,
// confirmed case: landing on /setup, most likely the Kylas app's own
// server-side "resume last visited section" behavior for the shared
// account, colliding with a DIFFERENT concurrent shard's own test activity
// under sharded CI). Those two situations need different remedies — a hung
// page justifies createRolePage()'s existing full relogin; an authenticated
// page on the wrong URL doesn't, and that remedy doesn't even address the
// real cause, so it can recur. 'wrongPage' is deliberately generic (same-
// origin, not signIn, not a recognized session-expiry symptom — see
// navigateAndConfirmLoggedIn()'s own comment) rather than hardcoded to
// /setup specifically, so any future new same-origin misdirect the app ever
// introduces lands in this same bucket automatically with no code change —
// the classification is extensible by construction, not by enumeration.
type NavOutcome = 'sales' | 'signIn' | 'wrongPage' | 'timeout';

// WHY: Confirmed live (2026-07-06) — this used to be duplicated 2x per fixture
// (once for the "fresh" path, once for the "session expired" path), and the
// ONLY session-expiry detection was a one-shot check of page.url() for
// '/signIn'/'/login' taken right after goto(). If the page was neither on
// signIn NOR yet on /sales/ within the timeout (a one-off slow load, or a
// session that expired in the brief window between AuthManager's own
// validation and this page's navigation), there was NO recovery path at
// all — a hard, unrecoverable `waitForURL` timeout failed the test outright.
// This raced the two genuine terminal outcomes instead of a blind wait, so a
// signIn/login redirect is caught whenever it actually happens, and gives a
// bounded number of forced-relogin retries before finally throwing — a real
// failure (e.g. the app is genuinely down) still fails loudly, it's just no
// longer indistinguishable from an ordinary, recoverable session expiry.
// WHY a real, computed deadline threaded through every step, instead of a
// fixed per-attempt timeout (redesigned 2026-08-26 — an earlier version of
// this fix statically padded testInfo.timeout by a guessed +120000ms;
// rejected as patch work, not a root-cause fix, since it didn't explain WHY
// the existing budget was insufficient, just made the guess bigger for one
// environment). The real root cause: navigateAndConfirmLoggedIn()'s own
// retry budget (up to 3 goto attempts, each independently allowed up to
// 60000ms) and createRolePage()'s outer 2-attempt recovery loop were each
// sized in isolation, with no shared awareness of the ONE governing ceiling
// (Playwright's own test timeout) they all run inside — so a slow attempt 1
// could silently consume the entire budget before recovery ever got a fair
// chance, confirmed live (sandbox run 32857739191, 2026-08-25: a recovery
// login was killed the instant it started, because attempt 1's own
// navigation had already exhausted the shared clock). A single deadline,
// derived as a fraction of whatever testInfo.timeout ACTUALLY is right now
// (120000ms on CI, 480000ms locally, or anything this config is ever changed
// to — zero environment-specific hardcoding), makes every step shrink its
// own wait to fit whatever time is genuinely left, and fail FAST with a
// clear diagnostic the moment there isn't enough left for a meaningful
// attempt — rather than blindly starting a wait it structurally cannot
// finish before Playwright's own blunt, contextless kill fires. Mirrors this
// codebase's own already-proven pattern for the identical class of problem —
// see `docs/known-issues/reporting-and-notifications.md`, where a fixed
// retry-delay list was replaced with a real elapsed-time-bounded backoff for
// the same underlying reason ("a bigger guessed number is still a disguised
// ceiling").
const SETUP_DEADLINE_FRACTION = 0.85;
const MIN_GOTO_STEP_BUDGET_MS = 5000;
const MIN_RECOVERY_BUDGET_MS = 15000;
// Half: with a 102 s CI setup budget the first /sales/ race gets at most ~50 s,
// leaving well over MIN_RECOVERY_BUDGET_MS for the forced /sales/home retry.
const NON_FINAL_RACE_BUDGET_SHARE = 0.5;

async function navigateAndConfirmLoggedIn(
  page: Page,
  role: 'admin' | 'restricted',
  deadline: number,
  // WHY this parameter exists at all, defaulting to config.appUrl (real,
  // confirmed live bug, 2026-09-21 — found while investigating a
  // consistently-reproducing Form Fields test failure): the 'wrongPage'
  // retry below used to always re-navigate to this exact same bare
  // config.appUrl (the generic app origin, i.e.
  // QA_APP_URL) — a reasonable remedy IF landing away from /sales/ were a
  // one-off timing race, but proven wrong for a genuinely STABLE cause:
  // the Kylas app's own "resume last visited section" behavior can
  // deterministically keep sending a generic-entry-URL navigation to
  // /setup for as long as that account's server-side last-visited state
  // stays pointed there (confirmed live: 5 of 6 consecutive real attempts
  // all landed on /setup, all from the exact same plain re-navigation,
  // after this account's admin role had spent the session repeatedly
  // exercising the Form Fields settings pages — the first feature in this
  // codebase to do so this heavily). Retrying the IDENTICAL navigation
  // against a stable cause reproduces the IDENTICAL wrong outcome, not a
  // different one — the existing 2-attempt loop below was structurally
  // unable to ever succeed once this state was reached. Passing a more
  // specific, forcing target (`/sales/home`) on the wrongPage-triggered
  // retry sidesteps whatever "resume last section" logic a bare origin
  // navigation invokes, without touching the FIRST attempt's own
  // behavior (still the plain config.appUrl entry point, unchanged).
  navigationTargetUrl: string = config.appUrl,
  // WHY a share of the remaining budget for the /sales/-vs-/signIn race (sandbox
  // run 40821683680, quotations.rbac:369 and deals.rbac:593, both attempt 1 at
  // 1.7 min = the whole 102 s setup budget): the race used to wait up to
  // min(config.timeouts.navigation, everything left) for a URL that was never
  // coming (the app had resumed the account's last-visited section, /setup).
  // Only AFTER it timed out was the landing classified 'wrongPage', by which time
  // 0 ms were left, so the forced `/sales/home` recovery below never ran and the
  // test failed with "only 0ms left". Every non-final attempt passes a share < 1
  // so a wrongPage/timeout outcome is classified with budget to spare; the final
  // attempt keeps the whole remainder (nothing follows it). This only SHORTENS a
  // wait that was already failing; a normal login reaches /sales/ in seconds.
  raceBudgetShare: number = 1
): Promise<NavOutcome> {
  // WHY: QA env has intermittent TCP timeouts under parallel load — retry the
  // raw navigation itself before ever judging where it landed. Each attempt's
  // own timeout is capped by whatever real time remains before `deadline`,
  // not a flat 60000ms regardless of how much of the shared budget is
  // already spent.
  for (let gotoAttempt = 1; gotoAttempt <= 3; gotoAttempt++) {
    const budget = deadline - Date.now();
    if (budget < MIN_GOTO_STEP_BUDGET_MS) {
      logger.warn(
        `${role}Page goto: only ${Math.max(0, budget)}ms left before the fixture-setup deadline — ` +
          `not attempting goto (attempt ${gotoAttempt}/3)`
      );
      return 'timeout';
    }
    try {
      await page.goto(navigationTargetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(60000, budget) });
      break;
    } catch (e) {
      if (gotoAttempt === 3) throw e;
      const remaining = deadline - Date.now();
      if (remaining < MIN_GOTO_STEP_BUDGET_MS) throw e;
      const backoffBudget = Math.min(3000, remaining);
      logger.warn(`${role}Page goto attempt ${gotoAttempt} failed — backing off (up to ${backoffBudget}ms) before retrying`);
      // WHY page.waitForLoadState() instead of an unconditional fixed sleep
      // (found and fixed 2026-08-26 — this exact line was flagged by the
      // pre-commit hook as a genuine pre-existing blind-wait call that
      // happened to move into the staged diff, the same class of catch
      // already documented in docs/known-issues/locators-and-timing.md):
      // a failed goto() can still be completing its navigation in the
      // background (it can throw on the waitUntil condition timing out
      // while the page genuinely finishes loading moments later) — waiting
      // on the page's own real load state, bounded by the same backoff
      // budget, resolves EARLY the instant that happens instead of always
      // waiting the full duration, and degrades identically (a bounded,
      // capped wait) when it doesn't. The .catch(() => {}) also closes a
      // real latent gap the old fixed sleep had: on an already-closed/
      // crashed page (e.g. the "Target page, context or browser has been
      // closed" class from the 2026-08-25 investigation), the old call
      // threw uncaught here — this doesn't.
      await page.waitForLoadState('load', { timeout: backoffBudget }).catch(() => {});
    }
  }

  // WHY: migrated 2026-07-19 to safeWaitForURL() — both branches were bare
  // waitForURL() calls defaulting to 'load'. This function runs on EVERY
  // test's fixture setup — CI evidence (2026-07-19, sandbox run 29673393047,
  // commit a91270f) shows 58 "Test timeout of 120000ms exceeded while
  // setting up 'adminPage'/'restrictedPage'" failures, several tracing
  // through this exact code path (createRolePage → getContextForRole). The
  // race's own timeout is now also deadline-bounded, same reasoning as above.
  const raceTimeout = Math.max(
    MIN_GOTO_STEP_BUDGET_MS,
    Math.min(config.timeouts.navigation, Math.floor((deadline - Date.now()) * raceBudgetShare))
  );
  const raceOutcome = await Promise.race([
    safeWaitForURL(page, /sales\//, raceTimeout)
      .then((): NavOutcome => 'sales')
      .catch((): NavOutcome => 'timeout'),
    safeWaitForURL(page, /\/(signIn|login)/, raceTimeout)
      .then((): NavOutcome => 'signIn')
      .catch((): NavOutcome => 'timeout'),
  ]);
  if (raceOutcome !== 'timeout') return raceOutcome;

  // WHY isSessionExpiryPage() checked FIRST, before ever considering
  // 'wrongPage' (2026-09-09 — added after being asked directly whether a
  // same-origin, non-login page could ALSO be a subtler invalid-session
  // state, not just a genuine misdirect): confirmed yes — CLAUDE.md's own
  // documented "Session expiry has more than one symptom" rule and
  // authManager.ts's own isSessionExpiryPage() WHY comment both describe
  // exactly this: a "Forbidden" bootstrap-time page rendered on a FRESH
  // load/reload (this function's exact context) with the URL left
  // completely unchanged — same-origin, not /signIn, easily mistaken for a
  // genuine "authenticated but on the wrong page" case by a URL-only check.
  // That page means the session is genuinely invalid and needs the real
  // remedy (full relogin) — retrying plain navigation to the same URL would
  // very likely just render the same Forbidden page again, having
  // authenticated nothing. This reuses the SAME shared check the mid-test
  // click()/fill() recovery path already trusts (never a second, drifting
  // copy of the body-text pattern) — and independently, this is a genuine
  // pre-existing gap being closed as a side effect: this fixture-setup
  // navigation had never once checked for the Forbidden pattern before
  // today, only the mid-test BasePage path had, meaning a Forbidden page
  // during fixture setup was ALWAYS silently misclassified as plain
  // 'timeout', even before 'wrongPage' existed as a concept.
  if (await isSessionExpiryPage(page)) {
    return 'signIn';
  }

  // WHY 'wrongPage', not 'timeout', for anything left (2026-09-09): having
  // just ruled out both the URL-based signIn redirect (the race above) AND
  // the body-text-based Forbidden symptom (immediately above), whatever
  // remains that's still on this app's own origin is genuinely authenticated
  // — just not on /sales/. See NavOutcome's own WHY comment for the full
  // reasoning on why this is deliberately a generic, extensible bucket
  // rather than a check hardcoded to today's one observed case (/setup).
  const currentUrl = page.url();
  const appOrigin = config.appUrl.replace(/\/+$/, '');
  if (currentUrl.startsWith(appOrigin)) {
    return 'wrongPage';
  }

  return 'timeout';
}

async function dismissStartupPopup(page: Page): Promise<void> {
  try {
    const popup = page.locator('#cancel[data-dismiss="modal"]');
    await popup.waitFor({ state: 'visible', timeout: 3000 });
    await popup.click();
    await popup.waitFor({ state: 'hidden', timeout: 3000 });
  } catch {
    /* no popup — continue */
  }
}

let pressureTestId: string | undefined;

async function createRolePage(
  browser: Browser,
  role: 'admin' | 'restricted',
  testInfo: TestInfo,
  use: (page: Page) => Promise<void>,
  introPopupGuard: boolean
): Promise<void> {
  // WHY: Set current test context so errors captured during this test
  // are tagged with the correct test title and file
  ErrorCollector.setCurrentTest(testInfo.title, testInfo.file);
  // ADR 0030: the shared retry policy's per-test wait budget starts with the test (once, though two role fixtures may call this).
  if (pressureTestId !== testInfo.testId) {
    pressureTestId = testInfo.testId;
    const startedAt = Date.now();
    beginPressureTest(() => testInfo.timeout - (Date.now() - startedAt));
  }

  // WHY 85% of whatever testInfo.timeout currently is, not a fixed number:
  // see navigateAndConfirmLoggedIn()'s own WHY comment for the full
  // reasoning. This scales automatically with CI's 120000ms, local dev's
  // 480000ms, or any future value — reserving the remaining 15% guarantees
  // the test body + normal teardown always keep a real slice of the shared
  // clock, rather than fixture setup being free to consume the entire
  // budget as it could before (which is exactly what happened in the
  // confirmed live failures this replaces).
  const setupDeadline = Date.now() + testInfo.timeout * SETUP_DEADLINE_FRACTION;

  // WHY: Use AuthManager.getContextForRole() instead of raw storageState —
  // AuthManager validates the session before creating the context and
  // re-logins automatically if expired. This prevents mid-suite session
  // expiry from causing flaky failures.
  const authManager = new AuthManager(browser);
  let context = await authManager.getContextForRole(role, { introPopupGuard });
  let page = await context.newPage();

  // WHY: Attach error listeners before navigating so we capture ALL errors
  // from the very first page load, not just after the test starts
  attachErrorListeners(page);
  attachSessionExpiryListener(page, role, authManager);
  // WHY: registers (role, authManager) for this exact page so BasePage's
  // click()/fill() can call tryRecoverSessionForPage() if a mid-test
  // redirect to /signIn is ever hit — see authManager.ts's own comment for
  // the full mechanism and why a WeakMap registry instead of a constructor
  // param on every page object.
  registerPageForRecovery(page, role, authManager);

  // Login pacing is the cross-process login slot gate in src/auth/loginGate.ts (ADR 0016, S2), not a random sleep here.

  const maxAttempts = 2;
  let landed = false;
  // WHY mutable, starting at config.appUrl (see navigateAndConfirmLoggedIn()'s
  // own WHY comment on its navigationTargetUrl parameter for the full
  // incident): only the wrongPage branch below ever changes this, to a more
  // specific, forcing URL — every other path (a fresh context after a full
  // relogin) intentionally goes back to the generic entry point, since a
  // full relogin already addresses a different failure class entirely and
  // has no reason to assume the same "resume last section" state applies.
  // ADR 0017 (B5): go straight to /sales/home. The bare origin made the app "resume the last visited section"
  // (/setup), which cost a full race timeout plus a second navigation (24-45 s of setup in the sandbox data);
  // the forced /sales/home retry already proved this target.
  let navigationTargetUrl = `${config.appUrl.replace(/\/+$/, '')}/sales/home`;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const outcome = await navigateAndConfirmLoggedIn(
      page,
      role,
      setupDeadline,
      navigationTargetUrl,
      attempt < maxAttempts ? NON_FINAL_RACE_BUDGET_SHARE : 1
    );
    if (outcome === 'sales') {
      landed = true;
      break;
    }

    // WHY checking the real remaining budget here too, not just `attempt ===
    // maxAttempts`: the recovery step below (clear storage + full re-login +
    // a fresh context) is itself a multi-second operation — starting it with
    // only a few hundred ms left before the deadline just means it also gets
    // cut off mid-flight, producing the exact same opaque, contextless
    // Playwright kill this whole redesign exists to replace. Failing here
    // instead, with a clear breakdown of why, is strictly more useful to
    // whoever reads this next.
    const timeLeftForRecovery = setupDeadline - Date.now();
    const outOfTime = timeLeftForRecovery < MIN_RECOVERY_BUDGET_MS;
    if (attempt === maxAttempts || outOfTime) {
      // WHY: Confirmed live (2026-07-07 reporting-overhaul investigation) —
      // this used to throw directly, leaking the context/page created above
      // (or re-created on a prior loop iteration) since a throw before
      // reaching `await use(page)` skips this fixture's own teardown code
      // entirely. Every time this genuine-failure path fired, one browser
      // context leaked for the rest of the worker's lifetime. Capture the URL
      // before closing — page.url() after close() is not reliable.
      const failureUrl = page.url();
      await page.close().catch(() => {});
      await context.close().catch(() => {});
      const reason =
        outOfTime && attempt !== maxAttempts
          ? `only ${Math.max(0, timeLeftForRecovery)}ms left before the fixture-setup deadline — ` +
            `not enough to attempt another recovery login (attempt ${attempt}/${maxAttempts})`
          : `after ${maxAttempts} login attempts`;
      throw new Error(
        `${role} page failed to reach the app's /sales/ area (${reason}) — last outcome: ${outcome}, ` +
          `current URL: ${failureUrl}. This is a genuine failure, not a session-expiry false ` +
          `positive a retry could paper over — investigate the app/environment.`
      );
    }

    // WHY 'wrongPage' skips the full relogin entirely (2026-09-09 — see
    // NavOutcome's own WHY comment): the session is genuinely valid here —
    // forcing a relogin would be the wrong, expensive remedy for a problem
    // it doesn't even address (the account's own server-side "last visited
    // page" state, not an invalid token), and could plausibly land back on
    // the same wrong page again. `continue` re-enters this same loop on the
    // SAME still-valid page/context — navigateAndConfirmLoggedIn() already
    // performs its own fresh page.goto() at the top every time it's called,
    // so simply retrying the call is the correct, minimal, already-proven-
    // correct-navigation remedy, with no new code needed to force it.
    if (outcome === 'wrongPage') {
      // WHY forcing a specific /sales/home target here, not repeating the
      // same bare config.appUrl navigation (real, confirmed live bug,
      // 2026-09-21 — see navigateAndConfirmLoggedIn()'s own WHY comment on
      // its navigationTargetUrl parameter): a plain re-navigation to the
      // generic entry point only helps if landing on /setup was a one-off
      // timing race — proven insufficient for a STABLE "resume last visited
      // section" state, which reproduces the identical wrong landing every
      // time the identical generic URL is requested. A specific target
      // sidesteps whatever redirect logic a bare origin navigation invokes.
      navigationTargetUrl = `${config.appUrl.replace(/\/+$/, '')}/sales/home`;
      logger.warn(
        `${role} page landed on an authenticated but unexpected page (${page.url()}) — ` +
          `retrying with a specific target (${navigationTargetUrl}) instead of repeating the same ` +
          `generic navigation, no relogin needed (attempt ${attempt}/${maxAttempts})`
      );
      continue;
    }

    logger.warn(
      `${role} page did not land on /sales/ (outcome: ${outcome}, url: ${page.url()}) — ` +
        `forcing a fresh login and retrying (attempt ${attempt}/${maxAttempts})`
    );
    // ADR 0017 (B5): this page's own landing is the evidence that ITS session is bad; the shared file is
    // removed only if the backend rejects its token, and the login below overwrites it atomically anyway.
    await authManager.clearStorageStateIfRejected(role, `${role} page landed on ${outcome}`).catch(() => false);
    AuthManager['lastValidated'].delete(role);
    try {
      await authManager.loginAndSaveState(role);
    } catch (recoveryError) {
      // WHY: a transient failure here (e.g. a CDP-level browser.newContext()
      // Protocol error — confirmed real, sandbox run 32839778416, 2026-08-25,
      // see docs/known-issues/locators-and-timing.md) must not burn the remaining retry attempt. Log
      // and fall through — the next loop iteration's own
      // getContextForRole()/navigateAndConfirmLoggedIn() below gets a
      // genuine second try (getContextForRole() has its own "no valid state,
      // login fresh" fallback) instead of this throwing straight past the
      // whole loop.
      logger.warn(
        `${role} page: recovery login failed on attempt ${attempt}/${maxAttempts} ` +
          `(${String(recoveryError)}) — will retry`
      );
    }
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    context = await authManager.getContextForRole(role, { introPopupGuard });
    page = await context.newPage();
    attachErrorListeners(page);
    attachSessionExpiryListener(page, role, authManager);
    registerPageForRecovery(page, role, authManager);
  }

  if (!landed) {
    // Unreachable — the loop above either sets landed=true or throws — but
    // keeps TypeScript's control-flow analysis happy without a non-null cast.
    throw new Error(`${role} page never landed on /sales/ — see prior log for details`);
  }

  await dismissStartupPopup(page);

  // WHY here, after landing/popup-dismiss but before the test body runs
  // (2026-07-23, Option 6 — proactive layer): this is the natural "test is
  // about to start" point for every adminPage/restrictedPage fixture,
  // mirroring exactly how registerPageForRecovery()/attachErrorListeners()
  // above are already wired in once per page with zero action needed from
  // any test or page object. See AuthManager.ensureFreshSession()'s own
  // comment for the full mechanism — this is complementary to, not a
  // replacement for, the reactive withSessionExpiryRecovery() a test can
  // still fall back on if it runs long enough to cross the buffer mid-test.
  // WHY wrapped in try/catch (2026-07-28, found via a real CI incident — see
  // authManager.ts's getLoginUrl()/loginHeadless() comments for the full
  // story): this call used to be unguarded, so ANY failure inside it (the
  // 404-from-a-mismatched-apiBaseUrl bug that caused this, or any other
  // future transient failure of the same headless-login call) threw straight
  // out of fixture setup and failed the ENTIRE test before its body even
  // ran — turning an optional pre-flight optimization into a single point of
  // failure with much higher blast radius than the problem it exists to
  // prevent. This is a proactive layer only; withSessionExpiryRecovery() and
  // the click()/fill()/navigateTo() reactive paths remain the backstop if a
  // genuine mid-test expiry happens anyway, so silently proceeding here is
  // safe — the test is no worse off than it would be if this check didn't
  // exist at all.
  try {
    await authManager.ensureFreshSession(page, role);
  } catch (error) {
    logger.warn(
      `ensureFreshSession failed for role ${role} — proceeding without proactive refresh; ` +
        `reactive session-expiry recovery will handle a genuine mid-test expiry if one occurs: ${String(error)}`
    );
  }

  await use(page);

  ErrorCollector.clearCurrentTest();
  await context.close();
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

// WHY these fixtures exist but delete NOTHING by default (2026-10-30 decision): tests keep everything
// they create and QA is cleaned in one go later. They still register every record they are given (so the
// ID is logged and added to the test's annotations); the records are only deleted when
// CLEANUP_TEST_DATA=1 (config.cleanupTestData). Even then only registered IDs are deleted — nothing here
// ever searches for records to delete. Opt-in per test (a test that asks for `leadCleanup`) also keeps
// the Reports specs' Lead totals (reports.spec.ts, reports.rbac.spec.ts) from shifting mid-run.
export interface LeadCleanup {
  /**
   * Register a lead (the auth token is captured NOW from the given page, the lead owner's page, so the
   * opt-in teardown still works if the page has crashed by then). At teardown the deal, contact and
   * company its conversion created are logged (and, with CLEANUP_TEST_DATA=1, deleted before the lead).
   */
  track(page: Page, leadId: number): Promise<void>;
  /**
   * Register a task, meeting or call log a test created on a lead (they are not removed with the lead).
   * Deleted at teardown only with CLEANUP_TEST_DATA=1; it was already logged when it was created.
   */
  trackRecord(page: Page, type: 'task' | 'meeting' | 'call log', id: number): Promise<void>;
  /**
   * Remember the page owner's current list preferences (sort, page size, view mode) and put them
   * back at teardown ALWAYS (switch or not): they are the user's settings, not test data, and persist
   * per user on the server, so a test that changes any of them would change every later list test.
   */
  restoreListPreferencesOnTeardown(page: Page): Promise<void>;
}

// WHY generic (entity type + rule id): every entity shares through the same share-rule API. Deleting a
// record already removes its rules (confirmed live for leads: 0 rules left), so with CLEANUP_TEST_DATA=1
// this is for the rule a test creates or changes on a record it does NOT delete, and for rules a test is
// about to delete itself (a rule that is already gone — 404 — is fine).
export interface ShareRuleCleanup {
  /** Register a share rule (logged now; deleted at teardown only with CLEANUP_TEST_DATA=1). */
  track(page: Page, entityType: ShareEntityType, ruleId: number): Promise<void>;
}

/**
 * Test options (`test.use({ ... })`). `introPopupGuard` (KI-78): true installs, on every page of the test's contexts, the
 * Playwright locator handler that clicks "Maybe later" on the Ctrl K intro. The tests of the intro itself set it to
 * false so the pop-up stays on the page (the BasePage guards still dismiss it on BasePage actions: use raw page calls there).
 */
export type TestOptions = {
  introPopupGuard: boolean;
  /**
   * Roles whose task relation targets (a lead, two contacts, a company and a deal owned by that user: TaskRelationTargets) a spec needs. A fixture
   * with its own timeout builds them, once per worker, BEFORE the test clock starts (run #273: the build cost deals.rbac:1107 118 s of its 480 s).
   * Empty by default: a spec that does not declare roles builds them lazily inside the test, as before.
   */
  relationTargetRoles: Array<'admin' | 'restricted'>;
};

export type TestFixtures = {
  adminPage: Page;
  restrictedPage: Page;
  adminContext: BrowserContext;
  restrictedContext: BrowserContext;
  leadCleanup: LeadCleanup;
  shareRuleCleanup: ShareRuleCleanup;
  relationTargetsReady: void;
};

export const test = base.extend<TestFixtures & TestOptions>({
  introPopupGuard: [true, { option: true }],

  relationTargetRoles: [[], { option: true }],

  // Auto, but a no-op unless the spec declared `relationTargetRoles`. Its own timeout keeps the (75-160 s) build out of the test's clock.
  relationTargetsReady: [
    async ({ browser, introPopupGuard, relationTargetRoles }, use) => {
      for (const role of relationTargetRoles) await ensureTaskRelationTargetsForRole(browser, role, introPopupGuard);
      await use();
    },
    { auto: true, timeout: RELATION_TARGETS_FIXTURE_TIMEOUT_MS },
  ],

  adminPage: async ({ browser, introPopupGuard }, use, testInfo) => {
    await createRolePage(browser, 'admin', testInfo, use, introPopupGuard);
  },

  restrictedPage: async ({ browser, introPopupGuard }, use, testInfo) => {
    await createRolePage(browser, 'restricted', testInfo, use, introPopupGuard);
  },

  adminContext: async ({ browser, introPopupGuard }, use) => {
    const context = await browser.newContext({ storageState: stateFor('admin') });
    if (introPopupGuard) installIntroPopupGuard(context);
    await use(context);
    await context.close();
  },

  restrictedContext: async ({ browser, introPopupGuard }, use) => {
    const context = await browser.newContext({ storageState: stateFor('restricted') });
    if (introPopupGuard) installIntroPopupGuard(context);
    await use(context);
    await context.close();
  },

  shareRuleCleanup: async ({}, use) => {
    const trackedRules: Array<{ token: string; entityType: ShareEntityType; ruleId: number }> = [];
    await use({
      track: async (page, entityType, ruleId) => {
        reportCreatedRecord('share rule', ruleId);
        trackedRules.push({ token: await readAccessToken(page), entityType, ruleId });
      },
    });
    if (!config.cleanupTestData) return;
    // Teardown never throws: a failed cleanup must not fail, or mask the failure of, the test.
    for (const { token, entityType, ruleId } of trackedRules.reverse()) {
      const api = await ShareRuleApi.forToken(token);
      try {
        const result = await api.deleteRule(ruleId);
        if (!result.ok && result.status !== 404) {
          logger.warn(`Share rule cleanup: could not delete ${entityType} rule ${ruleId} (HTTP ${result.status})`);
        }
      } catch (error) {
        logger.warn(`Share rule cleanup: ${entityType} rule ${ruleId} was not cleaned up — ${redactTokens(String(error))}`);
      } finally {
        await api.dispose();
      }
    }
  },

  leadCleanup: async ({}, use) => {
    const trackedLeads: Array<{ token: string; leadId: number }> = [];
    const trackedRecords: Array<{ token: string; type: 'task' | 'meeting' | 'call log'; id: number }> = [];
    const preferencesToRestore: Array<{ token: string; prefs: ListPreferences }> = [];
    await use({
      track: async (page, leadId) => {
        trackedLeads.push({ token: await readAccessToken(page), leadId });
      },
      trackRecord: async (page, type, id) => {
        trackedRecords.push({ token: await readAccessToken(page), type, id });
      },
      restoreListPreferencesOnTeardown: async (page) => {
        const token = await readAccessToken(page);
        const api = await LeadApi.forToken(token);
        try {
          preferencesToRestore.push({ token, prefs: await api.getListPreferences() });
        } finally {
          await api.dispose();
        }
      },
    });
    // Teardown never throws: a failed step must not fail, or mask the failure of, the test body.
    for (const { token, leadId } of [...trackedLeads].reverse()) {
      const api = await LeadApi.forToken(token);
      await reportLeadConversion(api, leadId);
      await api.dispose();
    }
    if (config.cleanupTestData) {
      for (const { token, type, id } of trackedRecords.reverse()) {
        const api = await LeadApi.forToken(token);
        const remove = { task: api.deleteTask, meeting: api.deleteMeeting, 'call log': api.deleteCallLog }[type];
        await remove
          .call(api, id)
          .then((result: { ok: boolean; status: number }) => {
            if (!result.ok && result.status !== 404) logger.warn(`Cleanup: ${type} ${id} was not deleted (HTTP ${result.status})`);
          })
          .catch((error: unknown) => logger.warn(`Cleanup: ${type} ${id} was not deleted — ${redactTokens(String(error))}`));
        await api.dispose();
      }
      for (const { token, leadId } of trackedLeads.reverse()) {
        const api = await LeadApi.forToken(token);
        await deleteLeadAndConversion(api, leadId);
        await api.dispose();
      }
    }
    for (const { token, prefs } of preferencesToRestore) {
      const api = await LeadApi.forToken(token);
      await api
        .setListPreferences(prefs)
        .catch((error) => logger.warn(`List preferences restore failed: ${redactTokens(String(error))}`));
      await api.dispose();
    }
  },
});

export { expect } from '@playwright/test';
export type { UserRole } from '../auth/authManager';
