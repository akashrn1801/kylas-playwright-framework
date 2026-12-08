import { Page, expect } from '@playwright/test';
import { ApiLead, LeadApi, readAccessToken } from '../../utils/leadApi';
import { logger } from '../../utils/logger';
import { config } from '../../../config/config';
import { CREATE_LEAD_RETRY_INTERVALS_MS, MAX_RECOVERY_ATTEMPTS, isHttp429Error } from './startupRecovery';

// WHY this file (2026-12-01, piece 3): the Records tests create their own leads by API (LeadApi) and must wait until the search
// index returns them BEFORE searching in the palette (KI-43: a created record can be missing from the index for seconds to
// minutes). The palette's own search is `POST /v1/search/global-search` with `{ query, entities }` (report I1), so the wait polls
// that same request as the same admin. The response is one group per entity: `content[]` of `{ entityType, values: [{ id, ... }] }`.

interface GlobalSearchGroup {
  entityType?: string;
  values?: Array<{ id?: number }>;
}

export class ShortcutsApi extends LeadApi {
  static async forShortcutsPage(page: Page): Promise<ShortcutsApi> {
    return new ShortcutsApi(await ShortcutsApi.createContext(await readAccessToken(page)));
  }

  /**
   * The lead creation of the shortcuts fixtures, with the bounded retry on HTTP 429 ONLY (ADR 0024, the exception to "no retries":
   * a 429 means the request was rejected, so repeating it cannot create a duplicate; on staging the creation was rejected during
   * 429 bursts, KS14 and KSR2 on 2026-12-04). The retry IS the poll: `expect.poll` calls the attempt, and only the answer "rejected
   * with 429" makes it call again, after CREATE_LEAD_RETRY_INTERVALS_MS (no sleep, no waitForTimeout: the attempt is the probe).
   * Anything else is thrown by the attempt, which stops the poll at once with that error unchanged; the last attempt throws a
   * message naming the 429. The API client does not expose response headers, so no Retry-After is read.
   * Every recovery is logged ("recovered from HTTP 429 on createLead") so the runs that needed one can be counted.
   */
  async createLead(overrides: Record<string, unknown> & { firstName: string }): Promise<ApiLead> {
    let attempt = 0;
    let created: ApiLead | undefined;
    await expect
      .poll(
        async () => {
          attempt += 1;
          try {
            created = await super.createLead(overrides);
            return 'created';
          } catch (error) {
            if (!isHttp429Error(error)) throw error;
            if (attempt >= MAX_RECOVERY_ATTEMPTS) {
              throw new Error(
                `createLead was rejected with HTTP 429 on all ${attempt} of ${MAX_RECOVERY_ATTEMPTS} attempts. Last: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
              );
            }
            logger.warn(`createLead answered HTTP 429 (attempt ${attempt} of ${MAX_RECOVERY_ATTEMPTS}): trying again`);
            return 'rejected with 429';
          }
        },
        { message: 'createLead (retried on HTTP 429 only)', intervals: [...CREATE_LEAD_RETRY_INTERVALS_MS], timeout: config.timeouts.navigation }
      )
      .toBe('created');
    if (attempt > 1) logger.warn(`recovered from HTTP 429 on createLead, attempt ${attempt}`);
    return created as ApiLead;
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
