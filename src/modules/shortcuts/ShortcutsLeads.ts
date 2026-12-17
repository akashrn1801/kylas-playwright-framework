import { Page } from '@playwright/test';
import { randomInt } from 'crypto';
import { deleteLeadAndConversion } from '../../utils/leadApi';
import { ShortcutsApi } from './ShortcutsApi';

// WHY this file (2026-12-01, piece 3): the Records, details-page and recent-search tests need leads of their own (standing rule 5:
// fresh data, never a random pre-existing record). Each test creates its leads by API with a name that carries a run token, and
// the leads are deleted in `finally`, so a failing test cannot leave them behind. leadCleanup is not used because it deletes
// only with CLEANUP_TEST_DATA=1; these tests were asked to clean up every lead they create.

export interface ShortcutsLead {
  id: number;
  firstName: string;
  lastName: string;
}

export interface LeadNames {
  firstName: string;
  lastName: string;
}

/** A run token: lower-case letters and digits, unique per call (time in base 36 plus a random part). */
export function shortcutsToken(): string {
  return `${Date.now().toString(36)}${randomInt(0, 36 ** 3).toString(36).padStart(3, '0')}`;
}

/**
 * Creates one lead per entry of `names` as the admin of `page`, runs `body`, then deletes every lead it created (and what a
 * conversion would have created; none here) and disposes the API client, whatever `body` did.
 */
export async function withShortcutsLeads(
  page: Page,
  names: LeadNames[],
  body: (leads: ShortcutsLead[], api: ShortcutsApi) => Promise<void>
): Promise<void> {
  const api = await ShortcutsApi.forShortcutsPage(page);
  const created: ShortcutsLead[] = [];
  try {
    for (const name of names) {
      const lead = await api.createLead({ firstName: name.firstName, lastName: name.lastName });
      created.push({ id: lead.id, firstName: name.firstName, lastName: name.lastName });
    }
    await body(created, api);
  } finally {
    for (const lead of [...created].reverse()) await deleteLeadAndConversion(api, lead.id);
    await api.dispose();
  }
}
