/**
 * Shared base for the API helpers (2026-10-30, Leads coverage work): one place for the Bearer token,
 * the standalone request context and the request/error handling, so each entity helper only holds its
 * own endpoints.
 *
 * WHY the token is read from the live page's localStorage and the requests use their own context: the
 * Bearer value is the JWT payload's `data.accessToken` (the same source BasePage.fetchAuthenticatedApiData()
 * reads — a GET-only helper). Reading it from the page means no extra login (KI-51: logins can
 * invalidate the other session of the same account), and a standalone context means a teardown still
 * works after the page crashed. The token is never logged (standing rule 22).
 */
import { APIRequestContext, Page, request as playwrightRequest } from '@playwright/test';
import { buildApiUrl } from '../../config/config';
import { logger } from './logger';
import { apiGate, retryTransient } from './pressure';
import { describeRepeats, kindOf, looksLikeTransportError } from './transientPolicy';

export interface ApiResult<T = Record<string, unknown>> {
  status: number;
  ok: boolean;
  body: T;
  /** Set only when the shared retry policy (transientPolicy.ts) ran more than one attempt, or gave up on a transient answer. */
  attempts?: number;
  waitedMs?: number;
  gaveUp?: string;
}

export interface SendOptions {
  /**
   * A create's check (ADR 0017): true = nothing was written, false = it was written, null = cannot tell. Without it a POST that is
   * not a search is never repeated; with it the policy repeats a transient answer only when the check allows.
   */
  notWritten?: () => Promise<boolean | null>;
}

export type ApiJsonRule = Record<string, unknown>;

/** Read the Bearer value (JWT payload `data.accessToken`) from the page's localStorage. */
export async function readAccessToken(page: Page): Promise<string> {
  const accessToken = await page.evaluate(() => {
    const raw = localStorage.getItem('token');
    if (!raw) return null;
    try {
      const payload = JSON.parse(atob(raw.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return (payload?.data?.accessToken as string | undefined) ?? null;
    } catch {
      return null;
    }
  });
  if (!accessToken) {
    throw new Error(
      'readAccessToken: no usable accessToken in the page localStorage — is the page logged in and on the app origin?'
    );
  }
  return accessToken;
}

// WHY (standing rule 22): Playwright's transport errors print the request headers in their call log,
// and every request here carries `Authorization: Bearer <token>`. Anything thrown or logged from this
// layer goes through redactTokens() first.
export function redactTokens(text: string): string {
  return text.replace(/(authorization:\s*bearer\s+)\S+/gi, '$1[redacted]');
}

export abstract class ApiClient {
  protected constructor(private readonly context: APIRequestContext) {}

  protected static async createContext(token: string): Promise<APIRequestContext> {
    return playwrightRequest.newContext({
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    });
  }

  async dispose(): Promise<void> {
    await this.context.dispose();
  }

  // WHY overridable: every helper so far talks to `/v1/...`; the reports API lives under `/v3/...` (ReportApi).
  protected resolveUrl(path: string): string {
    return buildApiUrl(path);
  }

  // ADR 0030: the shared retry policy (transientPolicy.ts) is on for every client. ShortcutsApi switches it off because it has its
  // own, longer 429 budget (ADR 0024) and the two must not stack.
  protected readonly transientPolicyEnabled: boolean = true;

  // WHY no default Content-Type header: an object passed as `data` is sent as JSON with the right header
  // automatically, and a `multipart` body (call logs) needs its own boundary header, which a fixed
  // application/json header would break.
  //
  // WHY the policy (ADR 0030, docs/BACKEND_CALL_AUDIT.md A1): before it this method returned every 429 and 5xx untouched, so one
  // rate-limited `getSmartLists`, `findRules` or `PUT /v1/meetings/{id}` failed a test that passed on the rerun. Now a read (GET, or
  // a POST to a search path) and an idempotent write (PUT, DELETE) are repeated on a transport error, 429 and 500/502/503/504 with
  // backoff, jitter and Retry-After, inside per-call, per-test and per-run budgets; any other 4xx is returned at once. Any other
  // POST (a create) is NEVER repeated unless the caller passes `notWritten` (ADR 0017). The LAST answer is returned as it is; when
  // repeats happened the result says how many and sendOrThrow puts it in the error text.
  protected async send<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    data?: unknown,
    multipart?: Record<string, string>,
    options: SendOptions = {}
  ): Promise<ApiResult<T>> {
    if (!this.transientPolicyEnabled) return this.sendOnceWithTransportRepeat<T>(method, path, data, multipart);
    const url = this.resolveUrl(path);
    const label = `${method} ${path.split('?')[0]}`;
    const { value, attempts, waitedMs, gaveUp } = await retryTransient<ApiResult<T>>(
      'api',
      label,
      kindOf(method, path),
      async () => {
        let response;
        try {
          response = await apiGate.run(() => this.context.fetch(url, multipart ? { method, multipart } : { method, data }));
        } catch (error) {
          throw new Error(redactTokens(String(error)));
        }
        const text = await response.text();
        let body: unknown = text;
        try {
          body = text ? JSON.parse(text) : {};
        } catch {
          /* non-JSON body is kept as text */
        }
        const status = response.status();
        return {
          value: { status, ok: response.ok(), body: body as T },
          outcome: { status, retryAfter: response.headers()['retry-after'], body: text },
        };
      },
      { notWritten: options.notWritten, isTransportError: looksLikeTransportError }
    );
    return attempts > 1 || gaveUp ? { ...value, attempts, waitedMs, ...(gaveUp ? { gaveUp } : {}) } : value;
  }

  // The pre-ADR-0030 behaviour, kept only for a client that runs its own policy (ShortcutsApi): GET/PUT/DELETE repeat once on a
  // dropped connection; POST never (WHY, evidence and the 2026-10-30 measurements: git history of this method).
  private async sendOnceWithTransportRepeat<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    data?: unknown,
    multipart?: Record<string, string>
  ): Promise<ApiResult<T>> {
    const idempotent = method !== 'POST';
    let response;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await this.context.fetch(this.resolveUrl(path), multipart ? { method, multipart } : { method, data });
        break;
      } catch (error) {
        if (!idempotent || attempt >= 2 || !/socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(error))) {
          throw new Error(redactTokens(String(error)));
        }
        logger.warn(
          `API ${method} ${this.resolveUrl(path)}: connection dropped before a response (attempt ${attempt}/2) — retrying once`
        );
      }
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON body is kept as text */
    }
    return { status: response.status(), ok: response.ok(), body: body as T };
  }

  protected async sendOrThrow<T>(
    label: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    data?: unknown,
    options: SendOptions = {}
  ): Promise<T> {
    const result = await this.send<T>(method, path, data, undefined, options);
    if (!result.ok) {
      // WHY the full status/code/message in the error: failures must explain themselves
      // (the same rule the UI create path follows — see LeadsPage.appendCreateDetail()).
      throw new Error(
        `${label} failed: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 400)}${describeRepeats(result.attempts ?? 1, result.waitedMs ?? 0, result.gaveUp)}`
      );
    }
    return result.body;
  }

  /** A single-rule `jsonRule` (the shape every list filter sends). */
  static rule(field: string, operator: 'equal' | 'contains' | 'in', value: string, type = 'string'): ApiJsonRule {
    return { rules: [{ operator, id: field, field, type, value }], condition: 'AND', valid: true };
  }
}
