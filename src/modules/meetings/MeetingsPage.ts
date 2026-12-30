import { Locator, Page, Request, Response, expect } from '@playwright/test';
import { BasePage } from '@core/BasePage';
import { getTaskRelationTargets } from '../tasks/TaskRelationTargets';
import { logger } from '@utils/logger';
import { config } from '../../../config/config';
import { MeetingApi } from '@utils/meetingApi';
import {
  MeetingData,
  MeetingTimeConfig,
  MeetingCustomFieldData,
  MEETING_CUSTOM_FIELD_NAMES,
  formatDateForCalendarLabel,
  generateTimeConfig,
} from '@data/factories/meetingFactory';


// What the server holds for a meeting: the instants and the zone it saves them in.
export interface MeetingTimes {
  fromMs: number;
  toMs: number;
  timeZone: string;
}

// What rescheduleMeeting did, for assertMeetingRescheduled: the calendar date it picked, the slot it set again
// (null = the form's own To was already after From, so the app kept the duration), and the times before.
export interface RescheduleOutcome {
  pickedDate: Date;
  slot: MeetingTimeConfig | null;
  before: MeetingTimes;
}

export type SelectedMedium = 'GOOGLE_MEET' | 'OUTLOOK' | 'OFFLINE';

// The row menu of a listed meeting per state (staging 2026-12-08, admin; the restricted user invited to an admin meeting sees only
// Clone). The UI and the RBAC specs both assert against these.
export const MEETING_ROW_MENU = {
  scheduled: ['Edit', 'Reschedule meeting', 'Cancel meeting', 'Mark as Conducted', 'Share', 'Clone', 'Delete'],
  conducted: ['Edit', 'Reschedule meeting', 'Share', 'Clone', 'Delete'],
  cancelled: ['Share', 'Clone', 'Delete'],
  invitedNotOwner: ['Clone'],
};

// Records a test created itself, related to a meeting by name (see
// createMeetingWithRelatedRecords). Omitted types are left unselected.
export interface MeetingRelatedRecords {
  lead?: string;
  contact?: string;
  deal?: string;
  company?: string;
}

export class MeetingsPage extends BasePage {
  // WHY: Meetings uses higher retries/wait — calendar data loads slower
  private get retryConfig() {
    return config.meetingRetry[config.env as keyof typeof config.meetingRetry];
  }

  // ──────────────────────────────────────────────────────────
  // Locators — List page
  // ──────────────────────────────────────────────────────────

  // WHY: This locator must match Add in TWO distinct DOM contexts, confirmed via
  // live DOM inspection: (1) the standalone meetings list page, where Add is a
  // button with accessible name "Add" inside div.page-header-action; (2) the
  // embedded Meetings panel on another entity's detail page (e.g. a lead's
  // right panel), where it's a stable #addMeeting button with a completely
  // different ancestor chain. IMPORTANT: div.page-header-action ALSO exists on
  // entity detail pages (e.g. lead's Email/Edit/dropdown-toggle buttons) — a
  // bare CSS class match (button.btn.btn-primary) incorrectly matches those too,
  // so the list-page branch must filter by accessible name "Add", not just class.
  // Previously page-wide getByRole('Add'), disambiguated only by .first().
  private readonly addButton = () =>
    this.page
      .locator('div.page-header-action')
      .getByRole('button', { name: 'Add', exact: true })
      .or(this.page.locator('#addMeeting'))
      .first();
  private readonly meetingsList = () => this.page.locator('ul.list-group.list-group-flush');
  private readonly meetingTitleInList = (title: string) =>
    this.page.locator('h2.meeting__title.text-truncate', { hasText: title });
  private readonly meetingDetailTitle = () => this.page.locator('h2.h2.text-break.meeting__title');
  private readonly meetingsHeading = () => this.page.locator('h1.h1', { hasText: 'Meetings' });
  private readonly meetingStatusBadge = (status: string) =>
    this.page.locator('span.meeting__status', { hasText: status });
  // the list item of one meeting and the menu toggle inside it (staging 2026-12-08: one `button.dropdown-toggle.btn-transparent` per item)
  private readonly meetingRow = (title: string) =>
    this.meetingsList().locator('li').filter({ has: this.meetingTitleInList(title) }).first();
  private readonly meetingRowMenuToggle = (row: Locator) =>
    row.locator('button.dropdown-toggle.btn-transparent');
  private readonly refreshButton = () =>
    this.page.locator('button.btn-action[data-original-title="Refresh"]');

  // ──────────────────────────────────────────────────────────
  // Locators — Sort modal
  // ──────────────────────────────────────────────────────────

  private readonly sortButton = () => this.page.locator('[data-original-title="Sort"]');
  private readonly sortModal = () => this.page.locator('#sortModal');
  private readonly sortDropdownSingleVal = () =>
    this.page.locator('#sortModal').locator('[class*="singleValue"]').first();
  private readonly sortLatestFirstOption = () =>
    this.page.locator('#sortModal').locator('div[class*="option"]', { hasText: 'Latest First' });
  private readonly sortApplyButton = () =>
    this.page.locator('#sortModal').getByText('Apply', { exact: true });

  // ──────────────────────────────────────────────────────────
  // Locators — Meeting form
  // ──────────────────────────────────────────────────────────

  private readonly titleInput = () => this.page.locator('[id="1_11_input_title"]');
  private readonly calendarIcon = () =>
    this.page.locator(
      '.col-6 > #from > div:nth-child(2) > .col-7 > .col-undefined > #from > div > .SingleDatePicker > div > .SingleDatePickerInput > .SingleDatePickerInput_calendarIcon'
    );
  private readonly calendarForwardButton = () =>
    this.page.getByLabel('Move forward to switch to the next month.');
  private readonly calendarDayByLabel = (label: string) =>
    this.page.locator(`.SingleDatePicker td[aria-label="${label}"]`);
  private readonly fromTimeClockIcon = () =>
    this.page.locator(
      '.col-6 > #from > div:nth-child(2) > .col-5 > .rc-time-picker > .rc-time-custom-styles'
    );
  private readonly fromTimeInput = () => this.page.locator('[id="1_31_input_from_time"]');
  private readonly toTimeInput = () => this.page.locator('[id="1_32_input_to_time"]');
  private readonly timezoneInput = () => this.page.locator('[id="1_41_input_timezone"]');
  private readonly statusInput = () => this.page.locator('[id="1_42_input_status"]');
  private readonly inviteesInput = () => this.page.locator('[id="1_61_input_invitees"]');
  private readonly inviteesControl = () => this.inviteesInput().locator('xpath=../../..');
  private readonly inviteesFirstOption = () =>
    this.page.locator('.is-invalid__menu-list .is-invalid__option').first();
  private readonly inviteesContainer = () =>
    this.page.locator('.is-invalid__value-container--is-multi');
  private readonly inviteeCard = (name: string) =>
    this.page.locator('.invitee__name strong', { hasText: name });
  private readonly relatedToInput = () => this.page.locator('[id="1_71_input_relatedTo"]');
  private readonly entitiesDropdown = () =>
    this.page.locator('.entity-lookup').locator('.is-invalid__control').first();
  private readonly relationOptions = () => this.page.locator('.is-invalid__option');
  private readonly mediumInputControl = () =>
    this.page
      .locator('[id="1_81_input_medium"]')
      .locator('xpath=../../..')
      .locator('[class*="single-value"]');
  private readonly mediumInputValue = () => this.page.locator('input[name="medium"]');
  // COMPAT remove-by 2027-03-01 when staging and prod serve the same Meeting form as qa. The numbered prefix differs (qa `1_91_`, staging `1_81_`); the suffix is
  // the same on every version and matches exactly one element, so no version is named.
  private readonly locationInput = () => this.page.locator('[id$="_input_location"]');
  private readonly calendarWarning = () => this.page.locator('.calendar-suggestion');
  private readonly descriptionEditor = () =>
    this.page.locator('div.ck-editor__editable[role="textbox"]');
  private readonly addMeetingSaveButton = () => this.page.locator('button.save-button').first();
  private readonly editMeetingSaveButton = () => this.page.locator('button.save-button').first();

  // ──────────────────────────────────────────────────────────
  // Locators — Save popup (after create)
  // ──────────────────────────────────────────────────────────

  private readonly meetingIdPopup = () =>
    this.page.locator('span.link-primary').filter({ hasText: 'Meeting ID' });
  private readonly meetingIdPopupFallback = () => this.page.locator('span.link-primary').first();

  // ──────────────────────────────────────────────────────────
  // Locators — Edit modal
  // ──────────────────────────────────────────────────────────

  private readonly editModal = () => this.page.locator('#editEntityModal');
  private readonly rescheduleCalendarIcon = () =>
    this.page.locator(
      '.col-6 > #from > div:nth-child(2) > .col-7 > .col-undefined > #from > div > .SingleDatePicker > div > .SingleDatePickerInput > .SingleDatePickerInput_calendarIcon'
    );

  // ──────────────────────────────────────────────────────────
  // Locators — Ellipsis menu
  // ──────────────────────────────────────────────────────────

  private readonly ellipsisButton = () => this.page.locator('i.far.fa-ellipsis-v').first();
  private readonly dropdownMenu = () => this.page.locator('div.dropdown-menu.show');
  private readonly editOption = () =>
    this.page.locator('div.dropdown-menu.show a.dropdown-item', { hasText: 'Edit' });
  private readonly markConductedOption = () =>
    this.page.locator('div.dropdown-menu.show a.dropdown-item', { hasText: 'Mark as Conducted' });
  private readonly cancelMeetingOption = () =>
    this.page.locator('div.dropdown-menu.show a.dropdown-item', { hasText: 'Cancel meeting' });
  private readonly rescheduleMeetingOption = () =>
    this.page.getByRole('link', { name: 'Reschedule meeting' });
  private readonly confirmButton = () => this.page.locator('#confirm');
  private readonly deleteOption = () =>
    this.page.locator('div.dropdown-menu.show a.dropdown-item', { hasText: 'Delete' });
  private readonly deleteConfirmModal = () => this.page.locator('#confirmModal');

  // ──────────────────────────────────────────────────────────
  // Locators — Filter panel
  // ──────────────────────────────────────────────────────────

  private readonly filterActionButton = () => this.page.locator('#filter-action');
  private readonly filterModal = () => this.page.locator('#filterModal');
  private readonly filterClearButton = () => this.page.locator('#clearFilters');
  private readonly filterClearConfirmButton = () =>
    this.page.locator('.modal.show .btn-primary', { hasText: 'Ok' });
  private readonly filterAddInput = () => this.page.getByText('Add a filter', { exact: true });
  private readonly filterIdOption = () =>
    this.page.locator('.select__option').filter({ hasText: /^ID$/ }).first();
  private readonly filterIdRow = () => this.page.locator('#filter-item-id');
  private readonly filterIdInput = () => this.page.locator('#input_id');
  private readonly filterApplyButton = () => this.page.locator('#applyFilterBtn');

  // ──────────────────────────────────────────────────────────
  // Locators — Detail page
  // ──────────────────────────────────────────────────────────

  private readonly detailFieldValue = (label: string) =>
    this.page.locator(`#${label} span.title`).first();

  // WHY text-filtered, not an index-based `#nav-tab<N>-tab` id like
  // Deal's/Company's own otherDetailsDetailPageTab(): confirmed live
  // (2026-07-29) Meeting's detail page tab order is Basic Info (index 0) /
  // Other Details (index 1) / Internals (index 2) — a different index than
  // Deal/Company, since Meeting has fewer standard-field tabs. Filtering by
  // the tab's own stable text avoids hardcoding an index that's already
  // proven to drift entity-to-entity (the same index shift was seen on Company's detail tabs).
  private readonly otherDetailsDetailPageTab = () =>
    this.page.locator('a.nav-item.nav-link').filter({ hasText: 'Other Details' });
  private readonly internalsDetailPageTab = () =>
    this.page.locator('a.nav-item.nav-link').filter({ hasText: /^\s*Internals\s*$/ });

  // ──────────────────────────────────────────────────────────
  // Constructor
  // ──────────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ──────────────────────────────────────────────────────────
  // Private Helpers
  // ──────────────────────────────────────────────────────────

  private async waitForListReady(): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded');
    await this.page.waitForSelector('ul.list-group.list-group-flush', {
      timeout: config.timeouts.navigation,
    });
    logger.debug('Meetings list is ready');
  }

  private async captureIdFromResponse(): Promise<number | null> {
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res: Response) =>
          // WHY: hardened 2026-07-19 — same ID-capture bug class as
          // LeadsPage/ContactsPage/DealsPage/CompaniesPage: bare
          // `.includes('/v1/meetings')` with no `/reports/` exclusion — and
          // this one was worse, with no status-code check at all, so it could
          // have matched a failed (4xx/5xx) response too. Not independently
          // live-reproduced for Meetings; fixed as defense-in-depth since it
          // shares the identical vulnerable shape.
          // WHY the exact create URL (2026-10-30, hardening — NOT a confirmed root cause): the meeting
          // list search is also a POST (`POST /v1/meetings/search?page=1&size=10…` answers 200 with
          // `{content:[…]}` and no `id`), so the old substring match could in principle take a search
          // response instead of the create response. In 3 live runs the create response (201) always
          // arrived first, so a null id was NOT reproduced; the other candidate is the 15 s wait below
          // being shorter than a slow create on CI. Standing rule 15: match the exact endpoint.
          /\/v1\/meetings\/?(?:\?|$)/.test(res.url()) &&
          res.request().method() === 'POST' &&
          (res.status() === 200 || res.status() === 201),
        'captureIdFromResponse (meeting create)',
        15000
      );
      const body = await response.json();
      const id = body?.id ?? null;
      if (id) logger.info(`Captured meeting ID: ${id}`);
      return id;
    } catch {
      logger.warn('Could not capture meeting ID from POST response');
      return null;
    }
  }

  private async retryFindMeetingInList(title: string): Promise<boolean> {
    const { retries, wait } = this.retryConfig;
    for (let attempt = 1; attempt <= retries; attempt++) {
      logger.info(`Looking for meeting "${title}" in list — attempt ${attempt}/${retries}`);
      // WHY: Soft wait — poll every 1s up to wait ms instead of hard wait
      // Returns immediately when found, only waits full duration if not found
      const found = await this.meetingTitleInList(title)
        .waitFor({ state: 'visible', timeout: wait })
        .then(() => true)
        .catch(() => false);
      if (found) {
        logger.success(`Meeting "${title}" found in list`);
        return true;
      }
      // WHY: Not found — navigate back to list and retry
      await this.editModal()
        .waitFor({ state: 'hidden', timeout: 5000 })
        .catch(() => {});
      await this.navigateTo(`${config.appUrl}/sales/meetings/list`);
      await this.waitForListReady();
      await this.sortByLatestFirst();
    }
    logger.warn(`Meeting "${title}" not found after ${retries} attempts`);
    return false;
  }

  private async fillDate(daysFromNow: number): Promise<void> {
    const d = new Date();
    d.setDate(d.getDate() + daysFromNow);
    logger.info(`Selecting meeting date: ${d.toDateString()}`);
    const dayLabel = formatDateForCalendarLabel(d);

    await this.calendarIcon().click();
    await this.calendarForwardButton().waitFor({ state: 'visible', timeout: 10000 });
    logger.info('Calendar opened');

    const dayCell = this.calendarDayByLabel(dayLabel);
    let found = false;
    let attempts = 0;
    try {
      await dayCell.waitFor({ state: 'visible', timeout: 1500 });
      found = true;
    } catch {
      found = false;
    }
    while (!found && attempts < 24) {
      logger.info(`Navigating forward attempt ${attempts + 1}`);
      await this.calendarForwardButton().click();
      // WHY no blind wait here (2026-08-09, Task 1b date-time-picker audit):
      // the dayCell.waitFor() immediately below is already the real
      // condition-based check — the removed 400ms was pure padding before it,
      // same fix already proven in CallLogsPage.selectDateInPicker().
      try {
        await dayCell.waitFor({ state: 'visible', timeout: 1000 });
        found = true;
      } catch {
        found = false;
      }
      attempts++;
    }
    if (!found) throw new Error(`Date cell not found after ${attempts} navigations: ${dayLabel}`);
    await dayCell.click();
    logger.success(`Meeting date selected: ${d.toDateString()}`);
  }

  private async fillTimePicker(timeConfig: MeetingTimeConfig, type: 'from' | 'to'): Promise<void> {
    const hour = type === 'from' ? timeConfig.fromHour : timeConfig.toHour;
    const minute = type === 'from' ? timeConfig.fromMinute : timeConfig.toMinute;
    const amPm = type === 'from' ? timeConfig.amPmFrom : timeConfig.amPmTo;
    const hourStr = String(hour).padStart(2, '0');
    const minuteStr = String(minute).padStart(2, '0');
    logger.info(`Setting ${type} time to ${hourStr}:${minuteStr} ${amPm}`);

    if (type === 'from') {
      await this.fromTimeClockIcon().click();
    } else {
      await this.toTimeInput().click();
    }
    await this.page.waitForSelector('.rc-time-picker-panel', { timeout: 5000 });

    // WHY no per-column wait between clicks (2026-08-09, Task 1b date-time-
    // picker audit, same root cause and fix as CallLogsPage.selectTimeInPicker()):
    // the hour/minute/am-pm columns are independent, simultaneously-rendered
    // <li> lists — clicking one doesn't gate the next column's click on any
    // async re-render. The blind 200ms waits here were pure padding, not a
    // real readiness check — confirmed by BasePage.selectDateTimeCustomField()'s
    // already-shipped (TC23, 2026-08-03) identical column-selection loop,
    // which never used a per-column wait. The one genuine condition-based
    // signal for this widget is at the END: whether `.rc-time-picker-panel`
    // actually becomes hidden after Escape — that's the real proof the
    // selection committed, kept below unchanged.
    const columns = this.page.locator('.rc-time-picker-panel:visible .rc-time-picker-panel-select');
    await columns
      .nth(0)
      .locator('li', { hasText: new RegExp(`^${hourStr}$`) })
      .click();
    await columns
      .nth(1)
      .locator('li', { hasText: new RegExp(`^${minuteStr}$`) })
      .click();
    await columns.nth(2).locator('li', { hasText: amPm }).click();

    await this.page.keyboard.press('Escape');
    await this.page
      .waitForSelector('.rc-time-picker-panel', { state: 'hidden', timeout: 3000 })
      .catch(() => {});
    logger.debug(`${type} time set`);
  }

  // ──────────────────────────────────────────────────────────
  // Navigation
  // ──────────────────────────────────────────────────────────

  async goToMeetingsList(): Promise<void> {
    logger.info('Navigating to meetings list');
    await this.navigateTo(`${config.appUrl}/sales/meetings/list`);
    await this.waitForListReady();
    logger.success('On meetings list page');
  }

  // ──────────────────────────────────────────────────────────
  // Sort
  // ──────────────────────────────────────────────────────────

  // B6 (staging trace 2026-11-17: Apply answers with POST /v1/meetings/search): each step waits for the control it
  // needs, Apply's own answer is awaited and the modal must close. Callers no longer swallow a failed sort
  // (`.catch(() => {})`): the sort succeeds or fails by name.
  async sortByLatestFirst(): Promise<void> {
    logger.info('Sorting meetings by Latest First');
    await this.sortButton().click();
    await this.withSessionExpiryRecovery(() =>
      expect(this.sortModal(), 'Sort: the sort dialog should open').toBeVisible({ timeout: config.timeouts.expect })
    );
    // WHY: Click the singleValue text inside the sort dropdown to open it
    await this.sortDropdownSingleVal().waitFor({ state: 'visible', timeout: 5000 });
    await this.sortDropdownSingleVal().click();
    await this.withSessionExpiryRecovery(() =>
      expect(this.sortLatestFirstOption(), 'Sort: the "Latest First" option should appear').toBeVisible({
        timeout: config.timeouts.expect,
      })
    );
    await this.sortLatestFirstOption().click();
    await this.saveAndAwait(() => this.sortApplyButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/meetings\/search\/?$/,
      description: 'Meeting list sort (POST /v1/meetings/search)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.sortModal(), 'Sort: the sort dialog should close after Apply').toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
    logger.success('Sorted by Latest First');
  }

  // ──────────────────────────────────────────────────────────
  // Meeting Form
  // ──────────────────────────────────────────────────────────

  async selectMediumWithFallback(): Promise<SelectedMedium> {
    // Randomly pick between Google Meet and Outlook first — then fall back to Offline
    const onlineMediums: Array<{ value: SelectedMedium; label: string }> =
      Math.random() > 0.5
        ? [
            { value: 'GOOGLE_MEET', label: 'Google Meet' },
            { value: 'OUTLOOK', label: 'Outlook Calendar' },
          ]
        : [
            { value: 'OUTLOOK', label: 'Outlook Calendar' },
            { value: 'GOOGLE_MEET', label: 'Google Meet' },
          ];

    for (const medium of onlineMediums) {
      logger.info(`Trying medium: ${medium.label}`);
      // WHY this.click() instead of a bare .click() (2026-09-08, found while
      // building Hide-Empty-Fields Meeting tests): confirmed live via direct
      // reproduction — a persistent `is-invalid__menu-list`/`css-1dsbpcp`
      // pointer-event-interception (the same leftover-backdrop class already
      // documented elsewhere in this codebase, e.g. Tasks' Status dropdown)
      // made the raw, unbounded `.click()` here retry silently for the FULL
      // 8-minute test timeout with zero error, zero recovery attempt. Bounded
      // + wrapped in try/catch so a genuinely stuck medium falls through to
      // the next candidate (or Offline) instead of hanging the whole test.
      try {
        // WHY no wait before this click (fixed 2026-09-08, pre-commit hook
        // sweep): this.click() already waits for the target to become
        // visible internally (BasePage.click()) — a blind wait beforehand
        // was pure dead weight, not a real necessity.
        await this.click(this.mediumInputControl(), `medium control (${medium.label})`);
        await this.click(
          this.page.getByText(medium.label, { exact: true }).last(),
          `medium option: ${medium.label}`
        );
        // WHY wait for the menu to close, not a flat 1000ms (same fix):
        // the real condition being awaited is "the option-click has been
        // processed" — the menu closing is that signal for every outcome
        // (value populated, or the calendar-not-connected warning shown),
        // unlike polling the input's own value which can legitimately stay
        // empty in the warning case.
        await this.ensureReactSelectMenuClosed(`Medium "${medium.label}"`);
      } catch (error) {
        logger.warn(`${medium.label} — click failed (${String(error)}) — trying next`);
        continue;
      }

      const newValue = await this.mediumInputValue()
        .inputValue()
        .catch(() => '');
      logger.info(`Medium input value: ${newValue}`);

      const warningVisible = await this.calendarWarning()
        .isVisible()
        .catch(() => false);
      if (!warningVisible) {
        logger.success(`Selected medium: ${medium.label} (value: ${newValue})`);
        return medium.value;
      }
      logger.warn(`${medium.label} - no calendar connected, trying next`);
    }

    // Fall back to Offline
    logger.warn('No online calendar connected — falling back to Offline');
    await this.click(this.mediumInputControl(), 'medium control (Offline)');
    await this.click(this.page.getByText('Offline', { exact: true }).last(), 'medium option: Offline');
    // B6: the menu closing is the signal that the pick was processed (replaces two 500 ms pauses)
    await this.ensureReactSelectMenuClosed('Medium "Offline"');
    logger.success('Selected medium: Offline (fallback)');
    return 'OFFLINE';
  }

  async fillLocation(manualAddress: string): Promise<void> {
    logger.info('Filling location field');
    // WHY: delegates to BasePage's generalized GPS-address helper (moved
    // there 2026-07-15 so Contact/Lead/Company can reuse the identical
    // logic) — this method's own signature/behavior is unchanged for its
    // one existing caller (fillMeetingForm), which doesn't need the
    // resolved-value return.
    await this.fillAddressViaGpsOrManual(this.locationInput(), manualAddress, 'location');
  }

  // WHY run-owned records, not a random pick (rule 5; sandbox 44683950030): a random existing record's owner, shares and
  // index state are unknown and another test may delete it (tasks.rbac 007005). Each type relates this user's own
  // record from TaskRelationTargets (created once per account and worker, kept, unique first word), found through the
  // same polled search as createMeetingWithRelatedRecords. A type with no record FAILS by name.
  async fillRelatedTo(_isRestrictedUser = false): Promise<void> {
    logger.info('Filling Related To - all entity types (this account\'s run-owned records)');
    const owned = await getTaskRelationTargets(this.page);
    const names: Array<[string, string]> = [
      ['Lead', owned.lead],
      ['Contact', owned.contact],
      ['Deal', owned.deal],
      ['Company', owned.company],
    ];
    for (const [entityType, name] of names) {
      await this.selectRelatedRecord(entityType, name, 'contains');
    }
  }

  // The request behind the Related To list of each entity type (staging probe 2026-11-23, Add Meeting form, admin: the
  // opening list and the typed search use the same request): Lead = GET /v1/search/lead/lookup/?view=meeting&q=firstName:<text>;
  // Contact, Deal and Company = POST /v1/search/<entity>/associated-with-entity?view=meeting&q=name:<text>. The watcher and
  // the answer wait used to know only the Lead shape, so for the other three they saw 0 requests and every typed search
  // failed with "no matching response within 10 s" (sandbox 45122485029 shard 3) although the app had answered.
  private static isRelatedToSearch(request: Request, entityType: string): boolean {
    const path = new URL(request.url()).pathname;
    const entity = entityType.toLowerCase();
    return entityType === 'Lead'
      ? request.method() === 'GET' && path === `/v1/search/${entity}/lookup/`
      : request.method() === 'POST' && path === `/v1/search/${entity}/associated-with-entity`;
  }

  private static relatedToQueryHas(request: Request, text: string): boolean {
    return decodeURIComponent(new URL(request.url()).search).includes(text);
  }

  // Bounded pick of the Related To entity type (sandbox build #240, meetings.rbac:263: the control click and the option click were unbounded, so when
  // the click did not open the menu the option wait ran the 60 s action timeout with no hint). Same shape as TasksPage.selectRelationEntityType():
  // the control is clicked only while no menu is open (a click on an open react-select closes it), each attempt waits for the option itself, and a
  // menu that did not show it is closed and reopened; the click is bounded and the failure names the entity type.
  private async selectRelatedToEntityType(entityType: string): Promise<void> {
    const maxAttempts = 3;
    const control = this.entitiesDropdown();
    const openMenu = this.page.locator('.entity-lookup .is-invalid__menu').first();
    const typeOption = this.page.locator('.is-invalid__option').filter({ hasText: entityType }).first();
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!(await openMenu.isVisible().catch(() => false))) {
        await this.click(control, `Related To entity type control (open ${attempt}/${maxAttempts})`);
      }
      const visible = await typeOption
        .waitFor({ state: 'visible', timeout: config.timeouts.expect })
        .then(() => true)
        .catch(() => false);
      if (visible) {
        await typeOption.click({ timeout: config.timeouts.expect });
        return;
      }
      logger.warn(`Related To: the "${entityType}" type option is not visible (attempt ${attempt}/${maxAttempts}), closing and reopening`);
      if (await openMenu.isVisible().catch(() => false)) await this.page.keyboard.press('Escape');
    }
    throw new Error(`Related To: the "${entityType}" type option never appeared after ${maxAttempts} attempts`);
  }

  // B6 (staging trace 2026-11-17; request shapes per MeetingsPage.isRelatedToSearch):
  // open the Related To search of one entity type on the open Add form...
  async openRelatedToSearch(entityType: string): Promise<void> {
    await this.selectRelatedToEntityType(entityType);
    const searchControl = this.page.getByText('Search ...').last();
    await this.withSessionExpiryRecovery(() =>
      expect(searchControl, `Related To: the ${entityType} search control should appear`).toBeVisible({
        timeout: config.timeouts.expect,
      })
    );
    await searchControl.click();
  }

  // ...and search it: returns the lookup's own answer (body text) for that text, failing by name when the answer
  // is missing or not 2xx, so an absence check on it is made on a real answer, not on a list that had not loaded.
  async lookupRelatedTo(text: string, entityType = 'Lead'): Promise<string> {
    await this.relatedToInput().fill('');
    const answered = this.armResponseWaitWithRecovery(
      (res) =>
        MeetingsPage.isRelatedToSearch(res.request(), entityType) &&
        MeetingsPage.relatedToQueryHas(res.request(), `q=${entityType === 'Lead' ? 'firstName' : 'name'}:${text}`),
      `Related To ${entityType} lookup for "${text}"`,
      config.timeouts.expect
    );
    answered.catch(() => undefined);
    await this.relatedToInput().fill(text);
    const response = await answered;
    if (!response.ok()) {
      throw new Error(`Related To lookup for "${text}": ${await this.describeMatchedResponse(response)}`);
    }
    return response.text();
  }

  // B6 (staging probe 2026-11-17): Escape does NOT close the Add Meeting form; the header close button does,
  // with no confirmation. Closes the form without saving and requires it to be gone.
  async closeAddForm(): Promise<void> {
    await this.editModal().locator('button.close').first().click({ timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal(), 'The Add Meeting form should close after its close button').toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
  }

  // B6 (owner decision 2026-11-17): the Add form opens when its title input renders. One bounded wait that fails
  // by name, replacing the retry loop (re-click Add after a reload or a 1 s pause, every miss swallowed by a
  // catch). The loop existed for a MeetingCreate JS crash seen on QA; if it recurs it now fails with this name.
  private async waitForAddFormOpen(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.titleInput(), 'The Add Meeting form (title input) should open after clicking Add').toBeVisible({
        timeout: config.timeouts.navigation,
      })
    );
  }

  async openAddForm(): Promise<void> {
    // WHY: Centralised Add button click + form open wait — used by tests that need
    // to open the form without filling all fields (GPS test, RBAC entity test)
    // WHY: MeetingCreate JS crash on QA — reload page before retry to clear crashed state
    await this.click(this.addButton(), 'Add button');
    await this.waitForAddFormOpen();
    logger.success('Meeting add form opened');
  }

  async fillTitleOnly(title: string): Promise<void> {
    // WHY: Some tests need to fill only the title without full form — GPS test, RBAC entity test
    logger.info(`Filling meeting title: "${title}"`);
    await this.fill(this.titleInput(), title, 'Meeting title');
  }

  // WHY: mirrors DealsPage.fillDealCustomFields()/CompaniesPage's equivalent —
  // one generic BasePage call per field, each already presence-checked and
  // env-safe (see BasePage's Custom Field Helpers section). Confirmed live
  // (2026-07-29) the Add-Meeting form is byte-identical across standalone
  // creation and all 4 embedded parent-entity panel contexts (Lead/Deal/
  // Contact/Company), so this same method works unchanged from any of the 5
  // creation contexts — no per-context branching needed.
  //
  // WHY takes `cf: MeetingCustomFieldData` directly rather than the whole
  // `MeetingData` (unlike DealsPage.fillDealCustomFields(data: DealData),
  // which destructures data.customFields internally): this method's only
  // dependency is the customFields sub-object, and taking it directly keeps
  // the signature honest about that — it also lets fillEditForm() below
  // accept an optional customFields param without needing a full, partially
  // irrelevant MeetingData object just to update fields it doesn't touch.
  // WHY 'plain' passed explicitly on every call: Meeting's custom-field ids
  // use the shorter `_input_cf<Name>` suffix, not the `_input_
  // customFieldValues.cf<Name>` suffix every parent entity (Lead/Deal/
  // Contact/Company) uses — see BasePage.customFieldSuffix()'s own comment.
  // Detail-page assertions (assertCustomFieldOnDetail() etc., used by
  // assertMeetingCustomFieldsOnDetail() below) don't take this parameter —
  // they key off the detail page's own `id="cf<Name>"` container, which is
  // the same regardless of which suffix convention the create/edit FORM
  // input used.
  private async fillMeetingCustomFields(cf: MeetingCustomFieldData): Promise<void> {
    await this.fillTextLikeCustomField(
      MEETING_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field',
      'plain'
    );
    await this.fillTextLikeCustomField(
      MEETING_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text',
      'plain'
    );
    await this.fillTextLikeCustomField(
      MEETING_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number',
      'plain'
    );
    await this.fillTextLikeCustomField(
      MEETING_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field',
      'plain'
    );
    await this.setCheckboxCustomField(
      MEETING_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox,
      'Checkbox',
      'plain'
    );
    await this.selectDateCustomField(MEETING_CUSTOM_FIELD_NAMES.date, cf.date, 'Date', 'plain');
    await this.selectDateTimeCustomField(
      MEETING_CUSTOM_FIELD_NAMES.dateTimePicker,
      cf.dateTimePicker,
      'Date Time Picker',
      'plain'
    );
    // WHY mutate `cf.pickList` in place — same reasoning as Deal's identical
    // field: the option is read live from the DOM, never hardcoded, so the
    // caller's own data object needs the actually-selected value written
    // back into it for later detail-page verification to compare against.
    const pickedValue = await this.selectPicklistCustomField(
      MEETING_CUSTOM_FIELD_NAMES.pickList,
      'Pick List',
      'plain'
    );
    if (pickedValue !== null) cf.pickList = pickedValue;
  }

  // WHY: mirrors DealsPage.skipIfCustomFieldsAbsent() — a whole-test-level
  // skip, called once right after the create/edit form is open, so an
  // environment without these fields (Stage, as of 2026-07-29) skips
  // cleanly with a clear reason instead of failing deep inside a fill/assert
  // call. No toggle/tab-reveal step needed first — the create form renders
  // "Other Details" inline with "Basic Info" (confirmed live, unlike Lead's
  // carousel-paged sections), so fillMeetingCustomFields()'s own presence
  // checks are sufficient on their own once the form is open.
  async skipIfCustomFieldsAbsent(): Promise<void> {
    await this.skipDedicatedCustomFieldTestIfAbsent(
      Object.values(MEETING_CUSTOM_FIELD_NAMES),
      'Meeting',
      'plain'
    );
  }

  // WHY: the 4 embedded-panel contexts (Lead/Deal/Contact/Company) each open
  // the Add Meeting form via the SAME stable `#addMeeting` button once their
  // own Meetings right-panel icon has been clicked (already used, unchanged,
  // by DealsPage.addMeetingFromPanel()/CompaniesPage's equivalent). This
  // method starts the instant AFTER that icon click, so it's shared by any
  // dedicated custom-field test creating a meeting from a parent's panel —
  // without needing to touch or extend those existing title-only panel
  // helpers (which other, already-passing tests depend on unchanged).
  async openAddFormFromEntityDetailPanel(): Promise<void> {
    logger.info('Opening Add Meeting form from an entity detail panel');
    const addMeetingButton = this.page.locator('#addMeeting');
    await addMeetingButton.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(addMeetingButton, 'Add Meeting button (from entity panel)');
    await this.titleInput().waitFor({ state: 'visible', timeout: config.timeouts.expect });
    logger.success('Add Meeting form opened from entity detail panel');
  }

  // Save the title-only form opened from an entity's detail panel and STAY on the parent: unlike saveMeeting()
  // it does not click the post-save popup (which navigates to the meeting's own page). Returns the created
  // meeting's id, from the POST /v1/meetings answer; fails by name when that id is not captured. Additive:
  // used by CompaniesPage.addMeetingFromPanel(); every existing caller keeps its own method.
  async saveMeetingFromEntityPanel(): Promise<number> {
    logger.info('Saving meeting from entity detail panel');
    const idPromise = this.captureIdFromResponse();
    await this.click(this.addMeetingSaveButton(), 'save meeting (from entity panel)');
    await this.assertNoFormErrors('meeting create form (from entity panel)');
    const id = await idPromise;
    if (!id) {
      throw new Error(
        'Meeting ID not captured after save from the entity panel — cannot proceed (save likely failed silently)'
      );
    }
    logger.success(`Meeting saved from entity panel (ID: ${id})`);
    return id;
  }

  async fillMeetingForm(
    data: MeetingData,
    createdBy = 'Admin',
    addInvitee = true,
    skipRelatedTo = false
  ): Promise<void> {
    logger.info(`Filling meeting form title: "${data.title}"`);
    await this.fill(this.titleInput(), data.title, 'Meeting title');
    // WHY: Verify title was filled — on prod the field may lose focus and clear
    const titleValue = await this.titleInput().inputValue().catch(() => '');
    if (!titleValue || titleValue.trim() === '') {
      logger.warn('Title field empty after fill — retrying');
      await this.titleInput().click();
      await this.titleInput().fill(data.title);
    }
    await this.fillDate(3);
    await this.fillTimePicker(data.timeConfig, 'from');
    await this.fillTimePicker(data.timeConfig, 'to');

    // WHY: Safety guard — if time config crosses midnight despite the factory cap
    // (e.g. factory used with manual overrides), log a warning for diagnostics
    if (data.timeConfig.crossesMidnight) {
      logger.warn('Meeting timeConfig crosses midnight — to time is on the next day. This may cause API validation errors if the form only has one date picker.');
    }

    // Timezone already defaults to GMT+05:30 — no action needed
    logger.info('Timezone left as default GMT+05:30');
    // Status already defaults to Scheduled — no action needed
    logger.info('Status left as default Scheduled');

    // Creator is auto-added — optionally add another invitee
    if (addInvitee) {
      // B6: pick the first option that is not already a chip, and require the pick to add one chip. Trace
      // 2026-11-17: the creator is a chip already, and for a restricted creator the FIRST option is the creator
      // themself, so the old "click the first option" added nobody (a vacuous step the old code never noticed).
      const inviteeChips = this.inviteesContainer().locator('.is-invalid__multi-value');
      const chipNames = (await inviteeChips.allTextContents()).map((t) => t.trim()).filter(Boolean);
      const chipsBefore = chipNames.length;
      await this.inviteesControl().click();
      await this.inviteesFirstOption().waitFor({ state: 'visible', timeout: 10000 });
      let candidates = this.page.locator('.is-invalid__menu-list .is-invalid__option');
      for (const name of chipNames) {
        candidates = candidates.filter({ hasNotText: name });
      }
      await candidates.first().click({ timeout: config.timeouts.expect });
      await this.withSessionExpiryRecovery(() =>
        expect(inviteeChips, 'Meeting form: an invitee chip should be added by the pick').toHaveCount(
          chipsBefore + 1,
          { timeout: config.timeouts.expect }
        )
      );
      logger.info(`Invitee added by ${createdBy}`);
      // WHY: confirmed live (2026-09-08) — Invitees is a multi-select
      // (`is-invalid__menu-list--is-multi`) whose menu/backdrop can persist
      // in the DOM after a chip is picked, intercepting pointer events on
      // controls further down the form (confirmed: this exact leftover
      // element blocked selectMediumWithFallback()'s medium control for the
      // full test timeout before this fix). Escape closes the menu
      // deterministically rather than guessing a wait duration.
      await this.page.keyboard.press('Escape');
      await this.ensureReactSelectMenuClosed('Invitees');
    } else {
      logger.info('Skipping invitee — no extra invitee added');
    }

    // WHY: skipRelatedTo=true for RBAC "not invited" tests — if Related To
    // contains entities owned by the restricted user, Kylas grants them access
    // to the meeting regardless of invitee status. Skip relations entirely
    // to ensure the only access path is the invitee list.
    if (!skipRelatedTo) {
      await this.fillRelatedTo(createdBy === 'Restricted');
    } else {
      logger.info('Skipping Related To — skipRelatedTo=true');
    }

    const selectedMedium = await this.selectMediumWithFallback();
    logger.info(`Medium resolved to: ${selectedMedium}`);

    await this.fillLocation(data.location);

    await this.descriptionEditor().click();
    await this.descriptionEditor().fill(`${data.description} - Created by ${createdBy}`);
    logger.info('Description filled');

    await this.fillMeetingCustomFields(data.customFields);
  }

  async saveMeeting(): Promise<number | null> {
    logger.info('Saving meeting');
    // B6 (ADR 0017 save confirmation): the create's own answer (POST /v1/meetings), armed before the click, fails
    // by name with status/code/message when it is missing or not 2xx. Before, only a toast checked once after
    // 1.5 s (assertNoFormErrors) caught a refused create, which a fast-vanishing toast could miss (CR9 failed once
    // under 4-worker load: no throw on the 422 / 01503001 answer). The id is read from that same response.
    let response;
    try {
      response = await this.saveAndAwait(() => this.addMeetingSaveButton().click(), {
        method: 'POST',
        urlRe: /^\/v1\/meetings\/?$/,
        description: 'Meeting create (POST /v1/meetings)',
      });
    } catch (error) {
      // client-side validation sends no request: surface the form's own errors first
      await this.assertNoFormErrors('meeting create form');
      throw error;
    }
    await this.assertNoFormErrors('meeting create form', response);
    const body = (await response.json().catch(() => ({}))) as { id?: number };
    const id = body?.id ?? null;
    if (id) logger.info(`Captured meeting ID: ${id}`);
    // B6: the form must close. The post-save toast popup is no longer clicked: its click only navigated to the
    // meeting (or fell back to the list after 1.5 s + 1 s pauses), and no caller depends on that: every one
    // re-navigates by the id returned here (searchMeetingById, assertMeetingInList, goTo...DetailsById) or
    // verifies through the API. Callers go ID-first.
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal(), 'The Add Meeting form should close after Save').toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
    return id;
  }

  // WHY: confirmed live (2026-07-15, QA only — not reproduced on stage) via
  // real network capture — creating a meeting from an entity's detail panel
  // (e.g. a Lead) immediately after that entity was just shared with the
  // current restricted user can race the backend's own permission
  // propagation: POST /v1/meetings returns HTTP 422 with
  // errorCode "01503001" ("Invalid lead summary response.") even though the
  // request payload itself is well-formed (title/medium/timezone/relatedTo/
  // participants all present and correct) — the backend fails to build the
  // entity's own "summary" for the response body, not a client-side
  // validation problem. This is the same class of transient-permission-
  // propagation race already tolerated elsewhere in this codebase's RBAC
  // tests (poll/retry on a transient permission error rather than failing
  // immediately — see docs/PATTERNS.md P40-P42) — NOT a blanket
  // retry-as-band-aid: it only retries when the specific 422/01503001 is
  // observed on the network, so a genuinely different validation error
  // (any other error code, or no response at all) still fails immediately,
  // unretried. Does not modify saveMeeting() itself — every one of the
  // Meetings module's own 14 passing tests keeps using that method
  // unchanged; this wrapper exists only for callers creating a meeting
  // immediately after a fresh cross-role share.
  //
  // WHY renamed from saveMeetingRetryOnLeadSummaryLag (2026-07-16) —
  // confirmed live this exact errorCode+propagation-lag mechanism ALSO
  // occurs for Contact+Company (message reads "Invalid company summary
  // response." instead of "Invalid lead summary response.", same errorCode
  // 01503001): sharing a Contact's associated Company and then immediately
  // creating a Meeting from that contact can hit the identical transient
  // lag — confirmed via a real run where the company share had genuinely
  // succeeded seconds earlier, then the meeting POST still 422'd once before
  // succeeding on retry. The check below was already generic (matches on
  // errorCode only, never the message text), so only the name needed
  // updating to stop implying this is Lead-only.
  // WHY the optional `saveAction` param (2026-09-07, PROD Build #4): Deals'
  // addMeetingFromPanel() reaches this exact backend endpoint and needed the
  // identical 422/01503001 retry tolerance, but saves via a modal (click +
  // assertNoFormErrors), not the standalone list flow's saveMeeting()
  // (which also dismisses a post-save popup that doesn't exist in the modal
  // flow). Rather than duplicate this method's retry/backoff logic inline
  // in DealsPage (rule 1 — reuse before building), the save action itself
  // is now pluggable; every existing caller is unaffected (defaults to the
  // original this.saveMeeting()).
  async saveMeetingRetryOnEntitySummaryLag(
    maxAttempts = 3,
    saveAction: () => Promise<number | null> = () => this.saveMeeting()
  ): Promise<number | null> {
    // B6 (owner decision 2026-11-17): a bounded poll on the real condition (the save is accepted) instead of a
    // fixed 3 s sleep between attempts. ONLY the confirmed 422 / errorCode 01503001 answer is retried (ADR 0014);
    // any other failure leaves the poll at once and is rethrown unretried. Refused creates are not double-submits
    // (ADR 0017): the 422 means nothing was created.
    let attempt = 0;
    let id: number | null = null;
    let fatal: unknown = null;
    await expect(async () => {
      attempt++;
      const lagResponsePromise = this.armResponseWaitWithRecovery(
        (res) =>
          res.url().includes('/v1/meetings') &&
          res.request().method() === 'POST' &&
          res.status() === 422,
        'saveMeetingRetryOnEntitySummaryLag (422 lag detection)',
        10000
      )
        .then(async (res) => {
          const body = await res.json().catch(() => ({}));
          return body?.errorCode === '01503001';
        })
        .catch(() => false);
      try {
        id = await saveAction();
        fatal = null;
      } catch (error) {
        const isKnownPropagationLag = await lagResponsePromise;
        if (isKnownPropagationLag && attempt < maxAttempts) {
          logger.warn(
            `Meeting save hit the confirmed entity-summary permission-propagation lag ` +
              `(attempt ${attempt}/${maxAttempts}) — retrying the same save`
          );
          throw error;
        }
        fatal = error;
      }
    }).toPass({ intervals: [1000, 2000, 3000], timeout: maxAttempts * 20000 });
    if (fatal) throw fatal;
    return id;
  }

  // ──────────────────────────────────────────────────────────
  // Search & Open
  // ──────────────────────────────────────────────────────────

  async openMeetingFromList(title: string): Promise<void> {
    logger.info(`Opening meeting from list: "${title}"`);
    await this.meetingTitleInList(title).waitFor({
      state: 'visible',
      timeout: config.timeouts.navigation,
    });
    await this.meetingTitleInList(title).click();
    // B6: the detail panel opening is the signal (replaces an 800 ms pause)
    await this.withSessionExpiryRecovery(() =>
      expect(this.meetingDetailTitle(), 'The meeting detail panel should open').toBeVisible({
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Meeting "${title}" opened`);
  }

  async searchMeetingById(meetingId: number): Promise<void> {
    // WHY: Navigate directly to ?id=<meetingId> — native app URL pattern.
    // Filter panel approach was unreliable: detail panel intercepts filter button clicks.
    logger.info(`Navigating to meeting by ID: ${meetingId}`);
    await this.navigateTo(`${config.appUrl}/sales/meetings/list?id=${meetingId}`);
    await this.waitForListReady();
    await this.meetingDetailTitle().waitFor({
      state: 'visible',
      timeout: config.timeouts.navigation,
    });
    logger.success(`Meeting ID ${meetingId} confirmed via direct URL navigation`);
  }

  // ──────────────────────────────────────────────────────────
  // Ellipsis Menu Actions
  // ──────────────────────────────────────────────────────────

  async openEllipsisMenu(): Promise<void> {
    await this.ellipsisButton().click();
    await this.dropdownMenu().waitFor({ state: 'visible', timeout: 5000 });
  }

  async clickEditFromMenu(): Promise<void> {
    await this.openEllipsisMenu();
    await this.editOption().click();
    await this.page.waitForLoadState('domcontentloaded');
    logger.success('Edit form opened');
  }

  // B6 (staging trace 2026-11-17: Mark as Conducted is POST /v1/meetings/{id}/conduct -> 200, Cancel is
  // POST /v1/meetings/{id}/cancel -> 200): each action's own answer is armed before the click and awaited,
  // replacing 1 s pauses; callers assert the resulting status on the detail.
  async markAsConducted(): Promise<void> {
    logger.info('Marking meeting as Conducted via ellipsis menu');
    await this.openEllipsisMenu();
    await this.saveAndAwait(() => this.markConductedOption().click(), {
      method: 'POST',
      urlRe: /^\/v1\/meetings\/\d+\/conduct\/?$/,
      description: 'Meeting mark conducted (POST /v1/meetings/{id}/conduct)',
    });
    logger.success('Meeting marked as Conducted');
  }

  async cancelMeeting(): Promise<void> {
    logger.info('Cancelling meeting via ellipsis menu');
    await this.openEllipsisMenu();
    await this.cancelMeetingOption().click();
    // WHY: Confirm cancellation popup. B6: it must appear (it used to be an instant isVisible() after a 500 ms
    // pause, so a missing popup meant the cancel was silently never confirmed)
    await this.withSessionExpiryRecovery(() =>
      expect(this.confirmButton(), 'Cancel meeting: the confirmation popup should appear').toBeVisible({
        timeout: config.timeouts.expect,
      })
    );
    await this.saveAndAwait(() => this.confirmButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/meetings\/\d+\/cancel\/?$/,
      description: 'Meeting cancel (POST /v1/meetings/{id}/cancel)',
    });
    logger.success('Meeting cancelled');
  }

  async changeStatusViaEllipsis(): Promise<'Conducted' | 'Cancelled'> {
    const action = Math.random() > 0.5 ? 'conducted' : 'cancelled';
    if (action === 'conducted') {
      await this.markAsConducted();
      return 'Conducted';
    } else {
      await this.cancelMeeting();
      return 'Cancelled';
    }
  }

  // ──────────────────────────────────────────────────────────
  // Edit Actions
  // ──────────────────────────────────────────────────────────

  async fillEditForm(
    newTitle: string,
    newStatus?: string,
    newDescription?: string,
    customFields?: MeetingCustomFieldData
  ): Promise<void> {
    logger.info(`Editing meeting new title: "${newTitle}"`);
    await this.titleInput().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    await this.titleInput().fill('');
    await this.titleInput().fill(newTitle);
    // WHY: Status is changed via ellipsis menu (markAsConducted/cancelMeeting) — NOT in edit form
    if (newDescription) {
      await this.descriptionEditor().click();
      await this.page.keyboard.press('Control+a');
      await this.descriptionEditor().fill(newDescription);
    }
    // WHY optional, additive 4th param: existing callers (updateMeeting(), M3
    // test) never pass this and are completely unaffected — only a dedicated
    // custom-field update test supplies it.
    if (customFields) {
      await this.fillMeetingCustomFields(customFields);
    }
  }

  async saveEditedMeeting(): Promise<void> {
    logger.info('Saving edited meeting');
    await this.saveMeetingUpdate(() => this.editMeetingSaveButton().click(), 'Meeting update');
    logger.success('Meeting edit saved');
  }

  // B6 (ADR 0017 save confirmation; staging trace 2026-11-17: edit and reschedule are both PUT /v1/meetings/{id}
  // -> 200): the update's own answer is armed before the click and awaited, then the modal must close. It used to
  // be a click, a swallowed `.catch(() => {})` on the modal closing and a 1 s pause, so a refused or never-sent
  // save passed.
  private async saveMeetingUpdate(click: () => Promise<void>, description: string): Promise<void> {
    await this.saveAndAwait(click, {
      method: ['PUT', 'PATCH'],
      urlRe: /^\/v1\/meetings\/\d+\/?$/,
      description: `${description} (PUT /v1/meetings/{id})`,
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal(), `${description}: the edit modal should close after Save`).toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
  }

  // The edit form has ONE date and a From and a To time, and Save sends date + each time. The times are shown in
  // the browser's zone but saved in the meeting's zone, so when the two differ (CI is UTC, the meeting is Asia/Calcutta)
  // an evening From can show a To on the next day; with one date that To is before the From and the API answers 422
  // "cannot end before it starts". Reproduced on staging with TZ=UTC (PUT from 2026-11-27T18:15Z, to 2026-11-26T20:15Z,
  // form showed 11:45 pm -> 1:45 am); the same test passes with the machine in IST. When the shown To is not after the
  // From, both are set again like Add does, with the factory's 2 h duration that never crosses midnight.
  private async ensureEndAfterStart(): Promise<MeetingTimeConfig | null> {
    const fromText = await this.fromTimeInput().inputValue();
    const toText = await this.toTimeInput().inputValue();
    const fromMinutes = MeetingsPage.minutesOfDay(fromText);
    const toMinutes = MeetingsPage.minutesOfDay(toText);
    if (toMinutes > fromMinutes) return null;
    const timeConfig = generateTimeConfig();
    logger.info(`Reschedule form shows From ${fromText} and To ${toText} (To not after From); setting a 2 h slot`);
    await this.fillTimePicker(timeConfig, 'from');
    await this.fillTimePicker(timeConfig, 'to');
    const newFrom = MeetingsPage.minutesOfDay(await this.fromTimeInput().inputValue());
    const newTo = MeetingsPage.minutesOfDay(await this.toTimeInput().inputValue());
    if (newTo <= newFrom) {
      throw new Error(
        `Reschedule: the To time is still not after the From time (From ${await this.fromTimeInput().inputValue()}, To ${await this.toTimeInput().inputValue()})`
      );
    }
    return timeConfig;
  }

  private static minutesOfDay(text: string): number {
    const m = /^\s*(\d{1,2}):(\d{2})\s*(am|pm)\s*$/i.exec(text);
    if (!m) throw new Error(`Unexpected time text in the meeting form: "${text}"`);
    return ((Number(m[1]) % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0)) * 60 + Number(m[2]);
  }

  // The server's own record (GET /v1/meetings/{id}) for from/to and the zone they are saved in; the form shows them in
  // the browser's zone, so it cannot be used to compare dates. The detail panel does not re-request a meeting it
  // already loaded, so its GET cannot be waited for twice (first try: no response in 30 s).
  async readMeetingTimes(meetingId: number): Promise<MeetingTimes> {
    const api = await MeetingApi.forPage(this.page);
    try {
      const body = await api.getMeeting(meetingId);
      if (!body.from || !body.to || !body.timezone?.name) {
        throw new Error(`Meeting ${meetingId} details lack from/to/timezone: ${JSON.stringify(body).slice(0, 300)}`);
      }
      return { fromMs: Date.parse(body.from), toMs: Date.parse(body.to), timeZone: body.timezone.name };
    } finally {
      await api.dispose();
    }
  }

  private static zonedParts(ms: number, timeZone: string): { date: string; minutes: number } {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(new Date(ms))
        .map((part) => [part.type, part.value])
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
  }

  // After a reschedule: the server holds the picked date (in the meeting's own zone), To is after From, and the
  // duration is the old one (the app kept it) or exactly 2 h at the clock time ensureEndAfterStart set.
  async assertMeetingRescheduled(meetingId: number | null, outcome: RescheduleOutcome): Promise<void> {
    if (!meetingId) throw new Error('Reschedule check: no meeting id was captured, so the new date cannot be read back');
    const after = await this.readMeetingTimes(meetingId);
    const d = outcome.pickedDate;
    const pickedDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const from = MeetingsPage.zonedParts(after.fromMs, after.timeZone);
    const to = MeetingsPage.zonedParts(after.toMs, after.timeZone);
    const context = `meeting ${meetingId}: from ${new Date(after.fromMs).toISOString()}, to ${new Date(after.toMs).toISOString()} (${after.timeZone}: ${from.date} ${from.minutes} min -> ${to.date} ${to.minutes} min)`;
    if (from.date !== pickedDate) throw new Error(`Reschedule: expected the new date ${pickedDate}, saved ${context}`);
    if (after.toMs <= after.fromMs) throw new Error(`Reschedule: To is not after From, saved ${context}`);
    if (outcome.slot) {
      const hour24 = (outcome.slot.fromHour % 12) + (outcome.slot.amPmFrom === 'pm' ? 12 : 0);
      const expectedFrom = hour24 * 60 + outcome.slot.fromMinute;
      if (from.minutes !== expectedFrom || after.toMs - after.fromMs !== 2 * 60 * 60 * 1000) {
        throw new Error(`Reschedule: expected a 2 h slot starting at minute ${expectedFrom} of the day, saved ${context}`);
      }
    } else if (after.toMs - after.fromMs !== outcome.before.toMs - outcome.before.fromMs) {
      throw new Error(
        `Reschedule: the duration changed from ${(outcome.before.toMs - outcome.before.fromMs) / 60000} min, saved ${context}`
      );
    }
    logger.success(`Meeting ${meetingId} rescheduled to ${pickedDate}, ${context}`);
  }

  async rescheduleMeeting(title: string, meetingId: number | null): Promise<RescheduleOutcome> {
    logger.info(`Rescheduling meeting: "${title}"`);
    if (!meetingId) throw new Error(`Cannot reschedule "${title}": no meeting id was captured at create`);
    const before = await this.readMeetingTimes(meetingId);
    const found = await this.retryFindMeetingInList(title);
    if (!found) throw new Error(`Cannot reschedule: meeting "${title}" not found`);
    await this.openMeetingFromList(title);

    await this.openEllipsisMenu();
    await this.rescheduleMeetingOption().click();
    await this.page.waitForLoadState('domcontentloaded');
    logger.info('Reschedule form opened');

    // Select next day — 1 day after currently selected date
    await this.rescheduleCalendarIcon().click();
    await this.calendarForwardButton().waitFor({ state: 'visible', timeout: 10000 });

    const d = new Date();
    d.setDate(d.getDate() + 4);
    const dayLabel = formatDateForCalendarLabel(d);
    const dayCell = this.calendarDayByLabel(dayLabel);
    let found2 = false;
    let attempts = 0;
    try {
      await dayCell.waitFor({ state: 'visible', timeout: 1500 });
      found2 = true;
    } catch {
      found2 = false;
    }
    while (!found2 && attempts < 24) {
      await this.calendarForwardButton().click();
      try {
        await dayCell.waitFor({ state: 'visible', timeout: 1000 });
        found2 = true;
      } catch {
        found2 = false;
      }
      attempts++;
    }
    if (!found2) throw new Error(`Date cell not found for reschedule: ${dayLabel}`);
    await dayCell.click();
    logger.success(`Reschedule date selected: ${d.toDateString()}`);

    const slot = await this.ensureEndAfterStart();

    await this.saveMeetingUpdate(() => this.editMeetingSaveButton().click(), 'Meeting reschedule');
    logger.success(`Meeting "${title}" rescheduled`);
    return { pickedDate: d, slot, before };
  }

  // ──────────────────────────────────────────────────────────
  // Assertions
  // ──────────────────────────────────────────────────────────

  async assertOnMeetingsPage(): Promise<void> {
    await this.assertUrl(/\/sales\/meetings\/list/);
    await this.assertVisible(
      this.meetingsHeading(),
      'Meetings heading',
      config.timeouts.navigation
    );
    await this.assertVisible(this.addButton(), 'Add button');
    logger.success('Confirmed on meetings list page');
  }

  async assertMeetingInList(title: string, meetingId?: number | null): Promise<void> {
    // WHY: If ID is available use searchMeetingById — bypasses unreliable list search
    if (meetingId) {
      logger.info(`Verifying meeting via ID: ${meetingId}`);
      await this.searchMeetingById(meetingId);
      logger.success(`Meeting verified via ID: ${meetingId}`);
      return;
    }
    const alreadyVisible = await this.meetingTitleInList(title)
      .isVisible()
      .catch(() => false);
    if (alreadyVisible) {
      logger.success(`Meeting "${title}" confirmed in list`);
      return;
    }
    const currentUrl = this.page.url();
    if (currentUrl.includes('/sales/meetings/list')) {
      await this.sortByLatestFirst();
      const visibleAfterSort = await this.meetingTitleInList(title)
        .isVisible()
        .catch(() => false);
      if (visibleAfterSort) {
        logger.success(`Meeting "${title}" confirmed in list after sort`);
        return;
      }
    }
    await this.navigateTo(`${config.appUrl}/sales/meetings/list`);
    await this.waitForListReady();
    await this.sortByLatestFirst();
    const found = await this.retryFindMeetingInList(title);
    if (!found) throw new Error(`Meeting "${title}" was not found in the list after retries`);
    logger.success(`Meeting "${title}" confirmed in list`);
  }

  async assertMeetingDetailTitle(title: string): Promise<void> {
    await this.meetingDetailTitle().waitFor({
      state: 'visible',
      timeout: config.timeouts.navigation,
    });
    const text = await this.meetingDetailTitle().textContent();
    if (!text?.includes(title))
      throw new Error(`Detail title "${text}" does not contain "${title}"`);
    logger.success(`Meeting detail title confirmed: "${text}"`);
  }

  async assertMeetingDetailField(fieldId: string, expectedValue: string): Promise<void> {
    const field = this.detailFieldValue(fieldId);
    await field.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    const text = await field.textContent();
    if (!text?.includes(expectedValue))
      throw new Error(`Field "${fieldId}" = "${text}" does not contain "${expectedValue}"`);
    logger.success(`Field "${fieldId}" confirmed`);
  }

  async assertInviteeVisible(name: string): Promise<void> {
    await this.assertVisible(this.inviteeCard(name), `Invitee card for ${name}`);
    logger.success(`Invitee "${name}" confirmed`);
  }

  // WHY the id is required (staging 2026-12-08): the old fallback searched by name through `input#name`, which is in the DOM but
  // hidden on the list page (the Filters panel holds a Title filter instead), so it could never have worked; every caller passes an id.
  async assertMeetingNotInList(title: string, meetingId: number | null | undefined): Promise<void> {
    if (!meetingId) {
      throw new Error(
        `Cannot assert meeting "${title}" is not accessible: no meeting id was captured, and the list has no visible name filter to fall back on`
      );
    }
    // WHY: Navigate directly to the meeting URL as the restricted user.
    // App shows "No meetings found" p.title when restricted user has no access (and for a deleted meeting).
    // Wait for the list to fully load (not skeleton) before checking.
    logger.info(`Asserting meeting ID ${meetingId} not accessible to current user`);
    await this.navigateTo(`${config.appUrl}/sales/meetings/list?id=${meetingId}`);
    await this.page
      .waitForLoadState('networkidle', { timeout: config.timeouts.navigation })
      .catch(() => null);
    // WHY: Wait for skeleton loaders to disappear — skeleton uses the same
    // list container, so waitForListReady alone is not sufficient.
    // Wait for either "No meetings found" OR the meeting title to appear.
    await Promise.race([
      this.page
        .locator('p.title', { hasText: 'No meetings found' })
        .waitFor({ state: 'visible', timeout: 15000 }),
      this.meetingDetailTitle().waitFor({ state: 'visible', timeout: 15000 }),
    ]).catch(() => null);
    const blocked = await this.page
      .locator('p.title', { hasText: 'No meetings found' })
      .isVisible()
      .catch(() => false);
    if (!blocked)
      throw new Error(
        `Meeting ID ${meetingId} should NOT be accessible but detail panel is visible`
      );
    logger.success(`Meeting ID ${meetingId} correctly blocked — "No meetings found" confirmed`);
  }

  /** The row menu of one listed meeting must hold exactly these items, in this order (shared helper in BasePage). */
  async assertRowMenu(title: string, expected: string[]): Promise<void> {
    const row = this.meetingRow(title);
    await this.assertRowMenuExact(row, this.meetingRowMenuToggle(row), expected, `Meeting row "${title}"`);
  }

  // Staging 2026-12-08: the row menu's Delete opens #confirmModal "Delete Meeting" (its `#confirm` is the red Delete button) and
  // answers DELETE /v1/meetings/<id> 200; the deleted meeting's `?id=` URL then shows "No meetings found" (assertMeetingNotInList).
  async deleteMeeting(title: string, meetingId: number): Promise<void> {
    logger.info(`Deleting meeting "${title}" (#${meetingId})`);
    const row = this.meetingRow(title);
    await this.withSessionExpiryRecovery(() => expect(row, 'The meeting row to delete').toBeVisible({ timeout: config.timeouts.navigation }));
    await row.hover();
    await this.click(this.meetingRowMenuToggle(row), 'meeting row menu toggle');
    await this.click(this.deleteOption(), 'Delete in the meeting menu');
    await this.withSessionExpiryRecovery(() =>
      expect(this.deleteConfirmModal(), 'The delete confirmation').toContainText(`Are you sure, you want to delete the meeting "${title}"`, {
        timeout: config.timeouts.expect,
      })
    );
    await this.saveAndAwait(() => this.click(this.deleteConfirmModal().locator('#confirm'), 'confirm meeting delete'), {
      method: 'DELETE',
      urlRe: new RegExp(`^/v1/meetings/${meetingId}/?$`),
      description: `Meeting delete (DELETE /v1/meetings/${meetingId})`,
    });
    logger.success(`Meeting "${title}" deleted`);
  }

  /** Internals tab (staging 2026-12-08: containers conductedBy, conductedAt, cancelledBy, cancelledAt; "-" while unset). */
  async assertMeetingInternalsField(containerId: string, expected: 'empty' | 'filled', description: string): Promise<void> {
    await this.click(this.internalsDetailPageTab(), 'Internals tab');
    const value = this.page.locator(`[id="${containerId}"] .title`);
    await this.withSessionExpiryRecovery(async () => {
      if (expected === 'empty') {
        await expect(value, `${description} should be empty ("-")`).toHaveText(/^\s*-\s*$/, { timeout: config.timeouts.expect });
      } else {
        await expect(value, `${description} should hold a value`).not.toHaveText(/^\s*-?\s*$/, { timeout: config.timeouts.expect });
      }
    });
    logger.success(`${description}: ${expected}`);
  }

  async assertEditOptionNotInMenu(): Promise<void> {
    await this.openEllipsisMenu();
    const editVisible = await this.editOption()
      .isVisible()
      .catch(() => false);
    if (editVisible) throw new Error('Edit option should NOT be visible for restricted user');
    logger.success('Edit option correctly absent');
  }

  async assertEditOptionInMenu(): Promise<void> {
    await this.openEllipsisMenu();
    await this.assertVisible(this.editOption(), 'Edit option in dropdown');
    await this.page.keyboard.press('Escape');
    logger.success('Edit option confirmed in menu');
  }

  async assertMeetingStatus(expectedStatus: string): Promise<void> {
    logger.info(`Asserting meeting status: ${expectedStatus}`);
    await this.meetingStatusBadge(expectedStatus).waitFor({
      state: 'visible',
      timeout: config.timeouts.navigation,
    });
    logger.success(`Meeting status confirmed: ${expectedStatus}`);
  }

  // WHY: mirrors CompaniesPage.assertCompanyCustomFieldsOnDetail() — only
  // this module's dedicated custom-field tests call this, always on an
  // environment already confirmed (via skipIfCustomFieldsAbsent()) to have
  // these fields, so it throws (does not skip) on a missing tab or field —
  // a miss here means verification genuinely failed to run.
  //
  // WHY the "Other Details" tab click, confirmed live (2026-07-29) and NOT
  // present in Deal's reference implementation: Meeting's CREATE form is a
  // single continuously-scrollable modal (no tab needed to reach custom
  // fields), but its DETAIL page is tabbed — confirmed live the custom-field
  // containers exist in the DOM only once "Other Details" is the active
  // tab. Caller must already be on the meeting's own detail page (e.g. via
  // searchMeetingById()) before calling this.
  async assertMeetingCustomFieldsOnDetail(cf: MeetingCustomFieldData): Promise<void> {
    logger.info('Asserting all 8 custom field values on meeting detail page');
    const tab = this.otherDetailsDetailPageTab();
    await this.withSessionExpiryRecovery(() =>
      expect(
        tab,
        '"Other Details" tab did not appear on the meeting detail page — custom field verification cannot proceed'
      ).toBeVisible({ timeout: config.timeouts.navigation })
    );
    await this.click(tab, 'Other Details tab');
    // B6: the tab being active is the signal (replaces a 500 ms pause)
    await this.withSessionExpiryRecovery(() =>
      expect(tab, '"Other Details" tab should be active after the click').toHaveClass(/active/, {
        timeout: config.timeouts.expect,
      })
    );

    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field'
    );
    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text'
    );
    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number'
    );
    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field'
    );
    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox ? 'Yes' : 'No',
      'Checkbox'
    );
    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.date,
      this.formatCustomFieldDetailDate(cf.date),
      'Date'
    );
    await this.assertCustomFieldOnDetail(
      MEETING_CUSTOM_FIELD_NAMES.dateTimePicker,
      this.formatCustomFieldDetailDateTime(cf.dateTimePicker),
      'Date Time Picker'
    );
    if (cf.pickList) {
      await this.assertCustomFieldOnDetail(
        MEETING_CUSTOM_FIELD_NAMES.pickList,
        cf.pickList,
        'Pick List'
      );
    }
    logger.success('All 8 custom field values verified on meeting detail page');
  }

  // ──────────────────────────────────────────────────────────
  // Workflow Wrappers
  // ──────────────────────────────────────────────────────────

  async createMeeting(
    data: MeetingData,
    createdBy = 'Admin',
    addInvitee = true,
    skipRelatedTo = false
  ): Promise<number | null> {
    return this.withSessionExpiryRetry(async () => {
      logger.info(`Creating meeting: "${data.title}" as ${createdBy}`);
      await this.click(this.addButton(), 'Add button');
      await this.waitForAddFormOpen();
      await this.fillMeetingForm(data, createdBy, addInvitee, skipRelatedTo);
      // WHY: Re-verify title immediately before save — fillRelatedTo/medium/location/
      // description can all trigger React re-renders that reset the title controlled
      // input, not just to empty but potentially to a stale/default value. Checking
      // for an exact match (not just non-empty) catches both failure modes, and this
      // check is the last thing that runs before saveMeeting() is called below.
      const titleBeforeSave = await this.titleInput().inputValue().catch(() => '');
      if (titleBeforeSave.trim() !== data.title.trim()) {
        logger.warn(
          `Title mismatch before save (expected "${data.title}", got "${titleBeforeSave}") — refilling`
        );
        await this.titleInput().click();
        await this.titleInput().fill(data.title);
        await this.withSessionExpiryRecovery(() =>
          expect(this.titleInput(), 'Meeting form: the title should hold the refilled value').toHaveValue(
            data.title,
            { timeout: config.timeouts.expect }
          )
        );
      }
      // WHY (2026-09-07, PROD Build #4): route through the entity-summary-
      // lag-tolerant save here too — this method previously called
      // saveMeeting() directly, meaning createMeeting()'s own callers (e.g.
      // meetings.rbac.spec.ts's "own meeting" tests) got zero tolerance for
      // the same HTTP 422/errorCode 01503001 pattern already handled for
      // Leads'/Contacts' shared-entity meeting creation. Purely additive —
      // only retries on that exact signature, otherwise behaves identically
      // to saveMeeting().
      const meetingId = await this.saveMeetingRetryOnEntitySummaryLag();
      logger.success(`Meeting "${data.title}" created`);
      return meetingId;
    }, 'createMeeting');
  }

  // WHY this exists (sandbox run 39561566335, meetings.rbac:139): createMeeting()
  // relates a RANDOM Lead/Contact/Deal/Company from the shared account. The
  // trace of the failed attempt shows POST /v1/meetings returning 422 / 01503001
  // "Invalid deal summary response" three times with the identical body (the
  // random Deal 104648, one of 11 offered for the random Contact); the test's own
  // retry, with other random picks, passed. A caller that needs a meeting to
  // succeed for an invited restricted user must relate records it created and
  // shared itself (same fixture rule as deals.rbac.spec.ts D20). A NEW method, so
  // createMeeting()/fillRelatedTo()/fillMeetingForm() and their 18 callers are
  // unchanged. Skips the random Related To step and relates only the named records.
  async createMeetingWithRelatedRecords(
    data: MeetingData,
    createdBy: string,
    records: MeetingRelatedRecords
  ): Promise<number | null> {
    return this.withSessionExpiryRetry(async () => {
      logger.info(`Creating meeting: "${data.title}" as ${createdBy} with its own related records`);
      await this.openAddForm();
      await this.fillMeetingForm(data, createdBy, true, true);
      const ordered: Array<[string, string | undefined]> = [
        ['Lead', records.lead],
        ['Contact', records.contact],
        ['Deal', records.deal],
        ['Company', records.company],
      ];
      for (const [entityType, name] of ordered) {
        if (name) await this.selectRelatedRecord(entityType, name);
      }
      // WHY: same title re-check createMeeting() does — selecting related records
      // re-renders the form and can reset the controlled title input.
      const titleBeforeSave = await this.titleInput().inputValue();
      if (titleBeforeSave.trim() !== data.title.trim()) {
        logger.warn(
          `Title mismatch before save (expected "${data.title}", got "${titleBeforeSave}") — refilling`
        );
        await this.fill(this.titleInput(), data.title, 'Meeting title');
      }
      const meetingId = await this.saveMeetingRetryOnEntitySummaryLag();
      logger.success(`Meeting "${data.title}" created with related records`);
      return meetingId;
    }, 'createMeetingWithRelatedRecords');
  }

  // Same dropdown sequence as fillRelatedTo() (entity type, "Search ...", related-to
  // input), then picks the named record: the option whose text equals the full name.
  // Where to look, in order: (1) the list the dropdown shows on opening (sandbox run 39601551444, meetings.rbac:187:
  // it held the just-created contact); (2) a search for the name's FIRST word, polled on the real lookup request
  // (sandbox 44683950030, meetings.rbac:189 retry: "Ward Gislason" gave 0 results for the list, "Ward" and
  // "Gislason", a just-created contact the search index had not caught up with). Each poll attempt clears the
  // box, types the word, awaits the answer of THAT lookup (`GET /v1/search/<entity>/lookup`) and then the option;
  // count-bounded (`config.searchRetry`), no pause: the answer wait is the pacing. The Lead lookup queries
  // `firstName:<text>` and the Contact, Deal and Company searches `name:<text>` (see isRelatedToSearch), so the first word is the one that can match, and the records this is called with are
  // run-owned with a unique first word (a common name such as "Ron" is slow across all staging contacts). The full
  // two-word name returns 0 results, so it is never typed. Related To is search-only (results carry id and name),
  // so the option is matched by its text. No other fallback: a miss throws with every lookup the page sent.
  private async selectRelatedRecord(
    entityType: string,
    name: string,
    match: 'exact' | 'contains' = 'exact'
  ): Promise<void> {
    logger.info(`Relating ${entityType} "${name}"`);
    // An Add form opened from a record's panel (meetings.spec:327, a deal panel) already relates that record and the
    // records it links, and the entity's search excludes them (trace 2026-11-23: POST .../company/associated-with-entity
    // with `idToExclude:[<the deal's own company>]` answered 200 with no match for it). The deal there is created with
    // this account's run-owned company, so that company is already listed and cannot be picked a second time.
    const alreadyListed = this.editModal().getByText(
      new RegExp(match === 'exact' ? `^\\s*${this.escapeRegExp(name)}\\s*$` : this.escapeRegExp(name))
    );
    if (await alreadyListed.first().isVisible()) {
      logger.success(`Related ${entityType}: "${name}" (already on the form)`);
      return;
    }
    // armed before the first click so the opening list's own request is counted too
    const isLookup = (r: Request): boolean => MeetingsPage.isRelatedToSearch(r, entityType);
    const lookupWatch = this.watchRequests(isLookup, (r) => {
      const u = new URL(r.url());
      return `${r.method()} ${u.pathname} q="${(u.searchParams.get('q') ?? '').slice(0, 40)}"`;
    });
    // 'contains' is for run-owned records, whose unique stamp makes a substring match safe (a Lead option may carry more than its name)
    const exactName = new RegExp(match === 'exact' ? `^\\s*${this.escapeRegExp(name)}\\s*$` : this.escapeRegExp(name));
    const option = this.relationOptions().filter({ hasText: exactName }).first();
    const firstWord = name.trim().split(/\s+/)[0];
    let via = 'opening list';
    try {
      await this.selectRelatedToEntityType(entityType);
      const searchPlaceholder = this.page.getByText('Search ...').last();
      await searchPlaceholder.waitFor({ state: 'visible', timeout: 10000 });
      await searchPlaceholder.click();

      // Verification switch: RELATED_TO_FORCE_SEARCH=1 skips the opening-list match so the typed search runs on every
      // pick (the opening list holds a page of 10, so a run-owned record only needs the typed search once newer records
      // exist, which a short local run never reaches). Off by default; CI never sets it.
      const inOpeningList =
        process.env.RELATED_TO_FORCE_SEARCH === '1'
          ? false
          : await option.waitFor({ state: 'visible', timeout: 8000 }).then(
              () => true,
              () => false
            );
      if (!inOpeningList) {
        via = `search "${firstWord}"`;
        try {
          await this.withSessionExpiryRecovery(() =>
            this.retryAttempts(config.searchRetry[config.env as keyof typeof config.searchRetry].retries, `Related To ${entityType} search for "${firstWord}"`, async () => {
              await this.relatedToInput().fill('');
              const answered = this.armResponseWaitWithRecovery(
                (res) => isLookup(res.request()) && MeetingsPage.relatedToQueryHas(res.request(), firstWord),
                `Related To lookup for "${firstWord}"`,
                config.timeouts.expect
              );
              answered.catch(() => undefined);
              await this.relatedToInput().fill(firstWord);
              const response = await answered;
              if (!response.ok()) {
                throw new Error(`lookup answered: ${await this.describeMatchedResponse(response)}`);
              }
              await expect(option, `Related To ${entityType}: the search should list "${name}"`).toBeVisible({
                timeout: config.timeouts.expect,
              });
            })
          );
        } catch (error) {
          throw new Error(
            `Related To ${entityType}: no option with the exact text "${name}" (opening list: ${await this.relationOptions().count()} result(s)). ${String(error)}\n  Lookups seen: ${lookupWatch.describe()}`
          );
        }
      }
    } finally {
      lookupWatch.stop();
    }
    logger.info(`Related ${entityType} "${name}" found via ${via}`);
    await option.click();
    await this.relatedToInput().press('Enter');
    await this.ensureReactSelectMenuClosed(`Related To ${entityType}`);
    logger.success(`Related ${entityType}: "${name}" (${via})`);
  }

  async updateMeeting(
    newTitle: string,
    originalTitle: string,
    newStatus?: string,
    newDescription?: string
  ): Promise<void> {
    logger.info(`Updating meeting "${originalTitle}" to "${newTitle}"`);
    const found = await this.retryFindMeetingInList(originalTitle);
    if (!found) throw new Error(`Cannot update: meeting "${originalTitle}" not found`);
    await this.openMeetingFromList(originalTitle);
    await this.clickEditFromMenu();
    await this.fillEditForm(newTitle, newStatus, newDescription);
    await this.saveEditedMeeting();
    logger.success(`Meeting updated to "${newTitle}"`);
  }

  // ──────────────────────────────────────────────────────────
  // Clone
  // ──────────────────────────────────────────────────────────

  // WHY: confirmed live (2026-07-16) — Kylas's Meetings feature does
  // genuinely support cloning (previously untested: the only existing
  // Meetings RBAC coverage checked that the "Clone" menu item was VISIBLE,
  // never actually clicked it). Live investigation confirmed: clicking
  // "Clone" opens a real "Clone Meeting" modal, pre-fills the title as
  // "<original> Copy" (same naming convention as every other module), and
  // — unlike Leads/Contacts/Companies — needs NO field edits before saving:
  // there's no unique-value constraint (no email/phone on a meeting), and
  // the pre-filled title saves successfully unmodified. Verified via a
  // direct network capture: POST /v1/meetings -> 201 with a new ID and no
  // validation errors, immediately after clicking Save with zero changes.
  async cloneMeeting(): Promise<number | null> {
    logger.info('Cloning meeting via ellipsis menu');
    await this.openEllipsisMenu();
    const cloneOption = this.dropdownMenu().locator('a.dropdown-item', { hasText: 'Clone' });
    await cloneOption.click();
    await this.editModal().waitFor({ state: 'visible', timeout: 15000 });
    const idPromise = this.captureIdFromResponse();
    await this.click(this.addMeetingSaveButton(), 'save cloned meeting');
    await this.assertNoFormErrors('meeting clone form');
    const clonedId = await idPromise;
    // WHY: same fail-fast guard as every other module's cloneX() — a
    // failed save must not silently report success.
    if (!clonedId) {
      throw new Error(
        'Cloned meeting ID not captured after save — cannot proceed (save likely failed silently)'
      );
    }
    logger.success(`Meeting cloned — new ID: ${clonedId}`);
    return clonedId;
  }

  async assertClonedMeetingTitle(originalTitle: string, clonedId?: number | null): Promise<void> {
    const clonedTitle = `${originalTitle} Copy`;
    // WHY: same primary-ID/fallback-search pattern as every other module's
    // clone verification (Leads/Companies/Deals/Contacts/Tasks) — ID-direct
    // lookup (via the same ?id= query-param pattern this file already uses
    // elsewhere, since Meetings has no standalone detail page/route) is the
    // deterministic primary path; falls back to retryFindMeetingInList()
    // only if the ID lookup genuinely fails.
    if (clonedId) {
      try {
        await this.searchMeetingById(clonedId);
        await this.assertMeetingDetailTitle(clonedTitle);
        logger.success(`Cloned meeting found with title: "${clonedTitle}"`);
        return;
      } catch (error) {
        logger.warn(
          `Cloned meeting ID ${clonedId} lookup failed (${String(error)}) — falling back to list search`
        );
      }
    }
    const found = await this.retryFindMeetingInList(clonedTitle);
    if (!found) {
      throw new Error(`Cloned meeting "${clonedTitle}" should exist in list but was not found`);
    }
    logger.success(`Cloned meeting found with title: "${clonedTitle}"`);
  }
}
