// Bounded recovery from the staging start-up 429s (ADR 0023, KI-83). Pure logic only (no Playwright, no config), so
// scripts/check-shortcuts-recovery.ts can prove it offline.
//
// WHY this exists: on staging the app's start-up calls (users/me, users/me/settings, users/me/permissions, tenants,
// entities/label) are rate limited in bursts; the app then renders ForbiddenHome and the shortcuts tests fail through no fault of
// the feature (staging run 2026-12-04, KI-83). A 429 means the request was rejected, so repeating the load is safe. This is the
// one exception to "no retries" (ADR 0023): it applies only when ForbiddenHome is showing AND at least one of those calls
// answered 429 on a Kylas host in that load. Any other ForbiddenHome, and any other failure, still fails the test.

/** The start-up calls whose 429 can render ForbiddenHome (paths on the Kylas API host). */
export const STARTUP_ENDPOINTS: readonly string[] = [
  '/v1/users/me',
  '/v1/users/me/settings',
  '/v1/users/me/permissions',
  '/v1/tenants',
  '/v1/entities/label',
];

/** The app's ForbiddenHome page: a line that is exactly "Forbidden" in the body text (the same test authManager uses for the page). */
export const FORBIDDEN_HOME_PATTERN = /^\s*Forbidden\s*$/m;

/**
 * The waits between the attempts when a 429 carried no Retry-After: attempt 2 after 2 s, 3 after 6 s, 4 after 15 s, 5 after 22 s,
 * 6 after 28 s (73 s in all). Sized from the staging bursts of 2026-12-04, which lasted 1 to 6 minutes (KI-83); NOT measured per
 * burst. At most RATE_LIMIT_WAITS_MS.length retries, so 6 attempts in all.
 */
export const RATE_LIMIT_WAITS_MS: readonly number[] = [2_000, 6_000, 15_000, 22_000, 28_000];
export const MAX_RATE_LIMIT_RETRIES = RATE_LIMIT_WAITS_MS.length;
/** A Retry-After longer than this is capped; the wait is a poll on a clock, so it stays bounded. */
export const MAX_RETRY_AFTER_MS = 30_000;
/** Time one test may spend since its first 429 (waits and the attempts between them). */
export const RATE_LIMIT_BUDGET_MS = 75_000;
/** No attempt starts if less than this much of the test's own timeout would be left after the wait. */
export const RATE_LIMIT_RESERVE_MS = 30_000;
/** Cleanup deletes: this many attempts in all, with one wait between them, then a warning only (never a failure). */
export const CLEANUP_ATTEMPTS = 2;
export const CLEANUP_WAIT_MS = 8_000;

export interface ResponseInfo {
  url: string;
  status: number;
  /** The raw `Retry-After` header value, when the response had one. */
  retryAfter?: string;
}

export interface StartupRejection {
  endpoint: string;
  status: number;
  /** Retry-After in milliseconds, already capped; undefined when the header was missing or unreadable. */
  retryAfterMs?: number;
}

/** The host names of the Kylas app and API (from config); every other host is ignored, whatever its status. */
export function kylasHostsFrom(...urls: string[]): string[] {
  const hosts: string[] = [];
  for (const url of urls) {
    try {
      const host = new URL(url).host.toLowerCase();
      if (host && !hosts.includes(host)) hosts.push(host);
    } catch {
      /* an empty or unparsable URL contributes no host */
    }
  }
  return hosts;
}

/** `Retry-After` as milliseconds: whole seconds or an HTTP date, capped at MAX_RETRY_AFTER_MS; undefined when unreadable. */
export function parseRetryAfterMs(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return undefined;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/**
 * The start-up rejection this response is, or null. Counted only when the status is 429, the host is EXACTLY one of `kylasHosts`
 * (third parties such as the Sentry ingest, Cloudflare RUM or a look-alike host are never counted) and the path is a start-up call.
 */
export function startupRejectionFrom(info: ResponseInfo, kylasHosts: readonly string[], now: number): StartupRejection | null {
  if (info.status !== 429) return null;
  let url: URL;
  try {
    url = new URL(info.url);
  } catch {
    return null;
  }
  if (!kylasHosts.includes(url.host.toLowerCase())) return null;
  if (!STARTUP_ENDPOINTS.includes(url.pathname)) return null;
  return { endpoint: url.pathname, status: info.status, retryAfterMs: parseRetryAfterMs(info.retryAfter, now) };
}

/** Recover only when ForbiddenHome is showing and at least one start-up call answered 429 in this load. The retry limits are RateLimitBudget's. */
export function shouldRecover(state: { forbiddenShowing: boolean; rejections: readonly StartupRejection[] }): boolean {
  return state.forbiddenShowing && state.rejections.length > 0;
}

/** The longest Retry-After the 429s carried (already capped), or undefined when none carried one. */
export function longestRetryAfterMs(rejections: readonly StartupRejection[]): number | undefined {
  const fromHeaders = rejections.map((r) => r.retryAfterMs).filter((ms): ms is number => typeof ms === 'number');
  return fromHeaders.length > 0 ? Math.max(...fromHeaders) : undefined;
}

/** "GET /v1/users/me 429, GET /v1/tenants 429" (each endpoint once, in the order first seen). */
export function describeRejections(rejections: readonly StartupRejection[]): string {
  const seen: string[] = [];
  for (const r of rejections) {
    const text = `${r.endpoint} ${r.status}`;
    if (!seen.includes(text)) seen.push(text);
  }
  return seen.join(', ');
}

/** True for an error thrown by `sendOrThrow` ("<label> failed: HTTP 429 ...") or any message carrying "HTTP 429". */
export function isHttp429Error(error: unknown): boolean {
  return /\bHTTP 429\b/.test(error instanceof Error ? error.message : String(error));
}

export type RateLimitDecision = { retry: true; waitMs: number } | { retry: false; reason: 'retries used up' | 'budget used up' | 'not enough test time left' };

/**
 * One test's rate-limit budget, shared by its page loads and its API calls. The clock and the test's remaining time are injected,
 * so scripts/check-shortcuts-recovery.ts can run it on a fake clock. `retriesDone` is per call or load (each new call starts at the
 * first wait again); the 75 s budget runs from the test's FIRST 429 and is shared.
 */
export class RateLimitBudget {
  private firstRejectionAt: number | undefined;
  private waitedMs = 0;
  private recoveries = 0;

  constructor(
    private readonly now: () => number,
    private readonly testRemainingMs: () => number
  ) {}

  /** Starts the 75 s from the first 429 of the test; later calls change nothing. */
  noteRejection(): void {
    if (this.firstRejectionAt === undefined) this.firstRejectionAt = this.now();
  }

  /** Time used since the first 429 (0 before it). */
  usedMs(): number {
    return this.firstRejectionAt === undefined ? 0 : this.now() - this.firstRejectionAt;
  }

  /** What to do after retry number `retriesDone` was rejected: the wait (Retry-After capped at 30 s, else the table), or why to stop. */
  decide(retriesDone: number, retryAfterMs?: number): RateLimitDecision {
    if (retriesDone >= MAX_RATE_LIMIT_RETRIES) return { retry: false, reason: 'retries used up' };
    const waitMs = retryAfterMs !== undefined ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) : RATE_LIMIT_WAITS_MS[retriesDone];
    if (this.usedMs() + waitMs > RATE_LIMIT_BUDGET_MS) return { retry: false, reason: 'budget used up' };
    if (this.testRemainingMs() - waitMs < RATE_LIMIT_RESERVE_MS) return { retry: false, reason: 'not enough test time left' };
    return { retry: true, waitMs };
  }

  addWait(waitMs: number): void {
    this.waitedMs += waitMs;
  }

  /** A call or load that was rejected with 429 and then succeeded. */
  recordRecovery(): void {
    this.recoveries += 1;
  }

  totalWaitedMs(): number {
    return this.waitedMs;
  }

  /** The test annotation text: "n recoveries, s s waited". */
  annotation(): string {
    return `${this.recoveries} recoveries, ${Math.round(this.waitedMs / 1000)} s waited`;
  }
}

/** The log line before each wait: "rate-limit wait 6 s before attempt 3 (budget 8 of 75 s)". The budget figure includes the wait. */
export function describeRateLimitWait(waitMs: number, nextAttempt: number, usedMs: number): string {
  return `rate-limit wait ${Math.round(waitMs / 1000)} s before attempt ${nextAttempt} (budget ${Math.round((usedMs + waitMs) / 1000)} of ${RATE_LIMIT_BUDGET_MS / 1000} s)`;
}

/** The loud failure: what was rejected, how often, how long was waited, and which limit stopped it. */
export function describeRateLimitGiveUp(what: string, attempts: number, waitedMs: number, reason: string): string {
  return `Rate limited (HTTP 429) and gave up after ${attempts} attempts and ${Math.round(waitedMs / 1000)} s waited (${reason}): ${what}`;
}

/** What one attempt came to: done with a value, or rejected with 429 (`rejections` non-empty) or failed another way (`rejections` empty). */
export type RateLimitAttempt<T> = { done: true; value: T } | { done: false; rejections: readonly StartupRejection[]; error?: unknown };

/** One API attempt: only the status 429 is a rejection to repeat; every other answer (a 500 included) is the result, whatever it is. */
export function apiAttempt<T extends { status: number }>(endpoint: string, result: T): RateLimitAttempt<T> {
  return result.status === 429 ? { done: false, rejections: [{ endpoint, status: 429 }] } : { done: true, value: result };
}

export interface RateLimitDeps {
  budget: RateLimitBudget;
  /** Waits `ms` on a clock (never waitForTimeout). */
  wait: (ms: number, description: string) => Promise<void>;
  warn: (text: string) => void;
  /** "recovered from HTTP 429 on" or "recovered from start-up 429 on": the text the runs are counted by. */
  recoveredPrefix: string;
  /** What the attempts are for, e.g. "POST /leads". */
  label: string;
  /** Called after every recovery, e.g. to refresh the test annotation. */
  onRecovered?: () => void;
}

/**
 * Runs `attempt` until it is done, repeating ONLY when it was rejected with 429 (rejections non-empty). Any other failure is thrown
 * at once, unchanged (the attempt's own error). When the limits stop it, throws describeRateLimitGiveUp, naming the endpoints and
 * statuses, before the test's own timeout.
 */
export async function retryOnRateLimit<T>(deps: RateLimitDeps, attempt: (n: number) => Promise<RateLimitAttempt<T>>): Promise<T> {
  const { budget, label } = deps;
  const seen: StartupRejection[] = [];
  let waitedHere = 0;
  for (let n = 1; ; n++) {
    const result = await attempt(n);
    if (result.done) {
      if (n > 1) {
        deps.warn(`${deps.recoveredPrefix} ${label}, attempt ${n}`);
        budget.recordRecovery();
        deps.onRecovered?.();
      }
      return result.value;
    }
    if (result.rejections.length === 0) throw result.error;
    seen.push(...result.rejections);
    budget.noteRejection();
    const decision = budget.decide(n - 1, longestRetryAfterMs(result.rejections));
    if (!decision.retry) {
      throw new Error(describeRateLimitGiveUp(`${label} (${describeRejections(seen)})`, n, waitedHere, decision.reason), { cause: result.error });
    }
    deps.warn(describeRateLimitWait(decision.waitMs, n + 1, budget.usedMs()));
    await deps.wait(decision.waitMs, `rate-limit wait before attempt ${n + 1} of ${label}`);
    budget.addWait(decision.waitMs);
    waitedHere += decision.waitMs;
  }
}

export interface CleanupDeps {
  wait: (ms: number, description: string) => Promise<void>;
  warn: (text: string) => void;
  label: string;
}

/**
 * Cleanup deletes: CLEANUP_ATTEMPTS attempts with CLEANUP_WAIT_MS between them, repeating ONLY on 429. The last answer is returned
 * (a warning when it is still 429): a cleanup must never fail the test, and it never reads or spends the test's budget.
 */
export async function cleanupOnRateLimit<T extends { status: number }>(deps: CleanupDeps, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const result = await run();
    if (result.status !== 429) {
      if (attempt > 1) deps.warn(`recovered from HTTP 429 on ${deps.label} (cleanup), attempt ${attempt}`);
      return result;
    }
    if (attempt >= CLEANUP_ATTEMPTS) {
      deps.warn(`cleanup ${deps.label} answered HTTP 429 on all ${attempt} attempts: left as it is`);
      return result;
    }
    deps.warn(`cleanup ${deps.label} answered HTTP 429: trying again after ${Math.round(CLEANUP_WAIT_MS / 1000)} s`);
    await deps.wait(CLEANUP_WAIT_MS, `cleanup wait before attempt ${attempt + 1} of ${deps.label}`);
  }
}
