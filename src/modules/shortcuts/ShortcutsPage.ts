import { Page, Locator, Request, expect } from '@playwright/test';
import { BasePage } from '../../core/BasePage';
import { config } from '../../../config/config';
import { logger } from '../../utils/logger';

// WHY this module exists (2026-12-01, Keyboard shortcuts exploration on QA, ~/shortcuts-explore/REPORT.md): Kylas added a
// command palette (Ctrl+K / Meta+K), a "?" shortcut sheet with settings, and g/c chords. Everything here is read from
// that report; the selectors are the app's own class names, roles and aria attributes (section B to D, H, Q, T):
//   - header hint:   `button.global-search__palette` (appears about 0.3 to 0.5 s after navigation; the ready signal for
//                    keys pressed right after a full page load, section Z: chords pressed earlier are dropped)
//   - palette:       `.command-palette[role=dialog]`, input `[role=combobox]`, Records-mode pill `button.command-palette__mode`,
//                    rows `[role=option]` grouped in `[role=group][aria-labelledby=command-palette-group-<name>]`
//   - sheet:         `.shortcut-sheet[role=dialog]`, settings inside the same dialog, switches `.shortcut-sheet__switch[role=switch]`
// Keys are pressed with focus on the BODY (the palette keys and chords are ignored while a text box has focus), and the
// literal "?" key is used for the sheet (Playwright's "Shift+/" is read as "/" and opens Records mode instead).
// Nothing here creates or saves a record; the shortcut settings live in the test's own browser context (localStorage) only.

export type PaletteKey = 'Control+k' | 'Meta+k';
export type ChordKey = 'g' | 'c';

export interface GlobalSearchRecorder {
  /** The `POST /v1/search/global-search` calls seen since the recording started. */
  calls: () => string[];
  stop: () => void;
}

export class ShortcutsPage extends BasePage {
  // ───────────────────────────────────────────────────────
  // Locators
  // ───────────────────────────────────────────────────────

  private readonly headerPaletteButton = (): Locator => this.page.locator('button.global-search__palette');
  private readonly headerPaletteKeys = (): Locator => this.headerPaletteButton().locator('kbd');

  private readonly palette = (): Locator => this.page.locator('.command-palette[role="dialog"]');
  private readonly paletteInput = (): Locator => this.palette().locator('input[role="combobox"]');
  private readonly recordsModePill = (): Locator => this.palette().locator('button.command-palette__mode');
  private readonly paletteOptions = (): Locator => this.palette().locator('[role="option"]');
  private readonly goToOptions = (): Locator =>
    this.palette().locator('[role="group"][aria-labelledby="command-palette-group-go-to"] [role="option"]');

  private readonly sheet = (): Locator => this.page.locator('.shortcut-sheet[role="dialog"]');
  private readonly sheetSettingsLink = (): Locator => this.sheet().locator('button.shortcut-sheet__link');
  private readonly sheetClose = (): Locator => this.sheet().locator('button.shortcut-sheet__close');
  // the settings card's own switches carry an aria-label; "Enable keyboard shortcuts" is the master switch (report E1)
  private readonly enableShortcutsSwitch = (): Locator =>
    this.sheet().locator('button.shortcut-sheet__switch[role="switch"][aria-label="Enable keyboard shortcuts"]');

  // ───────────────────────────────────────────────────────
  // Constructor
  // ───────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ───────────────────────────────────────────────────────
  // Private helpers
  // ───────────────────────────────────────────────────────

  /** Moves focus to the body (what the shortcuts need); a blur, not a click, so nothing on the page is touched. */
  private async focusBody(): Promise<void> {
    await this.page.evaluate(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) active.blur();
    });
  }

  // ───────────────────────────────────────────────────────
  // Navigation
  // ───────────────────────────────────────────────────────

  /**
   * Opens a Sales page and waits until the shortcuts are listening: the header palette-key hint is visible (keys pressed
   * right after a full load are dropped before it, report section Z). Default page: the Leads list.
   */
  async open(path = '/sales/leads/list'): Promise<void> {
    logger.info(`Opening ${path} for the shortcuts`);
    await this.navigateTo(`${config.appUrl}${path}`);
    await this.waitReady();
  }

  async waitReady(): Promise<void> {
    await this.waitForRendered(this.headerPaletteButton(), 'header palette-key hint (button.global-search__palette)');
  }

  // ───────────────────────────────────────────────────────
  // Keys and clicks
  // ───────────────────────────────────────────────────────

  /** g or c, then a letter, with focus on the body (g = go to a page, c = create). Inside the 1.5 s window the app allows. */
  async pressChord(first: ChordKey, second: string): Promise<void> {
    await this.focusBody();
    logger.info(`Pressing the chord ${first} then ${second}`);
    await this.page.keyboard.press(first);
    await this.page.keyboard.press(second);
  }

  async pressPaletteKey(key: PaletteKey): Promise<void> {
    await this.focusBody();
    logger.info(`Pressing ${key} with focus on the body`);
    await this.page.keyboard.press(key);
  }

  async pressEscape(): Promise<void> {
    logger.info('Pressing Escape');
    await this.page.keyboard.press('Escape');
  }

  /** The literal "?" key (not Shift+/), with focus on the body: opens the shortcut sheet. */
  async pressQuestionMark(): Promise<void> {
    await this.focusBody();
    logger.info('Pressing the "?" key with focus on the body');
    await this.page.keyboard.press('?');
  }

  async typeInPalette(text: string): Promise<void> {
    await this.fill(this.paletteInput(), text, 'command palette input');
  }

  /** Types "/" into the open palette: a leading slash switches to Records mode and is not kept in the box (report G5). */
  async typeLeadingSlashInPalette(): Promise<void> {
    logger.info('Typing "/" into the palette');
    await this.page.keyboard.type('/');
  }

  async pressBackspace(): Promise<void> {
    logger.info('Pressing Backspace');
    await this.page.keyboard.press('Backspace');
  }

  async openPaletteFromHeaderButton(): Promise<void> {
    await this.click(this.headerPaletteButton(), 'header palette-key button');
  }

  /** Records the global search calls from now on; the palette's pages mode must make none (report H4). */
  recordGlobalSearchCalls(): GlobalSearchRecorder {
    const calls: string[] = [];
    const onRequest = (request: Request): void => {
      if (/\/v1\/search\/global-search/.test(request.url())) calls.push(`${request.method()} ${new URL(request.url()).pathname}`);
    };
    this.page.on('request', onRequest);
    return { calls: () => [...calls], stop: () => this.page.off('request', onRequest) };
  }

  /**
   * Turns "Enable keyboard shortcuts" off through the sheet's own settings (the way a user does): "?" opens the sheet,
   * "Shortcut settings", the master switch, close. The preference is stored in this browser context only (report E1).
   */
  async turnShortcutsOffInSettings(): Promise<void> {
    await this.pressQuestionMark();
    await this.withSessionExpiryRecovery(() => expect(this.sheet()).toBeVisible({ timeout: config.timeouts.expect }));
    await this.click(this.sheetSettingsLink(), 'sheet link "Shortcut settings"');
    await this.click(this.enableShortcutsSwitch(), 'switch "Enable keyboard shortcuts"');
    await this.withSessionExpiryRecovery(() =>
      expect(this.enableShortcutsSwitch()).toHaveAttribute('aria-checked', 'false', { timeout: config.timeouts.expect })
    );
    await this.click(this.sheetClose(), 'sheet close button');
    await this.withSessionExpiryRecovery(() => expect(this.sheet()).toBeHidden({ timeout: config.timeouts.expect }));
    logger.info('Keyboard shortcuts are off in this browser context');
  }

  // ───────────────────────────────────────────────────────
  // Assertions
  // ───────────────────────────────────────────────────────

  async expectPaletteOpen(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.palette()).toBeVisible({ timeout: config.timeouts.expect }));
    // the input takes focus as the palette opens (report G1)
    await this.withSessionExpiryRecovery(() => expect(this.paletteInput()).toBeFocused({ timeout: config.timeouts.expect }));
  }

  async expectPaletteClosed(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.palette()).toBeHidden({ timeout: config.timeouts.expect }));
  }

  /** Pages-and-actions mode: no Records pill, the placeholder points to "/" for records (report G6). */
  async expectPagesMode(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.recordsModePill()).toBeHidden({ timeout: config.timeouts.expect }));
    await this.withSessionExpiryRecovery(() =>
      expect(this.paletteInput()).toHaveAttribute('placeholder', /type \/ to search records/, { timeout: config.timeouts.expect })
    );
  }

  /** Records mode: the "Records" pill is there and the box is the "Search records" box (report C1). */
  async expectRecordsMode(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.recordsModePill()).toBeVisible({ timeout: config.timeouts.expect }));
    await this.withSessionExpiryRecovery(() => expect(this.recordsModePill()).toContainText('Records', { timeout: config.timeouts.expect }));
    await this.withSessionExpiryRecovery(() =>
      expect(this.paletteInput()).toHaveAttribute('aria-label', 'Search records', { timeout: config.timeouts.expect })
    );
  }

  /** With a text typed, the first row is a "Go to" row (before "Create new"): the group's first option is option 0 (report H1). */
  async expectGoToListedFirst(label: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.goToOptions().first()).toContainText(label, { timeout: config.timeouts.expect }));
    await this.withSessionExpiryRecovery(() =>
      expect(this.goToOptions().first()).toHaveAttribute('id', 'command-palette-option-0', { timeout: config.timeouts.expect })
    );
  }

  /** The last row of a pages-mode text search is the fallback "Search records for “<text>” or start with /" (report H1). */
  async expectLastOptionIsRecordSearch(text: string): Promise<void> {
    const pattern = new RegExp(`Search records for\\s+[“"]${text}[”"]`);
    await this.withSessionExpiryRecovery(() => expect(this.paletteOptions().last()).toContainText(pattern, { timeout: config.timeouts.expect }));
  }

  /** A row whose text has both patterns (e.g. a label and its "Settings · …" detail). */
  async expectOptionRow(labelPattern: RegExp, detailPattern: RegExp): Promise<void> {
    const row = this.paletteOptions().filter({ hasText: labelPattern }).filter({ hasText: detailPattern }).first();
    await this.withSessionExpiryRecovery(() => expect(row).toBeVisible({ timeout: config.timeouts.expect }));
  }

  expectNoGlobalSearchCalls(recorder: GlobalSearchRecorder): void {
    expect(recorder.calls(), 'typing in the pages mode of the palette must not call the global search').toEqual([]);
  }

  /** The header palette-key hint shows the modifier and K (default palette key): Ctrl or ⌘, then K (report Q5). */
  async expectHeaderPaletteKey(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.headerPaletteKeys()).toHaveText([/^(Ctrl|⌘)$/, 'K'], { timeout: config.timeouts.expect })
    );
  }

  async expectHeaderPaletteButtonVisible(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.headerPaletteButton()).toBeVisible({ timeout: config.timeouts.expect }));
  }
}
