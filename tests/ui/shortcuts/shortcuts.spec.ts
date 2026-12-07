import { Browser, Page } from '@playwright/test';
import { test, expect } from '../../../src/fixtures/index';
import { ShortcutsPage, ChordModifier } from '../../../src/modules/shortcuts/ShortcutsPage';
import { decideShortcutsRun, detectShortcutsFeature } from '../../../src/modules/shortcuts/shortcutsFeature';
import { AuthManager } from '../../../src/auth/authManager';
import { config, shortcutsMode } from '../../../config/config';
import { logger } from '../../../src/utils/logger';
import { shortcutsToken, withShortcutsLeads, ShortcutsLead } from '../../../src/modules/shortcuts/ShortcutsLeads';
import { ShortcutsApi } from '../../../src/modules/shortcuts/ShortcutsApi';
import { readSavedShortcutsValue, newContextWithoutShortcutsEntry } from '../../../src/modules/shortcuts/savedShortcutsState';
import { LeadApi } from '../../../src/utils/leadApi';
import { waitForRecordSearchable } from '../../../src/utils/waitForRecordSearchable';

// Keyboard shortcuts (the Ctrl K command palette and the header search hint) — admin, UI.
// Source of truth: ~/shortcuts-explore/REPORT.md (QA, 2026-12-01). Nothing here creates or saves a record, but the feature
// is not read-only content of the account either, so none of these is @prodSafe. Every key is pressed with focus on the
// body, after the header palette-key hint is visible (keys pressed earlier on a full page load are dropped).
// The describe's beforeAll probes the app once per worker (admin state) and skips every test with a reason where the feature is
// not deployed; a page that does not load FAILS instead (src/modules/shortcuts/shortcutsFeature.ts, config.shortcuts: 'auto').

// KS5: the `c` chords (report K1 to K8). Nothing is saved: the form is only opened (an Add modal is not closed by Esc, so
// the tests do not close it; the browser context is discarded with the test).
const CREATE_CHORDS: Array<{ id: string; letter: string; opens: { modal: string } | { quickTask: true } | { path: string } }> = [
  { id: 'KS5a', letter: 'l', opens: { modal: 'Add Lead' } },
  { id: 'KS5b', letter: 'c', opens: { modal: 'Add Contact' } },
  { id: 'KS5c', letter: 'o', opens: { modal: 'Add Company' } },
  { id: 'KS5d', letter: 'd', opens: { modal: 'Add Deal' } },
  { id: 'KS5e', letter: 'q', opens: { modal: 'Add Quotation' } },
  { id: 'KS5f', letter: 'm', opens: { modal: 'Add Meeting' } },
  { id: 'KS5g', letter: 't', opens: { quickTask: true } },
  { id: 'KS5h', letter: 'r', opens: { path: '/sales/reports/create' } },
];

// KS6: the `g` chords (report J1 to J9), asserted by URL. The start page differs from the destination, so a chord that
// did nothing cannot pass.
const GO_TO_CHORDS: Array<{ id: string; letter: string; path: string }> = [
  { id: 'KS6a', letter: 'h', path: '/sales/home' },
  { id: 'KS6b', letter: 'l', path: '/sales/leads/list' },
  { id: 'KS6c', letter: 'd', path: '/sales/deals/list' },
  { id: 'KS6d', letter: 'c', path: '/sales/contacts/list' },
  { id: 'KS6e', letter: 'o', path: '/sales/companies/list' },
  { id: 'KS6f', letter: 't', path: '/sales/tasks/list' },
  { id: 'KS6g', letter: 'm', path: '/sales/meetings/list' },
  { id: 'KS6h', letter: 'r', path: '/sales/reports/list' },
  { id: 'KS6i', letter: 's', path: '/setup' },
];
const LEADS_LIST = '/sales/leads/list';
const DEALS_LIST = '/sales/deals/list';
const CONTACTS_LIST = '/sales/contacts/list';

test.describe('Keyboard shortcuts (admin)', () => {
  test.beforeAll(async ({ browser }) => {
    const decision = await decideShortcutsRun(shortcutsMode(), async () => {
      const context = await new AuthManager(browser).getContextWithUsableSession('admin');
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

  // ── KS1a ──────────────────────────────────────────────────
  // WHAT: Ctrl+K opens the command palette (pages mode, input focused) and Esc closes it.
  // WHY: the one shortcut the app tells the user to remember; everything else in the feature starts here.
  test('@smoke @regression KS1a admin: Ctrl+K opens the command palette and Esc closes it', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressPaletteKey('Control+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.expectPagesMode();
    await shortcuts.pressEscape();
    await shortcuts.expectPaletteClosed();
    logger.success('KS1a passed');
  });

  // ── KS1b ──────────────────────────────────────────────────
  // WHAT: Meta+K opens it too (the Mac key), and Esc closes it.
  // WHY: proven 3 of 3 on Chromium for Linux; the app listens to both modifiers.
  test('@regression KS1b admin: Meta+K opens the command palette and Esc closes it', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressPaletteKey('Meta+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.pressEscape();
    await shortcuts.expectPaletteClosed();
    logger.success('KS1b passed');
  });

  // ── KS2 ───────────────────────────────────────────────────
  // WHAT: typing "lea" in the pages mode lists a "Go to" row first (Leads), the fallback "Search records for “lea”" row last,
  //   and makes no global search call.
  // WHY: a text search of pages and actions is local; records are searched only from the Records mode (report H1, H4).
  // HOW: the calls are recorded from before the typing; the filter has finished when the last row is the fallback row.
  test('@regression KS2 admin: typing in the palette lists Go to first and a record-search row last, with no API call', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    const recorder = shortcuts.recordGlobalSearchCalls();
    try {
      await shortcuts.pressPaletteKey('Control+k');
      await shortcuts.expectPaletteOpen();
      await shortcuts.typeInPalette('lea');
      await shortcuts.expectGoToListedFirst('Leads');
      await shortcuts.expectLastOptionIsRecordSearch('lea');
      shortcuts.expectNoGlobalSearchCalls(recorder);
    } finally {
      recorder.stop();
    }
    logger.success('KS2 passed');
  });

  // ── KS2b ──────────────────────────────────────────────────
  // WHAT: "company" also lists a Settings page row (Company Form Fields, "Settings · Customizations"), not only the Create row.
  // WHY: the pages mode searches the Settings pages too, and ranks them above "Create" for this text (report R5).
  test('@regression KS2b admin: typing "company" lists a Settings page row', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressPaletteKey('Control+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.typeInPalette('company');
    await shortcuts.expectOptionRow(/Company/, /Settings/);
    logger.success('KS2b passed');
  });

  // ── KS4 ───────────────────────────────────────────────────
  // WHAT: a leading "/" switches the palette to Records mode; Backspace on the empty Records box goes back to pages mode.
  // WHY: the Records pill is removed by Backspace, 3 of 3 for both users (report G5, G6).
  test('@regression KS4 admin: Backspace on an empty Records box returns to the pages mode', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressPaletteKey('Control+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.typeLeadingSlashInPalette();
    await shortcuts.expectRecordsMode();
    await shortcuts.pressBackspace();
    await shortcuts.expectPagesMode();
    await shortcuts.expectPaletteOpen();
    logger.success('KS4 passed');
  });

  // ── KS12a ─────────────────────────────────────────────────
  // WHAT: the header search shows the palette key (Ctrl or ⌘, then K) and a click on it opens the palette.
  // WHY: the mouse route to the palette; the hint follows the user's palette-key setting (report Q1, Q5, U2).
  test('@regression KS12a admin: the header shows the palette key and a click on it opens the palette', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.expectHeaderPaletteKey();
    await shortcuts.openPaletteFromHeaderButton();
    await shortcuts.expectPaletteOpen();
    logger.success('KS12a passed');
  });

  // ── KS12b ─────────────────────────────────────────────────
  // WHAT: with "Enable keyboard shortcuts" off, the header palette button is still visible and a click on it opens the palette.
  // WHY: switching the shortcuts off must not remove the mouse route (report P2: 3 of 3, also after a reload).
  // HOW: turned off through the sheet's own settings; the preference lives in this test's browser context only.
  //   Only what the report proved is asserted; "no shortcut works with the shortcuts off" is KS10a's job.
  test('@regression KS12b admin: with shortcuts off the header button still opens the palette', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.turnShortcutsOffInSettings();
    await shortcuts.expectHeaderPaletteButtonVisible();
    await shortcuts.openPaletteFromHeaderButton();
    await shortcuts.expectPaletteOpen();
    logger.success('KS12b passed');
  });

  // ── KS5 ───────────────────────────────────────────────────
  // WHAT: c then a letter opens the create form (c+l/c/o/d/q/m an "Add <Entity>" modal, c+t the quick-task panel) or, for c+r,
  //   goes to /sales/reports/create. One test per chord.
  // WHY: the create chords are the feature's main shortcut set (report K1 to K8: 3 of 3 for both users).
  for (const { id, letter, opens } of CREATE_CHORDS) {
    test(`@regression ${id} admin: c then ${letter} opens the create form`, async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open(LEADS_LIST);
      await shortcuts.pressChord('c', letter);
      if ('modal' in opens) await shortcuts.expectAddModal(opens.modal);
      else if ('quickTask' in opens) await shortcuts.expectQuickTaskForm();
      else await shortcuts.expectPathname(opens.path);
      logger.success(`${id} passed`);
    });
  }

  // ── KS5y ──────────────────────────────────────────────────
  // WHAT: the letters c and l typed into the palette box stay search text (value "cl") and open no form.
  // WHY: a chord must not fire while a text box has focus (report M12).
  // HOW: not vacuous: after the typing, Esc closes the palette and a real chord (c then d) opens Add Deal; by then an
  //   Add Lead modal would have appeared too, and it must not exist.
  test('@regression KS5y admin: c and l typed in the palette box stay search text and open no form', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open(LEADS_LIST);
    await shortcuts.pressPaletteKey('Control+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.typeKeysInPalette('cl');
    await shortcuts.expectPaletteInputValue('cl');
    await shortcuts.pressEscape();
    await shortcuts.expectPaletteClosed();
    await shortcuts.pressChord('c', 'd');
    await shortcuts.expectAddModal('Add Deal');
    await shortcuts.expectNoAddModal('Add Lead');
    logger.success('KS5y passed');
  });

  // ── KS6 ───────────────────────────────────────────────────
  // WHAT: g then a letter goes to the page (h home, l leads, d deals, c contacts, o companies, t tasks, m meetings, r reports,
  //   s settings), asserted by the URL path. One test per chord.
  // WHY: report J1 to J9: 3 of 3 for both users.
  for (const { id, letter, path } of GO_TO_CHORDS) {
    test(`@regression ${id} admin: g then ${letter} goes to ${path}`, async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open(path === LEADS_LIST ? DEALS_LIST : LEADS_LIST);
      await shortcuts.pressChord('g', letter);
      await shortcuts.expectPathname(path);
      logger.success(`${id} passed`);
    });
  }

  // ── KS7a ──────────────────────────────────────────────────
  // WHAT: the literal "?" key opens the shortcut sheet (a dialog) with the sections General (4 rows), Create new (8),
  //   Go to (9) and On a record (3); Esc closes it.
  // WHY: report D1 to D3 and T3. The "?" is pressed literally: Playwright's Shift+/ is read as "/" and opens Records mode.
  test('@regression KS7a admin: "?" opens the shortcut sheet with its sections and Esc closes it', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open(LEADS_LIST);
    await shortcuts.pressQuestionMark();
    await shortcuts.expectSheetOpen();
    await shortcuts.expectSheetSections([
      { name: 'General', rows: 4 },
      { name: 'Create new', rows: 8 },
      { name: 'Go to', rows: 9 },
      { name: 'On a record', rows: 3 },
    ]);
    await shortcuts.pressEscape();
    await shortcuts.expectSheetClosed();
    logger.success('KS7a passed');
  });

  // ── KS7b ──────────────────────────────────────────────────
  // WHAT: typing a word in the sheet's filter narrows the rows to those whose label holds it.
  // WHY: report T1 (the filter matches labels only). The row counts are read live, not hardcoded.
  test('@regression KS7b admin: the sheet filter narrows the rows by label', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open(LEADS_LIST);
    await shortcuts.pressQuestionMark();
    await shortcuts.expectSheetOpen();
    const before = await shortcuts.countSheetRows();
    await shortcuts.filterSheet('deal');
    await shortcuts.expectSheetFilteredTo('deal', before);
    logger.success('KS7b passed');
  });

  // ── KS8a to KS8e ──────────────────────────────────────────
  // WHAT: the single-key chord (g then l, to the Leads list) is blocked (a) while typing in a text box, (b) while the sheet is
  //   open, and with (c) Ctrl, (d) Alt or (e) Meta held on g.
  // WHY: report M6, M9, M10.
  // HOW: absence must not pass vacuously. The navigations of the main frame are recorded from the start; the blocked
  //   sequence is pressed from the Deals list (so a chord that did fire would navigate); then a REAL chord (g then c) goes to
  //   the Contacts list, and the recorded history must hold exactly that one destination. The real chord arriving proves the
  //   app was listening; the Leads list in the history would mean the blocked sequence fired.
  const expectBlockedThenRealChord = async (
    shortcuts: ShortcutsPage,
    blocked: () => Promise<void>,
    beforeRealChord: () => Promise<void> = async () => undefined
  ): Promise<void> => {
    await shortcuts.open(DEALS_LIST);
    const recorder = shortcuts.recordNavigations();
    try {
      await blocked();
      await beforeRealChord();
      await shortcuts.pressChord('g', 'c');
      await shortcuts.expectNavigationsToEqual(recorder, [CONTACTS_LIST]);
    } finally {
      recorder.stop();
    }
  };

  test('@regression KS8a admin: g then l typed in a text box is text, not a chord', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await expectBlockedThenRealChord(shortcuts, async () => {
      await shortcuts.typeInHeaderSearchBox('gl');
      await shortcuts.expectHeaderSearchBoxValue('gl');
      shortcuts.expectPathnameUnchanged(DEALS_LIST);
    });
    logger.success('KS8a passed');
  });

  test('@regression KS8b admin: g then l is blocked while the sheet is open', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await expectBlockedThenRealChord(
      shortcuts,
      async () => {
        await shortcuts.pressQuestionMark();
        await shortcuts.expectSheetOpen();
        await shortcuts.pressChord('g', 'l');
        await shortcuts.expectSheetOpen();
      },
      async () => {
        await shortcuts.pressEscape();
        await shortcuts.expectSheetClosed();
      }
    );
    logger.success('KS8b passed');
  });

  const heldModifiers: Array<{ id: string; modifier: ChordModifier }> = [
    { id: 'KS8c', modifier: 'Control' },
    { id: 'KS8d', modifier: 'Alt' },
    { id: 'KS8e', modifier: 'Meta' },
  ];
  for (const { id, modifier } of heldModifiers) {
    test(`@regression ${id} admin: ${modifier}+g then l is not a chord`, async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await expectBlockedThenRealChord(shortcuts, () => shortcuts.pressChordWithModifier(modifier));
      logger.success(`${id} passed`);
    });
  }

  // ── Piece 3: Records, details-page keys, recent searches ──────────────────────────────────────────────────────────────────
  // Tests with a lead of their own: created by API with a run-token name (src/modules/shortcuts/ShortcutsLeads.ts), deleted in
  // `finally`. The palette's own search request is polled until it returns the lead BEFORE any Records search (KI-43).
  const waitSearchableByGlobalSearch = async (api: ShortcutsApi, id: number, query: string): Promise<void> => {
    await waitForRecordSearchable({
      entity: 'lead',
      id,
      request: `POST /v1/search/global-search (query "${query}")`,
      search: () => api.globalSearchLeadIds(query),
    });
  };

  // ── KS3a ──────────────────────────────────────────────────
  // WHAT: "/" pressed with focus on the body opens the palette in Records mode (the "Records" pill, the "Search records" box).
  // WHY: report G4: 3 of 3 for both users.
  test('@regression KS3a admin: "/" from the body opens the palette in Records mode', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressSlash();
    await shortcuts.expectRecordsModeOpen();
    logger.success('KS3a passed');
  });

  // ── KS3b ──────────────────────────────────────────────────
  // WHAT: a leading "/" typed into the open palette switches to Records mode and is not kept in the box.
  // WHY: report G5.
  test('@regression KS3b admin: a leading "/" typed in the palette switches to Records mode', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressPaletteKey('Control+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.typeLeadingSlashInPalette();
    await shortcuts.expectRecordsModeOpen();
    await shortcuts.expectPaletteInputEmpty();
    logger.success('KS3b passed');
  });

  // ── KS3c ──────────────────────────────────────────────────
  // WHAT: the last row of a text search ("Search records for “lea”") switches the palette to Records mode.
  // WHY: report H1 (the fallback row) and Q4. Only the mode is asserted: what the box holds after the switch was not recorded.
  test('@regression KS3c admin: the last row "Search records for…" switches to Records mode', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    await shortcuts.pressPaletteKey('Control+k');
    await shortcuts.expectPaletteOpen();
    await shortcuts.typeInPalette('lea');
    await shortcuts.expectLastOptionIsRecordSearch('lea');
    await shortcuts.activateLastOption();
    await shortcuts.expectRecordsModeOpen();
    logger.success('KS3c passed');
  });

  // ── KS3d ──────────────────────────────────────────────────
  // WHAT: in Records mode, under 3 characters shows "Type at least 3 characters" and makes no POST /v1/search/global-search.
  // WHY: report H5. Not vacuous: a third character then DOES make the call, so the recorder is proven to see it.
  test('@regression KS3d admin: under 3 characters shows the hint and makes no global search call', async ({ adminPage }) => {
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    const recorder = shortcuts.recordGlobalSearchCalls();
    try {
      await shortcuts.pressSlash();
      await shortcuts.expectRecordsModeOpen();
      await shortcuts.typeInPalette('pl');
      await shortcuts.expectTooShortHint();
      shortcuts.expectNoGlobalSearchCalls(recorder);
      await shortcuts.typeInPalette('plx');
      await shortcuts.expectGlobalSearchCalled(recorder);
    } finally {
      recorder.stop();
    }
    logger.success('KS3d passed');
  });

  // ── KS3e ──────────────────────────────────────────────────
  // WHAT: searching in Records mode for our own lead's unique first name shows the lead grouped under "Leads", and the
  //   global search POST was made.
  // WHY: report I1, I4. The lead is ours (run-token name), so the match cannot be another test's record.
  test('@regression KS3e admin: a Records search shows our own lead under Leads and calls the global search', async ({ adminPage }) => {
    test.setTimeout(480000);
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    const token = shortcutsToken();
    await withShortcutsLeads(adminPage, [{ firstName: `ksf${token}`, lastName: `ksl${token}` }], async ([lead], api) => {
      await waitSearchableByGlobalSearch(api, lead.id, lead.firstName);
      const recorder = shortcuts.recordGlobalSearchCalls();
      try {
        await shortcuts.pressSlash();
        await shortcuts.expectRecordsModeOpen();
        await shortcuts.typeInPalette(lead.firstName);
        await shortcuts.expectRecordRowIn('lead', lead.firstName);
        await shortcuts.expectGlobalSearchCalled(recorder);
      } finally {
        recorder.stop();
      }
    });
    logger.success('KS3e passed');
  });

  // ── KS3f ──────────────────────────────────────────────────
  // WHAT: Enter on the first Records row "See all results" closes the palette; the header search box holds the term with
  //   aria-expanded=true, #search-results is filled, and the URL path is unchanged.
  // WHY: report Y1 to Y6: "See all results" continues the search in the header global search, it does not navigate.
  test('@regression KS3f admin: Enter on "See all results" hands the term to the header search', async ({ adminPage }) => {
    test.setTimeout(480000);
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    const token = shortcutsToken();
    await withShortcutsLeads(adminPage, [{ firstName: `ksf${token}`, lastName: `ksl${token}` }], async ([lead], api) => {
      await waitSearchableByGlobalSearch(api, lead.id, lead.firstName);
      const pathBefore = shortcuts.currentPathname();
      await shortcuts.pressSlash();
      await shortcuts.expectRecordsModeOpen();
      await shortcuts.typeInPalette(lead.firstName);
      await shortcuts.expectRecordRowIn('lead', lead.firstName);
      await shortcuts.expectActiveOptionContains('See all results');
      await shortcuts.pressEnter();
      await shortcuts.expectHeaderSearchTookOver(lead.firstName, pathBefore);
    });
    logger.success('KS3f passed');
  });

  // ── KS9 ───────────────────────────────────────────────────
  // WHAT: "e" on a lead's details page opens the "Edit Lead" modal.
  // WHY: report N3, X3. The gate is the lead's own GET /v1/leads/<id> (armed before opening) plus the heading showing the name.
  // HOW: the details page is opened by its DIRECT URL: report X3.4 proved `e` works after a full page load once that gate has
  //   passed (3 of 3 for both users), so the lead does not have to be opened from the list. (`j` and `k` do need the list: KS13.)
  test('@regression KS9 admin: "e" on a lead details page opens Edit Lead', async ({ adminPage }) => {
    test.setTimeout(480000);
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    const token = shortcutsToken();
    await withShortcutsLeads(adminPage, [{ firstName: `ksf${token}`, lastName: `ksl${token}` }], async ([lead]) => {
      await shortcuts.openLeadDetailsByUrl(lead.id, lead.firstName);
      await shortcuts.pressSingleKey('e');
      await shortcuts.expectEditLeadModal();
    });
    logger.success('KS9 passed');
  });

  // ── KS13a, KS13b ──────────────────────────────────────────
  // WHAT: two leads share one unique token in their names. The Leads list is searched by the token, one lead is opened from the
  //   list row, the gate passes (its GET and the heading), then (a) "j" moves to a DIFFERENT lead id (the heading changes) and
  //   (b) "k" after that returns to the original id.
  // WHY: report N1, X1: j and k follow the list the user came from. The next lead is NOT asserted to be our second lead: other
  //   tests create leads on QA, so the neighbour in the list order can be any lead.
  // HOW the list context is kept: not in browser storage (the sessionStorage and localStorage key names are the same on the list and
  //   on the details page, QA run 2026-12-01); the details URL carries only the id and a reload loses it (report N1, X2).
  const openFromListWithTwoLeads = async (
    shortcuts: ShortcutsPage,
    adminPage: Page,
    run: (opened: ShortcutsLead) => Promise<void>
  ): Promise<void> => {
    await shortcuts.open('/sales/leads/list');
    const token = shortcutsToken();
    const firstName = `ksf${token}`;
    await withShortcutsLeads(
      adminPage,
      [
        { firstName, lastName: `ksa${token}` },
        { firstName, lastName: `ksb${token}` },
      ],
      async (leads, api) => {
        for (const lead of leads) {
          await waitForRecordSearchable({
            entity: 'lead',
            id: lead.id,
            request: 'POST /v1/search/lead (firstName contains the shared token)',
            search: async () => (await api.searchLeads(LeadApi.rule('firstName', 'contains', firstName), { fields: ['id'], size: 20 })).content.map((l) => l.id),
          });
        }
        const originalId = await shortcuts.openLeadFromListSearch(firstName, leads.map((l) => l.id));
        const opened = leads.find((lead) => lead.id === originalId);
        if (!opened) throw new Error(`The opened lead ${originalId} is not one of the leads this test created`);
        await run(opened);
      }
    );
  };

  test('@regression KS13a admin: j on a lead opened from the list moves to a different lead', async ({ adminPage }) => {
    test.setTimeout(480000);
    const shortcuts = new ShortcutsPage(adminPage);
    await openFromListWithTwoLeads(shortcuts, adminPage, async (opened) => {
      const nextId = await shortcuts.pressNavKeyToOtherLead('j', opened.id);
      expect(nextId, 'j must open a different lead').not.toBe(opened.id);
      // the heading no longer holds the name only the original lead has
      await shortcuts.expectLeadHeadingLacks(opened.lastName);
    });
    logger.success('KS13a passed');
  });

  test('@regression KS13b admin: k after j returns to the original lead', async ({ adminPage }) => {
    test.setTimeout(480000);
    const shortcuts = new ShortcutsPage(adminPage);
    await openFromListWithTwoLeads(shortcuts, adminPage, async (opened) => {
      const nextId = await shortcuts.pressNavKeyToOtherLead('j', opened.id);
      expect(nextId, 'j must open a different lead').not.toBe(opened.id);
      // k returns to the ORIGINAL lead: by id (the lead's own GET and the URL), then the heading holds the name the fixture gave it
      await shortcuts.pressNavKeyToLead('k', opened.id);
      await shortcuts.expectLeadHeadingHasName(opened.firstName, opened.lastName);
    });
    logger.success('KS13b passed');
  });

  // ── KS14 ──────────────────────────────────────────────────
  // WHAT: a Records search that finds records is added to Recent searches: two searches (the lead's first name, then its last name,
  //   3+ characters each); reopening the palette in pages mode lists both under Recent searches, newest first.
  // WHY: report S (corrected 2026-12-01): the app saves a recent search when the palette's own search ANSWERS with results, a few ms
  //   later, not on Enter; the header search writes nothing. Each term is waited for in the index first (KI-43).
  // HOW: real key presses only. locator.clear() / fill() on the palette box made the app write an empty list, which wiped the first
  //   term (QA probe 2026-12-01), so the second search starts from a freshly opened, empty Records box (Esc, then "/").
  test('@regression KS14 admin: a Records search that finds records is added to Recent searches, newest first', async ({ adminPage }) => {
    test.setTimeout(480000);
    const shortcuts = new ShortcutsPage(adminPage);
    await shortcuts.open();
    const token = shortcutsToken();
    await withShortcutsLeads(adminPage, [{ firstName: `ksf${token}`, lastName: `ksl${token}` }], async ([lead], api) => {
      const terms = [lead.firstName, lead.lastName];
      for (const term of terms) await waitSearchableByGlobalSearch(api, lead.id, term);
      for (const term of terms) {
        await shortcuts.pressSlash();
        await shortcuts.expectRecordsModeOpen();
        await shortcuts.typeKeysAndWaitForSearchAnswer(term);
        await shortcuts.expectRecordRowIn('lead', term);
        await shortcuts.pressEscape();
        await shortcuts.expectPaletteClosed();
      }
      await shortcuts.pressPaletteKey('Control+k');
      await shortcuts.expectPaletteOpen();
      await shortcuts.expectPagesMode();
      await shortcuts.expectRecentSearches([...terms].reverse());
    });
    logger.success('KS14 passed');
  });

  // ── Piece 4: settings (KS10a to KS10g) ──────────────────────────────────────────────────────────────────────────────────────
  // Every setting is changed through the sheet's own UI (report D6, E). The preferences live in the TEST's browser context only:
  // each test gets its own context from the saved state, and nothing may write them back to that file. No fixture teardown does;
  // the one path that could is a session re-auth in the middle of a test (AuthManager.reauthenticatePage() saves the test page's
  // whole context). This describe therefore compares `kylas.keyboardShortcuts` in the saved state file before and after its tests.
  test.describe('Keyboard shortcuts settings (admin)', () => {
    let savedBefore: string | null = null;
    test.beforeAll(() => {
      savedBefore = readSavedShortcutsValue('admin');
    });
    test.afterAll(() => {
      expect(readSavedShortcutsValue('admin'), 'the saved admin state must not carry the settings tests\' preferences (no write-back)').toBe(savedBefore);
    });

    // ── KS10a ───────────────────────────────────────────────
    // WHAT: with "Enable keyboard shortcuts" OFF, Ctrl+K and g then l do nothing; the header palette button still opens the palette
    //   (exactly one appearance); re-enabling (through the palette's footer link, the only way in with the shortcuts off) brings the
    //   chords back: a real g then c reaches only the Contacts list.
    // WHY: report P2. Absence is proven, not assumed: a MutationObserver counts every appearance of the palette and the sheet, and
    //   the main frame's navigation history is recorded. The start page is the Deals list, so a g then l that fired would show the
    //   Leads list in the history.
    test('@regression KS10a admin: with shortcuts off Ctrl+K and g l do nothing, the header button works, re-enabling restores the chords', async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open(DEALS_LIST);
      await shortcuts.openSettingsFromSheet();
      await shortcuts.setSwitch('Enable keyboard shortcuts', false);
      await shortcuts.closeSheet();
      await shortcuts.startAppearanceRecorder();
      const navigations = shortcuts.recordNavigations();
      try {
        await shortcuts.pressPaletteKey('Control+k');
        await shortcuts.pressChord('g', 'l');
        // positive control: the mouse route still opens the palette, and it is the ONLY appearance (Ctrl+K opened nothing)
        await shortcuts.openPaletteFromHeaderButton();
        await shortcuts.expectPaletteOpen();
        await shortcuts.expectAppearances({ palette: 1, sheet: 0 });
        await shortcuts.openSettingsFromPaletteFooter();
        await shortcuts.setSwitch('Enable keyboard shortcuts', true);
        await shortcuts.closeSheet();
        await shortcuts.pressChord('g', 'c');
        await shortcuts.expectNavigationsToEqual(navigations, [CONTACTS_LIST]);
      } finally {
        navigations.stop();
      }
      logger.success('KS10a passed');
    });

    // ── KS10b ───────────────────────────────────────────────
    // WHAT: with "Single-key shortcuts" OFF, g then l, "/" and "?" do nothing (no palette, no sheet, no navigation); Ctrl+K still opens
    //   the palette.
    // WHY: report P3 (3 of 3): "/" and "?" count as single-key shortcuts too.
    // HOW: same recorders as KS10a. Positive controls: Ctrl+K is the only appearance, and the palette's own navigation (typing
    //   "contacts", Enter) is then the only entry in the navigation history, so the recorder is shown to see a navigation.
    test('@regression KS10b admin: with single-key shortcuts off g l, "/" and "?" do nothing and Ctrl+K still opens the palette', async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open(DEALS_LIST);
      await shortcuts.openSettingsFromSheet();
      await shortcuts.setSwitch('Single-key shortcuts', false);
      await shortcuts.closeSheet();
      await shortcuts.startAppearanceRecorder();
      const navigations = shortcuts.recordNavigations();
      try {
        await shortcuts.pressChord('g', 'l');
        await shortcuts.pressSlash();
        await shortcuts.pressQuestionMark();
        await shortcuts.pressPaletteKey('Control+k');
        await shortcuts.expectPaletteOpen();
        await shortcuts.expectAppearances({ palette: 1, sheet: 0 });
        await shortcuts.typeKeysInPalette('contacts');
        await shortcuts.pressEnter();
        await shortcuts.expectNavigationsToEqual(navigations, [CONTACTS_LIST]);
      } finally {
        navigations.stop();
      }
      logger.success('KS10b passed');
    });

    // ── KS10c ───────────────────────────────────────────────
    // WHAT: with the palette key set to Ctrl+Space, Ctrl+Space opens the palette.
    // WHY: report Q1 (3 of 3, and after a reload).
    test('@regression KS10c admin: palette key Ctrl+Space opens the palette', async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open();
      await shortcuts.openSettingsFromSheet();
      await shortcuts.choosePaletteKey('Ctrl + Space');
      await shortcuts.closeSheet();
      await shortcuts.pressPaletteKey('Control+ ');
      await shortcuts.expectPaletteOpen();
      logger.success('KS10c passed');
    });

    // ── KS10d ───────────────────────────────────────────────
    // WHAT: with the palette key set to Ctrl+/, Ctrl+/ opens the palette.
    // WHY: report Q2 (3 of 3, and after a reload).
    test('@regression KS10d admin: palette key Ctrl+/ opens the palette', async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open();
      await shortcuts.openSettingsFromSheet();
      await shortcuts.choosePaletteKey('Ctrl + /');
      await shortcuts.closeSheet();
      await shortcuts.pressPaletteKey('Control+/');
      await shortcuts.expectPaletteOpen();
      logger.success('KS10d passed');
    });

    // ── KS10e ───────────────────────────────────────────────
    // WHAT: with the default search scope set to Leads, Records mode opens with the "Leads" chip preselected.
    // WHY: report Q4 (the chip is the active one and the search body carries only that entity).
    test('@regression KS10e admin: default scope Leads preselects the Leads chip in Records mode', async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open();
      await shortcuts.openSettingsFromSheet();
      await shortcuts.chooseDefaultScope('Leads');
      await shortcuts.closeSheet();
      await shortcuts.pressSlash();
      await shortcuts.expectRecordsModeOpen();
      await shortcuts.expectActiveScopeChip('Leads');
      logger.success('KS10e passed');
    });

    // ── KS10f ───────────────────────────────────────────────
    // WHAT: Settings > "Replay the intro" shows the Ctrl K intro dialog again; Esc closes it.
    // WHY: report O7, O4. The intro is what is being tested, so the context's pop-up safety net is OFF for this test
    //   (introPopupGuard: false, ADR 0020). Only raw page calls and expects are used after the replay: the BasePage guards would
    //   dismiss the intro on a BasePage click.
    test.describe('Replay the intro', () => {
      test.use({ introPopupGuard: false });

      test('@regression KS10f admin: Replay the intro shows the intro dialog again', async ({ adminPage }) => {
        const shortcuts = new ShortcutsPage(adminPage);
        await shortcuts.open();
        await shortcuts.openSettingsFromSheet();
        await shortcuts.clickReplayIntro();
        await shortcuts.expectIntroOpen();
        await shortcuts.pressKeyOnIntro('Escape');
        await shortcuts.expectIntroClosed();
        logger.success('KS10f passed');
      });
    });

    // ── KS10g ───────────────────────────────────────────────
    // WHAT: a changed setting persists across a reload: with the palette key Ctrl+Space, Ctrl+Space still opens the palette after it.
    // WHY: report Q1 (the preference is kept in the browser, also after a reload).
    test('@regression KS10g admin: the palette key Ctrl+Space persists after a reload', async ({ adminPage }) => {
      const shortcuts = new ShortcutsPage(adminPage);
      await shortcuts.open();
      await shortcuts.openSettingsFromSheet();
      await shortcuts.choosePaletteKey('Ctrl + Space');
      await shortcuts.closeSheet();
      await shortcuts.reloadAndWaitReady('Control+ ');
      await shortcuts.pressPaletteKey('Control+ ');
      await shortcuts.expectPaletteOpen();
      logger.success('KS10g passed');
    });
  });

  // ── KS11: the Ctrl K intro dialog (clean state) ────────────────────────────────
  // Every test builds its OWN context in memory from the saved admin state with the `kylas.keyboardShortcuts` entry removed
  // (src/modules/shortcuts/savedShortcutsState.ts; the state file is never written), so the intro shows. The context's pop-up
  // safety net is OFF (introPopupGuard: false, ADR 0020) and only raw page calls are used before the intro is answered: a
  // BasePage click or navigation would dismiss it. Report A1 to A5, O1 to O5.
  test.describe('Intro dialog (clean state)', () => {
    test.use({ introPopupGuard: false });

    // WHY a helper and not a fixture: the context must be closed by the test that built it, whatever happens in it.
    async function withCleanAdminPage(browser: Browser, body: (shortcuts: ShortcutsPage, page: Page) => Promise<void>): Promise<void> {
      const context = await newContextWithoutShortcutsEntry(browser, 'admin');
      try {
        const page = await context.newPage();
        const shortcuts = new ShortcutsPage(page);
        await shortcuts.openWithoutDismissal();
        await shortcuts.expectIntroOpen();
        await body(shortcuts, page);
      } finally {
        await context.close();
      }
    }

    // ── KS11a ───────────────────────────────────────────────
    // WHAT: with no seen-state the intro shows; "Maybe later" closes it, and it does not come back after a reload.
    // WHY: report A1, A3, A4. The recorder is installed before the reload and counts every time the intro is put into the page;
    //   Ctrl+K opening the palette is the positive control (Ctrl+K is ignored while the intro is open, report O6).
    test('@regression KS11a admin: the intro shows, "Maybe later" closes it and it does not return after a reload', async ({ browser }) => {
      await withCleanAdminPage(browser, async (shortcuts) => {
        await shortcuts.clickIntroButton('Maybe later');
        await shortcuts.expectIntroClosed();
        await shortcuts.startIntroRecorder();
        await shortcuts.reloadWithoutDismissal();
        await shortcuts.waitReady();
        await shortcuts.expectIntroNeverInserted();
        await shortcuts.pressPaletteKey('Control+k');
        await shortcuts.expectPaletteOpen();
        logger.success('KS11a passed');
      });
    });

    // ── KS11b ───────────────────────────────────────────────
    // WHAT: Esc dismisses the intro, and nothing else opens.
    // WHY: report O4 (Esc is the same as "Maybe later").
    test('@regression KS11b admin: Esc dismisses the intro', async ({ browser }) => {
      await withCleanAdminPage(browser, async (shortcuts) => {
        await shortcuts.startAppearanceRecorder();
        await shortcuts.pressKeyOnIntro('Escape');
        await shortcuts.expectIntroClosed();
        await shortcuts.expectAppearances({ palette: 0, sheet: 0 });
        logger.success('KS11b passed');
      });
    });

    // ── KS11c ───────────────────────────────────────────────
    // WHAT: Enter on the intro activates its default button, "Try it now": the intro closes and the palette opens.
    // WHY: report O1, O5.
    test('@regression KS11c admin: Enter ("Try it now") opens the command palette', async ({ browser }) => {
      await withCleanAdminPage(browser, async (shortcuts) => {
        await shortcuts.pressKeyOnIntro('Enter');
        await shortcuts.expectIntroClosed();
        await shortcuts.expectPaletteOpen();
        logger.success('KS11c passed');
      });
    });

    // ── KS11d ───────────────────────────────────────────────
    // WHAT: "See all shortcuts" closes the intro and opens the shortcut sheet.
    // WHY: report O2.
    test('@regression KS11d admin: "See all shortcuts" opens the shortcut sheet', async ({ browser }) => {
      await withCleanAdminPage(browser, async (shortcuts) => {
        await shortcuts.clickIntroButton('See all shortcuts');
        await shortcuts.expectIntroClosed();
        await shortcuts.expectSheetOpen();
        logger.success('KS11d passed');
      });
    });

    // ── KS11e ───────────────────────────────────────────────
    // WHAT: "Shortcut settings" closes the intro and opens the sheet already on its settings view.
    // WHY: report O3.
    test('@regression KS11e admin: "Shortcut settings" opens the settings', async ({ browser }) => {
      await withCleanAdminPage(browser, async (shortcuts) => {
        await shortcuts.clickIntroButton('Shortcut settings');
        await shortcuts.expectIntroClosed();
        await shortcuts.expectSettingsViewOpen();
        logger.success('KS11e passed');
      });
    });
  });
});
