import { config } from '../../config/config';
import { Page, Locator, Request, Response, errors, expect, test } from '@playwright/test';
import { logger } from '../utils/logger';
import { resolveUserDisplayName } from '../auth/userDisplayName';
import { dismissCtrlKAnnouncement } from '../utils/announcementPopup';
import {
  isSessionExpiryPage,
  tryRecoverSessionForPage,
  isPageRegisteredForRecovery,
  armSessionExpirySignal,
  isSignInUrl,
  isRateLimitedPage,
  RATE_LIMIT_PAGE_PATTERN,
  tryRecoverFromRateLimit,
  isAppErrorBoundaryPage,
} from '../auth/authManager';
import { safeWaitForURL } from '../utils/navigation';
import { ErrorCollector } from '../error-collector/ErrorCollector';
import { SENSITIVE_FIELD_PATTERN } from '../utils/sensitiveFieldPattern';
import { describeRequestAge } from '../utils/requestAge';
import { adaptiveTimeout, adaptiveWait, observePressure, retryClock, retryTransient, testTimeRoomMs } from '../utils/pressure';
import { PREMATURE_CLOSE_CODE, PREMATURE_CLOSE_MESSAGE, describeRepeats, isLookupGet, isPrematureCloseOutcome } from '../utils/transientPolicy';
import { trackFailedWrites, recentFailedWrite, recentFailedRead, recentFailedReads, unansweredCalls } from '../utils/failedWriteTracker';
import { trackPageErrors, pageErrorSignal } from '../utils/pageErrorTracker';

// See BasePage.customFieldSuffix()'s own comment for what these mean and why
// this is an opt-in parameter rather than an unconditional dual-match.
export type CustomFieldSuffixStyle = 'legacy' | 'plain';

// Thrown by saveAndAwait() when the save's answer never came: says whether the request was sent at all, so a caller can
// check before it repeats the save (ADR 0017) and a failure names "NEVER SENT" or "SENT but NO ANSWER".
export class SaveAnswerMissedError extends Error {
  constructor(
    message: string,
    readonly sentCount: number
  ) {
    super(message);
    this.name = 'SaveAnswerMissedError';
  }
}

export interface RequestWatch {
  sentCount(): number;
  unansweredCount(): number;
  describe(onlyUnanswered?: boolean): string;
  stop(): void;
}

// WHY (sandbox run #273, deals.rbac:1107 attempt 1): `GET /v1/deals/112659` was answered in 371 ms at 09:35:44.687, but waitForEntityDetailPage() armed its
// page.waitForResponse() at 09:35:45.161 (after navigateTo and waitForUrl), so it never saw it, waited 15 s and reloaded. A response that arrives while the
// caller is still between "navigated" and "armed" is lost to a late waitForResponse. The page now keeps the Kylas API responses it saw (from the moment the
// BasePage exists) and the time of its last main-frame navigation, so a wait can first look at what already arrived SINCE that navigation.
const RECENT_RESPONSE_LIMIT = 150;
const RECENT_RESPONSE_MAX_AGE_MS = 120000;
const recentResponses = new WeakMap<Page, { list: Array<{ response: Response; at: number }>; navigatedAt: number; lastUsableUrl: string | null }>();

function trackRecentResponses(page: Page): void {
  if (recentResponses.has(page)) return;
  const state = { list: [] as Array<{ response: Response; at: number }>, navigatedAt: 0, lastUsableUrl: null as string | null };
  recentResponses.set(page, state);
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    state.navigatedAt = Date.now();
    if (!isSignInUrl(frame.url()) && frame.url().startsWith('http')) state.lastUsableUrl = frame.url();
  });
  page.on('response', (response) => {
    try {
      if (!/^\/v\d+\//.test(new URL(response.url()).pathname)) return;
      state.list.push({ response, at: Date.now() });
      while (state.list.length > RECENT_RESPONSE_LIMIT || (state.list.length > 0 && Date.now() - state.list[0].at > RECENT_RESPONSE_MAX_AGE_MS)) state.list.shift();
    } catch {
      /* an unparsable url is not an API response */
    }
  });
}

// Share of config.timeouts.navigation the list race must have really waited before a blank page counts (a race cut short by the test's own budget does not).
const BLANK_PAGE_MIN_WAIT_FRACTION = 0.95;

export class BasePage {
  protected page: Page;

  constructor(page: Page) {
    this.page = page;
    trackFailedWrites(page);
    trackPageErrors(page);
    trackRecentResponses(page);
  }

  /** The last main-frame URL this page showed that was not a sign-in page (where a recovery can return to), or null. */
  protected lastUsableUrl(): string | null {
    return recentResponses.get(this.page)?.lastUsableUrl ?? null;
  }

  /** The latest API response matching `predicate` that arrived after the page's last main-frame navigation, or null (see trackRecentResponses). */
  protected responseSinceNavigation(predicate: (res: Response) => boolean): Response | null {
    const state = recentResponses.get(this.page);
    if (!state) return null;
    for (let i = state.list.length - 1; i >= 0; i--) {
      const entry = state.list[i];
      if (entry.at < state.navigatedAt) break;
      if (predicate(entry.response)) return entry.response;
    }
    return null;
  }

  /**
   * expect(locator).toBeVisible() that stops early when the app throws an uncaught page error and the element
   * still has not rendered PAGE_ERROR_GRACE_MS later, failing with that error instead of waiting the whole
   * timeout for a page that crashed. The grace keeps an unrelated, harmless page error (third-party widget)
   * from failing a page that is merely slow: it only ends the wait when the element is really not coming.
   */
  protected async expectVisibleFailingOnPageError(locator: Locator, message: string, timeout: number): Promise<void> {
    const PAGE_ERROR_GRACE_MS = 2000;
    const crash = pageErrorSignal(this.page);
    const visible = expect(locator, message).toBeVisible({ timeout });
    visible.catch(() => undefined);
    const crashed = crash.promise.then(async (error) => {
      const rendered = await locator
        .waitFor({ state: 'visible', timeout: PAGE_ERROR_GRACE_MS })
        .then(() => true, () => false);
      return rendered ? new Promise<never>(() => undefined) : error;
    });
    try {
      const outcome = await Promise.race([visible.then(() => null), crashed]);
      if (outcome) {
        throw new Error(
          `${message}: the app threw an uncaught page error and the element did not render within ${PAGE_ERROR_GRACE_MS}ms of it. ${outcome.name}: ${outcome.message}`
        );
      }
    } finally {
      crash.stop();
    }
  }

  // WHY a public getter, not just leaving `page` protected (added
  // 2026-09-22): a small, deliberate, additive exception to normally never
  // reaching into a page object's internals from a test file — needed
  // specifically so test-file-level diagnostic instrumentation (e.g.
  // attaching temporary request/response listeners around one specific
  // action to capture live network evidence for an intermittent,
  // not-yet-root-caused failure) can access the underlying Page without
  // page objects needing to expose a new method for every possible
  // diagnostic need. Read-only, changes nothing about the page object's
  // own behavior.
  getPage(): Page {
    return this.page;
  }

  // ─── Navigation ───────────────────────────────────────────

  // WHY mid-test session recovery lives here too (added 2026-07-20): this is
  // the single most-used navigation primitive in the codebase (44+ call
  // sites across every module) — click()/fill() already had this same
  // recovery (2026-07-09), but a raw goto() landing on /signIn was never
  // covered. Confirmed live: quotations.rbac.spec.ts's "restricted user
  // should edit shared quotation when deal is accessible" failed exactly
  // this way (session genuinely expired server-side ~24 minutes in, mid-
  // test) — the test used a raw `restrictedPage.goto()` bypassing this
  // method entirely, which is the actual reason click()/fill()'s existing
  // recovery couldn't save it. Deliberately reuses tryRecoverSessionForPage()
  // as-is — no new login logic, no new timeout values, no assumption about
  // WHEN expiry happens (it reacts to the actual redirect, never a guessed
  // duration) — because goto() doesn't throw on a redirect the way a failed
  // click/fill does, the check has to happen AFTER the navigation resolves,
  // not in a catch block. Gated on isPageRegisteredForRecovery() for the same
  // reason click()/fill() now are (see that function's own comment) — a
  // plain @playwright/test `page` (e.g. login.spec.ts) intentionally lands on
  // signIn as its own tested condition and must never trigger this.
  async navigateTo(url: string): Promise<void> {
    logger.info(`Navigating to: ${url}`);
    await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    await dismissCtrlKAnnouncement(this.page);
    if (isPageRegisteredForRecovery(this.page) && (await isSessionExpiryPage(this.page))) {
      logger.warn(
        `Navigation to "${url}" landed on a signIn/login or Forbidden page — attempting one-time session recovery`
      );
      // WHY no retry loop here: tryRecoverSessionForPage() already navigates
      // back to `url` internally after re-authenticating, and throws (never
      // silently returns) if it's still on signIn or hits a permission-denied
      // page afterward — that throw propagates straight out of this method,
      // failing the test loudly instead of masking a genuine problem.
      await tryRecoverSessionForPage(this.page, url);
    }
  }

  // WHY this exists (2026-07-20, Gap 2 of today's session-expiry audit — see
  // authManager.ts's own comment on armSessionExpirySignal() for the fuller
  // background): a raw `page.waitForResponse(predicate, {timeout})` used to
  // capture a save's response/ID is blind to mid-test session expiry —
  // confirmed live twice (leads.rbac.spec.ts:398, call-logs.spec.ts:305)
  // waiting out the FULL configured timeout before giving up. This is a
  // deliberately MINIMAL, drop-in replacement for that one call, not a
  // restructuring of the surrounding code: every existing call site keeps
  // its own `.then(extractId).catch(() => null)` chain exactly as-is — only
  // the innermost `this.page.waitForResponse(predicate, {timeout})` becomes
  // `this.armResponseWaitWithRecovery(predicate, description, timeout)`.
  // This matters for a subtle but real reason: some call sites (confirmed in
  // TasksPage.saveDetailedTask()) arm TWO independent waitForResponse
  // listeners racing the SAME single trigger click — wrapping the trigger
  // action itself (rather than just the arming call) would risk a caller
  // double-invoking that trigger. Keeping the trigger action exactly where
  // it already lives in each caller sidesteps that risk entirely.
  //
  // WHY this deliberately does NOT try to resume the original request: by
  // the time expiry is detected, the confirmed observed behavior is a
  // full-page redirect to /signIn — any create-form/modal that triggered the
  // request is already gone from the DOM. Blindly retrying would have
  // nothing left to retry against. Instead: recover the session immediately
  // (so whatever runs next — later steps in the same test, or Playwright's
  // own outer retry — starts fresh) and fail FAST (typically ~1-2s once the
  // expiry signal fires) instead of waiting out the full timeout. Both real
  // occurrences today already self-healed via Playwright's own outer retry —
  // this cuts the wasted time on the failing attempt from 30-60s to ~1-2s,
  // without pretending to achieve same-attempt recovery it can't safely do
  // here. For the subset of top-level workflow methods where same-attempt
  // recovery IS safe (self-starting, no assumed prior UI state), see
  // withSessionExpiryRetry() below instead — that's the mechanism that
  // achieves genuine invisible-to-the-test recovery, layered on TOP of this
  // one, not a replacement for it.
  //
  // WHY this method doesn't itself track "was expiry detected" for any
  // outer caller: see withSessionExpiryRetry() below — it arms its OWN,
  // independent armSessionExpirySignal() covering the whole workflow, rather
  // than relying on a flag this method would set. Found via deliberate
  // reproduction that a flag set only AFTER this method's own (slow, ~10s+)
  // recovery completed could arrive too late relative to a DIFFERENT, faster
  // code path elsewhere in the same workflow reacting to the same underlying
  // failure (e.g. assertNoFormErrors() reading a toast within ~1.5s) — see
  // armSessionExpirySignal()'s own updated comment in authManager.ts for the
  // full race and its fix.
  protected armResponseWaitWithRecovery(
    predicate: (response: Response) => boolean,
    description: string,
    timeout = 30000
  ): Promise<Response> {
    const armedAt = Date.now();
    // Label only: a plain Playwright timeout names no step. Same error, same moment,
    // now saying what was awaited and for how long (B0, ADR 0016).
    const responsePromise = this.page.waitForResponse(predicate, { timeout }).catch((error: Error) => {
      if (/Timeout \d+ms exceeded/i.test(error.message)) {
        throw new Error(`${description}: no matching response within ${Date.now() - armedAt}ms (limit ${timeout}ms). ${error.message}`);
      }
      throw error;
    });

    // WHY: a page never registered for recovery (e.g. login.spec.ts's plain
    // `page` fixture) gets the exact pre-existing behavior, unchanged — see
    // isPageRegisteredForRecovery()'s own comment for why this check exists.
    if (!isPageRegisteredForRecovery(this.page)) {
      return responsePromise;
    }

    const urlBeforeAction = this.page.url();
    const signal = armSessionExpirySignal(this.page);

    return Promise.race([
      responsePromise.then((response) => {
        signal.cancel();
        return response;
      }),
      signal.promise.then(async () => {
        signal.cancel();
        logger.warn(
          `${description}: session expiry detected while waiting for a response — recovering ` +
            `session and failing fast instead of waiting out the full ${timeout}ms timeout`
        );
        await tryRecoverSessionForPage(this.page, urlBeforeAction);
        throw new Error(
          `${description}: session expired while waiting for a response — session has been ` +
            `recovered, but the original in-flight request cannot be resumed (its triggering ` +
            `page state is gone). Retry the calling action.`
        );
      }),
    ]).finally(() => {
      // WHY both branches also cancel: whichever branch loses the race must
      // still remove its listeners — an uncancelled response-side listener
      // is harmless (GC'd with the promise), but an uncancelled signal
      // listener would keep watching this page for the rest of the test,
      // an unbounded resource leak for a per-call helper. `.finally()` here
      // is a defensive backstop in case a future edit removes one of the
      // inline `signal.cancel()` calls above.
      signal.cancel();
    });
  }

  // ADR 0016 (B3): the one way to click a save-like control and know what the backend answered.
  // Arms the strict response wait BEFORE the click (method + path pattern, so an unrelated request
  // cannot satisfy it), runs the click, awaits the answer and fails with status/code/message when it
  // is not 2xx. The caller then waits for the app's own follow-up (modal hidden, list/detail refetch).
  protected async saveAndAwait(
    click: () => Promise<void>,
    expected: { method: string | string[]; urlRe: RegExp; description: string; timeout?: number }
  ): Promise<Response> {
    const methods = (Array.isArray(expected.method) ? expected.method : [expected.method]).map((m) => m.toUpperCase());
    const waiting = this.armResponseWaitWithRecovery(
      (response) => methods.includes(response.request().method()) && expected.urlRe.test(new URL(response.url()).pathname),
      expected.description,
      expected.timeout ?? 30000
    );
    // a failing click must not leave this rejection unhandled
    waiting.catch(() => undefined);
    // Sandbox 44533064234, contacts.rbac:839: "no matching response within 30003ms" could not say whether the PUT was
    // sent. The watcher sees every request of the same method and path, whatever its answer.
    const watch = this.watchRequests(
      (r) => methods.includes(r.method()) && expected.urlRe.test(new URL(r.url()).pathname)
    );
    let response: Response;
    try {
      await click();
      response = await waiting;
    } catch (error) {
      throw new SaveAnswerMissedError(
        `${String(error)} — ${watch.sentCount() === 0 ? 'the request was NEVER SENT' : 'the request was SENT but got NO ANSWER'}: ${watch.describe()}`,
        watch.sentCount()
      );
    } finally {
      watch.stop();
    }
    if (!response.ok()) {
      throw new Error(`${expected.description}: ${await this.describeMatchedResponse(response)}`);
    }
    return response;
  }

  // ADR 0016 (B3): click only once the control is visible and enabled, with a labelled failure.
  // Playwright's click() then still checks stable/not-covered; the labelled expects make a
  // stuck control fail by name instead of as an anonymous "locator.click: Timeout".
  protected async clickWhenReady(locator: Locator, description: string, timeout = 15000): Promise<void> {
    await expect(locator, `${description} should be visible before clicking`).toBeVisible({ timeout });
    await expect(locator, `${description} should be enabled before clicking`).toBeEnabled({ timeout });
    await locator.click({ timeout });
  }

  // WHY these two exist (2026-10-28, qa run 40477938102): every create flow
  // threw the same generic "ID not captured after save (save likely failed
  // silently)" for failures whose real cause was already in hand: a 400 with
  // a DNS-resolution message from the QA backend, a response that never
  // arrived, a session expiry. The HTTP status/code/message sat in a debug
  // log line or was dropped. These turn a matched response, or a missed
  // wait, into one line the thrown error can carry. Diagnostic text only;
  // they classify nothing and retry nothing.
  protected async describeMatchedResponse(response: Response): Promise<string> {
    const body = (await response.json().catch(() => null)) as {
      code?: unknown;
      message?: unknown;
      fieldErrors?: unknown;
    } | null;
    const hasFieldErrors = Array.isArray(body?.fieldErrors) && body.fieldErrors.length > 0;
    let path = response.url();
    try {
      path = new URL(response.url()).pathname;
    } catch {
      // keep the full URL when it cannot be parsed
    }
    return (
      `matched ${response.request().method()} ${path} -> HTTP ${response.status()}, ` +
      `code ${String(body?.code ?? 'n/a')}, message "${String(body?.message ?? 'n/a')}", ` +
      `fieldErrors ${hasFieldErrors ? 'present' : 'none'}`
    );
  }

  // Appends the create request's diagnostic line AFTER the existing message
  // of a form error that is about to be thrown (2026-10-28): the toast text
  // ("Backend rejected the save: POST /v1/contacts/ -> 400 000000") has the
  // status and code but not the backend's message. Only appends; the original
  // text, name and stack are kept; an empty detail changes nothing.
  protected appendCreateDetail(error: unknown, detail: string): unknown {
    if (detail && error instanceof Error && !error.message.includes(detail)) {
      error.message = `${error.message}\n[create request] ${detail}`;
    }
    return error;
  }

  // Records the requests a step sends (matched by `match`) and whether each was answered, so a timeout can say
  // "sent, no answer" (backend) or "never sent" (lost click) instead of "either". Nothing is logged here; the
  // caller reads `describe()` only when it is about to fail. Paths only (no query string, no body, no headers),
  // unless the caller passes `labelOf` to add one non-sensitive query value (e.g. the lookup's `name`).
  protected watchRequests(match: (request: Request) => boolean, labelOf?: (request: Request) => string): RequestWatch {
    const t0 = Date.now();
    const seen = new Map<Request, { sentAt: number; status?: number; answeredAt?: number; failure?: string }>();
    const onRequest = (r: Request): void => {
      if (match(r)) seen.set(r, { sentAt: Date.now() - t0 });
    };
    const onResponse = (r: Response): void => {
      const entry = seen.get(r.request());
      if (entry) Object.assign(entry, { status: r.status(), answeredAt: Date.now() - t0 });
    };
    const onFailed = (r: Request): void => {
      const entry = seen.get(r);
      if (entry) entry.failure = r.failure()?.errorText ?? 'failed';
    };
    this.page.on('request', onRequest);
    this.page.on('response', onResponse);
    this.page.on('requestfailed', onFailed);
    const label = labelOf ?? ((r: Request): string => `${r.method()} ${new URL(r.url()).pathname}`);
    return {
      sentCount: () => seen.size,
      unansweredCount: () => [...seen.values()].filter((e) => e.status === undefined && !e.failure).length,
      describe: (onlyUnanswered = false) => {
        const now = Date.now() - t0;
        const rows = [...seen.entries()]
          .filter(([, e]) => !onlyUnanswered || (e.status === undefined && !e.failure))
          .slice(0, 8)
          .map(([r, e]) =>
            e.failure
              ? `${label(r)} sent +${e.sentAt}ms, failed: ${e.failure}`
              : e.status === undefined
                ? `${label(r)} sent +${e.sentAt}ms, NO ANSWER after ${now - e.sentAt}ms`
                : `${label(r)} sent +${e.sentAt}ms, HTTP ${e.status} after ${(e.answeredAt ?? 0) - e.sentAt}ms`
          );
        return `${seen.size} request(s) seen, ${[...seen.values()].filter((e) => e.status === undefined && !e.failure).length} unanswered${rows.length ? `: ${rows.join('; ')}` : ''}`;
      },
      stop: () => {
        this.page.off('request', onRequest);
        this.page.off('response', onResponse);
        this.page.off('requestfailed', onFailed);
      },
    };
  }

  // Count-bounded attempts (sandbox 44464192762, deals.rbac:666): the B6 `expect(...).toPass({ timeout: retries * (5000 + wait) })`
  // put the navigation inside a 30 s (staging) budget, so one list that took 38 s expired it mid-step and
  // `catch { return false }` hid the cause. Each attempt is now run to its own bounds (the steps inside carry them),
  // at most `attempts` times; the failure names the last error. No pause between attempts: every attempt already ends
  // in a real bounded wait (the results/row wait), which is the pacing the old fixed pause stood in for.
  protected async retryAttempts(attempts: number, description: string, attempt: (n: number) => Promise<void>): Promise<void> {
    let last: unknown;
    for (let n = 1; n <= attempts; n++) {
      try {
        await attempt(n);
        return;
      } catch (error) {
        last = error;
        logger.info(`${description}: attempt ${n}/${attempts} did not succeed: ${String(error).split('\n')[0].slice(0, 200)}`);
      }
    }
    throw new Error(`${description}: not satisfied after ${attempts} attempt(s). Last error: ${String(last)}`);
  }

  // Detail pages (sandbox 44464192762, deals.rbac:323): the page's own requests were held, the app gave up on them
  // after about 60 s (action-logs ERR_FAILED, pipeline ERR_ABORTED), rendered nothing and never asked again, while the
  // test kept waiting a further 60 s on a page that could not recover. ADR 0014: a transport failure may be retried,
  // so on such a failure (and only then) the page is reloaded ONCE. A page whose requests did not fail is not touched:
  // the wait runs to its bound and fails by name with the page state. The reload is skipped when the element shows up
  // within 5 s after the failure (an unrelated aborted request).
  async waitForDetailElement(locator: Locator, description: string, timeout = config.timeouts.navigation): Promise<void> {
    let failure = '';
    let signal: () => void = () => undefined;
    const failed = new Promise<'failed'>((resolve) => {
      signal = () => resolve('failed');
    });
    const onFailed = (r: Request): void => {
      const type = r.resourceType();
      const text = r.failure()?.errorText ?? '';
      if ((type === 'xhr' || type === 'fetch') && /ERR_(FAILED|ABORTED)/.test(text) && !failure) {
        failure = `${r.method()} ${new URL(r.url()).pathname} (${text})`;
        signal();
      }
    };
    this.page.on('requestfailed', onFailed);
    try {
      const first = await Promise.race([
        locator.waitFor({ state: 'visible', timeout }).then(() => 'visible' as const),
        failed,
      ]);
      if (first === 'visible') return;
      const settled = await locator.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
      if (settled) return;
      logger.warn(`${description}: a page request failed at transport level (${failure}) and the element did not appear — reloading once (ADR 0014)`);
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await locator.waitFor({ state: 'visible', timeout });
    } catch (error) {
      throw new Error(`${description}: not visible${failure ? ` (page request failed: ${failure}; reloaded once)` : ' (no page request failed at transport level)'}. ${String(error).split('\n')[0]} ${await this.describePageStall()} ${await this.describeStallCauses()}`.trimEnd());
    } finally {
      this.page.off('requestfailed', onFailed);
    }
  }

  // Failure-only: what the page looked like when an element that should have rendered did not (call-logs.spec:554,
  // sandbox 44464192762: Leads list table missing for 3 x 120 s, cause unknown). Reads Playwright's own record of
  // the last 100 requests, so it also covers requests sent before this call; nothing is armed or waited for.
  // Paths and states only: no query string, no body, no page text.
  protected async describePageStall(): Promise<string> {
    try {
      const url = new URL(this.page.url());
      const now = Date.now();
      const api = (await this.page.requests()).filter((r) => /^\/v1\//.test(new URL(r.url()).pathname));
      const unanswered = api.filter((r) => r.existingResponse() === null && r.failure() === null);
      const failed = api.filter((r) => r.failure() !== null);
      const rows = (list: Request[], what: (r: Request) => string): string =>
        list
          .slice(0, 6)
          .map((r) => `${r.method()} ${new URL(r.url()).pathname} sent ${describeRequestAge(now, r.timing().startTime)}${what(r)}`)
          .join('; ');
      const state = await this.page
        .evaluate(() => ({
          ready: document.readyState,
          tables: document.querySelectorAll('.rt-table').length,
          skeletons: document.querySelectorAll('.react-loading-skeleton').length,
          splash: /^\s*Loading/i.test(document.body?.innerText ?? ''),
        }))
        .catch(() => null);
      const rateLimited = await this.page
        .getByText(RATE_LIMIT_PAGE_PATTERN)
        .first()
        .isVisible()
        .catch(() => false);
      return (
        `[page state] ${url.origin}${url.pathname}; signed-out page: ${isSignInUrl(this.page.url())}; rate-limit page: ${rateLimited}; ` +
        (state
          ? `readyState=${state.ready}, .rt-table=${state.tables}, skeleton rows=${state.skeletons}, "Loading" splash=${state.splash}; `
          : 'DOM not readable; ') +
        `${api.length} /v1/ request(s) in the last 100: ${unanswered.length} unanswered, ${failed.length} failed` +
        (unanswered.length ? `; unanswered: ${rows(unanswered, () => '')}` : '') +
        (failed.length ? `; failed: ${rows(failed, (r) => ` (${r.failure()?.errorText ?? 'failed'})`)}` : '')
      );
    } catch (error) {
      return `[page state] could not be read (${String(error).slice(0, 120)})`;
    }
  }

  protected describeMissedResponse(error: unknown, waitedMs: number, watch?: RequestWatch): string {
    const text = String(error);
    if (/session expired while waiting for a response/i.test(text)) {
      return 'no create response: the session expired while waiting (session was recovered, the request could not be resumed)';
    }
    if (/Timeout \d+ms exceeded/i.test(text)) {
      if (watch) {
        return watch.sentCount() === 0
          ? `no matching create request was SENT within ${waitedMs}ms (the request never fired: the Save click or submit was lost)`
          : `the create request was SENT but got no answer within ${waitedMs}ms (backend did not answer): ${watch.describe()}`;
      }
      return `no matching create request completed within ${waitedMs}ms (the request never fired or the backend did not answer)`;
    }
    return `no create response captured: ${text}`;
  }

  // WHY this exists (2026-07-20, Gap 2's other half): a subset of top-level
  // workflow methods (confirmed via a dedicated investigation across all 8
  // page-object files before writing this) are genuinely SAFE to retry from
  // scratch on a confirmed session expiry — they are "self-starting" (open
  // their own form/navigate themselves, assume no prior UI state) and,
  // critically, the call chain proved a real session expiry always
  // surfaces as a clean HTTP 400/401-shaped rejection (auth middleware
  // rejects before any business logic/DB write runs) — so re-invoking with
  // the SAME input can never create a duplicate record. NOT applied
  // blanket-wide: share/reassign/clone/add-from-panel methods assume the
  // page is already on a specific entity's detail view (confirmed NOT
  // self-starting across every module) and would fail worse if blindly
  // retried after a recovery navigation — those rely on
  // armResponseWaitWithRecovery() above instead, not this method.
  //
  // WHY it checks a synchronous, event-driven signal rather than retrying on
  // any thrown error: a genuinely different failure (a real validation
  // error, a real timeout) must never be blindly retried; only a CONFIRMED
  // session-expiry event allows a second attempt. WHY this arms its OWN
  // armSessionExpirySignal() (covering the whole workflowFn call) instead of
  // relying on a flag set by a nested armResponseWaitWithRecovery() call:
  // found via deliberate reproduction — an earlier version used a WeakMap
  // flag that armResponseWaitWithRecovery() set only AFTER fully awaiting
  // its own recovery (tryRecoverSessionForPage(), a real re-login, 10+
  // seconds). That arrived too late for a workflow shaped like
  // LeadsPage.saveLead(): it arms an ID-capture promise WITHOUT awaiting it
  // yet, then runs OTHER code (assertNoFormErrors()) that reacts to the same
  // underlying failure much faster (~1.5s, a DOM toast-check) — reproduced
  // live, that faster code threw and propagated out of the whole workflow
  // before the flag had been set, so the retry never fired despite this
  // being a genuine, confirmed expiry. `hasFired()` is a synchronous boolean
  // toggled the INSTANT the browser reports the underlying 401/redirect
  // event — Playwright's `page.on(...)` callbacks fire immediately, with no
  // awaited chain in between, which always precedes any JS-level reaction
  // to that same event (the network event fires before the app's JS can
  // process the response and render anything). Checking it here, armed for
  // the ENTIRE workflowFn call, is race-free regardless of how slow any
  // NESTED recovery attempt inside workflowFn is. Bounded to exactly one
  // retry, matching every other recovery mechanism in this codebase
  // (click/fill/navigateTo all retry at most once).
  //
  // WHY the caller must build its own clone of any mutable input INSIDE
  // workflowFn, not this method: confirmed live that LeadsPage/ContactsPage
  // helpers mutate their `data` parameter in place mid-fill (e.g.
  // `data.timezone`, `data.address`) — if attempt 1 fails partway through,
  // by the time this method's catch block runs, the caller's outer `data`
  // reference may already be mutated. This method has no way to know the
  // shape of any given caller's data or how to clone it correctly — the
  // caller must construct a fresh, unmutated copy at the TOP of `workflowFn`
  // itself (e.g. `const attemptData = { ...data };`) so attempt 2 always
  // starts from the same clean input as attempt 1, never attempt 1's
  // partially-mutated leftovers.
  // WHY this explicitly calls tryRecoverSessionForPage() itself, rather than
  // trusting the nested armResponseWaitWithRecovery() call's own (now
  // abandoned) recovery to have finished: found via the same deliberate
  // reproduction as above — the code path that threw first (e.g.
  // assertNoFormErrors()) leaves the NESTED recovery's promise chain
  // (inside the still-unawaited leadIdPromise) running in the background,
  // unobserved. Retrying workflowFn() immediately, without this method's own
  // explicit, AWAITED recovery, risks starting the retry before the session
  // is actually fresh, or racing the abandoned chain's own later
  // `page.goto()` mid-retry. Calling tryRecoverSessionForPage() here is not
  // wasted duplicate work: authManager.ts's loginAndSaveState() already
  // dedupes concurrent logins for the same role (an in-memory Map + cross-
  // process file lock) — a second concurrent call simply awaits the first
  // one's in-flight promise rather than logging in twice.
  protected async withSessionExpiryRetry<T>(
    workflowFn: () => Promise<T>,
    description: string
  ): Promise<T> {
    if (!isPageRegisteredForRecovery(this.page)) {
      return workflowFn();
    }
    const urlBeforeAttempt = this.page.url();
    const signal = armSessionExpirySignal(this.page);
    try {
      const result = await workflowFn();
      return result;
    } catch (error) {
      if (!signal.hasFired()) {
        throw error;
      }
      logger.warn(
        `${description}: session expiry was detected during this workflow — recovering session ` +
          `and retrying the whole operation once`
      );
      await tryRecoverSessionForPage(this.page, urlBeforeAttempt);
      return await workflowFn();
    } finally {
      signal.cancel();
    }
  }

  // WHY this exists (2026-07-23 session-expiry architecture overhaul): a
  // full-codebase grep found 80 RAW `expect(...).toBeVisible/toHaveText/
  // toHaveURL` calls written directly in module page objects (Contacts 18,
  // Companies 19, Deals 23, Leads 12, CallLogs 4, Tasks 3, Quotations 1),
  // every one silently unprotected by the mid-test session-expiry recovery
  // that click()/fill()/navigateTo()/assertUrl() each hand-roll their own
  // copy of. A CENTRALIZED, zero-call-site-action fix was attempted first
  // (a page.route() network interceptor that would heal a 401 before the
  // page's own JS ever saw it) — confirmed via decisive live A/B testing
  // that route.fetch(), which that approach requires to inspect a
  // response's status before deciding whether to fulfill it, gets a
  // meaningful fraction of ordinary, non-401 Kylas API requests rejected
  // with a generic 400 by the real backend (isolated precisely: the exact
  // same test passes clean with the route handler removed AND with it
  // registered-but-forced-to-continue()-only, and only fails once
  // route.fetch() is actually used) — so that approach is not viable for
  // this backend and was abandoned, not shipped.
  //
  // This is the fallback design: not a return to copy-pasting the same
  // 10-line block at all 80 sites, but ONE shared, DRY implementation of
  // the exact same catch-recover-retry shape click() already uses,
  // wrapping a single caller-supplied Playwright call. Every call site
  // becomes a one-line change (`this.withSessionExpiryRecovery(() => ...)`),
  // which is the mechanical, low-risk part of the retrofit — the LOGIC
  // itself still lives in exactly one place, so a future fix to the
  // recovery mechanism (like click()'s own two historical bug fixes) only
  // needs to change this method, not 80+ call sites individually.
  protected async withSessionExpiryRecovery<T>(fn: () => Promise<T>): Promise<T> {
    // WHY captured BEFORE fn() runs, not inside the catch block — same
    // reasoning as click()'s identical comment: by the time an exception is
    // caught here, the page may already be on /signIn (that's the trigger
    // condition itself), so deriving "where to go back to" at that point
    // would just point back at signIn.
    const urlBeforeCall = this.page.url();
    try {
      return await fn();
    } catch (error) {
      if (!isPageRegisteredForRecovery(this.page) || !(await isSessionExpiryPage(this.page))) {
        throw await this.withStallCauses(error);
      }
      logger.warn(
        'A wrapped call failed while on a signIn/login or Forbidden page — attempting one-time session recovery'
      );
      await tryRecoverSessionForPage(this.page, urlBeforeCall);
      return await fn();
    }
  }

  // ADR 0030 (docs/BACKEND_CALL_AUDIT.md C8): "The Notes panel should show 2 tabs ... received 0" said nothing about WHY the block was empty. When
  // an expect or wait failed by timeout AND the page has failed or unanswered `/v1/` calls, their names (method, path, status) are appended to
  // the message. Nothing is appended for a failure with a healthy page, the assertion itself is never weakened, and the error stays the same object.
  protected async withStallCauses(error: unknown): Promise<unknown> {
    try {
      if (!(error instanceof Error) || !/Timeout \d+ms|expect\(|toHaveCount|toBeVisible|toHaveText/.test(error.message) || /\[page calls:/.test(error.message)) return error;
      const causes = await this.describeStallCauses();
      if (causes) error.message += `\n${causes}`;
    } catch {
      /* a diagnostic must never replace the real failure */
    }
    return error;
  }

  /** "[page calls: failed reads: GET /v1/x -> 429 (3s ago); unanswered: POST /v1/y sent 14s ago]" or '' when nothing failed or hangs. Failure path only. */
  protected async describeStallCauses(): Promise<string> {
    const now = Date.now();
    const reads = recentFailedReads(this.page, 180000).slice(0, 6).map((r) => `${r.summary} (${Math.round((now - r.at) / 1000)}s ago)`);
    const write = recentFailedWrite(this.page, 180000);
    const api = (await this.page.requests()).filter((r) => /^\/v\d+\//.test(new URL(r.url()).pathname));
    const unanswered = unansweredCalls(this.page, 5000)
      .slice(0, 6)
      .map((c) => `${c.label} sent ${Math.round(c.ageMs / 1000)}s ago`);
    const dropped = api
      .filter((r) => r.failure() !== null && !/ERR_ABORTED/.test(r.failure()?.errorText ?? ''))
      .slice(0, 6)
      .map((r) => `${r.method()} ${new URL(r.url()).pathname} (${r.failure()?.errorText ?? 'failed'})`);
    const parts = [
      reads.length ? `failed reads: ${reads.join('; ')}` : '',
      write ? `last failed write: ${write}` : '',
      unanswered.length ? `unanswered: ${unanswered.join('; ')}` : '',
      dropped.length ? `dropped: ${dropped.join('; ')}` : '',
    ].filter(Boolean);
    return parts.length ? `[page calls: ${parts.join(' | ')}]` : '';
  }

  // WHY a separate combinator from withSessionExpiryRecovery() above, not a
  // merged one (2026-09-29 — see isRateLimitedPage()'s own WHY comment in
  // authManager.ts for the full incident this fixes): the SHAPE is
  // deliberately identical (try/catch, detect a specific known page state,
  // recover, retry once) per the standing instruction to reuse that shape
  // rather than invent a new one — but the detection and recovery action are
  // both genuinely different from session expiry, so keeping them as two
  // single-purpose functions matches this file's own existing precedent
  // (one function, one job) rather than blurring two unrelated recovery
  // classes into one conditional-branching mega-function.
  //
  // WHY this method ALSO now checks isAppErrorBoundaryPage() (2026-09-30),
  // NOT split into a third, separate withAppErrorRecovery() combinator: that
  // "one function, one job" precedent above was about session-expiry vs.
  // rate-limiting specifically, because those two need genuinely DIFFERENT
  // recovery actions (re-login vs. a page refresh) — splitting them kept
  // each recovery ACTION single-purpose. The 429 rate-limit page and this
  // app-error-boundary state (see authManager.ts's own WHY comment on
  // isAppErrorBoundaryPage() for the real CI evidence) both need the
  // IDENTICAL remedy: reload and retry once. Detecting either condition
  // here and reusing the same retry-once shape is the correct application
  // of "one job," not a violation of it — the job is "recover from a known-
  // bad, reload-fixable app page state," and both conditions are instances
  // of that one job. A future condition needing a DIFFERENT recovery action
  // should still get its own combinator, matching the original reasoning.
  protected async withRateLimitRecovery<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const rateLimited = await isRateLimitedPage(this.page);
      const appErrorBoundary = !rateLimited && (await isAppErrorBoundaryPage(this.page));
      if (!rateLimited && !appErrorBoundary) {
        throw error;
      }
      if (appErrorBoundary) {
        // ADR 0017 (B4): no blind reload on the app's "Something is broken" page. A reload hides the cause
        // and can repeat a write; the page is the app's answer to a failed request or an uncaught render
        // error, so fail now and name both. (Only the 429 page is reload-fixable: the app asks to retry.)
        const failedRequest = recentFailedWrite(this.page, 60000) ?? recentFailedRead(this.page, 60000)?.summary;
        ErrorCollector.recordRecoveryEvent({ kind: 'error-boundary-page', outcome: 'failed' });
        throw new Error(
          `The app showed its error page ("Something is broken") while: ${String(error).split('\n')[0]}. ` +
            `Last failed request: ${failedRequest ?? 'none seen'}. Not reloading (a reload would hide the cause).`
        );
      }
      logger.warn(
        'A wrapped call failed while the app showed its own rate-limit ("Too many requests at once") error page — attempting one-time recovery'
      );
      try {
        await tryRecoverFromRateLimit(this.page);
      } catch (recoveryError) {
        // ADR 0030: the bounded refreshes ended with the 429 page still up; the error names the refreshes and the wait
        ErrorCollector.recordRecoveryEvent({ kind: 'rate-limit-page', outcome: 'failed', detail: 'refreshes used up' });
        throw recoveryError;
      }
      // WHY the retry is wrapped only to RECORD the outcome (2026-10-06, load
      // measurement — see ErrorCollector.recordRecoveryEvent): the same fn() is
      // still awaited exactly once, and any error it throws is rethrown
      // unchanged, so this method's return/throw behavior is identical to
      // before. recordRecoveryEvent() itself can never throw.
      const kind = 'rate-limit-page';
      try {
        const result = await fn();
        ErrorCollector.recordRecoveryEvent({ kind, outcome: 'recovered' });
        return result;
      } catch (retryError) {
        ErrorCollector.recordRecoveryEvent({ kind, outcome: 'failed' });
        throw retryError;
      }
    }
  }

  // ── Fail-fast waits (2026-11-04, sandbox run of 2026-11-03: 5 of 14 flaky tests were unbounded waits) ──────────────
  // Evidence (traces of that run): `playwright.config.ts` had no actionTimeout, so a raw click/waitFor/scrollIntoView
  // waited for the whole 480 s test timeout whenever the app showed its error screen or a form never rendered:
  //  - FFRTK6: `<div class="app-error something-is-broken">` intercepted the pointer for 657 click retries;
  //  - the Edit Deal / Edit Contact modals stayed grey skeletons after `GET /v1/deals/{id}` and `GET /v1/contacts/{id}`
  //    answered 429; Add Deal's "Product or Services" after `GET /v1/products/layout` answered 500;
  //  - the Reports create form after `GET /v1/reports/config/leads` answered 400 after 27 s.
  // None of these can heal by waiting. These helpers name the real cause and stop within seconds.

  /**
   * If the page is showing the app's own rate-limit page or its "Something is broken" error screen, an Error that says
   * so (original message kept); otherwise the original error unchanged. Always returns, so callers `throw await ...`.
   */
  protected async explainAppErrorPage(description: string, error: unknown): Promise<unknown> {
    const original = error instanceof Error ? error.message.split('\n')[0] : String(error);
    // WHY recorded here (2026-11-24): this fail-fast path (2026-11-04) throws instead of reloading, so withRateLimitRecovery()'s
    // own recording never ran for these and the email's Load Signals said none had happened. recordRecoveryEvent() never throws.
    if (await isRateLimitedPage(this.page).catch(() => false)) {
      ErrorCollector.recordRecoveryEvent({ kind: 'rate-limit-page', outcome: 'failed', detail: description });
      return new Error(`${description}: the app is showing its rate-limit page ("Too many requests at once"), not the expected UI — backend 429. Original: ${original}`);
    }
    if (await isAppErrorBoundaryPage(this.page).catch(() => false)) {
      ErrorCollector.recordRecoveryEvent({ kind: 'error-boundary-page', outcome: 'failed', detail: description });
      return new Error(`${description}: the app is showing its error screen ("Something is broken") over the page — an app/backend failure, not a missing element. Original: ${original}`);
    }
    const overlay = await this.overlayError(description, error);
    if (overlay) return overlay;
    return error;
  }

  /**
   * A modal or overlay visible over the page, named by its title (2026-11-26: Kylas showed the "Upgrade your plan"
   * modal (`plan-upgrade-modal`) after Add, and 57 tests failed with a bare "locator not found"). null when none is open.
   * `planOnly` looks only for that known modal, which is cheap enough to check every wait slice; the generic scan
   * (any `.modal.show` / dialog / full-cover fixed layer) runs only when something is already failing.
   * WHY the plan modal's selectors are a guess: the id, test id and class `plan-upgrade-modal` come from the report of
   * that failure and were NOT reproduced live (the account was nowhere near its limit afterwards); the visible text
   * "Upgrade your plan" is matched too, so either one names it. Verify against the real DOM next time it shows.
   */
  private async findBlockingOverlay(planOnly = false): Promise<{ title: string; planLimit: boolean } | null> {
    return this.page
      .evaluate((onlyPlan) => {
        const visible = (el: Element): boolean => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        };
        const titleOf = (el: Element): string =>
          (el.querySelector('.modal-title, [class*="modal-title"], h1, h2, h3, h4, [role="heading"]')?.textContent || el.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80);
        const planText = /upgrade your plan/i;
        const plan = [...document.querySelectorAll('[data-testid="plan-upgrade-modal"], #plan-upgrade-modal, [class*="plan-upgrade-modal"]')].find(visible);
        if (plan) return { title: titleOf(plan), planLimit: true };
        const dialogs = [...document.querySelectorAll('.modal.show, [role="dialog"], [aria-modal="true"]')].filter(visible);
        const byText = dialogs.find((d) => planText.test(d.textContent || ''));
        if (byText) return { title: titleOf(byText), planLimit: true };
        if (onlyPlan) return null;
        if (dialogs[0]) return { title: titleOf(dialogs[0]), planLimit: false };
        for (const el of document.querySelectorAll('body *')) {
          const st = getComputedStyle(el);
          if (st.position !== 'fixed') continue;
          const r = el.getBoundingClientRect();
          if (visible(el) && r.width >= innerWidth * 0.8 && r.height >= innerHeight * 0.8 && (el.textContent || '').trim()) {
            return { title: titleOf(el), planLimit: false };
          }
        }
        return null;
      }, planOnly)
      .catch(() => null);
  }

  /** The error that names the modal or overlay covering the page, or null when nothing covers it. */
  private async overlayError(description: string, error: unknown, planOnly = false): Promise<Error | null> {
    const overlay = await this.findBlockingOverlay(planOnly);
    if (!overlay) return null;
    const original = error instanceof Error ? error.message.split('\n')[0] : String(error);
    if (overlay.planLimit) {
      return new Error(
        `${description}: Kylas showed '${overlay.title}' (account plan limit reached) instead of the expected UI — the account hit a plan limit (records, custom fields, …); nothing in the test can fix that. Original: ${original}`
      );
    }
    return new Error(
      `${description}: a modal or overlay is open over the page ('${overlay.title}') instead of the expected UI, so the element is covered or was never rendered. Original: ${original}`
    );
  }

  // WHY (sandbox run #272, notes.spec.ts:82 NT3): the Tasks tab's list call answered in 14.9 s (server wait 5.3 s, body 9.6 s for 376 bytes) and the meetings one in 12.9 s,
  // while the skeleton wait was a fixed 15 s, so it ended just before the answer. The wait now (1) stretches like the entity GET's bound (adaptiveWait: up to
  // `capMs` while this worker's recent calls were slow, never into the last 20 s of the test), and (2) when the base wait ends with the skeleton still up AND a
  // matching API call is still in flight (sent, not finished: `inFlight`), keeps waiting for it up to the same cap. A skeleton with nothing in flight fails
  // at the base wait, as before; the assertion is the same `toHaveCount(0)` and the failure is the original one.
  protected async waitForListLoaded(
    skeleton: Locator,
    description: string,
    opts: { baseMs?: number; capMs?: number; inFlight?: RegExp } = {}
  ): Promise<void> {
    await this.waitWhileCallsInFlight((timeoutMs) => expect(skeleton, description).toHaveCount(0, { timeout: timeoutMs }), description, opts);
  }

  /** The calls the Notes panel fills itself from: a stall of one of them (run #273, deals.rbac:565) must extend the panel's waits. */
  protected static readonly NOTES_PANEL_CALLS = /\/notes\/|\/tenants\/usage/;

  // WHY generalised (sandbox run #273, deals.rbac:565): `GET /v1/notes/relation` (sent 09:00:21.5) and `GET /v1/tenants/usage` (09:00:22.6) were still in flight when the Notes
  // panel's fixed 15 s wait for its tabs and chips ended, although the 30 s stretch of adaptiveWait did not apply (this worker's recent calls had been fast: it only
  // reacts to slowness already seen). `run(timeoutMs)` is any web-first wait; it gets the base (adaptive) time first; when that ends and a call matching `inFlight` is
  // still IN FLIGHT (sent, not finished, not failed: a failed call leaves the set), it gets the rest of the cap, never beyond the test's own clock less its 20 s
  // reserve. Nothing in flight, or the cap reached: the original failure, the same assertion.
  protected async waitWhileCallsInFlight(
    run: (timeoutMs: number) => Promise<unknown>,
    description: string,
    opts: { baseMs?: number; capMs?: number; inFlight?: RegExp } = {}
  ): Promise<void> {
    const baseMs = opts.baseMs ?? 15000;
    const capMs = opts.capMs ?? 30000;
    const inFlight = opts.inFlight ?? /./;
    const startedAt = Date.now();
    const first = adaptiveWait(baseMs, capMs);
    try {
      await run(first);
      return;
    } catch (error) {
      const ceiling = Math.max(first, Math.min(capMs, testTimeRoomMs()));
      const left = ceiling - (Date.now() - startedAt);
      const pending = unansweredCalls(this.page, 0).filter((c) => inFlight.test(c.label));
      if (left < 1000 || pending.length === 0) throw error;
      logger.info(`${description}: still waiting after ${Math.round((Date.now() - startedAt) / 1000)}s with ${pending.length} call(s) in flight (${pending.map((c) => c.label).slice(0, 3).join(', ')}) — waiting up to ${Math.round(left / 1000)}s more`);
      await run(left);
    }
  }

  // WHY (sandbox runs #271 and #272, call-logs.spec.ts:156): L68 flips the admin's saved Leads list view to Kanban for a few seconds. A reader whose browser
  // context loads the list inside that window caches the preference (IndexedDB `kylasStorage` > `user` > `preferredSmartlist`) and shows the board with no
  // `.rt-table`; the app does not ask the server again on a reload (checked live, 3 looks: no `GET /v1/search-lists/preferred`), so the context stays on the
  // board for the rest of the test although the server was restored seconds later (#271: `view=kanban` again on the reload 4 minutes later), and the list
  // wait ran its full 120 s. The reader lock covers one machine only. Now: when the board is up and the table is not, the cached preference is deleted and the
  // page reloaded on the shared page ladder (counted, per-test budget and time reserve) until the table appears, with NO write to the account (the server
  // preference is only read again). Still the board after the ladder: a named failure. A list that shows its table is not touched, no reload, no delete.
  protected async recoverFromCachedBoardView(o: {
    description: string;
    table: Locator;
    board: Locator;
    cacheKey?: string;
    cacheStore?: string;
  }): Promise<void> {
    const cacheKey = o.cacheKey ?? 'preferredSmartlist';
    const cacheStore = o.cacheStore ?? 'user';
    const whichShows = async (boundMs: number): Promise<'table' | 'board' | 'none'> => {
      const bound = Math.max(1000, boundMs);
      return Promise.race([
        o.table.waitFor({ state: 'visible', timeout: bound }).then(() => 'table' as const, () => 'none' as const),
        o.board.waitFor({ state: 'visible', timeout: bound }).then(() => 'board' as const, () => 'none' as const),
        this.page.getByText(RATE_LIMIT_PAGE_PATTERN).first().waitFor({ state: 'visible', timeout: bound }).then(() => 'none' as const, () => 'none' as const),
      ]).then(async (first) => {
        if (first !== 'none') return first;
        // the first racer to give up says nothing: look once more at both
        if (await o.table.isVisible().catch(() => false)) return 'table';
        if (await o.board.isVisible().catch(() => false)) return 'board';
        return 'none';
      });
    };
    await this.page.waitForLoadState('domcontentloaded');
    const first = await whichShows(adaptiveWait(10000, 20000));
    if (first !== 'board') return;
    logger.warn(`${o.description} list: the board (Kanban) view is showing instead of the table — clearing the cached list preference and reloading`);
    const result = await retryTransient<boolean>('page', `recover the ${o.description} list from the cached board view`, 'read', async () => {
      await this.clearApplicationCache(cacheKey, cacheStore);
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      const shown = await whichShows(adaptiveWait(15000, 30000));
      // 429 here only selects the shared page ladder (3/5/8/12/15/15 s): the saved view on the server may still be the board for a few seconds
      return { value: shown === 'table', outcome: { status: shown === 'board' ? 429 : 200 } };
    });
    if (result.value) {
      logger.success(`${o.description} list: the table is back after ${result.attempts} reload(s) with the cached list preference cleared`);
      return;
    }
    if (await o.board.isVisible().catch(() => false)) {
      throw new Error(
        `The ${o.description} list still shows the board (Kanban) view after ${result.attempts} reload(s) with the cached list preference cleared${describeRepeats(result.attempts, result.waitedMs, result.gaveUp)}: ` +
          'the account\'s saved list view is Kanban on the server (a test that changes the view, such as L68, has not restored it yet); nothing was written to the account'
      );
    }
  }

  // WHY (sandbox run #272, contacts.spec.ts:244 and contactFieldLimits.rbac.spec.ts:925): the Add Contact form's own reads (`GET /v1/layouts/contact/create`,
  // `score-rules/fields`, `tenants/usage`) all answered 429, the modal opened EMPTY, and the three bounded attempts did nothing: the old loop re-clicked
  // only when the modal was not open, so an empty modal was waited on for 3 x 10 s and never rebuilt. Now: attempt 1 clicks only when no modal is open (so
  // an open, filled form is never touched: its first input is visible and the method returns at once); each later attempt closes the input-less shell
  // (nothing was typed, so nothing is lost) and clicks Add again. When that still shows no input and a page read answered 429 (not answered 2xx since),
  // the reopening continues on the shared 429 ladder (3/5/8/12/15/15 s, per-test budget and time reserve, counted as layer "page") and ends in a named
  // failure. Without 429 evidence it ends exactly as before: the caller's loud expect on the first input.
  protected async openFormWithRecovery(o: {
    description: string;
    firstInput: Locator;
    isShellOpen: () => Promise<boolean>;
    clickOpen: () => Promise<void>;
    closeShell: () => Promise<void>;
    waitMs?: number;
  }): Promise<void> {
    const waitMs = o.waitMs ?? config.timeouts.expect;
    const inputShown = (): Promise<boolean> =>
      this.withSessionExpiryRecovery(() => expect(o.firstInput).toBeVisible({ timeout: waitMs })).then(
        () => true,
        () => false
      );
    const reopen = async (): Promise<void> => {
      if (await o.isShellOpen().catch(() => false)) {
        logger.info(`${o.description} form: its first field is not rendered — closing the empty form and opening it again`);
        await o.closeShell();
      }
      await o.clickOpen();
    };
    const rateLimited = (): boolean => recentFailedReads(this.page, 180000).some((r) => /-> 429$/.test(r.summary));
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt === 1) {
        if (!(await o.isShellOpen().catch(() => false))) await o.clickOpen();
      } else {
        await reopen();
      }
      if (await inputShown()) {
        logger.success(`${o.description} form opened`);
        return;
      }
      logger.info(`"${o.description}" form did not open (attempt ${attempt}/${maxAttempts})`);
    }
    if (rateLimited()) {
      const result = await retryTransient<boolean>(
        'page',
        `open the ${o.description} form`,
        'read',
        async () => {
          await reopen();
          const shown = await inputShown();
          return { value: shown, outcome: { status: shown ? 200 : rateLimited() ? 429 : 200 } };
        }
      );
      if (result.value) {
        logger.success(`${o.description} form opened after ${result.attempts} reopening(s) on the 429 ladder`);
        return;
      }
      if (result.gaveUp) {
        throw new Error(
          `The ${o.description} form never rendered its first field: a page read answered 429 and reopening the form${describeRepeats(result.attempts, result.waitedMs, result.gaveUp)} did not help ${await this.describeStallCauses()}`.trim()
        );
      }
    }
    await this.withSessionExpiryRecovery(() => expect(o.firstInput).toBeVisible({ timeout: waitMs }));
    logger.success(`${o.description} form opened`);
  }

  /**
   * Waits for `locator` to be visible for up to `timeout` (default: the navigation timeout, as the plain waitFor it
   * replaces), but gives up early with the real reason when the control can never appear: the page shows the rate-limit
   * page or the "Something is broken" screen, or a page-critical API read failed (HTTP 400/429/5xx, see
   * failedWriteTracker.recentFailedRead) and the control is still missing 15 s later. The final fallback is the same
   * TimeoutError the plain waitFor threw, so nothing that passes today changes.
   */
  protected async waitForRendered(locator: Locator, description: string, timeout = config.timeouts.navigation): Promise<void> {
    const state = { onSignInAtStart: false, returnedTo: '' };
    try {
      await this.waitForRenderedInner(locator, description, timeout, state);
    } catch (error) {
      // WHY named (run #273, deals.rbac:212): the failure used to blame "a read the page makes failed (400)" while the page was on /signIn
      if (state.onSignInAtStart && error instanceof Error && !/was already on the sign-in page/.test(error.message)) {
        error.message += `\n[the page was already on the sign-in page when this wait started; the session was recovered and the page returned to ${state.returnedTo}, where the control is not there]`;
      }
      throw error;
    }
  }

  private async waitForRenderedInner(
    locator: Locator,
    description: string,
    timeout: number,
    state: { onSignInAtStart: boolean; returnedTo: string }
  ): Promise<void> {
    const SLICE_MS = 5000;
    const FAILED_READ_GRACE_MS = 15000;
    const startedAt = Date.now();
    // ADR 0016 (session-expiry batch): a sign-out (the app navigating to /signIn, or a 401 on an API read: the same signal armResponseWaitWithRecovery uses) ends the wait at once and runs the
    // existing session recovery, instead of the locator waiting out its slices on the sign-in page. One recovery per
    // call; a second sign-out in the same wait is reported by name.
    let urlBeforeWait = this.page.url();
    let recovered = false;
    // Run #273, deals.rbac:212: the app signed the user out ~100 ms BEFORE this wait started (a 400 001002), so the sign-out signal could not be armed (the page was
    // already on /signIn) and the wait sat on the sign-in page for 16 s. A page that is already there is recovered at once, then the wait goes on.
    if (isPageRegisteredForRecovery(this.page) && isSignInUrl(urlBeforeWait)) {
      const returnTo = this.lastUsableUrl() ?? `${config.appUrl.replace(/\/+$/, '')}/sales/home`;
      logger.warn(`${description}: the page was already on the sign-in page (${urlBeforeWait}) when this wait started — recovering the session now and returning to ${returnTo}`);
      state.onSignInAtStart = true;
      state.returnedTo = returnTo;
      await tryRecoverSessionForPage(this.page, returnTo);
      recovered = true;
      urlBeforeWait = this.page.url();
    }
    const recoverable = isPageRegisteredForRecovery(this.page) && !isSignInUrl(urlBeforeWait);
    let signOut = recoverable ? armSessionExpirySignal(this.page) : null;
    let rateLimitRecovered = false;
    try {
      for (;;) {
        const left = timeout - (Date.now() - startedAt);
        try {
          const outcome = await Promise.race([
            locator
              .waitFor({ state: 'visible', timeout: Math.max(1000, Math.min(SLICE_MS, left)) })
              .then(() => 'visible' as const),
            signOut ? signOut.promise.then(() => 'signed-out' as const) : new Promise<never>(() => undefined),
          ]);
          if (outcome === 'visible') return;
          signOut?.cancel();
          if (recovered) {
            throw new Error(`${description}: the app signed the user out again right after the session was recovered`);
          }
          logger.warn(`${description}: the app signed out (sign-in page or 401) while waiting — recovering the session now`);
          await tryRecoverSessionForPage(this.page, urlBeforeWait);
          recovered = true;
          signOut = armSessionExpirySignal(this.page);
          continue;
        } catch (error) {
          // ADR 0016 (B1): only a timeout means "not there yet". Anything else (strict-mode violation, closed page
          // or context) cannot change by waiting and used to spin here until the budget ran out.
          if (!(error instanceof errors.TimeoutError)) throw error;
          // The Ctrl K announcement (2026-11-27) is dismissed, not reported; one presence check, no waiting. Only that exact pop-up.
          if (await dismissCtrlKAnnouncement(this.page)) continue;
          // The app-wide error screen and the rate-limit page are checked each slice; a "Something is broken" message
          // inside one widget is NOT a reason to give up on a control that lives elsewhere, so it is only named when the
          // wait has run out (below).
          if (await this.isAppWideErrorScreen()) throw await this.explainAppErrorPage(description, error);
          if (await isRateLimitedPage(this.page).catch(() => false)) {
            // ADR 0030: bounded refreshes (once per wait) instead of failing at once. The control is waited for again afterwards; when it does not
            // come back (a refresh drops a modal that was open) the failure says so and names the refreshes, never "not rendered" alone.
            if (rateLimitRecovered) throw await this.explainAppErrorPage(description, error);
            rateLimitRecovered = true;
            try {
              await this.recoverRateLimitPageBounded();
            } catch (recoveryError) {
              throw new Error(`${description}: ${String(recoveryError instanceof Error ? recoveryError.message : recoveryError).split('\n')[0]}`);
            }
            logger.warn(`${description}: the 429 page cleared after refreshing — waiting for the control again`);
            continue;
          }
          // The plan-limit modal cannot go away by waiting: named at once (any other overlay only once the wait has run out, below).
          const planModal = await this.overlayError(description, error, true);
          if (planModal) throw planModal;
          if (left <= SLICE_MS) {
            const covered = await this.overlayError(description, error);
            if (covered) throw covered;
            if (await isAppErrorBoundaryPage(this.page).catch(() => false)) {
              throw new Error(
                `${description}: not rendered within ${Math.round((Date.now() - startedAt) / 1000)} s; the page also shows a "Something is broken" message in a widget, which may be the cause. Original: ${error.message.split('\n')[0]}`
              );
            }
            const stall = await this.describeStallCauses();
            throw new Error(
              `${description}: not rendered within ${Math.round((Date.now() - startedAt) / 1000)} s${rateLimitRecovered ? ' (the app\'s 429 page was cleared by a refresh earlier in this wait, which may have dropped the state the control needs)' : ''}. Original: ${error.message.split('\n')[0]}${stall ? ` ${stall}` : ''}`
            );
          }
          const failedRead = recentFailedRead(this.page, Date.now() - startedAt + FAILED_READ_GRACE_MS);
          if (failedRead && Date.now() - Math.max(failedRead.at, startedAt) >= FAILED_READ_GRACE_MS) {
            throw new Error(
              `${description}: not rendered ${Math.round((Date.now() - startedAt) / 1000)} s after the page asked for it — ` +
                `a read the page makes failed and has not been answered successfully since (${failedRead.summary}), so the control may never render. Original: ${error.message.split('\n')[0]}`
            );
          }
        }
      }
    } finally {
      signOut?.cancel();
    }
  }

  // The app's root-scoped error fallback (`<div class="app-error something-is-broken">`, plan evidence FFRTK6), as opposed
  // to the same message inside one card (`span.error-msg`).
  private async isAppWideErrorScreen(): Promise<boolean> {
    return this.page.locator('.app-error, .something-is-broken').first().isVisible().catch(() => false);
  }

  /** ADR 0030: the bounded refreshes of the 429 page (authManager.tryRecoverFromRateLimit); records the outcome for the report. Throws, naming the refreshes, when the page stays. */
  protected async recoverRateLimitPageBounded(): Promise<void> {
    try {
      await tryRecoverFromRateLimit(this.page);
      ErrorCollector.recordRecoveryEvent({ kind: 'rate-limit-page', outcome: 'recovered' });
    } catch (error) {
      ErrorCollector.recordRecoveryEvent({ kind: 'rate-limit-page', outcome: 'failed', detail: 'refreshes used up' });
      throw error;
    }
  }

  /**
   * One reload, only when the page is the app's own 429 rate-limit page (ADR 0014); true if it reloaded. The "Something
   * is broken" error screen and every other state are NOT recovered here: they fail fast and name the cause
   * (explainAppErrorPage / waitForRendered).
   */
  protected async recoverIfRateLimitPage(): Promise<boolean> {
    if (!(await isRateLimitedPage(this.page).catch(() => false))) return false;
    await this.recoverRateLimitPageBounded();
    return true;
  }

  async reloadPage(): Promise<void> {
    logger.info('Reloading page');
    await this.page.reload({ waitUntil: 'domcontentloaded' });
  }

  async getPageTitle(): Promise<string> {
    return await this.page.title();
  }

  async getCurrentUrl(): Promise<string> {
    return this.page.url();
  }

  // ─── Click Actions ────────────────────────────────────────

  async click(locator: Locator, description = 'element', force = false): Promise<void> {
    logger.info(`Clicking: ${description}`);
    // WHY: captured BEFORE the action, not inside the catch block — by the
    // time an exception is caught here, the page may already be on
    // /signIn (that's the trigger condition itself), so deriving "where to
    // go back to" at that point would just point back at signIn.
    const urlBeforeAction = this.page.url();
    try {
      // WHY: Explicit timeout prevents silent infinite hang when an element never renders.
      // Without a timeout, waitFor inherits the test timeout (up to 600s) — the test
      // then hangs until Playwright teardown instead of failing with an actionable error.
      await this.waitForRendered(locator, description);
      // One presence check, no waiting (2026-11-27): the Ctrl K pop-up can show seconds after load and would cover the target for the whole click timeout.
      await dismissCtrlKAnnouncement(this.page);
      await locator.click({ timeout: 15000, force });
    } catch (error) {
      // WHY: mid-test session recovery (2026-07-09) — confirmed live and via
      // CI logs that Kylas's QA backend occasionally returns a spurious
      // auth-recognition failure on an unrelated request, which the app's
      // own frontend responds to by redirecting to /signIn — unrelated to
      // the actual ~12h token lifetime. Gated strictly on actually being on
      // that URL right now (never on "any error") so a real RBAC denial —
      // which this app expresses as an in-page toast, confirmed via
      // CallLogsPage's own permission-error handling, never a redirect —
      // can't be mistaken for this. tryRecoverSessionForPage() itself
      // throws (not returns false) if it lands on a permission-denied page
      // after recovering, so that case still surfaces as a real failure
      // here too. The retry below is the same, unwrapped Playwright call —
      // no second recovery attempt, no swallowing — so a failure on retry
      // (including a second redirect) propagates directly as a genuine error.
      // WHY the registration check (added 2026-07-20, found via deliberate
      // stress-testing, not a reported bug): without it, any test using a
      // plain @playwright/test `page` (e.g. login.spec.ts, whose own flows
      // legitimately start on/return to signIn) would get a confusing "Page
      // was not registered for session recovery" instead of its real error,
      // the moment a click ever failed while genuinely on that page's
      // expected signIn state. See isPageRegisteredForRecovery()'s own
      // comment for the full explanation.
      if (await dismissCtrlKAnnouncement(this.page)) {
        await locator.click({ timeout: 15000, force });
        return;
      }
      if (!isPageRegisteredForRecovery(this.page) || !(await isSessionExpiryPage(this.page))) {
        throw await this.explainAppErrorPage(description, error);
      }
      logger.warn(
        `"${description}" failed while on a signIn/login or Forbidden page — attempting one-time session recovery`
      );
      await tryRecoverSessionForPage(this.page, urlBeforeAction);
      await locator.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
      await locator.click({ timeout: 15000, force });
    }
  }

  async clickByText(text: string): Promise<void> {
    logger.info(`Clicking by text: ${text}`);
    await this.page.getByText(text).click();
  }

  // WHY (2026-09-07, PROD Build #4) — a hardcoded `timeout: 5000` on the
  // "wait for ellipsis menu item visible" step was duplicated across
  // DealsPage/LeadsPage/ContactsPage/CompaniesPage and timed out on PROD
  // (Deals + Leads "Delete") with zero QA/staging occurrences. Reuse-before-
  // building (rule 1): one generic, config-driven, bounded-retry helper here
  // instead of a 5th copy. Retries the WHOLE open+find sequence (not just a
  // bigger single wait) because a single bigger timeout can't distinguish
  // "item slow to paint inside an already-open menu" from "menu itself
  // closed/never opened" — the same ambiguity the proven stability-window
  // (docs/PATTERNS.md P13) and bounded reload-and-retry (P23) patterns
  // already solve elsewhere in this codebase.
  protected async clickDropdownMenuItemBounded(
    openMenu: () => Promise<void>,
    menuItem: (optionText: string) => Locator,
    optionText: string,
    description = 'ellipsis menu'
  ): Promise<void> {
    const { timeout, attempts } = config.dropdownMenuItem[config.env];
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // WHY (found by locator-reviewer before this shipped): `openMenu()`
      // clicks a Bootstrap dropdown TOGGLE, not an idempotent "open" action.
      // If attempt 1's menu is still open when a retry fires, re-invoking
      // openMenu() would CLOSE it instead of opening it — turning a
      // transient race into a guaranteed failure on every retry attempt,
      // which would have defeated the entire point of this helper. Force a
      // known-closed state first (best-effort, bounded — never the primary
      // wait) before every attempt after the first.
      if (attempt > 1) {
        await this.page.keyboard.press('Escape');
        await this.page
          .locator('.dropdown-menu.show')
          .waitFor({ state: 'hidden', timeout: 2000 })
          .catch(() => {});
      }
      try {
        await openMenu();
        const item = menuItem(optionText);
        await item.waitFor({ state: 'visible', timeout });
        await item.click();
        logger.success(`${description}: clicked option "${optionText}"`);
        return;
      } catch (error) {
        lastError = error;
        logger.warn(
          `${description}: option "${optionText}" not reachable on attempt ${attempt}/${attempts} — retrying`
        );
      }
    }
    throw new Error(
      `${description}: option "${optionText}" never became clickable after ${attempts} attempts: ${String(lastError)}`
    );
  }

  // ─── Input Actions ────────────────────────────────────────

  // WHY (2026-07-20, real credential leakage confirmed and fixed): `fill()`
  // used to unconditionally log the literal value being typed, with no
  // exception for sensitive fields — `LoginPage.enterPassword()` calls
  // `this.fill(passwordInput, password, 'password field')` with the REAL
  // `QA_ADMIN_PASSWORD`/`QA_RESTRICTED_PASSWORD` from `.env` (used by
  // `login.spec.ts`'s two happy-path tests), so the actual plaintext
  // password was being written to every log file from any run that includes
  // that file — confirmed present in 5 historical log files. Grepped the
  // entire codebase for every OTHER place a credential/token could leak the
  // same way: `authManager.ts`'s own login flow (`globalSetup.ts` +
  // `_doLogin()`) fills the password via a raw, un-logged locator call and
  // was already safe; no token/cookie/session-id value is ever passed to a
  // logger call anywhere else. This is the only real leak.
  // Deliberately NOT masking email/username here — confirmed both
  // `QA_ADMIN_EMAIL`/`QA_RESTRICTED_EMAIL` are `@mailinator.com` disposable
  // test addresses (a public inbox service, not real PII), and this
  // codebase already logs plenty of fake-but-real-looking generated emails
  // for created test entities everywhere else — masking only the login
  // email here would be inconsistent for near-zero security benefit and
  // would cost real debuggability on login-flow failures.
  // WHY description-based, not a DOM `type="password"` query: the only
  // known sensitive call site already passes an accurate description
  // ('password field'), and this codebase's own convention is descriptive
  // `description` strings at every fill() call site — checking the string
  // is synchronous and adds zero latency to the many thousands of ordinary
  // fill() calls in a full suite run. A DOM-attribute check would need an
  // extra async round-trip on every single call to protect against a
  // scenario (a password-type field with a misleading description) that a
  // full grep of every locator in this codebase confirmed does not exist
  // today (`#input_password` is the only password field anywhere, and its
  // one call site already describes itself accurately).
  private isSensitiveFieldDescription(description: string): boolean {
    return SENSITIVE_FIELD_PATTERN.test(description);
  }

  async fill(locator: Locator, value: string, description = 'field'): Promise<void> {
    const sensitive = this.isSensitiveFieldDescription(description);
    logger.info(`Filling ${description} with: ${sensitive ? '[REDACTED]' : value}`);
    // WHY: see click()'s identical comment — must capture before the try.
    const urlBeforeAction = this.page.url();
    // WHY the waitFor is bounded (2026-10-28, qa run 40477938102, quotations.spec.ts:640):
    // it had no timeout, so a form that never rendered (layout GET answered
    // HTTP 400) held the test until the 480000ms test timeout. Bounded by the
    // same config.timeouts.navigation the Add Quotation waitFor uses.
    try {
      await this.waitForRendered(locator, description);
      await locator.clear();
      await locator.fill(value);
    } catch (error) {
      // WHY: same mid-test session recovery as click() above — see that
      // method's comment for the full rationale. Kept as a single,
      // non-recursive retry of the exact same calls. Same registration
      // check as click() too — see isPageRegisteredForRecovery()'s comment.
      if (!isPageRegisteredForRecovery(this.page) || !(await isSessionExpiryPage(this.page))) {
        throw await this.explainAppErrorPage(description, error);
      }
      logger.warn(
        `Filling "${description}" failed while on a signIn/login or Forbidden page — attempting one-time session recovery`
      );
      await tryRecoverSessionForPage(this.page, urlBeforeAction);
      await locator.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
      await locator.clear();
      await locator.fill(value);
    }
  }

  // WHY (2026-12-08, staging, reproduced on purpose): the app's keyboard shortcuts listen on the document and are ignored only
  // while an editable element has focus. A `keyboard.type()` that lands on BODY (the click that should have focused the field
  // missed, or a re-render took the focus) types nothing and fires chords instead: on /sales/tasks/list a bare `g` then `d` went
  // to /sales/deals/list with no click, and `c` then a letter opens an Add form. The poll waits for the focus the preceding
  // click should have set, then types; when it never arrives the failure names the element that has the focus.
  protected async typeIntoFocusedField(text: string, description: string, options: { delay?: number } = {}): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(() => this.describeFocusForTyping(), {
          timeout: config.timeouts.expect,
          message: `${description}: typing needs an editable field with the focus (shortcut chords fire when the focus is on the page)`,
        })
        .toBe('editable')
    );
    logger.info(`Typing into ${description}`);
    await this.page.keyboard.type(text, options);
  }

  private async describeFocusForTyping(): Promise<string> {
    return this.page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return 'no element has the focus';
      const tag = el.tagName.toLowerCase();
      const type = (el as HTMLInputElement).type;
      const nonTextInputs = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'];
      const editable =
        tag === 'textarea' ||
        (tag === 'input' && !nonTextInputs.includes(type)) ||
        el.isContentEditable ||
        el.getAttribute('role') === 'textbox';
      return editable ? 'editable' : `the focus is on <${tag}${el.id ? `#${el.id}` : ''}>, not an editable field`;
    });
  }

  // WHY this exists (2026-09-21, Form Field Limit feature): confirmed live
  // that every standard (non-custom) field across this app's create/edit
  // forms is addressable by its real HTML `name` attribute (e.g.
  // `input[name="lastName"]`, `input[name="firstName"]`) — the exact same
  // convention LeadsPage's own private lastNameInput()/firstNameInput()
  // locators already use internally. This feature's own tests need to
  // fill exactly ONE standard field (Last Name — required before a Lead
  // can be saved at all) without going through LeadsPage.fillLeadForm(),
  // which fills the entire form (GPS address lookups, multiple react-
  // selects, campaign fields) and would make 40+ narrow custom-field
  // boundary tests dramatically slower and exposed to unrelated failure
  // modes that have nothing to do with what those tests actually verify.
  // Generalized here, not added as a one-off in a test file, because (a)
  // CLAUDE.md's own convention forbids locators in test files — every
  // locator must live in a page object — and (b) this mechanism is
  // genuinely entity-agnostic (every module's standard fields share this
  // same `name`-attribute convention), not specific to Lead or to this
  // feature, so it belongs here rather than as a Lead-specific addition.
  async fillStandardField(name: string, value: string, description = name): Promise<void> {
    await this.fill(this.page.locator(`input[name="${name}"]`), value, description);
  }

  // WHY this exists (2026-09-21, Form Field Limit feature): confirmed live
  // that an entity's detail-page tab strip is addressable by the real,
  // semantic `data-targetid` HTML attribute (e.g.
  // `a[data-targetid="Other Details"]`) — the exact same convention
  // LeadsPage's own private otherDetailsDetailPageTab()/
  // requirementDetailPageTab() locators already use internally, confirmed
  // to generalize across every entity with this tabbed-detail-page shape
  // (not something newly invented for this feature). This feature's own
  // tests need to reach the "Other Details" tab (where every Lead custom
  // field renders) to verify a persisted value via
  // BasePage.assertCustomFieldOnDetail() — confirmed live that this tab's
  // content is not present in the DOM until clicked (unlike this file's
  // own carousel-slide handling, which keeps every slide mounted but
  // CSS-hidden — a genuinely different mechanism), so skipping this click
  // is not a safe shortcut. Generalized here rather than duplicated per
  // module for the same reasoning as fillStandardField() just above.
  async clickDetailPageTab(tabName: string, description = `"${tabName}" tab`): Promise<void> {
    // WHY wrapped in withRateLimitRecovery() (2026-09-29 formFields lock-starvation
    // investigation, item 1/Company): confirmed via a real CI failure's own captured
    // page snapshot (FFRCO9/FFRCO6, sandbox run 36573185433) that the underlying
    // click()'s 120s waitFor() timeout on this exact locator was NOT a missing
    // render-prerequisite wait — the page had already been replaced by the app's
    // own "Whoa! Too many requests at once!" 429 error page (see
    // authManager.isRateLimitedPage()'s WHY comment for the full incident),
    // reached via a call site Fix 1 (FormFieldsConfigPage.open()/searchField())
    // never covered: this method is called directly against a Lead/Contact/
    // Company/Task detail page, not the Form Fields config screen. Every real
    // consumer of this method is a formFields spec (confirmed via full-repo
    // grep) — the same rate-limit exposure that already required this recovery
    // wrapper elsewhere in this feature, not a genuinely new render-timing gap.
    await this.withRateLimitRecovery(() =>
      this.click(this.page.locator(`a[data-targetid="${tabName}"]`), description)
    );
  }

  async selectOption(locator: Locator, value: string, description = 'dropdown'): Promise<void> {
    logger.info(`Selecting ${value} in ${description}`);
    await locator.waitFor({ state: 'visible' });
    await locator.selectOption(value);
  }

  // WHY (2026-07-17): shared, robust random-option selector — kills a bug class
  // found in 7 places across 5 modules (Deals/Tasks/Meetings/Call-logs), each of
  // which picked a random option from an open react-select menu then did an
  // UNBOUNDED `textContent()` + `.click()`. Two live-confirmed failure modes:
  //  (1) a churning/detaching option list makes the unbounded read or click
  //      auto-wait for a stable node and ride the FULL 480s test timeout — an
  //      ~8-min hard hang instead of failing fast (no `actionTimeout` is set in
  //      playwright.config.ts); and
  //  (2) one specific option index can be persistently non-actionable while
  //      other indices in the SAME list work — so retrying the same index is
  //      futile and only the outer test-level retry saves it.
  // This bounds BOTH the read and the click to 15000ms (the exact value
  // DealsPage's earlier `.click()` fix already used — mirrored, not invented)
  // and RE-ROLLS to a fresh random index each attempt, so a transient bad option
  // is replaced rather than re-hit — recovering within the test's first attempt.
  // Caller must ensure the options are already visible. `maxOptions` caps the
  // random range (for the existing `Math.min(count, 5)` call sites); `force`
  // passes through to the click. Returns the selected option's trimmed text.
  // WHY `reopen` (sandbox run #272, call-logs.spec.ts:756): the menu was re-rendered shut by slow answers while attempt 1 waited for its option,
  // and every re-roll then waited 15 s for an option of a CLOSED menu (3 x 15 s, then "failed to select any of 5 options"). With `reopen` each attempt
  // first asks whether the menu is open (`isOpen`) and opens it (`open`) only when it is not, so an open menu is never toggled shut; the options are
  // then counted again for that attempt. Without `reopen` nothing changes. `actionTimeoutMs` bounds the read and the click (15000 by default).
  protected async selectRandomOptionWithRetry(
    options: Locator,
    description: string,
    opts: {
      maxOptions?: number;
      force?: boolean;
      reopen?: { isOpen: () => Promise<boolean>; open: () => Promise<void> };
      actionTimeoutMs?: number;
    } = {}
  ): Promise<string> {
    const actionTimeout = opts.actionTimeoutMs ?? 15000;
    const total = await options.count();
    if (total === 0) {
      throw new Error(`${description}: no options available to select`);
    }
    let range = opts.maxOptions ? Math.min(total, opts.maxOptions) : total;
    let selectedText = 'unknown';
    let selectedIndex = -1;
    let done = false;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3 && !done; attempt++) {
      if (opts.reopen) {
        try {
          if (!(await opts.reopen.isOpen())) {
            logger.info(`${description}: the menu is closed (attempt ${attempt}/3) — opening it again`);
            await opts.reopen.open();
            await options.first().waitFor({ state: 'visible', timeout: Math.min(actionTimeout, 5000) });
          }
          const now = await options.count();
          if (now === 0) throw new Error('the menu shows no options after it was opened');
          range = opts.maxOptions ? Math.min(now, opts.maxOptions) : now;
        } catch (error) {
          lastError = error;
          logger.info(`${description}: could not get the menu open (attempt ${attempt}/3): ${String(error)}`);
          continue;
        }
      }
      const idx = Math.floor(Math.random() * range);
      const option = options.nth(idx);
      logger.info(`${description}: attempting index ${idx} of ${total} (attempt ${attempt}/3)`);
      try {
        selectedText = (await option.textContent({ timeout: actionTimeout }))?.trim() ?? 'unknown';
        await option.click({ timeout: actionTimeout, force: opts.force ?? false });
        selectedIndex = idx;
        done = true;
      } catch (error) {
        lastError = error;
        logger.info(
          `${description}: read/click on index ${idx} failed (attempt ${attempt}/3), retrying with a fresh index: ${String(error)}`
        );
      }
    }
    if (!done) {
      throw new Error(
        `${description}: failed to select any of ${total} options after 3 attempts — ${String(lastError)}`
      );
    }
    // WHY (confirmed live 2026-07-27, Deals D35 "add existing contact" investigation):
    // this method previously returned immediately after the click, with no wait for
    // the react-select's own menu-close state transition — the same click-registers-
    // before-state-commits race already root-caused elsewhere in this codebase
    // (DealsPage.cloneDeal(), TasksPage.selectReactSelectOption()). Confirmed via a
    // real log timeline: a caller that saves immediately after this method returns
    // (DealsPage.addContactToDeal()) logged a 2ms gap between "option selected" and
    // "clicking save," and the save silently persisted with no contact attached
    // despite reporting success. Mirrors the wait already used by
    // selectRandomFromSingleReactSelect()/selectRandomFromSearchableReactSelect() —
    // a real readiness signal (the library's own state transition), bounded and
    // non-fatal so a slow-to-close menu can never turn a working selection into a
    // failure.
    await this.ensureReactSelectMenuClosed(description);
    logger.success(
      `${description} selected: "${selectedText}" (index ${selectedIndex} of ${total})`
    );
    return selectedText;
  }

  // WHY (Fix 2, 2026-07-17): a deliberately NARROW list of network-layer error
  // signatures that mean "the request never reached/completed against the
  // server" — i.e. genuinely transient and safe to retry for an idempotent GET
  // search. Confirmed live: ERR_NAME_NOT_RESOLVED (a DNS blip failed a
  // /v1/companies/lookup search and cost a full test attempt). The rest are the
  // same connection-level class (interface changed, connection dropped/refused/
  // timed out, host unreachable) — all "no server response was produced", never
  // a decision the server made. Deliberately EXCLUDES anything indicating a real
  // response (HTTP 4xx/5xx — the server DID answer) and ERR_ABORTED (a
  // navigation cancel, not a failure). Do not widen this without evidence a new
  // signature is genuinely transient — a false inclusion would silently retry a
  // real, non-transient problem.
  private static readonly TRANSIENT_NETWORK_ERROR_PATTERNS: RegExp[] = [
    /ERR_NAME_NOT_RESOLVED/i,
    /ERR_INTERNET_DISCONNECTED/i,
    /ERR_NETWORK_CHANGED/i,
    /ERR_CONNECTION_RESET/i,
    /ERR_CONNECTION_REFUSED/i,
    /ERR_CONNECTION_TIMED_OUT/i,
    /ERR_ADDRESS_UNREACHABLE/i,
  ];

  private isTransientNetworkError(errorText: string): boolean {
    return BasePage.TRANSIENT_NETWORK_ERROR_PATTERNS.some((re) => re.test(errorText));
  }

  // WHY (Fix 2, 2026-07-17): fills a react-select's live-search input to trigger
  // a backend lookup, waits for options to appear, and — if the lookup's backend
  // request fails with a TRANSIENT network error (the list above) and the options
  // therefore never load — waits a short beat and RE-TRIGGERS the search, up to a
  // bounded number of attempts. This targets the specific, confirmed failure mode
  // from the overnight run (a brief DNS blip failed the company-search request and
  // cost a whole first-attempt test failure that only Playwright's outer retry
  // recovered). It is NOT a blind timeout bump: each attempt keeps the same
  // bounded wait; we only re-search when a transient network error was actually
  // observed on an API request during that attempt. A brief 1-3s blip thus becomes
  // invisible (the test passes within its FIRST attempt); a genuine extended
  // outage still fails, and fails reasonably fast (bounded attempts — worst case
  // ~3 × wait, no infinite retry). A non-transient failure (zero real results, or
  // an HTTP 4xx/5xx where the server responded) is NOT retried — it falls straight
  // through to a loud throw.
  // ADR 0014 exception (2026-12-10, sandbox run #273, deals.rbac:593): the lookup GET behind the Company search answered HTTP 400 {"code":"000000","message":"Connection
  // prematurely closed BEFORE response"} after 11.55 s (`GET /v1/companies/lookup?q=name:DLR... Company`, sent 09:00:26.737, 27.5 s after the company was created), the
  // options never came, and the failure said "no transient network error was seen". That one exact answer to a lookup GET is now repeated on the shared policy
  // (transientPolicy.isPrematureCloseOutcome: exact code and message, lookup GET only; counted as a transient; the same ladder and budgets): the search is re-typed.
  // Any other 400 still falls through to the loud failure at once.
  protected async fillSearchAndWaitForOptions(
    searchInput: Locator,
    options: Locator,
    searchTerm: string,
    description: string
  ): Promise<void> {
    const outcome = await retryTransient<{ ok: boolean; error: string; premature: string | null }>(
      'page',
      `${description}: live search`,
      'lookup',
      async () => {
        const r = await this.searchOnceForOptions(searchInput, options, searchTerm, description);
        return {
          value: r,
          outcome: r.premature
            ? { status: 400, body: JSON.stringify({ code: PREMATURE_CLOSE_CODE, message: PREMATURE_CLOSE_MESSAGE }) }
            : { status: r.ok ? 200 : 204 },
        };
      },
      // the duration of a whole search (typing, waiting for options) is not an API call's: it must not feed the latency window nor count as a slow call
      { latency: () => undefined, observe: (event) => (event.type === 'slow' ? undefined : observePressure(event)) }
    );
    const r = outcome.value;
    if (r.ok) return;
    throw new Error(
      r.premature
        ? `${description}: live search for "${searchTerm}" kept answering ${r.premature}${describeRepeats(outcome.attempts, outcome.waitedMs, outcome.gaveUp)}`
        : r.error
    );
  }

  /** One pass of the live search (the former body of fillSearchAndWaitForOptions): the network-error re-triggers inside it are unchanged. */
  private async searchOnceForOptions(
    searchInput: Locator,
    options: Locator,
    searchTerm: string,
    description: string
  ): Promise<{ ok: boolean; error: string; premature: string | null }> {
    const maxAttempts = 3;
    const transientRetryWaitMs = 1500;
    let lastTransient: string | null = null;
    let attemptsMade = 0;
    let premature: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attemptsMade = attempt;
      let transientErr: string | null = null;
      const onRequestFailed = (req: import('@playwright/test').Request): void => {
        const err = req.failure()?.errorText ?? '';
        if (/\/v[1-9]\//.test(req.url()) && this.isTransientNetworkError(err)) {
          transientErr = err;
        }
      };
      // the exact premature-close 400 on a lookup GET (see the ADR 0014 exception above); the body is read as the answer arrives
      const bodyReads: Array<Promise<void>> = [];
      let resolvePremature: () => void = () => undefined;
      const prematureSeen = new Promise<void>((resolve) => {
        resolvePremature = resolve;
      });
      const onResponse = (res: Response): void => {
        try {
          const path = new URL(res.url()).pathname;
          if (res.status() !== 400 || !isLookupGet(res.request().method(), path)) return;
          bodyReads.push(
            res
              .text()
              .then((text) => {
                if (isPrematureCloseOutcome({ status: 400, body: text })) {
                  premature = `HTTP 400 ${PREMATURE_CLOSE_CODE} "${PREMATURE_CLOSE_MESSAGE}" on GET ${path}`;
                  resolvePremature();
                }
              })
              .catch(() => undefined)
          );
        } catch {
          /* not a parsable API response */
        }
      };
      this.page.on('requestfailed', onRequestFailed);
      this.page.on('response', onResponse);

      let optionsAppeared = false;
      try {
        if (attempt > 1) {
          await searchInput.fill('');
          // B6: the cleared input is the state the re-typed term replaces (no pause)
          await expect(searchInput, `${description}: the search input should be empty before re-typing`).toHaveValue('', {
            timeout: config.timeouts.expect,
          });
        }
        premature = null;
        await searchInput.fill(searchTerm);
        // the options, or the premature-close answer (nothing more will come for this search: no point in waiting out the rest of the time)
        optionsAppeared = await Promise.race([
          options
            .first()
            .waitFor({ state: 'visible', timeout: config.timeouts.expect })
            .then(() => true)
            .catch(() => false),
          prematureSeen.then(() => false),
        ]);
        if (!optionsAppeared && !premature) {
          // a lookup still in flight when the options wait ended (the 400 of run #273 came after 11.55 s) is waited for, up to 20 s and the test clock, so its answer is known
          const room = Math.max(0, Math.min(20000, testTimeRoomMs()));
          await expect
            .poll(() => unansweredCalls(this.page, 0).filter((c) => /\/lookup/.test(c.label)).length, { timeout: room || 1 })
            .toBe(0)
            .catch(() => undefined);
          await Promise.all(bodyReads);
          optionsAppeared = await options.first().isVisible().catch(() => false);
        }
      } finally {
        this.page.off('requestfailed', onRequestFailed);
        this.page.off('response', onResponse);
      }

      if (optionsAppeared) {
        return { ok: true, error: '', premature: null };
      }
      if (premature) {
        return { ok: false, error: '', premature };
      }

      lastTransient = transientErr;
      if (lastTransient && attempt < maxAttempts) {
        logger.warn(
          `${description}: live search hit a transient network error (${lastTransient}) and options never loaded — waiting ${transientRetryWaitMs}ms and re-triggering search (attempt ${attempt}/${maxAttempts})`
        );
        await retryClock.wait(transientRetryWaitMs, `${description}: pause before re-triggering the live search`);
        continue;
      }

      // No transient error seen (a real, non-transient failure — genuinely zero results, or a server 4xx/5xx), or retries exhausted on a persistent
      // outage. Stop and fail loudly + fast, never hang chasing an unreachable network.
      break;
    }

    return {
      ok: false,
      premature: null,
      error:
        `${description}: live search for "${searchTerm}" returned no options after ${attemptsMade} attempt(s)` +
        (lastTransient ? ` — last transient network error: ${lastTransient}` : ' — no transient network error was seen, so the search was not re-triggered'),
    };
  }

  // ─── Wait Helpers ─────────────────────────────────────────

  // WHY these route through withSessionExpiryRecovery() (2026-07-23): these
  // generic wait/assert helpers are used broadly across module page objects
  // — exactly the shape of call that was found completely unprotected from
  // mid-test session expiry (see withSessionExpiryRecovery()'s own comment
  // for the fuller history). One-line change, same combinator every other
  // retrofitted call site uses.
  async waitForVisible(locator: Locator, timeout = 30000): Promise<void> {
    await this.withSessionExpiryRecovery(() => locator.waitFor({ state: 'visible', timeout }));
  }

  async waitForHidden(locator: Locator, timeout = 30000): Promise<void> {
    await this.withSessionExpiryRecovery(() => locator.waitFor({ state: 'hidden', timeout }));
  }

  async waitForUrl(
    urlPattern: string | RegExp | ((url: URL) => boolean),
    timeout = config.timeouts.navigation
  ): Promise<void> {
    logger.info(`Waiting for URL: ${urlPattern}`);
    // WHY: delegates to the shared safeWaitForURL() utility (2026-07-19) —
    // see src/utils/navigation.ts for the full history of why this exists and
    // why nothing in this codebase should ever call page.waitForURL()
    // directly. This was the FIRST place this bug class was fixed
    // (2026-07-07); it's now the canonical entry point every BasePage
    // subclass uses, and non-BasePage code (globalSetup.ts, authManager.ts,
    // fixtures/index.ts) calls safeWaitForURL() directly for the same reason.
    await this.withSessionExpiryRecovery(() => safeWaitForURL(this.page, urlPattern, timeout));
  }

  // WHY (2026-09-07, found investigating a flaky "admin shares deal Call
  // permission..." occurrence, deals.rbac.spec.ts): every `waitForXListPage()`
  // across Deals/Leads/Contacts/Companies shares an identical shape — a bare
  // `waitForUrl()` with zero retry, immediately followed by the already-
  // hardened `waitForListReady()`. If the app's navigation to the list URL
  // itself genuinely stalls (not a data-readiness race — the URL never
  // matches at all), there is no recovery path, unlike
  // `waitForEntityDetailPage()`'s proven reload-and-retry for the analogous
  // detail-page case. A plain page reload doesn't help here (the browser
  // may still be on the PREVIOUS page, not mid-navigation) — the real
  // recovery is re-issuing the navigation itself once before giving up.
  async waitForUrlWithNavigationRetry(
    url: string,
    urlPattern: string | RegExp | ((url: URL) => boolean),
    timeout = config.timeouts.navigation
  ): Promise<void> {
    try {
      await this.waitForUrl(urlPattern, timeout);
    } catch (error) {
      logger.warn(
        `waitForUrlWithNavigationRetry: URL never matched ${String(urlPattern)} within ${timeout}ms after navigating to ${url} (possible navigation stall) — retrying navigation once: ${String(error)}`
      );
      await this.navigateTo(url);
      await this.waitForUrl(urlPattern, timeout);
    }
  }

  /**
   * Waits for an entity detail page to genuinely settle — URL match, then a
   * confirmed GET response for that entity — with one bounded reload-and-
   * retry if the entity response never arrives.
   *
   * WHY this exists (confirmed live via 2 real reproductions, 2026-07-27,
   * same investigation): every `waitForXDetailsPage()` across Deals/
   * Companies/Contacts/Leads/Tasks/Quotations independently duplicated the
   * same shape — `waitForUrl()` (which resolves the FIRST moment the URL
   * matches, with no guarantee it stays matching) followed by an entity-GET
   * response wait wrapped in `.catch(() => null)`. Under heavy load, the
   * app's own client-side router can bounce away from the just-matched URL
   * (observed live landing on "Default Dashboard") before that GET ever
   * fires — the silent catch swallowed this completely, letting every
   * caller proceed as if navigation succeeded on a page that was never
   * actually the entity's detail page. The real failure then surfaced much
   * later, and much less legibly, as a generic element-not-found timeout
   * with no signal pointing at the actual cause (e.g. a Quotations-panel
   * test burning the full 480s test timeout with zero diagnostic trail).
   *
   * Mirrors the exact reload-and-retry shape already proven for
   * `assertRightPanelIconVisible()`/`LeadsPage.markLeadAsStage()` — one
   * canonical implementation instead of six independently-drifting copies,
   * same reasoning as `withSessionExpiryRecovery()` itself. Returns the real
   * `Response` (never null) so callers needing extra checks on it (e.g.
   * Quotations' 404-means-"does not exist" handling) can inspect it
   * directly — throws (does not re-swallow) if the retry also fails.
   *
   * @param urlPattern         The detail page's URL pattern (e.g. `/sales\/deals\/details\//`).
   * @param responsePredicate  Matches the entity's own GET response (e.g. `/\/v1\/deals\/\d+$/`).
   * @param description        Human-readable label for logs (e.g. "Deal details").
   */
  protected async waitForEntityDetailPage(
    urlPattern: RegExp,
    responsePredicate: (res: Response) => boolean,
    description: string
  ): Promise<Response> {
    await this.waitForUrl(urlPattern, 20000);
    await this.page.waitForLoadState('domcontentloaded');

    // WHY looked up first (run #273, deals.rbac:1107): the GET may already have been answered between the navigation and this wait being armed
    const attempt = async (): Promise<Response> => {
      const early = this.responseSinceNavigation(responsePredicate);
      if (early) {
        logger.debug(`${description}: the entity GET had already been answered since the navigation — not waiting for it again`);
        return early;
      }
      return this.armResponseWaitWithRecovery(responsePredicate, `${description} GET response`, adaptiveTimeout(15000, 30000));
    };
    try {
      return await attempt();
    } catch (error) {
      logger.warn(
        `${description}: entity GET response not observed within 15000ms (possible navigation drift) — reloading and retrying once: ${String(error)}`
      );
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await this.waitForUrl(urlPattern, 20000);
      return await attempt();
    }
  }

  /**
   * Waits for an entity LIST page to genuinely settle — the list table
   * actually visible, with one bounded reload-and-retry if it silently
   * never renders (same navigation-drift mechanism and evidence as
   * {@link waitForEntityDetailPage} — see its own comment for the full
   * background). One canonical implementation shared by Deals/Companies/
   * Contacts/Leads' near-identical `waitForListReady()` methods.
   *
   * WHY the response-wait branch is a PLAIN `page.waitForResponse()`, not
   * `armResponseWaitWithRecovery()` (fixed 2026-07-28, found via live
   * evidence from a real full-suite run, not speculation): the previous
   * version raced `armResponseWaitWithRecovery(...).catch(() => null)`
   * against `tableLocator.waitFor(...).catch(() => null)`. `Promise.race`
   * never cancels its LOSING branch — only abandons it. Since the table
   * almost always becomes visible before the list GET response predicate is
   * even checked, the response branch is nearly always the loser. But
   * `armResponseWaitWithRecovery()` internally calls `armSessionExpirySignal()`
   * (see authManager.ts), which attaches `page.on('response')`/
   * `page.on('framenavigated')` listeners directly on the shared Playwright
   * `Page` — and those listeners are only detached via that promise's OWN
   * internal `signal.cancel()`, which only fires once ITS OWN race (real
   * response vs. expiry signal) settles. An abandoned loser's race never
   * gets a chance to settle that way, so the listeners stay attached to the
   * page for up to `config.timeouts.navigation` (60000ms) after this method
   * has already returned and the caller has moved on to something else
   * entirely — a "zombie" listener with a 60-SECOND live window.
   *
   * CONFIRMED live (2026-07-28, real full-suite run on qa, not reproduced
   * synthetically): `deals.rbac.spec.ts`'s "admin shares deal Quotation
   * permission..." test calls `goToContactsList()`→create contact→
   * `goToCompaniesList()`→create company→`goToDealsList()`. A genuine
   * mid-test session expiry hit during the `goToDealsList()` navigation. The
   * log showed TWO zombie listeners — from the EARLIER, already-returned
   * `goToContactsList()`'s and `goToCompaniesList()`'s own `waitForListReady()`
   * calls — firing their OWN independent recovery ("Contacts list response:
   * session expiry detected...", "Companies list response: session expiry
   * detected...") within 3ms of each other, CONCURRENTLY with
   * `navigateTo()`'s own live recovery for the deals-list navigation. Three
   * concurrent `tryRecoverSessionForPage()` calls then raced on the same
   * page, each targeting a DIFFERENT stale captured URL (contacts list,
   * companies list, deals list) — leaving the page's final state
   * unpredictable and causing the test's next real step (`createDeal()`,
   * which assumes it's on the deals list) to fail. This is a deterministic
   * race, not flakiness: it reproduces EVERY time a genuine expiry lands
   * within the 60s zombie window after any `goToXList()` call, which is why
   * the failing test always self-heals on Playwright's own retry (a fresh
   * attempt starts with a newly-recovered token, so the trigger condition —
   * expiry landing mid-suite — doesn't recur inside that one attempt).
   *
   * FIX: use a plain, listener-free `page.waitForResponse()` for the race's
   * response branch instead. This is 100% behavior-preserving for the
   * method's actual purpose (list-readiness detection: use the GET response
   * OR the table, whichever settles first) — the only thing removed is the
   * unused, dangerous side-channel expiry-signal arming. Expiry protection
   * for this method is NOT lost: if a real expiry happens while this race is
   * running, the table-visibility branch also fails to observe the list
   * table (a page mid-redirect to /signIn never shows it), the race times
   * out on both branches, and `assertTableVisible()` below — already wrapped
   * in `withSessionExpiryRecovery()`, which is a synchronous try/catch/retry
   * with NO lingering listener of its own — correctly detects and recovers.
   * That gives this method exactly ONE code path responsible for expiry
   * recovery instead of two, which can no longer race each other.
   *
   * @param responsePredicate  Matches the list's own GET response (e.g. `/v1/deals` GET 200).
   * @param tableLocator       The list table/grid locator (e.g. `this.dealTable()`). Locators
   *                           are safe to reuse across the retry-after-reload — they always
   *                           re-query the live DOM, never go stale like an element handle.
   * @param description        Human-readable label for logs (e.g. "Deals").
   */
  protected async waitForEntityListPage(
    responsePredicate: (res: Response) => boolean,
    tableLocator: Locator,
    description: string
  ): Promise<void> {
    // WHY deadline-aware, not a flat config.timeouts.navigation everywhere
    // (2026-09-30 — real, root-caused CI failure, sandbox run 36611987924
    // (job 109552721989, shard 5/5): productsAndServices.rbac.spec.ts:20
    // ("PS6" — "restricted user should navigate to products and services
    // list") failed identically on BOTH attempts with `page.reload: Target
    // page, context or browser has been closed`. Root cause, confirmed via
    // direct log evidence, not guessed: PS6 is the ONLY test in that file
    // with no explicit `test.setTimeout()` override (every one of its 6
    // siblings calls `test.setTimeout(480000)`), leaving it on CI's default
    // `playwright.config.ts` test-level timeout of exactly 120000ms — the
    // SAME number `config.timeouts.navigation` resolves to in this exact CI
    // environment (`sandbox.yml`'s `NAVIGATION_TIMEOUT=120000`). This
    // method's own worst-case unwrapped time (initial race + a full
    // assertTableVisible + reload + a second full assertTableVisible) can
    // exceed 120s on its own — so whenever the FIRST attempt genuinely runs
    // its own close-to-full budget, the OUTER Playwright test timeout
    // (started earlier, at test-body entry) fires FIRST and tears down the
    // browser context WHILE this method is still mid-recovery — which is
    // exactly what "Target page, context or browser has been closed" during
    // the reload attempt means, and exactly why it reproduced identically
    // on the automatic retry (a deterministic budget collision, not random
    // flakiness). This is the same class of bug already fixed once before
    // in this codebase for fixtures/index.ts's `navigateAndConfirmLoggedIn()`
    // (2026-08-26) — the identical remedy is applied here: consult the
    // CURRENT test's own real remaining timeout budget via `test.info()`
    // (already imported in this file, confirmed live elsewhere — see
    // `test.skip(...)` above), cap every internal wait to what's actually
    // left, and fail FAST with a clear, attributable diagnostic instead of
    // attempting a doomed reload-and-retry that Playwright's own opaque
    // test-timeout would silently kill anyway. Deliberately does NOT
    // replace the immediate, isolated fix already applied to PS6 itself
    // (adding its own missing `test.setTimeout(480000)`, matching every
    // sibling test in the same file) — that closes THIS exact exposure
    // immediately; this closes the general RISK CLASS for every other
    // current and future caller of this shared method (Deals/Companies/
    // Contacts/Leads/Tasks/Quotations/Products & Services) that might have
    // the same gap without anyone having hit it yet.
    const testTimeoutMs = BasePage.currentTestTimeoutMs();
    // WHY 0.85, the same fraction fixtures/index.ts's own deadline-aware fix
    // uses (SETUP_DEADLINE_FRACTION) — leaves real headroom for whatever the
    // calling test does AFTER this method returns, not 100% of the test's
    // own budget consumed by list-readiness alone.
    const DEADLINE_FRACTION = 0.85;
    // WHY Date.now() here, not a true test-start timestamp (2026-09-30):
    // this Playwright version's TestInfo has no `startTime`/live-elapsed-time
    // property at all (confirmed via its own .d.ts — `duration` is
    // documented as "always zero before the test finishes," useless for a
    // live deadline) — the exact same constraint fixtures/index.ts's own
    // `navigateAndConfirmLoggedIn()` precedent already works within (it
    // anchors its own deadline the identical way: `Date.now() +
    // testInfo.timeout * SETUP_DEADLINE_FRACTION`, not a true start time).
    // Honest limitation, stated plainly: this UNDERSTATES total elapsed test
    // time by whatever ran before this method was first called (fixture
    // setup, any earlier navigation) — but this method is always called
    // early in a test (right after a "go to list" navigation), so that gap
    // is typically a few seconds against a 120s+ budget, not the dominant
    // factor. This still directly and completely closes the confirmed real
    // failure (PS6's own collision was overwhelmingly time spent INSIDE this
    // method, not before it), even though it isn't a mathematically perfect
    // deadline.
    // WHY testInfo.timeout === 0 is treated as "no deadline constraint at
    // all," not "deadline is right now": Playwright's own documented
    // convention is that a timeout of 0 means UNLIMITED — a test that
    // deliberately opts into no timeout (`test.setTimeout(0)`) must get this
    // method's original, un-capped behavior, not an artificial 0ms deadline
    // that would make every wait below fail instantly.
    const deadline = testTimeoutMs > 0 ? Date.now() + testTimeoutMs * DEADLINE_FRACTION : Infinity;
    // WHY Math.max(..., a real floor), mirroring fixtures/index.ts's
    // identical guard: Playwright's own `timeout` option treats `0` as
    // "wait forever," the opposite of what a near-zero remaining budget
    // should mean here — this floor guarantees a real, small, still-
    // meaningful wait is attempted (and can still fail fast on its own
    // terms) rather than silently becoming an unbounded wait.
    // ADR 0016 (B1): no 5 s floor — a step never waits longer than the budget that is really left (1 ms is the
    // smallest bound, because 0 would mean "wait forever"). An already spent budget fails by name, here.
    const boundedTimeout = (): number => Math.max(1, Math.min(config.timeouts.navigation, deadline - Date.now()));
    if (Number.isFinite(deadline) && deadline - Date.now() <= 0) {
      throw new Error(`${description} list: this test's own time budget is already spent before the list could be waited for`);
    }

    await this.page.waitForLoadState('domcontentloaded');
    // WHY a third racer for the app's own 429 page (2026-10-16, sandbox run
    // 38855451748 shard 3/5, companies.rbac.spec.ts:22 attempt 1 — the failure
    // screenshot and page snapshot show "Whoa! Too many requests at once!"
    // replacing the list): on that page neither the list response nor the table
    // ever arrives, so this race burned the full navigation timeout (60s), the
    // assertion below burned most of the next one, and the 120s test budget
    // (this test has no test.setTimeout) ran out while the assertion was still
    // pending — BEFORE withRateLimitRecovery() below could run, because it only
    // acts after its wrapped call fails. Detecting the page here lets the same
    // existing recovery (click the app's own Refresh) run in seconds instead.
    // Defensive hardening: the app throttling under CI load is confirmed by
    // the screenshot; why it throttled at that moment is not established.
    // Purely additive: any non-429 load behaves exactly as before (the first
    // racer to settle wins; a false match only costs one harmless Refresh).
    // Read-only, so safe for the @prodSafe callers of this shared method.
    // Measurement label (B0, ADR 0016): which racer ended the wait and after how
    // long. 'timed-out' = that racer hit its bound; the outcome handling below is
    // unchanged (every non-rate-limit result is still 'settled').
    const raceStartedAt = Date.now();
    const racerResult = (label: string, outcome: 'settled' | 'rate-limited' | 'signed-out') => ({ label, outcome, timedOut: false });
    const racerTimedOut = (label: string) => ({ label, outcome: 'settled' as const, timedOut: true });
    // ADR 0016 (session-expiry batch): a fourth racer for the app signing the user out (sandbox run 41825279669: the
    // list wait sat on the /signIn page for 2 x 120 s before the existing recovery ran). The signal is the existing one
    // (navigation to sign-in or a 401 on /v1/), only for pages that can recover (registered role); the recovery below is the existing one.
    // The signal is cancelled the moment the race settles, so it cannot become the zombie listener that this
    // method's top comment (2026-10, three concurrent recoveries) removed an earlier signal for.
    const urlBeforeRace = this.page.url();
    const signOut =
      isPageRegisteredForRecovery(this.page) && !isSignInUrl(urlBeforeRace)
        ? armSessionExpirySignal(this.page)
        : null;
    const winner = await Promise.race([
      this.page
        .waitForResponse(responsePredicate, { timeout: boundedTimeout() })
        .then(() => racerResult('list response', 'settled'))
        .catch(() => racerTimedOut('list response')),
      tableLocator
        .waitFor({ state: 'visible', timeout: boundedTimeout() })
        .then(() => racerResult('list table visible', 'settled'))
        .catch(() => racerTimedOut('list table visible')),
      this.page
        .getByText(RATE_LIMIT_PAGE_PATTERN)
        .first()
        .waitFor({ state: 'visible', timeout: boundedTimeout() })
        .then(() => racerResult('rate-limit page', 'rate-limited'))
        .catch(() => racerTimedOut('rate-limit page')),
      ...(signOut ? [signOut.promise.then(() => racerResult('signed out (navigated to sign-in)', 'signed-out'))] : []),
    ]);
    signOut?.cancel();
    const firstSignal = winner.outcome;
    logger.info(
      `${description} list ready-wait: ${winner.label}${winner.timedOut ? ' TIMED OUT' : ''} after ${Date.now() - raceStartedAt}ms`
    );
    if (firstSignal === 'signed-out') {
      logger.warn(`${description} list: the app signed out (sign-in page or 401) while the list loaded — recovering the session now`);
      await tryRecoverSessionForPage(this.page, urlBeforeRace);
    }
    if (firstSignal === 'rate-limited') {
      logger.warn(
        `${description} list showed the app's rate-limit page ("Too many requests at once") — recovering now instead of waiting out the navigation timeout`
      );
      await this.recoverRateLimitPageBounded();
    }
    // Run #274: a list page the app never rendered anything on (no list response, no table, nothing pending) used to be waited on
    // three times in a row (this race, the table assertion, the reload retry: 3 x 120 s = 372 s per test), so two shards hit the
    // 3 h limit. After one FULL wait on exactly that signature the test fails by name; every other state keeps the recovery below.
    if (winner.timedOut && firstSignal === 'settled' && Date.now() - raceStartedAt >= config.timeouts.navigation * BLANK_PAGE_MIN_WAIT_FRACTION) {
      await this.failIfAppRenderedNothing(description, tableLocator, Date.now() - raceStartedAt);
    }

    // WHY also wrapped in withRateLimitRecovery() (2026-09-29 — real CI
    // evidence, sandbox run 36573185433: FFRPS5's own "Products & Services
    // list table should be visible" failure). Direct screenshot evidence
    // (both the admin and restricted user's pages) confirmed the app's own
    // HTTP-429 "Too many requests" error page had replaced the list entirely
    // — and the raw CI log confirmed this method's EXISTING reload-and-retry
    // fallback below already fired once and still failed a second time
    // (the retry landed on the same, still-active rate limit, not a genuine
    // navigation-drift race this fallback was originally built for). Nested
    // outside withSessionExpiryRecovery so either recovery class can
    // independently catch and retry, mirroring the composition already
    // established elsewhere in this feature (FormFieldsConfigPage.open()).
    // This is a shared method (Deals/Companies/Contacts/Leads/Tasks/
    // Quotations/Products & Services all call it) — purely additive, adds
    // one more recovery layer without changing behavior for any non-429
    // failure, so every consumer benefits from the same protection.
    const assertTableVisible = (): Promise<void> =>
      this.withRateLimitRecovery(() =>
        this.withSessionExpiryRecovery(() =>
          expect(tableLocator, `${description} list table should be visible`).toBeVisible({
            timeout: boundedTimeout(),
          })
        )
      );

    try {
      await assertTableVisible();
    } catch (error) {
      // WHY fail fast here instead of always attempting the reload-and-retry
      // (2026-09-30, see this method's own top WHY comment): if too little
      // real budget remains to safely attempt BOTH a reload and another full
      // wait, doing so anyway just reproduces the exact "context closed
      // mid-recovery" symptom this fix exists to prevent — a real, honest,
      // immediately-attributable failure here is strictly more useful than a
      // confusing downstream Playwright-teardown error.
      const MIN_VIABLE_RETRY_BUDGET_MS = 15000;
      const remaining = deadline - Date.now();
      const stall = await this.describePageStall();
      if (Number.isFinite(deadline) && remaining < MIN_VIABLE_RETRY_BUDGET_MS) {
        throw new Error(
          `${description} list table not visible, and only ${Math.max(0, Math.round(remaining))}ms remains before this test's own timeout budget — too little to safely attempt a reload-and-retry (needs at least ${MIN_VIABLE_RETRY_BUDGET_MS}ms). If this test doesn't already call test.setTimeout(...), consider whether it needs one, matching this file's sibling tests. Original error: ${String(error)} ${stall}`
        );
      }
      logger.warn(
        `${description} list table not visible (possible navigation drift) — reloading and retrying once, ${Number.isFinite(deadline) ? `${Math.round(remaining)}ms` : 'unlimited'} remaining: ${String(error)} ${stall}`
      );
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      try {
        await assertTableVisible();
      } catch (retryError) {
        throw new Error(`${String(retryError)}\nAfter the reload: ${await this.describePageStall()}`);
      }
    }
  }

  /** The running test's own timeout; 0 (= no deadline constraint, as Playwright reads 0) when no test is running (offline proofs). */
  private static currentTestTimeoutMs(): number {
    try {
      return test.info().timeout;
    } catch {
      return 0;
    }
  }

  /**
   * True only for the "app rendered nothing" signature (run #274): the page finished loading, shows no list table, no skeleton and no
   * "Loading" splash, nothing on /v1/ is unanswered, no /v1/ call was answered 429 or 5xx, no /v1/ call failed except by being aborted
   * (our own navigation), and the page is not the sign-in page, the Forbidden page, the 429 page or the error-boundary page. Anything
   * else (a slow answer still coming, a transport failure a reload may fix, any page that has its own recovery) is NOT this signature.
   * Read-only; any read that fails answers false, so an unreadable page keeps the existing recovery.
   */
  protected async readAppRenderedNothing(tableLocator: Locator): Promise<{ blank: boolean; why: string }> {
    const not = (why: string): { blank: boolean; why: string } => ({ blank: false, why });
    try {
      if (isSignInUrl(this.page.url())) return not('sign-in page');
      if (await isSessionExpiryPage(this.page)) return not('Forbidden page');
      if (await isRateLimitedPage(this.page)) return not('429 page');
      if (await isAppErrorBoundaryPage(this.page)) return not('error-boundary page');
      const state = await this.page.evaluate(() => ({
        ready: document.readyState,
        skeletons: document.querySelectorAll('.react-loading-skeleton').length,
        splash: /^\s*Loading/i.test(document.body?.innerText ?? ''),
      }));
      if (state.ready !== 'complete') return not(`readyState ${state.ready}`);
      if (state.skeletons > 0 || state.splash) return not('still shows a loading state');
      if ((await tableLocator.count()) > 0) return not('the table is there');
      const api = (await this.page.requests()).filter((r) => /^\/v1\//.test(new URL(r.url()).pathname));
      if (api.some((r) => r.existingResponse() === null && r.failure() === null)) return not('a /v1/ call is still unanswered');
      if (api.some((r) => r.failure() !== null && !/ERR_ABORTED/.test(r.failure()?.errorText ?? ''))) return not('a /v1/ call failed at transport level');
      if (api.some((r) => (r.existingResponse()?.status() ?? 0) === 429 || (r.existingResponse()?.status() ?? 0) >= 500)) return not('a /v1/ call was answered 429 or 5xx');
      return { blank: true, why: 'blank' };
    } catch (error) {
      return not(`page not readable (${String(error).slice(0, 80)})`);
    }
  }

  // Throws (never returns normally) when the page matches the signature; returns for every other state. It never skips, never passes and
  // never changes what an assertion expects: the failure is the test's own, named, with the page state. Counted as an environment event.
  private async failIfAppRenderedNothing(description: string, tableLocator: Locator, waitedMs: number): Promise<void> {
    const verdict = await this.readAppRenderedNothing(tableLocator);
    if (!verdict.blank) return;
    const stall = await this.describePageStall();
    ErrorCollector.recordRecoveryEvent({ kind: 'blank-app-page', outcome: 'failed', layer: 'page', detail: `${description} list: ${new URL(this.page.url()).pathname}` });
    throw new Error(
      `${description} list: the app rendered nothing for ${waitedMs}ms — no list response, no table, no loading state, nothing pending, and no 429, Forbidden or sign-in page. ` +
        `This is the signature of an application or environment breakage (run #274), not a slow page, so the table wait and the reload retry were not repeated. ${stall}`
    );
  }

  // ─── Notes Panel Helpers (generic — the Notes card is a shared component) ──

  // QA 2026-12-07 (the notes redesign): a parent's Notes card (company, contact, lead, deal) is now a tab group
  // (`div[role="group"][aria-label="Filter notes by entity"]`, one `button.notes-chip` per tab, state in `aria-pressed`) over a list of
  // `article.note-item`. The FIRST tab is the entity's own notes (Companies / Contacts / Deals ...), the others list the notes added on
  // its meetings, tasks and call logs. The tab buttons are `disabled` until the panel has loaded; while it loads the list shows
  // `.note-skeleton__item` rows. The old `.note.card` rows and `.react-loading-skeleton` no longer exist there, so a count of
  // `.note.card` is always 0. Callers pass the own tab's name; the helper selects it explicitly (never relies on the default).
  // History: the baseline must be read from the settled card (sandbox run 38855451748, COR17: skeleton rows were counted as notes).
  // Ripple (rule 9): the only callers are NotesPage (the one notes API for specs) and LeadsPage.addNote/getNoteCount (which also reports the
  // record); specs never call this directly (check:conventions). `ownTab` is required so a caller cannot silently count another tab.
  notesPanel(ownTab: string): {
    card: Locator;
    rows: Locator;
    waitForSettled: () => Promise<void>;
    deleteFirstNote: () => Promise<void>;
  } {
    const card = this.page
      .locator('.card.note-container')
      .filter({ has: this.page.locator('h2').filter({ hasText: 'Notes' }) })
      .first();
    const rows = card.locator('article.note-item');
    const tabs = card.getByRole('group', { name: 'Filter notes by entity' });
    const ownTabButton = tabs.getByRole('button', { name: ownTab, exact: true });
    // Ready = the tab group is there, its buttons are enabled (the panel has loaded), the own tab is the selected one and no
    // skeleton rows remain. Selecting the tab is idempotent: it is clicked only when it is not already pressed.
    const waitForSettled = (): Promise<void> =>
      this.withSessionExpiryRecovery(async () => {
        // NT3 (run #272): the panel's own calls took 13-15 s on a loaded backend, so these waits stretch like the skeleton wait below
        await this.waitWhileCallsInFlight(
          (timeoutMs) => expect(tabs, `Notes panel should show its tabs (own tab "${ownTab}")`).toBeVisible({ timeout: timeoutMs }),
          `Notes panel should show its tabs (own tab "${ownTab}")`,
          { inFlight: BasePage.NOTES_PANEL_CALLS }
        );
        await this.waitWhileCallsInFlight(
          (timeoutMs) =>
            expect(card.locator('.notes-chip:disabled'), 'Notes panel tabs should be enabled (the panel has finished loading)').toHaveCount(0, { timeout: timeoutMs }),
          'Notes panel tabs should be enabled (the panel has finished loading)',
          { inFlight: BasePage.NOTES_PANEL_CALLS }
        );
        if ((await ownTabButton.getAttribute('aria-pressed', { timeout: config.timeouts.expect })) !== 'true') {
          await ownTabButton.click({ timeout: config.timeouts.expect });
        }
        await expect(ownTabButton, `The Notes tab "${ownTab}" should be the selected one`).toHaveAttribute('aria-pressed', 'true', {
          timeout: config.timeouts.expect,
        });
        await this.waitForListLoaded(
          card.locator('.note-skeleton__item'),
          'Notes panel should finish loading (no skeleton placeholder rows) before its note count is read',
          { inFlight: BasePage.NOTES_PANEL_CALLS }
        );
      });
    // Deletes the first listed note through the row's own trash button and its inline "Delete this note?" prompt.
    const deleteFirstNote = async (): Promise<void> => {
      const row = rows.first();
      await this.click(row.locator('button.note-item__delete'), 'note delete button');
      const confirm = row.locator('.note-item__confirm');
      await this.withSessionExpiryRecovery(() => expect(confirm, 'The delete prompt should open on the note').toBeVisible({ timeout: config.timeouts.expect }));
      await this.click(confirm.locator('button.note-item__confirm-button--delete'), 'note delete confirmation');
    };
    return { card, rows, waitForSettled, deleteFirstNote };
  }

  // B6: one Notes-panel add for Contacts, Companies and Deals (was three copies, Deals' without a baseline: any
  // existing note row passed). The caller opens the Notes panel (`clickRightPanelIcon` is per module). Baseline
  // from the settled Notes card on the entity's own tab, add, then that tab must hold exactly one more note; the Add
  // button is scoped to the Notes card. Leads keeps its own `addNote()` (it also reports the record).
  protected async addNoteInOpenPanel(noteText: string, ownTab: string): Promise<void> {
    logger.info(`Adding note from the detail panel (tab "${ownTab}"): "${noteText}"`);
    const { card, rows, waitForSettled } = this.notesPanel(ownTab);
    await waitForSettled();
    const baseline = await rows.count();
    // WHY: Click textarea first to activate CKEditor initialisation
    await this.click(card.locator('textarea.notes-textarea'), 'notes textarea');
    const editor = card.getByRole('textbox', { name: 'Rich Text Editor, main' });
    await editor.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await editor.fill(noteText, { timeout: config.timeouts.expect });
    await this.click(card.getByText('Add', { exact: true }), 'add note');
    await this.withSessionExpiryRecovery(() =>
      expect(rows, 'Note count after adding').toHaveCount(baseline + 1, { timeout: config.timeouts.navigation })
    );
    logger.success(`Note added: "${noteText}"`);
  }

  // ─── Assertion Helpers ────────────────────────────────────

  async assertVisible(locator: Locator, description = 'element', timeout = 30000): Promise<void> {
    logger.info(`Asserting visible: ${description}`);
    await this.withSessionExpiryRecovery(() => expect(locator).toBeVisible({ timeout }));
  }

  async assertText(locator: Locator, expectedText: string): Promise<void> {
    logger.info(`Asserting text: ${expectedText}`);
    await this.withSessionExpiryRecovery(() => expect(locator).toHaveText(expectedText));
  }

  async assertUrl(expectedUrl: string | RegExp): Promise<void> {
    logger.info(`Asserting URL: ${expectedUrl}`);
    const urlBeforeAssertion = this.page.url();
    try {
      await expect(this.page).toHaveURL(expectedUrl);
    } catch (error) {
      // WHY: mid-test session recovery — same gap class as click()'s own
      // recovery (2026-07-09), found live in a full-suite stage run
      // (2026-07-23): call-logs.rbac.spec.ts:337 hit a session expiry,
      // recovered once via navigateTo()'s own recovery, successfully
      // reloaded the target list page (confirmed by the page object's own
      // readiness checks passing) — then expired AGAIN within THIS
      // assertion's 10s poll window. assertUrl() is a bare `expect()` with
      // no recovery wiring at all, unlike click()/fill()/navigateTo(), so a
      // second, later expiry here had nothing to catch it. Same guard as
      // click(): gated strictly on actually being on signIn right now (never
      // "any failure"), so a genuine URL-assertion failure (wrong page,
      // wrong entity) still fails immediately, unretried.
      if (!isPageRegisteredForRecovery(this.page) || !(await isSessionExpiryPage(this.page))) {
        throw error;
      }
      logger.warn(
        `assertUrl(${expectedUrl}) failed while on a signIn/login or Forbidden page — attempting one-time session recovery`
      );
      await tryRecoverSessionForPage(this.page, urlBeforeAssertion);
      await expect(this.page).toHaveURL(expectedUrl);
    }
  }

  // WHY these three live here (2026-12-08, live findings): every list module has a row menu and a bulk bar, and each was asserted by hand
  // or not at all (Deals and Companies had no check; their toggle is a bare `button.btn.dropdown-toggle`, Leads and Contacts wrap it in
  // `.text-format-dd`, so the toggle is passed in by the module's page object). One exact, ordered comparison, used by the UI and the RBAC
  // specs of every module, means a new, removed or reordered action fails by name instead of going unnoticed.
  async readRowMenuItems(row: Locator, toggle: Locator, description: string): Promise<string[]> {
    await this.withSessionExpiryRecovery(() => expect(row, `${description}: the row`).toBeVisible({ timeout: config.timeouts.navigation }));
    await row.hover();
    await this.click(toggle, `${description} menu toggle`);
    const items = this.page.locator('.dropdown-menu.show .dropdown-item');
    await expect(items.first(), `${description}: the menu items`).toBeVisible({ timeout: config.timeouts.expect });
    const options = (await items.allTextContents()).map((text) => text.trim()).filter(Boolean);
    await this.page.keyboard.press('Escape');
    return options;
  }

  async assertRowMenuExact(row: Locator, toggle: Locator, expected: string[], description: string): Promise<void> {
    logger.info(`Asserting ${description} menu equals: ${expected.join(', ')}`);
    const actual = await this.readRowMenuItems(row, toggle, description);
    expect(actual, `${description} menu items`).toEqual(expected);
    logger.success(`${description} menu matches`);
  }

  // WHY (sandbox 6f13e59, Leads bulk bar): the bar read "Email, Update, Whatsapp, Export, Delete" for 10 s on both attempts, which is exactly the
  // Deals bar. When a bar or menu assertion fails, the first question is which page it was read on, so the failure names the path and the
  // heading(s). Reading them changes no behaviour: no wait, no retry, no recovery.
  protected async describeCurrentPage(): Promise<{ path: string; heading: string }> {
    const path = new URL(this.page.url()).pathname;
    const heading = await this.page
      .locator('h1')
      .allInnerTexts()
      .then((texts) => texts.map((text) => text.trim()).filter((text) => text && text !== 'Kylas').join(' | '))
      .catch(() => 'heading not readable');
    return { path, heading };
  }

  async assertBulkBarExact(bar: Locator, expected: string[], description: string): Promise<void> {
    logger.info(`Asserting ${description} equals: ${expected.join(', ')}`);
    try {
      // WHY visible first: a bar that is absent or hidden reads as no buttons, which would satisfy an empty expectation
      await this.withSessionExpiryRecovery(() => expect(bar, `${description}: the bar`).toBeVisible({ timeout: config.timeouts.expect }));
      await this.withSessionExpiryRecovery(() =>
        expect
          .poll(async () => (await bar.locator('button').allInnerTexts()).map((text) => text.trim()), {
            timeout: config.timeouts.expect,
            message: description,
          })
          .toEqual(expected)
      );
    } catch (error) {
      const original = error instanceof Error ? error : new Error(String(error));
      const where = await this.describeCurrentPage().catch(() => ({ path: 'unknown', heading: 'unknown' }));
      throw new Error(`${original.message}\n  ${description} were read on ${where.path}, heading "${where.heading}"`, { cause: original });
    }
  }

  // WHY a click at the checkbox's own position (staging 2026-12-08, Tasks and Companies): the visible box is a 15 x 15 pseudo-element at the
  // top-left of its `.custom-control` wrapper, so the wrapper's centre misses it and a plain `check()` is not what a user does. The bar
  // exists only while a row is ticked: tick, read the bar, untick again (nothing on the bar is clicked).
  async assertBulkBarForRow(control: Locator, checkbox: Locator, bar: Locator, expected: string[], description: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(control, `${description}: the row checkbox`).toBeVisible({ timeout: config.timeouts.expect }));
    await control.click({ position: { x: 7, y: 7 }, timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() => expect(checkbox, `${description}: the row should be ticked`).toBeChecked({ timeout: config.timeouts.expect }));
    await this.assertBulkBarExact(bar, expected, description);
    await control.click({ position: { x: 7, y: 7 }, timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() => expect(checkbox, `${description}: the row should be unticked`).not.toBeChecked({ timeout: config.timeouts.expect }));
  }

  // Companies, Contacts and Deals share one list structure (staging 2026-12-08): a react-table `.rt-tr` per record holds its `#check_<id>`
  // and one bare `button.btn.dropdown-toggle` (the `.quick-filter-trigger` buttons beside the cells carry the same classes and are excluded).
  // The caller finds the record first (fresh list + search); this checks its row menu, then the bulk bar with the row ticked.
  async assertListRowMenuAndBulkBar(recordId: number | string, rowMenu: string[], bulkBar: string[], description: string): Promise<void> {
    const row = this.page.locator('.rt-tbody .rt-tr').filter({ has: this.page.locator(`#check_${recordId}`) }).first();
    await this.withSessionExpiryRecovery(() => expect(row, `${description}: the list row`).toBeVisible({ timeout: config.timeouts.expect }));
    await this.assertRowMenuExact(row, row.locator('button.btn.dropdown-toggle:not(.quick-filter-trigger)'), rowMenu, `${description} row`);
    await this.assertBulkBarForRow(
      row.locator('.custom-control').first(),
      row.locator(`#check_${recordId}`),
      this.page.locator('.bulk-actions').first(),
      bulkBar,
      `${description} bulk action bar buttons`
    );
  }

  // ─── Utility ──────────────────────────────────────────────

  async takeScreenshot(name: string): Promise<void> {
    logger.info(`Taking screenshot: ${name}`);
    await this.page.screenshot({
      path: `test-results/screenshots/${name}.png`,
      fullPage: true,
    });
  }

  async isVisible(locator: Locator): Promise<boolean> {
    return await locator.isVisible();
  }

  async getText(locator: Locator): Promise<string> {
    await locator.waitFor({ state: 'visible' });
    return (await locator.textContent()) || '';
  }
  // `confirmedSave` (B6, KI-64): the save's own answer, already awaited by the caller (saveAndAwait). With it the
  // outcome is known, so a non-2xx fails by name and the 1.5 s grace is skipped (nothing is left to wait for).
  // Without it the grace stays: no sleep-free signal separates "no error" from "toast not rendered yet".
  async assertNoFormErrors(context = 'form', confirmedSave?: Response): Promise<void> {
    logger.info(`Checking for validation errors in ${context}`);

    if (confirmedSave) {
      if (!confirmedSave.ok()) {
        throw new Error(`Save in ${context} was not accepted: ${await this.describeMatchedResponse(confirmedSave)}`);
      }
      await this.failOnVisibleFormErrors(context);
      return;
    }

    // WHY: Wait briefly for any error messages to appear after save action
    await this.page.waitForTimeout(1500);

    await this.failOnVisibleFormErrors(context);
  }

  // The error read shared by both assertNoFormErrors paths (with and without a confirmed save response).
  private async failOnVisibleFormErrors(context: string): Promise<void> {
    // Field level errors
    const fieldErrors = await this.page
      .locator('input.is-invalid, select.is-invalid, textarea.is-invalid')
      .evaluateAll((els: (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[]) =>
        els.map((el) => el.name || el.id || 'unknown')
      );

    // Inline validation messages
    const inlineErrors = await this.page
      .locator('.invalid-feedback:visible, .error-message:visible, .alert-danger:visible')
      .allTextContents();

    // Toast/notification errors
    const toastErrors = await this.page
      .locator(
        '.toast, .toast-error, .toast-danger, .notification-error, [class*="toast"][class*="error"], [class*="alert"][class*="error"], .Toastify__toast--error, .swal2-error'
      )
      .allTextContents();

    // Any visible error containers — use specific selectors to avoid false positives
    // WHY: [class*="error"] is too broad — matches React Select is-invalid__ classes
    // which contain currency values (INR). Use only known error container classes.
    const errorContainers = await this.page
      .locator(
        '.error-container:visible, .form-error:visible, .field-error:visible, .alert.alert-danger:visible'
      )
      .allTextContents();

    const allErrors = [...inlineErrors, ...toastErrors, ...errorContainers]
      .map((e) => e.trim())
      .filter((e) => e.length > 0);

    if (allErrors.length > 0 || fieldErrors.length > 0) {
      // WHY the backend line first: a rejected write (e.g. PUT /v1/products/{id}
      // -> 500 00903002) otherwise reads as a form problem. Same failure, same
      // text after it — see failedWriteTracker.ts.
      const backendWrite = recentFailedWrite(this.page);
      throw new Error(
        (backendWrite ? `Backend rejected the save: ${backendWrite}\n` : '') +
          `Validation errors found in ${context}:\n` +
          `Fields with errors: ${fieldErrors.join(', ')}\n` +
          `Error messages: ${allErrors.join(' | ')}`
      );
    }

    logger.success(`No validation errors found in ${context}`);
  }

  async assertFormErrorToast(expectedMessageSubstring: string, context = 'form'): Promise<void> {
    logger.info(`Asserting error toast in ${context}: "${expectedMessageSubstring}"`);
    const toast = this.page
      .locator('.toastr.rrt-error .rrt-middle-container, .rrt-middle-container')
      .filter({ hasText: expectedMessageSubstring });
    await this.withSessionExpiryRecovery(() =>
      expect(
        toast.first(),
        `Expected an error toast containing "${expectedMessageSubstring}" in ${context}, but it never appeared`
      ).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(`Error toast confirmed in ${context}: "${expectedMessageSubstring}"`);
  }

  // ─── Custom Field Helpers (generic — reusable across entities/modules) ────
  // WHY: Kylas custom fields currently exist only on specific entities in
  // specific environments (e.g. these 9 Lead custom fields, QA-only as of
  // 2026-07-08) and are expected to be added to more entities/environments
  // later with identical names/types. Every method below checks DOM presence
  // first and skips gracefully — with a clear log explaining why — when a
  // field is absent, so the exact same call site starts working the moment
  // the field is added elsewhere, with zero code changes required.
  //
  // Methods are parameterized by the raw Kylas field name (e.g. "TextField")
  // rather than typed to any one entity, so Contacts/Companies/Deals can
  // reuse them unchanged when they get their own custom fields later.

  // 'legacy' = `_input_customFieldValues.cf<Name>` (Lead/Deal/Contact/Company/
  // Quotation/Task's detailed form). 'plain' = `_input_cf<Name>` (Meeting,
  // Call Log). See customFieldSuffix()'s own comment for why this is an
  // opt-in parameter rather than an unconditional dual-match.

  // WHY two suffix conventions, not one (2026-07-29 child-entity investigation):
  // Lead/Deal/Contact/Company, Quotations, and Task's detailed form all use
  // `_input_customFieldValues.cf<Name>` ("legacy" below), but Meetings and
  // Call Logs were confirmed live to use the shorter `_input_cf<Name>`
  // ("plain") — no "customFieldValues." segment.
  //
  // WHY an opt-in parameter defaulting to "legacy", not an unconditional
  // dual-match: an unconditional match (an earlier version of this change)
  // is provably safe in effect — it only adds match alternatives, never
  // removes the existing one — but it means every existing Lead/Deal/
  // Contact/Company call site would silently take a DIFFERENT code path
  // than before (matching two selectors instead of one), even though the
  // result happens to be identical today. Explicit approval was required
  // before landing that: existing call sites must take the exact same code
  // path, byte for byte, as before this entire child-entity effort started.
  // Defaulting the parameter to 'legacy' guarantees that — every call site
  // in this codebase that doesn't pass 'plain' explicitly (i.e. every
  // Lead/Deal/Contact/Company/Quotation/Task call today) resolves to
  // EXACTLY the single-suffix locator that existed before this parameter
  // was added. Only Meeting's (and later Call Log's) own new calls pass
  // 'plain' explicitly.
  private customFieldSuffix(fieldName: string, suffixStyle: CustomFieldSuffixStyle): string {
    return suffixStyle === 'plain'
      ? `_input_cf${fieldName}`
      : `_input_customFieldValues.cf${fieldName}`;
  }

  // WHY 'protected', not 'private' (2026-09-23, Products & Services rollout
  // of the Form Field Limit feature): Products & Services has no detail
  // page at all (edit doubles as the only per-record view, confirmed live —
  // see ProductsAndServicesPage's own class-level comment), so verifying a
  // custom field's persisted value after save must read it back from the
  // still-open EDIT FORM's own input, not a rendered detail-page display
  // the way assertCustomFieldOnDetail() does for every other module. No
  // other module needs this — every other entity has a real detail page.
  // Widening access (never narrowing, never changing behavior) is the
  // minimal, purely-additive way to let ProductsAndServicesPage reuse this
  // exact same suffix-matching locator logic rather than duplicating it —
  // per CLAUDE.md rule 1 ("build once, generically, in BasePage"). Zero
  // impact on any existing caller: every current use of this method is
  // still `this.customFieldInputLocator(...)` from inside BasePage itself
  // or a subclass, unchanged.
  protected customFieldInputLocator(
    fieldName: string,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Locator {
    // WHY: matches by suffix, not the full id — the numeric prefix Kylas
    // generates (e.g. "7_11_input_...") was confirmed live (2026-07-08) to be
    // a static per-render wrapper index, not something that varies by field,
    // pipeline, or context. Matching on the suffix alone is exactly as
    // reliable today and removes any dependency on that prefix ever staying
    // the same, at no extra cost.
    //
    // WHY scoped to input/textarea: confirmed live (2026-07-08) — react-dates
    // renders an accessibility <p id="DateInput__screen-reader-message-<the
    // input's own id>"> alongside a Date/DateTimePicker field, which (being
    // built by prefixing the real input's id) ALSO ends with this same
    // suffix and breaks strict-mode uniqueness. Every one of the 9 field
    // types is either an <input> or a <textarea> (ParagraphText) — excluding
    // every other tag removes this collision without narrowing which real
    // fields can match.
    const suffix = this.customFieldSuffix(fieldName, suffixStyle);
    return this.page.locator(`input[id$="${suffix}"], textarea[id$="${suffix}"]`);
  }

  protected async isCustomFieldPresent(
    fieldName: string,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<boolean> {
    return (await this.customFieldInputLocator(fieldName, suffixStyle).count()) > 0;
  }

  // WHY: PART C (2026-07-15) — a DEDICATED-TEST-level skip mechanism, built
  // for the first time here (not a retrofit of an existing thing — only the
  // per-field, silently-graceful isCustomFieldPresent() above existed
  // before, already reused automatically by every generic fill method).
  // A dedicated custom-field test's own detail-page assertion
  // (assertLeadCustomFieldsOnDetail()/assertContactCustomFieldsOnDetail())
  // intentionally THROWS rather than skips when a field is missing — a
  // silent skip there would hide the fact that verification never ran, for
  // methods whose only callers are the handful of dedicated tests that
  // always expect these fields to exist. This method is the counterpart at
  // the OUTER, whole-test level: called once, right after the relevant
  // create/edit form is open (custom-field inputs don't exist in the DOM
  // before then), it checks whether ANY of the module's fields are present
  // at all, and skips the entire test with a clear reason if none are —
  // rather than letting the test proceed only to fail loudly and
  // confusingly at the assertion step on an environment (e.g. Stage/Prod
  // today) that simply doesn't have these fields yet.
  protected async skipDedicatedCustomFieldTestIfAbsent(
    fieldNames: string[],
    moduleName: string,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<void> {
    const presence = await Promise.all(
      fieldNames.map((name) => this.isCustomFieldPresent(name, suffixStyle))
    );
    const anyPresent = presence.some(Boolean);
    test.skip(
      !anyPresent,
      `No ${moduleName} custom fields present in this environment — skipping dedicated custom-field test`
    );
  }

  private logCustomFieldSkipped(description: string, fieldName: string, action: string): void {
    logger.info(
      `Custom field "${description}" (cf${fieldName}) not found in this environment — skipping ${action}. ` +
        'This field is expected to exist on QA today and on Stage/Prod later with an identical name; ' +
        'no code change will be required when it is added there.'
    );
  }

  // WHY: TextField, ParagraphText, Number (as a string), and UrlField all
  // render as a plain <input>/<textarea> and are filled identically via
  // Playwright's fill() — one parameterized method instead of four
  // near-duplicates. Callers convert non-string values (e.g. Number) to a
  // string before calling.
  async fillTextLikeCustomField(
    fieldName: string,
    value: string,
    description = fieldName,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<void> {
    if (!(await this.isCustomFieldPresent(fieldName, suffixStyle))) {
      this.logCustomFieldSkipped(description, fieldName, 'fill');
      return;
    }
    await this.fill(
      this.customFieldInputLocator(fieldName, suffixStyle),
      value,
      `custom field: ${description}`
    );
  }

  // WHY this exists (real, confirmed live bug, 2026-09-21 — found via a
  // FormFields feature test, FFL18, that reproduced 3/3 in TRUE isolation,
  // --workers=1, zero other load, ruling out backend flakiness): a caller
  // that has just revealed the custom-field section via
  // disableRequiredFieldsToggle() can hit that method's "already disabled,
  // skip click" fast path (its state persists across sessions — confirmed
  // live 2026-07-08) — which, unlike its own "click to disable" path,
  // provides NO settling wait at all before returning. A caller that
  // immediately calls fillTextLikeCustomField()/isCustomFieldPresent()
  // right after can catch the custom-field section before it has genuinely
  // finished rendering — the field then gets silently treated as "absent
  // in this environment" (that method's own correct, by-design
  // environment-safety contract for a GENUINELY missing field), when it is
  // actually just not rendered YET. Confirmed via direct log evidence:
  // "Custom field "Number" (cfNumber) not found in this environment —
  // skipping fill" on a test where the field is known to exist and had
  // been successfully filled moments earlier by an adjacent test in the
  // same suite. This method gives a bounded, best-effort settling wait —
  // NOT a hard requirement, since the field might be genuinely absent in
  // some environment — the existing presence-checked fill/assert methods
  // still make the authoritative absent-vs-present call afterward; this
  // only removes the specific "checked before render completed" false
  // negative. Deliberately scoped as a new, additive method rather than
  // modifying disableRequiredFieldsToggle() itself, which is duplicated
  // per-module (Leads/Companies/Contacts each own a private copy) and used
  // by every existing test in those modules — changing its own timing
  // behavior would be a much higher-blast-radius change than adding one
  // new, opt-in wait a caller can choose to use.
  async waitForCustomFieldToSettle(
    fieldName: string,
    suffixStyle: CustomFieldSuffixStyle = 'legacy',
    timeoutMs = 5000
  ): Promise<void> {
    await this.customFieldInputLocator(fieldName, suffixStyle)
      .first()
      .waitFor({ state: 'attached', timeout: timeoutMs })
      .catch(() => {
        /* genuinely absent, or still not rendered after this bounded
           wait — either way, the caller's own presence-checked method
           (e.g. fillTextLikeCustomField()) makes the final determination,
           not this best-effort settle. */
      });
  }

  async setCheckboxCustomField(
    fieldName: string,
    checked: boolean,
    description = fieldName,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<void> {
    if (!(await this.isCustomFieldPresent(fieldName, suffixStyle))) {
      this.logCustomFieldSkipped(description, fieldName, 'checkbox toggle');
      return;
    }
    const checkbox = this.customFieldInputLocator(fieldName, suffixStyle);
    const isChecked = await checkbox.isChecked().catch(() => false);
    if (isChecked !== checked) {
      await this.click(checkbox, `custom field checkbox: ${description}`);
    }
  }

  // WHY one shared react-select open/pick helper (2026-11-02, sandbox rerun: leads.spec "add a pipeline"
  // waited 10 s for `div[class$="-menu"]… div[class$="-option"]` and never saw an option): pickers opened
  // the menu with one click and one fixed wait. Live DOM (QA and staging): an option is
  // `is-invalid__option is-invalid__option--is-focused css-<hash>-option`, menus are `is-invalid__menu` or
  // `css-<hash>-menu`; there are no ARIA roles or aria-expanded in this react-select version, so the open
  // state is read from the menu element itself. Both families are matched here in one place.
  protected reactSelectOpenOptions(): Locator {
    return this.page.locator(
      '.is-invalid__menu .is-invalid__option, div[class$="-menu"]:not(.dropdown-menu) div[class$="-option"]'
    );
  }

  private reactSelectOpenMenu(): Locator {
    return this.page.locator('.is-invalid__menu, div[class$="-menu"]:not(.dropdown-menu)');
  }

  // Opens the select and waits for its options. If nothing appears and NO menu is open, the click did not
  // register (the React "click lands, nothing happens" race), so click again; if a menu IS open but still
  // empty it is loading, so only wait (a second click would close it). Bounded; fails loudly.
  protected async openReactSelectAndWaitForOptions(
    control: Locator,
    description: string,
    failureDetail?: () => string,
    nothingInFlight?: () => boolean
  ): Promise<Locator> {
    const options = this.reactSelectOpenOptions();
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if ((await this.reactSelectOpenMenu().count()) === 0) {
        await this.click(control, `react-select control: ${description} (open ${attempt}/${maxAttempts})`);
      }
      try {
        await options.first().waitFor({ state: 'visible', timeout: config.timeouts.expect });
        return options;
      } catch (error) {
        if (attempt === maxAttempts) {
          throw new Error(
            `${description}: react-select showed no options after ${maxAttempts} open attempts ` +
              `(menu open: ${(await this.reactSelectOpenMenu().count()) > 0}): ${String(error)}` +
              (failureDetail ? `\n[requests during the open] ${failureDetail()}` : '')
          );
        }
        logger.warn(`${description}: no react-select options yet (attempt ${attempt}/${maxAttempts})`);
        // WHY (sandbox build #240, leads.rbac:398, Products or Services: "menu open: true" on all 3 attempts and "0 request(s) seen"): a menu that is
        // open and empty is normally LOADING, so only waiting is right (a second click would close it). With no request in flight there is nothing to
        // wait for: the option lookup was never started (the menu opened before its loader was bound), so waiting 3 x 10 s cannot help. Only a caller that
        // watches the requests passes `nothingInFlight`; then the open, empty, idle menu is closed with Escape and opened again, which starts a fresh
        // load. Hardened, root cause not confirmed (no trace): other callers keep the wait-only behaviour.
        if (nothingInFlight?.() && (await this.reactSelectOpenMenu().count()) > 0) {
          await this.page.keyboard.press('Escape');
        }
      }
    }
    throw new Error(`${description}: react-select did not open`);
  }

  // Opens a toggle-driven menu (Bootstrap dropdown, Assigned To, due-date options) and waits for one item of it.
  // `openBy: 'hover'` (KI-70, root cause found in the app bundle 2026-11-19): the quick-task Assigned To, due-date and
  // Priority buttons open on `onMouseEnter`, and Assigned To's lookup field has `autoFocus` and an `onBlur` that closes it.
  // Playwright's click moves the pointer (menu renders, input focused) and then presses the mouse: the button takes
  // focus, the input blurs, the menu closes, and a second click cannot reopen it (no new mouseenter). Those toggles are
  // hovered, never clicked; a retry parks the pointer away and hovers again. Bootstrap dropdowns (Tasks Add) are
  // click-driven (`data-toggle="dropdown"`) and keep the default.
  // HARDENING, ROOT CAUSE NOT CONFIRMED for click-opened toggles (KI-70, 2026-11-18): the click lands and the menu never shows. Seen in full
  // Companies runs (CO10, COR9), in sandbox 44258530411 (deals.rbac:574, Assigned To: lookup 200, the menu was probably
  // rendered and removed within one poll, focus back on the button) and on the Tasks Add dropdown (tasks.rbac:273,
  // "Detailed Task" option never visible). Shape (ADR 0014 section 4): click only when NO menu is open (a click on an
  // open toggle closes it), wait for the item, bounded, at most 2 attempts, fail by name. The re-click behaviour is
  // unchanged on purpose until the diagnostics below say what removes the menu.
  // Diagnostics, failure only (nothing is logged on success): an ordered event buffer is kept silently in the page
  // (`menuSelector` added/removed, focusin/focusout with relatedTarget) and in Node (clicks, `lookupUrlPart`
  // request/response), and both are read into the error. The page and Node clocks start within a few ms of each other.
  protected async openMenuAndWaitForItem(
    toggle: Locator,
    menuSelector: string,
    item: Locator,
    description: string,
    options: { lookupUrlPart?: string; openBy?: 'click' | 'hover' } = {}
  ): Promise<void> {
    const maxAttempts = 2;
    const openBy = options.openBy ?? 'click';
    const menu = this.page.locator(menuSelector);
    const t0 = Date.now();
    const nodeEvents: string[] = [];
    const at = (): string => `+${Date.now() - t0}ms`;
    const onRequest = (r: Request): void => {
      if (options.lookupUrlPart && r.url().includes(options.lookupUrlPart)) nodeEvents.push(`${at()} lookup request`);
    };
    const onResponse = (r: Response): void => {
      if (options.lookupUrlPart && r.url().includes(options.lookupUrlPart)) {
        nodeEvents.push(`${at()} lookup response ${r.status()}`);
      }
    };
    this.page.on('request', onRequest);
    this.page.on('response', onResponse);
    const stopPageBuffer = async (): Promise<void> => {
      await this.page.evaluate(() => (window as unknown as { __omwStop?: () => void }).__omwStop?.()).catch(() => undefined);
    };
    try {
      await this.page
        .evaluate((selector: string) => {
          const w = window as unknown as { __omwStop?: () => void; __omwEvents?: string[] };
          w.__omwStop?.();
          const events: string[] = [];
          w.__omwEvents = events;
          const start = Date.now();
          const push = (text: string): void => {
            if (events.length < 80) events.push(`+${Date.now() - start}ms ${text}`);
          };
          const hits = (n: Node): boolean => n instanceof Element && (n.matches(selector) || !!n.querySelector(selector));
          const describe = (n: EventTarget | null): string =>
            n instanceof Element ? `${n.tagName}.${String(n.className).slice(0, 40)}` : 'null';
          const observer = new MutationObserver((records) => {
            for (const record of records) {
              record.addedNodes.forEach((n) => hits(n) && push('menu ADDED'));
              record.removedNodes.forEach((n) => hits(n) && push(`menu REMOVED (active=${describe(document.activeElement)})`));
            }
          });
          observer.observe(document.documentElement, { childList: true, subtree: true });
          const onFocusIn = (e: FocusEvent): void => push(`focusin ${describe(e.target)} from ${describe(e.relatedTarget)}`);
          const onFocusOut = (e: FocusEvent): void => push(`focusout ${describe(e.target)} to ${describe(e.relatedTarget)}`);
          document.addEventListener('focusin', onFocusIn, true);
          document.addEventListener('focusout', onFocusOut, true);
          w.__omwStop = () => {
            observer.disconnect();
            document.removeEventListener('focusin', onFocusIn, true);
            document.removeEventListener('focusout', onFocusOut, true);
          };
        }, menuSelector)
        .catch(() => undefined);
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if ((await menu.count()) === 0) {
          if (openBy === 'hover') {
            // The pointer is parked at the corner first, so the move onto the toggle is always a fresh mouseenter
            // (a second hover with the pointer already on the toggle fires nothing).
            nodeEvents.push(`${at()} hover ${attempt}/${maxAttempts}`);
            logger.info(`Hovering: ${description}: open toggle (${attempt}/${maxAttempts})`);
            await this.page.mouse.move(0, 0);
            await toggle.hover({ timeout: config.timeouts.expect });
          } else {
            nodeEvents.push(`${at()} click ${attempt}/${maxAttempts}`);
            await this.click(toggle, `${description}: open toggle (${attempt}/${maxAttempts})`);
          }
        }
        try {
          await this.withSessionExpiryRecovery(() =>
            expect(item, `${description} should appear`).toBeVisible({ timeout: config.timeouts.expect })
          );
          return;
        } catch (error) {
          if (attempt === maxAttempts) {
            throw new Error(`${String(error)}\n${await this.describeMenuFailure(toggle, menu, nodeEvents)}`);
          }
          logger.warn(
            `${description}: not visible yet (attempt ${attempt}/${maxAttempts}), menu open: ${(await menu.count()) > 0}`
          );
        }
      }
    } finally {
      this.page.off('request', onRequest);
      this.page.off('response', onResponse);
      await stopPageBuffer();
    }
  }

  private async describeMenuFailure(toggle: Locator, menu: Locator, nodeEvents: string[]): Promise<string> {
    const snapshot = await toggle
      .evaluate(
        (el) => {
          const rect = el.getBoundingClientRect();
          const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const active = document.activeElement;
          const name = (n: Element | null): string => (n ? `${n.tagName}.${String(n.className).slice(0, 40)}` : 'null');
          return {
            activeElement: name(active),
            coveringElement: name(top),
            toggleReceivesClicks: !!top && (el === top || el.contains(top)),
            documentHasFocus: document.hasFocus(),
            pageEvents: (window as unknown as { __omwEvents?: string[] }).__omwEvents ?? [],
          };
        },
        undefined,
        { timeout: 2000 }
      )
      .catch((e: unknown) => ({ error: String(e).slice(0, 100) }));
    return (
      `Menu diagnostics (KI-70, hardening, root cause not confirmed): ${JSON.stringify(snapshot)}; ` +
      `menu element now present: ${(await menu.count()) > 0}; node events: ${nodeEvents.length ? nodeEvents.join(', ') : 'none'}`
    );
  }

  // Picks the option whose whole text is `name`, then clicks it.
  protected async selectReactSelectOptionByName(control: Locator, name: string, description: string): Promise<void> {
    const options = await this.openReactSelectAndWaitForOptions(control, description);
    const option = options.filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(name)}\\s*$`) }).first();
    await option.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(option, `${description} option: ${name}`);
  }

  // WHY: shared by any single-select react-select control, custom field or
  // standard field alike — selectPicklistCustomField() below is a thin,
  // presence-checked wrapper for custom fields; standard fields that are
  // always present (e.g. Lead's Campaign/Source) call this directly with
  // their own control locator instead of duplicating the open/read/click
  // sequence. Returns the value actually selected — never hardcode which
  // option exists, always read the live menu.
  protected async selectRandomFromSingleReactSelect(
    control: Locator,
    description: string
  ): Promise<string> {
    const options = await this.openReactSelectAndWaitForOptions(control, description);
    const optionTexts = (await options.allInnerTexts()).map((t) => t.trim());
    if (optionTexts.length === 0) {
      throw new Error(
        `${description}: react-select opened but has zero live options — cannot select a value`
      );
    }
    const randomIndex = Math.floor(Math.random() * optionTexts.length);
    const selectedValue = optionTexts[randomIndex];
    await options.nth(randomIndex).click();
    await this.ensureReactSelectMenuClosed(description, control);
    logger.success(`${description} set to: ${selectedValue}`);
    return selectedValue;
  }

  // WHY: for async-search react-select lookups where options are NOT
  // available immediately on click but only after typing against a live
  // backend search — confirmed live (2026-07-16) Contact's Company field
  // requires 3+ typed characters before returning real results ("Type
  // atleast 3 characters..." shown below that threshold). Selects a
  // genuinely random option from whatever the CURRENT session's live search
  // actually returns, same "never hardcode which option exists" reasoning as
  // selectRandomFromSingleReactSelect above — this is also what makes
  // admin-vs-restricted-user selection correctly role-scoped with no
  // explicit role branching: each role's own live search naturally returns
  // only what that role can see, confirmed live to genuinely differ between
  // roles for the identical search term.
  // WHY: exact-match anchor for selecting among live-search/lookup options by
  // name — shared with DealsPage's own selectFirstOptionFromDropdown(),
  // which had a private, duplicated copy of this exact same regex-escape
  // logic before this method also needed it. Moved here rather than left
  // duplicated, per "no duplicated logic" — DealsPage now delegates to this.
  protected escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // WHY this exists (2026-08-11, found via a real test failure): a Products
  // & Services test hand-rolled `page.request.get(buildApiUrl(...))` to
  // verify persisted data — this app has NO cookie-based session at all
  // (confirmed repeatedly elsewhere in this codebase), so Playwright's
  // `APIRequestContext` (which only carries browser-context cookies) never
  // attaches the required `Authorization: Bearer <token>` header, and every
  // such call gets a 403 regardless of whether the underlying data is
  // correct — live-confirmed via a full network trace. `DealsPage`'s own
  // `fetchCurrentDealApiData()` already solved this correctly (extract the
  // JWT from `localStorage` inside the page context, decode it, `fetch()`
  // with the real bearer token attached) but was Deal-specific and private.
  // Generalized here so any module needing an authenticated read-only API
  // check can reuse this instead of a third hand-rolled copy — per rule 1
  // (reuse/generalize before building a new instance of the same shape).
  async fetchAuthenticatedApiData(url: string): Promise<Record<string, unknown> | null> {
    const result = await this.page.evaluate(async (fetchUrl) => {
      try {
        const raw = localStorage.getItem('token');
        if (!raw) return { ok: false as const, reason: 'no-token-in-localStorage' };
        const payload = JSON.parse(atob(raw.split('.')[1]));
        const accessToken = payload?.data?.accessToken;
        if (!accessToken) return { ok: false as const, reason: 'no-accessToken-in-decoded-token' };
        const res = await fetch(fetchUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const bodyText = await res.text().catch(() => '');
        if (!res.ok) {
          return {
            ok: false as const,
            reason: 'http-error',
            status: res.status,
            body: bodyText.slice(0, 500),
          };
        }
        let json: Record<string, unknown> | null = null;
        try {
          json = JSON.parse(bodyText);
        } catch {
          /* leave json null — reported as a distinct reason below */
        }
        return { ok: true as const, data: json };
      } catch (e) {
        return { ok: false as const, reason: 'exception', message: String(e) };
      }
    }, url);

    if (!result.ok) {
      const detail =
        result.reason === 'http-error'
          ? `HTTP ${result.status}${result.body ? ` — ${result.body}` : ''}`
          : result.reason === 'exception'
            ? result.message
            : result.reason;
      logger.warn(`fetchAuthenticatedApiData: GET ${url} did not return usable data (${detail})`);
      return null;
    }
    return result.data;
  }

  // WHY this exists (2026-09-21, Form Field Limit feature): confirmed live
  // (docs/known-issues/form-fields.md) that this app caches every entity's create/edit/list
  // field layout (including custom-field min/max/regex config) in
  // IndexedDB (`kylasStorage` → `layoutCache` object store, one key per
  // entity), fetched once per browser session and never auto-refreshed —
  // not on page reload, not on the list's own "Refresh" button. The only
  // way to force a fresh fetch, confirmed live, is to clear that one
  // entity's own cache entry. A full logout/login round-trip also works
  // (confirmed) but is far slower and clears the entire session, not just
  // this one cache entry — the scoped IndexedDB delete below was confirmed
  // (follow-up doc §1) to be a clean, working, much faster equivalent: it
  // leaves the auth token and every other cache store completely
  // untouched, and was proven correct with a real before/after
  // config-value round-trip (not saved → cleared → refetched → correct
  // new value), not just a "still blank" check.
  //
  // WHY this takes the raw layoutCache key STRING, not an entity name to
  // derive it from: confirmed live (follow-up doc §3.2) that this key is
  // NOT a fixed transformation of the entity's name — Lead/Deal/Contact
  // all happen to be the simple lowercase plural ("leads"/"deals"/
  // "contacts"), but Products & Services' real key is "products-services",
  // which no single derivation rule predicts (its own inner layout data
  // separately uses "PRODUCT" singular, and its real API layout path uses
  // yet a third shape — three different identifiers for one entity, none
  // mechanically derivable from another). `IDBObjectStore.delete()` on a
  // nonexistent key does not error — it silently deletes nothing — so a
  // wrong guess here would fail silently, not loudly, surfacing only much
  // later as an unrelated-looking flaky test. Each entity module must own
  // and pass its own hand-verified key (e.g. LEAD_LAYOUT_CACHE_KEY in
  // leadFactory.ts) — this method must never contain entity-name-to-key
  // derivation logic or a per-entity lookup table of its own; that
  // per-entity knowledge belongs with each entity's own factory/constants,
  // the same place LEAD_CUSTOM_FIELD_NAMES already lives, keeping this
  // file itself entity-agnostic — its own established convention (see
  // fetchAuthenticatedApiData() just above).
  //
  // WHY a typed discriminated-union result, not a bare Promise<void>
  // (following fetchAuthenticatedApiData()'s own shape above): a caller
  // needs to distinguish "already absent" (key-not-found — arguably fine,
  // idempotent) from a genuine failure (db/store missing, or a thrown
  // exception) rather than a single opaque success/failure boolean.
  async clearApplicationCache(layoutCacheKey: string, storeName = 'layoutCache'): Promise<
    | { ok: true }
    | {
        ok: false;
        reason: 'db-not-found' | 'store-not-found' | 'key-not-found' | 'exception';
        message?: string;
      }
  > {
    type Result =
      | { ok: true }
      | {
          ok: false;
          reason: 'db-not-found' | 'store-not-found' | 'key-not-found' | 'exception';
          message?: string;
        };
    const result: Result = await this.page.evaluate(async ({ key, store }): Promise<Result> => {
      const DB_NAME = 'kylasStorage';
      const STORE_NAME = store;
      try {
        const dbs = (await indexedDB.databases?.()) ?? [];
        if (!dbs.some((d) => d.name === DB_NAME)) {
          return { ok: false, reason: 'db-not-found' };
        }
        return await new Promise<Result>((resolve) => {
          const openReq = indexedDB.open(DB_NAME);
          openReq.onerror = () =>
            resolve({ ok: false, reason: 'exception', message: String(openReq.error) });
          openReq.onsuccess = () => {
            const db = openReq.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              resolve({ ok: false, reason: 'store-not-found' });
              return;
            }
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const getReq = store.get(key);
            getReq.onerror = () =>
              resolve({ ok: false, reason: 'exception', message: String(getReq.error) });
            getReq.onsuccess = () => {
              if (getReq.result === undefined) {
                resolve({ ok: false, reason: 'key-not-found' });
                return;
              }
              const delReq = store.delete(key);
              delReq.onsuccess = () => resolve({ ok: true });
              delReq.onerror = () =>
                resolve({ ok: false, reason: 'exception', message: String(delReq.error) });
            };
          };
        });
      } catch (e) {
        return { ok: false, reason: 'exception', message: String(e) };
      }
    }, { key: layoutCacheKey, store: storeName });

    // WHY 'key-not-found' logs at info, not warn (real, confirmed live noise
    // — 2026-09-22): this method's own WHY comment above already establishes
    // that an absent key is an expected, idempotent no-op, not a failure —
    // callers (e.g. tests/ui/formFields/leadFieldLimits.spec.ts's
    // clearLeadApplicationCache()) already honor that by never failing on
    // it. Logging it via logger.warn() alongside genuine failures
    // ('db-not-found', 'store-not-found', 'exception') contradicted that
    // documented contract and produced a misleading WARN on every run
    // touching a session that has never cached this key yet — routinely
    // true for every restricted-role test in that file, so it fired on
    // effectively every run rather than only on a real problem. Every other
    // reason is still a genuine, unexpected condition and stays at warn.
    if (result.ok) {
      logger.success(`clearApplicationCache: cleared ${storeName} key "${layoutCacheKey}"`);
    } else if (result.reason === 'key-not-found') {
      logger.info(
        `clearApplicationCache: ${storeName} key "${layoutCacheKey}" was already absent — nothing to clear`
      );
    } else {
      logger.warn(
        `clearApplicationCache: failed to clear ${storeName} key "${layoutCacheKey}" (${result.reason}` +
          `${result.message ? ` — ${result.message}` : ''})`
      );
    }
    return result;
  }

  // WHY this exists (2026-09-21, Form Field Limit feature): every entity's
  // create/edit modal shares the same `#editEntityModal` structure and the
  // same `.save-button` class — already treated as shared, generic markup
  // elsewhere in this file (see getFormSectionContainer()'s own default
  // `this.page.locator('#editEntityModal')`). Custom-field validation
  // tests for this feature need to click Save and observe whether a
  // network request fires at all. Going through e.g. LeadsPage.saveLead()'s
  // own response-wait wrapper is wrong for this specific need: that method
  // waits up to config.timeouts.navigation for a create/update response
  // and, finding none, classifies the miss as a TRANSIENT backend error
  // and retries the whole create — exactly the wrong interpretation for a
  // value that's permanently, correctly blocked client-side (confirmed
  // live, docs/known-issues/form-fields.md) and would make
  // every such test wait a full navigation timeout for nothing. This is a
  // thin, generic, modal-only click — callers decide for themselves
  // whether/how to wait for a network response, or to assert none fires.
  async clickModalSaveButton(context = 'entity modal'): Promise<void> {
    await this.click(
      this.page.locator('#editEntityModal button.save-button'),
      `Save (${context})`
    );
  }

  // WHY this exists (2026-07-30, found via a real CI failure): every
  // share/reassign flow across Lead/Deal/Contact/Company independently
  // duplicated the same shape — fill a user-search input, wait up to 5-10s
  // for an exact-match `.is-invalid__option`, ONE attempt, no retry. A real
  // CI run showed this failing for a genuinely-just-created user
  // ("User 1"), a plausible transient search-index propagation lag (the
  // same class already retried elsewhere in this codebase, e.g.
  // CallLogsPage.searchAndSelectEntity()) — the single-attempt wait had no
  // chance to recover. Extracted here (rather than fixed independently in
  // 7 places) so the retry logic lives in exactly one place — matches this
  // codebase's own established precedent for consolidating a duplicated,
  // independently-drifting shape (see safeWaitForURL()'s own history).
  protected async selectUserOptionWithRetry(
    userInput: Locator,
    searchTerm: string,
    exactName: string,
    maxAttempts = 3
  ): Promise<void> {
    const userItem = this.page
      .locator('.is-invalid__option')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(exactName)}\\s*$`) })
      .first();
    let found = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      found = await userItem
        .waitFor({ state: 'visible', timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      if (found) break;
      logger.warn(
        `User search: "${exactName}" not found on attempt ${attempt}/${maxAttempts} — retrying`
      );
      // B6: no pauses: the next iteration's bounded wait for the exact option is the signal
      await userInput.fill('', { timeout: config.timeouts.expect }).catch(() => {});
      await userInput.fill(searchTerm, { timeout: config.timeouts.expect });
    }
    if (!found) {
      throw new Error(`User search: "${exactName}" did not appear after ${maxAttempts} attempts`);
    }
    await userItem.click({ timeout: config.timeouts.expect });
  }

  // WHY this exists (KI-35; ADR 0011; QA runs 37733648349 / 37508203253):
  // Kylas's checkbox-style multi-selects (P&S Units, Assign Dashboard
  // assignees, Call Log Customer Emotion) keep their menu OPEN after a pick on
  // QA — the pick-to-"set" gap was 10.1-10.4s in every QA log (the old
  // `waitFor('hidden', expect).catch()` timing out) versus ~0.3s on stage,
  // where the menu closes itself. An open `.is-invalid__menu` carries a
  // full-viewport blocker (`position: fixed; inset: 0`, the `css-1dsbpcp` node
  // in every "subtree intercepts pointer events" error), so the NEXT click
  // (Save, the Active toggle, a dashboard gear menu) times out. Escape closing
  // such a menu is confirmed on QA for Units (run 37778400646, shards 4/5 pass).
  //
  // Contract: returns only once NO `.is-invalid__menu` is visible. Gives the
  // app a short grace period to close it itself (stage), then — only if it is
  // still open — focuses the control's input (when given) and presses Escape,
  // never blind: react-select treats Escape on an already-closed menu as
  // clear-value. Throws, naming the field, if the menu is still open. Nothing
  // is swallowed. `control` is optional but recommended: a pick made through a
  // synthetic click (Call Logs) may leave focus off the input, and Escape only
  // reaches react-select's key handler when its input has focus.
  protected async ensureReactSelectMenuClosed(
    description: string,
    control?: Locator
  ): Promise<void> {
    // Stage closes the menu within ~0.3s of the pick (st_113170221174 log);
    // QA never does within 10s. 1.5s separates the two with margin.
    const naturalCloseMs = 1500;
    const menu = this.page.locator('.is-invalid__menu');
    const waitHidden = (timeout: number): Promise<boolean> =>
      menu
        .first()
        .waitFor({ state: 'hidden', timeout })
        .then(() => true)
        .catch(() => false);
    if (await waitHidden(naturalCloseMs)) return;

    if (control) {
      await control
        .locator('input')
        .first()
        .focus({ timeout: config.timeouts.expect })
        .catch((error: unknown) => {
          throw new Error(
            `${description}: react-select menu is still open after a pick and its input could not be focused to close it: ${String(error)}`
          );
        });
    }
    await this.page.keyboard.press('Escape');
    if (!(await waitHidden(config.timeouts.expect))) {
      throw new Error(
        `${description}: react-select menu still open after the pick and Escape — its fixed full-viewport overlay would block the next click`
      );
    }
  }

  // WHY: for async-search react-select lookups where options are NOT
  // available immediately on click but only after typing against a live
  // backend search — confirmed live (2026-07-16) Contact's Company field
  // requires 3+ typed characters before returning real results ("Type
  // atleast 3 characters..." shown below that threshold). Selects a
  // genuinely random option from whatever the CURRENT session's live search
  // actually returns, same "never hardcode which option exists" reasoning as
  // selectRandomFromSingleReactSelect above — this is also what makes
  // admin-vs-restricted-user selection correctly role-scoped with no
  // explicit role branching: each role's own live search naturally returns
  // only what that role can see, confirmed live to genuinely differ between
  // roles for the identical search term.
  //
  // WHY the optional exactValue param (2026-07-16) — mirrors DealsPage's
  // selectFirstOptionFromDropdown()'s own exactName pattern: for tests where
  // the selected entity's specific identity matters (e.g. a Contact's
  // associated Company must be a freshly-created, KNOWN company so it can
  // also be independently shared/verified), picking randomly from whatever
  // exists live is unsafe — its ownership/share-state is uncontrolled.
  // Passing neither preserves the original random-pick behavior unchanged.
  protected async selectRandomFromSearchableReactSelect(
    control: Locator,
    searchInput: Locator,
    searchTerm: string,
    description: string,
    exactValue?: string
  ): Promise<string> {
    await this.click(control, `react-select control: ${description}`);
    const options = this.page.locator('.is-invalid__menu .is-invalid__option');
    // WHY (Fix 2, 2026-07-17): trigger the live backend search with a targeted
    // retry on transient DNS/connection errors — see fillSearchAndWaitForOptions.
    // Previously this was a bare `searchInput.fill()` + a single bounded
    // `waitFor`, so a brief DNS blip that failed the lookup request cost the whole
    // first test attempt (only Playwright's outer retry recovered it — see #59).
    await this.fillSearchAndWaitForOptions(
      searchInput,
      options,
      exactValue ?? searchTerm,
      description
    );

    if (exactValue) {
      const exactOption = options
        .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(exactValue)}\\s*$`) })
        .first();
      await exactOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      await exactOption.click();
      await this.ensureReactSelectMenuClosed(description, control);
      logger.success(`${description} selected: "${exactValue}" (exact match)`);
      return exactValue;
    }

    const optionTexts = (await options.allInnerTexts()).map((t) => t.trim());
    if (optionTexts.length === 0) {
      throw new Error(
        `${description}: search for "${searchTerm}" returned zero live options — cannot select a value`
      );
    }
    const randomIndex = Math.floor(Math.random() * optionTexts.length);
    const selectedValue = optionTexts[randomIndex];
    await options.nth(randomIndex).click();
    await this.ensureReactSelectMenuClosed(description, control);
    logger.success(`${description} set to: ${selectedValue}`);
    return selectedValue;
  }

  // WHY: returns the selected value (rather than void) because PickList
  // options are read live from the DOM and never hardcoded — the caller
  // needs to know what was actually picked in order to verify it later.
  // Returns null when the field is absent, so callers can tell "skipped"
  // apart from "selected an empty-looking value".
  async selectPicklistCustomField(
    fieldName: string,
    description = fieldName,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<string | null> {
    if (!(await this.isCustomFieldPresent(fieldName, suffixStyle))) {
      this.logCustomFieldSkipped(description, fieldName, 'picklist selection');
      return null;
    }
    const control = this.customFieldInputLocator(fieldName, suffixStyle).locator(
      'xpath=ancestor::div[contains(@class,"__control")]'
    );
    return this.selectRandomFromSingleReactSelect(control, `Custom field "${description}"`);
  }

  /**
   * Search-and-select a value in a custom LOOKUP field (an entity-select
   * react-select backed by a live server search, e.g. Lead's "Company
   * Lookup" / "Contact Lookup").
   *
   * Lives in BasePage — not a module page object — so ANY module that gains a
   * lookup-type custom field later (Contacts, Companies, Deals, …) reuses this
   * unchanged, exactly as `fillTextLikeCustomField` / `selectPicklistCustomField`
   * are already shared. It is parameterized by the raw Kylas field name, never
   * typed to one entity.
   *
   * Behaviour mirrors the other per-field helpers: if the field is absent on
   * this environment it logs a clear skip line and returns `null` (never
   * throws), so a caller can tell "skipped" apart from "selected".
   *
   * WHY this does token-search-then-exact-select itself rather than delegating
   * to {@link selectRandomFromSearchableReactSelect}: that helper types the
   * `exactValue` as the search term, which only works when the string typed to
   * search equals the option's display text (true for a company, whose `name`
   * is a single field). For an entity lookup that is generally FALSE — e.g. a
   * contact's option renders as "First Last" but the server search matches a
   * single name token, so typing the full "First Last" returns nothing
   * (confirmed live 2026-07-21). This method therefore types the caller's
   * `searchTerm` (a token) and selects by `exactValue` separately. It still
   * reuses the SAME lower-level primitives — the menu-scoped
   * `.is-invalid__menu .is-invalid__option` locator (never the page-wide
   * `.is-invalid__option` Issue-1 flake pattern), `fillSearchAndWaitForOptions`
   * (transient-network retry + `config.timeouts.expect`), and the anchored
   * exact-match regex via `escapeRegExp` — and deliberately does NOT touch
   * `selectRandomFromSearchableReactSelect` or its ContactsPage consumer.
   *
   * @param fieldName   Internal Kylas field name (e.g. "CompanyLookup").
   * @param searchTerm  Token typed to trigger the live server search. May
   *                    differ from the option's display text (e.g. a name
   *                    fragment for a contact whose option is "First Last").
   * @param exactValue  Exact option text to select from the results. Provide
   *                    for deterministic selection of a KNOWN entity (required
   *                    for RBAC tests); omit to pick a random result.
   * @param description Human-readable label for logs (defaults to fieldName).
   * @returns The selected value, or `null` if the field is absent (skipped).
   */
  async selectLookupCustomField(
    fieldName: string,
    searchTerm: string,
    exactValue?: string,
    description = fieldName
  ): Promise<string | null> {
    if (!(await this.isCustomFieldPresent(fieldName))) {
      this.logCustomFieldSkipped(description, fieldName, 'lookup selection');
      return null;
    }
    const label = `Custom field "${description}"`;
    const input = this.customFieldInputLocator(fieldName);
    const control = input.locator('xpath=ancestor::div[contains(@class,"__control")]');
    // Open by clicking the control div (NOT the input): the "Search ..."
    // placeholder overlays the input and intercepts pointer events on first
    // open (confirmed live 2026-07-21).
    await this.click(control, `lookup control: ${description}`);
    // Menu-scoped options locator — never the page-wide `.is-invalid__option`
    // (the documented Issue-1 flake source).
    const options = this.page.locator('.is-invalid__menu .is-invalid__option');
    // Type the search TOKEN (may differ from the option display text) and wait
    // for results, reusing the transient-network retry + config timeouts.
    await this.fillSearchAndWaitForOptions(input, options, searchTerm, label);

    if (exactValue) {
      // WHY log count + presence: on a data-heavy environment the token search
      // could in principle return more matches than one truncated page shows —
      // if the intended entity is truncated out, this surfaces it in the output
      // rather than only as an opaque "option not visible" timeout below.
      const optionTexts = (await options.allInnerTexts()).map((t) => t.trim());
      const present = optionTexts.some((t) => t === exactValue.trim());
      logger.info(
        `${label}: token "${searchTerm}" returned ${optionTexts.length} option(s); ` +
          `exact target "${exactValue}" present in returned list: ${present}`
      );
      const exactOption = options
        .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(exactValue)}\\s*$`) })
        .first();
      await exactOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      await exactOption.click();
      await this.ensureReactSelectMenuClosed(label, control);
      logger.success(`${label} selected: "${exactValue}" (exact match)`);
      return exactValue;
    }

    const optionTexts = (await options.allInnerTexts()).map((t) => t.trim());
    if (optionTexts.length === 0) {
      throw new Error(
        `${label}: token "${searchTerm}" returned zero live options — cannot select a value`
      );
    }
    const randomIndex = Math.floor(Math.random() * optionTexts.length);
    const selectedValue = optionTexts[randomIndex];
    await options.nth(randomIndex).click();
    await this.ensureReactSelectMenuClosed(label, control);
    logger.success(`${label} set to: ${selectedValue}`);
    return selectedValue;
  }

  /**
   * Assert that a specific entity is NOT selectable in a custom lookup field —
   * the core RBAC check (a restricted user must not be able to see/select an
   * admin-owned, non-shared entity; visibility is enforced server-side by the
   * lookup endpoint).
   *
   * Lives in BasePage for the same reuse reason as {@link selectLookupCustomField}.
   *
   * WHY this asserts a SPECIFIC option's absence rather than an empty menu:
   * these lookups always render an ever-present "Add to <field> Lookup"
   * create-on-the-fly entry after any search, so the menu is never truly empty
   * even when zero real entities match (confirmed live 2026-07-21). Asserting
   * "the menu is empty" would therefore be wrong; the robust check is "no
   * option whose exact text equals `entityName` is present", anchored so a
   * superstring can't slip through.
   *
   * WHY it first awaits the live lookup response: without it, the option could
   * be absent simply because the async search has not returned yet — a false
   * pass. We arm the response wait AFTER opening the control (so the empty
   * on-open lookup can't satisfy it) but BEFORE typing, and await it before
   * the absence assertion. `config.timeouts.expect` throughout, consistent with
   * the reused helper's timeout philosophy (no hardcoded values).
   *
   * @param fieldName   Internal Kylas field name (e.g. "CompanyLookup").
   * @param searchTerm  Text typed to trigger the live search for `entityName`.
   * @param entityName  Exact entity name that must NOT appear as an option.
   * @param description Human-readable label for logs (defaults to fieldName).
   */
  async assertLookupCustomFieldOptionAbsent(
    fieldName: string,
    searchTerm: string,
    entityName: string,
    description = fieldName
  ): Promise<void> {
    const input = this.customFieldInputLocator(fieldName);
    const control = input.locator('xpath=ancestor::div[contains(@class,"__control")]');
    // WHY click the control div, not the input: the "Search ..." placeholder
    // overlays the input and intercepts pointer events on first open — same
    // reason selectRandomFromSearchableReactSelect clicks the control.
    await this.click(control, `lookup control: ${description}`);
    // Arm BEFORE typing so we can be sure the server search returned before we
    // assert absence. Non-fatal (.catch) — the exact-option assertion below is
    // the real check; this only removes the "asserted too early" race.
    const searchReturned = this.page
      .waitForResponse(
        (res) => /\/lookup(\?|$)/i.test(res.url()) && res.request().method() === 'GET',
        { timeout: config.timeouts.expect }
      )
      .catch(() => null);
    await input.fill(searchTerm);
    await searchReturned;
    const namedOption = this.page
      .locator('.is-invalid__menu .is-invalid__option')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(entityName)}\\s*$`) });
    await expect(
      namedOption,
      `Lookup "${description}": entity "${entityName}" should NOT be selectable for this user (RBAC)`
    ).toBeHidden({ timeout: config.timeouts.expect });
    // WHY close the menu (confirmed live 2026-07-21): unlike the select path,
    // this assertion never picks an option, so the react-select menu stays
    // OPEN — and an open menu overlaps and intercepts pointer events on the
    // NEXT lookup control on the same form (e.g. asserting Company Lookup then
    // Contact Lookup). Escape collapses it; the hidden-wait keeps the next
    // interaction from racing the close animation.
    await input.press('Escape');
    await this.ensureReactSelectMenuClosed(`Lookup "${description}"`);
    logger.success(
      `Lookup "${description}": entity "${entityName}" correctly not selectable (RBAC-scoped)`
    );
  }

  // WHY: shared by any multi-select react-select control, custom field or
  // standard field alike — mirrors selectRandomFromSingleReactSelect's
  // reuse pattern above. selectMultiPicklistCustomField() below is a thin,
  // presence-checked wrapper for custom fields; standard fields that are
  // always present (e.g. Lead's "Products or Services") call this directly
  // with their own control locator. Confirmed live (2026-07-08) this also
  // works correctly for lookup-backed multi-selects (Products or Services
  // searches real Product records under the hood) — not just static-option
  // ones — because clearing existing chips first reliably repopulates the
  // menu with whatever was just freed up, regardless of how the option list
  // itself is sourced.
  //
  // Selects a RANDOM COUNT between 2 and however many options actually
  // exist live — computed from the live option count, never a fixed number.
  // WHY extracted into its own standalone method (2026-08-11, PS10 fix —
  // Group B staging-run investigation): originally inline only inside
  // selectRandomFromMultiValueReactSelect() below. Needed standalone so a
  // caller can guarantee a multi-select field starts genuinely empty
  // WITHOUT also picking a new random set immediately after — e.g. clearing
  // a Lead's "Products or Services" field of whatever fillLeadRequirement()'s
  // own random create-time pick happened to attach, before then attaching
  // one specific, named fixture product deterministically. Pure
  // extract-method refactor — the loop body, bounds, and error messages are
  // byte-for-byte unchanged; selectRandomFromMultiValueReactSelect() below
  // now calls this instead of running the same loop inline, with zero
  // behavior change to that method's own callers.
  async clearAllChipsFromMultiSelect(control: Locator, description: string): Promise<void> {
    // WHY: bounded — confirmed live (2026-07-08) that an unbounded version of
    // this loop can hang for the entire test timeout if a chip's remove
    // button doesn't detach the chip on click (stale reference/re-render
    // race). A field realistically holds at most the total live option
    // count worth of chips, so that count plus headroom is a safe, generous
    // bound that still fails fast and loudly instead of hanging silently.
    const maxChipsToClear = 50;
    // WHY a bounded number of outer "settle rounds" wrapping the inner
    // per-chip removal loop, not just a single pass (fixed 2026-08-23, real
    // PS10/Build #144 recurrence — see
    // docs/known-issues/locators-and-timing.md): the real CI
    // failure's own stack trace proved the inner loop legitimately reached
    // zero chips (it never hit the maxChipsToClear exhaustion path below,
    // which throws a different message) — the defense-in-depth recheck
    // immediately afterward then found 5 chips present again. That is
    // chips REAPPEARING after a genuine zero-read, under real `--workers=2`
    // backend contention, not chips failing to detach. A single local
    // `clickEditIcon()` only waits for the edit modal's container to become
    // visible, not for the Requirement section's own async product data to
    // finish hydrating — under enough backend latency, this method can
    // start (and finish) its inner loop before that hydration completes,
    // then have the real saved chips land moments later.
    const maxSettleRounds = 4;
    const STABILITY_WINDOW_MS = 1000;
    let clearedCount = 0;
    for (let round = 1; round <= maxSettleRounds; round++) {
      let existingChip = control.locator('.is-invalid__multi-value__remove').first();
      while (
        (await existingChip.isVisible({ timeout: 1000 }).catch(() => false)) &&
        clearedCount < maxChipsToClear
      ) {
        // WHY captured BEFORE the click, then polled for a genuine decrease
        // (fixed 2026-08-23 — a blind fixed-duration sleep here was caught
        // by this session's own pre-commit anti-pattern hook): removing a
        // chip triggers an async React re-render of the whole chip list —
        // a fixed 150ms pause was just hoping that commit lands before the
        // next loop iteration re-reads the list. expect.poll() genuinely
        // retries the real chip count until it actually drops, the exact
        // condition being waited for, instead of guessing a duration.
        const chipCountBeforeRemoval = await control
          .locator('.is-invalid__multi-value__remove')
          .count();
        await existingChip.click({ timeout: 5000 });
        // WHY: confirmed live (2026-07-08) — clicking a chip's remove button
        // also bubbles into the control's own click handler and pops the
        // options menu open, which then renders on top of (and blocks clicks
        // on) the remaining chips' remove buttons. Close it before the next
        // removal attempt so it never gets the chance to intercept a click.
        const menuOpen = await this.page
          .locator('.is-invalid__menu')
          .isVisible({ timeout: 500 })
          .catch(() => false);
        if (menuOpen) {
          await this.page.keyboard.press('Escape');
        }
        await expect
          .poll(() => control.locator('.is-invalid__multi-value__remove').count(), { timeout: 3000 })
          .toBeLessThan(chipCountBeforeRemoval);
        existingChip = control.locator('.is-invalid__multi-value__remove').first();
        clearedCount++;
      }
      if (clearedCount >= maxChipsToClear) {
        throw new Error(
          `${description}: still had chips to clear after ${maxChipsToClear} removal attempts — a chip's remove button may not be detaching it`
        );
      }
      // WHY a real `waitFor('visible')` TIMING OUT is the SUCCESS case here
      // (mirrors the proven stability-window idiom in
      // docs/PATTERNS.md P13, applied to the symmetric "reached zero"
      // direction instead of "menu opened"): if no chip's remove icon
      // becomes visible again within the window, the zero state genuinely
      // held — a real, condition-based check, not a fixed-duration blind
      // sleep. If one DOES reappear, loop back into another settle round
      // (re-clearing whatever just landed) instead of trusting a zero-read
      // that a moment later turned out to be premature.
      const reappeared = await control
        .locator('.is-invalid__multi-value__remove')
        .first()
        .waitFor({ state: 'visible', timeout: STABILITY_WINDOW_MS })
        .then(() => true)
        .catch(() => false);
      if (!reappeared) {
        return;
      }
    }
    // WHY: defense in depth — after exhausting every settle round, confirm
    // zero chips actually remain rather than only trusting the loop's own
    // exit condition, so a genuinely unstable field fails loudly here
    // instead of silently producing a wrong total that only surfaces later
    // as a confusing detail-page verification mismatch.
    const remainingChips = await control.locator('.is-invalid__multi-value__remove').count();
    if (remainingChips > 0) {
      throw new Error(
        `${description}: ${remainingChips} chip(s) still present after ${maxSettleRounds} settle rounds — clearing is unreliable`
      );
    }
  }

  // WHY this exists (real, confirmed live 2026-09-22 — direct evidence from a
  // headed reproduction, exact Playwright error text captured): the reopen
  // click on a multi-select's own <input> below was observed blocked for a
  // full 15s (Playwright's own internal actionability retry loop, ~26
  // attempts) by a react-select-internal element (`css-<hash>` — an emotion-
  // generated class, NOT the app's own `.is-invalid__menu` BEM class this
  // method already checks) that was still sitting over the input and
  // "intercepting pointer events". Checking `.is-invalid__menu` visibility
  // alone (as the two call sites below already did before this fix) is
  // therefore insufficient — it can read "closed" while a DIFFERENT, unnamed
  // wrapper element still physically covers the click target. Rather than
  // guessing the wrapper's own class name (emotion hashes are build-
  // specific, not a stable selector to key off) or blindly lengthening the
  // click timeout (delays the same failure, doesn't fix it), this polls the
  // REAL element actually sitting at the click point via
  // document.elementFromPoint() and proceeds only once it genuinely resolves
  // to the intended target (or a descendant of it) — the same direct,
  // ground-truth check `locator.click()`'s own actionability logic uses
  // internally, just performed BEFORE committing to the click so a still-
  // lingering wrapper is waited out instead of retried-and-failed against.
  // Bounded and best-effort: if the target never clears, this simply returns
  // early and lets the real click below run (and fail with its own clear,
  // diagnostic "intercepts pointer events" error) rather than hanging
  // indefinitely.
  //
  // WHY `protected`, not `private` (2026-09-22): the ORIGINAL theory that
  // this was specifically react-select's own menu-close-transition wrapper
  // is now confirmed too narrow — the identical `css-1dsbpcp` class (from
  // the identical `css-qh6yz6` subtree) was independently observed live
  // blocking a completely unrelated element (LeadsPage's Save button, which
  // has no react-select menu anywhere nearby) the same day. Whatever this
  // overlay actually is, it is not scoped to one widget or one page — this
  // helper needed to become reusable by a subclass (LeadsPage) for its own,
  // unrelated click site rather than staying a BasePage-internal-only
  // implementation detail of one react-select helper.
  // WHY compared against the locator's OWN resolved element, not a
  // hardcoded selector list (corrected 2026-09-22, same day as the
  // `protected` visibility change above — see that WHY comment): the
  // original `target?.closest('input, [class*="__control"]')` check only
  // ever matched a react-select input, so it silently did nothing useful
  // when this method was reused for LeadsPage's Save button (a `<button>`,
  // matching neither pattern) — confirmed live: LeadsPage's Save-button
  // click-site hit the identical `css-1dsbpcp` overlay this method exists to
  // wait out, and adding the call without first fixing this match logic
  // would have been a no-op fix. Grabbing the locator's real ElementHandle
  // and comparing it directly against whatever `document.elementFromPoint()`
  // returns (an exact match, or a containment check either direction, to
  // tolerate the point resolving to a child/ancestor of the real target)
  // works identically for any element type — a button, an input, a
  // react-select control — with no per-caller selector guessing needed.
  protected async waitForClickTargetUnobstructed(
    locator: Locator,
    timeoutMs = 5000
  ): Promise<void> {
    const handle = await locator.elementHandle().catch(() => null);
    if (!handle) return;
    try {
      const box = await locator.boundingBox().catch(() => null);
      if (!box) return;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await this.page
        .waitForFunction(
          ({ el, cx, cy }: { el: Element; cx: number; cy: number }) => {
            const atPoint = document.elementFromPoint(cx, cy);
            if (!atPoint) return false;
            return atPoint === el || el.contains(atPoint) || atPoint.contains(el);
          },
          { el: handle, cx, cy },
          { timeout: timeoutMs }
        )
        .catch(() => {
          /* best-effort — the real click immediately after this still runs and
             surfaces its own clear error if something is genuinely still stuck. */
        });
    } finally {
      await handle.dispose().catch(() => {});
    }
  }

  async selectRandomFromMultiValueReactSelect(
    control: Locator,
    description: string
  ): Promise<string[]> {
    // WHY: confirmed live (2026-07-08 update-path investigation) — on edit,
    // this field already has chips selected from create. Without clearing
    // them first, newly-clicked options ADD to the existing selection
    // instead of replacing it (confirmed by the math: an edit that selected
    // 4 new options produced 8 total selected — the union of the old 4 and
    // the new 4). An update must replace, not accumulate, so remove every
    // existing chip before selecting the new set.
    await this.clearAllChipsFromMultiSelect(control, description);

    // WHY: this very first open always happens with zero chips selected
    // (the chip-clearing block above guarantees it) — clicking the control
    // div itself is safe here since there's no remove icon anywhere inside
    // it yet to accidentally hit. Once at least one chip exists, later
    // reopen-clicks in the loop below switch to clicking the control's own
    // <input> instead — see that comment for why.
    const controlInput = control.locator('input').first();
    // WHY the shared open helper (2026-11-19, sandbox 44361216176 call-logs:485, "Products or Services": a bare click then a
    // 10 s wait timed out with no clue why): it clicks only while no menu is open, waits, re-clicks once if the click
    // did not register, and fails by name. Failure-only detail: the API requests sent during the open and whether each
    // was answered (that run: a staging-wide stall, every request held ~58 s).
    const menuOptions = this.page.locator('.is-invalid__menu .is-invalid__option');
    const openWatch = this.watchRequests((r) => /\/v[13]\//.test(r.url()));
    try {
      await this.openReactSelectAndWaitForOptions(
        control,
        `multi-select control: ${description}`,
        () => openWatch.describe(true),
        () => openWatch.unansweredCount() === 0
      );
    } finally {
      openWatch.stop();
    }
    const allOptionTexts = (await menuOptions.allInnerTexts()).map((t) => t.trim());
    if (allOptionTexts.length === 0) {
      throw new Error(
        `${description}: multi-select opened but has zero live options — cannot select values`
      );
    }
    // WHY capped at 5 (2026-08-07): confirmed live — with no upper bound
    // beyond the live option count, this genuinely selected 45 of 50 live
    // "Products or Services" options in one real QA run, taking ~38s of
    // real, successful, one-chip-per-click selections (not a hang or a
    // stuck retry loop — verified live via temporary instrumentation that
    // the chip count and click count moved in perfect 1:1 lockstep the
    // entire time, zero discrepancies). QA/staging Product/option data grows
    // unboundedly (the same documented pattern as everywhere else in this
    // codebase), so the uncapped range could keep growing indefinitely. A
    // test only needs to prove "multi-select genuinely works," not exercise
    // every live option — 5 is generous headroom above the existing
    // minSelect=2 floor while bounding worst-case runtime.
    const maxSelect = 5;
    const minSelect = Math.min(2, allOptionTexts.length);
    const cappedMax = Math.min(maxSelect, allOptionTexts.length);
    const selectCount = minSelect + Math.floor(Math.random() * (cappedMax - minSelect + 1));
    const toSelect = [...allOptionTexts].sort(() => Math.random() - 0.5).slice(0, selectCount);

    const selected: string[] = [];
    for (const optionText of toSelect) {
      // WHY: the options menu can close after each selection on a multi-select —
      // reopen it before every pick rather than assuming it stays open.
      //
      // WHY this reopen click targets the control's own <input>, never the
      // control div: confirmed live (2026-07-08) via document.elementFromPoint()
      // instrumentation — Playwright's default click() targets the CENTER of
      // an element's bounding box, and the control div's box grows as chips
      // accumulate. Once enough chips wrap onto multiple lines, that center
      // point can drift directly onto a previously-added chip's own "x"
      // remove icon (a sibling element layered inside the same control div)
      // instead of empty control space — silently un-selecting that chip
      // instead of reopening the menu. This was the actual root cause of the
      // "chip drop" flake previously attributed to an unconfirmed app-level
      // React race (see docs/known-issues/locators-and-timing.md's "Lead multi-select 'chip drop'
      // — root-caused and fixed" entry). The input is a distinct
      // child DOM node with its own small bounding box that never overlaps a
      // chip's remove icon, so clicking it is immune to this collision
      // regardless of how many chips are already selected. It's only safe to
      // use here (not for the very first open above) because by this point
      // at least one chip already exists, so the input is no longer covered
      // by the empty-state placeholder text.
      const menuOpen = await this.page
        .locator('.is-invalid__menu')
        .isVisible()
        .catch(() => false);
      if (!menuOpen) {
        await this.waitForClickTargetUnobstructed(controlInput);
        await this.click(controlInput, `multi-select control: ${description}`);
        await this.page
          .locator('.is-invalid__menu .is-invalid__option')
          .first()
          .waitFor({ state: 'visible', timeout: config.timeouts.expect });
      }
      const option = this.page
        .locator('.is-invalid__menu .is-invalid__option')
        .filter({ hasText: optionText })
        .first();
      await option.click();

      // WHY: confirmed live (2026-07-08) — a click here can silently fail to
      // register a new chip (e.g. a stale menu reference during rapid
      // sequential selections under load), producing a widget with fewer
      // values selected than this method believed it selected. That
      // discrepancy previously only surfaced much later, confusingly, during
      // detail-page verification — confirm the chip actually landed before
      // trusting it, and retry once if it didn't.
      // B6: a real bounded wait for the chip. `isVisible({ timeout })` ignores its timeout (it answers at once), so
      // the 200 ms pause that used to precede it was the only thing giving the chip time to render.
      const chipLanded = (locator: string) =>
        control
          .locator('.is-invalid__multi-value__label')
          .filter({ hasText: locator })
          .first()
          .waitFor({ state: 'visible', timeout: 2000 })
          .then(() => true)
          .catch(() => false);

      if (!(await chipLanded(optionText))) {
        logger.warn(
          `${description}: chip for "${optionText}" did not appear after clicking — retrying once`
        );
        const menuOpenForRetry = await this.page
          .locator('.is-invalid__menu')
          .isVisible()
          .catch(() => false);
        if (!menuOpenForRetry) {
          await this.waitForClickTargetUnobstructed(controlInput);
          await this.click(controlInput, `multi-select control: ${description}`);
          await this.page
            .locator('.is-invalid__menu .is-invalid__option')
            .first()
            .waitFor({ state: 'visible', timeout: config.timeouts.expect });
        }
        await this.page
          .locator('.is-invalid__menu .is-invalid__option')
          .filter({ hasText: optionText })
          .first()
          .click();
        if (!(await chipLanded(optionText))) {
          throw new Error(
            `${description}: chip for "${optionText}" still did not appear after a retry — selection is unreliable`
          );
        }
      }
      selected.push(optionText);
    }
    await this.page.keyboard.press('Escape');
    // WHY wait for the menu to actually become hidden here, not just
    // press Escape and move on (real, confirmed live finding, 2026-09-22 —
    // found while investigating a Lead-create Save click that fires its
    // real React handler yet produces no request): `press('Escape')` only
    // guarantees the key EVENT was dispatched — it says nothing about
    // whether the resulting React state update (closing this menu,
    // committing the final selection into whatever parent form state a
    // Save handler later reads) has actually completed by the time the
    // very next statement runs. Live log evidence showed this method
    // returning and the caller's own Save click firing within the SAME
    // millisecond with zero gap in between — a timing a real user clicking
    // through the UI could never produce (moving a mouse from this control
    // to a Save button always costs real, perceptible time). Waiting for a
    // real, observable signal that the menu has genuinely closed — not an
    // arbitrary sleep — gives React's own state update the same natural
    // settling time a human's normal pace would have provided for free.
    // WHY the shared primitive, not a swallowed wait (KI-35, ADR 0011): a menu left open keeps
    // its fixed full-viewport overlay in front of the Save click. It waits for hidden, retries
    // Escape once with the input focused, and fails naming the field if it is still open.
    await this.ensureReactSelectMenuClosed(description, control);

    // WHY: confirmed live (2026-07-08) — every individual chip can verify as
    // landed at the moment it's clicked (the per-click check above), yet a
    // later selection or the closing Escape can still cause an earlier chip
    // to silently drop before Save — a lead selected 7 options with every
    // one individually confirmed, but only 5 were actually present by the
    // time the form was saved. Re-verify the FULL final set together, after
    // the whole sequence and Escape complete, so this gap is caught here —
    // at the point of fill, with full context — instead of surfacing later
    // as a confusing detail-page verification mismatch.
    const finalChipCount = await control.locator('.is-invalid__multi-value__label').count();
    if (finalChipCount !== selected.length) {
      const finalChipTexts = await control
        .locator('.is-invalid__multi-value__label')
        .allInnerTexts();
      throw new Error(
        `${description}: selected ${selected.length} values [${selected.join(', ')}] but only ${finalChipCount} chip(s) remain in the control after the full selection completed: [${finalChipTexts.join(', ')}] — some selections were silently dropped`
      );
    }

    logger.success(`${description} set to: ${selected.join(', ')}`);
    return selected;
  }

  // WHY: presence-checked wrapper for custom fields — resolves the control
  // from the custom-field id suffix, then delegates to
  // selectRandomFromMultiValueReactSelect() for the actual interaction. Returns
  // null vs [] would be ambiguous with "selected nothing"; [] covers both
  // "skipped" and "field had zero options" cases identically for this
  // method's existing callers, matching its prior behavior.
  async selectMultiPicklistCustomField(
    fieldName: string,
    description = fieldName
  ): Promise<string[]> {
    if (!(await this.isCustomFieldPresent(fieldName))) {
      this.logCustomFieldSkipped(description, fieldName, 'multi-picklist selection');
      return [];
    }
    const control = this.customFieldInputLocator(fieldName).locator(
      'xpath=ancestor::div[contains(@class,"__control")]'
    );
    return this.selectRandomFromMultiValueReactSelect(control, `Custom field "${description}"`);
  }

  private formatCustomFieldDateLabel(date: Date): string {
    return date.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }

  // WHY: matches the react-dates SingleDatePicker pattern already proven in
  // QuotationsPage.selectDateInPicker()/DealsPage.selectDateInPicker() —
  // confirmed live (2026-08-10) that custom Date/DateTimePicker fields use
  // the IDENTICAL widget (same `.SingleDatePicker td[aria-label]` cell
  // structure, same aria-label format via the byte-identical
  // formatDateForCalendarLabel()/formatCustomFieldDateLabel() functions,
  // same forward-navigation button text) — not a different component.
  //
  // WHY the simple forward-only loop, replacing an earlier, more elaborate
  // bidirectional-navigation version (fixed 2026-08-10 — see
  // docs/known-issues/products-and-services.md): that version computed the
  // currently-visible month range via a bounding-rect-filtered DOM read and
  // decided forward-vs-backward from it, specifically to handle a
  // once-observed edge case (target date === field's already-set value, yet
  // the calendar opened months away). Live evidence this session showed
  // that elaborate version failing 100% of the time in real custom-field
  // test runs (always exhausting 24 attempts, always falling back to typing
  // the date as text) — while this exact simple shape, used unmodified in
  // Quotations/Deals for years of real runs, never fails. Per this
  // codebase's own rule 12 (live evidence over assumption/inference), the
  // proven-in-practice simple shape wins over the theoretically-more-robust
  // but actually-broken one. The typing-fallback is KEPT (not deleted) as a
  // defensive safety net in case a custom field's calendar ever opens
  // further than 24 months from the target — never observed live, but a
  // real fallback for an untested edge case is safer than none.
  async selectDateCustomField(
    fieldName: string,
    date: Date,
    description = fieldName,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<void> {
    if (!(await this.isCustomFieldPresent(fieldName, suffixStyle))) {
      this.logCustomFieldSkipped(description, fieldName, 'date selection');
      return;
    }
    const input = this.customFieldInputLocator(fieldName, suffixStyle);
    await this.click(input, `custom field date input: ${description}`);
    const label = this.formatCustomFieldDateLabel(date);
    const dayCell = this.page.locator(`.SingleDatePicker td[aria-label="${label}"]`);
    const forwardButton = this.page.getByLabel('Move forward to switch to the next month.');
    await forwardButton.waitFor({ state: 'visible', timeout: config.timeouts.expect });

    // WHY 400ms, not the 1000ms this shape uses in Quotations/Deals' own
    // separate, untouched native date-pickers (fixed 2026-08-10, per the
    // user's own speed investigation — see docs/known-issues/products-and-services.md):
    // custom-field dates are always generated 0-30 days out and the
    // calendar always opens on the current month, so at most ONE forward
    // click is ever needed — the real cost was an unconditional ~1000ms
    // wasted wait on the FIRST (usually-failing, when a click IS needed)
    // check, timed out on the FULL budget every time since a failed
    // `waitFor` can't resolve early. Real observed render time for a
    // genuinely-visible cell is well under 100ms (measured live this
    // session) — 400ms keeps a real ~4x safety margin over that while
    // roughly halving the worst-case (one-navigation) total time. Scoped to
    // only this method's own two checks — does not touch the
    // 1000ms value the sibling native-field methods still use.
    let found = false;
    try {
      await dayCell.waitFor({ state: 'visible', timeout: 400 });
      found = true;
    } catch {
      found = false;
    }
    let attempts = 0;
    while (!found && attempts < 24) {
      await forwardButton.click();
      try {
        await dayCell.waitFor({ state: 'visible', timeout: 400 });
        found = true;
      } catch {
        attempts++;
      }
    }
    // WHY this retry-with-reopen exists (found live, 2026-08-10, during the
    // user's own navigation-speed investigation — see
    // docs/known-issues/products-and-services.md's CRITICAL entry): a real,
    // intermittent (~30-50% of real create+edit cycles observed) failure
    // where `dayCell.click()` throws "element was detached from the DOM"
    // after the cell was correctly found — always on the EDIT flow's FIRST
    // calendar-driven interaction (Date or DateTimePicker), never on
    // create. Live DOM instrumentation DISPROVED the original suspected
    // mechanism ("previous field's calendar didn't finish closing before
    // this one opened"): all of a Deal's SingleDatePicker widgets (13-16+
    // observed live, one per part-payment row plus the two custom fields)
    // are PERMANENTLY mounted and merely CSS-hidden — they never add/remove
    // from the DOM as "open"/"closed", so there is no calendar-closing race
    // to wait out. A 6-second idle-window mutation-observer probe
    // immediately after the payment-status-change step (fillEditForm()'s
    // step right before custom fields) also showed ZERO DOM mutations,
    // ruling out a simple "wait longer" fix.
    //
    // WHY only ONE retry attempt, not several: a first version of this fix
    // tried 3 reopen-and-retry attempts before falling back to typing.
    // Real verification (12 real create+edit cycles, 7 of which hit this
    // condition) showed the retry never once helped — 0 of 21 individual
    // click attempts (7 occurrences × 3 attempts each) succeeded; every
    // single occurrence exhausted all 3 attempts and fell through to
    // typing regardless. This is real evidence the condition, once
    // triggered, is SUSTAINED across the whole multi-second retry window
    // for that field — not a one-moment blip a quick re-click can dodge.
    // (The exact trigger is still not pinned down with full certainty;
    // the leading theory is fillEditForm()'s preceding rapid-fire field
    // fills — name, utm, 4 text-like custom fields, all ~60-120ms apart,
    // far faster than a real user — leaving a React re-render lagging
    // behind into the edit session's first calendar interaction.) Given
    // retries provably added ~8s of pure waste with zero observed benefit,
    // this keeps exactly one cheap attempt (in case a future occurrence
    // ever is transient) then defers immediately to the already-proven
    // typing fallback, rather than wasting time repeating an approach the
    // real data says doesn't work.
    const clickDayCellOnce = async (): Promise<boolean> => {
      try {
        await dayCell.click({ timeout: 5000 });
        return true;
      } catch {
        logger.warn(
          `Custom field "${description}" (cf${fieldName}): day cell click failed (likely a detached/re-rendered cell, confirmed sustained rather than momentary — see BasePage's selectDateCustomField comment) — falling back to typing the date directly`
        );
        return false;
      }
    };

    if (!found) {
      logger.warn(
        `Custom field "${description}" (cf${fieldName}): day cell not found after ${attempts} calendar navigations — falling back to typing the date directly`
      );
    } else if (await clickDayCellOnce()) {
      logger.success(`Custom field "${description}" date set to: ${date.toDateString()}`);
      return;
    }
    await this.page.keyboard.press('Escape');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const yyyy = date.getFullYear();
    await input.click({ clickCount: 3 });
    await input.fill(`${mm}/${dd}/${yyyy}`);
    await this.page.keyboard.press('Tab');
    logger.success(`Custom field "${description}" date set to: ${date.toDateString()}`);
  }

  // WHY: confirmed live (2026-07-08) — DateTimePicker is NOT the same single
  // widget as Date. It pairs the same SingleDatePicker for its date half with
  // a SEPARATE rc-time-picker widget for time (identical to the one already
  // handled in MeetingsPage.fillTimePicker()/CallLogsPage) — the time input
  // starts disabled and only becomes enabled once a date has been picked.
  async selectDateTimeCustomField(
    fieldName: string,
    date: Date,
    description = fieldName,
    suffixStyle: CustomFieldSuffixStyle = 'legacy'
  ): Promise<void> {
    if (!(await this.isCustomFieldPresent(fieldName, suffixStyle))) {
      this.logCustomFieldSkipped(description, fieldName, 'date-time selection');
      return;
    }
    await this.selectDateCustomField(fieldName, date, description, suffixStyle);

    // WHY the same suffixStyle for the time half — confirmed live (2026-07-29)
    // Meetings/Call Logs' DateTimePicker time input follows the same "plain"
    // suffix as the date half (e.g. "..._input_cfDateTimePicker_time").
    const timeSuffix = this.customFieldSuffix(`${fieldName}_time`, suffixStyle);
    const timeInput = this.page.locator(`[id$="${timeSuffix}"]`);
    const timeInputEnabled = await timeInput.isEnabled({ timeout: 5000 }).catch(() => false);
    if (!timeInputEnabled) {
      logger.warn(
        `Custom field "${description}" (cf${fieldName}): time input did not become enabled within 5s — proceeding cautiously`
      );
    }
    // WHY: force — the rc-time-picker input sits behind a clock icon that can
    // intercept the click at its exact center, same as confirmed live in the
    // investigation that produced this method.
    await this.click(timeInput, `custom field time input: ${description}`, true);
    await this.page.waitForSelector('.rc-time-picker-panel', { timeout: config.timeouts.expect });

    const hour12 = date.getHours() % 12 === 0 ? 12 : date.getHours() % 12;
    const hourStr = String(hour12).padStart(2, '0');
    const minuteStr = String(date.getMinutes()).padStart(2, '0');
    const amPm = date.getHours() < 12 ? 'am' : 'pm';
    const columns = this.page.locator('.rc-time-picker-panel:visible .rc-time-picker-panel-select');
    await columns
      .nth(0)
      .locator('li', { hasText: new RegExp(`^${hourStr}$`) })
      .click();
    await columns
      .nth(1)
      .locator('li', { hasText: new RegExp(`^${minuteStr}$`) })
      .click();
    await columns
      .nth(2)
      .locator('li', { hasText: new RegExp(`^${amPm}$`, 'i') })
      .click();
    await this.page.keyboard.press('Escape');
    // WHY: wait for actual DOM state change (panel hiding) instead of blind wait
    // confirmed live in MeetingsPage.fillTimePicker() — rc-time-picker closes
    // and unhides the underlying field when Escape is pressed
    await this.page
      .waitForSelector('.rc-time-picker-panel', { state: 'hidden', timeout: 3000 })
      .catch(() => {});

    logger.success(
      `Custom field "${description}" date-time set to: ${date.toDateString()} ${hourStr}:${minuteStr} ${amPm}`
    );
  }

  // WHY: matches the detail-page display format confirmed live (2026-07-08)
  // on the Lead entity: a date custom field renders as "Jul 13, 2026", and a
  // date-time custom field renders as the same date format plus
  // " at h:mm am/pm" (lowercase am/pm, no leading zero on hour — the
  // rc-time-picker default). This is a Kylas-platform rendering convention,
  // not something specific to Lead, so it lives here (protected, not
  // private) rather than in LeadsPage — ready for Contacts/Companies/Deals
  // to call once they get their own Date/DateTimePicker custom fields,
  // instead of re-deriving the same format independently.
  protected formatCustomFieldDetailDate(date: Date): string {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  protected formatCustomFieldDetailDateTime(date: Date): string {
    const datePart = this.formatCustomFieldDetailDate(date);
    const hour12 = date.getHours() % 12 === 0 ? 12 : date.getHours() % 12;
    const minuteStr = String(date.getMinutes()).padStart(2, '0');
    const amPm = date.getHours() < 12 ? 'am' : 'pm';
    return `${datePart} at ${hour12}:${minuteStr} ${amPm}`;
  }

  // WHY: shared by any single-value detail-page field, custom or standard —
  // assertCustomFieldOnDetail() below is a thin wrapper that prefixes the
  // custom-field "cf" convention; standard fields (e.g. Lead's Currency,
  // Budget) call this directly with their own container id (confirmed live
  // 2026-07-08 — standard fields use the exact same `[id="X"] .title`
  // read-only-info markup, just without the "cf" prefix). Render-race safe
  // by design — uses Playwright's auto-retrying toContainText() instead of
  // a one-shot textContent()/innerText() read. This framework already
  // tracked down a real bug class where a one-shot read raced React's
  // re-render after a GET response resolved (see the assert*Updated fixes
  // across Companies/Contacts/Deals/Leads/Quotations); do not reintroduce
  // that pattern here.
  async assertFieldOnDetailByContainerId(
    containerId: string,
    expectedValue: string,
    description: string
  ): Promise<void> {
    // Reveal the field's carousel slide if it's on a paged detail section
    // (no-op otherwise). Not strictly required for toContainText — which reads
    // textContent even on a display:none slide — but kept for consistency and
    // so the value is genuinely visible when this passes.
    await this.revealDetailCarouselSlideFor(containerId);
    const valueLocator = this.page.locator(`[id="${containerId}"] .title`);
    // WHY wrapped (2026-07-29): this raw expect() was a pre-existing gap —
    // every other page-level assertion in this file routes through
    // withSessionExpiryRecovery() (see assertFormErrorToast() just above),
    // but this one didn't. Same reasoning applies: a mid-wait session expiry
    // would otherwise time out here with no recovery attempt at all.
    await this.withSessionExpiryRecovery(() =>
      expect(
        valueLocator,
        `Expected "${description}" (container #${containerId}) to show "${expectedValue}" on the detail page, but it never appeared`
      ).toContainText(expectedValue, { timeout: config.timeouts.expect })
    );
    logger.success(`"${description}" verified on detail page: "${expectedValue}"`);
  }

  async assertCustomFieldOnDetail(
    fieldName: string,
    expectedValue: string,
    description = fieldName
  ): Promise<void> {
    await this.assertFieldOnDetailByContainerId(
      `cf${fieldName}`,
      expectedValue,
      `Custom field "${description}"`
    );
  }

  /**
   * Ensure the detail-page field identified by `containerId` is on the ACTIVE
   * carousel slide before it is asserted.
   *
   * WHY this is needed: some detail-page sections (e.g. Lead's "Other Details")
   * render as a Bootstrap carousel — when there are more custom fields than fit
   * one slide, the extras are paged onto further slides. Confirmed live
   * (2026-07-21) that inactive slides stay ATTACHED in the DOM but `display:none`.
   * That means:
   *   - `toContainText` assertions read `textContent` and still match a field on
   *     an inactive slide (so they never strictly needed this), BUT
   *   - `toBeVisible`-based assertions (the multi-value field check) FAIL when
   *     their field is paged onto an inactive slide.
   * Calling this before either kind of assertion makes the field genuinely
   * visible first — a no-op when the field is already active, and a no-op when
   * the section is not a carousel at all (single-page modules like Contacts
   * today), so it is safe to call defensively everywhere.
   *
   * Navigation is direction-aware: this carousel does NOT cycle (confirmed live
   * 2026-07-21 — "next" on the last slide is inert), so it clicks "next" or
   * "prev" toward the target slide's index. Bounded by the actual slide count;
   * a carousel whose target slide never activates fails fast with a clear error
   * rather than looping forever.
   *
   * @param containerId id of the field's detail container (e.g. "cfCompanyLookup").
   */
  protected async revealDetailCarouselSlideFor(containerId: string): Promise<void> {
    const container = this.page.locator(`[id="${containerId}"]`);
    const slide = container.locator('xpath=ancestor::div[contains(@class,"carousel-item")][1]');
    // Not inside a carousel (single-page section) → nothing to navigate.
    if ((await slide.count()) === 0) return;
    const slideIsActive = async (): Promise<boolean> =>
      /\bactive\b/.test((await slide.getAttribute('class')) ?? '');
    if (await slideIsActive()) return;

    // WHY the token-boundary match (not contains(@class,"carousel")): the
    // slide itself is a `.carousel-item`, whose class STRING contains the
    // substring "carousel" — a plain contains() would wrongly select the slide
    // as the "carousel" and find zero inner slides. Matching the standalone
    // class token " carousel " selects the real outer carousel container
    // ("… active carousel slide") and never a "carousel-item".
    const carousel = container.locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " carousel ")][1]'
    );
    const items = carousel.locator('.carousel-item');
    const slideCount = await items.count();
    // Index of the slide that actually contains our field.
    const targetIndex = await items.evaluateAll(
      (nodes, id) => nodes.findIndex((n) => n.querySelector(`[id="${id}"]`) !== null),
      containerId
    );
    if (targetIndex < 0) return; // defensive — slide.count() > 0 means it's present
    const nextChevron = carousel.locator('a.chevron[data-slide="next"]').first();
    const prevChevron = carousel.locator('a.chevron[data-slide="prev"]').first();
    // WHY direction-aware (confirmed live 2026-07-21 that this carousel does NOT
    // cycle — "next" on the last slide is inert): move toward the target slide's
    // index using the correct chevron. Recomputed each iteration so a miss self-
    // corrects; bounded by the real slide count.
    for (let i = 0; i < slideCount; i++) {
      if (await slideIsActive()) return;
      const activeIndex = await items.evaluateAll((nodes) =>
        nodes.findIndex((n) => n.classList.contains('active'))
      );
      const chevron = targetIndex > activeIndex ? nextChevron : prevChevron;
      await chevron.click({ timeout: config.timeouts.expect });
      // Wait on the target slide's own `active` class rather than a fixed sleep:
      // the transition is animated and its duration isn't ours to assume. A miss
      // (target not reached yet) times out and the next iteration re-navigates.
      await expect(slide)
        .toHaveClass(/\bactive\b/, { timeout: config.timeouts.expect })
        .catch(() => {
          /* not on the target slide yet — recompute and advance next iteration */
        });
    }
    if (await slideIsActive()) return;
    throw new Error(
      `revealDetailCarouselSlideFor: field container "${containerId}" was never brought onto the active carousel slide after ${slideCount} navigation attempt(s) — the carousel may be broken`
    );
  }

  // WHY: shared by any multi-value detail-page field, custom or standard —
  // assertMultiPicklistCustomFieldOnDetail() below is a thin "cf"-prefixed
  // wrapper; standard fields (e.g. Lead's "Products or Services", confirmed
  // live 2026-07-08 to use the identical `.with-details-multi-value` markup
  // despite being a lookup field under the hood, not a static picklist)
  // call this directly with their own container id.
  //
  // WHY the truncation handling exists at all: confirmed live (2026-07-08) —
  // a multi-value field's detail-page display truncates to "first 2 values
  // (in the widget's own render order, NOT selection order) + (+N)" once
  // more than 2 are selected, and the remaining N values are not present
  // anywhere in the DOM — no title, no data attribute, no aria-label, no
  // tooltip or click-to-expand on the "+N" indicator (confirmed by dumping
  // every attribute on every node in the container). Asserting every
  // selected value is therefore impossible through this UI when there are
  // more than 2 — verify only what it actually exposes: exactly 2 rendered
  // values (each genuinely a member of what was selected) plus a correct
  // remaining count.
  async assertMultiValueFieldOnDetailByContainerId(
    containerId: string,
    expectedValues: string[],
    description: string
  ): Promise<void> {
    // Reveal the field's carousel slide if it's on a paged detail section
    // (no-op otherwise). REQUIRED here: this method's toBeVisible check below
    // fails if the field is paged onto an inactive (display:none) slide.
    await this.revealDetailCarouselSlideFor(containerId);
    const container = this.page.locator(`[id="${containerId}"] .with-details-multi-value`);
    const items = container.locator('li');
    // WHY wrapped (2026-07-29): same pre-existing gap as
    // assertFieldOnDetailByContainerId() above — see that method's comment.
    await this.withSessionExpiryRecovery(() =>
      expect(
        items.first(),
        `"${description}" (container #${containerId}): expected at least one rendered value on the detail page, but none appeared`
      ).toBeVisible({ timeout: config.timeouts.expect })
    );

    const rawTexts = await items.allInnerTexts();
    const itemTexts = rawTexts.map((t) => t.replace(/^,\s*/, '').trim());
    const isMoreCount = (t: string): boolean => /^\(\+\d+\)$/.test(t);
    const moreCountText = itemTexts.find(isMoreCount) ?? null;
    const visibleValues = itemTexts.filter((t) => !isMoreCount(t));

    if (!moreCountText) {
      // WHY: no truncation indicator present — the UI rendered every
      // selection, so every expected value must be among them.
      for (const value of expectedValues) {
        if (!visibleValues.includes(value)) {
          throw new Error(
            `"${description}" (container #${containerId}): expected "${value}" among rendered values [${visibleValues.join(', ')}], but it was missing`
          );
        }
      }
      logger.success(
        `"${description}" verified on detail page (no truncation): all ${expectedValues.length} values present`
      );
      return;
    }

    if (visibleValues.length !== 2) {
      throw new Error(
        `"${description}" (container #${containerId}): expected exactly 2 visible values before the truncation indicator, found ${visibleValues.length}: [${visibleValues.join(', ')}]`
      );
    }
    for (const value of visibleValues) {
      if (!expectedValues.includes(value)) {
        throw new Error(
          `"${description}" (container #${containerId}): rendered value "${value}" is not one of the selected values [${expectedValues.join(', ')}]`
        );
      }
    }
    const expectedMoreText = `(+${expectedValues.length - 2})`;
    if (moreCountText !== expectedMoreText) {
      throw new Error(
        `"${description}" (container #${containerId}): expected truncation indicator "${expectedMoreText}" (${expectedValues.length} total selected, 2 shown) but found "${moreCountText}"`
      );
    }
    logger.success(
      `"${description}" verified on detail page (truncated display): 2 of ${expectedValues.length} selected values shown, remaining count confirmed as ${moreCountText}`
    );
  }

  async assertMultiPicklistCustomFieldOnDetail(
    fieldName: string,
    expectedValues: string[],
    description = fieldName
  ): Promise<void> {
    await this.assertMultiValueFieldOnDetailByContainerId(
      `cf${fieldName}`,
      expectedValues,
      `Custom field "${description}"`
    );
  }

  // WHY: the inverse of assertNoFormErrors() — asserts a field-level
  // validation error DOES appear, scoped to the same selector convention
  // already used by LeadsPage.assertValidationError().
  async assertCustomFieldValidationError(
    fieldName: string,
    expectedMessage: string,
    description = fieldName
  ): Promise<void> {
    const error = this.page
      .locator('.invalid-feedback:visible, .help-text.error:visible')
      .filter({ hasText: expectedMessage });
    // WHY wrapped (2026-07-29): same pre-existing gap as
    // assertFieldOnDetailByContainerId() above — see that method's comment.
    await this.withSessionExpiryRecovery(() =>
      expect(
        error.first(),
        `Expected validation error "${expectedMessage}" for custom field "${description}" (cf${fieldName}), but it never appeared`
      ).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(
      `Custom field "${description}" validation error confirmed: "${expectedMessage}"`
    );
  }

  // ─── Form Section Helpers (generic — reusable across entities/modules) ────
  // WHY: confirmed live (2026-07-16) — Lead's and Contact's shared
  // #editEntityModal create/edit form renders each labeled section (Location,
  // Professional, Communication, ...) as its own <div class="data-container">
  // wrapping BOTH that section's own <h2> heading AND all of that section's
  // fields as descendants. The data-container's own `id` is a random,
  // per-render numeric value (NOT stable across page loads — never match on
  // it directly), but the section is reliably re-locatable by filtering for
  // the container that has a descendant heading with the section's exact,
  // stable text. This is the real mechanism the app uses to visually group
  // fields — confirmed by walking the DOM from known fields (Address,
  // Company Industry) up to their shared ancestor, not assumed from the nav
  // sidebar's scrollspy links (which only scroll to a section, they don't
  // encode which container belongs to which section).
  protected getFormSectionContainer(sectionHeading: string): Locator {
    return this.page
      .locator('#editEntityModal div.data-container')
      .filter({ has: this.page.getByRole('heading', { name: sectionHeading, exact: true }) });
  }

  // ─── GPS Address Helpers (generic — reusable across entities/modules) ─────
  // WHY: generalized out of MeetingsPage.ts (2026-07-15), which had this
  // logic private to itself. Confirmed live that Contact's address field
  // exposes the identical "Get GPS Address" trigger — a Google-Places-style
  // autocomplete search, not browser geolocation — so this is parameterized
  // by the actual address input to fill (never coupled to Meeting's own
  // "location" field) for Contact today and Lead/Company later.
  //
  // WHY section-scoped, not a bare page-wide text match (2026-07-16 Lead
  // hardening): confirmed live that Lead's form has TWO "Get GPS Address"
  // triggers with identical visible text — one for its own Address (Location
  // section) and one for Professional's Company Address — so an unscoped
  // `page.getByText(...)` throws a Playwright strict-mode violation the
  // moment Lead's form is in play. Scoping by the field's own SECTION
  // CONTAINER (via getFormSectionContainer above), not just a CSS class
  // difference between the two triggers, keeps this correct even if some
  // future section adds a third similarly-built trigger — a class-based fix
  // would only patch today's two known triggers, not the general case.
  protected getGpsAddressTrigger(sectionContainer: Locator): Locator {
    return sectionContainer.getByText('Get GPS Address', { exact: true });
  }

  private readonly gpsAddressSearchInput = (): Locator =>
    this.page.getByPlaceholder('Search for area, street name');

  private readonly gpsAddressPrediction = (): Locator =>
    this.page.locator('.autocomplete-prediction').first();

  // WHY: returns the value actually entered (GPS-selected prediction text OR
  // the manual fallback) — never hardcode/assume the GPS service's result,
  // since it's a live third-party lookup. Callers need this to verify the
  // saved entity's detail page against whatever genuinely ended up in the
  // field, not a guessed string.
  //
  // WHY sectionContainer defaults to the whole modal (2026-07-16 hardening):
  // callers with only one GPS trigger on their form (Contact, Meeting) can
  // still pass their own section container for defense-in-depth, but a
  // caller that omits it isn't left fully unscoped either — defaulting to
  // `#editEntityModal` (rather than the previous bare page-wide text lookup)
  // means even an unscoped caller fails loudly below if a second trigger
  // ever appears on their form, instead of a silent, ambiguous match.
  protected async fillAddressViaGpsOrManual(
    addressInput: Locator,
    manualAddress: string,
    description = 'address',
    sectionContainer: Locator = this.page.locator('#editEntityModal')
  ): Promise<string> {
    logger.info(`Filling ${description} via GPS lookup if available`);
    const gpsButton = this.getGpsAddressTrigger(sectionContainer);
    // WHY: fail loud, not silent (2026-07-16 hardening) — if this ever
    // resolves to more than one element, scoping has regressed (a new
    // trigger was added inside the same section, or the wrong/too-broad
    // container was passed in). Silently clicking `.first()` would risk
    // acting on the wrong field's trigger with no visible symptom.
    const gpsCount = await gpsButton.count();
    if (gpsCount > 1) {
      throw new Error(
        `${description}: expected at most one "Get GPS Address" trigger within the given section container, found ${gpsCount} — scope sectionContainer more tightly`
      );
    }
    const gpsVisible = gpsCount === 1 && (await gpsButton.isVisible().catch(() => false));
    if (gpsVisible) {
      await this.click(gpsButton, `Get GPS Address button (${description})`);
      // B6: the click's consequence is the search box, or the add-on upsell dialog described below
      await this.gpsAddressSearchInput()
        .or(this.page.locator('text=purchase').first())
        .first()
        .waitFor({ state: 'visible', timeout: config.timeouts.expect })
        .catch(() => {
          throw new Error(
            `${description}: neither the GPS address search box nor the add-on dialog appeared after clicking "Get GPS Address"`
          );
        });
      // WHY: Kylas gates this feature behind a paid "Field Sales" addon on
      // some accounts/environments — confirmed live (Meetings module) this
      // shows a purchase-upsell dialog instead of the search box. Detect it
      // and fall through to manual entry rather than hanging on a search
      // input that will never appear.
      const addonDialog = await this.page
        .locator('text=purchase')
        .first()
        .isVisible()
        .catch(() => false);
      if (!addonDialog) {
        // WHY: the search API needs a real place-name fragment, not the
        // full manual address string — first comma-segment, capped short,
        // mirrors MeetingsPage's proven approach.
        const citySearch = manualAddress.split(',')[0].trim().substring(0, 10);
        await this.gpsAddressSearchInput().fill(citySearch);
        await this.page
          .waitForSelector('.autocomplete-prediction', { timeout: 5000 })
          .catch(() => null);
        const predictionsVisible = await this.gpsAddressPrediction()
          .isVisible()
          .catch(() => false);
        if (predictionsVisible) {
          await this.gpsAddressPrediction().click();
          // B6: the picked prediction is committed when the address input holds a value
          await expect(addressInput, `${description}: the GPS prediction should fill the address input`).not.toHaveValue('', {
            timeout: config.timeouts.expect,
          });
          const gpsValue = await addressInput.inputValue();
          logger.success(`GPS ${description} selected: ${gpsValue}`);
          return gpsValue;
        }
      }
    }
    await this.fill(addressInput, manualAddress, description);
    logger.info(`Manual ${description} entered: ${manualAddress}`);
    return manualAddress;
  }

  // ─── Product/Lookup Row Helpers (generic — reusable across entities/modules) ─────
  // WHY these live here rather than in ProductsAndServicesPage/DealsPage/
  // QuotationsPage: the design explicitly calls for generalized, locator-
  // parameterized helpers (not hardcoded to "the product field") so the next
  // module that needs the same interaction shape reuses these unchanged — the
  // same reuse reasoning already applied to selectLookupCustomField() and
  // selectRandomFromMultiValueReactSelect() above. Deals' and Quotations'
  // product-row "Add New" trigger is confirmed to share the identical
  // `span.add-new-product` selector; the row-search-then-select mechanic is
  // confirmed identical on both (Deals differs only in lacking Quotations'
  // row-indexed quantity/price/discount inputs, which is irrelevant to these
  // generic helpers — they only ever touch the product-id search control).

  /**
   * Adds a new product row to a Deal/Quotation form and searches for a
   * product by exact name.
   *
   * @param addRowTrigger The module's "Add New" product-row button (e.g.
   *                       `span.add-new-product`).
   * @param searchInput   The newly-added row's product search `<input>` —
   *                       NOT its ancestor control. This method derives the
   *                       control internally via the same
   *                       `xpath=ancestor::div[contains(@class,"is-invalid__control")]`
   *                       pattern already used by selectLookupCustomField().
   * @param optionList    The menu-scoped options locator (e.g.
   *                       `.is-invalid__menu .is-invalid__option`) — never the
   *                       page-wide `.is-invalid__option` (the documented
   *                       Issue-1 flake source).
   * @param name          Exact product name to search for and select.
   * @param expectFound
   *   `true`  → search, click the matching option, assert it renders as the
   *             row's selected value.
   *   `false` → search, assert NO matching option renders, then STOP. Caller
   *             must NOT proceed to save — the row is left intentionally
   *             incomplete, and saving an empty product row triggers an
   *             unrelated validation error. This method's contract for
   *             `expectFound: false` is "assert absence only," nothing more.
   */
  async addProductRowAndSearchByName(
    addRowTrigger: Locator,
    searchInput: Locator,
    optionList: Locator,
    name: string,
    expectFound: boolean,
    beforeSearch?: (rowControl: Locator) => Promise<void>
  ): Promise<void> {
    await this.click(addRowTrigger, 'Add New product row');
    const control = searchInput.locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
    if (beforeSearch) {
      // opt-in guard only (Quotations); existing callers' behaviour is unchanged
      await control.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      await beforeSearch(control);
    }
    // WHY click the control div, not the input: the "Search ..." placeholder
    // overlays the input and intercepts pointer events on first open — the
    // same confirmed race as selectLookupCustomField() and this app's own
    // Category/Units controls (live-confirmed 2026-08-10 on the Products &
    // Services create form).
    await this.click(control, `product row search control: ${name}`);

    if (expectFound) {
      await this.fillSearchAndWaitForOptions(
        searchInput,
        optionList,
        name,
        `Product row search: ${name}`
      );
      const exactOption = optionList
        .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(name)}\\s*$`) })
        .first();
      await exactOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      await exactOption.click();
      await this.ensureReactSelectMenuClosed(`Product row search: ${name}`, control);
      await expect(
        control,
        `Product row: expected "${name}" to render as the selected value after selection`
      ).toContainText(name, { timeout: config.timeouts.expect });
      logger.success(`Product row: selected "${name}"`);
      return;
    }

    // expectFound === false: assert absence, then stop.
    //
    // WHY arm a response wait BEFORE typing (mirrors
    // assertLookupCustomFieldOptionAbsent()'s identical reasoning): a
    // Playwright `toBeHidden()` check against a locator with ZERO current DOM
    // matches resolves TRUE INSTANTLY — "no elements matching = hidden" is
    // trivially satisfied the moment we check, with no polling wait at all,
    // regardless of the timeout passed in. Without first confirming the async
    // search actually returned, we'd get a false pass the instant we check —
    // before the (possibly slower) live lookup has had any chance to reveal
    // the option. Arm the wait before typing so the response event can't be
    // missed.
    //
    // WHY this specific URL pattern (`/v1/products/(search|lookup)`): the
    // Products module's OWN list/create/duplicate-check flows are confirmed
    // live to use `/v1/products/search` (POST) and `/v1/products/lookup`
    // (GET) — see docs/known-issues/products-and-services.md's live-investigation
    // entry. This module's own async product search is a strong, but NOT
    // independently network-captured, inference that the embedded row search
    // reuses one of these same two endpoints (Kylas's own convention is one
    // shared lookup endpoint per entity, reused across every embedding
    // context — the same convention selectLookupCustomField()/
    // selectRandomFromSearchableReactSelect() already rely on for Company/
    // Contact lookups). Flagged here as inferred hardening, not a proven
    // fact — verify live the first time this `expectFound: false` path
    // actually runs (Batch 8's inactive-product-absence tests), and widen/
    // correct this pattern then if the real embedded search hits something
    // else. Scoped to the real versioned path per rule 15 — never a bare
    // substring, and this pattern cannot match an unrelated `/reports/` call.
    const searchReturned = this.page
      .waitForResponse((res) => /\/v1\/products\/(search|lookup)(\?|$)/i.test(res.url()), {
        timeout: config.timeouts.expect,
      })
      .catch(() => null);
    await searchInput.fill(name);
    await searchReturned;
    const namedOption = optionList.filter({
      hasText: new RegExp(`^\\s*${this.escapeRegExp(name)}\\s*$`),
    });
    await expect(
      namedOption,
      `Product row: "${name}" should NOT be selectable (expected inactive/excluded)`
    ).toBeHidden({ timeout: config.timeouts.expect });
    logger.success(`Product row: confirmed "${name}" is not selectable, as expected`);
  }

  /**
   * Removes a product row from a Deal/Quotation form.
   *
   * WHY not called by any test written so far: per the design, this exists
   * for any FUTURE test that needs to check-absence-then-continue-with-the-
   * rest-of-the-form (the current inactive-product-absence tests deliberately
   * stop after asserting absence — see addProductRowAndSearchByName()'s own
   * `expectFound: false` contract — because continuing to save with an empty
   * row triggers an unrelated validation error).
   *
   * WHY this exact selector: confirmed live (2026-08-10) against a real
   * Deal's product row — the remove trigger is a bare FontAwesome icon,
   * `<i class="fas fa-times pr-2 pt-2 cursor-pointer">`, a sibling of the
   * row's Total field, NOT a `<button>`/`<svg>` and with no
   * "remove"/"delete" wording anywhere in its class or attributes — the
   * original guessed selector (button/aria-label/class-name-based) would
   * never have matched this real element. Scoped to `i.fa-times` within the
   * given row (not page-wide) since react-select's own clear-indicator
   * icons elsewhere in the row are real `<svg>` elements, not `<i>`, so
   * there's no collision risk from broadening slightly to any `fa-times`
   * icon inside this specific row.
   *
   * @param rowLocator The specific row to remove (e.g. a row wrapper `div`/`tr`
   *                    scoped to one product line item).
   */
  async removeProductRow(rowLocator: Locator): Promise<void> {
    const removeTrigger = rowLocator.locator('i.fa-times.cursor-pointer').first();
    const triggerCount = await removeTrigger.count();
    if (triggerCount === 0) {
      throw new Error(
        'removeProductRow: no remove/delete trigger found within the given row locator — ' +
          'this selector is unverified against the live DOM (see method comment); confirm the ' +
          'real element live before relying on this method.'
      );
    }
    await this.click(removeTrigger, 'remove product row');
    await rowLocator.waitFor({ state: 'hidden', timeout: config.timeouts.expect }).catch(() => {
      /* row may already be fully detached rather than merely hidden */
    });
    logger.success('Product row removed');
  }

  /**
   * Generic async-search-then-select, for lookup fields that filter as you
   * type (e.g. Lead's Requirement-section "Products or Services" field).
   * Different mechanic from addProductRowAndSearchByName() above — this is a
   * single lookup input with its own options menu, not a row-based list.
   *
   * WHY this takes raw locators rather than a field-name string (unlike
   * selectLookupCustomField()): this is the non-custom-field counterpart —
   * it must work for a plain, always-present control like Lead's Products
   * field, which has no `cf<Name>` custom-field id to key off. Any future
   * module's own plain lookup field reuses this unchanged.
   *
   * WHY the search term is the first word of `name`, not the full string:
   * mirrors LeadsPage.fillLeadLookupCustomFields()'s own
   * `name.trim().split(/\s+/)[0]` pattern exactly — the live server search
   * matches a single token, and typing a full multi-word name can return
   * zero results even though an exact-text option match on the full name
   * would otherwise succeed once results are showing.
   *
   * WHY `expectFound` (added 2026-08-10, for Lead's Products-field
   * inactive-fixture-absence check): mirrors
   * addProductRowAndSearchByName()'s identical contract — `false` types the
   * FULL name (not just the first token, unlike the found path) and asserts
   * it never becomes selectable, then stops; it never proceeds to select
   * anything, since a caller checking absence has nothing valid to select.
   * The absence-path's response-wait URL pattern
   * (`/v1/products/(search|lookup)`) is confirmed live (2026-08-10, via a
   * real network capture on Lead's own Products field:
   * `GET /v1/products/lookup?q=name:...`) to be the same endpoint
   * addProductRowAndSearchByName() already targets — not a fresh guess.
   *
   * @param lookupInput The lookup field's own `<input>` (its ancestor control
   *                     is derived internally, same as
   *                     addProductRowAndSearchByName()).
   * @param optionList  The menu-scoped options locator.
   * @param name        Exact option text to select (or to assert absent).
   * @param expectFound `true` → search+select+assert-selected; `false` →
   *                     assert absence only, then stop.
   */
  async searchAndSelectByName(
    lookupInput: Locator,
    optionList: Locator,
    name: string,
    expectFound: boolean
  ): Promise<void> {
    const control = lookupInput.locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
    // WHY click the control div, not the input: identical confirmed race as
    // selectLookupCustomField() and addProductRowAndSearchByName() above.
    await this.click(control, `lookup control: ${name}`);

    if (expectFound) {
      // WHY search with the FULL name, not just its first word (fixed
      // 2026-08-23, real PS10 recurrence investigated live — see
      // .claude/product-search-index-lag-investigation.md): the original
      // `name.trim().split(/\s+/)[0]` was suspected but NOT actually caused
      // by search-index lag. Confirmed live via a direct diagnostic against
      // the real backend: searching this method's ONLY current caller's
      // typical search term (`[QA-Auto]`, the fixed prefix every Products &
      // Services test fixture shares, per this module's own "fixtures are
      // never deleted, real accumulation over time" design) returned
      // exactly 50 results — a hard backend page-size cap — sorted
      // alphabetically by product name, with the actual target fixture NOT
      // among them. Searching the SAME target's full name returned exactly
      // 1 result: the exact fixture. A shared, non-discriminating prefix
      // token gets crowded out by an ever-growing accumulated pool as this
      // environment's product data grows (rule 20) — this was never a
      // freshness/indexing-speed problem. The full name is exactly what the
      // sibling `addProductRowAndSearchByName()` already searches with
      // successfully for the same fixtures on Deals/Quotations — mirroring
      // that proven, working pattern rather than inventing a new one.
      //
      // WHY this superseded a different, independently-found "search by
      // the LAST word instead" fix for the identical bug (found one day
      // earlier, same root cause, same live-confirmed evidence quality —
      // fixture names put the accumulating shared tag first and a genuinely
      // unique timestamp suffix last): resolved in favor of the full-name
      // approach during a merge, on the deciding evidence that the
      // last-word fix had never actually been exercised by any real test
      // run — it was introduced in the exact commit whose own next CI run
      // (sandbox Build #144) failed before ever reaching this code path,
      // and no verification trial for it exists anywhere in this
      // codebase's history — versus the full-name fix's 21/21 real live
      // trials, including the exact fresh-fixture-creation scenario that
      // originally failed. Matching the sibling method's already-proven
      // convention was the secondary reason, not the deciding one.
      await this.fillSearchAndWaitForOptions(
        lookupInput,
        optionList,
        name,
        `Search and select: ${name}`
      );
      const exactOption = optionList
        .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(name)}\\s*$`) })
        .first();
      await exactOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      await exactOption.click();
      await this.ensureReactSelectMenuClosed(`Search and select: ${name}`, control);
      logger.success(`Search and select: selected "${name}"`);
      return;
    }

    // expectFound === false: assert absence, then stop. See
    // addProductRowAndSearchByName()'s identical branch for the full
    // reasoning on arming the response wait BEFORE typing.
    const searchReturned = this.page
      .waitForResponse((res) => /\/v1\/products\/(search|lookup)(\?|$)/i.test(res.url()), {
        timeout: config.timeouts.expect,
      })
      .catch(() => null);
    await lookupInput.fill(name);
    await searchReturned;
    const namedOption = optionList.filter({
      hasText: new RegExp(`^\\s*${this.escapeRegExp(name)}\\s*$`),
    });
    await expect(
      namedOption,
      `Lookup: "${name}" should NOT be selectable (expected inactive/excluded)`
    ).toBeHidden({ timeout: config.timeouts.expect });
    logger.success(`Lookup: confirmed "${name}" is not selectable, as expected`);
  }

  /** The display name of `role` (userNames.json, else GET /v1/users/me with that role's token; throws by name, never reads this page). */
  async getLoggedInUserName(role: 'admin' | 'restricted' = 'restricted'): Promise<string> {
    return resolveUserDisplayName(role);
  }

  // ─── Hide Empty Fields Helpers (generic — reusable across entities/modules) ─────
  // WHY these live here, not per-module: the toggle button itself
  // (`#hide-empty-fields-toggle-btn`, `data-original-title="Hide empty fields"`)
  // and its two core mechanics — a tab that is 100% empty collapses entirely,
  // while a tab with at least one populated field stays visible with only its
  // OWN empty fields hidden — are confirmed IDENTICAL live across every
  // module verified so far (Leads, Contacts, Companies, Deals, Tasks,
  // Meetings, Call Logs). Quotations is a confirmed, deliberate exception:
  // it has no tabs at all (a flat single-page layout), so only the
  // field-level helpers apply there — never assertTabHidden/assertTabVisible.
  // A field explicitly set to numeric 0 (e.g. Quotation's Additional
  // Discount/Tax/Adjustment) is treated by the app as "has a value," NOT
  // empty — never assert a 0-valued field is hidden.
  // Relationship-list-card widgets (e.g. "Related Deals," "Associated
  // Contacts," "Pending Activities," Deal's pipeline-attachment card) are
  // architecturally separate from this toggle and are NEVER hidden by it,
  // regardless of empty/populated state — these helpers only ever target
  // genuine detail-page FIELD labels/tabs, never those cards.

  async toggleHideEmptyFields(): Promise<void> {
    const toggle = this.page.locator('#hide-empty-fields-toggle-btn');
    await this.click(toggle, 'Hide Empty Fields toggle');
  }

  async isHideEmptyFieldsToggleOn(): Promise<boolean> {
    const toggle = this.page.locator('#hide-empty-fields-toggle-btn');
    const pressed = await toggle.getAttribute('aria-pressed').catch(() => null);
    return pressed === 'true';
  }

  // WHY exact-text count rather than a single toBeHidden(): a hidden field's
  // label is removed from the DOM entirely (not just CSS-hidden), so the most
  // reliable "confirmed gone" check is a zero count of the exact label text —
  // matches the pattern already proven live across all 8 modules'
  // investigation (getByText(label, {exact:true}).count()).
  // WHY expect.poll(), not a one-shot count (fixed 2026-09-08, found via
  // pre-commit hook sweep): a bare `.count()` reads the DOM exactly once with
  // no auto-retry, racing a just-fired tab-switch/toggle-click re-render —
  // callers were papering over this with a blind fixed-duration sleep
  // beforehand (the actual pre-commit-hook violation). Polling the count itself is the
  // real fix, at the one shared helper, not at every call site.
  async assertFieldLabelHidden(label: string): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect
        .poll(() => this.page.getByText(label, { exact: true }).count(), {
          timeout: config.timeouts.expect,
          message: `Expected field label "${label}" to be hidden (0 occurrences) after the Hide Empty Fields toggle`,
        })
        .toBe(0);
    });
    logger.success(`Confirmed field "${label}" is hidden`);
  }

  async assertFieldLabelVisible(label: string): Promise<void> {
    const locator = this.page.getByText(label, { exact: true }).first();
    await this.withSessionExpiryRecovery(() =>
      expect(
        locator,
        `Expected field label "${label}" to be visible, but it never appeared`
      ).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(`Confirmed field "${label}" is visible`);
  }

  // WHY a Quotation-incompatible helper (tabs only exist on the other 7
  // modules): callers must never invoke this for Quotations — see this
  // section's header comment.
  private readonly hideEmptyFieldsTabLocator = (tabText: string): Locator =>
    this.page.locator('a.nav-item.nav-link, a.nav-link').filter({ hasText: tabText });

  // WHY expect.poll() — same reasoning as assertFieldLabelHidden() above: a
  // one-shot `.count()` raced the toggle-click re-render, masked previously
  // by a call-site blind fixed-duration sleep.
  async assertTabHiddenWhenFullyEmpty(tabText: string): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect
        .poll(() => this.hideEmptyFieldsTabLocator(tabText).count(), {
          timeout: config.timeouts.expect,
          message: `Expected tab "${tabText}" to be hidden (fully empty) after the Hide Empty Fields toggle`,
        })
        .toBe(0);
    });
    logger.success(`Confirmed tab "${tabText}" is hidden (fully empty)`);
  }

  async assertTabVisible(tabText: string): Promise<void> {
    const tab = this.hideEmptyFieldsTabLocator(tabText);
    await this.withSessionExpiryRecovery(() =>
      expect(
        tab,
        `Expected tab "${tabText}" to remain visible (has at least one populated field)`
      ).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(`Confirmed tab "${tabText}" remains visible`);
  }
}
