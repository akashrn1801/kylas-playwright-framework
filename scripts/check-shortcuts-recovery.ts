/** `npm run check:shortcuts-recovery`: the bounded start-up 429 recovery of the shortcuts tests (ADR 0023, KI-83): what counts, the cap (no browser, no network). */
import {
  CREATE_LEAD_RETRY_INTERVALS_MS,
  DEFAULT_RETRY_DELAY_MS,
  FORBIDDEN_HOME_PATTERN,
  MAX_RECOVERY_ATTEMPTS,
  MAX_RETRY_AFTER_MS,
  StartupRejection,
  describeRejections,
  isHttp429Error,
  kylasHostsFrom,
  parseRetryAfterMs,
  recoveryDelayMs,
  shouldRecover,
  startupRejectionFrom,
} from '../src/modules/shortcuts/startupRecovery';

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
check(shouldRecover({ forbiddenShowing: true, rejections: one, attempt: 1 }), 'ForbiddenHome + a start-up 429 + attempts left: recover', '');
check(!shouldRecover({ forbiddenShowing: true, rejections: [], attempt: 1 }), 'ForbiddenHome WITHOUT a start-up 429 still fails', '');
check(!shouldRecover({ forbiddenShowing: false, rejections: one, attempt: 1 }), 'a start-up 429 WITHOUT ForbiddenHome still fails', '');
check(shouldRecover({ forbiddenShowing: true, rejections: one, attempt: MAX_RECOVERY_ATTEMPTS - 1 }), 'the second load may still recover', '');
check(!shouldRecover({ forbiddenShowing: true, rejections: one, attempt: MAX_RECOVERY_ATTEMPTS }), `after ${MAX_RECOVERY_ATTEMPTS} loads it stops`, '');

// the cap, simulated the way ShortcutsPage.waitReadyWithRecovery loops: a load that always fails the same way
let loads = 0;
let recoveries = 0;
for (let attempt = 1; ; attempt++) {
  loads++;
  if (!shouldRecover({ forbiddenShowing: true, rejections: one, attempt })) break;
  recoveries++;
}
check(loads === MAX_RECOVERY_ATTEMPTS && recoveries === MAX_RECOVERY_ATTEMPTS - 1, `a load that never recovers is tried ${MAX_RECOVERY_ATTEMPTS} times with ${MAX_RECOVERY_ATTEMPTS - 1} recoveries`, `loads=${loads} recoveries=${recoveries}`);

// the wait and the message
check(recoveryDelayMs([{ endpoint: '/v1/tenants', status: 429, retryAfterMs: 2000 }, { endpoint: '/v1/users/me', status: 429, retryAfterMs: 4000 }], 1) === 4000, 'the delay is the longest Retry-After', '');
check(recoveryDelayMs(one, 2) === DEFAULT_RETRY_DELAY_MS * 2, 'without a Retry-After the delay is the default times the attempt', String(recoveryDelayMs(one, 2)));
const named = describeRejections([...one, ...one, { endpoint: '/v1/tenants', status: 429 }]);
check(named === '/v1/users/me 429, /v1/tenants 429', 'the message names each endpoint and status once', named);

// createLead's retry is for HTTP 429 only
check(isHttp429Error(new Error('createLead failed: HTTP 429 {"message":"Too many requests"}')), 'a createLead HTTP 429 error is retried', '');
check(!isHttp429Error(new Error('createLead failed: HTTP 400 {}')) && !isHttp429Error(new Error('createLead failed: HTTP 500 {}')), 'a 400 or 500 is not retried', '');
check(!isHttp429Error(new Error('createLead failed: HTTP 4290 {}')) && !isHttp429Error(new Error('Test data collision: a lead with e-mail x exists')), 'HTTP 4290 and a data collision are not retried', '');
check(!isHttp429Error(new Error('apiRequestContext.fetch: getaddrinfo ENOTFOUND api-stage.sling-dev.com')), 'a transport error is not retried', '');

// createLead's poll: attempts = intervals + 1 = the cap (the attempt after the last interval is the last one)
check(CREATE_LEAD_RETRY_INTERVALS_MS.length === MAX_RECOVERY_ATTEMPTS - 1, `createLead polls ${MAX_RECOVERY_ATTEMPTS - 1} intervals for ${MAX_RECOVERY_ATTEMPTS} attempts`, CREATE_LEAD_RETRY_INTERVALS_MS.join(','));
check(CREATE_LEAD_RETRY_INTERVALS_MS.every((ms) => ms > 0 && ms <= MAX_RETRY_AFTER_MS), 'every createLead interval is positive and within the Retry-After cap', CREATE_LEAD_RETRY_INTERVALS_MS.join(','));

process.stdout.write(failed === 0 ? '\ncheck:shortcuts-recovery — all checks passed\n' : `\ncheck:shortcuts-recovery — ${failed} failed\n`);
process.exitCode = failed === 0 ? 0 : 1;
