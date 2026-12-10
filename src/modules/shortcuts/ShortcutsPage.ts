import { Page, Locator, Request, Frame, Response, expect } from '@playwright/test';
import { BasePage } from '../../core/BasePage';
import { config } from '../../../config/config';
import { logger } from '../../utils/logger';
import { LeadsPage } from '../leads/LeadsPage';
import {
  FORBIDDEN_HOME_PATTERN,
  StartupRejection,
  describeRejections,
  kylasHostsFrom,
  retryOnRateLimit,
  shouldRecover,
  startupRejectionFrom,
} from './startupRecovery';
import { waitForClock } from './startupWait';
import { annotateRateLimit, testRateLimitBudget } from './ShortcutsApi';

/** The intro's wait for `GET /v1/users/me`: 20 s, extended up to 45 s only while a `/v1/` call is still in flight (run #273, KS11a: it used to be the whole 120 s test budget). */
export const INTRO_USER_WAIT = { baseMs: 20_000, capMs: 45_000 }; // mutable only for scripts/check-ui-resilience.ts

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

/**
 * The palette keys the settings offer (report E3). Ctrl+Space is pressed as 'Control+ ' (a space character), the form proven in the
 * QA probes; Playwright's 'Control+Space' alias was not used there.
 */
export type PaletteKey = 'Control+k' | 'Meta+k' | 'Control+ ' | 'Control+/';
export type SettingsSwitch = 'Enable keyboard shortcuts' | 'Single-key shortcuts';
export type PaletteKeyChoice = 'Ctrl + K (recommended)' | 'Ctrl + Space' | 'Ctrl + /';
export type ScopeChoice = 'All records' | 'Leads' | 'Deals' | 'Contacts' | 'Companies' | 'Tasks';

export interface Appearances {
  palette: number;
  sheet: number;
}
export type IntroButton = 'Try it now' | 'See all shortcuts' | 'Maybe later' | 'Shortcut settings';
const INTRO_BUTTON_SELECTORS: Record<IntroButton, string> = {
  'Try it now': '.shortcuts-intro__primary',
  'See all shortcuts': '.shortcuts-intro__secondary',
  'Maybe later': '.shortcuts-intro__later',
  'Shortcut settings': '.shortcuts-intro__link',
};
export type ChordKey = 'g' | 'c';
export type ChordModifier = 'Control' | 'Alt' | 'Meta';

export interface NavigationRecorder {
  /** The pathnames the main frame moved through since the recording started (full loads and in-app route changes), consecutive repeats dropped. */
  paths: () => string[];
  stop: () => void;
}

/** The shortcut sheet's sections and their row counts (report D3: General 4, Create new 8, Go to 9, On a record 3). */
export interface SheetSectionExpectation {
  name: string;
  rows: number;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

  private readonly headerSearchBox = (): Locator => this.page.getByTestId('global-search-box');

  // an Add form from the c chords: a Bootstrap modal whose title is "Add <Entity>" (report K1 to K7); the title is display text, matched exactly
  private readonly addModal = (title: string): Locator =>
    this.page
      .locator('.modal.show')
      .filter({ has: this.page.locator('.modal-title, h2').filter({ hasText: new RegExp(`^\\s*${escapeRegExp(title)}\\s*$`) }) });
  private readonly quickTaskForm = (): Locator => this.page.locator('.quick-task-create-form.global-task-add');

  private readonly headerSearchResults = (): Locator => this.page.locator('#search-results');
  private readonly activeOption = (): Locator => this.palette().locator('[role="option"][aria-selected="true"]');
  private readonly emptyTitle = (): Locator => this.palette().locator('.command-palette__empty-title');
  // Records results: one section per entity, `command-palette-group-records-<lead|deal|contact|company|task>` (report I4)
  private readonly recordRows = (entity: string): Locator =>
    this.palette().locator(`[role="group"][aria-labelledby="command-palette-group-records-${entity}"] .command-palette__option--record`);
  private readonly recentSearchLabels = (): Locator =>
    this.palette().locator('[role="group"][aria-labelledby="command-palette-group-recent-searches"] .command-palette__label');
  private readonly leadHeading = (): Locator => this.page.locator('h1.h1').first();

  private readonly sheet = (): Locator => this.page.locator('.shortcut-sheet[role="dialog"]');
  private readonly sheetSwitch = (label: SettingsSwitch): Locator =>
    this.sheet().locator(`button.shortcut-sheet__switch[role="switch"][aria-label="${label}"]`).first();
  private readonly settingsView = (): Locator => this.sheet().locator('.shortcut-sheet__settings');
  private readonly savedStatus = (): Locator => this.sheet().locator('.shortcut-sheet__saved[role="status"]');
  private readonly replayIntroButton = (): Locator => this.sheet().locator('button.shortcut-sheet__button').filter({ hasText: 'Replay the intro' });
  private readonly paletteFooterSettings = (): Locator => this.palette().locator('button.command-palette__footer-link').filter({ hasText: 'Settings' });
  // A sidebar link to a Sales list page: the sidebar shows ONE placeholder link until the nav list is in, then 14 links of which 13 go to /sales
  // pages (staging probe 2026-12-07), so the first link of the sidebar is NOT the signal; a list-page link is (see loadWithRecovery).
  private readonly navListLink = (): Locator => this.page.getByRole('complementary').locator('a[href^="/sales/"][href$="/list"]').first();
  private readonly activeScopeChip = (): Locator => this.palette().locator('.command-palette__scope.active');
  private readonly introDialog = (): Locator => this.page.locator('[role="dialog"].shortcuts-intro');
  private readonly introButton = (button: IntroButton): Locator => this.introDialog().locator(INTRO_BUTTON_SELECTORS[button]);
  // the settings selects are react-select: the control's input carries the id, the menu is rendered as a portal (report E3, E4)
  private readonly selectInput = (id: 'shortcut-palette-key' | 'shortcut-default-scope'): Locator => this.page.locator(`#${id}`);
  private readonly selectShownValue = (id: 'shortcut-palette-key' | 'shortcut-default-scope'): Locator =>
    this.selectInput(id).locator('xpath=ancestor::div[contains(@class,"-container")][1]').locator('[class$="-singleValue"]');
  private readonly settingsSelectOption = (text: string): Locator =>
    this.page.locator('[class$="-option"][class*="css-"]').filter({ hasText: new RegExp(`^\\s*${escapeRegExp(text)}\\s*$`) }).first();
  private readonly sheetSection = (name: string): Locator =>
    this.sheet()
      .locator('section.shortcut-sheet__section')
      .filter({ has: this.page.locator('h3').filter({ hasText: new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`) }) });
  private readonly sheetRows = (): Locator => this.sheet().locator('.shortcut-sheet__row');
  private readonly sheetFilterInput = (): Locator => this.sheet().locator('.shortcut-sheet__filter input');
  private readonly sheetSettingsLink = (): Locator => this.sheet().locator('button.shortcut-sheet__link');
  private readonly sheetClose = (): Locator => this.sheet().locator('button.shortcut-sheet__close');
  // the settings card's own switches carry an aria-label; "Enable keyboard shortcuts" is the master switch (report E1)
  private readonly enableShortcutsSwitch = (): Locator =>
    this.sheet().locator('button.shortcut-sheet__switch[role="switch"][aria-label="Enable keyboard shortcuts"]');

  // ───────────────────────────────────────────────────────
  // Constructor
  // ───────────────────────────────────────────────────────

  // The start-up calls that answered 429 on a Kylas host in the CURRENT document load (a navigation request starts a new load and
  // clears the list). Third-party hosts are never recorded. Used only by the bounded recovery below (ADR 0023, KI-83).
  private readonly startupRejections: StartupRejection[] = [];
  private readonly kylasHosts = kylasHostsFrom(config.appUrl, config.apiBaseUrl);
  // True once `GET /v1/users/me` was answered OK on a Kylas host in the CURRENT document load (cleared by a main-frame navigation request, so also by a reload).
  // The intro opens 1.5 s after the app knows the user; kept from the page's creation, so an answer that comes before a wait is armed is not missed.
  private usersMeAnswered = false;
  // Set by openWithoutDismissal(): the next expectIntroOpen() waits for the user to be known (and recovers from a start-up 429 / Forbidden page).
  private introPending = false;

  constructor(page: Page) {
    super(page);
    testRateLimitBudget(); // starts the test's rate-limit clock (ShortcutsApi.ts)
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        this.startupRejections.length = 0;
        this.usersMeAnswered = false;
      }
    });
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (response.request().method() === 'GET' && url.pathname === '/v1/users/me' && this.kylasHosts.includes(url.host.toLowerCase()) && response.ok()) this.usersMeAnswered = true;
      } catch {
        /* not a parsable url */
      }
      const rejection = startupRejectionFrom(
        { url: response.url(), status: response.status(), retryAfter: response.headers()['retry-after'] },
        this.kylasHosts,
        Date.now()
      );
      if (rejection) this.startupRejections.push(rejection);
    });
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

  /** What holds the focus right now, whether the document has it, and whether the Zoho Desk ASAP help widget is on the page. Never throws. */
  private async describeFocusState(): Promise<string> {
    try {
      const state = await this.page.evaluate(() => {
        const active = document.activeElement;
        const className = active && typeof active.className === 'string' ? active.className.trim() : '';
        return {
          activeElement: active ? { tag: active.tagName.toLowerCase(), id: active.id, class: className } : null,
          documentHasFocus: document.hasFocus(),
          visibility: document.visibilityState,
          zohoNodes: document.querySelectorAll('[id*="zoho" i], [class*="zoho" i], link[href*="zoho" i], script[src*="zoho" i]').length,
          zohoIframes: document.querySelectorAll('iframe[src*="zoho" i], iframe[id*="zoho" i]').length,
          iframes: document.querySelectorAll('iframe').length,
        };
      });
      return JSON.stringify(state);
    } catch (error) {
      return `(could not be read: ${String(error).slice(0, 120)})`;
    }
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
    await this.loadWithRecovery('Control+k', () => this.navigateTo(`${config.appUrl}${path}`));
  }

  async waitReady(paletteKey: PaletteKey = 'Control+k'): Promise<void> {
    await this.loadWithRecovery(paletteKey);
  }

  /**
   * The hint and the key listener, with the bounded recovery from the staging start-up 429s (ADR 0023 and 0024, KI-83, the one
   * exception to "no retries"): when the wait fails, ForbiddenHome is showing AND a start-up call answered 429 on a Kylas host in
   * this load, the page is reloaded and the wait repeated. The waits, the 5-retry cap, the 75 s test budget and the 30 s reserve are
   * the same as the API calls' (startupRecovery.ts; the wait is the 429's Retry-After, capped at 30 s, else the table). Any other
   * failure, including a ForbiddenHome without a start-up 429, is thrown at once and unchanged. `firstLoad` is the navigation of
   * the first attempt (none for waitReady); every later attempt is a reload. Every recovery is logged ("recovered from start-up 429
   * on ...", "rate-limit wait N s before attempt K ...") and annotates the test, so the runs that needed one can be counted.
   *
   * WHY the nav-list wait (staging 2026-12-07, KS6g; the app's bundle, the failing trace and a cold-context probe): the `g` chords are
   * built from the nav list (`headerList.Headers.Sales`, from IndexedDB or `GET /v1/ui/apps/settings`); until it is in, only `g s`
   * exists and every other chord is silently ignored, while Ctrl+K already works (the palette does not depend on that list). In the
   * failing run the list was answered at ~+14.5 s and `g` `m` were pressed at +13.9 s, 0.1 s after the Ctrl+K gate had passed. Probe
   * (cold context, that call delayed 5 s): `g l` before the answer 0 of 6, right after it 6 of 6; the sidebar goes from 1 link to 14.
   */
  private async loadWithRecovery(paletteKey: PaletteKey, firstLoad?: () => Promise<void>): Promise<void> {
    const budget = testRateLimitBudget();
    await retryOnRateLimit<void>(
      {
        budget,
        wait: waitForClock,
        warn: (text) => logger.warn(text),
        recoveredPrefix: 'recovered from start-up 429 on',
        label: 'the page load',
        onRecovered: () => annotateRateLimit(budget),
      },
      async (attempt) => {
        if (attempt > 1) await this.page.reload({ waitUntil: 'domcontentloaded' });
        try {
          if (attempt === 1 && firstLoad) await firstLoad();
          await this.waitForRendered(this.headerPaletteButton(), 'header palette-key hint (button.global-search__palette)');
          await this.waitForRendered(this.navListLink(), 'sidebar link to a Sales list page (the nav list the g chords are built from)');
          await this.waitForKeyListener(paletteKey);
          return { done: true, value: undefined };
        } catch (error) {
          const rejections = [...this.startupRejections];
          const text = await this.page.locator('body').innerText().catch(() => '');
          const forbiddenShowing = FORBIDDEN_HOME_PATTERN.test(text);
          if (!shouldRecover({ forbiddenShowing, rejections })) return { done: false, rejections: [], error };
          logger.warn(`ForbiddenHome after start-up 429 on ${describeRejections(rejections)} (load ${attempt})`);
          return { done: false, rejections, error };
        }
      }
    );
  }

  /**
   * The header hint is visible BEFORE the app attaches its keydown listener (a React effect). Live on QA 2026-12-07 with the CPU slowed
   * 4x to 12x: a chord pressed right after the hint was dropped in 4 of 6 loads, and the palette key first worked 190 to 660 ms after
   * it (the palette's rows are complete as soon as it opens, so only the listener lags). QA trace 2026-12-04 (KS6b): `g` was pressed
   * 0.1 s after the hint, 1.4 s before the page's own `POST /v1/search/deal`; KS4, KS11a and KSR3 show the palette open with its input
   * never focused (22 polls "inactive"). The listener is not in the DOM, so the app's own answer to the palette key is the signal:
   * the key is pressed until the palette opens AND takes focus (bounded), then closed again.
   * Hardened under CPU throttling and the trace above; that this explains every staging KS6/KS8 failure of 2026-12-04 is not confirmed.
   */
  private async waitForKeyListener(paletteKey: PaletteKey): Promise<void> {
    let presses = 0;
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(
          async () => {
            await this.focusBody();
            presses += 1;
            await this.page.keyboard.press(paletteKey);
            const opened = await this.palette().waitFor({ state: 'visible', timeout: 1000 }).then(
              () => true,
              () => false
            );
            if (!opened) return false;
            const focused = await this.page
              .waitForFunction(() => document.activeElement?.matches('.command-palette[role="dialog"] input[role="combobox"]') === true, undefined, { timeout: 500 })
              .then(
                () => true,
                () => false
              );
            if (focused) return true;
            await this.pressEscape();
            await this.palette().waitFor({ state: 'hidden', timeout: 1000 }).catch(() => undefined);
            return false;
          },
          { timeout: config.timeouts.navigation, message: `the app answering ${paletteKey}: palette open with its input focused (key listener attached)` }
        )
        .toBe(true)
    );
    if (presses > 1) logger.warn(`The app needed ${presses} ${paletteKey} presses to open the palette with focus (key listener attached late)`);
    else logger.info(`The app answered the first ${paletteKey} press`);
    await this.pressEscape();
    await this.expectPaletteClosed();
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

  /** Real key presses in the palette box (not fill()): a chord handler would see them if it were listening. */
  async typeKeysInPalette(text: string): Promise<void> {
    logger.info(`Typing the keys "${text}" in the palette box`);
    await this.paletteInput().pressSequentially(text);
  }

  /** Clicks into the app's header search box and types real key presses (the single-key shortcuts must stay out of a text box). */
  async typeInHeaderSearchBox(text: string): Promise<void> {
    await this.click(this.headerSearchBox(), 'header search box');
    logger.info(`Typing the keys "${text}" in the header search box`);
    await this.headerSearchBox().pressSequentially(text);
  }

  /** `g` with a modifier held, then `l`: the blocked sequence of KS8c to KS8e (the modifier is released even if a press throws). */
  async pressChordWithModifier(modifier: ChordModifier): Promise<void> {
    await this.focusBody();
    logger.info(`Pressing ${modifier}+g, then l`);
    await this.page.keyboard.down(modifier);
    try {
      await this.page.keyboard.press('g');
    } finally {
      await this.page.keyboard.up(modifier);
    }
    await this.page.keyboard.press('l');
  }

  /** Records every navigation of the main frame from now on, so "nothing happened" can be proven against what did happen. */
  recordNavigations(): NavigationRecorder {
    const paths: string[] = [];
    const onNavigated = (frame: Frame): void => {
      if (frame !== this.page.mainFrame()) return;
      const path = new URL(frame.url()).pathname;
      if (paths[paths.length - 1] !== path) paths.push(path);
    };
    this.page.on('framenavigated', onNavigated);
    return { paths: () => [...paths], stop: () => this.page.off('framenavigated', onNavigated) };
  }

  async filterSheet(text: string): Promise<void> {
    await this.fill(this.sheetFilterInput(), text, 'shortcut sheet filter');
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

  /** "/" from the body: opens the palette straight in Records mode (report G4). */
  async pressSlash(): Promise<void> {
    await this.focusBody();
    logger.info('Pressing "/" with focus on the body');
    await this.page.keyboard.press('/');
  }

  /**
   * Types `term` into the palette box with REAL key presses (never clear() or fill(): on an empty box those make the app write an empty
   * recent-searches list, QA probe 2026-12-01) and waits for the palette's own `POST /v1/search/global-search` answer for that term.
   * The wait is armed before the typing. The app saves a recent search when this answer arrives with results (a few ms later), not on Enter.
   */
  async typeKeysAndWaitForSearchAnswer(term: string): Promise<void> {
    const answer = this.armResponseWaitWithRecovery(
      (res) => {
        if (res.request().method() !== 'POST' || !/\/v1\/search\/global-search\/?$/.test(new URL(res.url()).pathname)) return false;
        try {
          return (JSON.parse(res.request().postData() ?? '{}') as { query?: string }).query === term;
        } catch {
          return false;
        }
      },
      `the palette's POST /v1/search/global-search for "${term}"`,
      config.timeouts.navigation
    );
    await this.typeKeysInPalette(term);
    const response = await answer;
    expect(response.status(), `the palette search for "${term}" must answer`).toBe(200);
  }

  async pressEnter(): Promise<void> {
    logger.info('Pressing Enter');
    await this.page.keyboard.press('Enter');
  }

  /** A single key with focus on the body (e on a lead's details page, j and k in the lead list context). */
  async pressSingleKey(key: 'e' | 'j' | 'k'): Promise<void> {
    await this.focusBody();
    logger.info(`Pressing ${key} with focus on the body`);
    await this.page.keyboard.press(key);
  }

  /** Clicks the last palette row (the fallback "Search records for “<text>”" row of a pages-mode text search). */
  async activateLastOption(): Promise<void> {
    await this.click(this.paletteOptions().last(), 'last palette row');
  }

  /**
   * Arms the wait for `GET /v1/leads/<id>` (the details page's own record, the gate for `e`, `j` and `k`, report X1/X3) BEFORE the
   * action that triggers it. `accept` decides which lead ids count.
   */
  private armLeadResponse(accept: (id: number) => boolean, description: string): Promise<Response> {
    return this.armResponseWaitWithRecovery(
      (res) => {
        const match = new URL(res.url()).pathname.match(/^\/v1\/leads\/(\d+)$/);
        return !!match && accept(Number(match[1])) && res.request().method() === 'GET';
      },
      description,
      config.timeouts.navigation
    );
  }

  private idFromLeadResponse(response: Response): number {
    return Number(new URL(response.url()).pathname.split('/').pop());
  }

  /**
   * Opens a lead's details page by its URL (a full page load, no list context) and waits for the gate: the lead's own GET answered
   * and the heading shows the lead's name. Piece 0 proved `e` works after exactly this (report X3.4); `j` and `k` do not (X2).
   */
  async openLeadDetailsByUrl(id: number, firstName: string): Promise<void> {
    const gate = this.armLeadResponse((leadId) => leadId === id, `GET /v1/leads/${id} (direct details URL)`);
    await this.navigateTo(`${config.appUrl}/sales/leads/details/${id}`);
    await gate;
    await this.waitReady();
    await this.expectLeadHeadingContains(firstName);
  }

  /**
   * Arms the wait for a panel call the lead's details page makes (`GET /v1/<panel>/relation?targetEntityId=<id>`), for either of our lead ids.
   * Hardening; inferred from live QA evidence 2026-12-07: `j` pressed right after the lead's own GET and heading was dropped 0 of 3,
   * and worked 3 of 3 once the notes and tasks relation responses were in. Not the CI cause of KS13a on staging (429s, KI-83).
   */
  private armLeadPanelResponse(panel: 'notes' | 'tasks', leadIds: number[]): Promise<Response> {
    return this.armResponseWaitWithRecovery(
      (res) => {
        const url = new URL(res.url());
        return (
          res.request().method() === 'GET' &&
          url.pathname === `/v1/${panel}/relation` &&
          url.searchParams.get('targetEntityType') === 'LEAD' &&
          leadIds.includes(Number(url.searchParams.get('targetEntityId')))
        );
      },
      `GET /v1/${panel}/relation of the lead opened from the list`,
      config.timeouts.navigation
    );
  }

  /**
   * Opens one of our leads FROM THE LIST: the existing LeadsPage search (list search box, then a click on the row), which is what
   * gives `j` and `k` their list context. The gates are armed first, for either of our lead ids: the lead's own GET, then the notes and
   * tasks panel calls (the details page ignores `j` until they are in); returns the id that was opened.
   */
  async openLeadFromListSearch(firstName: string, leadIds: number[]): Promise<number> {
    const gate = this.armLeadResponse((leadId) => leadIds.includes(leadId), 'GET /v1/leads/<id> of the lead opened from the list');
    const notesGate = this.armLeadPanelResponse('notes', leadIds);
    const tasksGate = this.armLeadPanelResponse('tasks', leadIds);
    // a failing step must not leave these rejections unhandled
    notesGate.catch(() => undefined);
    tasksGate.catch(() => undefined);
    await new LeadsPage(this.page).searchAndOpenLead(firstName, undefined, { skipDriftReload: true });
    const id = this.idFromLeadResponse(await gate);
    await notesGate;
    await tasksGate;
    // the list was loaded afresh by searchAndOpenLead (a full page load), so the keys need the same readiness gate as any new load:
    // the palette hint, the nav list and an answered Ctrl+K (no navigation, so the list context `j` and `k` need is kept)
    await this.waitReady();
    await this.expectLeadHeadingContains(firstName);
    return id;
  }

  /** Presses j or k and waits for the gate of a lead whose id is NOT `currentId`; returns the new id (also checked in the URL). */
  async pressNavKeyToOtherLead(key: 'j' | 'k', currentId: number): Promise<number> {
    const gate = this.armLeadResponse((leadId) => leadId !== currentId, `GET /v1/leads/<id> after ${key} (another lead than ${currentId})`);
    await this.pressSingleKey(key);
    const id = this.idFromLeadResponse(await gate);
    await this.expectLeadUrlId(id);
    return id;
  }

  /** Presses j or k and waits for the gate of exactly lead `expectedId` (k going back to the lead we came from). */
  async pressNavKeyToLead(key: 'j' | 'k', expectedId: number): Promise<void> {
    const gate = this.armLeadResponse((leadId) => leadId === expectedId, `GET /v1/leads/${expectedId} after ${key}`);
    await this.pressSingleKey(key);
    await gate;
    await this.expectLeadUrlId(expectedId);
  }

  /** "?" opens the sheet, then "Shortcut settings →": the settings view of the same dialog (report D6). */
  async openSettingsFromSheet(): Promise<void> {
    await this.pressQuestionMark();
    await this.expectSheetOpen();
    await this.click(this.sheetSettingsLink(), 'sheet link "Shortcut settings"');
    await this.expectSettingsViewOpen();
  }

  /** With the palette open: its footer "Settings" link closes it and opens the sheet on the settings view (report T5). Works with the shortcuts off. */
  async openSettingsFromPaletteFooter(): Promise<void> {
    await this.click(this.paletteFooterSettings(), 'palette footer link "Settings"');
    await this.expectSettingsViewOpen();
  }

  /** Sets a settings switch to `on` through the UI (a click only when it is not already so) and waits until `aria-checked` shows it. */
  async setSwitch(label: SettingsSwitch, on: boolean): Promise<void> {
    const current = (await this.sheetSwitch(label).getAttribute('aria-checked')) === 'true';
    if (current !== on) await this.click(this.sheetSwitch(label), `switch "${label}"`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.sheetSwitch(label)).toHaveAttribute('aria-checked', on ? 'true' : 'false', { timeout: config.timeouts.expect })
    );
  }

  private async chooseFromSelect(id: 'shortcut-palette-key' | 'shortcut-default-scope', text: string): Promise<void> {
    logger.info(`Choosing "${text}" in #${id}`);
    await this.selectInput(id).focus({ timeout: config.timeouts.expect });
    await this.page.keyboard.press('ArrowDown');
    // the menu's options are attached but never reported visible by Playwright (report E3): wait for them attached, click with force, bounded
    const option = this.settingsSelectOption(text);
    await option.waitFor({ state: 'attached', timeout: config.timeouts.expect });
    await option.click({ force: true, timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() => expect(this.selectShownValue(id)).toContainText(text, { timeout: config.timeouts.expect }));
  }

  /** Chooses the palette key; the sheet answers "Palette now opens with <key>" (report E3). */
  async choosePaletteKey(choice: PaletteKeyChoice): Promise<void> {
    await this.chooseFromSelect('shortcut-palette-key', choice);
    if (choice !== 'Ctrl + K (recommended)') {
      await this.withSessionExpiryRecovery(() =>
        expect(this.savedStatus()).toContainText(`Palette now opens with ${choice}`, { timeout: config.timeouts.expect })
      );
    }
  }

  async chooseDefaultScope(choice: ScopeChoice): Promise<void> {
    await this.chooseFromSelect('shortcut-default-scope', choice);
    await this.withSessionExpiryRecovery(() => expect(this.savedStatus()).toContainText('Saved', { timeout: config.timeouts.expect }));
  }

  async closeSheet(): Promise<void> {
    await this.click(this.sheetClose(), 'sheet close button');
    await this.expectSheetClosed();
  }

  /** Settings > Help > "Replay the intro" (report O7): closes the sheet and shows the intro dialog again. */
  async clickReplayIntro(): Promise<void> {
    await this.click(this.replayIntroButton(), 'button "Replay the intro"');
  }

  /**
   * Counts how often the palette and the sheet APPEAR from now on (a rising edge of "visible", watched by a MutationObserver on the
   * whole document), so "the key did nothing" can be proven: a palette that opened and closed again still counts.
   */
  async startAppearanceRecorder(): Promise<void> {
    await this.page.evaluate(() => {
      const w = window as unknown as { __ksAppear?: { palette: number; sheet: number; stop: () => void } };
      w.__ksAppear?.stop();
      const shown = (selector: string): boolean => {
        const el = document.querySelector(selector);
        return !!el && el.getClientRects().length > 0;
      };
      let paletteWas = shown('.command-palette[role="dialog"]');
      let sheetWas = shown('.shortcut-sheet[role="dialog"]');
      const counts = { palette: 0, sheet: 0, stop: () => observer.disconnect() };
      const observer = new MutationObserver(() => {
        const paletteNow = shown('.command-palette[role="dialog"]');
        const sheetNow = shown('.shortcut-sheet[role="dialog"]');
        if (paletteNow && !paletteWas) counts.palette += 1;
        if (sheetNow && !sheetWas) counts.sheet += 1;
        paletteWas = paletteNow;
        sheetWas = sheetNow;
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      w.__ksAppear = counts;
    });
  }

  async readAppearances(): Promise<Appearances> {
    return this.page.evaluate(() => {
      const w = window as unknown as { __ksAppear?: { palette: number; sheet: number } };
      return { palette: w.__ksAppear?.palette ?? -1, sheet: w.__ksAppear?.sheet ?? -1 };
    });
  }

  // ── The intro dialog itself (KS11, KSR3). Raw page calls only: no BasePage click or navigation, which would dismiss it. ──

  /** Opens the page with a plain goto (BasePage.navigateTo would dismiss the intro). The intro shows a few seconds after load; expectIntroOpen() waits for it and recovers from a start-up 429. */
  async openWithoutDismissal(path = '/sales/leads/list'): Promise<void> {
    logger.info(`Opening ${path} without dismissing the intro`);
    this.introPending = true;
    await this.page.goto(`${config.appUrl}${path}`, { waitUntil: 'domcontentloaded' });
  }

  async clickIntroButton(button: IntroButton): Promise<void> {
    logger.info(`Clicking "${button}" on the intro`);
    await this.introButton(button).click({ timeout: config.timeouts.expect });
  }

  /**
   * A key with the intro open (no body focus first: Enter activates the intro's focused default button, report O5).
   * waitReady() cannot be used here: its Ctrl+K and Escape would dismiss or alter the intro, and these tests use raw page calls only.
   * The app's own signal is used instead: the intro's effect focuses its default button ("Try it now") and registers its keydown
   * handler in that same effect (app bundle, staging 2026-12-07), so a focused default button means the key will be heard.
   */
  async pressKeyOnIntro(key: 'Enter' | 'Escape'): Promise<void> {
    await expect(this.introButton('Try it now')).toBeFocused({ timeout: config.timeouts.expect });
    logger.info(`Pressing ${key} on the intro`);
    await this.page.keyboard.press(key);
  }

  /**
   * Records, from the start of every document this page loads (also after a reload), how often the intro dialog is put into the
   * page. Install it BEFORE the reload; it proves the intro never came back, which a one-moment "hidden" check cannot.
   */
  async startIntroRecorder(): Promise<void> {
    await this.page.addInitScript(() => {
      const w = window as unknown as { __ksIntro?: number };
      w.__ksIntro = 0;
      const count = (): void => {
        if (document.querySelector('.shortcuts-intro')) w.__ksIntro = (w.__ksIntro ?? 0) + 1;
      };
      new MutationObserver(count).observe(document, { childList: true, subtree: true });
    });
  }

  /** The intro was never put into the page since the last load (needs startIntroRecorder()); -1 means no recorder in this document. */
  async expectIntroNeverInserted(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(() => this.page.evaluate(() => (window as unknown as { __ksIntro?: number }).__ksIntro ?? -1), {
          timeout: config.timeouts.expect,
          message: 'times the intro dialog was inserted since the reload',
        })
        .toBe(0)
    );
  }

  async reloadWithoutDismissal(): Promise<void> {
    logger.info('Reloading the page');
    await this.page.reload({ waitUntil: 'domcontentloaded' });
  }

  async reloadAndWaitReady(paletteKey: PaletteKey = 'Control+k'): Promise<void> {
    logger.info('Reloading the page');
    await this.page.reload({ waitUntil: 'domcontentloaded' });
    await this.loadWithRecovery(paletteKey);
  }

  // ───────────────────────────────────────────────────────
  // Assertions
  // ───────────────────────────────────────────────────────

  async expectPaletteOpen(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.palette()).toBeVisible({ timeout: config.timeouts.expect }));
    // the input takes focus as the palette opens (report G1). Unchanged wait; when it fails the error carries what held the
    // focus instead (KS2b failed once on QA, 2026-12-01, and could not be reproduced: that run had no recorder).
    try {
      await this.withSessionExpiryRecovery(() => expect(this.paletteInput()).toBeFocused({ timeout: config.timeouts.expect }));
    } catch (error) {
      const original = error instanceof Error ? error.message : String(error);
      throw new Error(`${original}\n\nFocus diagnostics when the palette input did not get focus: ${await this.describeFocusState()}`, { cause: error });
    }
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

  /** An Add form opened by a `c` chord: a visible `.modal.show` titled "Add <Entity>". */
  async expectAddModal(title: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.addModal(title)).toBeVisible({ timeout: config.timeouts.navigation }));
  }

  async expectNoAddModal(title: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.addModal(title)).toHaveCount(0, { timeout: config.timeouts.expect }));
  }

  /** `c t` opens the quick-create task panel, which is not a modal (report K6). */
  async expectQuickTaskForm(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.quickTaskForm()).toBeVisible({ timeout: config.timeouts.navigation }));
  }

  /** By URL (pathname), never by a label on the page. */
  async expectPathname(path: string): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect.poll(() => new URL(this.page.url()).pathname, { timeout: config.timeouts.navigation, message: `the URL path should become ${path}` }).toBe(path)
    );
  }

  expectPathnameUnchanged(path: string): void {
    expect(new URL(this.page.url()).pathname, 'the URL path must not change').toBe(path);
  }

  async expectPaletteInputValue(value: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.paletteInput()).toHaveValue(value, { timeout: config.timeouts.expect }));
  }

  async expectHeaderSearchBoxValue(value: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.headerSearchBox()).toHaveValue(value, { timeout: config.timeouts.expect }));
  }

  /**
   * The recorded navigations equal exactly `expected`. Used after a blocked key sequence AND a real chord: the real chord's
   * destination arriving proves the app was listening, so a blocked sequence that did nothing cannot pass vacuously.
   */
  async expectNavigationsToEqual(recorder: NavigationRecorder, expected: string[]): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect.poll(() => recorder.paths(), { timeout: config.timeouts.navigation, message: 'the recorded navigations' }).toEqual(expected)
    );
  }

  async expectSheetOpen(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.sheet()).toBeVisible({ timeout: config.timeouts.expect }));
  }

  async expectSheetClosed(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.sheet()).toBeHidden({ timeout: config.timeouts.expect }));
  }

  async expectSheetSections(sections: SheetSectionExpectation[]): Promise<void> {
    for (const { name, rows } of sections) {
      await this.withSessionExpiryRecovery(() => expect(this.sheetSection(name)).toHaveCount(1, { timeout: config.timeouts.expect }));
      await this.withSessionExpiryRecovery(() =>
        expect(this.sheetSection(name).locator('.shortcut-sheet__row'), `rows in the sheet section "${name}"`).toHaveCount(rows, { timeout: config.timeouts.expect })
      );
    }
  }

  /** Counts the sheet's rows as they are now (read live, never hardcoded). */
  async countSheetRows(): Promise<number> {
    await this.withSessionExpiryRecovery(() => expect(this.sheetRows().first()).toBeVisible({ timeout: config.timeouts.expect }));
    return this.sheetRows().count();
  }

  /** After a filter: fewer rows than `before`, at least one, and every remaining row's label holds the text. */
  async expectSheetFilteredTo(text: string, before: number): Promise<void> {
    const pattern = new RegExp(escapeRegExp(text), 'i');
    await this.withSessionExpiryRecovery(() =>
      expect.poll(() => this.sheetRows().count(), { timeout: config.timeouts.expect, message: 'the sheet rows after the filter' }).toBeLessThan(before)
    );
    await this.withSessionExpiryRecovery(() => expect(this.sheetRows().first()).toBeVisible({ timeout: config.timeouts.expect }));
    await this.withSessionExpiryRecovery(() =>
      expect(this.sheetRows().filter({ hasNotText: pattern }), `rows that do not match "${text}"`).toHaveCount(0, { timeout: config.timeouts.expect })
    );
  }

  async expectEditLeadModal(): Promise<void> {
    await this.expectAddModal('Edit Lead');
  }

  async expectLeadHeadingContains(text: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.leadHeading()).toContainText(text, { timeout: config.timeouts.navigation }));
  }

  /**
   * The lead heading holds the lead's KNOWN name (first and last name from the fixture), ignoring case and whitespace. The heading's
   * raw text has other elements around the name (a leading "0" shows up late), so the whole text is never compared.
   */
  async expectLeadHeadingHasName(firstName: string, lastName: string): Promise<void> {
    const name = new RegExp(`${escapeRegExp(firstName)}\\s*${escapeRegExp(lastName)}`, 'i');
    await this.withSessionExpiryRecovery(() => expect(this.leadHeading()).toContainText(name, { timeout: config.timeouts.expect }));
  }

  /** The heading does NOT hold `text` (case-insensitive): used with a name that only the original lead has. */
  async expectLeadHeadingLacks(text: string): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.leadHeading()).not.toContainText(new RegExp(escapeRegExp(text), 'i'), { timeout: config.timeouts.expect })
    );
  }

  async expectLeadUrlId(id: number): Promise<void> {
    await this.expectPathname(`/sales/leads/details/${id}`);
  }

  /** The palette is open in Records mode (the "/" routes), without asserting where the focus is (report G4 only proved the mode). */
  async expectRecordsModeOpen(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.palette()).toBeVisible({ timeout: config.timeouts.expect }));
    await this.expectRecordsMode();
  }

  async expectPaletteInputEmpty(): Promise<void> {
    await this.expectPaletteInputValue('');
  }

  /** Under 3 characters: the "Type at least 3 characters" hint (report H5). */
  async expectTooShortHint(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.emptyTitle()).toContainText('Type at least 3 characters', { timeout: config.timeouts.expect }));
  }

  /** A record row in the Records group of `entity` (lead, deal, ...) shows `text` (report I4: grouped under its entity). */
  async expectRecordRowIn(entity: string, text: string): Promise<void> {
    const row = this.recordRows(entity).filter({ hasText: text }).first();
    await this.withSessionExpiryRecovery(() => expect(row).toBeVisible({ timeout: config.timeouts.navigation }));
  }

  /**
   * The Records group of `entity` holds exactly one row per entry of `texts`, in any order, each row containing its text. For
   * "this search found only X": call it after the search answered and the expected row is visible (the rows render together).
   */
  async expectRecordRowsExactly(entity: string, texts: string[]): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.recordRows(entity), `the ${entity} rows of the Records search`).toHaveCount(texts.length, { timeout: config.timeouts.expect })
    );
    const rows = await this.recordRows(entity).allInnerTexts();
    for (const text of texts) {
      expect(rows.filter((row) => row.includes(text)), `exactly one ${entity} row contains "${text}"`).toHaveLength(1);
    }
  }

  async expectActiveOptionContains(text: string): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.activeOption()).toContainText(text, { timeout: config.timeouts.expect }));
  }

  /** At least one global search call was recorded (proves the recorder works, so "no call" elsewhere is not vacuous). */
  async expectGlobalSearchCalled(recorder: GlobalSearchRecorder): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect.poll(() => recorder.calls().length, { timeout: config.timeouts.expect, message: 'POST /v1/search/global-search calls' }).toBeGreaterThan(0)
    );
  }

  /**
   * "See all results" hands the term to the header search (report Y): the palette is closed, the header box holds the term and is
   * expanded, `#search-results` is filled with the term, and the URL path did not change.
   */
  async expectHeaderSearchTookOver(term: string, pathBefore: string): Promise<void> {
    await this.expectPaletteClosed();
    await this.expectHeaderSearchBoxValue(term);
    await this.withSessionExpiryRecovery(() => expect(this.headerSearchBox()).toHaveAttribute('aria-expanded', 'true', { timeout: config.timeouts.expect }));
    await this.withSessionExpiryRecovery(() => expect(this.headerSearchResults()).toContainText(term, { timeout: config.timeouts.navigation }));
    this.expectPathnameUnchanged(pathBefore);
  }

  /** The recent searches of the pages-mode palette, newest first (report S1, S7). */
  async expectRecentSearches(newestFirst: string[]): Promise<void> {
    try {
      await this.withSessionExpiryRecovery(() => expect(this.recentSearchLabels()).toHaveText(newestFirst, { timeout: config.timeouts.expect }));
    } catch (error) {
      // what the app stored (the search terms of this test only): tells a lost entry apart from a list that was never rendered
      const stored = await this.page.evaluate(() => window.localStorage.getItem('globalSearch')).catch(() => '(unreadable)');
      const original = error instanceof Error ? error.message : String(error);
      throw new Error(`${original}\n\nlocalStorage globalSearch when the recent searches did not match: ${stored}`, { cause: error });
    }
  }

  currentPathname(): string {
    return new URL(this.page.url()).pathname;
  }

  async expectSettingsViewOpen(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.settingsView()).toBeVisible({ timeout: config.timeouts.expect }));
  }

  /** Exactly these appearance counts since startAppearanceRecorder() (-1 means the recorder was never started). */
  async expectAppearances(expected: Appearances): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect.poll(() => this.readAppearances(), { timeout: config.timeouts.expect, message: 'palette and sheet appearances' }).toEqual(expected)
    );
  }

  /** In Records mode the chip of this entity is the active one (report Q4: the default scope is preselected). */
  async expectActiveScopeChip(label: ScopeChoice): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.activeScopeChip()).toHaveText(label, { timeout: config.timeouts.expect }));
  }

  // The intro's own signal (read from the app's bundle, staging 2026-12-07): the intro component opens it 1500 ms after the app knows
  // the user (`setTimeout(..., 1500)` once `userId` is set, if it was not seen and no dialog is open). Which response sets it is
  // inferred from the KS11b trace (staging, 2 workers): `users/me` answered at +14.8 s and the intro appeared at ~+16.2 s, while
  // `tenants`/`settings` had answered at +14.2 s and no intro was there at +15.8 s. Under load the start-up chain took ~14 s, so a
  // 10 s wait started at the page load gave up with "Loading..." showing. So: wait for GET /v1/users/me (recorded from the page's creation),
  // then expect the dialog with the original wait. A caller that did not open the page here (the Replay the intro button, KS10f)
  // has no such signal and goes straight to the original wait.
  //
  // Run #273, KS11a (shortcuts.spec.ts:737): a 429 window made the app's first three start-up calls answer 429 (entities/label,
  // users/me/settings, users/me/permissions, 10:52:39.9-40.1), the app showed its Forbidden page and never sent users/me, and this wait (then the
  // whole 120 s navigation timeout, equal to the test's) ran until the test timed out. Now the wait is bounded (20 s, up to 45 s only while a
  // `/v1/` call is still in flight: waitWhileCallsInFlight) and it sits on the module's own start-up recovery (ADR 0023/0024: ForbiddenHome AND a
  // start-up 429 in this load -> reload, waits of 2/6/15/22/28 s = 73 s, 75 s budget, 30 s reserve; the shared policy is off in this module so the two
  // never stack). Any other failure (users/me answered 401 or another non-OK, a Forbidden page without a 429) is thrown at once.
  async expectIntroOpen(): Promise<void> {
    const pending = this.introPending;
    this.introPending = false;
    if (pending) await this.waitForUserKnownWithRecovery();
    await this.withSessionExpiryRecovery(() => expect(this.introDialog()).toBeVisible({ timeout: config.timeouts.expect }));
  }

  private async waitForUserKnownWithRecovery(): Promise<void> {
    const budget = testRateLimitBudget();
    try {
      await retryOnRateLimit<void>(
        {
          budget,
          wait: waitForClock,
          warn: (text) => logger.warn(text),
          recoveredPrefix: 'recovered from start-up 429 on',
          label: 'the intro page load',
          onRecovered: () => annotateRateLimit(budget),
        },
        async (attempt) => {
          if (attempt > 1) await this.page.reload({ waitUntil: 'domcontentloaded' });
          try {
            await this.waitWhileCallsInFlight(
              (timeoutMs) => expect.poll(() => this.usersMeAnswered, { timeout: timeoutMs, message: 'GET /v1/users/me answered OK on a Kylas host (the app knows the user)' }).toBe(true),
              'The intro cannot open before the app knows the user',
              { baseMs: INTRO_USER_WAIT.baseMs, capMs: INTRO_USER_WAIT.capMs, inFlight: /\/v\d+\// }
            );
            return { done: true, value: undefined };
          } catch (error) {
            const rejections = [...this.startupRejections];
            const text = await this.page.locator('body').innerText().catch(() => '');
            const forbiddenShowing = FORBIDDEN_HOME_PATTERN.test(text);
            if (!shouldRecover({ forbiddenShowing, rejections })) {
              throw new Error(
                `The intro cannot open before the app knows the user: GET /v1/users/me was not answered OK on a Kylas host within ${INTRO_USER_WAIT.baseMs / 1000}-${INTRO_USER_WAIT.capMs / 1000} s (attempt ${attempt}). ${error instanceof Error ? error.message.split('\n')[0] : String(error)} ${await this.describeStallCauses()}`.trim(),
                { cause: error }
              );
            }
            logger.warn(`ForbiddenHome after start-up 429 on ${describeRejections(rejections)} (intro load ${attempt})`);
            return { done: false, rejections, error };
          }
        }
      );
    } catch (error) {
      const gaveUp = /^Rate limited \(HTTP 429\) and gave up after (\d+) attempts/.exec(error instanceof Error ? error.message : '');
      if (!gaveUp) throw error;
      const reloads = Number(gaveUp[1]) - 1;
      throw new Error(`The app's start-up calls answered 429 and the page showed Forbidden after ${reloads} reload${reloads === 1 ? '' : 's'}: ${(error as Error).message} ${await this.describeStallCauses()}`.trim(), { cause: error });
    }
  }

  async expectIntroClosed(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.introDialog()).toBeHidden({ timeout: config.timeouts.expect }));
  }
}
