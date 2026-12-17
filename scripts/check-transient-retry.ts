/**
 * Offline proof of the shared retry policy (ADR 0030): the pure policy on a fake clock, and the REAL ApiClient against a local HTTP server
 * that answers 429 / 500 / 503 / resets / slow, with the retry waits recorded instead of slept. Nothing here touches Kylas.
 *
 * Run: npm run check:transient-retry
 */
process.env.ENV = 'qa';
for (const key of ['QA_APP_URL', 'QA_API_BASE_URL']) process.env[key] ||= 'http://127.0.0.1:1';
for (const key of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RESTRICTED_EMAIL', 'QA_RESTRICTED_PASSWORD']) process.env[key] ||= 'offline-check';

import * as http from 'http';
import { AddressInfo } from 'net';
import { APIRequestContext } from '@playwright/test';
import { ApiClient, ApiResult } from '../src/utils/apiClient';
import { retryClock, retryLedger, toRecoveryEvent } from '../src/utils/pressure';
import { RATE_LIMIT_PAGE } from '../src/auth/authManager';
import {
  ConcurrencyGate,
  LatencyWindow,
  MAX_LATENCY_FACTOR,
  MAX_ATTEMPTS,
  MAX_BACKOFF_MS,
  MAX_RETRY_AFTER_MS,
  PressureEvent,
  RetryDeps,
  PREMATURE_CLOSE_CODE,
  PREMATURE_CLOSE_MESSAGE,
  RATE_LIMIT_LADDER_MS,
  RATE_LIMIT_MAX_ATTEMPTS,
  RetryLedger,
  TEST_WAIT_BUDGET_MS,
  SLOW_CALL_MS,
  backoffMs,
  isLookupGet,
  isPrematureCloseOutcome,
  kindOf,
  looksLikeTransportError,
  parseRetryAfterMs,
  runWithRetry,
} from '../src/utils/transientPolicy';
import { summarizePressure } from '../src/notifications/EnvironmentPressure';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total += 1;
  if (!ok) failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}\n`);
};

// ── Part A: the pure policy ────────────────────────────────────────────────────────────────────────────────────────
function partA(): void {
  check(parseRetryAfterMs('3', 0) === 3000, 'A1 Retry-After in seconds is read');
  check(parseRetryAfterMs('999', 0) === MAX_RETRY_AFTER_MS, 'A2 a long Retry-After is capped');
  check(parseRetryAfterMs(new Date(5000).toUTCString(), 1000) === 4000, 'A3 Retry-After as an HTTP date is read');
  check(parseRetryAfterMs('soon', 0) === undefined && parseRetryAfterMs(undefined, 0) === undefined, 'A4 an unreadable or missing Retry-After is undefined');
  const lo = [1, 2, 3, 4].map((n) => backoffMs(n, undefined, () => 0));
  const hi = [1, 2, 3, 4].map((n) => backoffMs(n, undefined, () => 0.999));
  check(lo.join() === '500,1000,2000,4000' && hi.every((v, i) => v >= lo[i] && v < lo[i] * 2), 'A5 backoff grows 1,2,4,8 s with equal jitter (never below half the step)', `${lo} / ${hi}`);
  check(backoffMs(30, undefined, () => 0.999) < MAX_BACKOFF_MS, 'A6 the backoff is capped');
  check(backoffMs(1, 2000, () => 0.5) === 2250 && backoffMs(1, 30000, () => 0.999) === MAX_RETRY_AFTER_MS, 'A7 Retry-After wins over the table, with up to 500 ms of jitter, and stays capped');
  const kinds = [kindOf('GET', '/leads/1'), kindOf('POST', '/leads/search?page=0'), kindOf('POST', '/share-rules/search'), kindOf('POST', '/leads'), kindOf('PUT', '/leads/1'), kindOf('DELETE', '/leads/1'), kindOf('POST', '/quotations'), kindOf('POST', '/search-lists/fetch/lead'), kindOf('POST', '/search/lead?sort=x'), kindOf('POST', '/call-logs/'), kindOf('POST', '/notes/relation')];
  check(kinds.join() === 'read,read,read,create,write,write,create,read,read,create,create', 'A8 GET and search POSTs read; PUT/DELETE write; every other POST is a create', kinds.join());
  check(looksLikeTransportError(new Error('apiRequestContext.fetch: socket hang up')) && looksLikeTransportError(new Error('read ECONNRESET')), 'A9 resets are transport errors');
  const lw = new LatencyWindow();
  for (let i = 0; i < 7; i++) lw.record(20000);
  check(lw.factor() === 1 && lw.timeout(15000, 30000) === 15000, 'A11 under 8 samples there is no stretch, whatever they say');
  const fast = new LatencyWindow();
  for (let i = 0; i < 30; i++) fast.record(400);
  check(fast.factor() === 1 && fast.timeout(15000, 30000) === 15000, 'A12 a fast environment keeps the base wait exactly');
  const slow = new LatencyWindow();
  for (let i = 0; i < 30; i++) slow.record(6000);
  check(slow.factor() === 2 && slow.timeout(15000, 30000) === 30000, 'A13 a slow one (p90 6 s) doubles the wait, up to the hard cap', String(slow.timeout(15000, 30000)));
  const awful = new LatencyWindow();
  for (let i = 0; i < 30; i++) awful.record(60000);
  check(awful.factor() === MAX_LATENCY_FACTOR && awful.timeout(15000, 30000) === 30000 && awful.timeout(15000, 12000) === 15000, 'A14 the factor is clamped, the hard cap holds, and the wait never drops below its base');
  check(!looksLikeTransportError(new Error('expect(received).toBe(expected)')) && !looksLikeTransportError(new Error('Test data collision: a lead with e-mail x exists')), 'A10 an assertion or a data error is never a transport error');
}

interface Sim {
  deps: RetryDeps;
  waits: number[];
  events: PressureEvent[];
  clock: { t: number };
}
function sim(kind: RetryDeps['kind'], extra: Partial<RetryDeps> = {}, ledger = new RetryLedger()): Sim {
  const waits: number[] = [];
  const events: PressureEvent[] = [];
  const clock = { t: 1_000_000 };
  const deps: RetryDeps = {
    layer: 'api',
    label: `${kind} /x`,
    kind,
    ledger,
    wait: async (ms) => {
      waits.push(ms);
      clock.t += ms;
    },
    now: () => clock.t,
    random: () => 0.5,
    warn: () => undefined,
    observe: (e) => events.push(e),
    ...extra,
  };
  return { deps, waits, events, clock };
}
const answers = (list: Array<number | null>, extras: Array<{ retryAfter?: string; body?: string }> = []) => {
  let i = 0;
  return async (): Promise<{ value: number | null; outcome: { status: number | null; retryAfter?: string; body?: string } }> => {
    const status = list[Math.min(i, list.length - 1)];
    const extra = extras[Math.min(i, extras.length - 1)] ?? {};
    i += 1;
    if (status === null) throw new Error('socket hang up');
    return { value: status, outcome: { status, ...extra } };
  };
};

async function partB(): Promise<void> {
  // 429, 429, 200 on a read
  let s = sim('read');
  let r = await runWithRetry(s.deps, answers([429, 429, 200], [{ retryAfter: '2' }, {}, {}]));
  check(r.value === 200 && r.attempts === 3 && s.waits.length === 2, 'B1 a read answered 429, 429, 200 succeeds on the third attempt', JSON.stringify({ r, w: s.waits }));
  check(s.waits[0] >= 2000 && s.waits[0] < 2500 && s.waits[1] >= 4250 && s.waits[1] <= 5750, 'B2 the first wait follows Retry-After (2 s + jitter), the second is the second rung of the 429 ladder (5 s +-15%)', String(s.waits));
  check(s.events.filter((e) => e.type === 'transient').length === 2 && s.events.some((e) => e.type === 'recovered' && e.attempts === 3), 'B3 two repeats and one recovery are counted');

  // exhausted
  s = sim('read');
  r = await runWithRetry(s.deps, answers([503]));
  check(r.value === 503 && r.attempts === MAX_ATTEMPTS && !!r.gaveUp && s.waits.length === MAX_ATTEMPTS - 1, 'B4 a read that stays 503 stops after the attempt limit and returns the 503 (never guesses)', JSON.stringify({ a: r.attempts, g: r.gaveUp }));
  check(s.events.filter((e) => e.type === 'exhausted').length === 1, 'B5 the give-up is counted once');

  // other 4xx never repeated
  for (const status of [400, 401, 403, 404, 409, 422]) {
    s = sim('read');
    r = await runWithRetry(s.deps, answers([status]));
    check(r.attempts === 1 && s.waits.length === 0 && s.events.length === 0, `B6 HTTP ${status} is final: one attempt, no wait, no event`);
  }

  // 500 on a write is repeated, on a create is not
  s = sim('write');
  r = await runWithRetry(s.deps, answers([500, 200]));
  check(r.value === 200 && r.attempts === 2, 'B7 a PUT/DELETE answered 500 is repeated (idempotent)');

  // creates (ADR 0017)
  s = sim('create');
  r = await runWithRetry(s.deps, answers([429, 201]));
  check(r.value === 429 && r.attempts === 1 && /ADR 0017/.test(r.gaveUp ?? ''), 'B8 a create with no check is NOT repeated, even on 429');
  let checks = 0;
  s = sim('create', { notWritten: async () => (checks++, true) });
  r = await runWithRetry(s.deps, answers([503, 201]));
  check(r.value === 201 && r.attempts === 2 && checks === 1, 'B9 a create answered 503 is repeated when the check says nothing was written');
  s = sim('create', { notWritten: async () => false });
  r = await runWithRetry(s.deps, answers([503, 201]));
  check(r.value === 503 && r.attempts === 1 && /was written/.test(r.gaveUp ?? ''), 'B10 a create the check shows WAS written is not repeated');
  s = sim('create', { notWritten: async () => null });
  r = await runWithRetry(s.deps, answers([429, 201]));
  check(r.value === 201 && r.attempts === 2, 'B11 a create answered 429 with an inconclusive check is repeated');
  s = sim('create', { notWritten: async () => null });
  r = await runWithRetry(s.deps, answers([503, 201]));
  check(r.value === 503 && r.attempts === 1, 'B12 a create answered 503 with an inconclusive check is NOT repeated');
  s = sim('create', { notWritten: async () => { throw new Error('lookup failed'); } });
  r = await runWithRetry(s.deps, answers([503, 201]));
  check(r.value === 503 && r.attempts === 1, 'B13 a check that throws counts as inconclusive');
  s = sim('create');
  let threw = '';
  try {
    await runWithRetry(s.deps, answers([null]));
  } catch (error) {
    threw = String(error);
  }
  check(/socket hang up/.test(threw) && s.waits.length === 0, 'B14 a create that gets a reset and has no check rethrows the reset unrepeated');

  // transport
  s = sim('read', { isTransportError: looksLikeTransportError });
  r = await runWithRetry(s.deps, answers([null, 200]));
  check(r.value === 200 && r.attempts === 2, 'B15 a reset on a read is repeated');
  s = sim('read', { isTransportError: looksLikeTransportError });
  threw = '';
  try {
    await runWithRetry(s.deps, async () => {
      throw new Error('expect(received).toBe(expected) // Object.is equality');
    });
  } catch (error) {
    threw = String(error);
  }
  check(/Object\.is/.test(threw) && s.waits.length === 0 && s.events.length === 0, 'B16 an assertion error inside a call is rethrown at once, never repeated, never counted');

  // login
  s = sim('login');
  r = await runWithRetry(s.deps, answers([400, 200], [{ body: '{"code":"000004","message":"Database error"}' }]));
  check(r.value === 200 && s.waits[0] >= 5000, 'B17 the login 400 000004 "Database error" is repeated after at least 5 s (ADR 0017)', String(s.waits));
  s = sim('login');
  r = await runWithRetry(s.deps, answers([400, 200], [{ body: '{"code":"001002","message":"x"}' }]));
  check(r.value === 400 && r.attempts === 1, 'B18 any other login 400 is final');
  s = sim('login');
  r = await runWithRetry(s.deps, answers([429, 200], [{ retryAfter: '4' }]));
  check(r.value === 200 && s.waits[0] >= 4000, 'B19 a login 429 waits for Retry-After (it used to retry at once)', String(s.waits));

  // slow call
  s = sim('read');
  r = await runWithRetry(s.deps, async () => {
    s.clock.t += SLOW_CALL_MS + 500;
    return { value: 200, outcome: { status: 200 } };
  });
  check(r.attempts === 1 && s.events.length === 1 && s.events[0].type === 'slow', 'B20 a slow success is counted as slow and not retried');

  // budgets
  let small = new RetryLedger({ testWaitBudgetMs: 3000, testTimeReserveMs: 0, runRetryCap: 100 });
  s = sim('read', {}, small);
  r = await runWithRetry(s.deps, answers([503]));
  check(!!r.gaveUp && /test budget used up/.test(r.gaveUp) && s.waits.reduce((a, b) => a + b, 0) <= 3000, 'B21 the per-test wait budget stops the repeats, naming it', `${r.gaveUp} ${s.waits}`);
  small = new RetryLedger({ testWaitBudgetMs: 60000, testTimeReserveMs: 0, runRetryCap: 2 });
  s = sim('read', {}, small);
  await runWithRetry(s.deps, answers([503]));
  s = sim('read', {}, small);
  r = await runWithRetry(s.deps, answers([503]));
  check(/run budget used up/.test(r.gaveUp ?? '') && r.attempts === 1, 'B22 the per-run cap stops further repeats once reached (a worker that has retried 2 times retries no more)', String(r.gaveUp));
  small = new RetryLedger({ testWaitBudgetMs: 60000, testTimeReserveMs: 20000, runRetryCap: 100 });
  small.beginTest(() => 21000);
  s = sim('read', {}, small);
  r = await runWithRetry(s.deps, answers([503]));
  check(/not enough test time left/.test(r.gaveUp ?? ''), 'B23 no wait starts that would leave the test under its time reserve');
  small.beginTest();
  check(small.testWaited === 0 && small.testRetryCount === 0, 'B24 a new test starts with a fresh budget');

  // concurrency gate
  const gate = new ConcurrencyGate(3);
  let inFlight = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 12 }, () =>
      gate.run(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      })
    )
  );
  check(peak === 3 && gate.peakInFlight === 3, 'B25 12 parallel calls through a gate of 3 never exceed 3 in flight', String(peak));
}

// ── Part C: the real ApiClient against a local server that misbehaves ────────────────────────────────────────────────
interface Scripted {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  reset?: boolean;
}
class FaultServer {
  readonly hits = new Map<string, number>();
  private readonly queues = new Map<string, Scripted[]>();
  private readonly server: http.Server;
  baseUrl = '';
  constructor() {
    this.server = http.createServer((req, res) => {
      const key = `${req.method} ${(req.url ?? '').split('?')[0]}`;
      this.hits.set(key, (this.hits.get(key) ?? 0) + 1);
      req.resume();
      req.on('end', () => {
        const queue = this.queues.get(key) ?? [];
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (!next || next.reset) {
          req.socket.destroy();
          return;
        }
        res.writeHead(next.status ?? 200, { 'content-type': 'application/json', ...next.headers });
        res.end(JSON.stringify(next.body ?? {}));
      });
    });
  }
  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
  script(method: string, path: string, ...answers: Scripted[]): void {
    this.queues.set(`${method} ${path}`, answers);
    this.hits.set(`${method} ${path}`, 0);
  }
  count(method: string, path: string): number {
    return this.hits.get(`${method} ${path}`) ?? 0;
  }
}

class TestApi extends ApiClient {
  protected override readonly transientPolicyEnabled: boolean;
  private constructor(context: APIRequestContext, private readonly base: string, enabled: boolean) {
    super(context);
    this.transientPolicyEnabled = enabled;
  }
  static async make(base: string, enabled = true): Promise<TestApi> {
    return new TestApi(await ApiClient.createContext('offline-token'), base, enabled);
  }
  protected resolveUrl(path: string): string {
    return `${this.base}${path}`;
  }
  call<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, notWritten?: () => Promise<boolean | null>): Promise<ApiResult<T>> {
    return this.send<T>(method, path, method === 'GET' || method === 'DELETE' ? undefined : { a: 1 }, undefined, { notWritten });
  }
  callOrThrow(method: 'GET' | 'POST', path: string): Promise<unknown> {
    return this.sendOrThrow('theCall', method, path, method === 'POST' ? { a: 1 } : undefined);
  }
}

async function partC(): Promise<void> {
  const server = new FaultServer();
  await server.start();
  const events: PressureEvent[] = [];
  const waits: number[] = [];
  retryClock.wait = async (ms) => void waits.push(ms);
  retryClock.random = () => 0.5;
  const fresh = (): void => {
    waits.length = 0;
    events.length = 0;
    retryLedger.beginTest();
  };
  // observe through the real mapping, so the event shapes the report reads are what is checked
  const recorded: Array<ReturnType<typeof toRecoveryEvent>> = [];
  const original = retryLedger;
  void original;
  const api = await TestApi.make(server.baseUrl);
  const off = await TestApi.make(server.baseUrl, false);
  try {
    fresh();
    server.script('GET', '/v1/leads/smart-lists', { status: 429, headers: { 'retry-after': '2' } }, { status: 429 }, { status: 200, body: [{ id: 1 }] });
    let res = await api.call<Array<{ id: number }>>('GET', '/v1/leads/smart-lists');
    check(res.ok && res.status === 200 && res.attempts === 3 && server.count('GET', '/v1/leads/smart-lists') === 3, 'C1 the real client: GET 429, 429, 200 -> ok on the third request (getSmartLists)', JSON.stringify({ s: res.status, a: res.attempts }));
    check(waits.length === 2 && waits[0] >= 2000 && waits[0] < 2500, 'C2 the first wait came from the server\'s Retry-After header', String(waits));

    fresh();
    server.script('GET', '/v1/meetings/layout/list', { status: 500 }, { status: 200, body: { layout: true } });
    res = await api.call('GET', '/v1/meetings/layout/list');
    check(res.ok && server.count('GET', '/v1/meetings/layout/list') === 2, 'C3 GET 500 then 200 -> ok (GET /v1/meetings/layout/list)');

    fresh();
    server.script('PUT', '/v1/meetings/9', { status: 500 }, { status: 200 });
    res = await api.call('PUT', '/v1/meetings/9');
    check(res.ok && server.count('PUT', '/v1/meetings/9') === 2, 'C4 PUT 500 then 200 -> ok (PUT /v1/meetings/{id})');

    fresh();
    server.script('POST', '/v1/share-rules/search', { status: 429 }, { status: 200, body: { content: [] } });
    res = await api.call('POST', '/v1/share-rules/search');
    check(res.ok && server.count('POST', '/v1/share-rules/search') === 2, 'C5 POST /search (a read) answered 429 then 200 -> ok (findRules)');

    fresh();
    server.script('GET', '/v1/deals/1', { status: 503 });
    res = await api.call('GET', '/v1/deals/1');
    check(res.status === 503 && res.attempts === MAX_ATTEMPTS && server.count('GET', '/v1/deals/1') === MAX_ATTEMPTS && !!res.gaveUp, 'C6 a GET that stays 503 makes exactly the attempt limit of requests and returns the 503', JSON.stringify({ a: res.attempts, hits: server.count('GET', '/v1/deals/1') }));
    let message = '';
    try {
      await api.callOrThrow('GET', '/v1/deals/1');
    } catch (error) {
      message = String(error);
    }
    check(/theCall failed: HTTP 503/.test(message) && /after 4 attempts/.test(message) && /\d+ s waited/.test(message), 'C7 the thrown error names the status, the attempts and the time waited', message);

    for (const status of [400, 401, 403, 404, 422]) {
      fresh();
      server.script('GET', `/v1/x${status}`, { status }, { status: 200 });
      res = await api.call('GET', `/v1/x${status}`);
      check(res.status === status && server.count('GET', `/v1/x${status}`) === 1, `C8 HTTP ${status} reaches the caller after exactly one request`);
    }

    fresh();
    server.script('POST', '/v1/leads', { status: 429 }, { status: 201, body: { id: 5 } });
    res = await api.call('POST', '/v1/leads');
    check(res.status === 429 && server.count('POST', '/v1/leads') === 1, 'C9 a create with no check, answered 429, is sent ONCE (no double submit)');

    fresh();
    server.script('POST', '/v1/leads', { status: 429 }, { status: 201, body: { id: 5 } });
    let checkCalls = 0;
    res = await api.call('POST', '/v1/leads', async () => (checkCalls++, true));
    check(res.status === 201 && server.count('POST', '/v1/leads') === 2 && checkCalls === 1, 'C10 createLead: 429, the has-duplicates check says "not written", the second POST succeeds');

    fresh();
    server.script('POST', '/v1/leads', { status: 500 }, { status: 201, body: { id: 5 } });
    res = await api.call('POST', '/v1/leads', async () => false);
    check(res.status === 500 && server.count('POST', '/v1/leads') === 1, 'C11 createLead: 500 and the check says "written": sent once, fails by name');

    fresh();
    server.script('POST', '/v1/leads', { reset: true });
    message = '';
    try {
      await api.call('POST', '/v1/leads');
    } catch (error) {
      message = String(error);
    }
    check(server.count('POST', '/v1/leads') === 1 && message !== '', 'C12 a create whose connection is reset is not sent again, the error is thrown');

    fresh();
    server.script('GET', '/v1/reset', { reset: true }, { status: 200, body: { ok: 1 } });
    res = await api.call('GET', '/v1/reset');
    check(res.ok && server.count('GET', '/v1/reset') === 2, 'C13 a read whose connection is reset is repeated and succeeds');

    fresh();
    server.script('GET', '/v1/policy-off', { status: 429 }, { status: 200 });
    res = await off.call('GET', '/v1/policy-off');
    check(res.status === 429 && server.count('GET', '/v1/policy-off') === 1, 'C14 a client that runs its own policy (ShortcutsApi) is not repeated by the shared one: no stacking');

    // events through the report mapping
    recorded.length = 0;
    const sample: PressureEvent[] = [
      { type: 'transient', layer: 'api', label: 'GET /v1/a', status: 429, attempt: 1, waitMs: 1200 },
      { type: 'recovered', layer: 'api', label: 'GET /v1/a', attempts: 2, waitedMs: 1200 },
      { type: 'exhausted', layer: 'login', label: 'PUT /users/login', status: 503, attempts: 4, waitedMs: 9000, reason: '4 attempts used' },
      { type: 'slow', layer: 'page', label: 'GET /v1/b', durationMs: 12000 },
    ];
    for (const e of sample) recorded.push(toRecoveryEvent(e));
    const summary = summarizePressure([{ shard: 'staging-1', events: recorded.map((e) => ({ ...e, timestamp: 'x' })) }]);
    check(
      summary.total.answers429 === 1 && summary.total.answers5xx === 1 && summary.total.retried === 1 && summary.total.recovered === 1 && summary.total.exhausted === 1 && summary.total.slow === 1 && summary.byLayer.login.exhausted === 1 && summary.byLayer.page.slow === 1,
      'C15 the retry events map to the report: 1x429, 1x5xx, 1 repeat, 1 recovery, 1 give-up, 1 slow, per layer',
      JSON.stringify(summary.total)
    );
  } finally {
    await api.dispose();
    await off.dispose();
    await server.stop();
  }
}

// ── Part P: the 429 page's ladder against a limiter window (sandbox run #271, shard 2) ────────────────────────────────────────────────
// Measured in that log: every Kylas API 429 fell inside one window of 60.0 s (11:53:00.354 to 11:54:00.002 UTC); the old ladder (4 refreshes,
// about 22-23 s waited) gave up 24-31 s before it ended on two Leads RBAC logins. Each refresh here also costs REFRESH_MS (click + settle).
async function partP(): Promise<void> {
  const REFRESH_MS = 3_500;
  const run = async (windowMs: number | null, extra: Partial<RetryDeps>, opts: { remainingMs?: number; budgetUsedMs?: number } = {}) => {
    const ledger = new RetryLedger();
    const s = sim('read', { layer: 'page', ...extra }, ledger);
    const start = s.clock.t;
    ledger.beginTest(opts.remainingMs === undefined ? undefined : () => (opts.remainingMs as number) - (s.clock.t - start));
    if (opts.budgetUsedMs) ledger.charge(opts.budgetUsedMs);
    const r = await runWithRetry(s.deps, async () => {
      s.clock.t += REFRESH_MS;
      const clear = windowMs !== null && s.clock.t - start >= windowMs;
      return { value: clear, outcome: { status: clear ? 200 : 429 } };
    });
    const waited = s.waits.reduce((a, b) => a + b, 0);
    return { r, waited, elapsed: s.clock.t - start, waits: s.waits };
  };
  const ladder: Partial<RetryDeps> = { maxAttempts: RATE_LIMIT_PAGE.attempts, waitTableMs: RATE_LIMIT_PAGE.waitTableMs };

  let o = await run(60_000, ladder);
  check(o.r.value === true && o.r.attempts <= RATE_LIMIT_PAGE.attempts && !o.r.gaveUp, 'P1 the new ladder rides out a 60 s limiter window: the page clears', JSON.stringify({ attempts: o.r.attempts, elapsed: o.elapsed }));
  check(o.elapsed >= 60_000 && o.waited <= 84_000 && o.elapsed <= 100_000, 'P2 and it does so inside the bound: waited at most 84 s, 100 s end to end', JSON.stringify({ waited: o.waited, elapsed: o.elapsed }));

  o = await run(60_000, { maxAttempts: 4, backoffScale: 4 });
  check(o.r.value === false && !!o.r.gaveUp && o.elapsed < 40_000, 'P3 mutation: the OLD ladder (4 refreshes, scale 4) gives up at the same window, 20+ s early (what #271 showed)', JSON.stringify({ attempts: o.r.attempts, elapsed: o.elapsed, waited: o.waited }));

  o = await run(20_000, ladder);
  check(o.r.value === true && o.waited <= 20_000 && o.r.attempts <= 4, 'P4 a short window (20 s) clears after about that long a wait (3 + 5 + 8 s): the ladder does not over-wait', JSON.stringify({ waited: o.waited, attempts: o.r.attempts }));

  o = await run(null, ladder);
  check(o.r.value === false && o.r.attempts === RATE_LIMIT_PAGE.attempts && !!o.r.gaveUp && o.waited <= 84_000 && o.elapsed <= 110_000, 'P5 a page that never clears fails after the 8th refresh (the ladder\'s last rung), never unbounded', JSON.stringify({ attempts: o.r.attempts, waited: o.waited, elapsed: o.elapsed, gaveUp: o.r.gaveUp }));

  o = await run(null, ladder, { remainingMs: 80_000 });
  check(o.r.value === false && /not enough test time left/.test(o.r.gaveUp ?? '') && 80_000 - o.elapsed >= 20_000, 'P6 a test with 80 s left stops waiting while 20 s of its own time remain (reserve), instead of failing by its timeout', JSON.stringify({ elapsed: o.elapsed, gaveUp: o.r.gaveUp }));

  o = await run(null, ladder, { budgetUsedMs: 60_000 });
  check(o.r.value === false && /test budget used up/.test(o.r.gaveUp ?? '') && o.waited <= 40_000, 'P7 the per-test wait budget (100 s, 60 s already used) cuts the ladder: at most 40 s more', JSON.stringify({ waited: o.waited, gaveUp: o.r.gaveUp }));

  check(RATE_LIMIT_LADDER_MS.reduce((a, b) => a + b, 0) === 73_000 && RATE_LIMIT_PAGE.attempts === 8 && RATE_LIMIT_MAX_ATTEMPTS === 8 && TEST_WAIT_BUDGET_MS >= Math.round(73_000 * 1.15), 'P9 the numbers: 7 pauses of 73 s in all, 8 attempts, and the per-test budget (100 s) holds one complete ladder at its +15% jitter (84 s)');

  const seen: number[] = [];
  let rnd = 0;
  const jitter = await run(null, { ...ladder, random: () => [0, 0.999][rnd++ % 2], warn: (t) => void seen.push(t.length) });
  const lo = RATE_LIMIT_PAGE.waitTableMs.slice(0, jitter.waits.length).map((w) => Math.round(w * 0.85));
  const hi = RATE_LIMIT_PAGE.waitTableMs.slice(0, jitter.waits.length).map((w) => Math.round(w * 1.15));
  check(jitter.waits.every((w, i) => w >= lo[i] && w <= hi[i] + 1), 'P8 every pause is the table value +-15% (jitter), never outside it', JSON.stringify({ waits: jitter.waits, lo, hi }));
}

// ── Part Q: the 429 ladder for every API call against a limiter window (sandbox run #272: createLead gave up after 4 attempts and 6 s) ───────────
// A 429 answers until the window ends (60 s in #271 and #272); each attempt costs ATTEMPT_MS. Time is a fake clock, waits are recorded not slept.
async function partQ(): Promise<void> {
  const ATTEMPT_MS = 300;
  const OLD: Partial<RetryDeps> = { maxAttemptsOn429: 4, rateLimitLadderMs: [] }; // the policy before this change
  interface Run {
    r: Awaited<ReturnType<typeof runWithRetry<number>>>;
    s: Sim;
    elapsed: number;
    waited: number;
    calls: number;
  }
  const run = async (kind: RetryDeps['kind'], windowMs: number | null, extra: Partial<RetryDeps> = {}, opts: { retryAfter?: string; budgetUsedMs?: number; remainingMs?: number; status?: number } = {}): Promise<Run> => {
    const ledger = new RetryLedger();
    const s = sim(kind, extra, ledger);
    const start = s.clock.t;
    ledger.beginTest(opts.remainingMs === undefined ? undefined : () => (opts.remainingMs as number) - (s.clock.t - start));
    if (opts.budgetUsedMs) ledger.charge(opts.budgetUsedMs);
    let calls = 0;
    const r = await runWithRetry<number>(s.deps, async () => {
      calls += 1;
      s.clock.t += ATTEMPT_MS;
      const clear = windowMs !== null && s.clock.t - start >= windowMs;
      const status = clear ? 200 : (opts.status ?? 429);
      return { value: status, outcome: { status, retryAfter: status === 429 ? opts.retryAfter : undefined } };
    });
    return { r, s, elapsed: s.clock.t - start, waited: s.waits.reduce((a, b) => a + b, 0), calls };
  };
  const secs = (ms: number): number => Math.round(ms / 1000);

  let o = await run('read', 60_000);
  check(o.r.value === 200 && !o.r.gaveUp && o.elapsed >= 60_000 && o.waited <= 67_000, 'Q1 a read answered 429 for a 60 s window clears on the ladder (no Retry-After)', JSON.stringify({ attempts: o.r.attempts, elapsed: secs(o.elapsed), waited: secs(o.waited) }));
  o = await run('read', 60_000, OLD);
  check(o.r.value === 429 && !!o.r.gaveUp && o.r.attempts === 4 && o.waited < 12_000, 'Q2 mutation: the OLD policy (4 attempts, 1-2-4 s table) gives up on the same window after 4 attempts and a few seconds (what run #272 showed)', JSON.stringify({ attempts: o.r.attempts, waited: secs(o.waited), gaveUp: o.r.gaveUp }));

  // a create: the check says "not written" on each 429 (a 429 means the server did not process it); the check itself is called once per 429
  let checks = 0;
  o = await run('create', 60_000, { notWritten: async () => ((checks += 1), true) });
  check(o.r.value === 200 && o.calls === o.r.attempts && checks === o.r.attempts - 1 && o.r.attempts <= RATE_LIMIT_MAX_ATTEMPTS, 'Q3 a create answered 429 until the window ends is repeated, with the has-duplicates style check before each repeat and at most 8 submits', JSON.stringify({ calls: o.calls, checks, attempts: o.r.attempts }));
  checks = 0;
  o = await run('create', 60_000, { notWritten: async () => ((checks += 1), false) });
  check(o.calls === 1 && o.r.value === 429 && /written/.test(o.r.gaveUp ?? ''), 'Q4 a create whose check shows it WAS written is not repeated, whatever the status', JSON.stringify({ calls: o.calls, gaveUp: o.r.gaveUp }));
  o = await run('create', 60_000, {});
  check(o.calls === 1 && /ADR 0017/.test(o.r.gaveUp ?? ''), 'Q5 a create without a check is submitted once, even on 429 (ADR 0017)');
  o = await run('create', 60_000, { notWritten: async () => null }, { status: 503 });
  check(o.calls === 1 && /not 429/.test(o.r.gaveUp ?? ''), 'Q6 a create answered 503 with an inconclusive check is not repeated (only a 429 repeats on "cannot tell")');
  o = await run('create', null, { notWritten: async () => true });
  check(o.calls === RATE_LIMIT_MAX_ATTEMPTS && o.r.value === 429 && !!o.r.gaveUp, 'Q7 a create that never clears is submitted at most 8 times, then fails with its 429', JSON.stringify({ calls: o.calls, gaveUp: o.r.gaveUp }));

  o = await run('read', 10_000, {}, { retryAfter: '2' });
  check(o.r.value === 200 && o.s.waits.length > 1 && o.s.waits.every((w) => w >= 2000 && w < 2500), 'Q8 Retry-After wins over the ladder (a 10 s window with Retry-After 2 clears after 2 s waits, not the 3/5/8 s rungs)', JSON.stringify({ waits: o.s.waits, value: o.r.value }));
  o = await run('read', 60_000, {}, { retryAfter: '600' });
  check(o.s.waits.length > 0 && o.s.waits.every((w) => w <= 30_500), 'Q9 a huge Retry-After is still capped at 30 s', String(o.s.waits));
  o = await run('read', null, {}, { status: 503 });
  check(o.r.attempts === MAX_ATTEMPTS && o.waited < 15_000, 'Q10 a 503 keeps the 4 attempts and the backoff table (the ladder is for 429 only)', JSON.stringify({ attempts: o.r.attempts, waited: secs(o.waited) }));
  o = await run('read', null);
  check(o.r.attempts === RATE_LIMIT_MAX_ATTEMPTS && o.waited <= 84_000 && !!o.r.gaveUp, 'Q11 a read whose 429 never clears stops after the 8th attempt, at most 84 s waited', JSON.stringify({ attempts: o.r.attempts, waited: secs(o.waited) }));
  o = await run('read', null, {}, { budgetUsedMs: 70_000 });
  check(/test budget used up/.test(o.r.gaveUp ?? '') && o.waited <= 30_000, 'Q12 the per-test wait budget (100 s, 70 s already used) cuts the ladder after at most 30 s more', JSON.stringify({ waited: secs(o.waited), gaveUp: o.r.gaveUp }));
  o = await run('read', null, {}, { remainingMs: 70_000 });
  check(/not enough test time left/.test(o.r.gaveUp ?? '') && 70_000 - o.elapsed >= 20_000, 'Q13 no wait starts that would leave less than 20 s of the test\'s own timeout', JSON.stringify({ elapsed: secs(o.elapsed), gaveUp: o.r.gaveUp }));
  o = await run('read', null, { maxAttempts: 1 });
  check(o.calls === 1, 'Q14 a caller that asks for one attempt (maxAttempts 1) still gets exactly one, 429 or not');
  const lo = RATE_LIMIT_LADDER_MS.map((w) => Math.round(w * 0.85));
  const hi = RATE_LIMIT_LADDER_MS.map((w) => Math.round(w * 1.15));
  let flip = 0;
  o = await run('read', null, { random: () => [0, 0.999][flip++ % 2] });
  check(o.s.waits.length === RATE_LIMIT_LADDER_MS.length && o.s.waits.every((w, i) => w >= lo[i] && w <= hi[i] + 1), 'Q15 every pause is its rung of the ladder +-15%', JSON.stringify({ waits: o.s.waits }));
  // Q16/Q17 (run #273, shard 3: the has-duplicates ladder waited 57 s and gave up at about 59 s, the window lasted until about 62 s)
  const OLD_LADDER = [3_000, 5_000, 8_000, 12_000, 15_000, 15_000];
  o = await run('read', 62_000, { maxAttempts: OLD_LADDER.length + 1, rateLimitLadderMs: OLD_LADDER, maxAttemptsOn429: OLD_LADDER.length + 1 });
  check(o.r.value === 429 && !!o.r.gaveUp && o.waited <= 67_000, 'Q16 mutation: the previous 58 s ladder gives up at about 59 s on a window that lasts 62 s (what run #273 showed)', JSON.stringify({ attempts: o.r.attempts, elapsed: secs(o.elapsed), waited: secs(o.waited) }));
  o = await run('read', 62_000);
  check(o.r.value === 200 && !o.r.gaveUp && o.elapsed >= 62_000 && o.waited <= 84_000, 'Q17 the 73 s ladder clears the same 62 s window', JSON.stringify({ attempts: o.r.attempts, elapsed: secs(o.elapsed), waited: secs(o.waited) }));
}

// ── Part M: the one 400 a lookup GET may repeat (ADR 0014 exception, run #273 deals.rbac:593) ────────────────────────────────────────────────
async function partM(): Promise<void> {
  const PREMATURE = JSON.stringify({ code: PREMATURE_CLOSE_CODE, message: PREMATURE_CLOSE_MESSAGE, fieldErrors: null });
  const lookupAnswers = (list: Array<'premature' | 'other' | 200>) => async (): Promise<{ value: number; outcome: { status: number; body?: string } }> => {
    const a = list.shift() ?? 200;
    if (a === 200) return { value: 200, outcome: { status: 200 } };
    return { value: 400, outcome: { status: 400, body: a === 'premature' ? PREMATURE : JSON.stringify({ code: '000001', message: 'Bad request' }) } };
  };
  check(kindOf('GET', '/companies/lookup?q=name:x') === 'lookup' && kindOf('GET', '/search/lead/lookup-with-fields?field=phoneNumbers') === 'lookup' && kindOf('GET', '/users/lookup') === 'lookup', 'M1 a GET that ends in /lookup or /lookup-with-fields is a lookup');
  check(kindOf('GET', '/leads/has-duplicates') === 'read' && kindOf('POST', '/companies/lookup') === 'read' && kindOf('PUT', '/companies/lookup') === 'write' && !isLookupGet('POST', '/companies/lookup'), 'M1 a POST or PUT to the same path is not a lookup GET; other GETs stay reads');

  let s = sim('lookup');
  let r = await runWithRetry(s.deps, lookupAnswers(['premature', 200]));
  check(r.value === 200 && r.attempts === 2 && s.waits.length === 1 && s.events.some((e) => e.type === 'transient') && s.events.some((e) => e.type === 'recovered'), 'M2 the exact 400 once, then 200: repeated once, counted as a transient and as a recovery', JSON.stringify({ r, w: s.waits }));
  s = sim('lookup');
  r = await runWithRetry(s.deps, lookupAnswers(['other', 200]));
  check(r.value === 400 && r.attempts === 1 && s.waits.length === 0, 'M3 any other 400 (another code) is not retried');
  s = sim('read');
  r = await runWithRetry(s.deps, lookupAnswers(['premature', 200]));
  check(r.value === 400 && r.attempts === 1 && s.waits.length === 0, 'M4 mutation: the same 400 on a call that is not a lookup GET (kind read: the old classification, or a POST search) is not retried');
  for (const kind of ['create', 'write', 'login'] as const) {
    s = sim(kind, { notWritten: async () => true });
    r = await runWithRetry(s.deps, lookupAnswers(['premature', 200]));
    check(r.value === 400 && r.attempts === 1, `M5 the same 400 on a ${kind} (POST create, PUT/DELETE, login) is never retried`);
  }
  s = sim('lookup');
  r = await runWithRetry(s.deps, lookupAnswers(Array(10).fill('premature')));
  check(r.value === 400 && r.attempts === MAX_ATTEMPTS && !!r.gaveUp && s.events.filter((e) => e.type === 'exhausted').length === 1, 'M6 endless premature closes stop after the attempt limit with the 400 returned (never guessed), counted once as exhausted', JSON.stringify({ attempts: r.attempts, gaveUp: r.gaveUp }));
  check(isPrematureCloseOutcome({ status: 400, body: PREMATURE }) && !isPrematureCloseOutcome({ status: 400, body: JSON.stringify({ code: PREMATURE_CLOSE_CODE, message: 'Connection prematurely closed' }) }) && !isPrematureCloseOutcome({ status: 500, body: PREMATURE }) && !isPrematureCloseOutcome({ status: 400 }) && !isPrematureCloseOutcome({ status: 400, body: 'not json' }), 'M7 the exception is exact: code AND message AND status 400 (a different message, a 500, no body or a non-JSON body are not it)');
}

async function main(): Promise<void> {
  partA();
  await partB();
  await partC();
  await partP();
  await partQ();
  await partM();
  process.stdout.write(`\n${total - failed}/${total} checks passed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
