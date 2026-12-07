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

/** Loads (or lead creations) tried in all: the first one plus at most two recoveries. */
export const MAX_RECOVERY_ATTEMPTS = 3;
/** A Retry-After longer than this is capped; the wait is a poll on a clock, so it stays bounded. */
export const MAX_RETRY_AFTER_MS = 20_000;
/** Wait per attempt when the 429 carried no Retry-After. */
export const DEFAULT_RETRY_DELAY_MS = 1_000;
/**
 * Poll intervals between the createLead attempts (attempt 2 after 1 s, attempt 3 after 2 more). NOT measured: the API client shows no
 * Retry-After, and the staging bursts of 2026-12-04 lasted 1 to 6 minutes, so this only rides out a short 429, not a burst (KI-83).
 */
export const CREATE_LEAD_RETRY_INTERVALS_MS: readonly number[] = [1_000, 2_000];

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

/** Recover only when ForbiddenHome is showing, at least one start-up call answered 429 in this load, and attempts are left. */
export function shouldRecover(state: { forbiddenShowing: boolean; rejections: readonly StartupRejection[]; attempt: number }): boolean {
  return state.forbiddenShowing && state.rejections.length > 0 && state.attempt < MAX_RECOVERY_ATTEMPTS;
}

/** The wait before the next attempt: the longest Retry-After the 429s carried, else a growing default. */
export function recoveryDelayMs(rejections: readonly StartupRejection[], attempt: number): number {
  const fromHeaders = rejections.map((r) => r.retryAfterMs).filter((ms): ms is number => typeof ms === 'number');
  return fromHeaders.length > 0 ? Math.max(...fromHeaders) : DEFAULT_RETRY_DELAY_MS * attempt;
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
