import { test, expect } from '../../../src/fixtures/index';
import { ShortcutsPage } from '../../../src/modules/shortcuts/ShortcutsPage';
import { ShortcutsApi } from '../../../src/modules/shortcuts/ShortcutsApi';
import { decideShortcutsRun, detectShortcutsFeature } from '../../../src/modules/shortcuts/shortcutsFeature';
import { newContextWithoutShortcutsEntry } from '../../../src/modules/shortcuts/savedShortcutsState';
import { shortcutsToken } from '../../../src/modules/shortcuts/ShortcutsLeads';
import { AuthManager } from '../../../src/auth/authManager';
import { config, shortcutsMode } from '../../../config/config';
import { deleteLeadAndConversion } from '../../../src/utils/leadApi';
import { waitForRecordSearchable } from '../../../src/utils/waitForRecordSearchable';
import { logger } from '../../../src/utils/logger';

// Keyboard shortcuts — restricted user. The palette is not filtered by role (its pages and the sheet are the same for both users,
// report D3/D4); what differs is the DATA: the Records search is answered by the server for the signed-in user. Nothing here is
// @prodSafe: KSR2 creates leads (by API, deleted in `finally`).
// Like the UI spec, a beforeAll probe (restricted state) skips every test with a reason where the feature is not deployed
// (config.shortcuts: 'auto'); a page that does not load FAILS instead.

test.describe('Keyboard shortcuts (restricted user)', () => {
  test.beforeAll(async ({ browser }) => {
    const decision = await decideShortcutsRun(shortcutsMode(), async () => {
      const context = await new AuthManager(browser).getContextWithUsableSession('restricted');
      try {
        const page = await context.newPage();
        await page.goto(`${config.appUrl}/sales/home`, { waitUntil: 'domcontentloaded' });
        return await detectShortcutsFeature(page);
      } finally {
        await context.close();
      }
    });
    test.skip(!decision.run, decision.reason ?? 'Keyboard shortcuts not run');
  });

  // ── KSR1 ──────────────────────────────────────────────────
  // WHAT: the restricted user's chords work: g then l goes to the Leads list, c then l opens Add Lead.
  // WHY: the chords are not permission-gated in the app (report J, K: both users); this proves the restricted user has them.
  // HOW: g l starts from the Deals list so a chord that did nothing cannot pass; c l last, because an Add modal is not closed by Esc.
  test('@regression KSR1 restricted: g then l goes to Leads and c then l opens Add Lead', async ({ restrictedPage }) => {
    const shortcuts = new ShortcutsPage(restrictedPage);
    await shortcuts.open('/sales/deals/list');
    await shortcuts.pressChord('g', 'l');
    await shortcuts.expectPathname('/sales/leads/list');
    await shortcuts.pressChord('c', 'l');
    await shortcuts.expectAddModal('Add Lead');
    logger.success('KSR1 passed');
  });

  // ── KSR2 ──────────────────────────────────────────────────
  // WHAT: the restricted user's Records search finds their OWN lead and not an admin-owned lead.
  // WHY: the palette's Records search is the product's global search; it must respect ownership like the Leads list does
  //   (leads.rbac L9: an admin-owned, unshared lead is not in the restricted user's list).
  // HOW: two leads by API with ONE shared run token in the first name (so one search term matches both): one created by the
  //   restricted user (their own), one by the admin (not shared). Before any UI step the admin's search must return BOTH (so the admin
  //   lead is in the index: KI-43; otherwise its absence for the restricted user would prove nothing) and the restricted user's search
  //   must return their own lead. The palette's Records rows for the term must then be exactly the restricted user's lead. Every lead is
  //   deleted with the admin API in `finally` (an admin can delete any lead).
  test('@regression KSR2 restricted: Records search finds their own lead and not an admin-owned lead', async ({ adminPage, restrictedPage }) => {
    test.setTimeout(480000);
    const token = shortcutsToken();
    const firstName = `ksq${token}`;
    const ownLastName = `ksown${token}`;
    const adminLastName = `ksadm${token}`;
    const adminApi = await ShortcutsApi.forShortcutsPage(adminPage);
    const restrictedApi = await ShortcutsApi.forShortcutsPage(restrictedPage);
    const created: number[] = [];
    try {
      const own = await restrictedApi.createLead({ firstName, lastName: ownLastName });
      created.push(own.id);
      const adminLead = await adminApi.createLead({ firstName, lastName: adminLastName });
      created.push(adminLead.id);

      await waitForRecordSearchable({
        entity: 'lead',
        id: adminLead.id,
        request: `admin POST /v1/search/global-search (query "${firstName}")`,
        search: () => adminApi.globalSearchLeadIds(firstName),
      });
      await waitForRecordSearchable({
        entity: 'lead',
        id: own.id,
        request: `restricted POST /v1/search/global-search (query "${firstName}")`,
        search: () => restrictedApi.globalSearchLeadIds(firstName),
      });
      // Both are in the index and the admin sees both. If the restricted user's own search now also holds the admin lead, the app
      // does not hide admin-owned leads from them: that is an app behaviour, reported by this assertion, never relaxed here.
      expect(await adminApi.globalSearchLeadIds(firstName), 'the admin search returns both leads (control)').toEqual(
        expect.arrayContaining([own.id, adminLead.id])
      );
      expect(await restrictedApi.globalSearchLeadIds(firstName), 'the restricted API search returns only their own lead').toEqual([own.id]);

      const shortcuts = new ShortcutsPage(restrictedPage);
      await shortcuts.open();
      await shortcuts.pressSlash();
      await shortcuts.expectRecordsModeOpen();
      await shortcuts.typeKeysAndWaitForSearchAnswer(firstName);
      await shortcuts.expectRecordRowIn('lead', ownLastName);
      await shortcuts.expectRecordRowsExactly('lead', [ownLastName]);
    } finally {
      for (const id of [...created].reverse()) await deleteLeadAndConversion(adminApi, id);
      await adminApi.dispose();
      await restrictedApi.dispose();
    }
    logger.success('KSR2 passed');
  });

  // ── KSR3 ──────────────────────────────────────────────────
  // WHAT: in a clean state (no seen-state) the restricted user sees the intro; "Maybe later" closes it and it does not return after a reload.
  // WHY: the intro is per user and per browser (report A5, KI-78): the restricted user gets it too (3 of 3 in the report).
  // HOW: the context is built in memory from the saved restricted state without its kylas.keyboardShortcuts entry (the file is never
  //   written); the pop-up safety net is off and only raw page calls are used before the intro is answered. The recorder counts
  //   every time the intro is put into the page after the reload; Ctrl+K opening the palette is the positive control (it is ignored
  //   while the intro is open, report O6).
  test.describe('Intro dialog (clean state)', () => {
    test.use({ introPopupGuard: false });

    test('@regression KSR3 restricted: the intro shows once, "Maybe later" closes it and it does not return', async ({ browser }) => {
      const context = await newContextWithoutShortcutsEntry(browser, 'restricted');
      try {
        const page = await context.newPage();
        const shortcuts = new ShortcutsPage(page);
        await shortcuts.openWithoutDismissal();
        await shortcuts.expectIntroOpen();
        await shortcuts.clickIntroButton('Maybe later');
        await shortcuts.expectIntroClosed();
        await shortcuts.startIntroRecorder();
        await shortcuts.reloadWithoutDismissal();
        await shortcuts.waitReady();
        await shortcuts.expectIntroNeverInserted();
        await shortcuts.pressPaletteKey('Control+k');
        await shortcuts.expectPaletteOpen();
      } finally {
        await context.close();
      }
      logger.success('KSR3 passed');
    });
  });
});
