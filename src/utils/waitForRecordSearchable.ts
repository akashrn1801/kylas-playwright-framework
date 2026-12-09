import { expect } from '@playwright/test';
import { logger } from './logger';

// WHY (leads.spec.ts L54, sandbox run 45553181980; flaky in build #235 and run 45122485029, KI-43): a record is created by a
// 2xx and can still be missing from the search index that lists, lookups and duplicate "View" links read, for seconds to minutes.
// A test that opens a form or a list before the index has it fails far from the cause ("list shows []"). This polls the SAME
// request the screen will make, as the user who will see it (the caller passes an API client built from that user's page), with a
// named, bounded limit, and fails by name when the index never has the record.
export const SEARCHABLE_TIMEOUT_MS = 60000;
const SEARCHABLE_INTERVALS_MS = [1000, 2000, 3000, 5000];

export interface RecordSearchableOptions {
  entity: string;
  id: number;
  /** The request being polled, for the failure message. */
  request: string;
  /** Runs that request and returns the ids it lists. */
  search: () => Promise<number[]>;
  timeoutMs?: number;
}

/**
 * The error the poll ends with when the search callback itself threw (a 429, a 500, a transport error): that message, with its
 * HTTP status when it carries one, and the original error as `cause`. Not a KI-43 message: the index was never shown to lag.
 */
function searchFailure(entity: string, id: number, request: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const status = /\bHTTP (\d{3})\b/.exec(message)?.[1];
  return new Error(`${entity} created as id ${id}: the search in ${request} failed${status ? ` with HTTP ${status}` : ''}: ${message}`, { cause: error });
}

export async function waitForRecordSearchable(options: RecordSearchableOptions): Promise<void> {
  const { entity, id, request, search, timeoutMs = SEARCHABLE_TIMEOUT_MS } = options;
  const startedAt = Date.now();
  // WHY the callback is wrapped: expect.poll stops at the first throw and reports it like a poll that ran out, and the old catch-all
  // blamed KI-43 for both (a thrown 429 read as "search index lag"). The real error is kept here.
  let thrown: { error: unknown } | undefined;
  try {
    await expect
      .poll(
        async () => {
          try {
            const ids = await search();
            thrown = undefined; // an answer arrived: an earlier transient one no longer describes the poll
            return ids;
          } catch (error) {
            thrown = { error };
            // ADR 0030: a 429 or 5xx (the client already repeated it within its own budget) is an answer about the environment, not about the
            // index: poll on. If it is still the last thing the poll saw when the limit runs out, the failure below names it (never KI-43).
            if (/\bHTTP (429|5\d\d)\b/.test(error instanceof Error ? error.message : String(error))) {
              logger.warn(`${entity} ${id}: the search in ${request} answered a transient error, polling on: ${String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 160)}`);
              return [];
            }
            throw error;
          }
        },
        { timeout: timeoutMs, intervals: SEARCHABLE_INTERVALS_MS }
      )
      .toContain(id);
  } catch {
    if (thrown) throw searchFailure(entity, id, request, thrown.error);
    throw new Error(
      `${entity} created as id ${id} but not searchable after ${Math.round((Date.now() - startedAt) / 1000)} s (limit ${Math.round(timeoutMs / 1000)} s) in ${request}: search index lag, KI-43`
    );
  }
  logger.info(`${entity} ${id} searchable after ${Math.round((Date.now() - startedAt) / 1000)} s (${request})`);
}
