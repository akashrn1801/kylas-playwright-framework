import { Page } from '@playwright/test';
import { LeadApi, readAccessToken } from '../../utils/leadApi';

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
