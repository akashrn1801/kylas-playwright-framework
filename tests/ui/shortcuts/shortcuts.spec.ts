import { test } from '../../../src/fixtures/index';
import { ShortcutsPage, ChordModifier } from '../../../src/modules/shortcuts/ShortcutsPage';
import { decideShortcutsRun, detectShortcutsFeature } from '../../../src/modules/shortcuts/shortcutsFeature';
import { AuthManager } from '../../../src/auth/authManager';
import { config, shortcutsMode } from '../../../config/config';
import { logger } from '../../../src/utils/logger';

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
});
