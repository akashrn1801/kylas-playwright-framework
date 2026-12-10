import { Page, test } from '@playwright/test';
import { ApiResult, LeadApi, readAccessToken } from '../../utils/leadApi';
import { logger } from '../../utils/logger';
import { RateLimitBudget, apiAttempt, cleanupOnRateLimit, retryOnRateLimit } from './startupRecovery';
import { waitForClock } from './startupWait';

// WHY this file (2026-12-01, piece 3): the Records tests create their own leads by API (LeadApi) and must wait until the search
// index returns them BEFORE searching in the palette (KI-43: a created record can be missing from the index for seconds to
// minutes). The palette's own search is `POST /v1/search/global-search` with `{ query, entities }` (report I1), so the wait polls
// that same request as the same admin. The response is one group per entity: `content[]` of `{ entityType, values: [{ id, ... }] }`.

interface GlobalSearchGroup {
  entityType?: string;
  values?: Array<{ id?: number }>;
}

// One budget per test, shared by its page loads and API calls (ShortcutsPage uses it too). Playwright runs one test at a time per
// worker, so the budget of the previous test is dropped when a new test id shows up. The test's start is not exposed, so the
// time used is measured from the first shortcuts page or API of the test; the login fixture before that is not counted, which
// the 30 s reserve covers. Outside a running test (scripts) there is no test timeout, so only the 75 s budget applies.
let current: { testId: string; startedAt: number; budget: RateLimitBudget } | undefined;

export function testRateLimitBudget(): RateLimitBudget {
  let testId = 'no-test';
  let timeoutMs = 0;
  try {
    const info = test.info();
    testId = info.testId;
    timeoutMs = info.timeout;
  } catch {
    /* test.info() throws outside a running test */
  }
  if (!current || current.testId !== testId) {
    const startedAt = Date.now();
    current = {
      testId,
      startedAt,
      budget: new RateLimitBudget(
        () => Date.now(),
        () => (timeoutMs > 0 ? timeoutMs - (Date.now() - startedAt) : Number.POSITIVE_INFINITY)
      ),
    };
  }
  return current.budget;
}

/** For scripts only (scripts/check-ui-resilience.ts): forgets the budget of the "no test" run, so a proof case starts with a fresh 75 s. */
export function forgetTestRateLimitBudget(): void {
  current = undefined;
}

/** Puts "rate-limited: n recoveries, s s waited" on the running test (one annotation, rewritten after each recovery). */
export function annotateRateLimit(budget: RateLimitBudget): void {
  try {
    const annotations = test.info().annotations;
    const existing = annotations.find((a) => a.type === 'rate-limited');
    if (existing) existing.description = budget.annotation();
    else annotations.push({ type: 'rate-limited', description: budget.annotation() });
  } catch {
    /* outside a running test the log lines are the record */
  }
}

export class ShortcutsApi extends LeadApi {
  // ADR 0030: this client keeps its own 429 budget (ADR 0024); the shared policy is off here so the two never stack.
  protected override readonly transientPolicyEnabled: boolean = false;

  static async forShortcutsPage(page: Page): Promise<ShortcutsApi> {
    testRateLimitBudget();
    return new ShortcutsApi(await ShortcutsApi.createContext(await readAccessToken(page)));
  }

  /**
   * EVERY call of this client (create, search, get, global search; send is the one path they all take) is repeated on HTTP 429
   * ONLY (ADR 0024, the exception to "no retries": a 429 means the request was rejected, so repeating it cannot create a
   * duplicate). The waits and limits are startupRecovery.ts's: 2, 6, 15, 22, 28 s, at most 5 retries, 75 s per test from its first
   * 429, none that would leave under 30 s of the test's time; then it throws naming the endpoint and the time waited. The API
   * client does not expose response headers, so no Retry-After is read here. A 500, any other status and a transport error are
   * returned or thrown at once, unchanged. DELETE (cleanup) makes 2 attempts 8 s apart and then returns the 429 with a warning.
   * Every recovery logs "recovered from HTTP 429 on <call>, attempt N" and the test is annotated "rate-limited".
   */
  protected async send<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    data?: unknown,
    multipart?: Record<string, string>
  ): Promise<ApiResult<T>> {
    const endpoint = path.split('?')[0];
    const label = `${method} ${endpoint}`;
    if (method === 'DELETE') {
      return cleanupOnRateLimit({ wait: waitForClock, warn: (text) => logger.warn(text), label }, () => super.send<T>(method, path, data, multipart));
    }
    const budget = testRateLimitBudget();
    return retryOnRateLimit<ApiResult<T>>(
      { budget, wait: waitForClock, warn: (text) => logger.warn(text), recoveredPrefix: 'recovered from HTTP 429 on', label, onRecovered: () => annotateRateLimit(budget) },
      async () => {
        return apiAttempt(endpoint, await super.send<T>(method, path, data, multipart));
      }
    );
  }

  /** The lead ids the palette's global search returns for `query` (the same call the palette makes, LEAD only). */
  async globalSearchLeadIds(query: string): Promise<number[]> {
    const result = await this.sendOrThrow<{ content?: GlobalSearchGroup[] }>('globalSearchLeadIds', 'POST', '/search/global-search', {
      query,
      entities: ['LEAD'],
    });
    const group = (result.content ?? []).find((g) => g.entityType === 'LEAD');
    return (group?.values ?? []).map((v) => v.id).filter((id): id is number => typeof id === 'number');
  }
}
