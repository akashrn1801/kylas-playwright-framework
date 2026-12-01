import { test } from '../../../src/fixtures/index';
import { ShortcutsPage } from '../../../src/modules/shortcuts/ShortcutsPage';
import { shortcutsSkipReason } from '../../../config/config';
import { logger } from '../../../src/utils/logger';

// Keyboard shortcuts (the Ctrl K command palette and the header search hint) — admin, UI.
// Source of truth: ~/shortcuts-explore/REPORT.md (QA, 2026-12-01). Nothing here creates or saves a record, but the feature
// is not read-only content of the account either, so none of these is @prodSafe. Every key is pressed with focus on the
// body, after the header palette-key hint is visible (keys pressed earlier on a full page load are dropped).
// The whole describe skips with a reason where the feature is off (config.shortcuts.enabled: qa only for now).

const skipReason = shortcutsSkipReason();

test.describe('Keyboard shortcuts (admin)', () => {
  test.skip(skipReason !== null, skipReason ?? 'Keyboard shortcuts are enabled');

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
});
