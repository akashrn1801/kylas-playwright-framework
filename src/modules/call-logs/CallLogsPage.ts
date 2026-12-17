import { Page, Response, expect } from '@playwright/test';
import { BasePage } from '@core/BasePage';
import { logger } from '@utils/logger';
import { config } from '../../../config/config';
import { LeadsPage } from '@modules/leads/LeadsPage';
import { generateLeadData } from '@data/factories/leadFactory';
import { ContactsPage } from '@modules/contacts/ContactsPage';
import { generateContactData } from '@data/factories/contactFactory';
import { DealsPage } from '@modules/deals/DealsPage';
import { generateDealData } from '@data/factories/dealFactory';
import {
  CallLogData,
  CallLogCustomFieldData,
  CALL_LOG_CUSTOM_FIELD_NAMES,
  formatDateForCalendarLabel,
} from '@data/factories/callLogFactory';

// ─────────────────────────────────────────────────────────────────────────────
// CallLogsPage
// Architecture: Split-view (list left, detail right) — same as Tasks/Meetings
// URL pattern:  /sales/calls/list
//               /sales/calls/list?id=<callLogId>
// ─────────────────────────────────────────────────────────────────────────────

// The row menu of a listed call log (staging 2026-12-08, a Lead call log of the signed-in user; admin and restricted see the same
// three items). A call log tied to a Deal can add "Associate With Deal". The UI and the RBAC specs both assert against this.
export const CALL_LOG_ROW_MENU = ['View Details', 'Edit', 'Delete'];

export class CallLogsPage extends BasePage {
  private lastSearchText = '';
  private lastSearchRowCount: number | null = null;

  // ──────────────────────────────────────────────────────────
  // Retry Config
  // ──────────────────────────────────────────────────────────

  // WHY: Centralised in config.searchRetry — single place to tune retry behaviour
  private get retryConfig() {
    return config.searchRetry[config.env as keyof typeof config.searchRetry];
  }

  // ──────────────────────────────────────────────────────────
  // Locators — List page
  // ──────────────────────────────────────────────────────────

  private readonly logACallButton = () =>
    this.page.locator('button.btn.btn-primary', { hasText: 'Log a call' });

  private readonly callLogList = () =>
    this.page.locator('ul.list-group.list-group-flush');

  private readonly callLogListItem = () =>
    this.page.locator('li.list-group-item');

  private readonly callLogListItemById = (id: number) =>
    this.page.locator(`li.list-group-item input#check_${id}`).locator('xpath=ancestor::li');

  private readonly callLogRowMenuToggle = (id: number) =>
    this.callLogListItemById(id).locator('button.dropdown-toggle');

  // the detail panel's "More" menu (staging 2026-12-08: only Delete) and the delete confirmation
  private readonly detailMoreButton = () => this.page.locator('main [data-original-title="More"]').first();

  private readonly deleteConfirmModal = () => this.page.locator('#confirmModal');

  private readonly searchInput = () =>
    this.page.locator('#fulltext-search');

  // ──────────────────────────────────────────────────────────
  // Locators — Create / Edit form
  // ──────────────────────────────────────────────────────────

  // Entity type React Select
  private readonly entityTypeInput = () =>
    this.page.locator('[id="1_11_input_entityType"]');

  private readonly entityTypeControl = () =>
    // WHY: entity type React Select — click the is-invalid__control ancestor to open dropdown
    this.page.locator('[id="1_11_input_entityType"]').locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // Associated entity search (Lead/Contact/Deal)
  private readonly associatedEntityInput = () =>
    // WHY: Before entity type selected, ID is 1_12_input_relatedEntityIdName.
    // After entity type selected, ID changes to 'associatedEntity'.
    // Use the is-invalid__control ancestor which is stable throughout.
    this.page.locator('#callLogModal').locator('[id="1_12_input_relatedEntityIdName"], [id="associatedEntity"]').first();

  // WHY: Deal flow — Associated Contact has different input id
  private readonly associatedContactForDealInput = () =>
    this.page.locator('[id="associatedEntity"]');

  // Recording file input and display
  private readonly recordingFileInput = () =>
    this.page.locator('[id="1_51_input_callRecording"]');
  private readonly recordingFileDisplay = () =>
    this.page.locator('#recordingFile');
  private readonly recordingCard = () =>
    this.page.locator('.recording-card .card-header div').first();
  // Phone number React Select (Lead/Contact flow)
  private readonly phoneNumberInput = () =>
    // WHY: Phone number is a plain text input in the modal
    this.page.locator('[id="1_21_input_callLogPhoneNumber"]');

  private readonly phoneNumberControl = () =>
    // WHY: Phone is plain input — use parent search-autocomplete div
    this.page.locator('.search-autocomplete').locator('[id="1_21_input_callLogPhoneNumber"]').locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // WHY: Deal flow — phone field is disabled (auto-populated from contact)
  private readonly phoneNumberDisabled = () =>
    this.page.locator('[id="1_21_input_callLogPhoneNumber"]');

  // Type React Select
  private readonly callTypeInput = () =>
    this.page.locator('[id="1_31_input_callType"]');

  private readonly callTypeControl = () =>
    this.callTypeInput().locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // Outcome React Select
  private readonly outcomeInput = () =>
    this.page.locator('[id="1_32_input_outcome"]');

  private readonly outcomeControl = () =>
    this.outcomeInput().locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // Duration container — used to check enabled/disabled state
  private readonly durationContainer = () =>
    this.page.locator('.is-invalid__control').filter({
      has: this.page.locator('input[placeholder="Select Duration In"]'),
    }).first();

  // Date picker
  private readonly dateInput = () =>
    this.page.locator('[id="undefined__input_callLogDate"]');

  private readonly calendarIcon = () =>
    // WHY: Scope to modal — page has 2 calendar icons (modal + list page filter)
    this.page.locator('#callLogModal').locator('button.SingleDatePickerInput_calendarIcon').first();

  private readonly calendarForwardButton = () =>
    this.page.getByLabel('Move forward to switch to the next month.');

  // WHY: aria-label is not always the plain "Weekday, Month Day, Year" string —
  // confirmed live that react-dates prefixes it with a status word for some
  // states, e.g. "Selected. Saturday, July 4, 2026" for the default-selected
  // date, or "Not available. Sunday, July 5, 2026" for a disabled future date.
  // Match on suffix so any prefix is tolerated.
  private readonly calendarDayByLabel = (label: string) =>
    this.page.locator(`.SingleDatePicker td[aria-label$="${label}"]`);

  // Time picker
  private readonly timePickerIcon = () =>
    this.page.locator('span.rc-time-picker-icon');

  // Disposition React Select
  private readonly dispositionInput = () =>
    this.page.locator('[id="1_52_input_callDisposition"]');

  private readonly dispositionControl = () =>
    this.dispositionInput().locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // Overall Sentiment React Select
  private readonly sentimentInput = () =>
    this.page.locator('[id="2_21_input_overallSentiment"]');

  private readonly sentimentControl = () =>
    this.sentimentInput().locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // Customer Emotion Multi-select
  private readonly customerEmotionInput = () =>
    this.page.locator('[id="2_22_input_customerEmotion"]');

  private readonly customerEmotionControl = () =>
    this.customerEmotionInput().locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  // Call Summary textarea
  private readonly callSummaryTextarea = () =>
    this.page.locator('[id="2_11_input_callSummary"]');

  // Notes textarea (inside create form)
  private readonly notesTextarea = () =>
    this.page.locator('textarea.notes-textarea');

  private readonly notesAddButton = () =>
    // WHY: Observer confirms class is 'btn mr2 btn-primary d-block my-2'
    this.page.locator('#callLogModal .btn.mr2.btn-primary.d-block.my-2');

  // Save button
  private readonly saveButton = () =>
    this.page.locator('button#submit[type="submit"]');

  // ──────────────────────────────────────────────────────────
  // Locators — Toaster
  // ──────────────────────────────────────────────────────────

  private readonly successToaster = () =>
    this.page.locator('div.toastr.animated.rrt-success');

  private readonly toasterCallLogIdLink = () =>
    this.page.locator('div.toastr.animated.rrt-success .rrt-middle-container .link-primary');

  // ──────────────────────────────────────────────────────────
  // Locators — Detail panel
  // ──────────────────────────────────────────────────────────

  // WHY: Entity heading on detail — shows lead/contact/deal name as clickable link
  private readonly detailEntityHeading = () =>
    this.page.locator('h2.h2.mb-0.text-break.call-log-entity');

  private readonly detailEntityLink = () =>
    this.detailEntityHeading().locator('a.link-primary');

  // WHY: Edit button on detail panel header uses data-original-title="Edit"
  private readonly detailEditButton = () =>
    this.page.locator('button[data-original-title="Edit"]');

  // WHY: Owner field on detail panel
  private readonly ownerField = () =>
    this.page.locator('#owner');

  // Outcome label on detail
  private readonly detailOutcomeLabel = () =>
    this.page.locator('#outcomeLabel').first();

  // ──────────────────────────────────────────────────────────
  // Locators — Notes on detail panel (CKEditor)
  // ──────────────────────────────────────────────────────────

  private readonly detailNotesEditor = () =>
    this.page.getByRole('textbox', { name: /Rich Text Editor, main/i });

  private readonly detailNotesAddButton = () =>
    this.page.getByRole('button', { name: 'Add' });

  private readonly viewCallNotesButton = () =>
    this.page.getByText('View Call Notes', { exact: true });

  private readonly noteIframes = () =>
    this.page.locator('.note-text-container iframe');

  // ──────────────────────────────────────────────────────────
  // Locators — Entity productivity section (cross-module)
  // ──────────────────────────────────────────────────────────

  private readonly callLogsProductivityButton = () =>
    this.page.locator("button[data-original-title='Call Logs']");

  private readonly productivityCallLogList = () =>
    this.page.locator('ul.list-unstyled.mb-0.card-list.list-bordered');

  private readonly productivityCallLogItem = () =>
    this.productivityCallLogList().locator('li.media');

  private readonly productivityOutcomeLabel = () =>
    this.page.locator('#outcomeLabel').first();

  private readonly productivityLoggedBy = () =>
    this.page.locator('.call-body', { hasText: 'Logged By:' }).first();

  // ──────────────────────────────────────────────────────────
  // Constructor
  // ──────────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ──────────────────────────────────────────────────────────
  // Private Helpers
  // ──────────────────────────────────────────────────────────

  // WHY: This form is highly reactive — every field changes the DOM.
  // Use JS mousedown on value-container to open ANY React Select in this form.
  // Works regardless of DOM re-renders because we anchor on stable input IDs.
  // B6 (full run 1, ui:131: Type step started 211 ms after the contact pick, passing runs 299-386 ms, and the
  // form was still pre-selection 5 s later): a mousedown on a DISABLED control is ignored, so wait until the
  // control is enabled before using it. Hardened, root cause of the late/reverted update not confirmed.
  private async waitForControlEnabled(inputId: string): Promise<void> {
    await this.page.waitForFunction(
      (id: string) => {
        const input = document.querySelector('#callLogModal')?.querySelector(`[id="${id}"]`);
        let el = input?.parentElement;
        while (el) {
          if ((el as HTMLElement).className?.includes('is-invalid__control')) {
            return !(el as HTMLElement).className.includes('is-invalid__control--is-disabled');
          }
          el = el.parentElement;
        }
        return false;
      },
      inputId,
      { timeout: config.timeouts.expect }
    );
  }

  // B6 (Leads B6, leads.rbac L19/L20): when Log a call is opened from an entity panel the entity type is
  // pre-selected and the Type menu opens together with its control (traces: the first DOM snapshot that has the
  // control already has the menu open), so fillCallType()'s mousedown would TOGGLE it shut. Wait for the
  // control to be enabled (the form is ready), then pick from the open menu, or open it the normal way.
  async fillCallTypeFromPanel(callType: string): Promise<void> {
    await this.waitForControlEnabled('1_31_input_callType');
    const menu = this.page.locator('.is-invalid__menu').first();
    if (await menu.isVisible()) {
      await menu.locator('.is-invalid__option').first().click({ force: true });
      await menu.waitFor({ state: 'hidden', timeout: 5000 });
      logger.info('Call type picked from the menu that opened with the form');
    } else {
      await this.fillCallType(callType);
    }
  }

  private async openDropdownById(inputId: string): Promise<void> {
    await this.waitForControlEnabled(inputId);
    // WHY: Modal has aria-hidden="true" which blocks Playwright clicks
    // Remove aria-hidden before interaction using page.evaluate (runs in browser)
     
    await this.page.evaluate('document.querySelector("#callLogModal")?.removeAttribute("aria-hidden")');
    await this.page.evaluate(([id]: [string]) => {
      /* eslint-disable */
      const modal = (document as any).querySelector('#callLogModal');
      const input = modal?.querySelector(`[id="${id}"]`);
      if (!input) return;
      let el = input.parentElement;
      while (el) {
        if ((el as any).className?.includes('is-invalid__value-container')) {
          (el as any).dispatchEvent(new (window as any).MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          return;
        }
        el = (el as any).parentElement;
      }
      /* eslint-enable */
    }, [inputId] as [string]);
    // B6: the menu portal and its first option are what every caller needs next
    await this.page.locator('.is-invalid__option').first().waitFor({ state: 'visible', timeout: 5000 });
  }

  private async selectFromDropdown(inputId: string, optionText: string): Promise<void> {
    logger.info(`Opening dropdown for: ${inputId}`);
    await this.openDropdownById(inputId);
    const menu = this.page.locator('.is-invalid__menu');
    await menu.waitFor({ state: 'visible', timeout: 5000 });
    const option = menu.locator('.is-invalid__option', { hasText: optionText }).first();
    // WHY an explicit bound here (2026-08-09, root-caused via live staging
    // repro of the CL39 sandbox failure): this had no timeout at all, so a
    // caller ever passing an optionText not actually present in THIS
    // dropdown's real option set (confirmed root cause: CL39 independently
    // randomized entityType between create/update, and callType's valid
    // options are scoped to the entity type — see the CL39 test's own
    // comment) hung until the full test timeout, surfacing only as a
    // confusing "browser has been closed" once Playwright tore down the
    // context. Failing loudly and fast here — instead of the sandbox's
    // observed 8-minute silent hang — makes any future instance of this
    // same class of bug immediately diagnosable.
    await option.waitFor({ state: 'visible', timeout: 10000 });
    // WHY: Click option via JS to avoid aria-hidden blocking
    await option.click({ force: true, timeout: 10000 });
    // B6: the selection is applied when the menu closes
    await menu.first().waitFor({ state: 'hidden', timeout: 5000 });
    logger.success(`Selected "${optionText}" from ${inputId}`);
  }

  private async waitForListReady(): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded');
    // WHY: /v1/call-logs/search returns 404 on QA — wait for DOM only. Race
    // between the list container (populated case) and the Log a call button
    // (always present in the header, regardless of list content) — waiting on
    // callLogList() alone wastes the full timeout every time the list is
    // legitimately empty, since that element never renders in that state.
    await Promise.race([
      this.callLogList()
        .waitFor({ state: 'visible', timeout: config.timeouts.navigation })
        .catch(() => null),
      this.logACallButton()
        .waitFor({ state: 'visible', timeout: config.timeouts.navigation })
        .catch(() => null),
    ]);
    logger.debug('Call Logs list is ready');
  }

  // B6: the app shows react-loading-skeleton rows while the list/detail data loads (and the "Log a call"
  // header button is already visible then), so the skeleton being gone is the "data has rendered" signal.
  async waitForNoLoadingSkeleton(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.react-loading-skeleton'), 'Call Logs page should finish loading (skeleton gone)').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
  }

  // B6: navigate and know the page has its data: the list search answered, the list (or header button)
  // rendered and the skeleton gone. Does not wait for a detail panel, so it also serves the negative checks
  // that must prove the page loaded before asserting something is absent.
  async navigateAndAwaitCallLogsData(url: string): Promise<void> {
    const listAnswered = this.armResponseWaitWithRecovery(
      (res) => /^\/v1\/call-logs\/search\/?$/.test(new URL(res.url()).pathname) && res.request().method() === 'POST',
      'navigateAndAwaitCallLogsData: call-logs list search',
      config.timeouts.navigation
    );
    listAnswered.catch(() => undefined);
    await this.navigateTo(url);
    await this.waitForListReady();
    await listAnswered;
    await this.waitForNoLoadingSkeleton();
  }

  // WHY: ID capture from toaster — POST response does not return call log ID
  // Toaster shows "(Call Log ID: 163152)" — extract number from link-primary span
  private async captureIdFromToast(): Promise<number | null> {
    try {
      const toastLink = this.toasterCallLogIdLink();
      await toastLink.waitFor({ state: 'visible', timeout: 15000 });
      const text = await toastLink.textContent();
      const match = text?.match(/Call Log ID:\s*(\d+)/);
      if (match) {
        const id = parseInt(match[1]);
        logger.success(`Captured call log ID from toaster: ${id}`);
        return id;
      }
      logger.warn(`Toaster text did not match expected pattern: "${text}"`);
      return null;
    } catch {
      logger.warn('Could not capture call log ID from toaster');
      return null;
    }
  }

  // WHY: React Select — click control div to open, then click first visible option
  // Used for dropdowns where we select random from live options
  private async selectRandomFromReactSelect(
    controlLocator: ReturnType<typeof this.page.locator>,
    description: string
  ): Promise<string> {
    // WHY: aria-hidden blocks normal click — use force click on control
    await controlLocator.waitFor({ state: 'visible', timeout: 10000 });
    await controlLocator.click({ force: true });
    const options = this.page.locator('.is-invalid__option');
    await options.first().waitFor({ state: 'visible', timeout: 5000 });
    // WHY: shared bounded+re-roll selector (2026-07-17), force click as before —
    // was an unbounded textContent()+click() on a random option, same bug class.
    return await this.selectRandomOptionWithRetry(options, `Selected random "${description}"`, {
      force: true,
      // run #272 (call-logs.spec.ts:756): a re-render can shut the menu while an attempt waits; each attempt reopens it only when it is closed
      reopen: {
        isOpen: () => this.page.locator('.is-invalid__menu').first().isVisible(),
        open: () => controlLocator.click({ force: true, timeout: 10000 }),
      },
    });
  }

  // WHY: Multi-select React Select — open, select one or two random options
  private async selectRandomFromMultiReactSelect(
    controlLocator: ReturnType<typeof this.page.locator>,
    description: string,
    count = 1
  ): Promise<string[]> {
    // WHY: aria-hidden blocks Playwright clicks on options
    // Use JS evaluate to get all option texts, then click each by text via JS
    await this.openDropdownById('2_22_input_customerEmotion');
    // Read every option with its checked state from the open menu. The options are checkboxes: picking one
    // that is already selected (the edit form keeps the saved values) toggles it OFF, so only unselected
    // options are candidates.
    const readOptions = (): Promise<Array<{ text: string; checked: boolean }>> =>
      this.page.evaluate(() =>
        Array.from(document.querySelectorAll('.is-invalid__option')).map((o) => ({
          text: o.textContent?.trim() ?? '',
          checked: (o.querySelector('input[type="checkbox"]') as HTMLInputElement | null)?.checked ?? false,
        }))
      );
    const initialOptions = await readOptions();
    if (initialOptions.length === 0) throw new Error('No Customer Emotion options found');
    const initiallyChecked = initialOptions.filter((o) => o.checked).length;
    const candidates = initialOptions.filter((o) => !o.checked).map((o) => o.text);
    const toPick = Math.min(count, candidates.length);
    // Pick random distinct candidates
    const indices = new Set<number>();
    while (indices.size < toPick) {
      indices.add(Math.floor(Math.random() * candidates.length));
    }
    const selected: string[] = [];
    for (const idx of [...indices]) {
      const text = candidates[idx];
      // Click option via JS evaluate
      await this.page.evaluate((optText: string) => {
        const opts = document.querySelectorAll('.is-invalid__option');
        for (const opt of Array.from(opts)) {
          if (opt.textContent?.trim() === optText) {
            (opt as HTMLElement).click();
            return;
          }
        }
      }, text);
      selected.push(text);
      // B6: the chosen option shows as a value in the control once it is applied
      await this.withSessionExpiryRecovery(() =>
        expect(controlLocator, `Customer Emotion: "${text}" should show as selected`).toContainText(text, {
          timeout: config.timeouts.expect,
        })
      );
      // The menu stays open after a pick in this multi-select (run 2: still visible after 5 s), so there is
      // no re-open: a mousedown on the control would TOGGLE the open menu closed (run 1). The next pick
      // needs the remaining options, so wait for one to be there.
      if (selected.length < indices.size) {
        await this.page.locator('.is-invalid__option').first().waitFor({ state: 'visible', timeout: 5000 });
      }
    }
    // The selection must be exactly what was intended: previously selected + the picks (the test must not
    // pass with fewer options selected than it set out to pick)
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(async () => (await readOptions()).filter((o) => o.checked).length, {
          message: `Customer Emotion: expected ${initiallyChecked + selected.length} selected options (${initiallyChecked} before + ${selected.length} picked)`,
          timeout: config.timeouts.expect,
        })
        .toBe(initiallyChecked + selected.length)
    );
    // WHY the shared primitive, not a synthetic click on #callLogModal (KI-35,
    // ADR 0011): react-select closes on blur/Escape, never on a click event
    // dispatched at the modal, so on QA the menu stayed open and its fixed
    // overlay intercepted the Save click (screenshot: Customer Emotion menu open
    // over the footer; run 37733648349 shard 2/5, 4 of 4 attempts).
    await this.ensureReactSelectMenuClosed(description, controlLocator);
    await this.page.locator('.is-invalid__menu').first().waitFor({ state: 'hidden', timeout: 5000 });
    logger.success(`Selected random "${description}": ${selected.join(', ')}`);
    return selected;
  }

  // WHY: Entity search — use openDropdownById to bypass aria-hidden
  private async searchAndSelectEntity(
    inputLocator: ReturnType<typeof this.page.locator>,
    description: string,
    searchTerm?: string
  ): Promise<string> {
    // WHY: Associated entity field — use page.mouse.click on input coordinates
    // focus+keydown works in DevTools but not in Playwright context due to form re-render timing
    const inputId = await inputLocator.getAttribute('id').catch(() => null);
    const resolvedId = inputId ?? '1_12_input_relatedEntityIdName';
    // Diagnostics only (sandbox 44464192762, call-logs.rbac:472: "Options loaded: 0", then "No Lead options found"):
    // the lookups this dropdown sends, so a miss says "sent, no answer" (staging hold) or "never sent" (our side).
    const lookupWatch = this.watchRequests(
      (r) => r.method() === 'GET' && /^\/v1\/.*lookup/.test(new URL(r.url()).pathname),
      (r) => {
        const u = new URL(r.url());
        const q = u.searchParams.get('name') ?? u.searchParams.get('q') ?? '';
        return `GET ${u.pathname}${q ? ` q="${q.slice(0, 40)}"` : ''}`;
      }
    );
    // WHY: Use page.mouse.click on exact input coordinates to open dropdown
    // Retries up to 3 times if menu doesn't open
    const resolvedInputId = resolvedId;
    let menuOpen = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const coords = await this.page.evaluate((id: string) => {
        const modal = document.querySelector('#callLogModal');
        const input = modal?.querySelector(`[id="${id}"]`);
        if (!input) return null;
        const rect = input.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      }, resolvedInputId);
      if (coords) {
        await this.page.mouse.click(coords.x, coords.y);
      } else {
        await inputLocator.click({ force: true });
      }
      // B6: wait for the menu itself, for at most the 600 ms the fixed pause used to take
      menuOpen = await this.page
        .locator('.is-invalid__menu')
        .first()
        .waitFor({ state: 'visible', timeout: 600 })
        .then(() => true)
        .catch(() => false);
      logger.debug(`Associated entity dropdown open: ${menuOpen} (attempt ${attempt + 1}, inputId: ${resolvedInputId})`);
      if (menuOpen) break;
    }
    // WHY: Wait for options to load in portal — admin has more leads, takes ~2s
    // Poll until options appear in DOM
    // B6: same 5 s budget as the old 10 x 500 ms poll, ends as soon as an option is there; no option
    // still falls through to the "No options found" error below
    await this.page
      .locator('.is-invalid__option')
      .first()
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => undefined);
    const optCount = await this.page.evaluate(() => document.querySelectorAll('.is-invalid__option').length);
    logger.debug(`Options loaded: ${optCount}`);
    if (searchTerm) {
      // WHY: Use last word of name for search — full name may not filter correctly
      // e.g. "ADM1781854620513 Nienow" → search "Nienow"
      const searchQuery = searchTerm.trim().split(' ').pop() ?? searchTerm;
      const { retries } = this.retryConfig;
      // B6: a just-created entity can take a moment to hit the search index (confirmed live). Without a
      // retry, zero matches falls straight through to the blind "click first option" fallback below, which
      // can land on an unrelated (possibly inaccessible) entity. The real condition is an option matching
      // the typed query, so re-type the query, count-bounded (retryAttempts), each attempt ending in its own
      // 5 s wait. No match still falls through to the fallback.
      const matching = this.page.locator('.is-invalid__option').filter({ hasText: searchQuery });
      try {
        await this.withSessionExpiryRecovery(() =>
          this.retryAttempts(retries, `Associated ${description} lookup`, async () => {
            logger.debug(`Typing search query: "${searchQuery}" (from: "${searchTerm}")`);
            // Backspace only when the box holds text: on an EMPTY single-select input react-select calls
            // onChange(null), and the app then sends POST /v1/search/contact?sort=stakeholder with the rule
            // {equal, associatedDeals} and no value -> HTTP 400 003020 "Value field can not be missing for equal
            // operator" plus a pageerror (trace 2026-11-23, sandbox 45122485029: 6 Deal call-log tests).
            const boxHasText = await this.page.evaluate(
              () => ((document.activeElement as HTMLInputElement | null)?.value ?? '') !== ''
            );
            if (boxHasText) {
              await this.page.keyboard.press('Control+A');
              await this.page.keyboard.press('Backspace');
            }
            await this.typeIntoFocusedField(searchQuery, 'entity search box', { delay: 50 });
            await matching.first().waitFor({ state: 'visible', timeout: 5000 });
          })
        );
      } catch {
        logger.warn(
          `No filtered options for "${searchQuery}" — entity may not be search-indexed (continuing to the fallback); lookups: ${lookupWatch.describe()}`
        );
      }
      const filteredCount = await matching.count();
      logger.debug(`Filtered options after typing: ${filteredCount}`);
    }
    // WHY: Click option via JS evaluate — bypasses Playwright visibility check
    const selectedText = await this.page.evaluate((term: string | null) => {
      const opts = document.querySelectorAll('.is-invalid__option');
      if (opts.length === 0) return null;
      if (term) {
        // Find option matching search term
        for (const opt of Array.from(opts)) {
          if (opt.textContent?.toLowerCase().includes(term.toLowerCase())) {
            (opt as HTMLElement).click();
            return opt.textContent?.trim() ?? '';
          }
        }
        // Fallback: click first option
        (opts[0] as HTMLElement).click();
        return opts[0].textContent?.trim() ?? '';
      }
      // No search term — pick random from first 5, skip ADM/SHR/RES-prefixed options
      // WHY: ADM = admin-owned, SHR = shared leads — restricted user may not have
      // call log permission on these entities, causing HTTP 403
      // RES = restricted user's own test data — safe to use
      const nonAdmOpts = Array.from(opts).filter(o => {
        const text = (o.textContent ?? '').replace(/\s+/g, ' ').trim();
        const hasADM = /ADM\d{10,}/.test(text);
        const hasSHR = /SHR\d{10,}/.test(text);
        return !hasADM && !hasSHR;
      });
      // WHY: If all options are SHR/ADM fall back to first option
      const pool = nonAdmOpts.length > 0 ? nonAdmOpts : Array.from(opts).slice(0, 5);
      const idx = Math.floor(Math.random() * Math.min(pool.length, 5));
      (pool[idx] as HTMLElement).click();
      return pool[idx].textContent?.trim() ?? '';
    }, searchTerm ?? null);
    if (!selectedText) {
      const lookups = lookupWatch.describe();
      lookupWatch.stop();
      throw new Error(`No ${description} options found in dropdown (lookups: ${lookups})`);
    }
    lookupWatch.stop();
    // B6: the selection is applied when the menu closes
    await this.page.locator('.is-invalid__menu').first().waitFor({ state: 'hidden', timeout: 5000 });
    logger.success(`Selected ${description}: ${selectedText.trim()}`);
    return selectedText.trim();
  }

  // WHY: SingleDatePicker — navigate calendar month by month to find target day
  // Same pattern as MeetingsPage.fillDate
  private async selectDateInPicker(date: Date): Promise<void> {
    const dayLabel = formatDateForCalendarLabel(date);
    logger.info(`Selecting date: ${date.toDateString()} (label: ${dayLabel})`);
    await this.calendarIcon().click();
    await this.calendarForwardButton().waitFor({ state: 'visible', timeout: 10000 });
    const dayCell = this.calendarDayByLabel(dayLabel);
    let found = false;
    let attempts = 0;
    try {
      await dayCell.waitFor({ state: 'visible', timeout: 1500 });
      found = true;
    } catch {
      found = false;
    }
    // WHY: The calendar's default visible month is NOT guaranteed to be the
    // real-world current month — confirmed live on staging that opening the
    // picker with no date pre-selected shows the PREVIOUS month. Blindly
    // preferring "back" whenever the button exists (the old logic) can send
    // navigation in exactly the wrong direction and burn the full attempt
    // budget. Instead, read the months actually rendered by the calendar and
    // navigate toward the target relative to that.
    const targetMonthKey = date.getFullYear() * 12 + date.getMonth();
    while (!found && attempts < 24) {
      // WHY: confirmed live (2026-07-16 root-cause pass, same fix ported
      // from BasePage.selectDateCustomField()) — react-dates keeps THREE
      // months' worth of `td[aria-label]` cells in the DOM simultaneously
      // (the visible month(s) plus a pre-rendered buffer month for smooth
      // transitions), but only the ones inside the picker's own clipped,
      // visible bounds are real. Querying ALL cells with no visibility
      // filter made minVisibleMonth/maxVisibleMonth span a wider range than
      // what was actually clickable, causing the direction decision below to
      // be wrong often enough to exhaust all 24 attempts without
      // converging. Filtering to cells whose bounding rect falls inside the
      // picker container's rect fixes the root cause.
      const visibleMonthKeys: number[] = await this.page.evaluate(() => {
        const container = document.querySelector(
          '[class*="SingleDatePicker_picker"]'
        ) as HTMLElement | null;
        const containerRect = container?.getBoundingClientRect() ?? null;
        return Array.from(document.querySelectorAll('.SingleDatePicker td[aria-label]'))
          .filter((cell) => {
            if (!containerRect) return true;
            const r = cell.getBoundingClientRect();
            return (
              r.width > 0 &&
              r.height > 0 &&
              r.left >= containerRect.left - 5 &&
              r.right <= containerRect.right + 5
            );
          })
          .map((cell) => {
            // WHY: strip status prefixes like "Selected. "/"Not available. "
            // before parsing — otherwise those cells are silently dropped.
            const label = cell.getAttribute('aria-label')?.replace(/^[A-Za-z ]+\.\s*/, '') ?? null;
            const parsed = label ? new Date(label) : null;
            return parsed && !isNaN(parsed.getTime())
              ? parsed.getFullYear() * 12 + parsed.getMonth()
              : null;
          })
          .filter((v): v is number => v !== null);
      });
      const backButton = this.page.getByLabel('Move backward to switch to the previous month.');
      const backVisible = await backButton.isVisible().catch(() => false);
      const forwardVisible = await this.calendarForwardButton().isVisible().catch(() => false);
      const minVisibleMonth = visibleMonthKeys.length ? Math.min(...visibleMonthKeys) : null;
      const maxVisibleMonth = visibleMonthKeys.length ? Math.max(...visibleMonthKeys) : null;
      const shouldGoBack =
        minVisibleMonth !== null && targetMonthKey < minVisibleMonth
          ? true
          : maxVisibleMonth !== null && targetMonthKey > maxVisibleMonth
            ? false
            : backVisible;
      if (shouldGoBack && backVisible) {
        await backButton.click();
      } else if (forwardVisible) {
        await this.calendarForwardButton().click();
      } else if (backVisible) {
        await backButton.click();
      }
      // WHY: Direct condition-based wait instead of blind pause — matches
      // BasePage.selectDateCustomField() and avoids oscillation when calendar
      // DOM update takes longer than the hardcoded 400ms pause.
      found = await dayCell
        .waitFor({ state: 'visible', timeout: 1000 })
        .then(() => true)
        .catch(() => false);
      attempts++;
    }
    if (!found) {
      logger.warn(`Date cell not found after ${attempts} navigations — falling back to direct input`);
      await this.page.keyboard.press('Escape');
      await this.dateInput().click({ clickCount: 3 });
      const mm = String(date.getMonth() + 1).padStart(2, '0');
      const dd = String(date.getDate()).padStart(2, '0');
      const yyyy = date.getFullYear();
      await this.dateInput().fill(`${mm}/${dd}/${yyyy}`);
      await this.page.keyboard.press('Tab');
    } else {
      await dayCell.click();
    }
    logger.success(`Date selected: ${date.toDateString()}`);
  }

  // WHY: rc-time-picker panel — click icon to open, select hour/minute/second/ampm columns
  // Same pattern as MeetingsPage.fillTimePicker
  private async selectTimeInPicker(
    hour: number,
    minute: number,
    second: number,
    amPm: 'am' | 'pm'
  ): Promise<void> {
    const hourStr = String(hour).padStart(2, '0');
    const minuteStr = String(minute).padStart(2, '0');
    const secondStr = String(second).padStart(2, '0');
    logger.info(`Selecting time: ${hourStr}:${minuteStr}:${secondStr} ${amPm}`);
    // WHY: Use INPUT#time click to open time picker (more reliable than icon)
    await this.page.locator('input#time').click({ force: true });
    await this.page.waitForSelector('.rc-time-picker-panel', { timeout: 5000 });
    // WHY: Use page.evaluate to scroll and click li items inside the panel
    // avoids "outside viewport" error since panel renders outside modal scroll area
    //
    // WHY no per-column wait between clicks (2026-08-09, root-caused via the
    // Task 1b date-time-picker audit): the 4 columns (hour/minute/second/
    // am-pm) are independent, simultaneously-rendered <li> lists — selecting
    // one doesn't trigger a re-render that the next column's click depends
    // on, and item.click() inside page.evaluate() is a synchronous DOM call
    // that fully completes (including React's event handling) before the
    // evaluate() promise resolves back to Node. The blind 200ms/300ms waits
    // here were pure padding, not a real readiness check — confirmed by
    // BasePage.selectDateTimeCustomField()'s already-shipped (TC23, 2026-08-03)
    // identical column-selection loop, which has never used a per-column wait
    // and has run clean across every custom-field DateTimePicker test since.
    // The one genuine condition-based signal for this widget is at the END:
    // whether `.rc-time-picker-panel` actually becomes hidden after closing —
    // that's the real proof the selection committed, kept below unchanged.
    const timeValues = [hourStr, minuteStr, secondStr, amPm];
    for (let colIdx = 0; colIdx < 4; colIdx++) {
      const val = timeValues[colIdx];
      await this.page.evaluate(([col, value]: [number, string]) => {
        /* eslint-disable */
        const panels = (document as any).querySelectorAll('.rc-time-picker-panel-select');
        const panel = panels[col];
        if (!panel) return;
        const items = panel.querySelectorAll('li');
        for (const item of items) {
          if (item.textContent?.trim() === value) {
            item.scrollIntoView({ block: 'center' });
            item.click();
            return;
          }
        }
        /* eslint-enable */
      }, [colIdx, val] as [number, string]);
    }
    // WHY: Click outside to close picker and confirm
    await this.page.locator('#callLogModal').click({ force: true, position: { x: 10, y: 10 } });
    await this.page
      .waitForSelector('.rc-time-picker-panel', { state: 'hidden', timeout: 3000 })
      .catch(() => {});
    logger.success(`Time selected: ${hourStr}:${minuteStr}:${secondStr} ${amPm}`);
  }

  // WHY: Duration React Select — select type then fill numeric value
  async fillDurationDirect(value: number, type: string): Promise<void> {
    await this.fillDuration(value, type);
  }

  private async fillDuration(value: number, type: string): Promise<void> {
    logger.info(`Filling duration: ${value} ${type}`);
    // WHY: Use generic selectFromDropdown — handles aria-hidden via JS mousedown
    await this.selectFromDropdown('1_42_input_duration', type);
    const modal = this.page.locator('#callLogModal');
    const valueInput = modal.locator('[id="1_42_input_callLogDuration"]');
    await valueInput.waitFor({ state: 'visible', timeout: 5000 });
    await valueInput.fill(String(value));
    logger.success(`Duration set: ${value} ${type}`);
  }

  // WHY: Retry find call log in list by navigating to ?id= URL
  private async retryFindCallLog(callLogId: number): Promise<boolean> {
    const { retries } = this.retryConfig;
    // B6: the real condition is the call log's list item after a fresh navigation (the list API returns it);
    // retryAttempts re-navigates with its own backoff inside the budget the fixed retries x (7 s + pause) took
    await this.withSessionExpiryRecovery(() =>
      this.retryAttempts(retries, `Call log ID ${callLogId} search`, async () => {
        logger.info(`Looking for call log ID ${callLogId}`);
        await this.navigateTo(`${config.appUrl}/sales/calls/list?id=${callLogId}`);
        await this.waitForListReady();
        await this.callLogListItemById(callLogId).waitFor({ state: 'visible', timeout: 7000 });
      })
    );
    logger.success(`Call log ID ${callLogId} found`);
    return true;
  }

  // WHY: Search by text — phone number or entity name
  private async performSearch(searchText: string): Promise<void> {
    logger.info(`Searching call logs: "${searchText}"`);
    const input = this.searchInput();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill(searchText);
    // B6: the list search is `POST /v1/call-logs/search` (as navigateAndAwaitCallLogsData). The old wait matched a
    // GET on /v1/call-logs, armed after Enter, and swallowed its miss. Armed before Enter and strict.
    const searchResponse = await this.saveAndAwait(() => input.press('Enter'), {
      method: 'POST',
      urlRe: /^\/v1\/call-logs\/search\/?$/,
      description: 'performSearch: POST /v1/call-logs/search',
      timeout: 15000,
    });
    // kept so assertSearchResultContains() can search again and say how many rows the last search answered with
    this.lastSearchText = searchText;
    this.lastSearchRowCount = await searchResponse
      .json()
      .then((body: { totalElements?: unknown; content?: unknown[] }) =>
        typeof body.totalElements === 'number' ? body.totalElements : Array.isArray(body.content) ? body.content.length : null
      )
      .catch(() => null);
    // B6: the list has re-rendered the results once its loading skeleton is gone
    await this.waitForNoLoadingSkeleton();
    logger.success(`Search triggered for: "${searchText}"`);
  }

  // WHY: Notes section can scroll out of view — scroll before interacting
  private async scrollToNotesSection(): Promise<void> {
    try {
      await this.notesTextarea().scrollIntoViewIfNeeded();
    } catch {
      logger.debug('Could not scroll to notes section — continuing');
    }
  }

  // ──────────────────────────────────────────────────────────
  // Navigation
  // ──────────────────────────────────────────────────────────

  async goToCallLogsList(): Promise<void> {
    logger.info('Navigating to Call Logs list');
    // B6: the permissions come with GET /v1/users/me on every page load; the old 1 s pause existed so a
    // restricted user does not act before they have loaded
    const permissionsLoaded = this.armResponseWaitWithRecovery(
      (res) => /^\/v1\/users\/me\/?$/.test(new URL(res.url()).pathname) && res.request().method() === 'GET',
      'goToCallLogsList: user profile (permissions)',
      config.timeouts.navigation
    );
    permissionsLoaded.catch(() => undefined);
    // Diagnostics only (sandbox 44464192762, call-logs.rbac:472 retry: this wait ran the full 120 s): was users/me
    // sent at all, and did it get an answer?
    const meWatch = this.watchRequests((r) => r.method() === 'GET' && /^\/v1\/users\/me\/?$/.test(new URL(r.url()).pathname));
    try {
      await this.navigateTo(`${config.appUrl}/sales/calls/list`);
      await this.waitForListReady();
      await permissionsLoaded;
    } catch (error) {
      throw new Error(
        `${String(error)} — GET /v1/users/me: ${meWatch.sentCount() === 0 ? 'NEVER SENT' : meWatch.unansweredCount() > 0 ? 'SENT but NO ANSWER' : 'answered'} (${meWatch.describe()}); ${await this.describePageStall()}`
      );
    } finally {
      meWatch.stop();
    }
    logger.success('On Call Logs list page');
  }

  async goToCallLogById(callLogId: number): Promise<void> {
    logger.info(`Navigating to call log ID: ${callLogId}`);
    await this.navigateTo(`${config.appUrl}/sales/calls/list?id=${callLogId}`);
    await this.waitForListReady();
    // WHY: Wait for call log GET API response — the list-search endpoint 404s
    // on QA (see waitForListReady), but the single-entity GET is reliable and
    // confirms the detail panel's data actually loaded, not just DOM presence.
    // The real request is `/v1/call-logs/{id}?relatedToType=...` — the previous
    // regex was anchored with `$` right after the digits, which never matches
    // because of that query string, so this wait always silently timed out.
    const detailResponsePattern = new RegExp(`/v1/call-logs/${callLogId}(?:\\?.*)?$`);
    await this.armResponseWaitWithRecovery(
      (res) => detailResponsePattern.test(res.url()) && res.request().method() === 'GET',
      'goToCallLogById: detail GET',
      15000
    )
      .catch(() => null);
    await this.detailEntityHeading().waitFor({
      state: 'visible',
      timeout: config.timeouts.navigation,
    });
    logger.success(`On call log detail for ID: ${callLogId}`);
  }

  // ──────────────────────────────────────────────────────────
  // Form Actions
  // ──────────────────────────────────────────────────────────

  // B6 (replaces the 2 s pauses after reload). The always-present "Log a call" header button renders
  // while the page is still a loading skeleton (run 1 screenshot: skeleton rows, "0 call logs"), and a
  // click then is swallowed: the modal never opens. The page is loaded when the list fetch has been
  // answered and, on a ?id= URL, the detail panel for that call log has rendered.
  private async reloadAndAwaitCallLogsData(): Promise<void> {
    const listAnswered = this.armResponseWaitWithRecovery(
      (res) => /^\/v1\/call-logs\/search\/?$/.test(new URL(res.url()).pathname) && res.request().method() === 'POST',
      'reloadAndAwaitCallLogsData: call-logs list search',
      config.timeouts.navigation
    );
    listAnswered.catch(() => undefined);
    await this.reloadPage();
    // WHY: networkidle can timeout on prod due to background requests — use domcontentloaded
    await this.page.waitForLoadState('domcontentloaded');
    await this.waitForListReady();
    await listAnswered;
    if (new URL(this.page.url()).searchParams.has('id')) {
      await this.detailEntityHeading().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    }
  }

  async openLogACallForm(): Promise<void> {
    logger.info('Opening Log a Call form');
    // WHY: Reload page before clicking to ensure full page load and clean state
    await this.reloadAndAwaitCallLogsData();
    await this.click(this.logACallButton(), 'Log a call button');
    const modal = this.page.locator('#callLogModal');
    const entityInput = this.page.locator('[id="1_11_input_entityType"]');
    let formOpened = false;
    let lastError: unknown;
    for (let i = 0; i < 5; i++) {
      try {
        await modal.waitFor({ state: 'visible', timeout: 15000 });
        await entityInput.waitFor({ state: 'attached', timeout: 15000 });
        // WHY: Remove aria-hidden so Playwright can interact with form elements
        await this.page.evaluate('document.querySelector("#callLogModal")?.removeAttribute("aria-hidden")');
        formOpened = true;
        break;
      } catch (error) {
        // WHY capture and log this (2026-08-09, Task 2 investigation): live
        // staging repro under real --workers=2 concurrent load caught this
        // exact retry firing at the same moment ErrorCollector recorded a
        // genuine Kylas app-side JS error — `Cannot read properties of
        // undefined (reading 'content')` inside the app's own minified
        // `openCallLogForm` function — suggesting this modal-open failure can
        // be a real, transient CLIENT-SIDE APPLICATION race under concurrent
        // multi-session access, not necessarily a test-code timing bug. The
        // existing reload-and-retry already recovers from it (a full reload
        // re-initializes the app's JS state), but the previous bare warning
        // gave no way to tell "app race" apart from any other cause if the
        // full 5-attempt budget is ever exhausted. Logging the real error and
        // current URL here — and surfacing lastError in the final throw below
        // — makes that distinction visible the next time this happens instead
        // of the failure looking like an unexplained framework flake.
        lastError = error;
        logger.warn(
          `Log a Call form did not open on attempt ${i + 1} (current URL: ${this.page.url()}) — ` +
            `${String(error)} — reloading page and retrying`
        );
        await this.reloadAndAwaitCallLogsData();
        await this.click(this.logACallButton(), 'Log a call button retry');
      }
    }
    if (!formOpened) {
      throw new Error(
        `Log a Call form did not open after 5 attempts — last error: ${String(lastError)}. ` +
          'If ErrorCollector recorded a concurrent PAGEERROR in openCallLogForm around this time, ' +
          'this is likely a Kylas app-side race under concurrent multi-session access, not a test-code bug — see docs/known-issues/locators-and-timing.md.'
      );
    }
    logger.success('Log a Call form opened');
  }

  // WHY a SEPARATE method from openLogACallForm(), not a reuse (2026-07-31):
  // openLogACallForm()'s reload-and-retry loop is specifically built for the
  // standalone Call Logs list context — its retry path calls
  // waitForListReady(), which assumes the page is on /sales/calls/list. A
  // reload from a Lead/Contact's own detail panel would lose that page
  // entirely, stranding the test away from the entity whose panel was just
  // opened.
  //
  // WHY this waits for callTypeControl(), NOT entityType input (2026-07-31,
  // found via a real live failure — the first version of this method
  // incorrectly copied the standalone flow's readiness check): confirmed
  // live via direct DOM inspection that the panel-context modal has NO
  // "Entity Type" or "Associated Entity" field at all — both are implicit
  // (the entity whose panel this was opened from), so the modal goes
  // straight to Call Type. `1_11_input_entityType` never attaches in this
  // context, which is exactly why the first version's wait timed out.
  async openLogACallFormFromEntityDetailPanel(): Promise<void> {
    logger.info('Opening Log a Call form from an entity detail panel');
    const logACallButton = this.page.locator('button.btn.btn-primary', { hasText: 'Log a call' });
    await logACallButton.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(logACallButton, 'Log a call button (from entity panel)');
    const modal = this.page.locator('#callLogModal');
    await modal.waitFor({ state: 'visible', timeout: 15000 });
    await this.callTypeControl().waitFor({ state: 'visible', timeout: 15000 });
    await this.page.evaluate('document.querySelector("#callLogModal")?.removeAttribute("aria-hidden")');
    logger.success('Log a Call form opened from entity detail panel');
  }

  // WHY a DEDICATED fill method, not fillCreateForm() (2026-07-31, found via
  // the same live failure): fillCreateForm() always calls fillEntityType()
  // and searchAndSelectEntity() for the associated entity — both of which
  // target fields that DO NOT EXIST in the panel-context modal (confirmed
  // via direct DOM dump: the modal goes straight from open to Call Type,
  // Outcome, Phone Number, ...). Reusing fillCreateForm() unmodified would
  // therefore always time out here, the same way the readiness check above
  // did before its own fix. This method fills every field that DOES exist
  // in this context — phone number (still a real field here, same as the
  // standalone Lead/Contact flow — only the Deal flow auto-populates and
  // disables it, and this method is only used for Lead/Contact panels),
  // call type/outcome/duration/date/time/disposition/summary/sentiment/
  // emotion, plus custom fields — and saves, mirroring
  // QuotationsPage.fillAndSaveQuotationFromPanel()'s identical "own reduced
  // fill+save method for the panel context" pattern.
  // WHY skipOptionalFields: Disposition/Overall Sentiment/Customer Emotion have
  // no representation in CallLogData at all — they were always randomly filled
  // from the live dropdown regardless of caller intent. A genuinely-minimal call
  // log (for the Hide-Empty-Fields investigation) needs these left untouched —
  // mirrors the includeNoteDuringCreate/checkCustomFieldsAbsent opt-in-boolean
  // convention already used elsewhere in this file.
  async fillAndSaveCallLogFromPanel(
    data: CallLogData,
    skipOptionalFields = false
  ): Promise<number | null> {
    logger.info(`Filling call log form from entity panel — outcome: ${data.outcome}`);
    await this.fillPhoneNumber();
    await this.fillCallType(data.callType);
    await this.fillOutcome(data.outcome);
    if (data.outcome === 'Connected' && data.duration) {
      await this.fillDuration(data.duration.value, data.duration.type);
    }
    await this.selectDateInPicker(data.date);
    await this.selectTimeInPicker(
      data.timeConfig.hour,
      data.timeConfig.minute,
      data.timeConfig.second,
      data.timeConfig.amPm
    );
    if (!skipOptionalFields) {
      await this.selectRandomFromReactSelect(this.dispositionControl(), 'Disposition');
    }
    if (data.outcome === 'Connected' && data.recording) {
      await this.uploadRecording(data.recording);
    }
    await this.fillCallSummary(data.callSummary);
    if (!skipOptionalFields) {
      await this.selectRandomFromReactSelect(this.sentimentControl(), 'Overall Sentiment');
      await this.selectRandomFromMultiReactSelect(
        this.customerEmotionControl(),
        'Customer Emotion',
        Math.random() > 0.5 ? 1 : 2
      );
    }
    await this.fillCallLogCustomFields(data.customFields);
    logger.success('Call log form filled from entity panel');
    return await this.saveCallLog();
  }

  async fillEntityType(entityType: string): Promise<void> {
    logger.info(`Selecting entity type: ${entityType}`);
    const modal = this.page.locator('#callLogModal');
    const entityInput = modal.locator('[id="1_11_input_entityType"]');
    await entityInput.waitFor({ state: 'attached', timeout: 10000 });
    // WHY: Click the input directly — React Select opens menu on input focus/click
    // Clicking the control div sometimes toggles closed; clicking input is more stable
    await entityInput.click({ force: true });
    // WHY: Menu renders in a portal OUTSIDE the modal (parent: div.css-gtl2mm)
    const menu = this.page.locator('.is-invalid__menu');
    // B6: wait for the menu for at most the 600 ms the fixed pause used to take
    const menuVisible = await menu
      .first()
      .waitFor({ state: 'visible', timeout: 600 })
      .then(() => true)
      .catch(() => false);
    if (!menuVisible) {
      // Fallback: click the value container
      const valueContainer = modal.locator('[id="1_11_input_entityType"]')
        .locator('xpath=ancestor::div[contains(@class,"is-invalid__value-container")]');
      await valueContainer.click({ force: true });
    }
    await menu.waitFor({ state: 'visible', timeout: 8000 });
    // WHY bounded (2026-08-09, same sibling bug class as selectFromDropdown(),
    // flagged by locator-reviewer during the CL39 root-cause fix): this click
    // previously had no timeout at all, so a mismatched/missing entityType
    // option would hang until the outer test timeout instead of failing loud.
    const entityOption = menu.locator('.is-invalid__option', { hasText: entityType }).first();
    await entityOption.waitFor({ state: 'visible', timeout: 10000 });
    await entityOption.click({ timeout: 10000 });
    // B6: the selection is applied when the menu closes
    await menu.first().waitFor({ state: 'hidden', timeout: 5000 });
    logger.success(`Entity type selected: ${entityType}`);
  }

  async fillCallType(callType: string): Promise<void> {
    logger.info(`Selecting call type: ${callType}`);
    await this.selectFromDropdown('1_31_input_callType', callType);
  }

  // WHY a dedicated public method (2026-09-08, Hide-Empty-Fields work): the
  // only prior way to set Disposition alone (leaving Sentiment/Emotion
  // untouched) was reaching into this page object's private
  // dispositionControl()/selectRandomFromReactSelect() from test code — an
  // any-cast that both violates this repo's hard no-explicit-any lint rule
  // and reaches past the class boundary. Mirrors fillCallType()/
  // fillOutcome()'s existing thin-public-wrapper convention.
  async fillDisposition(): Promise<void> {
    await this.selectRandomFromReactSelect(this.dispositionControl(), 'Disposition');
  }

  async fillOutcome(outcome: string): Promise<void> {
    logger.info(`Selecting outcome: ${outcome}`);
    await this.selectFromDropdown('1_32_input_outcome', outcome);
  }

  async fillPhoneNumber(): Promise<void> {
    logger.info('Selecting phone number');
    const modal = this.page.locator('#callLogModal');
    // WHY: Observer shows phone field uses id="1_21_input_phoneNumber" React Select
    // after entity selected. Use openDropdownById() with JS event dispatch (not UI click)
    // to avoid pointer event interception from dropdown menu.
    const phoneInput = modal.locator('[id="1_21_input_phoneNumber"]');
    const phoneInputVisible = await phoneInput.isVisible().catch(() => false);
    if (phoneInputVisible) {
      await this.openDropdownById('1_21_input_phoneNumber');
      const menu = this.page.locator('.is-invalid__menu');
      await menu.waitFor({ state: 'visible', timeout: 8000 });
      const option = menu.locator('.is-invalid__option').first();
      await option.waitFor({ state: 'visible', timeout: 5000 });
      // WHY: Use force: true to bypass aria-hidden blocking from React Select
      const phoneText = await option.textContent({ timeout: 15000 });
      await option.click({ force: true, timeout: 15000 });
      await menu.first().waitFor({ state: 'hidden', timeout: 5000 });
      logger.success(`Phone number selected: ${phoneText?.trim()}`);
    } else {
      // WHY: Deal flow — phone auto-populated as disabled text input
      const autoPhone = modal.locator('[id="1_21_input_callLogPhoneNumber"]');
      const phoneValue = await autoPhone.inputValue().catch(() => '');
      logger.info(`Phone auto-populated (Deal flow): ${phoneValue}`);
    }
  }

  async fillCallSummary(summary: string): Promise<void> {
    logger.info('Filling call summary');
    await this.callSummaryTextarea().waitFor({ state: 'visible', timeout: 10000 });
    await this.callSummaryTextarea().fill(summary);
    logger.success('Call summary filled');
  }

  async uploadRecording(filePath: string): Promise<void> {
    logger.info(`Uploading recording: ${filePath}`);
    // WHY: setInputFiles works directly on file input even with aria-hidden
    await this.recordingFileInput().setInputFiles(filePath);
    // B6: the app shows the chosen file name in the display input once it has processed the file
    await this.withSessionExpiryRecovery(() =>
      expect(this.recordingFileDisplay(), 'Recording file name should appear in the display field').not.toHaveValue('', {
        timeout: config.timeouts.expect,
      })
    );
    const displayValue = await this.recordingFileDisplay().inputValue().catch(() => '');
    logger.success(`Recording uploaded: "${displayValue}"`);
  }

  async fillNoteDuringCreate(noteText: string): Promise<void> {
    logger.info(`Adding note during create: "${noteText}"`);
    // WHY: Click the Notes tab first — notes are on a separate tab in the create form
    const notesTab = this.page.locator('#callLogModal .nav-link').filter({ hasText: 'Notes' });
    await notesTab.waitFor({ state: 'visible', timeout: 10000 });
    await notesTab.click({ force: true });
    // WHY: Click textarea.notes-textarea first to initialize CKEditor
    // Observer confirmed: clicking textarea triggers CKEditor componentDidMount
    const notesTextarea = this.page.locator('#callLogModal [id="3"] textarea.notes-textarea');
    await notesTextarea.waitFor({ state: 'attached', timeout: 10000 });
    await notesTextarea.click({ force: true });
    // WHY: Type into .ck-editor__editable — CKEditor contenteditable div fires input events
    const ckEditable = this.page.locator('#callLogModal [id="3"] .ck-editor__editable');
    await ckEditable.waitFor({ state: 'visible', timeout: 10000 });
    await ckEditable.click({ force: true });
    // B6: typing goes to the focused element, so focus is the signal (not a pause)
    await this.withSessionExpiryRecovery(() =>
      expect(ckEditable, 'Note editor should be focused before typing').toBeFocused({ timeout: config.timeouts.expect })
    );
    await this.typeIntoFocusedField(noteText, 'note editor', { delay: 30 });
    // WHY: Wait for Add button to become enabled after typing
    // Scope to modal [id="3"] section to avoid hitting wrong Add button
    await this.page.waitForFunction(() => {
      const modal = document.querySelector('#callLogModal');
      const btn = modal?.querySelector('[id="3"] button.btn.mr2.btn-primary.d-block.my-2') as HTMLButtonElement;
      return btn && !btn.disabled;
    }, { timeout: 5000 }).catch(() => logger.warn('Add button still disabled — clicking anyway'));
    const addBtn = this.page.locator('#callLogModal [id="3"] button.btn.mr2.btn-primary.d-block.my-2');
    await addBtn.scrollIntoViewIfNeeded();
    // B6: Add sends no request here; the form's local list gains one note row (div.note-text-container,
    // text inside an iframe) once the note is added
    const noteRows = this.page.locator('#callLogModal [id="3"] .note-text-container');
    const notesBefore = await noteRows.count();
    await addBtn.click({ force: true });
    await this.withSessionExpiryRecovery(() =>
      expect(noteRows, 'The note should appear in the form list after Add').toHaveCount(notesBefore + 1, {
        timeout: config.timeouts.expect,
      })
    );
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(
          () =>
            noteRows
              .nth(notesBefore)
              .locator('iframe')
              .evaluate((el: HTMLIFrameElement) => el.contentDocument?.body?.textContent?.trim() ?? ''),
          { message: 'The added note row should show its text', timeout: config.timeouts.expect }
        )
        .toContain(noteText)
    );
    logger.success(`Note added during create: "${noteText}"`);
  }

  // WHY: Full form fill — handles all entity flows and all outcome flows
  async fillCreateForm(
    data: CallLogData,
    selectedEntityName?: string,
    includeNoteDuringCreate = false,
    // WHY: Pre-created owned entity for the secondary field (Associated Contact on
    // Deal flow, Associated Deal on Contact flow). When omitted, falls back to the
    // existing searchAndSelectEntity() random-pick behavior — kept optional so
    // callers that don't need this (e.g. admin-only UI tests) are unaffected.
    selectedSecondaryEntityName?: string,
    // WHY: Disposition/Overall Sentiment/Customer Emotion have no representation
    // in CallLogData at all — they were always randomly filled from the live
    // dropdown regardless of caller intent. A genuinely-minimal call log (for the
    // Hide-Empty-Fields investigation) needs these left untouched — mirrors
    // fillAndSaveCallLogFromPanel()'s identical parameter.
    skipOptionalFields = false
  ): Promise<{ entityName: string; selectedPhone: string; associatedDealName: string | null }> {
    logger.info(`Filling create form — entity: ${data.entityType}, outcome: ${data.outcome}`);

    // Step 1: Entity Type
    await this.fillEntityType(data.entityType);

    // Step 2: Associated Entity
    const entityName = selectedEntityName
      ? (await this.searchAndSelectEntity(this.associatedEntityInput(), data.entityType, selectedEntityName))
      : (await this.searchAndSelectEntity(this.associatedEntityInput(), data.entityType));
// Step 3: Deal flow — Associated Contact (mandatory)
    if (data.entityType === 'Deal') {
      logger.info('Deal flow — filling Associated Contact');
      await this.searchAndSelectEntity(
        this.associatedContactForDealInput(),
        'Associated Contact (Deal flow)',
        selectedSecondaryEntityName
      );
    }

    // Step 4: Phone number (Lead/Contact flow — Deal auto-populates)
    let selectedPhone = '';
    if (data.entityType !== 'Deal') {
      await this.fillPhoneNumber();
      // WHY: Read phone value via JS to avoid aria-hidden blocking textContent()
      selectedPhone = await this.page.evaluate(() => {
        /* eslint-disable */
        const modal = (document as any).querySelector('#callLogModal');
        const input = modal?.querySelector('[id="1_21_input_phoneNumber"]');
        let el = input?.parentElement;
        while (el) {
          if ((el as any).className?.includes('is-invalid__value-container')) {
            const sv = (el as any).querySelector('[class*="singleValue"]');
            return sv?.textContent?.trim() ?? '';
          }
          el = (el as any).parentElement;
        }
        return '';
        /* eslint-enable */
      }).catch(() => '');
    } else {
      selectedPhone =
        (await this.phoneNumberDisabled().inputValue().catch(() => '')) ?? '';
    }

    // Step 4b: Contact flow — optional Associated Deal (after phone, per discovery doc)
    // WHY track the result (added 2026-07-22, alongside the ensureOwnedDealExists
    // contact-linkage fix): callers need to know whether a deal was actually
    // associated or genuinely skipped, so assertAssociatedDealOnDetail() can
    // verify the right thing instead of assuming a deal is always present.
    let associatedDealName: string | null = null;
    if (data.entityType === 'Contact' && data.includeAssociatedDeal) {
      logger.info('Contact flow — filling optional Associated Deal');
      const dealInput = this.page.locator('[id="associatedEntity"]');
      // WHY: Deal association is optional — contact may not have deals linked
      // Try to select a deal, skip silently if none available
      try {
        associatedDealName = await this.searchAndSelectEntity(
          dealInput,
          'Associated Deal (Contact flow)',
          selectedSecondaryEntityName
        );
      } catch {
        logger.warn('No associated deal available for this contact — skipping deal association');
      }
    }

    // Step 5: Call Type
    await this.fillCallType(data.callType);

    // Step 6: Outcome
    await this.fillOutcome(data.outcome);

    // Step 7: Duration (only when Connected)
    if (data.outcome === 'Connected' && data.duration) {
      await this.fillDuration(data.duration.value, data.duration.type);
    }

    // Step 8: Date
    await this.selectDateInPicker(data.date);

    // Step 9: Time
    await this.selectTimeInPicker(
      data.timeConfig.hour,
      data.timeConfig.minute,
      data.timeConfig.second,
      data.timeConfig.amPm
    );

    // Step 10: Disposition (random from live dropdown) — skipped for a
    // genuinely-minimal call log (skipOptionalFields)
    if (!skipOptionalFields) {
      await this.selectRandomFromReactSelect(this.dispositionControl(), 'Disposition');
    }

    // Step 10b: Recording upload (only when Connected and recording provided)
    // WHY: Recording field only enabled when outcome is Connected
    if (data.outcome === 'Connected' && data.recording) {
      await this.uploadRecording(data.recording);
    }
    // Step 11: Call Summary
    await this.fillCallSummary(data.callSummary);

    // Step 12/13: Overall Sentiment + Customer Emotion (random from live
    // dropdown) — skipped for a genuinely-minimal call log (skipOptionalFields)
    if (!skipOptionalFields) {
      await this.selectRandomFromReactSelect(this.sentimentControl(), 'Overall Sentiment');
      await this.selectRandomFromMultiReactSelect(
        this.customerEmotionControl(),
        'Customer Emotion',
        Math.random() > 0.5 ? 1 : 2
      );
    }

    // Step 14: Notes during create (optional)
    if (includeNoteDuringCreate) {
      await this.fillNoteDuringCreate(data.notes);
    }

    // Step 15: Custom fields
    await this.fillCallLogCustomFields(data.customFields);

    logger.success('Create form filled');
    return { entityName, selectedPhone, associatedDealName };
  }

  // WHY 'plain' passed explicitly on every call: Call Log's custom-field ids
  // use the shorter `_input_cf<Name>` suffix, not the `_input_
  // customFieldValues.cf<Name>` suffix parent entities use — confirmed live
  // 2026-07-31, matching docs/PATTERNS.md's documented finding that Meetings
  // and Call Logs share this convention. Mirrors
  // MeetingsPage.fillMeetingCustomFields()'s identical structure.
  private async fillCallLogCustomFields(cf: CallLogCustomFieldData): Promise<void> {
    await this.fillTextLikeCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field',
      'plain'
    );
    await this.fillTextLikeCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text',
      'plain'
    );
    await this.fillTextLikeCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number',
      'plain'
    );
    await this.fillTextLikeCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field',
      'plain'
    );
    await this.setCheckboxCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox,
      'Checkbox',
      'plain'
    );
    await this.selectDateCustomField(CALL_LOG_CUSTOM_FIELD_NAMES.date, cf.date, 'Date', 'plain');
    await this.selectDateTimeCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.dateTimePicker,
      cf.dateTimePicker,
      'Date Time Picker',
      'plain'
    );
    // WHY mutate `cf.pickList` in place — same reasoning as Meeting/Deal's
    // identical field: the option is read live from the DOM, never
    // hardcoded, so the caller's own data object needs the actually-selected
    // value written back into it for later detail-page verification.
    const pickedValue = await this.selectPicklistCustomField(
      CALL_LOG_CUSTOM_FIELD_NAMES.pickList,
      'Pick List',
      'plain'
    );
    if (pickedValue !== null) cf.pickList = pickedValue;
  }

  // WHY: mirrors DealsPage/MeetingsPage's skipIfCustomFieldsAbsent() — a
  // whole-test-level skip, called once right after the create/edit form is
  // open, so an environment without these fields (Stage, as of 2026-07-31)
  // skips cleanly with a clear reason instead of failing deep inside a
  // fill/assert call.
  async skipIfCustomFieldsAbsent(): Promise<void> {
    await this.skipDedicatedCustomFieldTestIfAbsent(
      Object.values(CALL_LOG_CUSTOM_FIELD_NAMES),
      'Call Log',
      'plain'
    );
  }

  // WHY: mirrors MeetingsPage's assertMeetingCustomFieldsOnDetail() — only
  // this module's dedicated custom-field tests call this, always on an
  // environment already confirmed (via skipIfCustomFieldsAbsent()) to have
  // these fields, so it throws (does not skip) on a missing field. The
  // "Other Details" tab click is required first — confirmed live (2026-07-31)
  // the Call Log detail page is tabbed (5 tabs: Basic Info, Sentiment
  // Information, Campaign Information, Other Details, Internals), same
  // shape as Meeting's own tabbed detail page, and the custom-field
  // containers only exist in the DOM once "Other Details" is the active tab.
  async assertCallLogCustomFieldsOnDetail(cf: CallLogCustomFieldData): Promise<void> {
    logger.info('Asserting all 8 custom field values on call log detail page');
    const tab = this.page.locator('a.nav-item.nav-link, a.nav-link').filter({ hasText: 'Other Details' });
    await this.withSessionExpiryRecovery(() =>
      expect(
        tab,
        '"Other Details" tab did not appear on the call log detail page — custom field verification cannot proceed'
      ).toBeVisible({ timeout: config.timeouts.navigation })
    );
    await this.click(tab, 'Other Details tab');
    // B6: the custom-field containers exist once this tab is the active one
    await this.withSessionExpiryRecovery(() =>
      expect(tab, '"Other Details" tab should be active after the click').toHaveClass(/active/, {
        timeout: config.timeouts.expect,
      })
    );

    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field'
    );
    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text'
    );
    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number'
    );
    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field'
    );
    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox ? 'Yes' : 'No',
      'Checkbox'
    );
    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.date,
      this.formatCustomFieldDetailDate(cf.date),
      'Date'
    );
    await this.assertCustomFieldOnDetail(
      CALL_LOG_CUSTOM_FIELD_NAMES.dateTimePicker,
      this.formatCustomFieldDetailDateTime(cf.dateTimePicker),
      'Date Time Picker'
    );
    if (cf.pickList) {
      await this.assertCustomFieldOnDetail(
        CALL_LOG_CUSTOM_FIELD_NAMES.pickList,
        cf.pickList,
        'Pick List'
      );
    }
    logger.success('All 8 custom field values verified on call log detail page');
  }

  async saveCallLog(): Promise<number | null> {
    logger.info('Saving call log');
    // B6 (ADR 0014, ADR 0017 amended): ONE attempt. This used to retry up to 3 times on a message that looked
    // like a permission refusal ("necessary permission"). That is a definitive answer, not a transport error,
    // 429 or 5xx, so it fails at once with the app's own message. A flow that changed access right before this
    // save (a share, a reassign) must wait for it to apply BEFORE opening the form:
    // waitForRecordAction() in src/utils/recordActionsApi.ts polls the record's own rights as the acting user.
    // WHY: Register toast capture BEFORE clicking save — toast appears immediately after save
    const idPromise = this.captureIdFromToast();
    // ADR 0016 (B3, plan section 11 #9): also arm the create request itself before the click, so a
    // missing toast is explained by the request's own answer (status/body, or no answer) and the
    // response body can supply the id when the toast is late.
    const armedAt = Date.now();
    const createSettled = this.armResponseWaitWithRecovery(
      (res: Response) =>
        /^\/v1\/call-logs\/?$/.test(new URL(res.url()).pathname) && res.request().method() === 'POST',
      'saveCallLog (call log create POST)',
      config.timeouts.navigation
    ).then(
      (response) => ({ response, error: null as unknown }),
      (error: unknown) => ({ response: null, error })
    );
    await this.saveButton().scrollIntoViewIfNeeded();
    await this.click(this.saveButton(), 'Save button');
    await this.assertNoFormErrors('call log create form');
    let callLogId = await idPromise;
    if (!callLogId) {
      const created = await createSettled;
      if (created.response) {
        const body = (await created.response.json().catch(() => null)) as { id?: number; data?: { id?: number } } | null;
        callLogId = created.response.ok() ? (body?.id ?? body?.data?.id ?? null) : null;
        if (!callLogId) {
          logger.warn(`Call log id not captured: ${await this.describeMatchedResponse(created.response)}`);
        }
      } else {
        logger.warn(`Call log id not captured: ${this.describeMissedResponse(created.error, Date.now() - armedAt)}`);
      }
    }
    logger.success(`Call log saved (ID: ${callLogId})`);
    return callLogId;
  }

  // ──────────────────────────────────────────────────────────
  // Search & Open
  // ──────────────────────────────────────────────────────────

  async searchByPhoneNumber(phoneNumber: string): Promise<void> {
    // WHY: phoneNumber may contain " Primary" or " Secondary" suffix from React Select
    // Extract only the numeric part (e.g. "+918559129847  Primary" → "+918559129847")
    const cleanPhone = phoneNumber.trim().split(/\s+/)[0];
    logger.info(`Searching by phone number: ${cleanPhone}`);
    await this.performSearch(cleanPhone);
  }

  async searchByEntityName(entityName: string): Promise<void> {
    logger.info(`Searching by entity name: ${entityName}`);
    await this.performSearch(entityName);
  }

  async openCallLogFromList(callLogId: number): Promise<void> {
    logger.info(`Opening call log ID: ${callLogId} from list`);
    const item = this.callLogListItemById(callLogId);
    const visible = await item.isVisible().catch(() => false);
    if (visible) {
      await item.click();
      // B6: the detail panel heading is what shows the call log opened
      await this.detailEntityHeading().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
      logger.success(`Call log ${callLogId} opened from list`);
    } else {
      logger.warn(`Call log ${callLogId} not visible — navigating directly`);
      await this.goToCallLogById(callLogId);
    }
  }

  // ──────────────────────────────────────────────────────────
  // Edit Actions
  // ──────────────────────────────────────────────────────────

  async clickEditButton(): Promise<void> {
    logger.info('Clicking Edit button on detail panel');
    try {
      await this.detailEditButton().waitFor({ state: 'visible', timeout: 10000 });
    } catch (error) {
      // WHY the reload-and-retry (2026-08-09, hardened based on review after
      // a real live staging failure under confirmed --workers=2 concurrent
      // load — call-logs.rbac "update all editable fields" test; root cause
      // NOT independently confirmed — two occurrences produced two different
      // proximate symptoms, a real app-side PAGEERROR once and a plain
      // timeout once, consistent with general concurrent-load degradation
      // rather than one cleanly-identified mechanism): defensive hardening by
      // analogy to LeadsPage/ContactsPage/CompaniesPage's
      // assertRightPanelIconVisible(), the same shape already proven for a
      // permission-gated element that can render later than the rest of the
      // page under load, where a plain longer wait can't help if the
      // underlying render pass was already stale. A reload forces a fresh
      // mount instead of blindly extending the timeout.
      logger.warn(
        `Edit button not visible within 10000ms — reloading and retrying once: ${String(error)}`
      );
      await this.reloadPage();
      await this.detailEntityHeading().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
      await this.detailEditButton().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    }
    await this.click(this.detailEditButton(), 'Edit button');
    // WHY: Edit form reuses same form as create — wait for call type to be visible
    await this.callTypeControl().waitFor({ state: 'visible', timeout: 15000 });
    logger.success('Edit form opened');
  }

  // WHY the optional updateCustomFields param (2026-07-31, defaults to
  // false — zero behavior change for every existing caller): `data` here is
  // a full, non-partial `CallLogData`, so `data.customFields` is always
  // populated (the type is mandatory) — unlike Quotation's `Partial<...>`
  // edit-changes shape, there's no way to tell "caller didn't specify
  // customFields" from the data alone. Without this flag, every existing
  // update test would silently start mutating custom fields too, changing
  // scope beyond what those tests actually assert. Only a dedicated
  // custom-field update test passes `true`.
  // WHY skipOptionalFields (2026-09-08, Hide-Empty-Fields work): Disposition/
  // Overall Sentiment/Customer Emotion previously had no edit-form
  // representation that could leave them genuinely alone — Sentiment/
  // Emotion were unconditionally re-randomized on every edit call (same
  // always-random class as the create-form gap fixed earlier on this same
  // page object), and Disposition wasn't editable here at all. Adding
  // Disposition support and gating all 3 behind this flag lets a caller set
  // ONLY Disposition (auto-reveal-on-edit test) while proving Sentiment/
  // Emotion staying untouched keeps Sentiment Information genuinely
  // collapsed — the per-tab-independence check this feature's tests need.
  async fillEditForm(
    data: CallLogData,
    updateCustomFields = false,
    skipOptionalFields = false
  ): Promise<void> {
    logger.info('Filling edit form');
    // WHY: Only editable fields — Type, Outcome, Date, Time, Summary, Disposition, Sentiment, Emotion
    await this.fillCallType(data.callType);
    await this.fillOutcome(data.outcome);
    if (data.outcome === 'Connected' && data.duration) {
      await this.fillDuration(data.duration.value, data.duration.type);
    }
    await this.selectDateInPicker(data.date);
    await this.selectTimeInPicker(
      data.timeConfig.hour,
      data.timeConfig.minute,
      data.timeConfig.second,
      data.timeConfig.amPm
    );
    await this.fillCallSummary(data.callSummary);
    if (!skipOptionalFields) {
      await this.selectRandomFromReactSelect(this.dispositionControl(), 'Disposition');
      await this.selectRandomFromReactSelect(this.sentimentControl(), 'Overall Sentiment');
      await this.selectRandomFromMultiReactSelect(
        this.customerEmotionControl(),
        'Customer Emotion',
        Math.random() > 0.5 ? 1 : 2
      );
    }
    if (updateCustomFields) {
      // WHY the "Other Details" tab click here, NOT in fillCallLogCustomFields()
      // itself: confirmed live (2026-07-31) the EDIT form (unlike create) is
      // also tabbed, and custom-field inputs only exist in the DOM once
      // "Other Details" is active — the CREATE form renders every section
      // inline, so fillCallLogCustomFields() itself must stay tab-agnostic
      // for that context to keep working unchanged.
      const otherDetailsTab = this.page
        .locator('a.nav-item.nav-link, a.nav-link')
        .filter({ hasText: 'Other Details' });
      if ((await otherDetailsTab.count()) > 0) {
        await this.click(otherDetailsTab.first(), 'Other Details tab (edit form)', true);
        // B6: not the tab's `active` class: the edit modal renders every section inline and this list is a
        // scroll-spy (rbac:703 screenshot: Other Details visible, no link active). The next step needs the
        // custom-field inputs; the fill helper skips a field that is not there yet, so wait for them. A tenant
        // without custom fields falls through after the bound, as the helper's own presence check allows.
        await this.page
          .locator('#callLogModal [id*="_input_cf"]')
          .first()
          .waitFor({ state: 'attached', timeout: 5000 })
          .catch(() => logger.warn('No custom-field inputs found after the Other Details click'));
      }
      await this.fillCallLogCustomFields(data.customFields);
    }
    logger.success('Edit form filled');
  }

  async saveEditedCallLog(): Promise<void> {
    logger.info('Saving edited call log');
    await this.saveButton().scrollIntoViewIfNeeded();
    // WHY wait for the save response (main run 39534804354, call-logs.rbac:174):
    // the trace of the failed attempt shows the save request carried
    // outcome=busy but had no response yet when the test failed ~2 s later —
    // assertNoFormErrors() only waits a fixed 1.5 s and the heading below is
    // already visible under the edit modal, so this method returned while the
    // PUT was still in flight. The real request, from the sandbox trace
    // (run 39561566335), is `PUT /v1/call-logs/<id>/` WITH a trailing slash;
    // an earlier pattern that ended at the digits never matched it.
    const saveResponse = this.armResponseWaitWithRecovery(
      (res: Response) =>
        /\/v1\/call-logs\/\d+\/?(?:\?.*)?$/.test(res.url()) && res.request().method() === 'PUT',
      'saveEditedCallLog: call log save (PUT /v1/call-logs/{id}/)',
      20000
    );
    await this.click(this.saveButton(), 'Save button');
    const response = await saveResponse;
    if (!response.ok()) {
      const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
      throw new Error(
        `Backend rejected the save: PUT /v1/call-logs/{id}/ -> ${response.status()} ${String(body?.code ?? 'no-code')}`
      );
    }
    await this.assertNoFormErrors('call log edit form', response);
    await this.detailEntityHeading().waitFor({ state: 'visible', timeout: 15000 });
    logger.success('Call log updated');
  }

  // ──────────────────────────────────────────────────────────
  // Notes — Detail Panel
  // ──────────────────────────────────────────────────────────

  async addNoteFromDetailPanel(noteText: string): Promise<void> {
    logger.info(`Adding note from detail panel: "${noteText}"`);
    // WHY: Detail panel uses plain textarea.notes-textarea
    // Use click + keyboard.type() to simulate real keystrokes — React detects these
    const textarea = this.page.locator('textarea.notes-textarea').first();
    await textarea.waitFor({ state: 'attached', timeout: 15000 });
    await textarea.scrollIntoViewIfNeeded();
    // WHY: Click textarea first to initialize CKEditor — same pattern as create form
    await textarea.click({ force: true });
    // WHY: Type into .ck-editor__editable — CKEditor contenteditable div
    const ckEditable = this.page.locator('.call-details .ck-editor__editable').first();
    await ckEditable.waitFor({ state: 'visible', timeout: 10000 });
    await ckEditable.click({ force: true });
    // B6: typing goes to the focused element, so focus is the signal (not a pause)
    await this.withSessionExpiryRecovery(() =>
      expect(ckEditable, 'Note editor should be focused before typing').toBeFocused({ timeout: config.timeouts.expect })
    );
    await this.typeIntoFocusedField(noteText, 'note editor', { delay: 30 });
    // WHY: Wait for Add button to become enabled
    await this.page.waitForFunction(() => {
      const btn = document.querySelector('.call-details button.btn.mr2.btn-primary.d-block.my-2');
      return btn && !(btn as HTMLButtonElement).disabled;
    }, { timeout: 5000 }).catch(() => logger.warn('Detail Add button still disabled'));
    const addBtn = this.page.locator('.call-details button.btn.mr2.btn-primary.d-block.my-2').first();
    await addBtn.scrollIntoViewIfNeeded();
    // B6: the app's own answer to Add is POST /v1/call-logs/{id}/notes (201 in the traced run)
    await this.saveAndAwait(() => addBtn.click({ force: true }), {
      method: 'POST',
      urlRe: /^\/v1\/call-logs\/\d+\/notes\/?$/,
      description: 'Call log note add (POST /v1/call-logs/{id}/notes)',
    });
    logger.success(`Note added from detail panel: "${noteText}"`);
  }

  async assertRecordingOnDetail(expectedFileName: string): Promise<void> {
    logger.info(`Asserting recording on detail: "${expectedFileName}"`);
    // WHY: Recording filename appears in .recording-card .card-header div after save
    const card = this.recordingCard();
    await card.waitFor({ state: 'visible', timeout: 15000 });
    const text = await card.textContent() ?? '';
    if (!text.includes(expectedFileName)) {
      throw new Error(`Recording "${expectedFileName}" not found in recording card — got: "${text}"`);
    }
    logger.success(`Recording confirmed on detail: "${text.trim()}"`);
  }

  async assertNoteVisible(expectedText: string): Promise<void> {
    logger.info(`Asserting note visible: "${expectedText}"`);
    // QA 2026-12-07 (the notes redesign): the call log's notes are a collapsed accordion ("View Call Notes"): its toggle
    // (`.notes-accordion__toggle`, `aria-expanded`) replaces the old `.view-call-notes-cta` row, the refresh control is
    // `.notes-accordion__refresh` (shown once expanded). The list is unchanged: GET /v1/call-logs/{id}/notes, items in
    // `.note-text-container iframe`.
    // B6: the toggle is what shows the detail panel has loaded its notes section
    const toggle = this.page.locator('.notes-accordion__toggle').first();
    await toggle.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    const notesListUrl = (res: Response): boolean =>
      /^\/v1\/call-logs\/\d+\/notes\/?$/.test(new URL(res.url()).pathname) && res.request().method() === 'GET';
    // WHY: Expand only if not already expanded (aria-expanded is the accordion's own state)
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      // the expand loads the notes (GET /v1/call-logs/{id}/notes); armed before the click
      const expanded = this.armResponseWaitWithRecovery(notesListUrl, 'assertNoteVisible: notes GET after expand', 15000);
      expanded.catch(() => undefined);
      await toggle.scrollIntoViewIfNeeded();
      await toggle.click();
      await expanded;
    }
    // WHY: Click refresh to load latest notes; the refresh answers with the same notes GET
    const refreshBtn = this.page.locator('.notes-accordion__refresh');
    const refreshVisible = await refreshBtn.isVisible().catch(() => false);
    if (refreshVisible) {
      const refreshed = this.armResponseWaitWithRecovery(notesListUrl, 'assertNoteVisible: notes GET after refresh', 15000);
      refreshed.catch(() => undefined);
      await refreshBtn.click();
      await refreshed;
    }
    // WHY: div.note-content is a real wrapper (confirmed live), but the actual
    // note body renders inside a CKEditor srcdoc <iframe> nested within it —
    // .note-content's own textContent only ever contains the surrounding
    // author/timestamp/delete-menu markup, never the iframe's document content,
    // since textContent cannot cross into an iframe's own document. Checking
    // .note-content directly can therefore never find the real note text —
    // read the iframe content directly instead.
    const noteIframes = this.page.locator('.note-text-container iframe');
    await noteIframes.first().waitFor({ state: 'visible', timeout: 15000 });
    // B6: the note text is in the iframe document once that document has loaded
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(
          () =>
            noteIframes
              .first()
              .evaluate((el: HTMLIFrameElement) => el.contentDocument?.body?.textContent?.trim() ?? '')
              .then((text) => text.length),
          { message: 'Note iframe should have loaded its text', timeout: config.timeouts.expect }
        )
        .toBeGreaterThan(0)
    );
    const iframeCount = await noteIframes.count();
    let found = false;
    for (let i = 0; i < iframeCount; i++) {
      const iframeText = await noteIframes.nth(i).evaluate((el: HTMLIFrameElement) => {
        return el.contentDocument?.body?.textContent?.trim() ?? '';
      });
      logger.info(`Note ${i} text: "${iframeText.substring(0, 80)}"`);
      if (iframeText.includes(expectedText)) {
        found = true;
        logger.success(`Note confirmed: "${iframeText.substring(0, 80)}"`);
        break;
      }
    }
    if (!found) throw new Error(`Note "${expectedText}" not found in note list`);
  }

  // ──────────────────────────────────────────────────────────
  // Assertions
  // ──────────────────────────────────────────────────────────

  async assertOnCallLogsListPage(): Promise<void> {
    await this.assertUrl(/\/sales\/calls\/list/);
    // WHY: callLogList() (ul.list-group.list-group-flush) only renders when there
    // ARE call logs in the list — for a fresh restricted user (or any user) with
    // zero call logs, that element never appears, and asserting on it directly
    // cannot distinguish "genuinely empty" from "still loading" from "broken" —
    // it just times out after 60s with a useless "element not found" error.
    // logACallButton() is part of the page header/toolbar and is always present
    // regardless of list content, making it a reliable "page loaded" signal.
    await this.withSessionExpiryRecovery(() =>
      expect(this.logACallButton()).toBeVisible({ timeout: config.timeouts.navigation })
    );
    logger.success('Confirmed on Call Logs list page');
  }

  async assertCallLogInList(callLogId: number): Promise<void> {
    logger.info(`Asserting call log ID ${callLogId} in list`);
    const found = await this.retryFindCallLog(callLogId);
    expect(found).toBeTruthy();
    logger.success(`Call log ID ${callLogId} confirmed in list`);
  }

  /** The row menu of one listed call log must hold exactly these items, in this order (shared helper in BasePage). */
  async assertRowMenu(callLogId: number, expected: string[]): Promise<void> {
    await this.assertRowMenuExact(this.callLogListItemById(callLogId), this.callLogRowMenuToggle(callLogId), expected, `Call log row #${callLogId}`);
  }

  // Staging 2026-12-08: the detail panel's More menu holds only Delete; it opens #confirmModal ("Delete Call / Are you sure you
  // want to delete this call?", Cancel / Delete) and answers DELETE /v1/call-logs/<id> 200, with no toast.
  async deleteCallLog(callLogId: number): Promise<void> {
    logger.info(`Deleting call log ${callLogId} from its detail panel`);
    await this.click(this.detailMoreButton(), 'detail More menu');
    await this.click(this.page.locator('.dropdown-menu.show .dropdown-item', { hasText: 'Delete' }), 'Delete in the More menu');
    await this.withSessionExpiryRecovery(() =>
      expect(this.deleteConfirmModal(), 'The delete confirmation').toContainText('Are you sure you want to delete this call?', {
        timeout: config.timeouts.expect,
      })
    );
    await this.saveAndAwait(
      () => this.click(this.deleteConfirmModal().locator('button').filter({ hasText: /^\s*Delete\s*$/ }), 'confirm call log delete'),
      {
        method: 'DELETE',
        urlRe: new RegExp(`^/v1/call-logs/${callLogId}/?$`),
        description: `Call log delete (DELETE /v1/call-logs/${callLogId})`,
      }
    );
    logger.success(`Call log ${callLogId} deleted`);
  }

  async assertCallLogNotInList(callLogId: number): Promise<void> {
    logger.info(`Asserting call log ID ${callLogId} NOT accessible`);
    // B6: positive control first: the page has its data (list search answered, skeleton gone) before the
    // absence of the detail panel means anything
    await this.navigateAndAwaitCallLogsData(`${config.appUrl}/sales/calls/list?id=${callLogId}`);
    const detailVisible = await this.detailEntityHeading().isVisible().catch(() => false);
    if (detailVisible) {
      throw new Error(`Call log ID ${callLogId} should NOT be visible but detail panel is shown`);
    }
    logger.success(`Call log ID ${callLogId} correctly not accessible`);
  }

  async assertDetailEntityHeadingContains(entityName: string): Promise<void> {
    logger.info(`Asserting detail heading contains: "${entityName}"`);
    await this.detailEntityHeading().waitFor({ state: 'visible', timeout: 15000 });
    const text = await this.detailEntityHeading().textContent();
    if (entityName && !text?.includes(entityName)) {
      throw new Error(`Detail heading "${text}" does not contain "${entityName}"`);
    }
    logger.success(`Detail heading confirmed: "${text}"`);
  }

  // WHY (added 2026-07-22, closing a real test-coverage gap found in CL4/CL22 —
  // both claimed to "verify both entity associations on detail panel" but never
  // actually asserted the deal): confirmed live via DOM investigation (temp spec,
  // deleted after use) that a successfully-associated deal renders as
  // `<div class="link-primary">{dealName}</div>` on the call log detail panel.
  // Takes the associatedDealName returned by createCallLog()/fillCreateForm() —
  // null there means the association was genuinely skipped (no linked deal
  // found, e.g. a contact truly has no deals), NOT a failure. This method must
  // never turn that legitimate case into a false assertion failure — if
  // expectedDealName is null, it logs and returns without asserting presence.
  async assertAssociatedDealOnDetail(expectedDealName: string | null): Promise<void> {
    if (!expectedDealName) {
      logger.info(
        'No associated deal was selected during create (genuinely unavailable) — skipping ' +
          'associated-deal detail assertion'
      );
      return;
    }
    logger.info(`Asserting associated deal on detail: "${expectedDealName}"`);
    const dealLink = this.page.locator('div.link-primary').filter({ hasText: expectedDealName }).first();
    await expect(
      dealLink,
      `Expected associated deal "${expectedDealName}" to be visible on the call log detail panel`
    ).toBeVisible({ timeout: 15000 });
    logger.success(`Associated deal confirmed on detail: "${expectedDealName}"`);
  }

  async assertOutcomeOnDetail(expectedOutcome: string): Promise<void> {
    logger.info(`Asserting outcome on detail: ${expectedOutcome}`);
    // WHY a retrying assertion, not a one-shot textContent() read (main run
    // 39534804354, call-logs.rbac:174): after an edit the app refetches the
    // detail (GET /v1/call-logs/{id}?relatedToType=…) about 1 s after the save
    // starts, so the label can still show the pre-save value for a moment. A
    // value that never arrives still fails, with the text the label showed.
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.detailOutcomeLabel(),
        `Expected the call log detail outcome to contain "${expectedOutcome}"`
      ).toContainText(expectedOutcome, { timeout: 10000 })
    );
    logger.success(`Outcome confirmed: ${expectedOutcome}`);
  }

  async assertOwnerVisible(): Promise<void> {
    logger.info('Asserting Owner field visible on detail');
    await this.ownerField().waitFor({ state: 'visible', timeout: 10000 });
    const ownerText = await this.ownerField().textContent();
    if (!ownerText || ownerText.trim() === '') {
      throw new Error('Owner field is visible but has no text content');
    }
    logger.success(`Owner field confirmed: "${ownerText.trim()}"`);
  }

  async assertEditButtonVisible(): Promise<void> {
    logger.info('Asserting Edit button visible');
    await this.withSessionExpiryRecovery(() =>
      expect(this.detailEditButton()).toBeVisible({ timeout: 10000 })
    );
    logger.success('Edit button confirmed visible');
  }

  async assertEditButtonNotVisible(): Promise<void> {
    logger.info('Asserting Edit button NOT visible');
    await this.withSessionExpiryRecovery(() =>
      expect(this.detailEditButton()).toBeHidden({ timeout: 5000 })
    );
    logger.success('Edit button correctly absent');
  }

  async assertPhoneFieldDisabled(): Promise<void> {
    logger.info('Asserting phone field is disabled (Deal flow)');
    const disabledPhone = this.phoneNumberDisabled();
    await disabledPhone.waitFor({ state: 'visible', timeout: 10000 });
    const isDisabled = await disabledPhone.isDisabled();
    if (!isDisabled) {
      const parentDisabled = await this.page
        .locator('.is-invalid--is-disabled')
        .isVisible()
        .catch(() => false);
      if (!parentDisabled) {
        throw new Error('Phone field should be disabled for Deal flow but is not');
      }
    }
    logger.success('Phone field confirmed disabled for Deal flow');
  }

  // B6: the Duration control's disabled class follows the outcome selection; read it (aria-hidden blocks
  // container.evaluate(), so page.evaluate) and poll until it is the expected state.
  private async isDurationControlDisabled(whenMissing: boolean): Promise<boolean> {
    return this.page.evaluate((missing: boolean) => {
      const modal = document.querySelector('#callLogModal');
      const input = modal?.querySelector('[id="1_42_input_duration"]');
      let el = input?.parentElement;
      while (el) {
        if ((el as HTMLElement).className?.includes('is-invalid__control')) {
          return (el as HTMLElement).className.includes('is-invalid__control--is-disabled');
        }
        el = el.parentElement;
      }
      return missing;
    }, whenMissing);
  }

  async assertDurationEnabled(): Promise<void> {
    logger.info('Asserting Duration field is enabled (Connected outcome)');
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(() => this.isDurationControlDisabled(false), {
          message: 'Duration should be ENABLED for Connected outcome',
          timeout: config.timeouts.expect,
        })
        .toBe(false)
    );
    logger.success('Duration field confirmed enabled');
  }

  async assertDurationDisabled(): Promise<void> {
    logger.info('Asserting Duration field is disabled (non-Connected outcome)');
    await this.withSessionExpiryRecovery(() =>
      expect
        .poll(() => this.isDurationControlDisabled(true), {
          message: 'Duration should be DISABLED for non-Connected outcome',
          timeout: config.timeouts.expect,
        })
        .toBe(true)
    );
    logger.success('Duration field confirmed disabled');
  }

  // sandbox 44464192762, call-logs.rbac:247: the search POST was answered but the list stayed empty for 15 s (a new
  // call log can trail the search index), and the single 15 s check had no second search. Same shape as
  // Leads/Companies retryFind*: search again, count-bounded, each attempt ending in its own 15 s wait.
  async assertSearchResultContains(phoneOrName: string): Promise<void> {
    logger.info(`Asserting search result contains: "${phoneOrName}"`);
    const searchText = this.lastSearchText;
    const { retries } = this.retryConfig;
    try {
      await this.withSessionExpiryRecovery(() =>
        this.retryAttempts(searchText ? retries : 1, `Call log search "${phoneOrName}"`, async (attempt) => {
          if (attempt > 1 && searchText) await this.performSearch(searchText);
          await expect(this.callLogListItem().first()).toBeVisible({ timeout: 15000 });
        })
      );
    } catch (error) {
      throw new Error(`${String(error)} (the last search POST /v1/call-logs/search answered with ${this.lastSearchRowCount ?? 'an unreadable number of'} row(s))`);
    }
    const count = await this.callLogListItem().count();
    logger.success(`Search returned ${count} results for: "${phoneOrName}"`);
  }

  async assertToasterVisible(): Promise<void> {
    logger.info('Asserting success toaster visible');
    await this.successToaster().waitFor({ state: 'visible', timeout: 15000 });
    logger.success('Success toaster confirmed');
  }

  // ──────────────────────────────────────────────────────────
  // Cross-Module — Entity Productivity Section
  // ──────────────────────────────────────────────────────────

  async navigateToEntityViaDetailLink(): Promise<string> {
    logger.info('Navigating to entity via detail heading link');
    await this.detailEntityHeading().waitFor({ state: 'visible', timeout: 10000 });
    const entityLink = this.detailEntityLink();
    await entityLink.waitFor({ state: 'visible', timeout: 10000 });
    // WHY: Link opens in new tab — register popup event before clicking
    const [newPage] = await Promise.all([
      this.page.context().waitForEvent('page'),
      entityLink.click(),
    ]);
    await newPage.waitForLoadState('domcontentloaded');
    const entityUrl = newPage.url();
    logger.success(`Entity page opened in new tab: ${entityUrl}`);
    // WHY: Switch context to new tab
    this.page = newPage;
    return entityUrl;
  }

  async openCallLogsProductivitySection(): Promise<void> {
    logger.info('Opening Call Logs productivity section on entity detail');
    const callLogsBtn = this.callLogsProductivityButton();
    // WHY: Use navigation timeout — prod loads slower than QA
    await callLogsBtn.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    await callLogsBtn.scrollIntoViewIfNeeded();
    await callLogsBtn.click();
    await this.productivityCallLogList().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    logger.success('Call Logs productivity section opened');
  }

  async assertCallLogInProductivitySection(
    expectedOutcome: string,
    loggedByName: string
  ): Promise<void> {
    logger.info(
      `Asserting call log in productivity section — outcome: ${expectedOutcome}, loggedBy: ${loggedByName}`
    );
    await this.productivityCallLogItem().first().waitFor({ state: 'visible', timeout: 15000 });
    const outcomeLabel = this.productivityOutcomeLabel();
    await outcomeLabel.waitFor({ state: 'visible', timeout: 10000 });
    const outcomeText = await outcomeLabel.textContent();
    if (!outcomeText?.includes(expectedOutcome)) {
      throw new Error(
        `Productivity section outcome "${outcomeText}" does not match "${expectedOutcome}"`
      );
    }
    logger.success(`Productivity outcome confirmed: ${outcomeText}`);
    const loggedByEl = this.productivityLoggedBy();
    await loggedByEl.waitFor({ state: 'visible', timeout: 10000 });
    const loggedByText = await loggedByEl.textContent();
    if (!loggedByText?.includes(loggedByName)) {
      throw new Error(`"Logged By: ${loggedByText}" does not contain "${loggedByName}"`);
    }
    logger.success(`Logged By confirmed: ${loggedByText}`);
  }

  async returnToCallLogsList(originalPage: Page): Promise<void> {
    logger.info('Returning to Call Logs list page');
    // WHY: Close new tab and restore original page context
    await this.page.close();
    this.page = originalPage;
    await this.goToCallLogsList();
    logger.success('Returned to Call Logs list page');
  }

  // ──────────────────────────────────────────────────────────
  // Workflow Wrappers
  // ──────────────────────────────────────────────────────────

  // WHY: Creates a fresh lead owned by the current user and returns its full name.
  // Used when entity dropdown only shows SHR/ADM leads (shared/admin-owned)
  // which may not have call log permission, causing HTTP 403.
  // Public since 2026-11-25 so the manual form-fill tests (CL8, CL9, CL10, CL11) can pre-create their lead instead of letting
  // fillCreateForm() pick a random existing one (two random leads had no phone: "No options" at Phone Number, KI-73). The lead
  // has a phone (generateLeadData) and a run-stamped last name, which the associated-entity search types, so it finds this lead only.
  async ensureOwnedLeadExists(): Promise<string> {
    logger.info('Creating owned lead for call log entity selection');
    const leadsPage = new LeadsPage(this.page);
    const leadData = generateLeadData({ lastName: `CLG${Date.now()}` });
    await leadsPage.goToLeadsList();
    await leadsPage.createLead(leadData);
    const fullName = `${leadData.firstName} ${leadData.lastName}`;
    logger.success(`Created owned lead: ${fullName}`);
    return fullName;
  }

  // WHY: Creates a fresh contact owned by the current user.
  // Contact dropdown may only show SHR/ADM contacts — restricted user cannot create
  // call logs against entities they don't own, causing HTTP 403 on save.
  // Public so createCallLog() can pre-create a contact for the Deal flow's mandatory
  // Associated Contact secondary field, and so RBAC tests (e.g. CL23) can pre-create
  // one directly when calling fillCreateForm() without going through createCallLog().
  async ensureOwnedContactExists(): Promise<string> {
    logger.info('Creating owned contact for call log entity selection');
    const contactsPage = new ContactsPage(this.page);
    // run-stamped first word: the Deal flow's Associated search and the deal's Associated Contact search type it
    // (sandbox 44683950030), so they find this record only, quickly
    const contactData = generateContactData({ firstName: `CLG${Date.now()}`, lastName: 'Contact' });
    await contactsPage.goToContactsList();
    await contactsPage.createContact(contactData);
    const fullName = `${contactData.firstName} ${contactData.lastName}`;
    logger.success(`Created owned contact: ${fullName}`);
    return fullName;
  }

  // WHY: Creates a fresh deal owned by the current user.
  // Deal dropdown may only show SHR/ADM deals — restricted user cannot create
  // call logs against deals they don't own, causing HTTP 403 on save.
  // Public so CL23 (which uses the manual form-fill path) can pre-create a deal
  // and pass its name as selectedEntityName to fillCreateForm.
  // WHY the optional associatedContactName (root-caused 2026-07-22, NOT a
  // timing/indexing-lag issue despite what CL4/CL22's "Associated Deal"
  // search retry warnings suggested): confirmed live via a deliberate
  // investigation (temp spec, deleted after use) that even a 15s wait + 5
  // search retries still found ZERO options in the Contact-flow's Associated
  // Deal dropdown — including the UNFILTERED base list, before typing
  // anything. Root cause: this deal was created with NO associatedContactName,
  // so DealsPage.fillDealForm() picks a RANDOM pre-existing contact (already
  // documented codebase behavior, see DealsPage's own comment on
  // selectFirstOptionFromDropdown) — the deal is never actually linked to the
  // specific contact the call log flow just created. The "Associated Deal"
  // field filters by genuine contact-relationship, so it correctly showed
  // nothing; no retry count or wait duration could ever fix data that isn't
  // related. Passing the real contact name here (when the caller has one)
  // makes the deal genuinely linked, which is the actual fix — not a longer
  // timeout. Left optional so the entityType==='Deal' call site (which needs
  // a standalone deal, no contact-linkage requirement) is unaffected.
  async ensureOwnedDealExists(associatedContactName?: string): Promise<string> {
    logger.info('Creating owned deal for call log entity selection');
    const dealsPage = new DealsPage(this.page);
    const dealData = generateDealData(associatedContactName ? { associatedContactName } : {});
    await dealsPage.goToDealsList();
    await dealsPage.createDeal(dealData);
    logger.success(`Created owned deal: ${dealData.name}`);
    return dealData.name;
  }

  // WHY the optional checkCustomFieldsAbsent option (2026-07-31, defaults to
  // false — zero behavior change for every existing caller): same reasoning
  // as QuotationsPage.createQuotation()'s identical param — see that
  // method's own comment. Adding the skip-check unconditionally would have
  // silently started skipping every OTHER pre-existing Call Log test on
  // Stage too.
  async createCallLog(
    data: CallLogData,
    options: {
      includeNoteDuringCreate?: boolean;
      selectedEntityName?: string;
      checkCustomFieldsAbsent?: boolean;
      // WHY: see fillCreateForm()'s own skipOptionalFields comment — surfaces
      // that same opt-in flag through the public creation entry point.
      skipOptionalFields?: boolean;
    } = {}
  ): Promise<{
    callLogId: number | null;
    entityName: string;
    selectedPhone: string;
    associatedDealName: string | null;
  }> {
    logger.info(`Creating call log — entity: ${data.entityType}, outcome: ${data.outcome}`);
    // WHY: Auto-create an owned entity when no specific entity is requested.
    // The entity dropdown may show only SHR/ADM-prefixed items from other test runs.
    // Saving a call log against an entity the user doesn't own → HTTP 403 "necessary permission".
    let resolvedEntityName = options.selectedEntityName;
    if (data.entityType === 'Lead' && !resolvedEntityName) {
      resolvedEntityName = await this.ensureOwnedLeadExists();
      await this.goToCallLogsList();
    }
    if (data.entityType === 'Contact' && !resolvedEntityName) {
      resolvedEntityName = await this.ensureOwnedContactExists();
      await this.goToCallLogsList();
    }
    if (data.entityType === 'Deal' && !resolvedEntityName) {
      resolvedEntityName = await this.ensureOwnedDealExists();
      await this.goToCallLogsList();
    }
    // WHY: Secondary entity fields (Associated Contact on Deal flow — mandatory;
    // Associated Deal on Contact flow — optional) previously relied on
    // searchAndSelectEntity()'s no-searchTerm fallback, which picks an UNFILTERED
    // random option when no clearly-owned option exists — this can select an
    // admin-owned entity, causing HTTP 403 "necessary permission" on save. Pre-create
    // an owned secondary entity here (before the modal opens) and pass its name
    // through, same pattern as the primary entity above.
    let resolvedSecondaryEntityName: string | undefined;
    if (data.entityType === 'Deal') {
      resolvedSecondaryEntityName = await this.ensureOwnedContactExists();
      await this.goToCallLogsList();
    } else if (data.entityType === 'Contact' && data.includeAssociatedDeal) {
      // WHY pass resolvedEntityName here: see ensureOwnedDealExists()'s own
      // comment — without this, the created deal has no real relationship to
      // this specific contact and the Associated Deal field correctly (but
      // confusingly) shows zero options no matter how long you wait/retry.
      resolvedSecondaryEntityName = await this.ensureOwnedDealExists(resolvedEntityName);
      await this.goToCallLogsList();
    }
    await this.openLogACallForm();
    if (options.checkCustomFieldsAbsent) {
      await this.skipIfCustomFieldsAbsent();
    }
    const { entityName, selectedPhone, associatedDealName } = await this.fillCreateForm(
      data,
      resolvedEntityName,
      options.includeNoteDuringCreate ?? false,
      resolvedSecondaryEntityName,
      options.skipOptionalFields ?? false
    );
    const callLogId = await this.saveCallLog();

    logger.success(`Call log created — ID: ${callLogId}, entity: ${entityName}`);
    return { callLogId, entityName, selectedPhone, associatedDealName };
  }

  async updateCallLog(
    callLogId: number,
    newData: CallLogData,
    updateCustomFields = false
  ): Promise<void> {
    return this.withSessionExpiryRetry(async () => {
      logger.info(`Updating call log ID: ${callLogId}`);
      await this.goToCallLogById(callLogId);
      await this.clickEditButton();
      await this.fillEditForm(newData, updateCustomFields);
      await this.saveEditedCallLog();
      logger.success(`Call log ID ${callLogId} updated`);
    }, 'updateCallLog');
  }
}