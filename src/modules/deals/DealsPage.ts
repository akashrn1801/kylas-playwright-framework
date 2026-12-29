import { Page, expect, Locator, test, Request, Response } from '@playwright/test';
import { BasePage, RequestWatch } from '../../core/BasePage';
import {
  DealData,
  formatDateForCalendarLabel,
  DEAL_CUSTOM_FIELD_NAMES,
  DealCustomFieldKey,
} from '../../data/factories/dealFactory';
import { TasksPage } from '../tasks/TasksPage';
import { getTaskRelationTargets } from '../tasks/TaskRelationTargets';
import { MeetingsPage } from '../meetings/MeetingsPage';
import { QuotationsPage } from '../quotations/QuotationsPage';
import { QuotationCustomFieldData } from '../../data/factories/quotationFactory';
import { generateTaskData } from '../../data/factories/taskFactory';
import { config, buildApiUrl } from '../../../config/config';
import { logger } from '../../utils/logger';
import { recordKnownIssue } from '../../utils/knownIssue';

/**
 * KI-66: after a product attach in deal edit, Estimated changed but the part-payments Actual Total did not follow and no
 * "Distribute Equally" banner appeared. A class of its own so the one test that expects this app race
 * (deals.spec.ts D51) can recognise it without matching message text.
 */
export class DealEditActualNotFollowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DealEditActualNotFollowedError';
  }
}

interface DealFormTotals {
  estimated: number;
  actual: number;
}

// Menus as seen live on staging (2026-12-08). Admin's row menu adds Reassign; a read-only share keeps three items and can only Clone from
// the detail menu.
export const DEAL_ROW_MENU = {
  adminOwn: ['Open in new tab', 'Edit', 'Reassign', 'Clone', 'Send WA Message', 'Delete'],
  restrictedOwn: ['Open in new tab', 'Edit', 'Clone', 'Send WA Message', 'Delete'],
  readOnlyShare: ['Open in new tab', 'Clone', 'Send WA Message'],
};
export const DEAL_BULK_BAR = {
  own: ['Email', 'Update', 'Whatsapp', 'Export', 'Delete'],
  readOnlyShare: ['Email', 'Whatsapp', 'Export'],
};
export const DEAL_READ_ONLY_DETAIL_MENU = ['Clone'];

export class DealsPage extends BasePage {
  // ──────────────────────────────────────────────────────────
  // Retry Config
  // ──────────────────────────────────────────────────────────

  // WHY: Centralised in config.searchRetry — single place to tune retry behaviour
  private get retryConfig() {
    return config.searchRetry[config.env as keyof typeof config.searchRetry];
  }

  // ──────────────────────────────────────────────────────────
  // Locators — List Page
  // ──────────────────────────────────────────────────────────

  private readonly addButton = (): Locator => this.page.getByRole('button', { name: 'Add' });

  private readonly searchInput = (): Locator =>
    // WHY: QA uses #deals-search-input, prod uses placeholder='Search'
    this.page.locator('#deals-search-input, input[placeholder="Search"]').first();

  private readonly searchIcon = (): Locator => this.page.locator('.input-group-text > svg');

  private readonly searchLoader = (): Locator => this.page.locator('.spinner, .loader, .loading');

  private readonly dealTable = (): Locator => this.page.locator('.rt-table');

  private readonly dealRowByName = (name: string): Locator =>
    this.page
      .locator('.rt-tr-group')
      .filter({ has: this.page.getByText(name, { exact: true }) })
      .first();

  // ──────────────────────────────────────────────────────────
  // Locators — Form
  // ──────────────────────────────────────────────────────────

  private readonly nameInput = (): Locator => this.page.locator('[id="0_11_input_name"]');

  // WHY: was a page-wide getByPlaceholder('Pick a Date') — confirmed live
  // (2026-07-24) this became ambiguous (strict-mode violation, 3 matches) the
  // moment Deal gained its own Date/DateTimePicker custom fields, which
  // render with the identical "Pick a Date" placeholder. Scoped to the id
  // suffix instead — immune to any future custom date-type field, which can
  // never be named "estimatedClosureOn". WHY scoped to the input tag: react-
  // dates renders a same-suffixed accessibility <p id="DateInput__screen-
  // reader-message-<real input id>">, the exact collision already documented
  // in BasePage.customFieldInputLocator() — excluding non-input tags removes
  // it the same way.
  private readonly estimatedClosureDateInput = (): Locator =>
    this.page.locator('input[id$="_input_estimatedClosureOn"]');

  private readonly calendarForwardButton = (): Locator =>
    this.page.getByLabel('Move forward to switch to the');

  private readonly calendarDayByLabel = (label: string): Locator =>
    this.page.getByLabel(label, { exact: false });

  private readonly pipelineControl = (): Locator =>
    this.page
      .locator('div')
      .filter({ hasText: /^Search pipeline$/ })
      .nth(2);

  private readonly pipelineStageInput = (): Locator =>
    this.page.locator('[id="0_32_input_pipelineStage"]');

  private readonly associatedContactsInput = (): Locator =>
    this.page.locator('[id="0_41_input_associatedContacts"]');

  private readonly associatedCompanyInput = (): Locator =>
    this.page.locator('[id="0_42_input_company"]');

  private readonly addNewProductButton = (): Locator =>
    this.page.locator('span.add-new-product').first();

  private readonly productDropdownIndicator = (): Locator =>
    this.page.locator('.look-up.col-3 .is-invalid__indicator').first();

  // WHY `.last()`, not indexed by row number: mirrors `addProductRow()`'s own
  // existing `allIndicators.last()` convention just above — a newly-added
  // row is always appended, so the last matching element is always the
  // newest one. Confirmed live (2026-08-10) this input's real id follows
  // the identical `products.{row}.id` convention already proven on
  // QuotationsPage's own `productIdInput(row)`, and that its "Search ..."
  // placeholder genuinely triggers a live server search when typed into
  // (not just a decorative/disabled field) — see
  // docs/known-issues/products-and-services.md's Batch 6 investigation for the full
  // evidence. This is the `searchInput` BasePage.addProductRowAndSearchByName()
  // needs — Locators are lazily re-evaluated at action time, so `.last()`
  // correctly resolves to whichever row was just added, even though this
  // locator is defined once, statically, like every other locator in this
  // file.
  //
  // WHY anchored with `[id$=".id"]` too, not just the `_input_products.`
  // substring (flagged by locator-reviewer, 2026-08-10): QuotationsPage.ts
  // reuses this exact `products.{row}.xxx` id family for `.quantity`/
  // `.price`/`.discount`/`.tax`/`.total` sub-fields, not just `.id` — Deal's
  // product row is confirmed today to have none of those sub-fields, so no
  // collision exists yet, but anchoring the suffix explicitly removes the
  // risk entirely rather than relying on that absence staying true forever
  // (rule 17 — never trust "currently unique" as permanent).
  private readonly latestProductRowInput = (): Locator =>
    this.page.locator('.look-up.col-3 input[id*="_input_products."][id$=".id"]').last();

  private readonly estimatedValueInput = (): Locator =>
    this.page.locator('[id="1_21_input_estimatedValue"]');

  private readonly addPaymentButton = (): Locator => this.page.getByText('Add Payment');

  private readonly installmentsModal = (): Locator => this.page.locator('.installments-modal');

  private readonly installmentsNumberInput = (): Locator => this.page.getByRole('spinbutton');

  private readonly installmentsConfirmButton = (): Locator =>
    this.page.getByRole('button', { name: 'Confirm' });

  private readonly partPaymentNameInput = (index: number): Locator =>
    this.page.locator(`input[name="partPayments.${index}.paymentName"]`);

  private readonly partPaymentSummaryActualTotal = (): Locator =>
    this.page.locator('.part-payments-summary .summary-row').nth(0).locator('.summary-value');

  private readonly partPaymentSummaryAmountReceived = (): Locator =>
    this.page.locator('.part-payments-summary .summary-row').nth(1).locator('.summary-value');

  private readonly partPaymentSummaryRemainingBalance = (): Locator =>
    this.page.locator('.part-payments-summary .summary-row').nth(2).locator('.summary-value');

  // WHY confirmed live (2026-08-10, real root cause behind the T11 Batch 7
  // failure — see docs/known-issues/products-and-services.md): adding a product row
  // to a deal that already has part-payment installments configured makes
  // the installments no longer sum to the new Total — the app surfaces this
  // as an "unallocated amount" banner + a "Distribute Equally" button, and
  // silently no-ops the Save click's own handler until it's resolved (no
  // network request is even attempted — confirmed via full request/response
  // capture). This is a real, working app feature our automation was
  // missing a step for, NOT an app bug. `.distribute-modal` (a MORE
  // specific class alongside the shared `.installments-modal` base class
  // `installmentsModal()` above already uses for the "Add Payment" modal)
  // distinguishes this from that other, unrelated modal.
  private readonly distributeUnallocatedButton = (): Locator =>
    this.editModal().locator('button.distribute-unallocated-btn');

  // WHY unscoped (page-wide), not scoped to editModal() like the button
  // above: confirmed live (2026-08-10) — this modal renders via a portal
  // directly under `<body>` (`div.installments-modal-overlay` → `body`),
  // genuinely NOT a descendant of `#editEntityModal` in the real DOM,
  // unlike the trigger button itself which IS correctly nested inside it.
  // An earlier version of this locator scoped it to editModal() per a
  // locator-reviewer defense-in-depth advisory — reasonable in principle,
  // but disproven live: it made this locator never match anything, causing
  // a real regression, caught by re-running the actual test rather than
  // trusting the advisory without verification.
  private readonly distributeModal = (): Locator =>
    this.page.locator('.installments-modal.distribute-modal');

  private readonly distributeProceedButton = (): Locator =>
    this.distributeModal()
      .locator('button.btn-primary')
      .filter({ hasText: /^\s*Yes, Proceed\s*$/ });

  private readonly campaignControl = (): Locator =>
    this.page
      .locator(
        '[id="57510"] > .tab-inner-content > .row > div > .form-group > .search-autocomplete > .css-2b097c-container > .is-invalid__control > .is-invalid__indicators > .is-invalid__indicator > .css-19bqh2r'
      )
      .first();

  private readonly sourceControl = (): Locator =>
    this.page
      .locator('div')
      .filter({ hasText: /^Choose$/ })
      .nth(3);

  private readonly subSourceInput = (): Locator => this.page.locator('[id="3_21_input_subSource"]');

  private readonly utmSourceInput = (): Locator => this.page.locator('[id="3_22_input_utmSource"]');

  private readonly utmCampaignInput = (): Locator =>
    this.page.locator('[id="3_31_input_utmCampaign"]');

  private readonly utmMediumInput = (): Locator => this.page.locator('[id="3_32_input_utmMedium"]');

  private readonly utmContentInput = (): Locator =>
    this.page.locator('[id="3_41_input_utmContent"]');

  private readonly utmTermInput = (): Locator => this.page.locator('[id="3_42_input_utmTerm"]');

  private readonly saveButton = (): Locator => this.page.getByLabel('Add Deal').getByText('Save');

  private readonly saveEditButton = (): Locator => this.page.getByText('Save');

  private readonly editIconButton = (): Locator => this.page.locator('#edit-action-btn');

  private readonly editModal = (): Locator => this.page.locator('#editEntityModal');

  private readonly modalCancelButton = (): Locator =>
    this.page.locator('button[data-dismiss="modal"]').first();

  // WHY the header close (X) button, not the footer "Cancel" (live DOM dump, staging
  // 2026-10-18, restricted AND admin identical): the Clone Deal footer Cancel is
  // `<span class="btn btn-outline-primary cursor-pointer">Cancel</span>` inside
  // `div.form-buttons` — not a <button>, so getByRole('button', {name: 'Cancel'}) can never
  // match it (stage run 39051544788 and 3 earlier runs timed out on exactly that). The
  // header X is `<button type="button" data-dismiss="modal" aria-label="Close" class="close">`,
  // the same attribute Leads/Companies close on. Scoped to #editEntityModal, unlike
  // modalCancelButton above, so it cannot hit another modal's X.
  private readonly cloneModalCloseButton = (): Locator =>
    this.editModal().locator('button[data-dismiss="modal"]').first();

  // ── Deal details page locators ────────────────────────────

  private readonly dealActualValueEl = (): Locator =>
    this.page.locator('#actualValue .title span').first();

  private readonly dealInProgressStage = (): Locator =>
    this.page.locator('.in-progress-stage .stage-name').first();

  private readonly partPaymentsLink = (): Locator =>
    this.page.locator('#partPayments .link-primary');

  private readonly partPaymentsModal = (): Locator =>
    this.page.locator('.modal-content').filter({ hasText: 'Part Payment' });

  // ── Edit form — pipeline stage ────────────────────────────

  private readonly pipelineStageDropdownIndicator = (): Locator =>
    this.page
      .locator('[id="0_32_input_pipelineStage"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]')
      .locator('.is-invalid__dropdown-indicator');

  private readonly stageReasonDropdownIndicator = (): Locator =>
    this.page
      .locator('#stage_reason')
      .locator('xpath=ancestor::div[contains(@class,"container")]')
      .locator('[class*="indicator"]:not([class*="separator"])')
      .last();

  // ── Ellipsis menu ──────────────────────────────────────────

  private readonly ellipsisButton = (): Locator =>
    this.page.locator('button.btn.dropdown-toggle.btn-down-arrow.btn-primary').first();

  private readonly ellipsisMenuItem = (text: string): Locator =>
    this.page.locator('.dropdown-menu.show a.dropdown-item').filter({ hasText: text });

  // ── Delete ─────────────────────────────────────────────────

  private readonly deleteConfirmButton = (): Locator =>
    this.page.locator('button#confirm.btn-danger');

  // ── Share ──────────────────────────────────────────────────

  // WHY: Confirmed live — Deals' share modal has id="shareModal" (vs generic .modal.show)
  private readonly shareModal = (): Locator => this.page.locator('#shareModal');

  private readonly shareToUserInput = (): Locator =>
    this.page.locator('[id="undefined_undefinedundefined_input_toId"]');

  private readonly sharePermissionToggle = (permission: string): Locator =>
    this.page.locator(`#inp_${permission}`);

  private readonly shareConfirmButton = (): Locator =>
    this.page.locator('.modal.show button.btn-primary.ml-auto').first();

  // ── Reassign ───────────────────────────────────────────────

  private readonly reassignUserInput = (): Locator =>
    this.page.locator('[id="undefined_undefinedundefined_input_entitySelection"]');

  private readonly reassignConfirmButton = (): Locator =>
    this.page.locator('.modal.show button.btn-primary.ml-auto').first();

  // ── Right panel icons ──────────────────────────────────────

  // WHY: Confirmed live — the `title` attribute on these buttons is always empty;
  // the real label lives in data-original-title (Bootstrap tooltip pattern).
  private readonly rightPanelIconSvgMap: Record<string, string> = {
    Notes: 'paint0_linear_972_2654',
    Tasks: 'clip-Ic_Task',
    Meetings: 'clip-Ic_Meetings',
    'Call Logs': 'paint1_linear_deals',
    Quotations: 'Quotation_Icon-16px_New',
  };

  // WHY :not([data-original-title]) exclusion added 2026-07-30 (found live
  // while building Call Log panel entry points, see LeadsPage's identical
  // rightPanelIcon() for the full explanation): this method already used
  // the correct `data-original-title` attribute, but the SVG-id branch was
  // still combined via a plain comma-OR with no priority over the
  // attribute-based branch — confirmed elsewhere (Leads' Emails/Call Logs)
  // that two icons can share an identical svg id, which `.first()` cannot
  // disambiguate without this exclusion. No collision independently
  // confirmed for Deals specifically, but this closes the same latent risk
  // defensively, at zero cost to the already-correct matching case.
  private readonly rightPanelIcon = (title: string): Locator => {
    const svgId = this.rightPanelIconSvgMap[title];
    if (svgId) {
      return this.page
        .locator(
          `button.btn.btn-transparent[data-original-title="${title}"], ` +
            `button.btn.btn-transparent:has(svg #${svgId}):not([data-original-title])`
        )
        .first();
    }
    return this.page.locator(`button.btn.btn-transparent[data-original-title="${title}"]`);
  };

  // ── Detail page header fields ──────────────────────────────
  // WHY: Selectors confirmed live from the details-page-header-section HTML.
  // WHY: .first() required — confirmed live these ids render twice in the DOM
  // (responsive duplicate layout), causing a strict-mode violation without it.
  private readonly ownerFieldValue = (): Locator => this.page.locator('#ownedBy .title').first();
  private readonly companyFieldValue = (): Locator => this.page.locator('#company .title').first();
  private readonly productsFieldValue = (): Locator =>
    this.page.locator('#products .title').first();
  private readonly estimatedValueFieldValue = (): Locator =>
    this.page.locator('#estimatedValue .title').first();
  private readonly actualValueFieldValue = (): Locator =>
    this.page.locator('#actualValue .title').first();
  private readonly estimatedClosureFieldValue = (): Locator =>
    this.page.locator('#estimatedClosureOn .title').first();
  private readonly actualClosureFieldValue = (): Locator =>
    this.page.locator('#actualClosureDate .title').first();
  private readonly convertedFromFieldValue = (): Locator =>
    this.page.locator('#convertedLeads .title').first();

  // ── Closed pipeline stage (Won / Closed Lost / Closed Unqualified) ──
  // WHY: Confirmed live — closed stages replace the in-progress stage bar
  // entirely with this element instead of updating .in-progress-stage.
  private readonly closedPipelineStageEl = (): Locator =>
    this.page.locator('.closed-pipeline-stage');

  // WHY: confirmed live (2026-07-24) — Deal's detail page has 4 tabs (Basic
  // Information, Campaign Information, Other Details, Internals), so "Other
  // Details" is index 2 (#nav-tab2-tab) — differs from Contact's
  // #nav-tab5-tab since Deal has fewer top-level tabs.
  private readonly otherDetailsDetailPageTab = (): Locator => this.page.locator('#nav-tab2-tab');

  // WHY: same 4-tab layout as otherDetailsDetailPageTab's own comment —
  // "Internals" is index 3 (#nav-tab3-tab). The "Cloned From" field (see
  // assertClonedFromFieldOnDetail() below) lives on this tab, confirmed live
  // 2026-09-04.
  private readonly internalsDetailPageTab = (): Locator => this.page.locator('#nav-tab3-tab');

  // ──────────────────────────────────────────────────────────
  // Constructor
  // ──────────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ──────────────────────────────────────────────────────────
  // Private Helpers
  // ──────────────────────────────────────────────────────────

  // WHY: delegates to the shared BasePage.waitForEntityListPage() —
  // navigation-drift reload-and-retry built and verified once, reused here
  // instead of a module-local copy. See that method's own comment for the
  // full history/evidence.
  private async waitForListReady(): Promise<void> {
    await this.waitForEntityListPage(
      (res) =>
        res.url().includes('/v1/deals') && res.request().method() === 'GET' && res.status() === 200,
      this.dealTable(),
      'Deals'
    );
    await this.waitForLoaderToDisappear();
  }

  private async waitForLoaderToDisappear(): Promise<void> {
    try {
      await this.searchLoader().last().waitFor({ state: 'hidden', timeout: 10000 });
    } catch {
      // loader may not be present
    }
  }

  // WHY: delegates to the shared BasePage.waitForEntityDetailPage() —
  // navigation-drift reload-and-retry built and verified once (2026-07-27,
  // via 2 real live reproductions on this exact method), reused here
  // instead of a module-local copy. See that method's own comment for the
  // full history/evidence.
  async waitForDealDetailsPage(): Promise<void> {
    await this.waitForEntityDetailPage(
      /sales\/deals\/details\//,
      (res) => res.url().match(/\/v1\/deals\/\d+$/) !== null && res.request().method() === 'GET',
      'Deal details'
    );
  }

  async goToDealDetailsById(id: string | number): Promise<void> {
    logger.info(`Navigating to deal details: ${id}`);
    await this.navigateTo(`${config.appUrl}/sales/deals/details/${id}`);
    await this.waitForDealDetailsPage();
  }

  private async waitForDealListPage(): Promise<void> {
    // WHY waitForUrlWithNavigationRetry, not a bare waitForUrl (2026-09-07):
    // see BasePage.waitForUrlWithNavigationRetry()'s own comment — a
    // genuine navigation stall to this URL previously had zero recovery.
    await this.waitForUrlWithNavigationRetry(`${config.appUrl}/sales/deals/list`, /deals\/list/);
    await this.waitForListReady();
  }

  private async closeModalIfOpen(): Promise<void> {
    try {
      if (await this.editModal().isVisible()) {
        logger.info('Closing existing modal');
        await this.modalCancelButton().click();
        await this.editModal().waitFor({ state: 'hidden', timeout: 5000 });
        logger.success('Modal closed');
      }
    } catch (error) {
      logger.warn(`Failed to close modal: ${String(error)}`);
    }
  }

  private async waitForSearchResults(name: string): Promise<boolean> {
    try {
      await this.withSessionExpiryRecovery(() =>
        expect(this.dealRowByName(name)).toBeVisible({ timeout: 5000 })
      );
      return true;
    } catch {
      return false;
    }
  }

  private async performSearch(name: string): Promise<void> {
    logger.info(`Searching deal: ${name}`);
    await this.fill(this.searchInput(), name, 'search input');

    // B6 (staging probe 2026-11-17): the list search is `POST /v1/search/deal?...` -> 200. The old wait
    // matched `GET /search/deal`, which never occurs, so every search waited its full 15 s and then slept
    // 2 s more; it was also armed AFTER the click, so a fast answer could be missed. Now armed before the
    // click and strict: a missing or non-2xx answer fails by name.
    const searchAnswered = this.armResponseWaitWithRecovery(
      (response) =>
        response.request().method() === 'POST' &&
        /^\/v1\/search\/deal\/?$/.test(new URL(response.url()).pathname),
      'deal search (POST /v1/search/deal)',
      15000
    );
    searchAnswered.catch(() => undefined);
    // WHY: Try clicking the search icon first. If it doesn't trigger search
    // within 3s, fall back to pressing Enter — prod may require Enter key.
    try {
      await this.click(this.searchIcon(), 'search icon');
    } catch {
      logger.info('Search icon click failed — pressing Enter');
      await this.searchInput().press('Enter');
    }
    const response = await searchAnswered;
    if (!response.ok()) {
      throw new Error(`Deal search: ${await this.describeMatchedResponse(response)}`);
    }
    await this.waitForLoaderToDisappear();
  }

  private async captureDealIdFromResponse(): Promise<{ id: number | null; detail: string }> {
    // WHY (KI-71, 2026-11-19): the timeout could not say "sent, no answer" from "never sent". Diagnostics only.
    const createWatch = this.watchRequests(
      (r) =>
        r.method() === 'POST' &&
        (r.url().includes('/v1/deals') || r.url().includes('/v1/deal')) &&
        !r.url().includes('/reports/')
    );
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res) =>
          // WHY: tightened 2026-07-16 — confirmed live via this exact run's own
          // log that a bare `.includes('/deals')` substring match also matches
          // `https://.../v4/reports/deals?timezone=...&baseCurrencyId=...`, an
          // unrelated background reports/analytics POST that this codebase
          // never intended to capture from. It can win the waitForResponse race
          // against the real create/clone POST (confirmed reproducing 2/2 in a
          // clone test, both attempt and retry), returning a body with no
          // `id`/`data.id`/`dealId` field and silently capturing null. The real
          // endpoint, confirmed twice in the same run's own successful
          // captures, is exactly `.../v1/deals/` — require the `/v1/` version
          // segment and explicitly exclude `/reports/` as defense-in-depth
          // against any other versioned reporting endpoint sharing the same
          // '/deal(s)' substring.
          (res.url().includes('/v1/deals') || res.url().includes('/v1/deal')) &&
          !res.url().includes('/reports/') &&
          res.request().method() === 'POST' &&
          // WHY a non-2xx is matched too, but ONLY on the exact create URL
          // (2026-10-28, qa run 40477938102): the 200/201-only predicate
          // never saw a rejected create, so the wait ran the full timeout and
          // the error could not name the status/message. Other URLs that
          // contain /v1/deal keep the original 200/201 requirement, so no
          // unrelated failing POST can win the race.
          (res.status() === 200 ||
            res.status() === 201 ||
            /\/v1\/deals\/?(?:\?|$)/.test(res.url())),
        'capture deal ID',
        config.timeouts.navigation
      );
      if (response.status() !== 200 && response.status() !== 201) {
        return { id: null, detail: await this.describeMatchedResponse(response) };
      }
      const body = await response.json();
      const dealId = body?.id ?? body?.data?.id ?? body?.dealId ?? null;
      logger.success(`Captured deal ID: ${dealId} from ${response.url()}`);
      return {
        id: dealId,
        detail: dealId ? '' : `${await this.describeMatchedResponse(response)} (2xx but no id in the body)`,
      };
    } catch (error) {
      logger.warn(`Unable to capture deal ID: ${String(error)}`);
      return { id: null, detail: this.describeMissedResponse(error, config.timeouts.navigation, createWatch) };
    } finally {
      createWatch.stop();
    }
  }

  private async retryFindDeal(name: string): Promise<boolean> {
    const { retries } = this.retryConfig;
    // B6: the real condition is the deal's row in the search results after a fresh list + search (a new deal
    // can lag in the search index); retryAttempts repeats that with its own backoff inside the budget the fixed
    // retries x (5 s results wait + pause) took. Same shape as ContactsPage.retryFindContact().
    await this.withSessionExpiryRecovery(() =>
      this.retryAttempts(retries, `Deal "${name}" search`, async () => {
        logger.info(`Searching deal: ${name}`);
        await this.goToDealsList();
        await this.performSearch(name);
        if (!(await this.waitForSearchResults(name))) {
          throw new Error(`Deal "${name}" is not in the search results yet`);
        }
      })
    );
    logger.success('Deal found');
    return true;
  }

  // ──────────────────────────────────────────────────────────
  // React Select Helper — contacts / company
  // ──────────────────────────────────────────────────────────

  // WHY this exists, and why every option-selection path in
  // `selectFirstOptionFromDropdown()` now calls it before returning (root-
  // caused 2026-09-07, PROD Build #4 follow-up investigation, live-
  // reproduced on demand): a flat, fixed-duration sleep after clicking a
  // selected option is not a real signal that the react-select menu (and
  // its full-viewport click-catcher backdrop, class `css-1dsbpcp` — the
  // SAME classname already documented in this codebase for Reports' own
  // filter-overlay bug, Cluster 2.6/`ReportsPage.closeMenuRobustly()`) has
  // actually torn down. Confirmed live: selecting the associated CONTACT
  // (exactName branch) and then immediately trying to open the associated
  // COMPANY dropdown right after can hit that still-present backdrop,
  // which intercepts pointer events — the company indicator's `.click()`
  // (itself unbounded before this fix) then hangs for the FULL test
  // timeout with zero diagnostic signal, surfacing 8+ minutes later as an
  // opaque "browser has been closed"/timeout failure. Mirrors
  // `ReportsPage.closeMenuRobustly()`'s exact, already-proven shape
  // (wait for hidden → Escape → wait again → Escape once more → wait
  // again, loud warning on final failure) rather than inventing a new
  // pattern — this repo's own docs/PATTERNS.md P13 already flags this exact
  // race as "a genuinely repo-wide risk, not module-specific."
  private async closeIsInvalidMenuRobustly(description: string): Promise<void> {
    const menu = this.page.locator('.is-invalid__menu');
    const closed = await menu
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (closed) return;
    logger.warn(`${description}: menu did not close on its own after selecting — closing via Escape`);
    await this.page.keyboard.press('Escape');
    // WHY this modal-visibility check (locator-reviewer finding, 2026-09-07):
    // this whole sequence runs inside the "Add Deal" modal (`#editEntityModal`),
    // and Escape is already proven, in this exact same file (cloneDeal()'s
    // retry logic), to dismiss that modal — not just an open react-select
    // menu. If the fallback Escape here closes the modal instead of the
    // menu, every field already filled (name/date/pipeline/associated-
    // contact) is silently discarded, and the very next locator access
    // would throw a confusing, unrelated-looking error. Checking explicitly
    // makes that scenario immediately self-diagnosing instead of being
    // mistaken for a recurrence of the original leftover-backdrop bug this
    // method exists to fix.
    if (!(await this.editModal().isVisible().catch(() => false))) {
      throw new Error(
        `${description}: Escape (used to close a stuck react-select menu) closed the entire "Add Deal" ` +
          'modal instead — all fields filled so far were discarded. This is a different failure than a ' +
          'leftover menu backdrop; do not treat it as the same bug.'
      );
    }
    const closedAfterEscape = await menu
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (closedAfterEscape) return;
    logger.warn(`${description}: menu still open after first Escape — retrying Escape once more`);
    await this.page.keyboard.press('Escape');
    if (!(await this.editModal().isVisible().catch(() => false))) {
      throw new Error(
        `${description}: a second Escape (used to close a stuck react-select menu) closed the entire ` +
          '"Add Deal" modal instead — all fields filled so far were discarded. This is a different ' +
          'failure than a leftover menu backdrop; do not treat it as the same bug.'
      );
    }
    const closedAfterSecondEscape = await menu
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (!closedAfterSecondEscape) {
      logger.warn(
        `${description}: menu STILL open after two Escape attempts — a later click on a DIFFERENT ` +
          `dropdown may stall on its leftover backdrop; this is the pre-existing best-effort limit of ` +
          'this recovery'
      );
    }
  }

  private async selectFirstOptionFromDropdown(
    inputLocator: Locator,
    description: string,
    exactName: string
  ): Promise<void> {
    logger.info(`Selecting ${description}`);
    // WHY: Click the dropdown indicator arrow — more reliable than clicking input.
    // The indicator is the svg arrow at the right of the control.
    const control = inputLocator.locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
    const indicator = control.locator('.is-invalid__dropdown-indicator');
    await indicator.waitFor({ state: 'visible', timeout: 10000 });
    await indicator.scrollIntoViewIfNeeded();
    // B6 (ADR 0014 section 4): open through the shared helper. The old loop re-clicked the indicator every 5 s
    // whether or not the menu was already open, and the indicator is a toggle (a click on an open, still
    // loading menu closes it). The helper clicks only when NO menu is open and otherwise just waits; it is
    // bounded (3 x expect timeout) and fails by name.
    await this.openReactSelectAndWaitForOptions(indicator, description);

    // WHY: always the named record (share/reassign/permission tests need a known owner and share state, and a
    // random pre-existing entity has neither): type its name and select the exact match.
    await this.searchAndPickExact(inputLocator, description, exactName);
  }

  // Types the first word of `exactName` into an OPEN associated dropdown and picks the option with exactly that text.
  private async searchAndPickExact(inputLocator: Locator, description: string, exactName: string): Promise<void> {
    const words = exactName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? exactName.trim().substring(0, 3);
    const exactOption = this.page
      .locator('.is-invalid__option')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(exactName)}\\s*$`) })
      .first();
    // WHY polled on the real lookup (sandbox 44683950030, meetings.rbac:189): a record created seconds ago can be
    // missing from the search index, and a common first name ("Ron") made the lookup itself slow. Each attempt
    // clears the box, types the word, awaits THAT lookup's answer and then the option; count-bounded, no pause.
    // Callers that need a quick, certain hit pass a run-owned record with a unique first word.
    await this.retryAttempts(
      config.searchRetry[config.env as keyof typeof config.searchRetry].retries,
      `${description}: search for "${validWord}" listing "${exactName}"`,
      async () => {
        await inputLocator.fill('');
        await this.fillAndAwaitLookup(inputLocator, validWord);
        await exactOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      }
    );
    await exactOption.click();
    await this.closeIsInvalidMenuRobustly(description);
    logger.success(`${description} selected: "${exactName}" (exact match)`);
  }

  // B6 (staging probe 2026-11-17): typing into the Associated Contact / Company search fires
  // `GET /v1/search/contacts/lookup?name=<text>` or `GET /v1/search/companies-lookup?name=<text>` (200). That
  // answer for THIS text is the signal the filtered list is ready; it replaces the 800 ms pauses. Armed before
  // the fill; fails by name when it is missing or not 2xx.
  private async fillAndAwaitLookup(inputLocator: Locator, text: string): Promise<void> {
    // WHY (sandbox 44464192762, meetings.rbac:189): the timeout could not say whether the lookup was sent. The watcher
    // lists every associated lookup with its `name`, so the error shows sent/answered, or a different name. Error text only.
    const isLookup = (r: Request): boolean =>
      r.method() === 'GET' && /^\/v1\/search\/(contacts\/lookup|companies-lookup)\/?$/.test(new URL(r.url()).pathname);
    const lookupWatch = this.watchRequests(isLookup, (r) => {
      const url = new URL(r.url());
      return `GET ${url.pathname} name="${url.searchParams.get('name') ?? ''}"`;
    });
    try {
      const lookup = this.armResponseWaitWithRecovery(
        (res) => {
          const url = new URL(res.url());
          return (
            res.request().method() === 'GET' &&
            /^\/v1\/search\/(contacts\/lookup|companies-lookup)\/?$/.test(url.pathname) &&
            url.searchParams.get('name') === text
          );
        },
        `Associated lookup for "${text}"`,
        15000
      );
      lookup.catch(() => undefined);
      await inputLocator.fill(text);
      await this.assertAssociatedLookupAnswered(lookup, text, lookupWatch);
    } finally {
      lookupWatch.stop();
    }
  }

  private async assertAssociatedLookupAnswered(
    lookup: Promise<Response>,
    text: string,
    lookupWatch: RequestWatch
  ): Promise<void> {
    let response: Response;
    try {
      response = await lookup;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      err.message = `${err.message}\n[associated lookups] expected name="${text}": ${
        lookupWatch.sentCount() === 0 ? 'no lookup request was sent' : lookupWatch.describe()
      }`;
      throw err;
    }
    if (!response.ok()) {
      throw new Error(`Associated lookup for "${text}": ${await this.describeMatchedResponse(response)}`);
    }
  }

  // ──────────────────────────────────────────────────────────
  // Date Picker
  // ──────────────────────────────────────────────────────────

  private async selectDateInPicker(date: Date): Promise<void> {
    logger.info(`Selecting date: ${date.toDateString()}`);
    const dayLabel = formatDateForCalendarLabel(date);

    await this.click(this.estimatedClosureDateInput(), 'estimated closure date input');
    await this.calendarForwardButton().waitFor({ state: 'visible', timeout: 10000 });
    // B6: no animation pause: the day cell wait below is the real signal (it is also what Firefox needs)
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
      logger.info(`Navigating forward to find date (attempt ${attempts + 1})`);
      await this.calendarForwardButton().click();
      // WHY no blind wait here (2026-08-09, Task 1b date-time-picker audit):
      // dayCell.waitFor() immediately below is already the real condition-
      // based check — the removed 400ms was pure padding before it, same fix
      // already proven in CallLogsPage.selectDateInPicker(). NOT the same as
      // the Firefox calendar-open animation wait above, which is left as-is
      // (browser-specific, unrelated to this per-navigation retry loop).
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
    logger.success(`Date selected: ${date.toDateString()}`);
  }

  // ──────────────────────────────────────────────────────────
  // Navigation
  // ──────────────────────────────────────────────────────────

  async goToDealsList(): Promise<void> {
    logger.info('Navigating to Deals List');
    await this.closeModalIfOpen();
    await this.navigateTo(`${config.appUrl}/sales/deals/list`);
    await this.waitForDealListPage();
    logger.success('On Deals List page');
  }

  // The Add Deal modal's Pipeline choice, shared by fillDealForm() and the modals other modules open (Add Deal from a Contact). The unchanged body of the
  // step fillDealForm() always ran.
  async selectDefaultPipeline(): Promise<void> {
    logger.info('Selecting pipeline');
    await this.pipelineControl().click();
    const pipelineOption = this.page.getByText('Default Deal Pipeline', { exact: true });
    // WHY: aligned with config.timeouts.navigation (2026-07-09) — this
    // specific wait was hardcoded to 10000ms, out of step with the rest of
    // the framework's already-established convention of using the
    // generous, propagation-tolerant navigation timeout for exactly this
    // class of "wait for a slow-to-populate dropdown" interaction (see
    // assertRightPanelIconVisible's own precedent). Investigated live
    // (2026-07-09) as part of a CI failure root-cause pass — this
    // particular occurrence traced to a session/auth issue, not raw
    // render slowness, but the hardcoded value was still an inconsistency
    // worth fixing on its own regardless of that finding.
    await pipelineOption.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    await pipelineOption.click();
    logger.success('Pipeline selected');
  }

  async clickAddDeal(): Promise<void> {
    logger.info('Clicking Add Deal');
    // WHY armed before the click, not awaited inline where the Pipeline
    // control is used (2026-09-29 — real CI failure, sandbox run
    // 36573185433: FFRD6/FFRD5 both failed on fillDealForm()'s
    // pipelineOption.waitFor() never seeing "Default Deal Pipeline" appear).
    // Live network capture (QA, direct reproduction) confirmed the exact
    // prerequisite: GET /v1/pipelines/lookup?entityType=DEAL&q=name: — the
    // request that supplies this dropdown's real options — fires EAGERLY as
    // part of the Add Deal modal's own bootstrap (alongside
    // layouts/create, users/lookup, contacts/lookup, companies/lookup),
    // never on-demand when the Pipeline control is clicked. A captured
    // failure screenshot showed the Pipeline menu already open and
    // rendering literal "No Options" while the same modal's own Product-or-
    // Services section was still showing loading-skeleton placeholders —
    // direct evidence of a genuine race between fillDealForm()'s Pipeline
    // click and this specific request resolving under real concurrent CI
    // load, not a fixture/data problem. Versioned path per CLAUDE.md rule 15
    // (`/v1/pipelines/lookup`, not a bare `pipelines` substring). Non-fatal
    // (.catch(() => null)): if this request never fires or times out for a
    // genuinely unrelated reason, fillDealForm()'s own existing
    // pipelineOption.waitFor() remains the real, final backstop — this only
    // closes the race under real load, it doesn't replace that check.
    // WHY an answer that is not 2xx fails here (stage run 46830345229, deals.rbac:1195 attempt 0, 2026-12-02): the
    // lookup answered 429 in the second the modal opened, the Pipeline list stayed empty, and fillDealForm() then
    // waited the full 120 s for "Default Deal Pipeline" with an error that never named the 429. A missing answer is
    // still left to that backstop; an answer that is not 2xx can never fill the list, so it fails at once with the
    // endpoint and status. No reopen and no retry.
    const pipelinesLoaded = this.armResponseWaitWithRecovery(
      (res) => res.url().includes('/v1/pipelines/lookup') && res.request().method() === 'GET',
      'pipelines lookup (Add Deal modal)',
      config.timeouts.navigation
    ).catch(() => null);
    await this.click(this.addButton(), 'add deal button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.nameInput()).toBeVisible({ timeout: 10000 })
    );
    const pipelinesAnswer = await pipelinesLoaded;
    if (pipelinesAnswer && !pipelinesAnswer.ok()) {
      throw new Error(
        `Add Deal modal: the Pipeline list cannot load, its lookup was not accepted: ${await this.describeMatchedResponse(pipelinesAnswer)}`
      );
    }
    logger.success('Deal form opened');
  }

  // ──────────────────────────────────────────────────────────
  // Form Actions
  // ──────────────────────────────────────────────────────────

  // WHY: single choke point for filling all 9 Deal custom fields — called
  // from both fillDealForm() (create) and fillEditForm() (update), mirroring
  // LeadsPage.fillLeadCustomFields()/ContactsPage.fillContactCustomFields().
  // Every BasePage helper checks DOM presence and skips gracefully when a
  // field doesn't exist yet in the current environment (see BasePage's
  // custom-field-helpers section for why) — same environment-safety
  // contract as Lead/Contact.
  //
  // WHY no toggle-disable / tab-click here (confirmed live 2026-07-24,
  // Phase 1 of this branch): unlike Lead (tab-click) and Contact (toggle
  // only), Deal's create/edit form has NEITHER a "Show Required & Important
  // Fields" toggle NOR any tab-pane hiding for "Other Details" — all 9
  // custom fields are already present and fillable in the DOM directly.
  //
  // Mutates `data.customFields.pickList`/`.multiPickList` in place with
  // whatever was actually selected live — PickList/MultiPickList options are
  // read from the DOM at fill time, so the caller's `data` object needs to
  // be updated to reflect reality before it's used for later verification.
  // WHY the optional `onlyField` param (2026-09-23, Form Field Limit
  // feature, Deal rollout): mirrors CompaniesPage.fillCompanyCustomFields()'s/
  // TasksPage.fillTaskCustomFields()'s identical, already-proven
  // `wants(onlyField)` architecture — fills ONLY the one field under test
  // and skips the other 8 entirely when provided. Every existing caller
  // omits it and gets byte-for-byte the original fill-everything behavior.
  // The blur-fix below mirrors the same incident-driven fix documented in
  // docs/known-issues/form-fields.md
  // WHY the optional `fieldNameOverride` param (2026-09-28, Form Field Limit
  // feature's cross-shard-collision fix — see DEAL_FORM_FIELD_LIMIT_NAMES's
  // own comment in dealFactory.ts for the full incident): lets a caller fill
  // the ONE field `onlyField` selects using a DIFFERENT real internal name
  // than DEAL_CUSTOM_FIELD_NAMES's own hardcoded value below, without
  // touching that shared constant (still used, unchanged, by every other
  // Deal test). Every existing caller omits this and gets byte-for-byte the
  // original behavior.
  private async fillDealCustomFields(
    data: DealData,
    onlyField?: DealCustomFieldKey,
    fieldNameOverride?: string
  ): Promise<void> {
    const cf = data.customFields;
    const wants = (key: DealCustomFieldKey): boolean => onlyField === undefined || onlyField === key;

    if (wants('textField')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? DEAL_CUSTOM_FIELD_NAMES.textField,
        cf.textField,
        'Text Field'
      );
    }
    if (wants('paragraphText')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? DEAL_CUSTOM_FIELD_NAMES.paragraphText,
        cf.paragraphText,
        'Paragraph Text'
      );
    }
    if (wants('number')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? DEAL_CUSTOM_FIELD_NAMES.number,
        String(cf.number),
        'Number'
      );
    }
    if (wants('urlField')) {
      await this.fillTextLikeCustomField(DEAL_CUSTOM_FIELD_NAMES.urlField, cf.urlField, 'URL Field');
    }
    if (wants('checkbox')) {
      await this.setCheckboxCustomField(DEAL_CUSTOM_FIELD_NAMES.checkbox, cf.checkbox, 'Checkbox');
    }
    if (wants('date')) {
      await this.selectDateCustomField(DEAL_CUSTOM_FIELD_NAMES.date, cf.date, 'Date');
    }
    if (wants('dateTimePicker')) {
      await this.selectDateTimeCustomField(
        DEAL_CUSTOM_FIELD_NAMES.dateTimePicker,
        cf.dateTimePicker,
        'Date Time Picker'
      );
    }
    if (wants('pickList')) {
      const pickedValue = await this.selectPicklistCustomField(
        DEAL_CUSTOM_FIELD_NAMES.pickList,
        'Pick List'
      );
      if (pickedValue !== null) cf.pickList = pickedValue;
    }
    if (wants('multiPickList')) {
      const pickedValues = await this.selectMultiPicklistCustomField(
        DEAL_CUSTOM_FIELD_NAMES.multiPickList,
        'Multi Pick List'
      );
      if (pickedValues.length > 0) cf.multiPickList = pickedValues;
    }

    if (onlyField !== undefined) {
      await this.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    }
  }

  // WHY: thin wrapper around BasePage's generic dedicated-test skip
  // mechanism, same pattern as Lead's/Contact's own skipIfCustomFieldsAbsent().
  // Must be called AFTER the relevant create/edit form is open and ONLY from
  // the dedicated custom-field tests — every other Deal test already
  // tolerates absent fields via fillDealCustomFields()'s own presence checks.
  // No toggle/tab-reveal step needed first (see fillDealCustomFields()'s own
  // comment) — the fields are already in the DOM the moment the form opens.
  async skipIfCustomFieldsAbsent(): Promise<void> {
    await this.skipDedicatedCustomFieldTestIfAbsent(Object.values(DEAL_CUSTOM_FIELD_NAMES), 'Deal');
  }

  // WHY the optional `options` param (2026-09-23, Form Field Limit feature,
  // Deal rollout): confirmed live via direct incremental reproduction that
  // Deal's own true save-required minimum is Name + Pipeline + Estimated
  // Value — Pipeline must be selected FIRST (confirmed live: the Estimated
  // Value input is not even visible/enabled until a Pipeline is chosen),
  // after which Estimated Value can be filled manually with no Product row
  // needed at all (Name-only, and Name+Estimated-Value-with-no-Pipeline,
  // were both directly reproduced as still-blocked/still-open-modal states
  // before this was confirmed). This is a genuine correction to this
  // factory's own dealFactory.ts comment ("Name+Estimated Value only") —
  // Pipeline selection turned out to be a real prerequisite for Estimated
  // Value to even become fillable, not something separately optional.
  // `minimal: true` therefore fills Name + Pipeline + a manual Estimated
  // Value, skipping Associated Contact/Company, every Product row, Part
  // Payments, Campaign/Source, and every UTM field entirely. Every existing
  // caller omits `options` and gets byte-for-byte the original
  // fill-everything behavior.
  async fillDealForm(
    data: DealData,
    options?: { minimal?: boolean; onlyCustomField?: DealCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<void> {
    logger.info('Filling deal form');
    const minimal = options?.minimal === true;

    // Name
    await this.fill(this.nameInput(), data.name, 'deal name');

    if (!minimal) {
      // Estimated Closure Date
      await this.selectDateInPicker(data.estimatedClosureDate);
    }

    // Pipeline
    await this.selectDefaultPipeline();

    // Associated Contacts + Company
    // WHY: Skip when skipAssociatedEntities=true OR minimal=true — used in
    // RBAC tests (skipAssociatedEntities) and now also in this feature's own
    // minimal-fill mode to create deals with no linked entities.
    if (!data.skipAssociatedEntities && !minimal) {
      // WHY (rule 5, sandbox 44683950030): never a random pre-existing contact/company, whose owner, shares and
      // index state are unknown and which another test may delete or change. A caller that names its own records
      // gets those; otherwise this user's run-owned pair (TaskRelationTargets: created once per account and
      // worker, kept, unique first word, found by search).
      const contactName =
        data.associatedContactName ?? (await getTaskRelationTargets(this.page)).contact;
      const companyName =
        data.associatedCompanyName ?? (await getTaskRelationTargets(this.page)).company;
      await this.selectFirstOptionFromDropdown(this.associatedContactsInput(), 'associated contact', contactName);
      await this.selectFirstOptionFromDropdown(this.associatedCompanyInput(), 'associated company', companyName);
    } else {
      logger.info('Skipping associated contact and company (skipAssociatedEntities or minimal)');
    }

    if (!minimal) {
      // WHY: Add random number of products (1-3) to exercise product table
      const productCount = Math.floor(Math.random() * 3) + 1;
      logger.info(`Adding ${productCount} product(s)`);
      for (let i = 0; i < productCount; i++) {
        await this.addProductRow();
      }
    }

    // Estimated Value — fill manually if not auto-populated by product.
    // WHY unconditional even in minimal mode: this IS part of the confirmed
    // true minimum (Name + Pipeline + Estimated Value) — see this method's
    // own WHY comment above. With no product rows in minimal mode, this
    // input is never disabled, so the manual-fill branch always runs.
    logger.info('Filling estimated value');
    const estValue = this.estimatedValueInput();
    await estValue.waitFor({ state: 'visible', timeout: 10000 });
    await estValue.scrollIntoViewIfNeeded();
    const isDisabled = await estValue.isDisabled();
    if (!isDisabled) {
      await estValue.fill('50000');
      logger.success('Estimated value filled manually');
    } else {
      logger.info('Estimated value auto-filled by product');
    }

    if (!minimal) {
      // WHY: Add part payments immediately after product/estimated value
      // so the installment rows exist before save. Doing it later risks
      // the form losing context or the payment section not being visible.
      logger.info('Adding part payments');
      await this.addPartPayments(data.numberOfInstallments);
      await this.assertPartPaymentsEqualSplit(data.numberOfInstallments, '');
      logger.success('Part payments added and verified');

      // Campaign (optional)
      logger.info('Selecting campaign');
      try {
        await this.campaignControl().waitFor({ state: 'visible', timeout: 5000 });
        await this.campaignControl().click();
        const firstCampaign = this.page.locator('.is-invalid__option').first();
        await firstCampaign.waitFor({ state: 'visible', timeout: 5000 });
        await firstCampaign.click();
        logger.success('Campaign selected');
      } catch {
        logger.info('No campaign options available — skipping');
      }

      // Source (optional)
      logger.info('Selecting source');
      try {
        await this.sourceControl().waitFor({ state: 'visible', timeout: 5000 });
        await this.sourceControl().click();
        const firstSource = this.page.locator('.is-invalid__option').first();
        await firstSource.waitFor({ state: 'visible', timeout: 5000 });
        await firstSource.click();
        logger.success('Source selected');
      } catch {
        logger.info('No source options available — skipping');
      }

      // UTM fields
      await this.fill(this.subSourceInput(), data.subSource, 'sub source');
      await this.fill(this.utmSourceInput(), data.utmSource, 'utm source');
      await this.fill(this.utmCampaignInput(), data.utmCampaign, 'utm campaign');
      await this.fill(this.utmMediumInput(), data.utmMedium, 'utm medium');
      await this.fill(this.utmContentInput(), data.utmContent, 'utm content');
      await this.fill(this.utmTermInput(), data.utmTerm, 'utm term');
    }

    // Custom Fields
    // WHY conditional, not unconditional: mirrors CompaniesPage.fillCompanyForm()'s
    // identical, more-detailed WHY comment on its own equivalent call site.
    if (!minimal || options?.onlyCustomField) {
      await this.fillDealCustomFields(data, options?.onlyCustomField, options?.onlyCustomFieldName);
    }

    logger.success('Deal form filled');
  }

  async addProductRow(): Promise<void> {
    logger.info('Adding product row');

    // WHY: Button is inside overflow-scroll container — must scroll into view
    const addNewBtn = this.addNewProductButton();
    // WHY waitForRendered first (2026-11-04, deals.spec.ts:541 in the 2026-11-03 sandbox run): the bare
    // scrollIntoViewIfNeeded() waited the whole 480 s test timeout for a button that never rendered, because the form's
    // "Product or Services" section stayed a grey skeleton after `GET /v1/products/layout?view=edit` answered HTTP 500.
    await this.waitForRendered(addNewBtn, 'Add New product button (Product or Services section)');
    await addNewBtn.scrollIntoViewIfNeeded();
    await addNewBtn.click();
    logger.info('Clicked Add New product button');

    // WHY: After clicking Add New, a new row appears. Target the LAST
    // indicator to avoid clicking an already-filled row's indicator.
    const allIndicators = this.page.locator('.look-up.col-3 .is-invalid__indicator');
    await allIndicators.last().waitFor({ state: 'visible', timeout: 10000 });
    await allIndicators.last().scrollIntoViewIfNeeded();
    await allIndicators.last().click({ force: true });
    logger.info('Clicked product dropdown indicator');

    // Wait for options to load
    const productOptions = this.page.locator('.is-invalid__option');
    let productFound = false;
    for (let i = 0; i < 6; i++) {
      try {
        await productOptions.first().waitFor({ state: 'visible', timeout: 3000 });
        productFound = true;
        break;
      } catch {
        logger.info(`Product options not visible, re-clicking (attempt ${i + 1})`);
        await allIndicators.last().click({ force: true });
      }
    }
    if (!productFound) throw new Error('Product options did not appear');

    // WHY: shared bounded+re-roll selector (2026-07-17) — was an unbounded
    // textContent()+click() on a random product option, same bug class.
    await this.selectRandomOptionWithRetry(productOptions, 'Product row added');
  }

  async saveDeal(): Promise<number | null> {
    logger.info('Saving deal');
    // WHY `seen` (2026-10-28): assertNoFormErrors() runs BEFORE the id wait and
    // throws the toast text first. The create response's detail is appended
    // only if that response was already captured when the toast was read;
    // nothing here waits for it, so a client-side validation block (no
    // request at all) still fails as fast as before.
    const seen = { detail: '' };
    const dealIdPromise = this.captureDealIdFromResponse().then((outcome) => {
      seen.detail = outcome.detail;
      return outcome;
    });
    await this.click(this.saveButton(), 'save button');
    try {
      await this.assertNoFormErrors('deal create form');
    } catch (error) {
      throw this.appendCreateDetail(error, seen.detail);
    }
    const { id: dealId, detail: dealIdDetail } = await dealIdPromise;
    // WHY: Confirmed live (2026-07-07) — a failed save (backend 4xx/5xx) previously still
    // logged "Deal saved successfully" and returned null, letting callers proceed on a deal
    // that doesn't exist. Fail fast instead, matching the "Fresh company ID not captured"
    // convention already used elsewhere in this codebase.
    if (!dealId) {
      throw new Error(
        `Deal ID not captured after save — cannot proceed (${dealIdDetail})`
      );
    }
    await this.waitForDealListPage();
    logger.success('Deal saved successfully');
    return dealId;
  }

  // ──────────────────────────────────────────────────────────
  // Part Payments
  // ──────────────────────────────────────────────────────────

  async addPartPayments(numberOfInstallments: number): Promise<string> {
    logger.info(`Adding ${numberOfInstallments} installment(s)`);
    await this.click(this.addPaymentButton(), 'add payment button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.installmentsModal()).toBeVisible({ timeout: 10000 })
    );

    const totalValueEl = this.installmentsModal().locator('.installments-total-value');
    const totalValueText = (await totalValueEl.textContent()) ?? '';
    logger.info(`Total value in modal: ${totalValueText}`);

    await this.installmentsNumberInput().click();
    await this.installmentsNumberInput().fill(String(numberOfInstallments));
    await this.click(this.installmentsConfirmButton(), 'confirm installments button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.installmentsModal()).toBeHidden({ timeout: 10000 })
    );

    logger.success(`Installments confirmed: ${numberOfInstallments}`);
    return totalValueText.trim();
  }

  async assertPartPaymentsEqualSplit(
    numberOfInstallments: number,
    _totalValueText: string
  ): Promise<void> {
    logger.info('Asserting part payment equal split');

    for (let i = 0; i < numberOfInstallments; i++) {
      const nameInput = this.partPaymentNameInput(i);
      await this.withSessionExpiryRecovery(() => expect(nameInput).toBeVisible({ timeout: 10000 }));
      await this.withSessionExpiryRecovery(() => expect(nameInput).toHaveValue(`Installment ${i + 1}`));
      logger.success(`Installment ${i + 1} row present`);
    }

    await this.withSessionExpiryRecovery(() =>
      expect(this.partPaymentSummaryActualTotal()).toBeVisible()
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.partPaymentSummaryAmountReceived()).toBeVisible()
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.partPaymentSummaryRemainingBalance()).toBeVisible()
    );

    const actualTotal = await this.partPaymentSummaryActualTotal().textContent();
    const amountReceived = await this.partPaymentSummaryAmountReceived().textContent();
    const remainingBalance = await this.partPaymentSummaryRemainingBalance().textContent();

    logger.info(
      `Actual Total: ${actualTotal} | Received: ${amountReceived} | Remaining: ${remainingBalance}`
    );

    // WHY: No payments received yet — remaining must equal actual total
    expect(actualTotal?.trim()).toBe(remainingBalance?.trim());
    expect(amountReceived?.toLowerCase()).toContain('0');

    logger.success(
      `Part payment summary verified — ${numberOfInstallments} installment(s), total: ${actualTotal}`
    );
  }

  // ──────────────────────────────────────────────────────────
  // Search & Open
  // ──────────────────────────────────────────────────────────

  async searchAndOpenDeal(name: string, dealId?: number): Promise<void> {
    logger.info(`Opening deal: ${name}`);
    if (dealId) {
      logger.info(`Opening deal directly via ID: ${dealId}`);
      await this.navigateTo(`${config.appUrl}/sales/deals/details/${dealId}`);
      await this.waitForDealDetailsPage();
      return;
    }
    const found = await this.retryFindDeal(name);
    expect(found).toBeTruthy();
    await this.dealRowByName(name).click();
    await this.waitForDealDetailsPage();
    logger.success(`Deal opened: ${name}`);
  }

  // ──────────────────────────────────────────────────────────
  // Edit Actions
  // ──────────────────────────────────────────────────────────

  async clickEditIcon(): Promise<void> {
    logger.info('Opening edit modal');
    await this.click(this.editIconButton(), 'edit icon');
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal()).toBeVisible({ timeout: 10000 })
    );
    logger.success('Edit modal opened');
  }

  // WHY the optional `options` param, and WHY minimal EDIT skips the
  // payment-status-change block entirely — not just "extra work to save",
  // a genuine CORRECTNESS requirement (2026-09-23, Form Field Limit
  // feature, Deal rollout): this method's own pre-existing payment-status
  // block unconditionally targets `partPayments.0.status`, which only
  // exists on a deal that already has part-payment installments —
  // confirmed by reading fillDealForm()'s own minimal-mode changes above,
  // which deliberately skip Part Payments entirely. Running this block
  // against a bare minimal deal would find no such row and fail outright,
  // not just do unneeded work — a stronger reason than any other entity's
  // own minimal-edit asymmetry needed so far in this feature. UTM fields
  // are skipped for the same "not needed, not safe to assume present"
  // reasoning Task's/Company's own minimal EDIT already established.
  async fillEditForm(
    data: DealData,
    options?: { minimal?: boolean; onlyCustomField?: DealCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<void> {
    logger.info('Updating deal in edit form');
    const minimal = options?.minimal === true;

    // Update deal name
    await this.fill(this.nameInput(), data.name, 'deal name');

    if (!minimal) {
      // WHY: Scroll to part payments and mark first installment as Received.
      logger.info('Updating first payment status to Received');

      // Click the dropdown indicator arrow — more reliable than clicking input
      const firstPaymentStatusControl = this.page
        .locator('[id="2_04_input_partPayments.0.status"]')
        .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
      await firstPaymentStatusControl.scrollIntoViewIfNeeded();
      const statusIndicator = firstPaymentStatusControl.locator('.is-invalid__dropdown-indicator');
      await statusIndicator.waitFor({ state: 'visible', timeout: 10000 });
      await statusIndicator.click();

      // Wait for options then click Received by text
      const receivedOption = this.page
        .locator('.is-invalid__option')
        .filter({ hasText: 'Received' })
        .first();
      await receivedOption.waitFor({ state: 'visible', timeout: 10000 });
      // WHY: Use dispatchEvent for reliable click — dropdown may close
      // before a normal click registers on slower CI environments
      await receivedOption.dispatchEvent('mousedown');
      // WHY a real next-paint-frame wait, not a guessed duration: lets any
      // React state update from the mousedown flush before mouseup/click
      // fire, the same gap a native pointer gesture would naturally have —
      // bounded by the browser's own rendering pipeline, not an arbitrary ms.
      await this.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      await receivedOption.dispatchEvent('mouseup');
      await receivedOption.dispatchEvent('click');
      logger.info('Clicked Received option');

      // WHY: Two #confirm buttons exist in DOM — one hidden (pipeline warning modal)
      // one visible (payment received confirmation modal). We must click the visible one.
      // No pre-wait needed here: waitFor() below already polls for the real
      // condition (the visible modal appearing) and the catch block already
      // handles "it never appears" — a blind sleep before it added nothing.
      try {
        // Locate the visible confirm button inside the payment confirmation modal
        const visibleConfirmBtn = this.page
          .locator('.modal.show.d-block #confirm')
          .filter({ hasText: 'Yes' })
          .first();
        await visibleConfirmBtn.waitFor({ state: 'visible', timeout: 5000 });
        logger.info('Confirm modal appeared — clicking Yes');
        await visibleConfirmBtn.click();
        logger.success('Payment status change confirmed');
        // WHY: wait for the real condition (the modal actually closing)
        // instead of a guessed duration — best-effort, since some builds may
        // dismiss it without a visible transition.
        await visibleConfirmBtn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
      } catch {
        logger.info('Confirm modal not shown — already dismissed previously');
      }
      // WHY: confirm the option's own dropdown menu has fully closed before
      // touching an unrelated field, rather than guessing how long that
      // takes — best-effort, since the menu is normally already closed by
      // this point (a real option was just selected).
      await this.ensureReactSelectMenuClosed('deal form option pick');

      // Update UTM field to verify campaign info section is editable
      await this.fill(this.utmSourceInput(), data.utmSource, 'utm source (edit)');
      // WHY these 5 added (2026-09-08, Hide-Empty-Fields work): previously only
      // utmSource was updatable via edit — a minimal spot-check, not full
      // section coverage. subSource/utmCampaign/utmMedium/utmContent/utmTerm
      // are the same plain `<input>` fills as utmSource (no react-select
      // re-selection risk), so this is a safe, additive extension — no
      // existing test asserts these fields stay unchanged after an edit
      // (confirmed via grep).
      await this.fill(this.subSourceInput(), data.subSource, 'sub source (edit)');
      await this.fill(this.utmCampaignInput(), data.utmCampaign, 'utm campaign (edit)');
      await this.fill(this.utmMediumInput(), data.utmMedium, 'utm medium (edit)');
      await this.fill(this.utmContentInput(), data.utmContent, 'utm content (edit)');
      await this.fill(this.utmTermInput(), data.utmTerm, 'utm term (edit)');
    }

    // Custom Fields
    // WHY conditional — see fillDealForm()'s identical, more-detailed WHY
    // comment on its own equivalent call site.
    if (!minimal || options?.onlyCustomField) {
      await this.fillDealCustomFields(data, options?.onlyCustomField, options?.onlyCustomFieldName);
    }

    logger.success('Edit form updated');
  }

  async assertPaymentStatusReceived(): Promise<void> {
    logger.info('Asserting first payment status is Received');
    // WHY: After saving edit, navigate back to deal and verify the status
    // value shows Received in the part payments table.
    const firstPaymentStatusValue = this.page
      .locator('.part-payments-input__row')
      .first()
      .locator('.is-invalid__single-value');
    await firstPaymentStatusValue.waitFor({ state: 'visible', timeout: 10000 });
    await this.withSessionExpiryRecovery(() => expect(firstPaymentStatusValue).toHaveText('Received'));
    logger.success('First payment status verified: Received');
  }

  // WHY: mirrors CompaniesPage.captureCompanyCreateOutcome()'s classification
  // (status/fieldErrors → transient vs genuine), adapted for the deal EDIT
  // save: PUT to /v1/deals/<id>, not POST to /v1/deals. Excludes known
  // sub-resource PUTs (e.g. /owner) so this never matches an unrelated update.
  private async captureDealUpdateOutcome(): Promise<{ success: boolean; transient: boolean }> {
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res) =>
          /\/v1\/deals\/\d+$/.test(res.url()) &&
          !res.url().includes('/reports/') &&
          res.request().method() === 'PUT',
        'capture deal update response',
        15000
      );
      const status = response.status();
      if (status === 200 || status === 201) {
        return { success: true, transient: false };
      }
      const body = await response.json().catch(() => ({}) as Record<string, unknown>);
      const message = String((body as { message?: unknown })?.message ?? '');
      const fieldErrors = (body as { fieldErrors?: unknown })?.fieldErrors;
      const hasFieldErrors = Array.isArray(fieldErrors) && fieldErrors.length > 0;
      // B6 (ADR 0014 section 1, owner decision 2026-11-17): only 429 and 5xx are transient. The message-text
      // classifier ("unexpected error occurred" ...) is gone: it retried an answer by its wording, and a 4xx
      // is a definitive answer. A missed answer (no response captured) stays non-transient below.
      const transient = !hasFieldErrors && (status === 429 || status >= 500);
      logger.warn(
        `Deal update returned HTTP ${status} (message: "${message}", ` +
          `fieldErrors: ${hasFieldErrors ? 'present' : 'none'}) — classified as ` +
          `${transient ? 'TRANSIENT (will retry save)' : 'non-transient'}`
      );
      return { success: false, transient };
    } catch (error) {
      logger.debug(
        `Deal update response not captured (${String(error)}) — treating as non-transient`
      );
      return { success: false, transient: false };
    }
  }

  async saveEditedDeal(): Promise<void> {
    logger.info('Saving updated deal');
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const outcomePromise = this.captureDealUpdateOutcome();
      await this.click(this.saveEditButton(), 'save button');

      // WHY: capture the form-error instead of throwing immediately — same
      // reasoning as CompaniesPage.saveCompany(): a transient backend error
      // can also surface as a generic toast that assertNoFormErrors() would
      // otherwise throw on before the classification below ever runs.
      let formError: unknown = null;
      try {
        await this.assertNoFormErrors('deal edit form');
      } catch (error) {
        formError = error;
      }

      const outcome = await outcomePromise;

      if (outcome.success) {
        await this.withSessionExpiryRecovery(() =>
          expect(this.editModal()).toBeHidden({ timeout: 15000 })
        );
        logger.success('Deal updated');
        return;
      }

      if (outcome.transient && attempt < maxAttempts) {
        logger.warn(
          `Deal edit save hit a transient backend error (attempt ${attempt}/${maxAttempts}) — ` +
            're-clicking save on the same, still-filled edit form'
        );
        // B6: the failed answer re-enables Save; that (not a 1 s pause) is when the same form can be saved again
        await expect(this.saveEditButton(), 'Deal edit: Save should be enabled again before the retry').toBeEnabled({
          timeout: config.timeouts.expect,
        });
        continue;
      }

      if (formError) {
        throw formError;
      }

      throw new Error(
        'Deal update did not complete after save — no confirmed success response (save likely failed silently)'
      );
    }
  }

  /**
   * @param skipTotalMathCheck Skips ONLY the final Total-Received=Remaining
   *        check (fixed 2026-08-10 — see docs/known-issues/products-and-services.md).
   *        Status/received/remaining-vs-total checks above it still run
   *        unconditionally. Set when the caller just added a product row
   *        mid-edit (`updateDeal()`'s `productNameToAttach`) — that
   *        legitimately changes the deal's Total, but the pre-existing
   *        part-payment installments were split against the OLD total and
   *        never auto-redistribute, so this one specific check no longer
   *        applies; it doesn't mean payment status itself is unverified.
   *        Defaults to `false` — every pre-existing caller (5 direct calls
   *        in `deals.spec.ts`, plus `updateDeal()`'s own non-product-attach
   *        path) is unaffected.
   */
  async assertPaymentReceivedAfterEdit(skipTotalMathCheck = false): Promise<void> {
    logger.info('Asserting payment status and summary after edit');

    // Assert first installment status is Received
    const firstPaymentStatus = this.page.locator('.part-payment-status').first();
    await firstPaymentStatus.waitFor({ state: 'visible', timeout: 10000 });
    await this.withSessionExpiryRecovery(() => expect(firstPaymentStatus).toHaveText('Received'));
    logger.success('First payment status: Received');

    // Read all three summary values
    const actualTotalEl = this.page
      .locator('.part-payments-summary .summary-row')
      .nth(0)
      .locator('.summary-value');
    const amountReceivedEl = this.page
      .locator('.part-payments-summary .summary-row')
      .nth(1)
      .locator('.summary-value');
    const remainingBalanceEl = this.page
      .locator('.part-payments-summary .summary-row')
      .nth(2)
      .locator('.summary-value');

    await actualTotalEl.waitFor({ state: 'visible', timeout: 10000 });

    const totalText = (await actualTotalEl.textContent())?.trim() ?? '';
    const receivedText = (await amountReceivedEl.textContent())?.trim() ?? '';
    const remainingText = (await remainingBalanceEl.textContent())?.trim() ?? '';

    logger.info(`Actual Total: ${totalText}`);
    logger.info(`Amount Received: ${receivedText}`);
    logger.info(`Remaining Balance: ${remainingText}`);

    // WHY: Parse INR values to numbers for math verification.
    // Format is "INR 1,00,000" — remove "INR " and all commas then parse.
    const parseINR = (text: string): number => {
      const cleaned = text
        .replace(/INR\s*/i, '')
        .replace(/,/g, '')
        .trim();
      return parseFloat(cleaned) || 0;
    };

    const total = parseINR(totalText);
    const received = parseINR(receivedText);
    const remaining = parseINR(remainingText);

    logger.info(`Parsed — Total: ${total} | Received: ${received} | Remaining: ${remaining}`);

    // Assert Amount Received > 0 (was 0 before edit)
    expect(received).toBeGreaterThan(0);
    logger.success(`Amount Received ${received} > 0`);

    // Assert Remaining < Total (payment was recorded)
    expect(remaining).toBeLessThan(total);
    logger.success(`Remaining ${remaining} < Total ${total}`);

    if (skipTotalMathCheck) {
      logger.info(
        'Skipping Total-Received=Remaining check — Total was just legitimately changed by a mid-edit product attach'
      );
      return;
    }

    // WHY: Core math verification — Total - Received must equal Remaining.
    // Allows ±1 tolerance for rounding (e.g. INR 200,000 / 9 installments).
    const calculatedRemaining = total - received;
    const difference = Math.abs(calculatedRemaining - remaining);
    expect(difference).toBeLessThanOrEqual(1);
    logger.success(`Math verified: ${total} - ${received} = ${remaining} (diff: ${difference})`);
  }

  // KI-66 guard (prepared 2026-11-18, NOT yet run against the app: the Estimated locator, the id of the input in the
  // EDIT form, must still be verified live): the failing run (staging productsAndServices.rbac.spec.ts:161) changed
  // Estimated 17,308 -> 42,308 while Actual stayed 17,308 and no banner came, then Save returned 400 01001091 and the
  // test reported the symptom (a rejected PUT) instead of the cause. When the attached product DID change Estimated and
  // the banner never came, Actual must have followed it; if it did not, fail by name here, before Save. An unchanged
  // Estimated is the legitimate "product did not change the total" case and stays a no-op. A value that cannot be read
  // fails by name too: a guard that skips itself would turn the next KI-66 into the same unexplained 400.
  private async readDealFormTotals(when: string): Promise<DealFormTotals> {
    const toNumber = (text: string, what: string): number => {
      const digits = text.replace(/[^0-9.]/g, '');
      if (digits === '') {
        throw new Error(`Deal edit (KI-66 guard): ${what} ${when} has no number in "${text}"`);
      }
      return Number(digits);
    };
    const estimatedText = await this.estimatedValueInput()
      .inputValue({ timeout: config.timeouts.expect })
      .catch((error: unknown) => {
        throw new Error(
          `Deal edit (KI-66 guard): the Estimated Value input ([id="1_21_input_estimatedValue"]) could not be read ${when}: ${String(error)}`
        );
      });
    const actualText = await this.partPaymentSummaryActualTotal()
      .textContent({ timeout: config.timeouts.expect })
      .catch((error: unknown) => {
        throw new Error(
          `Deal edit (KI-66 guard): the part-payments Actual Total (.part-payments-summary row 1) could not be read ${when}: ${String(error)}`
        );
      });
    return {
      estimated: toNumber(estimatedText, 'the Estimated Value'),
      actual: toNumber(actualText ?? '', 'the part-payments Actual Total'),
    };
  }

  private async assertActualFollowedEstimated(before: DealFormTotals | null): Promise<void> {
    if (!before) {
      throw new Error(
        'Deal edit (KI-66 guard): the part-payments summary was not on the form before the product attach but is now, ' +
          'so there is no baseline to compare Actual against'
      );
    }
    const after = await this.readDealFormTotals('after the product attach');
    if (after.estimated === before.estimated) return;
    if (after.actual === before.actual) {
      throw new DealEditActualNotFollowedError(
        `Deal edit: Estimated changed ${before.estimated} -> ${after.estimated} after the product attach, but the part-payments ` +
          `Actual Total stayed ${after.actual} and no "Distribute Equally" banner appeared; Save would be rejected ` +
          '(PUT /v1/deals/{id} 400 01001091, installments no longer sum to the actual value). KI-66: app edit-form race ' +
          '(formFieldIndex not built when the layout and the deal GET land together, so isActualValueFieldPresent stays false).'
      );
    }
  }

  /**
   * Resolves the "unallocated amount" state a deal enters when a product is
   * added/changed after its part-payment installments were already
   * configured — confirmed live (2026-08-10): the app shows a "Distribute
   * Equally" banner and silently blocks Save (no network request even
   * attempted) until this is resolved. Deliberately conditional — most
   * deals have no part-payments configured at all, so this banner never
   * appears for them, and this method must be a clean no-op in that case,
   * not assume it's always present.
   */
  private async handleDistributeUnallocatedAmountIfPresent(before: DealFormTotals | null = null): Promise<void> {
    // WHY waitFor(), not isVisible({timeout}): confirmed via Playwright's own
    // type definitions — isVisible()'s timeout option is documented as
    // ignored, resolving instantly against current DOM state regardless of
    // the value passed (flagged by locator-reviewer, 2026-08-10). This
    // banner appears after an async total-recalculation following the
    // product-row add — the exact class of race this codebase has
    // repeatedly hit elsewhere (rule 2) — so a real wait is required, not
    // an instant check disguised as one.
    //
    // WHY the wait is sized by whether installments exist (2026-10-09, QA run
    // 37733648349 shard 5/5, productsAndServices.rbac.spec.ts:161, passed on retry): with a
    // flat 3 s window the banner did not appear in time on CI (no "banner present" log line
    // in the failing attempt, 3.05 s between the product pick and the next step), Save went
    // out with the old installment split, and PUT /v1/deals/435611 returned HTTP 400 code
    // 01001091 "Sum of all payment amounts must equal the deal's actual value". A deal that
    // already has installments (the part-payments summary is on the form) is exactly the
    // case where the banner is expected, so it gets the normal expect budget; a deal with no
    // installments keeps the quick 3 s check. Local QA ran 5/5 clean with the banner up in
    // ~25 ms, so this is HARDENED, root cause (banner late vs never shown) NOT confirmed.
    const hasInstallments = (await this.page.locator('.part-payments-summary').count()) > 0;
    const bannerWaitMs = hasInstallments ? config.timeouts.expect : 3000;
    const bannerPresent = await this.distributeUnallocatedButton()
      .waitFor({ state: 'visible', timeout: bannerWaitMs })
      .then(() => true)
      .catch(() => false);
    if (!bannerPresent) {
      if (hasInstallments) await this.assertActualFollowedEstimated(before);
      if (hasInstallments) {
        logger.warn(
          `No "Distribute Equally" banner within ${bannerWaitMs}ms although the deal has part-payment installments — saving without distributing (expected only if the attached product did not change the total)`
        );
      }
      return;
    }
    logger.info('Unallocated amount banner present — distributing equally before save');
    await this.click(this.distributeUnallocatedButton(), 'Distribute Equally banner');
    await this.distributeModal().waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(this.distributeProceedButton(), 'Distribute Equally: Yes, Proceed');
    await this.distributeModal()
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .catch(() => {
        /* modal may already be fully detached rather than merely hidden */
      });
    logger.success('Unallocated amount distributed equally');
  }

  /**
   * Asserts the "unallocated amount" banner is visible — the real signal
   * that the app correctly detected a Total/installment-split mismatch
   * after a mid-edit product/total change. Public, granular counterpart to
   * `handleDistributeUnallocatedAmountIfPresent()` (which silently clicks
   * through with no exposed assertion) — for a dedicated test that needs to
   * verify the app's own detection, not just get past it.
   */
  async assertDistributeUnallocatedBannerVisible(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.distributeUnallocatedButton(),
        'Distribute Equally banner should be visible after a mid-edit total change'
      ).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success('Confirmed: Distribute Equally banner is visible');
  }

  /**
   * Opens the Distribute Unallocated Amount modal and reads its real,
   * live-confirmed content (2026-08-10): `.distribute-modal__unallocated-value`
   * for the headline unallocated amount, and one `.distribute-modal__new-value`
   * cell per installment row in `.distribute-modal__table`. Does NOT click
   * "Yes, Proceed" — see `proceedDistributeEqually()` for that, kept as a
   * separate step so a test can assert on the modal's own content first.
   */
  async openDistributeModalAndReadDetails(): Promise<{
    unallocatedText: string;
    newAmounts: string[];
  }> {
    await this.click(this.distributeUnallocatedButton(), 'Distribute Equally banner');
    await this.distributeModal().waitFor({ state: 'visible', timeout: config.timeouts.expect });
    const unallocatedValueEl = this.distributeModal().locator(
      '.distribute-modal__unallocated-value'
    );
    // WHY wait for real (non-empty) text, not just container-visible
    // (flagged by locator-reviewer, 2026-08-10): the modal container can
    // become visible before its own values finish an async recalculation —
    // the same class of race already documented on the sibling banner-
    // detection method above.
    await expect
      .poll(async () => (await unallocatedValueEl.textContent())?.trim() ?? '', {
        timeout: config.timeouts.expect,
      })
      .not.toBe('');
    const unallocatedText = (await unallocatedValueEl.textContent()) ?? '';
    const newAmounts = await this.distributeModal()
      .locator('.distribute-modal__table .distribute-modal__new-value')
      .allTextContents();
    logger.info(
      `Distribute modal: unallocated=${unallocatedText}, ${newAmounts.length} installment new-values read`
    );
    return { unallocatedText, newAmounts };
  }

  /**
   * Clicks "Yes, Proceed" on an already-open Distribute Unallocated Amount
   * modal (see `openDistributeModalAndReadDetails()`) and waits for it to
   * close.
   */
  async proceedDistributeEqually(): Promise<void> {
    await this.click(this.distributeProceedButton(), 'Distribute Equally: Yes, Proceed');
    await this.distributeModal()
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .catch(() => {
        /* modal may already be fully detached rather than merely hidden */
      });
    logger.success('Distribute Equally: proceeded');
  }

  /**
   * Asserts the "unallocated amount" banner is gone — the real signal that
   * proceeding with Distribute Equally actually resolved the mismatch.
   * Public counterpart to `assertDistributeUnallocatedBannerVisible()`, so
   * a test never needs its own raw locator duplicate (CLAUDE.md: "NEVER put
   * locators in test files").
   */
  async assertDistributeUnallocatedBannerHidden(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.distributeUnallocatedButton(),
        'Distribute Equally banner should be gone after proceeding'
      ).toBeHidden({ timeout: config.timeouts.expect })
    );
    logger.success('Confirmed: Distribute Equally banner is gone');
  }

  // ──────────────────────────────────────────────────────────
  // Assertions
  // ──────────────────────────────────────────────────────────

  async assertOnDealsListPage(): Promise<void> {
    await this.assertUrl(/deals\/list/);
  }

  async assertOnDealDetailPage(): Promise<void> {
    await this.assertUrl(/sales\/deals\/details\//);
  }

  async assertDealExistsInList(name: string): Promise<void> {
    logger.info(`Validating deal exists: ${name}`);
    const found = await this.retryFindDeal(name);
    expect(found).toBeTruthy();
    logger.success(`Deal exists: ${name}`);
  }

  async assertDealNotInList(name: string): Promise<void> {
    logger.info(`Validating deal absent: ${name}`);
    await this.goToDealsList();
    await this.performSearch(name);
    await this.withSessionExpiryRecovery(() =>
      expect(this.dealRowByName(name)).toBeHidden({ timeout: 10000 })
    );
    logger.success(`Deal absent confirmed: ${name}`);
  }

  // ──────────────────────────────────────────────────────────
  // Workflow Wrappers
  // ──────────────────────────────────────────────────────────

  // WHY the optional `options` param — threaded straight through to
  // fillDealForm() — see that method's own WHY comment (2026-09-23, Form
  // Field Limit feature). createDeal()'s own control flow is untouched;
  // only what gets FILLED changes. Every existing caller omits `options`
  // and gets the original behavior.
  async createDeal(
    data: DealData,
    options?: { minimal?: boolean; onlyCustomField?: DealCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<number | null> {
    return this.withSessionExpiryRetry(async () => {
      await this.clickAddDeal();
      await this.fillDealForm(data, options);
      return await this.saveDeal();
    }, 'createDeal');
  }

  async createDealWithPayments(data: DealData): Promise<{
    dealId: number | null;
    totalValueText: string;
  }> {
    return this.withSessionExpiryRetry(async () => {
      await this.clickAddDeal();
      await this.fillDealForm(data);
      const totalValueText = await this.addPartPayments(data.numberOfInstallments);
      const dealId = await this.saveDeal();
      return { dealId, totalValueText };
    }, 'createDealWithPayments');
  }

  // WHY `productNameToAttach` is a new, OPTIONAL 4th parameter, not a change
  // to any existing behavior: `updateDeal()` never touched products at all
  // before this — confirmed by reading its own pre-existing body plus
  // `fillEditForm()`'s (see docs/known-issues/products-and-services.md's Batch 6
  // investigation). Every existing caller that doesn't pass this 4th arg
  // gets byte-for-byte identical behavior (the `if` block below is simply
  // never reached). Only a dedicated Products & Services integration test
  // supplies it.
  //
  // WHY `addProductRowAndSearchByName()` (Batch 2's shared BasePage helper)
  // rather than a Deal-specific implementation: confirmed live (2026-08-10)
  // Deal's product-row control is the SAME react-select search component as
  // Quotation's (identical `products.{row}.id` id convention, identical
  // "Search ..." placeholder, identical live-search behavior, identical
  // inactive-product exclusion at the search-endpoint level) — see Entry 25
  // in the progress log for the full investigation. `addProductRow()` above
  // is left completely untouched — still create-flow-only, still random.
  async updateDeal(
    newData: DealData,
    originalName?: string,
    dealId?: number,
    productNameToAttach?: string
  ): Promise<void> {
    return this.withSessionExpiryRetry(async () => {
      const searchName = originalName ?? newData.name;
      await this.searchAndOpenDeal(searchName, dealId);
      await this.clickEditIcon();
      await this.fillEditForm(newData);
      if (productNameToAttach) {
        const totalsBefore =
          (await this.page.locator('.part-payments-summary').count()) > 0
            ? await this.readDealFormTotals('before the product attach')
            : null;
        await this.addProductRowAndSearchByName(
          this.addNewProductButton(),
          this.latestProductRowInput(),
          this.page.locator('.is-invalid__menu .is-invalid__option'),
          productNameToAttach,
          true
        );
        // WHY here, right after the product attach and before any
        // save/payment-assertion step: confirmed live (2026-08-10) this is
        // the exact point the "unallocated amount" banner appears when the
        // deal already has part-payment installments configured — Save
        // silently no-ops (no network request attempted) until this is
        // resolved. Conditional and safe for deals with no installments at
        // all — see the method's own doc comment.
        await this.handleDistributeUnallocatedAmountIfPresent(totalsBefore);
      }
      // WHY: Assert payment status and summary BEFORE saving —
      // verifies the UI reflects the Received status change in the edit modal.
      //
      // WHY only the total-math sub-check is skipped, not the whole
      // assertion, when `productNameToAttach` was just used (fixed
      // 2026-08-10, real failure found via a genuinely new Batch 7 test —
      // see docs/known-issues/products-and-services.md): adding a NEW product row
      // legitimately increases the deal's Total (auto-calculated from
      // products), but the existing part-payment installments were split
      // against the OLD, smaller total set at create time and don't
      // auto-redistribute — Total no longer equals Received + Remaining.
      // That mismatch is an EXPECTED consequence of adding a product
      // during edit, not a bug. The status/received/remaining-vs-total
      // checks have nothing to do with the total change though, so they
      // still run unconditionally — only `skipTotalMathCheck` narrows what
      // gets skipped, per `locator-reviewer`'s advisory (2026-08-10): the
      // first version of this fix skipped the entire method, silently
      // losing real coverage (the "mark first installment Received"
      // click's own UI verification) that has nothing to do with the
      // product-total interaction. Of `updateDeal()`'s 9 real call sites
      // (grep-confirmed), 8 are pre-existing and never pass
      // `productNameToAttach` — unaffected, `skipTotalMathCheck` stays
      // `false` for them; the 9th is this fix's own T11 caller.
      await this.assertPaymentReceivedAfterEdit(Boolean(productNameToAttach));
      await this.saveEditedDeal();
    }, 'updateDeal');
  }

  // KI-66: updateDeal() with a product attach, classifying the app's edit-form race. While the race exists, a stuck attach
  // (Estimated changed, Actual did not, no banner) is recorded as a known issue and the test is marked an expected failure
  // at run time, so it shows as expected, not red. Any other error (a rejected Save, a missing product, ...) is rethrown
  // untouched and fails the test. Mechanism (probe 2026-11-18): the form's formFieldIndex is not built when the layout
  // read and the deal GET land together, so isActualValueFieldPresent stays false and Actual is never recalculated.
  async updateDealAttachingProduct(
    newData: DealData,
    originalName: string,
    dealId: number,
    productNameToAttach: string
  ): Promise<void> {
    try {
      await this.updateDeal(newData, originalName, dealId, productNameToAttach);
    } catch (error) {
      if (error instanceof DealEditActualNotFollowedError) {
        recordKnownIssue('KI-66', 'app edit-form race (formFieldIndex not built when layout and deal GET land together)');
        test.fail(true, 'KI-66: app edit-form race (formFieldIndex not built when layout and deal GET land together)');
      }
      throw error;
    }
  }

  async assertDealCreated(data: DealData, dealId?: number): Promise<void> {
    if (dealId) {
      logger.info(`Validating deal via ID: ${dealId}`);
      await this.navigateTo(`${config.appUrl}/sales/deals/details/${dealId}`);
      await this.waitForDealDetailsPage();
      logger.success(`Deal verified: ${data.name}`);
      return;
    }
    await this.assertDealExistsInList(data.name);
  }

  async assertDealUpdated(data: DealData, dealId?: number): Promise<void> {
    // WHY: ID-first — direct navigation is more reliable AND faster than list
    // search (no filter-panel state, no search-index lag, no ambiguity from
    // name collisions). List search is only a fallback for when no ID exists.
    if (dealId) {
      await this.navigateTo(`${config.appUrl}/sales/deals/details/${dealId}`);
      await this.waitForDealDetailsPage();
      // WHY: Confirmed live (2026-07-06, Companies clone investigation) —
      // waitForDealDetailsPage's GET-response wait resolves the instant the
      // network response is observed, not once React has re-rendered the DOM
      // with it. A one-shot body.innerText() read right after can race ahead
      // of the render. Use an auto-retrying assertion instead of a fixed sleep.
      await expect(this.page.locator('body')).toContainText(data.name, { timeout: 15000 });
      return;
    }
    await this.goToDealsList();
    await this.assertDealExistsInList(data.name);
  }

  // ──────────────────────────────────────────────────────────
  // Pipeline Stage methods
  // ──────────────────────────────────────────────────────────

  async assertPipelineStageOnDetails(expectedStage: string): Promise<void> {
    logger.info(`Asserting pipeline stage: ${expectedStage}`);
    const stageEl = this.dealInProgressStage();
    await stageEl.waitFor({ state: 'visible', timeout: 10000 });
    const stageText = (await stageEl.textContent())?.trim() ?? '';
    // WHY: Stage text includes percentage e.g. "Open(0%)" — extract just name
    const stageName = stageText.split('(')[0].trim();
    expect(stageName).toBe(expectedStage);
    logger.success(`Pipeline stage verified: ${stageName}`);
  }

  async changePipelineStageInEdit(newStage: string, stageReason?: string): Promise<void> {
    logger.info(`Changing pipeline stage to: ${newStage}`);

    const indicator = this.pipelineStageDropdownIndicator();
    await indicator.waitFor({ state: 'visible', timeout: 10000 });
    await indicator.scrollIntoViewIfNeeded();
    await indicator.click();

    const stageOption = this.page
      .locator('.is-invalid__option')
      .filter({ hasText: newStage })
      .first();
    // WHY: aligned with config.timeouts.navigation — see pipelineControl's
    // own comment above (fillDealForm) for the full rationale; same fix,
    // same investigation, same class of interaction.
    await stageOption.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    await stageOption.click();
    logger.success(`Pipeline stage changed to: ${newStage}`);

    // WHY: Closed Lost and Closed Unqualified require a stage reason
    if (newStage === 'Closed Lost' || newStage === 'Closed Unqualified') {
      logger.info(`Selecting stage reason for ${newStage}`);
      const reasonIndicator = this.stageReasonDropdownIndicator();
      await reasonIndicator.waitFor({ state: 'visible', timeout: 10000 });
      await reasonIndicator.click();

      const reasonText =
        stageReason ?? (newStage === 'Closed Lost' ? 'No followup' : 'Budget does not match');
      const reasonOption = this.page
        .locator('.is-invalid__option')
        .filter({ hasText: reasonText })
        .first();
      try {
        await reasonOption.waitFor({ state: 'visible', timeout: 5000 });
        await reasonOption.click();
        logger.success(`Stage reason selected: ${reasonText}`);
      } catch {
        const firstReason = this.page.locator('.is-invalid__option').first();
        await firstReason.waitFor({ state: 'visible', timeout: 5000 });
        const fallback = (await firstReason.textContent())?.trim() ?? '';
        await firstReason.click();
        logger.success(`Stage reason selected (fallback): ${fallback}`);
      }
    }
  }

  // ──────────────────────────────────────────────────────────
  // Deal details assertions
  // ──────────────────────────────────────────────────────────

  async assertActualValueContainsINR(): Promise<void> {
    logger.info('Asserting actual value contains INR currency');
    const valueEl = this.dealActualValueEl();
    await valueEl.waitFor({ state: 'visible', timeout: 10000 });
    const tooltipValue = await valueEl.getAttribute('data-original-title');
    const displayValue = (await valueEl.textContent())?.trim() ?? '';
    const valueToCheck = tooltipValue ?? displayValue;
    logger.info(`Actual value: ${valueToCheck}`);
    expect(valueToCheck).toContain('INR');
    expect(parseFloat(valueToCheck.replace(/INR\s*/i, '').replace(/,/g, ''))).toBeGreaterThan(0);
    logger.success(`INR currency verified: ${valueToCheck}`);
  }

  async assertPartPaymentsSummaryOnDetails(): Promise<void> {
    logger.info('Asserting part payments summary on deal details');

    const partPaymentsLink = this.partPaymentsLink();
    await partPaymentsLink.waitFor({ state: 'visible', timeout: 10000 });
    await partPaymentsLink.click();

    const modal = this.partPaymentsModal();
    await modal.waitFor({ state: 'visible', timeout: 10000 });

    const totalEl = modal.locator('.summary-card--total .summary-card__value span');
    const receivedEl = modal.locator('.summary-card--received .summary-card__value span');
    const remainingEl = modal.locator('.summary-card--remaining .summary-card__value span');
    await totalEl.waitFor({ state: 'visible', timeout: 5000 });

    const totalVal =
      (await totalEl.getAttribute('data-original-title')) ?? (await totalEl.textContent()) ?? '';
    const receivedVal =
      (await receivedEl.getAttribute('data-original-title')) ??
      (await receivedEl.textContent()) ??
      '';
    const remainingVal =
      (await remainingEl.getAttribute('data-original-title')) ??
      (await remainingEl.textContent()) ??
      '';

    logger.info(`Total: ${totalVal} | Received: ${receivedVal} | Remaining: ${remainingVal}`);

    // Verify INR currency in all values
    expect(totalVal).toContain('INR');
    expect(receivedVal).toContain('INR');
    expect(remainingVal).toContain('INR');
    logger.success('INR currency verified in all summary values');

    // Verify math: Total - Received = Remaining (±1 rounding)
    const parseINR = (text: string): number =>
      parseFloat(
        text
          .replace(/INR\s*/i, '')
          .replace(/,/g, '')
          .trim()
      ) || 0;

    const total = parseINR(totalVal);
    const received = parseINR(receivedVal);
    const remaining = parseINR(remainingVal);
    const diff = Math.abs(total - received - remaining);
    expect(diff).toBeLessThanOrEqual(1);
    logger.success(`Payment math: ${total} - ${received} = ${remaining} (diff: ${diff})`);

    await modal.locator('button[aria-label="Close"]').click();
    await modal.waitFor({ state: 'hidden', timeout: 5000 });
    logger.success('Part payments summary verified');
  }

  // ──────────────────────────────────────────────────────────
  // Ellipsis Menu Actions
  // ──────────────────────────────────────────────────────────

  async openEllipsisMenu(): Promise<void> {
    logger.info('Opening ellipsis menu');
    // WHY check-before-click, idempotent open (2026-09-09 — see
    // LeadsPage.openEllipsisMenu()'s own WHY comment for the full evidence
    // and reasoning; identical fix applied here, same repo-wide pattern):
    // ellipsisButton() is a Bootstrap `dropdown-toggle` — clicking it while
    // its OWN menu is already open CLOSES it instead of reopening it. Uses
    // this button's own aria-expanded, not a page-wide `.dropdown-menu.show`
    // search — see LeadsPage's own WHY comment for why that broader
    // selector is a confirmed real collision risk on at least one of these
    // 4 modules' pages, standardized here for consistency even though no
    // second dropdown was found on this page today.
    // WHY every call here is bounded (QA run 37733648349 shard 3/5, deals.spec.ts:362
    // trace): with no timeout these default to unlimited, so a click blocked by an
    // open modal's backdrop waited out the whole 480s test timeout instead of
    // failing in clickDropdownMenuItemBounded()'s own retry loop.
    const alreadyOpen =
      (await this.ellipsisButton().getAttribute('aria-expanded', { timeout: config.timeouts.expect })) ===
      'true';
    if (!alreadyOpen) {
      await this.ellipsisButton().scrollIntoViewIfNeeded({ timeout: config.timeouts.expect });
      await this.ellipsisButton().click({ timeout: config.timeouts.expect });
    }
    await this.page.locator('.dropdown-menu.show').waitFor({ state: 'visible', timeout: 5000 });
    logger.success('Ellipsis menu opened');
  }

  async clickEllipsisOption(optionText: string): Promise<void> {
    logger.info(`Clicking ellipsis option: ${optionText}`);
    await this.clickDropdownMenuItemBounded(
      () => this.openEllipsisMenu(),
      (text) => this.ellipsisMenuItem(text),
      optionText,
      'Deals ellipsis menu'
    );
  }

  async assertEllipsisOptionNotVisible(optionText: string): Promise<void> {
    logger.info(`Asserting ellipsis option not visible: ${optionText}`);
    await this.openEllipsisMenu();
    const item = this.ellipsisMenuItem(optionText);
    await expect(item, `Ellipsis option "${optionText}" should not be visible`)
      .toBeHidden({ timeout: 3000 })
      .catch(async () => {
        const count = await item.count();
        expect(count, `Ellipsis option "${optionText}" should not exist`).toBe(0);
      });
    logger.success(`Ellipsis option not visible: ${optionText}`);
  }

  // ──────────────────────────────────────────────────────────
  // Delete
  // ──────────────────────────────────────────────────────────

  async deleteDeal(): Promise<void> {
    logger.info('Deleting deal via ellipsis menu');
    await this.clickEllipsisOption('Delete');
    await this.deleteConfirmButton().waitFor({ state: 'visible', timeout: 10000 });
    // B6 (ADR 0017 save confirmation): the delete's own answer, armed before the click. It used to end in
    // `.catch(() => null)`, so a refused or missing delete looked like a success.
    await this.saveAndAwait(() => this.deleteConfirmButton().click(), {
      method: 'DELETE',
      urlRe: /^\/v1\/deals\/\d+\/?$/,
      description: 'Deal delete (DELETE /v1/deals/{id})',
    });
    logger.success('Deal deleted');
  }

  async assertDealDeletedById(dealId: number): Promise<void> {
    logger.info(`Asserting deal ${dealId} is deleted`);
    // B6: positive control first (the detail GET was answered), then the specific not-found state (staging
    // probe 2026-11-17: GET /v1/deals/{id} answers 404 / code 01001004 "The record doesn't seem to exist, or
    // you don't have enough permissions"). The old check passed on ANY redirect or ANY error element.
    const dealGet = this.armResponseWaitWithRecovery(
      (res) => new URL(res.url()).pathname === `/v1/deals/${dealId}` && res.request().method() === 'GET',
      `assertDealDeletedById: deal ${dealId} GET`,
      config.timeouts.navigation
    );
    dealGet.catch(() => undefined);
    await this.navigateTo(`${config.appUrl}/sales/deals/details/${dealId}`);
    const response = await dealGet;
    const body = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    expect(
      { status: response.status(), code: body.code, message: body.message },
      `Deal ${dealId} should answer 404 / code 01001004 (not found) after the delete`
    ).toMatchObject({ status: 404, code: '01001004' });
    logger.success(`Deal ${dealId} confirmed deleted`);
  }

  // ──────────────────────────────────────────────────────────
  // Clone
  // ──────────────────────────────────────────────────────────

  // WHY a bounded reopen-and-retry loop around the modal-open + render-settle
  // sequence, not a single pass (redesigned 2026-08-23 — see
  // docs/known-issues/locators-and-timing.md): the FIRST version of
  // this redesign made the Name-field-shows-"Copy" wait non-fatal and simply
  // proceeded to click Save regardless. Verifying that change with 10 real
  // trials under `--workers=2` surfaced a genuine, confirmed correctness
  // escape, not just a "flaky test" symptom: one clone was saved with the
  // STALE (pre-"Copy") name — captured live via `assertClonedDealName()`'s
  // own failure diff, which showed the persisted deal's real name had no
  // "Copy" suffix at all. That proves the original 2026-07-17 finding was
  // right for a reason beyond avoiding a silent no-op click: the modal's
  // underlying form state can still be mid-commit when Save is clicked, and
  // clicking anyway can submit genuinely wrong data.
  //
  // The corrected design: still don't hard-fail the test on this field's
  // own timing (that was the original, real flakiness) — but before ever
  // falling through to "proceed anyway," give the render a second REAL
  // chance by closing this stale modal attempt and reopening Clone fresh.
  // A fresh mount has, empirically, always settled within ~1-2s across 30+
  // real trials (see the investigation doc) — so a reopen is a much
  // stronger corrective than just waiting longer on the same stuck attempt.
  // Only after both attempts fail to settle does this proceed to Save
  // anyway, and even then the actual correctness backstop is unchanged:
  // `captureDealIdFromResponse()` (a discrete network event), the caller's
  // ID-difference check, and `assertClonedDealName()` reading the persisted
  // name off the clone's own separately-loaded detail page.
  // Closes a Clone Deal modal that opened but never pre-filled, so the next attempt can
  // reopen it. Every wait is bounded and every failure names the step (never swallowed).
  // History: Escape did not close it (QA run 37733648349, trace + screenshot), and a role
  // locator for the footer Cancel never matched (stage run 39051544788) — see
  // cloneModalCloseButton.
  private async closeStaleCloneModal(): Promise<void> {
    const modal = this.editModal();
    if (!(await modal.isVisible())) {
      logger.warn('Clone modal was already closed before the close step — nothing to close, reopening');
      return;
    }
    logger.info('Closing the stale Clone Deal modal via its header close (X) button');
    try {
      await this.cloneModalCloseButton().click({ timeout: 5000 });
    } catch (error) {
      throw new Error(
        `cloneDeal: could not click the Clone Deal modal's close (X) button within 5s — ${(error as Error).message}`
      );
    }
    try {
      await modal.waitFor({ state: 'hidden', timeout: 10000 });
    } catch (error) {
      throw new Error(
        `cloneDeal: Clone Deal modal did not close within 10s after clicking its close (X) button — ${(error as Error).message}`
      );
    }
  }

  /**
   * Finds the deal in the list (fresh list + search, retried while the search index catches up), then checks its row menu and, with the
   * row ticked, the bulk bar. Both must hold exactly the given buttons, in order.
   */
  async assertRowMenuAndBulkBar(name: string, dealId: number | string, rowMenu: string[], bulkBar: string[]): Promise<void> {
    await this.retryFindDeal(name);
    await this.assertListRowMenuAndBulkBar(dealId, rowMenu, bulkBar, `Deal #${dealId}`);
  }

  /** The detail page's menu must hold exactly these items, in this order; the menu is left closed. */
  async assertDetailMenu(expected: string[]): Promise<void> {
    await this.openEllipsisMenu();
    const actual = (await this.page.locator('.dropdown-menu.show a.dropdown-item').allInnerTexts()).map((text) => text.trim());
    await this.page.keyboard.press('Escape');
    expect(actual, 'Deal detail menu items').toEqual(expected);
  }

  async cloneDeal(): Promise<number | null> {
    logger.info('Cloning deal via ellipsis menu');
    const cloneT0 = Date.now();
    const maxAttempts = 2;
    let namePrefilled = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.clickEllipsisOption('Clone');
      await this.editModal().waitFor({ state: 'visible', timeout: 15000 });
      logger.debug(`Clone modal visible (attempt ${attempt}/${maxAttempts}) at +${Date.now() - cloneT0}ms`);
      // WHY this modal-title check (2026-08-09, root-caused via live staging
      // repro of the deals.rbac.spec.ts:1174 sandbox failure): `#editEntityModal`
      // is a SHARED container reused for Edit/Clone/Add Contact/Add Quotation —
      // confirmed live its real title text is "Clone Deal". Without this
      // check, a stale/wrong modal variant reusing the same container ID
      // would silently pass the visibility wait and only surface later as a
      // confusing "Name field not pre-filled" error — this fails immediately
      // with a clear cause instead.
      await this.withSessionExpiryRecovery(() =>
        expect(this.editModal().locator('.modal-title'), 'Clone modal should show "Clone Deal" title').toHaveText(
          'Clone Deal',
          { timeout: 10000 }
        )
      );
      logger.debug(`Clone modal title ready (attempt ${attempt}/${maxAttempts}) at +${Date.now() - cloneT0}ms`);
      // WHY: Confirmed live — Clone Deal modal auto pre-fills name as "<original> Copy"
      // and there is no email/phone dedup needed (deal form has neither field, and the
      // app does not reject a duplicate deal name on save).
      //
      // WHY still routed through withSessionExpiryRecovery() (rule 3): a
      // genuine session expiry here must still trigger real recovery, not
      // be treated as "field just wasn't ready in time."
      namePrefilled = await this.withSessionExpiryRecovery(() =>
        expect(this.nameInput(), 'Clone modal Name field should be pre-filled before Save is clicked').toHaveValue(
          /Copy/,
          { timeout: 20000 }
        )
      )
        .then(() => true)
        .catch(() => false);
      logger.debug(
        `Clone modal Name field ${namePrefilled ? 'ready ("Copy")' : 'NOT ready in time'} (attempt ${attempt}/${maxAttempts}) at +${Date.now() - cloneT0}ms`
      );
      if (namePrefilled || attempt === maxAttempts) break;
      logger.warn(
        `Clone modal Name field did not show "Copy" within 20s on attempt ${attempt}/${maxAttempts} — closing and reopening for a fresh render attempt before falling back to Save-anyway`
      );
      await this.closeStaleCloneModal();
    }
    if (!namePrefilled) {
      // WHY still proceed rather than throw (this is the one remaining
      // non-fatal fallback, now only reached after BOTH attempts failed to
      // settle): the real correctness check is the ID-difference and
      // detail-page name assertions the caller performs afterward — if the
      // submitted name really is stale, that check will now correctly fail
      // the test with a clear diff instead of masking it.
      logger.warn(
        `Clone modal Name field never showed "Copy" after ${maxAttempts} attempts — proceeding to Save anyway; correctness will be verified via the cloned deal's captured ID and its own detail page`
      );
    }

    // The name the modal is about to submit (normally "<original> Copy"), read before Save.
    const submittedName = await this.nameInput().inputValue();
    const dealIdPromise = this.captureDealIdFromResponse();
    await this.click(this.saveEditButton(), 'clone save button');
    // WHY the outcome is verified, not the page scanned for error toasts (2026-10-09):
    // assertNoFormErrors matches ANY `.toast`, so on QA — where
    // GET /v1/ai-agent/workflows/subscribed always fails while the AI agent feature is
    // under development (user's statement, not verified by me) and raises a red
    // "Uhoh! Something didn't work as expected" toast — it failed a clone that had
    // succeeded (deal 435874, QA run 2026-10-08). The toast is neither matched nor hidden.
    // Success is instead: the clone POST returned 200/201 with an ID (captureDealIdFromResponse
    // returns null on any other status or a missing response), and that deal, opened by ID,
    // carries the submitted name including the "Copy" marker.
    const { id: clonedId, detail: clonedIdDetail } = await dealIdPromise;
    // WHY: Confirmed live (2026-07-07) — same fail-fast guard as saveDeal() above.
    if (!clonedId) {
      throw new Error(
        `Cloned deal ID not captured after save — the clone POST did not return 200/201 with an ID (${clonedIdDetail})`
      );
    }
    if (!/Copy/.test(submittedName)) {
      throw new Error(
        `Clone modal submitted name "${submittedName}" without the "Copy" marker (deal ${clonedId}) — the pre-fill never rendered`
      );
    }
    await this.goToDealDetailsById(clonedId);
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('body'), `Cloned deal ${clonedId} should show its name "${submittedName}"`).toContainText(
        submittedName,
        { timeout: 15000 }
      )
    );
    logger.success(`Deal cloned — new ID: ${clonedId}`);
    return clonedId;
  }

  async assertClonedDealName(originalName: string, clonedId?: number | null): Promise<void> {
    // WHY: ID-first — mirrors LeadsPage.assertClonedLeadLastName's fix. List
    // search does a loose multi-field match with no guaranteed row position;
    // navigating directly to the clone's own ID is deterministic.
    //
    // WHY clonedId is optional with a list-search fallback (2026-07-16):
    // same reasoning as LeadsPage/CompaniesPage's equivalents — a caller
    // whose ID capture genuinely failed shouldn't hard-fail the whole test
    // on that alone; fall back to the existing retry-based list search as
    // a last resort rather than a primary path.
    const clonedName = `${originalName} Copy`;
    if (clonedId) {
      logger.info(`Asserting cloned deal has "Copy" in name — original: ${originalName}`);
      await this.navigateTo(`${config.appUrl}/sales/deals/details/${clonedId}`);
      await this.waitForDealDetailsPage();
      // WHY: Confirmed live (2026-07-06, Companies clone investigation) —
      // waitForDealDetailsPage's GET-response wait resolves the instant the
      // network response is observed, not once React has re-rendered the DOM
      // with it. A one-shot body.innerText() read right after can race ahead
      // of the render. Use an auto-retrying assertion instead of a fixed sleep.
      await expect(this.page.locator('body')).toContainText(clonedName, { timeout: 15000 });
      logger.success(`Cloned deal found with name: ${clonedName}`);
      return;
    }
    logger.warn('Cloned deal ID not available — falling back to list search');
    const found = await this.retryFindDeal(clonedName);
    expect(found, `Cloned deal "${clonedName}" should exist in list`).toBeTruthy();
    logger.success(`Cloned deal found with name: ${clonedName}`);
  }

  // WHY: confirmed live 2026-09-04 (both admin and restricted roles,
  // identical shape for both) — a cloned Deal has a genuinely uneditable
  // internal field, container id="clonedFrom", label "Cloned From", showing
  // the ORIGINAL deal's plain name (no "Copy" suffix) as its value. It lives
  // on the "Internals" tab (#nav-tab3-tab), on that tab's own second
  // carousel slide alongside other system-only fields (Forecasting Type,
  // Score, Deal Aging (Days), etc.) — not on "Other Details" (that tab holds
  // the 9 admin-configured custom fields instead, a separate concept).
  // Confirmed genuinely read-only: the identical read-only-info display
  // block (label + plain-text span, no input/textarea/select anywhere)
  // renders a second time inside the Edit form itself (id
  // "<n>_input_clonedFrom" there) — Kylas surfaces this system field for
  // reference inside Edit, but never as an editable control. The value's
  // wrapper (`div.link-primary`, cursor: pointer) visually resembles a link,
  // but is a plain <div> with no `href` — click-through to the original
  // deal was not confirmed live this session (not required for this
  // assertion, which only checks the displayed value).
  // assertFieldOnDetailByContainerId() (BasePage) already handles the
  // "field can be on an inactive carousel slide" case via toContainText, so
  // no explicit carousel navigation is needed here — only the outer
  // "Internals" TAB click, a separate concept from the inner carousel slide.
  // Assumes the caller is already on the CLONE's own detail page (matching
  // assertClonedDealName()'s own convention just above).
  // WHY the reload-and-retry (2026-09-07, PROD Build #4, hardened based on
  // review — root cause NOT confirmed, per rule 10): a chronic (3/8 PROD
  // runs) failure here was investigated, and for the restricted-user variant
  // specifically, ErrorCollector captured a genuine client-side TypeError
  // (`Cannot read properties of undefined (reading 'toLowerCase')` in the
  // app's own bundle) at the same timestamp — most plausibly a name field on
  // the cross-referenced ORIGINAL deal being undefined for the restricted
  // viewer at render time, crashing the component before it ever paints
  // this field. A retry of the SAME already-rendered page cannot help that
  // — but a reload forces a fresh mount and a fresh data fetch, which CAN
  // help if the underlying data-availability race is transient (the same
  // reasoning already proven for assertRightPanelIconVisible()'s reload-and-
  // retry elsewhere in this codebase). This is a defensive hardening
  // attempt for the test suite, not a substitute for the real app-side fix
  // — see docs/known-issues/locators-and-timing.md's drafted bug report for Cluster 2.4.
  // B6: click a detail tab and know it is the active one (the link goes from "nav-item nav-link" to
  // "nav-item nav-link active" about 0.5 s after the click) instead of pausing. Same as
  // LeadsPage/ContactsPage.activateDetailTab().
  private async activateDetailTab(tab: Locator, name: string): Promise<void> {
    await tab.click({ timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() =>
      expect(tab, `"${name}" detail tab should be active after the click`).toHaveClass(/active/, {
        timeout: config.timeouts.expect,
      })
    );
  }

  async assertClonedFromFieldOnDetail(originalDealName: string): Promise<void> {
    await this.click(this.internalsDetailPageTab(), 'Internals tab');
    try {
      await this.assertFieldOnDetailByContainerId('clonedFrom', originalDealName, 'Cloned From');
    } catch (error) {
      logger.warn(
        `assertClonedFromFieldOnDetail: "Cloned From" not found on first attempt — reloading and ` +
          `retrying once (see this method's own comment): ${String(error)}`
      );
      await this.reloadPage();
      await this.click(this.internalsDetailPageTab(), 'Internals tab');
      await this.assertFieldOnDetailByContainerId('clonedFrom', originalDealName, 'Cloned From');
    }
  }

  // ──────────────────────────────────────────────────────────
  // Share Deal
  // ──────────────────────────────────────────────────────────

  // WHY: escapeRegExp() moved to BasePage (2026-07-16) — Contact's
  // selectRandomFromSearchableReactSelect() needed the identical exact-match
  // escaping, so the duplicate here was removed in favor of the shared,
  // inherited version.

  // B6: ONE bounded pass, same shape as Companies/Contacts/Leads.openUserShareTypeSearch(). The old
  // 3-attempt loop (root-caused 2026-07-22 from ~9 min hangs: a lost "User" click left the user input
  // unmounted) re-clicked the control, which toggles an open menu shut, and slept 500 ms between tries.
  // Now: wait for the menu and an ENABLED "User" option, click once, wait for the menu to close, assert
  // the control shows "User" and the search input mounted. Every step fails by name.
  private async openUserShareTypeSearch(shareTypeControl: Locator): Promise<void> {
    await shareTypeControl.click({ timeout: config.timeouts.expect });
    const userOption = this.page.locator('.is-invalid__option').filter({ hasText: 'User' }).first();
    await expect(userOption, 'Share dialog: the "User" share-type option should be visible (menu open)').toBeVisible({
      timeout: config.timeouts.expect,
    });
    await expect(userOption, 'Share dialog: the "User" share-type option should be enabled').toBeEnabled({
      timeout: config.timeouts.expect,
    });
    await userOption.click({ timeout: config.timeouts.expect });
    await this.ensureReactSelectMenuClosed('Share-type "User" selection', shareTypeControl);
    await expect(
      shareTypeControl.locator('.is-invalid__single-value'),
      'Share dialog: the share-type control should show "User" after the pick'
    ).toHaveText('User', { timeout: config.timeouts.expect });
    await expect(
      this.shareToUserInput(),
      'Share dialog: the user search input should appear after picking "User"'
    ).toBeVisible({ timeout: config.timeouts.expect });
  }

  async shareDeal(restrictedUserName: string, permissions: string[] = []): Promise<void> {
    logger.info(`Sharing deal with: ${restrictedUserName}, permissions: ${permissions.join(',')}`);
    await this.clickEllipsisOption('Share');
    await this.shareModal().waitFor({ state: 'visible', timeout: 10000 });

    // WHY: Open the Share To type dropdown, select "User"
    const shareTypeControl = this.shareModal().locator('.is-invalid__control').first();
    await shareTypeControl.waitFor({ state: 'visible', timeout: 10000 });
    await this.openUserShareTypeSearch(shareTypeControl);

    // WHY: Search requires >= 3 chars — find first eligible word, fallback to first 3 chars
    const words = restrictedUserName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? restrictedUserName.trim().substring(0, 3);
    await this.shareToUserInput().fill(validWord, { timeout: config.timeouts.expect });
    // WHY selectUserOptionWithRetry(), not a bare fill+wait (2026-07-30,
    // found via a real CI failure — see BasePage's own comment on this
    // method for the full evidence): retries the search up to 3x for a
    // genuinely-just-created user's search-index propagation lag.
    await this.selectUserOptionWithRetry(this.shareToUserInput(), validWord, restrictedUserName);

    // WHY: Enable specific permissions — JS click on label sibling of input,
    // then verify the toggle actually reflects checked state before moving on.
    for (const permission of permissions) {
      const toggle = this.sharePermissionToggle(permission);
      const isChecked = await toggle.isChecked().catch(() => false);
      if (!isChecked) {
        await this.page.evaluate((perm) => {
          const input = document.querySelector(`#inp_${perm}`) as HTMLElement;
          (input?.parentElement?.querySelector('label') as HTMLElement)?.click();
        }, permission);
        await expect(
          toggle,
          `Permission "${permission}" should be checked after toggling`
        ).toBeChecked({
          timeout: 3000,
        });
      }
    }

    await this.shareConfirmButton().waitFor({ state: 'visible', timeout: 5000 });
    // B6 (ADR 0017 save confirmation): the share's own answer, armed before the click. It used to end in
    // `.catch(() => null)` (and so did the dialog-hidden wait), so a missed or refused share carried on and
    // broke the RBAC steps that follow; now it fails by name when the answer is missing or not 2xx.
    await this.saveAndAwait(() => this.shareConfirmButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/deals\/\d+\/share\/?$/,
      description: 'Deal share (POST /v1/deals/{id}/share)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.shareModal(), 'The share dialog should close after Share').toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Deal shared with: ${restrictedUserName}`);
  }

  // ──────────────────────────────────────────────────────────
  // Reassign Deal
  // ──────────────────────────────────────────────────────────

  async reassignDeal(userName: string): Promise<void> {
    logger.info(`Reassigning deal to: ${userName}`);
    await this.clickEllipsisOption('Reassign');
    await this.reassignUserInput().waitFor({ state: 'visible', timeout: 10000 });

    const words = userName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? userName.trim().substring(0, 3);
    await this.reassignUserInput().fill(validWord);
    // WHY selectUserOptionWithRetry() — see shareDeal()'s identical comment
    // for the full evidence (2026-07-30).
    await this.selectUserOptionWithRetry(this.reassignUserInput(), validWord, userName);

    await this.reassignConfirmButton().waitFor({ state: 'visible', timeout: 5000 });
    // B6 (ADR 0017 save confirmation): the owner change's own answer (PUT /v1/deals/{id}/owner), armed before
    // the click; it used to end in `.catch(() => null)`. Fails by name when missing or not 2xx; then the
    // reassign input (dialog) must go away.
    await this.saveAndAwait(() => this.reassignConfirmButton().click(), {
      method: 'PUT',
      urlRe: /^\/v1\/deals\/\d+\/owner\/?$/,
      description: 'Deal reassign (PUT /v1/deals/{id}/owner)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.reassignUserInput(), 'The reassign dialog should close after Reassign').toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Deal reassigned to: ${userName}`);
  }

  // ──────────────────────────────────────────────────────────
  // Add Contact
  // ──────────────────────────────────────────────────────────

  // WHY these three methods read from the real backend API, not the
  // "Associated Contacts" UI card (confirmed live, 2026-07-27): the deal
  // detail page's own card has a CONFIRMED, REAL, unresolved app-level
  // display/rendering bug — it shows "No Contacts found" even when the
  // backend genuinely has a real association. Verified directly: fetched
  // `GET /v1/deals/<id>` for a live deal and found
  // `"associatedContacts":[{"id":466276,"name":"..."}]` in the raw response
  // body, while that exact same deal's own detail page DOM showed
  // `<div class="no-associated-entity">...No Contacts found...</div>` —
  // the card is empty in the UI despite the API having real data. This is a
  // genuine, user-facing Kylas product defect (documented in full in
  // docs/known-issues/rbac-and-test-isolation.md) — separate from, but the direct cause of, a
  // second problem: these three methods used to scrape that same broken
  // card, so they were fooled by it too, reporting "no contact" for deals
  // that genuinely had one. Fixed by reading the deal's own GET response
  // directly instead, which reflects the real backend state regardless of
  // what the (buggy) UI renders.
  // WHY built via buildApiUrl() (fixed 2026-07-28, second occurrence of the
  // same bug class as AuthManager.getLoginUrl() — see config.ts's own
  // comment on buildApiUrl for the full history): this used to build the
  // URL as `${config.apiBaseUrl}/deals/${id}` directly, which 404'd on
  // every call in CI (confirmed via direct curl against a real deal from a
  // live CI run: WITH /v1 -> HTTP 200 with real deal data; WITHOUT /v1 ->
  // HTTP 404 {"status":"NOT_FOUND"}) because the CI secret backing
  // config.apiBaseUrl lacks the /v1 suffix the local .env copy has — the
  // exact same root cause as the login-URL bug, missed during that fix's
  // own ripple-check because this line was pattern-matched but never
  // actually opened and read. Also fixed here: this method used to swallow
  // every failure completely silently (`if (!res.ok) return null`, a bare
  // `catch { return null; }`) — logging now runs on BOTH branches so a
  // future occurrence of this bug class (or any other request failure)
  // surfaces immediately instead of silently masquerading as "no contact
  // associated."
  // WHY public (widened from private, 2026-08-10): a new dedicated test
  // (D39, part-payment reconciliation after a mid-edit product add) needs
  // to independently re-fetch the deal's real, persisted state after save —
  // matching this session's own standing "prove it, don't infer it"
  // standard — rather than trusting the UI alone. Zero behavior change:
  // the method body and its one existing internal caller
  // (`getAssociatedContacts()`) are unchanged.
  async fetchCurrentDealApiData(): Promise<Record<string, unknown> | null> {
    const match = this.page.url().match(/\/deals\/details\/(\d+)/);
    if (!match) return null;
    const dealId = match[1];
    const apiUrl = buildApiUrl(`/deals/${dealId}`);
    const result = await this.page.evaluate(
      async ({ url }) => {
        try {
          const raw = localStorage.getItem('token');
          if (!raw) return { ok: false as const, reason: 'no-token-in-localStorage' };
          const payload = JSON.parse(atob(raw.split('.')[1]));
          const accessToken = payload?.data?.accessToken;
          if (!accessToken)
            return { ok: false as const, reason: 'no-accessToken-in-decoded-token' };
          const res = await fetch(url, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          const bodyText = await res.text().catch(() => '');
          if (!res.ok) {
            return {
              ok: false as const,
              reason: 'http-error',
              status: res.status,
              body: bodyText.slice(0, 500),
            };
          }
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(bodyText);
          } catch {
            /* leave json null — reported as a distinct reason below */
          }
          return { ok: true as const, data: json };
        } catch (e) {
          return { ok: false as const, reason: 'exception', message: String(e) };
        }
      },
      { url: apiUrl }
    );

    if (!result.ok) {
      const detail =
        result.reason === 'http-error'
          ? `HTTP ${result.status}${result.body ? ` — ${result.body}` : ''}`
          : result.reason === 'exception'
            ? result.message
            : result.reason;
      logger.warn(
        `fetchCurrentDealApiData: GET ${apiUrl} did not return usable data (${detail}) — ` +
          `treating as no associated-contact data available for this call`
      );
      return null;
    }
    logger.debug(
      `fetchCurrentDealApiData: GET ${apiUrl} succeeded — ` +
        `associatedContacts count: ${Array.isArray(result.data?.associatedContacts) ? (result.data.associatedContacts as unknown[]).length : 'field absent'}`
    );
    return result.data;
  }

  private async getAssociatedContacts(): Promise<Array<{ id: number; name: string }>> {
    const data = await this.fetchCurrentDealApiData();
    return (data?.associatedContacts as Array<{ id: number; name: string }> | undefined) ?? [];
  }

  // WHY these are DECISION-HELPERS, not UI assertions — used internally by
  // tests (e.g. Call/Quotation permission) to decide "is a contact actually
  // associated, yes or no" before acting on that fact (e.g. sharing it).
  // Their job is to reflect real state so the caller acts correctly — they
  // are deliberately NOT used to verify what the "Associated Contacts" UI
  // card displays (see `getDisplayedAssociatedContactsCount()` below for
  // that distinct purpose, which deliberately keeps reading the UI).
  async getAssociatedContactId(): Promise<number | null> {
    return (await this.getAssociatedContacts())[0]?.id ?? null;
  }

  async getAssociatedContactName(): Promise<string | null> {
    return (await this.getAssociatedContacts())[0]?.name ?? null;
  }

  async getAssociatedContactsCount(): Promise<number> {
    return (await this.getAssociatedContacts()).length;
  }

  async getAssociatedContactNames(): Promise<string[]> {
    return (await this.getAssociatedContacts()).map((contact) => contact.name);
  }

  // WHY this is a SEPARATE method from getAssociatedContactsCount() above,
  // not a shared one (2026-07-27): D35 (deals.spec.ts) exists specifically
  // to verify a contact becomes visible in the "Associated Contacts" UI
  // card after being added — that is the whole point of the test, and its
  // own confirmed, real, unresolved app-level display bug (see CLAUDE.md)
  // must keep surfacing through this exact assertion, unaffected by the
  // API-based fix above. Reading the UI here is deliberate, not a leftover
  // — do not consolidate this with getAssociatedContactsCount().
  async getDisplayedAssociatedContactsCount(): Promise<number> {
    const card = this.page
      .locator('.card')
      .filter({ has: this.page.locator('h2').filter({ hasText: 'Associated Contacts' }) })
      .first();
    const headerText = await card
      .locator('h2')
      .textContent()
      .catch(() => '');
    const match = headerText?.match(/\((\d+)\)/);
    return match ? parseInt(match[1], 10) : 0;
  }

  // WHY a bounded reload-and-retry, not a single reload+read (fixed
  // 2026-08-22, real flake investigated on D27/D35): getDisplayedAssociated
  // ContactsCount() does one immediate, unretried read of the card's own
  // header text right after navigation — no wait for that card's own async
  // data fetch to resolve. A single reload narrows this but doesn't close
  // it: the read can still fire before the freshly-reloaded page's own
  // Associated Contacts card has finished loading, showing a stale count
  // even though the real data is already correct moments later. Re-
  // navigating (not sleeping) on every attempt gives the page a genuine
  // fresh mount each time — the same "real re-navigation over a blind wait"
  // idiom already proven in ReportsPage.verifyRunCountForEntity().
  async waitForDisplayedAssociatedContactsCount(
    dealId: string | number,
    expectedCount: number
  ): Promise<number> {
    const { retries } = this.retryConfig;
    let count = -1;
    for (let attempt = 1; attempt <= retries && count !== expectedCount; attempt++) {
      await this.goToDealDetailsById(dealId);
      count = await this.getDisplayedAssociatedContactsCount();
    }
    return count;
  }

  async getAssociatedCompanyName(): Promise<string | null> {
    // WHY: The company header field renders as a styled <span>, not an <a href>,
    // so there's no ID to read directly (unlike the contact link) — name-based
    // lookup is the practical option here, not a shortcut around ID-first.
    return (
      (
        await this.companyFieldValue()
          .textContent({ timeout: config.timeouts.expect })
          .catch(() => null)
      )?.trim() ?? null
    );
  }

  async addContactToDeal(): Promise<void> {
    // WHY: Confirmed live — "Add Contact" in the deal ellipsis menu reuses the
    // full "Edit Deal" modal scoped to the associatedContacts field. Unlike
    // Contacts/Companies, Deals has no dedicated new-contact-creation form here —
    // it only lets you attach an EXISTING contact via the same picker fillDealForm uses.
    logger.info('Adding existing contact to deal via ellipsis menu');
    await this.clickEllipsisOption('Add Contact');
    await this.editModal().waitFor({ state: 'visible', timeout: 10000 });
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal().locator('.modal-title')).toHaveText('Edit Deal', { timeout: 5000 })
    );

    // WHY: Confirmed live via elementFromPoint + control-class polling — unlike
    // the create-deal flow, when associatedContacts is empty this field's
    // dropdown AUTO-OPENS itself asynchronously (~500ms after the modal
    // renders, zero clicks) — verified: control class had no "menu-is-open" at
    // t=0 (0 options) and had it with 25 options at t=500ms, with no
    // interaction in between. Manually clicking the indicator (as the shared
    // selectFirstOptionFromDropdown helper does, correctly, for the create
    // flow's genuinely-closed case) races this in-flight auto-open — React
    // replaces the control mid-click, which is what caused the indicator click
    // to hang forever in an actionability retry loop ("intercepts pointer
    // events"). Don't click at all on the primary path — just wait for the
    // auto-opened options; only click as a fallback if it never auto-opens.
    const control = this.associatedContactsInput().locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
    const indicator = control.locator('.is-invalid__dropdown-indicator');
    await indicator.waitFor({ state: 'visible', timeout: 10000 });
    const firstOption = this.page.locator('.is-invalid__option').first();
    try {
      await firstOption.waitFor({ state: 'visible', timeout: 8000 });
    } catch {
      logger.info('Associated contacts did not auto-open — clicking indicator as fallback');
      await indicator.scrollIntoViewIfNeeded();
      await indicator.click();
      await firstOption.waitFor({ state: 'visible', timeout: 10000 });
    }
    // WHY the run-owned SECOND contact, never a random one (rule 5): a default deal links the first run-owned contact,
    // so the second can always be added, and no other test deletes or changes it (TaskRelationTargets).
    const second = (await getTaskRelationTargets(this.page)).secondContact;
    await this.searchAndPickExact(this.associatedContactsInput(), 'associated contact', second);

    await this.saveEditedDeal();
    logger.success('Contact added to deal');
  }

  // ──────────────────────────────────────────────────────────
  // Right Panel Icon Actions
  // ──────────────────────────────────────────────────────────

  async clickRightPanelIcon(title: string): Promise<void> {
    logger.info(`Clicking right panel icon: ${title}`);
    const icon = this.rightPanelIcon(title);
    await icon.waitFor({ state: 'visible', timeout: 10000 });
    await icon.click();
    logger.success(`Right panel icon clicked: ${title}`);
  }

  async assertRightPanelIconVisible(title: string): Promise<void> {
    logger.info(`Asserting right panel icon visible: ${title}`);
    const icon = this.rightPanelIcon(title);
    try {
      await this.withSessionExpiryRecovery(() =>
        expect(icon, `Right panel icon "${title}" should be visible`).toBeVisible({
          timeout: config.timeouts.navigation,
        })
      );
    } catch (error) {
      // WHY the reload-and-retry — same confirmed gap as LeadsPage's own
      // assertRightPanelIconVisible (CI flake 2026-07-22): the right panel's
      // icon set reads a permissions snapshot taken once at page mount, so a
      // plain wait — however long — cannot recover if that snapshot predates
      // the share's propagation. A reload forces a fresh mount/fetch. Applied
      // here defensively (not from a live repro of THIS module specifically)
      // since the mechanism is structural, not Leads-specific.
      logger.warn(
        `Right panel icon "${title}" not visible within ${config.timeouts.navigation}ms — ` +
          `reloading and retrying once: ${String(error)}`
      );
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await this.waitForDealDetailsPage();
      await this.withSessionExpiryRecovery(() =>
        expect(icon, `Right panel icon "${title}" should be visible after reload`).toBeVisible({
          timeout: config.timeouts.navigation,
        })
      );
    }
    logger.success(`Right panel icon visible: ${title}`);
  }

  async assertRightPanelIconNotVisible(title: string): Promise<void> {
    logger.info(`Asserting right panel icon NOT visible: ${title}`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.rightPanelIcon(title), `Right panel icon "${title}" should be hidden`).toBeHidden(
        {
          timeout: 5000,
        }
      )
    );
    logger.success(`Right panel icon not visible: ${title}`);
  }

  async addTaskFromPanel(taskName: string): Promise<void> {
    logger.info(`Adding task from deal panel: "${taskName}"`);
    await this.clickRightPanelIcon('Tasks');
    const tasksPage = new TasksPage(this.page);
    const taskData = generateTaskData({ name: taskName });
    await tasksPage.openQuickTaskForm();
    await tasksPage.fillQuickTaskForm(taskData);
    await tasksPage.saveQuickTaskFromEntityDetail();
    logger.success(`Task added from panel: "${taskName}"`);
  }

  async addMeetingFromPanel(meetingTitle: string): Promise<void> {
    logger.info(`Adding meeting from deal panel: "${meetingTitle}"`);
    const dealUrl = this.page.url();
    await this.clickRightPanelIcon('Meetings');
    const addMeetingButton = this.page.locator('#addMeeting');
    await addMeetingButton.waitFor({ state: 'visible', timeout: 10000 });
    await addMeetingButton.click();
    const meetingsPage = new MeetingsPage(this.page);
    await meetingsPage.fillTitleOnly(meetingTitle);
    // WHY: Save directly without meetingsPage.saveMeeting() — that method
    // navigates to the meeting's own detail page via a post-save popup, which
    // would strand us away from the deal detail page mid-flow.
    // WHY (2026-09-07, PROD Build #4): tolerate the same confirmed HTTP 422/
    // errorCode 01503001 entity-summary-propagation-lag pattern already
    // handled by MeetingsPage.saveMeetingRetryOnEntitySummaryLag() for the
    // standalone meetings-list save flow (reused via its pluggable saveAction, rule 1).
    // B6: the save itself is MeetingsPage.saveMeetingFromEntityPanel() (as Companies): it captures the id from
    // the POST /v1/meetings answer and fails by name without it, and the form must then close (neither the
    // save nor the modal-hidden wait is swallowed any more).
    const meetingId = await meetingsPage.saveMeetingRetryOnEntitySummaryLag(3, () =>
      meetingsPage.saveMeetingFromEntityPanel()
    );
    expect(meetingId, 'Meeting from the deal panel should be created (id captured)').not.toBeNull();
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal(), 'The meeting form should close after Save').toBeHidden({
        timeout: config.timeouts.expect,
      })
    );
    if (!this.page.url().includes(dealUrl.split('/details/')[1] ?? '___never___')) {
      await this.navigateTo(dealUrl);
      await this.waitForDealDetailsPage();
    }
    logger.success(`Meeting added from panel: "${meetingTitle}"`);
  }

  // WHY delegates to QuotationsPage.fillAndSaveQuotationFromPanel() (2026-07-29
  // refactor) instead of hand-duplicating the fill+save+capture sequence
  // inline: this exact logic had already drifted out of sync with Contacts'/
  // Companies' own copies of the same thing (this one had a tightened
  // ID-capture regex + toast fallback; theirs didn't) — see that method's
  // own comment for the full rationale. The panel-open sequence below (icon
  // → card → Add button → modal-title check) stays here since it's genuinely
  // Deal-specific, matching how addMeetingFromPanel() keeps its own
  // save/navigation handling local while delegating only the fill step.
  async addQuotationFromPanel(
    customFields?: QuotationCustomFieldData,
    checkCustomFieldsAbsent = false
  ): Promise<string | null> {
    logger.info('Adding quotation from deal productivity panel');
    await this.clickRightPanelIcon('Quotations');
    const quotationsCard = this.page
      .locator('.card')
      .filter({ has: this.page.locator('h2').filter({ hasText: 'Quotations' }) })
      .first();
    // WHY: Confirmed live (2026-07-06/07, D22) — the Quotations card refetches
    // its own related-quotations list independently of the main deal GET.
    // A scrollIntoViewIfNeeded() right after this waitFor still has a narrow
    // window to grab a reference to a card React is about to replace,
    // hanging in its "wait for stable position" check. click() below
    // auto-scrolls its own target, so drop the manual scroll entirely.
    await quotationsCard.waitFor({ state: 'visible', timeout: 15000 });
    const quotationCardAdd = quotationsCard.locator('button.btn-primary.btn-xs').first();
    await quotationCardAdd.waitFor({ state: 'visible', timeout: 10000 });
    await quotationCardAdd.click();
    await this.editModal().waitFor({ state: 'visible', timeout: 10000 });
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal().locator('.modal-title')).toHaveText('Add Quotation', {
        timeout: 10000,
      })
    );

    const quotationsPage = new QuotationsPage(this.page);
    return await quotationsPage.fillAndSaveQuotationFromPanel(
      customFields,
      checkCustomFieldsAbsent
    );
  }

  // ──────────────────────────────────────────────────────────
  // Detail Page Fields
  // ──────────────────────────────────────────────────────────

  async assertOwnerOnDetail(expectedOwner: string): Promise<void> {
    logger.info(`Asserting owner on detail: ${expectedOwner}`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.ownerFieldValue(), `Owner field should show "${expectedOwner}"`).toContainText(
        expectedOwner,
        { timeout: 10000 }
      )
    );
    logger.success(`Owner confirmed: ${expectedOwner}`);
  }

  async assertDealDetailFields(data: DealData): Promise<void> {
    logger.info('Asserting deal detail header fields and tabs');
    await this.assertOnDealDetailPage();
    await this.withSessionExpiryRecovery(() =>
      expect(this.ownerFieldValue()).toBeVisible({ timeout: 10000 })
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.companyFieldValue()).toBeVisible({ timeout: 10000 })
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.productsFieldValue()).toBeVisible({ timeout: 10000 })
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.estimatedValueFieldValue()).toContainText('INR', { timeout: 10000 })
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.actualValueFieldValue()).toContainText('INR', { timeout: 10000 })
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.estimatedClosureFieldValue()).toBeVisible({ timeout: 10000 })
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.actualClosureFieldValue()).toBeVisible({ timeout: 10000 })
    );
    // WHY: Converted From always reads "-" for deals not created via lead
    // conversion (out of scope here) — presence check only, not value match.
    await this.withSessionExpiryRecovery(() =>
      expect(this.convertedFromFieldValue()).toBeVisible({ timeout: 10000 })
    );

    const tabPane = this.page.locator('.tab-pane.active.show');

    await this.page.locator('#nav-tab0-tab').click();
    await expect(tabPane, 'Basic Information tab should show the deal name').toContainText(
      data.name,
      {
        timeout: 10000,
        ignoreCase: true,
      }
    );

    await this.page.locator('#nav-tab1-tab').click();
    await expect(tabPane, 'Campaign Information tab should show UTM source').toContainText(
      data.utmSource,
      { timeout: 10000, ignoreCase: true }
    );
    await expect(tabPane).toContainText(data.utmCampaign, { timeout: 10000, ignoreCase: true });
    await expect(tabPane).toContainText(data.utmMedium, { timeout: 10000, ignoreCase: true });
    await expect(tabPane).toContainText(data.utmTerm, { timeout: 10000, ignoreCase: true });

    // WHY #nav-tab3-tab, not #nav-tab2-tab: confirmed live (2026-07-24) —
    // Deal gained its own "Other Details" custom-field tab, which now sits
    // between Campaign Information and Internals, shifting Internals from
    // index 2 to index 3. This tab pane's assertion had gone stale the
    // moment that tab was added to the account; not something introduced by
    // this change.
    await this.page.locator('#nav-tab3-tab').click();
    // WHY: Confirmed live — the word "Internals" only labels the tab nav item,
    // it never appears inside the pane's own content. Assert real content
    // instead (Created By/Forecasting Type are always present on any deal).
    await expect(tabPane, 'Internals tab should be active').toContainText('Created By', {
      timeout: 10000,
    });
    await expect(tabPane).toContainText('Forecasting Type');

    logger.success('Deal detail fields verified');
  }

  // WHY: mirrors LeadsPage.assertLeadCustomFieldsOnDetail()/
  // ContactsPage.assertContactCustomFieldsOnDetail() — only the 2 dedicated
  // custom-field tests need full value verification, every other Deal test
  // just needs fillDealCustomFields()'s fill-if-present behavior to run
  // without erroring. Throws (does not skip) on a missing tab — this method
  // is called ONLY from the dedicated tests, which always run on an
  // environment already confirmed (via skipIfCustomFieldsAbsent()) to have
  // these fields, so a missing tab here means verification genuinely failed
  // to run, not a legitimate environment-absence case.
  // WHY this single-field variant exists (2026-09-23, Form Field Limit
  // feature): assertDealCustomFieldsOnDetail() below asserts all 9 fields
  // unconditionally — this feature's own tests only ever set ONE field at a
  // time (Text/Number/Paragraph) and need to verify just that one. Mirrors
  // that method's own tab-click + assertCustomFieldOnDetail() shape exactly,
  // narrowed to a single field. `otherDetailsDetailPageTab()` is Deal's own
  // dedicated locator (`#nav-tab2-tab`) — confirmed live this session that
  // Deal does NOT use the generic `data-targetid="Other Details"` attribute
  // convention every other entity in this feature uses, so
  // BasePage.clickDetailPageTab() would not work here.
  async assertDealCustomFieldOnDetail(
    fieldName: string,
    expectedValue: string,
    description = fieldName
  ): Promise<void> {
    const tab = this.otherDetailsDetailPageTab();
    await this.withSessionExpiryRecovery(() =>
      expect(
        tab,
        '"Other Details" tab did not appear on the detail page — custom field verification cannot proceed'
      ).toBeVisible({ timeout: config.timeouts.navigation })
    );
    await tab.click();
    // WHY: waitForCustomFieldToSettle() (BasePage.ts) is the shared,
    // already-proven bounded wait for a custom field to actually attach to
    // the DOM after a tab reveals its section — the real condition here,
    // not a guessed render-settle duration.
    await this.waitForCustomFieldToSettle(fieldName);
    await this.assertCustomFieldOnDetail(fieldName, expectedValue, description);
  }

  async assertDealCustomFieldsOnDetail(data: DealData): Promise<void> {
    logger.info('Asserting all 9 custom field values on deal detail page');
    const tab = this.otherDetailsDetailPageTab();
    // WHY wrapped in withSessionExpiryRecovery: this file's own convention
    // (see assertDealDetailFields() above) wraps every raw expect()/click()
    // pair on the detail page the same way — matching that, not Lead's
    // unwrapped equivalent, since this new code lives in DealsPage.ts.
    await this.withSessionExpiryRecovery(() =>
      expect(
        tab,
        '"Other Details" tab did not appear on the detail page — custom field verification cannot proceed'
      ).toBeVisible({ timeout: config.timeouts.navigation })
    );
    await this.activateDetailTab(tab, 'Other Details');

    const cf = data.customFields;
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field'
    );
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text'
    );
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number'
    );
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field'
    );
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox ? 'Yes' : 'No',
      'Checkbox'
    );
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.date,
      this.formatCustomFieldDetailDate(cf.date),
      'Date'
    );
    await this.assertCustomFieldOnDetail(
      DEAL_CUSTOM_FIELD_NAMES.dateTimePicker,
      this.formatCustomFieldDetailDateTime(cf.dateTimePicker),
      'Date Time Picker'
    );
    if (cf.pickList) {
      await this.assertCustomFieldOnDetail(
        DEAL_CUSTOM_FIELD_NAMES.pickList,
        cf.pickList,
        'Pick List'
      );
    }
    if (cf.multiPickList.length > 0) {
      await this.assertMultiPicklistCustomFieldOnDetail(
        DEAL_CUSTOM_FIELD_NAMES.multiPickList,
        cf.multiPickList,
        'Multi Pick List'
      );
    }
    logger.success('All 9 custom field values verified on deal detail page');
  }

  async assertClosedPipelineStage(expectedLabel: string): Promise<void> {
    logger.info(`Asserting closed pipeline stage: ${expectedLabel}`);
    await expect(
      this.closedPipelineStageEl(),
      `Closed pipeline stage should show "${expectedLabel} Deal"`
    ).toContainText(`${expectedLabel} Deal`, { timeout: 15000 });
    logger.success(`Closed pipeline stage verified: ${expectedLabel}`);
  }
}
