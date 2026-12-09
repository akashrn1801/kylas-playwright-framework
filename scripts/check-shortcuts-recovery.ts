/** `npm run check:shortcuts-recovery`: the bounded 429 recovery of the shortcuts tests (ADR 0023 and 0024, KI-83): what counts, the waits, the limits on a fake clock, and waitForRecordSearchable keeping the real error (no browser, no network). */
import {
  CLEANUP_ATTEMPTS,
  CLEANUP_WAIT_MS,
  FORBIDDEN_HOME_PATTERN,
  MAX_RATE_LIMIT_RETRIES,
  MAX_RETRY_AFTER_MS,
  RATE_LIMIT_BUDGET_MS,
  RATE_LIMIT_RESERVE_MS,
  RATE_LIMIT_WAITS_MS,
  RateLimitAttempt,
  RateLimitBudget,
  StartupRejection,
  apiAttempt,
  cleanupOnRateLimit,
  describeRejections,
  isHttp429Error,
  kylasHostsFrom,
  longestRetryAfterMs,
  parseRetryAfterMs,
  retryOnRateLimit,
  shouldRecover,
  startupRejectionFrom,
} from '../src/modules/shortcuts/startupRecovery';
import { waitForRecordSearchable } from '../src/utils/waitForRecordSearchable';

let failed = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}\n`);
  if (!ok) failed++;
};

const NOW = Date.parse('2026-12-07T10:00:00Z');
const hosts = kylasHostsFrom('https://app-stage.sling-dev.com', 'https://api-stage.sling-dev.com/', '', 'not a url', 'https://API-STAGE.sling-dev.com');
const rejection = (url: string, status = 429, retryAfter?: string): StartupRejection | null => startupRejectionFrom({ url, status, retryAfter }, hosts, NOW);

// hosts
check(hosts.length === 2 && hosts.includes('app-stage.sling-dev.com') && hosts.includes('api-stage.sling-dev.com'), 'kylasHostsFrom keeps the two Kylas hosts once, lower-case, and skips empty or invalid urls', hosts.join(','));

// what counts
for (const path of ['/v1/users/me', '/v1/users/me/settings', '/v1/users/me/permissions', '/v1/tenants', '/v1/entities/label']) {
  const r = rejection(`https://api-stage.sling-dev.com${path}`);
  check(r !== null && r.endpoint === path && r.status === 429, `a 429 on the Kylas API ${path} counts`, JSON.stringify(r));
}
check(rejection('https://api-stage.sling-dev.com/v1/tenants?x=1') !== null, 'the query string does not matter', '');
check(rejection('https://API-STAGE.sling-dev.com/v1/tenants') !== null, 'the host compare ignores case', '');

// third parties and look-alikes are never counted
check(rejection('https://o4507785857335296.ingest.us.sentry.io/api/4508368897114112/envelope/') === null, 'a Sentry ingest 429 is ignored', '');
check(rejection('https://o4506941812375552.ingest.us.sentry.io/api/4506941814472704/envelope/') === null, 'the other Sentry project 429 is ignored', '');
check(rejection('https://app-stage.sling-dev.com/cdn-cgi/rum') === null, 'a Cloudflare RUM path on the app host is not a start-up call', '');
check(rejection('https://sentry.io/v1/users/me') === null, 'a third-party host with a start-up PATH is ignored', '');
check(rejection('https://api-stage.sling-dev.com.evil.example/v1/users/me') === null, 'a look-alike host (Kylas name as a prefix) is ignored', '');
check(rejection('https://evil.example/https://api-stage.sling-dev.com/v1/users/me') === null, 'a Kylas url inside another url is ignored', '');
check(rejection('https://api-stage.sling-dev.com/v1/leads') === null, 'a 429 on a Kylas call that is not a start-up call is ignored', '');
check(rejection('https://api-stage.sling-dev.com/v1/users/me', 200) === null, 'a 200 on a start-up call is ignored', '');
check(rejection('https://api-stage.sling-dev.com/v1/users/me', 500) === null, 'a 500 on a start-up call is ignored', '');
check(rejection('::::') === null, 'an unparsable url is ignored', '');

// Retry-After
check(parseRetryAfterMs('3', NOW) === 3000, 'Retry-After "3" is 3000 ms', String(parseRetryAfterMs('3', NOW)));
check(parseRetryAfterMs('999', NOW) === MAX_RETRY_AFTER_MS, 'a long Retry-After is capped', String(parseRetryAfterMs('999', NOW)));
check(parseRetryAfterMs(new Date(NOW + 5000).toUTCString(), NOW) === 5000, 'an HTTP-date Retry-After is read', String(parseRetryAfterMs(new Date(NOW + 5000).toUTCString(), NOW)));
check(parseRetryAfterMs(new Date(NOW - 5000).toUTCString(), NOW) === 0, 'a past HTTP-date is 0 ms', String(parseRetryAfterMs(new Date(NOW - 5000).toUTCString(), NOW)));
check(parseRetryAfterMs('soon', NOW) === undefined && parseRetryAfterMs(undefined, NOW) === undefined, 'a missing or unreadable Retry-After is undefined', '');
check(rejection('https://api-stage.sling-dev.com/v1/tenants', 429, '2')?.retryAfterMs === 2000, 'the rejection carries its Retry-After', '');

// the ForbiddenHome test
check(FORBIDDEN_HOME_PATTERN.test('Kylas\nForbidden\nHome'), 'a line that is exactly "Forbidden" is ForbiddenHome', '');
check(!FORBIDDEN_HOME_PATTERN.test('Forbidden to edit this lead') && !FORBIDDEN_HOME_PATTERN.test('Leads\nLoading...'), 'other text is not ForbiddenHome', '');

// when to recover
const one: StartupRejection[] = [{ endpoint: '/v1/users/me', status: 429 }];
check(shouldRecover({ forbiddenShowing: true, rejections: one }), 'ForbiddenHome + a start-up 429: recover', '');
check(!shouldRecover({ forbiddenShowing: true, rejections: [] }), 'ForbiddenHome WITHOUT a start-up 429 still fails', '');
check(!shouldRecover({ forbiddenShowing: false, rejections: one }), 'a start-up 429 WITHOUT ForbiddenHome still fails', '');

// the message
const named = describeRejections([...one, ...one, { endpoint: '/v1/tenants', status: 429 }]);
check(named === '/v1/users/me 429, /v1/tenants 429', 'the message names each endpoint and status once', named);
check(longestRetryAfterMs([{ endpoint: '/v1/tenants', status: 429, retryAfterMs: 2000 }, { endpoint: '/v1/users/me', status: 429, retryAfterMs: 4000 }]) === 4000, 'the longest Retry-After wins', '');
check(longestRetryAfterMs(one) === undefined, 'no Retry-After: undefined (the table decides)', '');
check(isHttp429Error(new Error('createLead failed: HTTP 429 {"message":"Too many requests"}')), 'a createLead HTTP 429 error is a 429', '');
check(!isHttp429Error(new Error('createLead failed: HTTP 500 {}')) && !isHttp429Error(new Error('createLead failed: HTTP 4290 {}')), 'a 500 and HTTP 4290 are not 429s', '');

// the policy numbers
check(RATE_LIMIT_WAITS_MS.join(',') === '2000,6000,15000,22000,28000' && MAX_RATE_LIMIT_RETRIES === 5, 'waits 2, 6, 15, 22, 28 s and at most 5 retries', RATE_LIMIT_WAITS_MS.join(','));
check(RATE_LIMIT_BUDGET_MS === 75_000 && RATE_LIMIT_RESERVE_MS === 30_000 && MAX_RETRY_AFTER_MS === 30_000, 'budget 75 s, reserve 30 s, Retry-After cap 30 s', '');
check(CLEANUP_ATTEMPTS === 2 && CLEANUP_WAIT_MS === 8_000, 'cleanup: 2 attempts, 8 s apart', '');

// ── the fake clock ─────────────────────────────────────────────────────────────────────────────────────────────────
// Virtual milliseconds since the test started. `wait` advances it; an attempt may take time (a page load takes 6 s).
const TEST_TIMEOUT_MS = 120_000;
interface Sim {
  t: number;
  logs: string[];
  waits: number[];
  budget: RateLimitBudget;
  deps: Parameters<typeof retryOnRateLimit>[0];
}
function sim(startAt = 0, label = 'POST /leads', recoveredPrefix = 'recovered from HTTP 429 on'): Sim {
  const state = { t: startAt, logs: [] as string[], waits: [] as number[] } as Sim;
  state.budget = new RateLimitBudget(() => state.t, () => TEST_TIMEOUT_MS - state.t);
  state.deps = {
    budget: state.budget,
    wait: async (ms: number) => {
      state.waits.push(ms);
      state.t += ms;
    },
    warn: (text: string) => state.logs.push(text),
    recoveredPrefix,
    label,
  };
  return state;
}
const failureOf = async (run: () => Promise<unknown>): Promise<Error | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error as Error;
  }
};

// an endpoint that answers 429 until `until` ms and 200 after; every call is recorded
const endpoint = (s: Sim, until: number, status = 429) => {
  const calls: Array<{ at: number; status: number }> = [];
  const call = async (): Promise<RateLimitAttempt<{ status: number }>> => {
    const answered = s.t < until ? status : 200;
    calls.push({ at: s.t, status: answered });
    return apiAttempt('/leads', { status: answered });
  };
  return { calls, call };
};
// a page load: takes 6 s, ForbiddenHome with a start-up 429 until `until`, then ready
const pageLoad = (s: Sim, until: number, rejections: readonly StartupRejection[] = one) => {
  const starts: number[] = [];
  const call = async (): Promise<RateLimitAttempt<void>> => {
    starts.push(s.t);
    const failing = s.t < until;
    s.t += 6_000;
    return failing ? { done: false, rejections, error: new Error('header palette-key hint not visible') } : { done: true, value: undefined };
  };
  return { starts, call };
};

// the OLD policy, kept here only as the thing that failed: 3 attempts, waits 1 s then 2 s, nothing else
async function oldPolicy(attemptAt: (t: number) => { ok: boolean; takes: number }): Promise<{ ok: boolean; attempts: number; t: number }> {
  let t = 0;
  const waits = [1_000, 2_000];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = attemptAt(t);
    t += r.takes;
    if (r.ok) return { ok: true, attempts: attempt, t };
    if (attempt < 3) t += waits[attempt - 1];
  }
  return { ok: false, attempts: 3, t };
}

async function main(): Promise<void> {
  // the burst: 429 until 65 s
  const oldApi = await oldPolicy((t) => ({ ok: t >= 65_000, takes: 0 }));
  check(!oldApi.ok && oldApi.attempts === 3, 'OLD policy (3 attempts, 1 s and 2 s): API calls FAIL on a 429 that lasts until 65 s', JSON.stringify(oldApi));
  const oldPage = await oldPolicy((t) => ({ ok: t >= 65_000, takes: 6_000 }));
  check(!oldPage.ok && oldPage.attempts === 3, 'OLD policy: page loads (6 s each) FAIL on a 429 that lasts until 65 s', JSON.stringify(oldPage));

  const api = sim();
  const apiEndpoint = endpoint(api, 65_000);
  const apiFailure = await failureOf(() => retryOnRateLimit(api.deps, apiEndpoint.call));
  check(!apiFailure && apiEndpoint.calls.length === 6 && apiEndpoint.calls[5].at === 73_000, 'NEW: API calls succeed on attempt 6 at 73 s', `${apiFailure?.message ?? ''} ${JSON.stringify(apiEndpoint.calls)}`);
  check(api.waits.join(',') === '2000,6000,15000,22000,28000', 'NEW: the waits were 2, 6, 15, 22, 28 s', api.waits.join(','));
  check(api.logs.includes('recovered from HTTP 429 on POST /leads, attempt 6'), 'the "recovered from ... 429" log text is kept', api.logs.join(' | '));
  check(api.logs.includes('rate-limit wait 2 s before attempt 2 (budget 2 of 75 s)') && api.logs.includes('rate-limit wait 28 s before attempt 6 (budget 73 of 75 s)'), 'the "rate-limit wait N s before attempt K (budget x of 75 s)" lines are logged', api.logs.join(' | '));
  check(api.budget.annotation() === '1 recoveries, 73 s waited', 'the annotation text is "n recoveries, s s waited"', api.budget.annotation());

  const page = sim(0, 'the page load', 'recovered from start-up 429 on');
  const pageRun = pageLoad(page, 65_000);
  const pageFailure = await failureOf(() => retryOnRateLimit(page.deps, pageRun.call));
  check(!pageFailure && pageRun.starts.length === 5 && pageRun.starts[4] === 69_000, 'NEW: page loads succeed on attempt 5 at 69 s', `${pageFailure?.message ?? ''} ${pageRun.starts.join(',')}`);
  check(page.logs.includes('recovered from start-up 429 on the page load, attempt 5'), 'the page keeps "recovered from start-up 429 on ..."', page.logs.join(' | '));

  // a window that does not end in time fails loudly, naming endpoints, statuses and the wait, before the 120 s timeout
  const long = sim();
  const longEndpoint = endpoint(long, 90_000);
  const longFailure = await failureOf(() => retryOnRateLimit(long.deps, longEndpoint.call));
  check(!!longFailure && long.t < TEST_TIMEOUT_MS && longEndpoint.calls.length === 6, 'a 90 s window: API calls fail after 6 attempts, before 120 s', `${long.t} ${longEndpoint.calls.length}`);
  check(!!longFailure && /429/.test(longFailure.message) && /\/leads/.test(longFailure.message) && /73 s waited/.test(longFailure.message), 'the failure names the endpoint, the status and the 73 s waited', longFailure?.message ?? 'did not fail');
  const longPage = sim(0, 'the page load', 'recovered from start-up 429 on');
  const longRun = pageLoad(longPage, 90_000);
  const longPageFailure = await failureOf(() => retryOnRateLimit(longPage.deps, longRun.call));
  check(!!longPageFailure && longPage.t < TEST_TIMEOUT_MS && /\/v1\/users\/me 429/.test(longPageFailure.message), 'a 90 s window: page loads fail loudly (endpoint and status named) before 120 s', `${longPage.t} ${longPageFailure?.message ?? 'did not fail'}`);

  // the 75 s cutoff: a Retry-After of 30 s each time stops at the budget (60 s used, a third wait would make 90 s)
  const cutoff = sim();
  let cutoffCalls = 0;
  const cutoffFailure = await failureOf(() =>
    retryOnRateLimit(cutoff.deps, async () => {
      cutoffCalls++;
      return { done: false, rejections: [{ endpoint: '/leads', status: 429, retryAfterMs: 45_000 }] } as RateLimitAttempt<never>;
    })
  );
  check(cutoffCalls === 3 && cutoff.waits.join(',') === '30000,30000' && /budget used up/.test(cutoffFailure?.message ?? ''), 'the 75 s budget stops a Retry-After of 30 s (capped from 45 s) after 2 waits', `${cutoffCalls} ${cutoff.waits.join(',')} ${cutoffFailure?.message}`);

  // the 30 s reserve: the first 429 comes 50 s into the test; a wait that would leave under 30 s is not started
  const reserve = sim(50_000);
  const reserveEndpoint = endpoint(reserve, 10_000_000);
  const reserveFailure = await failureOf(() => retryOnRateLimit(reserve.deps, reserveEndpoint.call));
  check(!!reserveFailure && /not enough test time left/.test(reserveFailure.message) && reserve.t === 73_000 && TEST_TIMEOUT_MS - reserve.t >= RATE_LIMIT_RESERVE_MS, 'the 30 s reserve: stops at 73 s into a 120 s test, with 47 s left', `${reserve.t} ${reserveFailure?.message}`);

  // Retry-After wins over the table, within the cap
  const ra = sim();
  let raCalls = 0;
  await retryOnRateLimit(ra.deps, async () => {
    raCalls++;
    return raCalls === 1 ? ({ done: false, rejections: [{ endpoint: '/v1/tenants', status: 429, retryAfterMs: 5_000 }] } as RateLimitAttempt<number>) : { done: true, value: 1 };
  });
  check(ra.waits.join(',') === '5000', 'a Retry-After of 5 s is waited instead of the table', ra.waits.join(','));

  // never retried: a 500, any other status, ForbiddenHome without a start-up 429
  const five = sim();
  const fiveEndpoint = endpoint(five, 10_000_000, 500);
  const fiveResult = await retryOnRateLimit(five.deps, fiveEndpoint.call).catch(() => ({ status: -1 }));
  check(fiveResult.status === 500 && fiveEndpoint.calls.length === 1 && five.waits.length === 0, 'a 500 is returned at once: 1 attempt, no wait', JSON.stringify(fiveEndpoint.calls));
  const four = sim();
  const fourEndpoint = endpoint(four, 10_000_000, 400);
  const fourResult = await retryOnRateLimit(four.deps, fourEndpoint.call).catch(() => ({ status: -1 }));
  check(fourResult.status === 400 && fourEndpoint.calls.length === 1 && four.waits.length === 0, 'a 400 is returned at once: 1 attempt, no wait', JSON.stringify(fourEndpoint.calls));
  const forbidden = sim();
  let forbiddenLoads = 0;
  const original = new Error('header palette-key hint not visible');
  const forbiddenFailure = await failureOf(() =>
    retryOnRateLimit(forbidden.deps, async () => {
      forbiddenLoads++;
      const rejections = shouldRecover({ forbiddenShowing: true, rejections: [] }) ? one : [];
      return { done: false, rejections, error: original } as RateLimitAttempt<never>;
    })
  );
  check(forbiddenFailure === original && forbiddenLoads === 1 && forbidden.waits.length === 0, 'ForbiddenHome without a start-up 429: the original error, 1 load, no wait', `${forbiddenLoads}`);

  // cleanup deletes: 2 attempts, 8 s apart, then a warning only
  const clean = sim();
  let cleanCalls = 0;
  const cleaned = await cleanupOnRateLimit({ wait: clean.deps.wait, warn: clean.deps.warn, label: 'DELETE /leads/9' }, async () => {
    cleanCalls++;
    return { status: 429 };
  });
  check(cleanCalls === 2 && clean.waits.join(',') === '8000' && cleaned.status === 429 && clean.logs.some((l) => /answered HTTP 429 on all 2 attempts/.test(l)), 'cleanup delete on a lasting 429: 2 attempts, one 8 s wait, a warning, no throw', `${cleanCalls} ${clean.waits.join(',')} ${clean.logs.join(' | ')}`);
  const cleanOk = sim();
  let okCalls = 0;
  const cleanedOk = await cleanupOnRateLimit({ wait: cleanOk.deps.wait, warn: cleanOk.deps.warn, label: 'DELETE /leads/9' }, async () => ({ status: ++okCalls === 1 ? 429 : 204 }));
  check(cleanedOk.status === 204 && okCalls === 2, 'cleanup delete that recovers on the second attempt returns it', `${okCalls}`);
  let cleanFiveCalls = 0;
  await cleanupOnRateLimit({ wait: cleanOk.deps.wait, warn: cleanOk.deps.warn, label: 'DELETE /leads/9' }, async () => {
    cleanFiveCalls++;
    return { status: 500 };
  });
  check(cleanFiveCalls === 1, 'a cleanup delete answering 500 is not repeated', `${cleanFiveCalls}`);

  // waitForRecordSearchable keeps the real error (E)
  const thrown429 = new Error('globalSearchLeadIds failed: HTTP 429 {"message":"Too many requests"}');
  const keep = await failureOf(() => waitForRecordSearchable({ entity: 'lead', id: 7, request: 'POST /v1/search/global-search', timeoutMs: 2_500, search: async () => { throw thrown429; } }));
  check(!!keep && /HTTP 429/.test(keep.message) && !/KI-43/.test(keep.message) && keep.cause === thrown429, 'a thrown 429 is rethrown with its status, the cause kept, and no KI-43', keep?.message ?? 'did not fail');
  const lag = await failureOf(() => waitForRecordSearchable({ entity: 'lead', id: 7, request: 'POST /v1/search/global-search', timeoutMs: 2_500, search: async () => [1, 2] }));
  check(!!lag && /KI-43/.test(lag.message) && /not searchable after/.test(lag.message), 'a real poll timeout (the id never listed) says KI-43', lag?.message ?? 'did not fail');
  const keepStarted = Date.now();
  // ADR 0030: a thrown 429/5xx is an answer about the environment and the poll goes on (the next check); any OTHER thrown error ends the wait at once
  await failureOf(() => waitForRecordSearchable({ entity: 'lead', id: 7, request: 'r', timeoutMs: 20_000, search: async () => { throw new Error('globalSearchLeadIds failed: HTTP 400 {"code":"x"}'); } }));
  check(Date.now() - keepStarted < 5_000, 'a thrown definitive error (HTTP 400) ends the wait at once (not after the 20 s limit)', `${Date.now() - keepStarted} ms`);
  let transientCalls = 0;
  await waitForRecordSearchable({ entity: 'lead', id: 7, request: 'r', timeoutMs: 10_000, search: async () => { if (++transientCalls < 3) throw thrown429; return [7]; } });
  check(transientCalls === 3, 'two thrown 429s inside the poll do not fail it: the third answer lists the id (ADR 0030)', `${transientCalls}`);
  let ok = 0;
  await waitForRecordSearchable({ entity: 'lead', id: 7, request: 'r', timeoutMs: 2_500, search: async () => (++ok < 2 ? [] : [7]) });
  check(true, 'an id that shows up is accepted', '');

  process.stdout.write(failed === 0 ? '\ncheck:shortcuts-recovery — all checks passed\n' : `\ncheck:shortcuts-recovery — ${failed} failed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stdout.write(`FAIL  the check itself crashed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
