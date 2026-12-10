// The one retry policy for calls to the Kylas backend (ADR 0030; extends ADR 0014 §1 and ADR 0017). Pure logic: no Playwright, no
// config, no file access, so scripts/check-transient-retry.ts can prove it offline with a fake clock and fake answers.
//
// WHY one policy: the audit (docs/BACKEND_CALL_AUDIT.md) found seven private retry loops with seven different waits (none, 2 s x n,
// 5 s x n, 1 s x n), none reading Retry-After, none with jitter, none counted. Under staging load three attempts in one second hit
// the same limiter window. This module decides WHETHER to repeat and HOW LONG to wait; the callers keep their own checks
// (ADR 0017) and their own transport.
//
// What is repeated, and what never is (the ADR's table):
//   read          GET, and a POST whose path is a search/lookup (it reads)    transport, 429, 500, 502, 503, 504
//   write         PUT, DELETE (the same body again leaves the same state)    transport, 429, 500, 502, 503, 504
//   login         PUT /users/login (re-issues a token, writes nothing)       as read, plus the exact 400 000004 "Database error"
//   create        any other POST                                             only after a CHECK that nothing was written (notWritten):
//                                                                            false/true decide; unknown repeats on 429 only
// Never repeated: any other 4xx, an assertion, a create with no check, a create the check shows was written.

export type CallKind = 'read' | 'write' | 'login' | 'create' | 'lookup';

/** Which part of the framework made the call; the email groups the pressure counts by it. */
export type CallLayer = 'api' | 'login' | 'setup' | 'page';

/** Attempts per call (the first one included). */
export const MAX_ATTEMPTS = 4;
/** Backoff before attempt n+1 is about BASE_BACKOFF_MS x 2^(n-1), at most MAX_BACKOFF_MS, with jitter. */
export const BASE_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 15_000;
/**
 * The ladder for a 429 (rate limit) answer that carries no Retry-After, shared by the 429 page and every API call. Kylas limits in a fixed
 * window of about 60 s. Run #271 (shard 2): all 102 API 429s inside 11:53:00.354 to 11:54:00.002 UTC. Run #273 (shard 3): the has-duplicates
 * API ladder (3/5/8/12/15/15 s, 57 s waited) gave up at 09:16:45 while the window lasted until about 09:16:49, the 429 page of leads.rbac:1653 recovered on its 7th
 * and LAST refresh and contacts:244 on its 6th. A seventh pause of 15 s makes the ladder 73 s (+-15%: at most 84 s), a margin past the window instead of
 * the window's edge. Bounded by MAX_RETRY_AFTER_MS, the per-test wait budget and the test's own clock like every other wait. Other transient answers
 * (5xx, resets) keep MAX_ATTEMPTS and the backoff table.
 */
export const RATE_LIMIT_LADDER_MS: readonly number[] = [3_000, 5_000, 8_000, 12_000, 15_000, 15_000, 15_000];
/** Attempts per call while the answers are 429: one more than the ladder has pauses. */
export const RATE_LIMIT_MAX_ATTEMPTS = RATE_LIMIT_LADDER_MS.length + 1;
/** A Retry-After longer than this is capped (the wait is bounded whatever the server asks). */
export const MAX_RETRY_AFTER_MS = 30_000;
/**
 * Most waiting one test may spend on retries (all its calls together). 100 s: one complete 429 ladder is 73 s (at most 84 s with its +15% jitter) and must still fit
 * with the ~16 s a test may have spent on other repeats before it (it was 60 s until 2026-12-09, 90 s until the ladder grew its seventh rung on 2026-12-10).
 */
export const TEST_WAIT_BUDGET_MS = 100_000;
/** No wait starts if less than this much of the test's own timeout would be left after it. */
export const TEST_TIME_RESERVE_MS = 20_000;
/** Most retries one worker process (or the globalSetup process) may make in a run; past it a transient answer fails at once. */
export const RUN_RETRY_CAP = 300;
/** A call slower than this counts as "slow" in the pressure figures. */
export const SLOW_CALL_MS = 10_000;
/** The pause per attempt after the login's 000004 "Database error" (ADR 0017: 5 s, then 10 s). */
export const LOGIN_DATABASE_ERROR_PAUSE_MS = 5_000;

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

export interface Outcome {
  /** HTTP status; null when no response was received (transport error). */
  status: number | null;
  /** Raw Retry-After header value, when the response had one. */
  retryAfter?: string;
  /** Response text; only used to recognise the login's 000004 answer. */
  body?: string;
}

/** A POST whose path reads (search, lookup, duplicate check, global search): repeating it cannot write anything. */
export function isReadOnlyPost(path: string): boolean {
  const p = path.split('?')[0];
  // `/search-lists/fetch/lead` (getSmartLists) is a POSTed read too: found by the offline check, it was one of the sandbox run's 429s
  return /\/(search|lookup|global-search|has-duplicates)$/.test(p) || /\/search\//.test(p) || /\/fetch\/[a-z-]+$/.test(p);
}

/** A GET whose path ends in /lookup (or /lookup-with-fields): the live search behind a dropdown. Idempotent, answered from the search index. */
export function isLookupGet(method: string, path: string): boolean {
  return method.toUpperCase() === 'GET' && /\/lookup(?:-[a-z-]+)?$/.test(path.split('?')[0]);
}

export function kindOf(method: string, path: string): CallKind {
  const m = method.toUpperCase();
  if (isLookupGet(m, path)) return 'lookup';
  if (m === 'GET') return 'read';
  if (m === 'POST') return isReadOnlyPost(path) ? 'read' : 'create';
  return 'write';
}

/** The exact login answer that is a burst, not a refusal (ADR 0017): 400 {"code":"000004","message":"Database error"}. */
export function isLoginDatabaseErrorOutcome(o: Outcome): boolean {
  if (o.status !== 400 || !o.body) return false;
  try {
    const parsed = JSON.parse(o.body) as { code?: string; message?: string };
    return parsed.code === '000004' && parsed.message === 'Database error';
  } catch {
    return false;
  }
}

/**
 * The ONE 400 a lookup GET may repeat (ADR 0014 exception, 2026-12-10): `{"code":"000000","message":"Connection prematurely closed BEFORE response"}`, the gateway
 * telling that its connection to the search service closed before answering (sandbox run #273, deals.rbac:593: `GET /v1/companies/lookup?q=name:...` at 09:00:26.737 after
 * 11.55 s). It says nothing about the request, which is an idempotent read. Exact code AND exact message, on a lookup GET only: any other 400, and any POST, PUT, PATCH
 * or DELETE, stays definitive.
 */
export const PREMATURE_CLOSE_CODE = '000000';
export const PREMATURE_CLOSE_MESSAGE = 'Connection prematurely closed BEFORE response';
export function isPrematureCloseOutcome(o: Outcome): boolean {
  if (o.status !== 400 || !o.body) return false;
  try {
    const parsed = JSON.parse(o.body) as { code?: string; message?: string };
    return parsed.code === PREMATURE_CLOSE_CODE && parsed.message === PREMATURE_CLOSE_MESSAGE;
  } catch {
    return false;
  }
}

/** True when this outcome is transient for a call of this kind. A create is decided further by its check (see decideRetry). */
export function isTransient(kind: CallKind, o: Outcome): boolean {
  if (o.status === null) return true;
  if (TRANSIENT_STATUSES.has(o.status)) return true;
  if (kind === 'lookup' && isPrematureCloseOutcome(o)) return true;
  return kind === 'login' && isLoginDatabaseErrorOutcome(o);
}

/** `Retry-After` as milliseconds (whole seconds or an HTTP date), capped at MAX_RETRY_AFTER_MS; undefined when unreadable. */
export function parseRetryAfterMs(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d+$/.test(trimmed)) ms = Number(trimmed) * 1000;
  else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return undefined;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/**
 * The wait before the next attempt. `attempt` is the number of the attempt that just failed (1-based). Retry-After wins when the
 * server sent one (plus up to 500 ms of jitter, so a crowd that was told the same second does not return in the same millisecond);
 * otherwise "equal jitter" backoff: half of the exponential step plus a random half, so the wait is never near zero.
 * `random` returns [0, 1) and is injected for the offline proof.
 */
export function backoffMs(attempt: number, retryAfterMs: number | undefined, random: () => number): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs + Math.floor(random() * 500), MAX_RETRY_AFTER_MS);
  const step = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
  return Math.floor(step / 2 + random() * (step / 2));
}

/** Budgets: per call (MAX_ATTEMPTS), per test (wait and test time), per run (retry cap). One instance per process. */
export class RetryLedger {
  private testWaitedMs = 0;
  private testRetries = 0;
  private runRetries = 0;
  private testRemainingMs: (() => number) | undefined;

  constructor(
    private readonly limits: { testWaitBudgetMs: number; testTimeReserveMs: number; runRetryCap: number } = {
      testWaitBudgetMs: TEST_WAIT_BUDGET_MS,
      testTimeReserveMs: TEST_TIME_RESERVE_MS,
      runRetryCap: RUN_RETRY_CAP,
    }
  ) {}

  /** A new test starts: its own wait budget and its own clock (remaining ms of the test's timeout). */
  beginTest(remainingMs?: () => number): void {
    this.testWaitedMs = 0;
    this.testRetries = 0;
    this.testRemainingMs = remainingMs;
  }

  /** Milliseconds left of the running test's own timeout; Infinity when no test clock was given (scripts, globalSetup). */
  timeLeftMs(): number {
    return this.testRemainingMs ? this.testRemainingMs() : Number.POSITIVE_INFINITY;
  }

  /** Why a wait of `waitMs` may not start, or null when it may. */
  refuse(waitMs: number): string | null {
    if (this.runRetries >= this.limits.runRetryCap) return `run budget used up (${this.limits.runRetryCap} retries in this process)`;
    if (this.testWaitedMs + waitMs > this.limits.testWaitBudgetMs) return `test budget used up (${Math.round(this.testWaitedMs / 1000)} s waited of ${this.limits.testWaitBudgetMs / 1000} s)`;
    if (this.testRemainingMs && this.testRemainingMs() - waitMs < this.limits.testTimeReserveMs) return 'not enough test time left';
    return null;
  }

  charge(waitMs: number): void {
    this.testWaitedMs += waitMs;
    this.testRetries += 1;
    this.runRetries += 1;
  }

  get testWaited(): number {
    return this.testWaitedMs;
  }
  get testRetryCount(): number {
    return this.testRetries;
  }
  get runRetryCount(): number {
    return this.runRetries;
  }
}

/** The pressure events the callers' observer receives (counted into the report by pressure.ts). */
export type PressureEvent =
  | { type: 'transient'; layer: CallLayer; label: string; status: number | null; attempt: number; waitMs: number }
  | { type: 'recovered'; layer: CallLayer; label: string; attempts: number; waitedMs: number }
  | { type: 'exhausted'; layer: CallLayer; label: string; status: number | null; attempts: number; waitedMs: number; reason: string }
  | { type: 'slow'; layer: CallLayer; label: string; durationMs: number };

export interface RetryDeps {
  layer: CallLayer;
  /** What the call is, for logs: "GET /v1/leads/smart-lists". Never a query string, never a token. */
  label: string;
  kind: CallKind;
  ledger: RetryLedger;
  /** Waits `ms` on a clock (never waitForTimeout). */
  wait: (ms: number, description: string) => Promise<void>;
  now: () => number;
  random: () => number;
  warn: (text: string) => void;
  observe: (event: PressureEvent) => void;
  /** Creates only (ADR 0017): true = nothing was written, false = it was written, null = cannot tell. Called after a transient answer. */
  notWritten?: () => Promise<boolean | null>;
  /** Attempts per call; MAX_ATTEMPTS by default. */
  maxAttempts?: number;
  /** Attempts per call while the answer is 429; RATE_LIMIT_MAX_ATTEMPTS by default (maxAttempts when the caller set that, so a caller can still say "no repeats"). */
  maxAttemptsOn429?: number;
  /** The pauses after a 429 without Retry-After (the last entry repeats); RATE_LIMIT_LADDER_MS by default, [] for the plain backoff table. */
  rateLimitLadderMs?: readonly number[];
  /** Multiplies the backoff table (not a Retry-After): a page that must settle after a reload needs longer pauses than an API repeat. */
  backoffScale?: number;
  /**
   * A fixed ladder instead of the exponential table: the pause after attempt n is `waitTableMs[n-1]` (the last entry repeats), with +-15% jitter,
   * never above MAX_RETRY_AFTER_MS. For a wait that must outlast a known window (the 429 page); a Retry-After from the server still wins.
   */
  waitTableMs?: number[];
  /** Called with every attempt's duration (the latency window behind adaptiveTimeout reads it). */
  latency?: (ms: number) => void;
  /** Whether a thrown error is a transport failure (no answer). A false one (a disposed context, a bug) is rethrown at once, uncounted. */
  isTransportError?: (error: unknown) => boolean;
}

/** The transport failures that say nothing about the call itself: the connection dropped, was refused, or no answer came in time. */
export function looksLikeTransportError(error: unknown): boolean {
  return /socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|Timeout \d+ms exceeded|network|connection (closed|reset|terminated)|aborted/i.test(
    error instanceof Error ? error.message : String(error)
  );
}

export interface RetryResult<T> {
  value: T;
  attempts: number;
  waitedMs: number;
  /** Set when the last answer was still transient and a limit (not success) ended the repeats. */
  gaveUp?: string;
}

/**
 * Runs `attempt` and repeats it by the policy above. `attempt` returns the value and the Outcome that classifies it; a thrown error
 * is a transport error (status null). The LAST answer is returned as it is (a 429 stays a 429 for the caller to throw with its own
 * message); `gaveUp` says which limit stopped it. A transport error on the last attempt is rethrown unchanged.
 */
export async function runWithRetry<T>(deps: RetryDeps, attempt: (n: number) => Promise<{ value: T; outcome: Outcome }>): Promise<RetryResult<T>> {
  const max = deps.maxAttempts ?? MAX_ATTEMPTS;
  const maxOn429 = Math.max(max, deps.maxAttemptsOn429 ?? (deps.maxAttempts === undefined ? RATE_LIMIT_MAX_ATTEMPTS : max));
  const ladder = deps.rateLimitLadderMs ?? RATE_LIMIT_LADDER_MS;
  let waitedMs = 0;
  let rateLimited = 0;
  for (let n = 1; ; n++) {
    const startedAt = deps.now();
    let value: T | undefined;
    let outcome: Outcome;
    let thrown: unknown;
    try {
      ({ value, outcome } = await attempt(n));
    } catch (error) {
      if (deps.isTransportError && !deps.isTransportError(error)) throw error;
      thrown = error;
      outcome = { status: null };
    }
    const durationMs = deps.now() - startedAt;
    deps.latency?.(durationMs);
    if (durationMs >= SLOW_CALL_MS) deps.observe({ type: 'slow', layer: deps.layer, label: deps.label, durationMs });

    if (outcome.status === 429) rateLimited += 1;
    // A 429 is not processed by the server and ends with its window, so it gets the longer ladder; any other transient answer keeps `max`.
    const limit = outcome.status === 429 ? maxOn429 : max;
    const transient = isTransient(deps.kind, outcome);
    if (!transient) {
      if (n > 1) deps.observe({ type: 'recovered', layer: deps.layer, label: deps.label, attempts: n, waitedMs });
      if (thrown !== undefined) throw thrown;
      return { value: value as T, attempts: n, waitedMs };
    }

    const giveUp = async (reason: string): Promise<RetryResult<T>> => {
      deps.observe({ type: 'exhausted', layer: deps.layer, label: deps.label, status: outcome.status, attempts: n, waitedMs, reason });
      if (n > 1 || outcome.status !== null) deps.warn(`${deps.label}: giving up after ${n} attempt(s), ${Math.round(waitedMs / 1000)} s waited: ${reason}`);
      if (thrown !== undefined) throw thrown;
      return { value: value as T, attempts: n, waitedMs, gaveUp: reason };
    };

    // The check-before-retry rule (ADR 0017) for a create: no check, or "written", means no repeat. "Cannot tell" repeats on 429 only.
    if (deps.kind === 'create') {
      if (!deps.notWritten) return giveUp('a create is not repeated without a check that nothing was written (ADR 0017)');
      if (n >= limit) return giveUp(`${limit} attempts used`);
      let verdict: boolean | null;
      try {
        verdict = await deps.notWritten();
      } catch {
        verdict = null;
      }
      if (verdict === false) return giveUp('the check shows the create was written: not repeating (ADR 0017)');
      if (verdict === null && outcome.status !== 429) return giveUp('the check could not tell whether the create was written, and the answer was not 429: not repeating (ADR 0017)');
    } else if (n >= limit) {
      return giveUp(`${limit} attempts used`);
    }

    let waitMs = backoffMs(n, parseRetryAfterMs(outcome.retryAfter, deps.now()), deps.random);
    if (deps.backoffScale && outcome.retryAfter === undefined) waitMs = Math.min(Math.round(waitMs * deps.backoffScale), MAX_RETRY_AFTER_MS);
    if (outcome.status === 429 && outcome.retryAfter === undefined && ladder.length > 0) {
      const step = ladder[Math.min(rateLimited - 1, ladder.length - 1)];
      waitMs = Math.min(Math.round(step * (0.85 + deps.random() * 0.3)), MAX_RETRY_AFTER_MS);
    }
    if (deps.waitTableMs && deps.waitTableMs.length > 0 && outcome.retryAfter === undefined) {
      const step = deps.waitTableMs[Math.min(n - 1, deps.waitTableMs.length - 1)];
      waitMs = Math.min(Math.round(step * (0.85 + deps.random() * 0.3)), MAX_RETRY_AFTER_MS);
    }
    // ADR 0017: the login's 000004 "Database error" is a burst answer that needs the other logins to finish: at least 5 s, then 10 s.
    if (deps.kind === 'login' && isLoginDatabaseErrorOutcome(outcome)) waitMs = Math.max(waitMs, LOGIN_DATABASE_ERROR_PAUSE_MS * n);
    const refusal = deps.ledger.refuse(waitMs);
    if (refusal) return giveUp(refusal);
    deps.observe({ type: 'transient', layer: deps.layer, label: deps.label, status: outcome.status, attempt: n, waitMs });
    deps.warn(`${deps.label}: ${outcome.status === null ? 'no response' : `HTTP ${outcome.status}`} (attempt ${n}/${limit}) — waiting ${(waitMs / 1000).toFixed(1)} s before attempt ${n + 1}`);
    deps.ledger.charge(waitMs);
    await deps.wait(waitMs, `transient retry wait before attempt ${n + 1} of ${deps.label}`);
    waitedMs += waitMs;
  }
}

/** The caller-facing suffix for a failure that followed repeats: " (after 4 attempts, 9 s waited; test budget used up)". Empty for a first-attempt failure. */
export function describeRepeats(attempts: number, waitedMs: number, gaveUp?: string): string {
  if (attempts <= 1 && !gaveUp) return '';
  return ` (after ${attempts} attempt${attempts === 1 ? '' : 's'}, ${Math.round(waitedMs / 1000)} s waited${gaveUp ? `; ${gaveUp}` : ''})`;
}

/** Caps how many calls one process has in flight (a count, not a time): `run` waits for a free slot. */
export class ConcurrencyGate {
  private inFlight = 0;
  private readonly queue: Array<() => void> = [];
  private peak = 0;

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.limit) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.inFlight += 1;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      return await fn();
    } finally {
      this.inFlight -= 1;
      this.queue.shift()?.();
    }
  }

  get peakInFlight(): number {
    return this.peak;
  }
}

/**
 * Recent call durations of one process, for waits that should stretch when the environment is slow (ADR 0030). The factor is
 * p90 / ORDINARY_P90_MS clamped to [1, MAX_LATENCY_FACTOR]; with fewer than MIN_SAMPLES samples it is 1 (no evidence, no stretch).
 * ORDINARY_P90_MS is a tuning constant, NOT a measurement of staging: the pressure figures of the runs are what to calibrate it with.
 */
export const ORDINARY_P90_MS = 3_000;
export const MAX_LATENCY_FACTOR = 3;
export const LATENCY_WINDOW = 30;
export const MIN_SAMPLES = 8;

export class LatencyWindow {
  private readonly samples: number[] = [];
  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.samples.push(ms);
    if (this.samples.length > LATENCY_WINDOW) this.samples.shift();
  }
  factor(): number {
    if (this.samples.length < MIN_SAMPLES) return 1;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const p90 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
    return Math.min(MAX_LATENCY_FACTOR, Math.max(1, p90 / ORDINARY_P90_MS));
  }
  /** `baseMs` stretched by the factor but never above `hardCapMs` (and never below `baseMs`). */
  timeout(baseMs: number, hardCapMs: number): number {
    return Math.max(baseMs, Math.min(hardCapMs, Math.round(baseMs * this.factor())));
  }
}
