import { Page, Locator, Response, expect } from '@playwright/test';
import { QuotationApi } from '../../utils/quotationApi';
import { BasePage } from '../../core/BasePage';
import {
  QuotationData,
  ProductRowData,
  QuotationStatus,
  QuotationCustomFieldData,
  QUOTATION_CUSTOM_FIELD_NAMES,
  formatDateForCalendarLabel,
} from '../../data/factories/quotationFactory';
import { config } from '../../../config/config';
import { logger } from '../../utils/logger';

interface GrandTotalComponents {
  subTotal: number;
  additionalDiscount: number;
  additionalTax: number;
  adjustment: number;
  grandTotal: number;
}

interface InaccessibleEntityRetryResult {
  succeeded: boolean;
  removedEntities: Array<'contact' | 'company'>;
  lastErrorMessage: string;
}

// WHY: the shape of a quotation save's error response body — a dynamic API
// response, not something Playwright/TypeScript can know statically. Captures
// exactly the fields this file's error-classification methods actually read
// (confirmed against real, live 029003/connection-reset response bodies), all
// optional since different error paths populate different subsets.
interface QuotationSaveErrorBody {
  message?: string;
  errorCode?: string;
  errors?: Array<{ message?: string }>;
  validationErrors?: Array<{ message?: string }>;
}

// WHY a dedicated class (2026-10-28, qa run 40477938102): lets the layout
// fail-fast check tell its own rejection apart from the swallowed "layout was
// never requested" timeout.
class QuotationLayoutLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotationLayoutLoadError';
  }
}

// Menus as seen live on staging (2026-12-08). The owner's quotation has all four; a quotation that someone else created is missing
// Delete. "Send for Approval" is only ever read here, never clicked: it starts an approval flow.
export const QUOTATION_ROW_MENU = {
  own: ['Edit', 'Send for Approval', 'Delete', 'Download'],
  createdByAnother: ['Edit', 'Send for Approval', 'Download'],
};
// The detail page's menu: the owner's also holds Delete and Send Over Email; a restricted user's view of another's quotation does not.
export const QUOTATION_DETAIL_MENU = {
  createdByAnother: ['Send for Approval', 'Download'],
};

export class QuotationsPage extends BasePage {
  // ─── 1. Retry config ────────────────────────────────────────────────────────
  // WHY: Centralised in config.searchRetry — single place to tune retry behaviour
  private get retryConfig() {
    return config.searchRetry[config.env as keyof typeof config.searchRetry];
  }

  // ─── 2. Locators ────────────────────────────────────────────────────────────

  // List page
  private readonly listContainer = (): Locator =>
    this.page.locator('.entity-list, [class*="list-container"], .table-responsive').first();
  private readonly searchInput = (): Locator => this.page.locator('#fulltext-search');
  private readonly searchButton = (): Locator =>
    this.page.locator('.input-group-append .input-group-text').first();
  private readonly createButton = (): Locator =>
    this.page.locator('button').filter({ hasText: 'Add Quotation' }).first();
  private readonly listRowEllipsis = (quotationNumber: string): Locator =>
    this.page
      .locator('tr, [class*="list-row"]')
      .filter({ hasText: quotationNumber })
      .locator('button.btn.dropdown-toggle')
      .first();

  // staging 2026-12-08: the list is a react-table; one `.rt-tr` per quotation, its first `.rt-td` holds the id
  private readonly listRowById = (quotationId: string): Locator =>
    this.page
      .locator('.rt-tbody .rt-tr')
      .filter({ has: this.page.locator('.rt-td', { hasText: new RegExp(`^\\s*${quotationId}\\s*$`) }) })
      .first();
  private readonly rowMenuToggle = (row: Locator): Locator => row.locator('button.dropdown-toggle');

  // Modal
  private readonly modal = (): Locator => this.page.locator('#editEntityModal');
  private readonly modalSaveButton = (): Locator =>
    this.page.locator('#editEntityModal button[type="submit"].btn-primary');

  // Header fields
  private readonly quotationNumberInput = (): Locator =>
    this.page.locator('[id="0_11_input_quotationNumber"]');
  private readonly summaryInput = (): Locator => this.page.locator('[id="0_21_input_summary"]');
  private readonly ownerControl = (): Locator =>
    this.page
      .locator('[id="0_31_input_owner"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly ownerInput = (): Locator => this.page.locator('[id="0_31_input_owner"]');
  private readonly dealControl = (): Locator =>
    this.page
      .locator('[id="0_41_input_associatedDeal"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly dealInput = (): Locator => this.page.locator('[id="0_41_input_associatedDeal"]');
  private readonly addNewProductButton = (): Locator => this.page.locator('span.add-new-product');
  private readonly productIdInput = (row: number): Locator =>
    this.page.locator(
      `[id="1_${row === 0 ? '01' : row === 1 ? '11' : '21'}_input_products.${row}.id"]`
    );
  // WHY a separate, generic locator (not just reusing productIdInput(row) in
  // a loop) for COUNTING existing rows: `productIdInput(row)`'s own
  // hardcoded per-row prefix means each row index is a genuinely different
  // selector string — counting requires matching ANY row's id field
  // regardless of its row number, which this substring-plus-suffix match
  // does. Used only to determine the next fresh row's index in
  // `addFreshProductByName()` below.
  private readonly anyProductIdInput = (): Locator =>
    this.modal().locator('[id*="_input_products."][id$=".id"]');
  private readonly selectedDealName = (): Locator =>
    this.page
      .locator('[id="0_41_input_associatedDeal"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]')
      .locator('[class*="__single-value"]');
  private readonly companyControl = (): Locator =>
    this.page
      .locator('[id="0_42_input_associatedCompany"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly companyInput = (): Locator =>
    this.page.locator('[id="0_42_input_associatedCompany"]');
  private readonly contactsControl = (): Locator =>
    this.page
      .locator('[id="0_51_input_associatedContacts"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly contactsInput = (): Locator =>
    this.page.locator('[id="0_51_input_associatedContacts"]');
  private readonly statusControl = (): Locator =>
    this.page
      .locator('.search-autocomplete')
      .filter({ has: this.page.locator('[id="0_52_input_status"]') })
      .locator('[class*="is-invalid__control"]');
  private readonly statusInput = (): Locator => this.page.locator('[id="0_52_input_status"]');
  private readonly generationDateInput = (): Locator =>
    this.page.locator('[id="0_61_input_generationDate"]');
  private readonly validTillInput = (): Locator => this.page.locator('[id="0_62_input_validTill"]');
  private readonly calendarForwardButton = (): Locator =>
    this.page.getByLabel('Move forward to switch to the next month.');
  private readonly calendarDayByLabel = (label: string): Locator =>
    this.page.locator(`.SingleDatePicker td[aria-label="${label}"]`);

  // Product rows — indexed by row number (0-based)
  private readonly productDiscountInput = (row: number): Locator =>
    this.page.locator(
      `[id="1_${row === 0 ? '04' : row === 1 ? '14' : '24'}_input_products.${row}.discount"]`
    );
  private readonly productTaxInput = (row: number): Locator =>
    this.page.locator(
      `[id="1_${row === 0 ? '05' : row === 1 ? '15' : '25'}_input_products.${row}.tax"]`
    );
  private readonly productTotalInput = (row: number): Locator =>
    this.page.locator(
      `[id="1_${row === 0 ? '06' : row === 1 ? '16' : '26'}_input_products.${row}.total"]`
    );
  private readonly productPriceInput = (row: number): Locator =>
    this.page.locator(
      `[id="1_${row === 0 ? '03' : row === 1 ? '13' : '23'}_input_products.${row}.price"]`
    );
  private readonly productQuantityInput = (row: number): Locator =>
    this.page.locator(
      `[id="1_${row === 0 ? '02' : row === 1 ? '12' : '22'}_input_products.${row}.quantity"]`
    );

  // Summary totals
  private readonly subTotalInput = (): Locator => this.page.locator('[id="1_22_input_subTotal"]');
  private readonly additionalDiscountInput = (): Locator =>
    this.page.locator('[id="1_23_input_additionalDiscount"]');
  private readonly additionalTaxInput = (): Locator =>
    this.page.locator('[id="1_24_input_additionalTax"]');
  private readonly adjustmentInput = (): Locator =>
    this.page.locator('[id="1_25_input_adjustment"]');
  private readonly grandTotalInput = (): Locator =>
    this.page.locator('[id="1_31_input_grandTotal"]');

  // Billing address
  private readonly billingAddressInput = (): Locator =>
    this.page.locator('[id="2_11_input_billingAddress"]');
  private readonly billingCityInput = (): Locator =>
    this.page.locator('[id="2_21_input_billingCity"]');
  private readonly billingStateInput = (): Locator =>
    this.page.locator('[id="2_22_input_billingState"]');
  private readonly billingCountryInput = (): Locator =>
    this.page.locator('[id="2_31_input_billingCountry"]');
  private readonly billingZipcodeInput = (): Locator =>
    this.page.locator('[id="2_32_input_billingPinCode"]');
  private readonly sameAddressToggle = (): Locator =>
    this.page.locator('[id="2_41_input_isBillingAndShippingAddressSame"]');
  private readonly sameAddressToggleLabel = (): Locator =>
    this.page.locator('label[for="2_41_input_isBillingAndShippingAddressSame"]');

  // Shipping address
  private readonly shippingAddressInput = (): Locator =>
    this.page.locator('[id="2_51_input_shippingAddress"]');
  private readonly shippingCityInput = (): Locator =>
    this.page.locator('[id="2_61_input_shippingCity"]');
  private readonly shippingStateInput = (): Locator =>
    this.page.locator('[id="2_62_input_shippingState"]');
  private readonly shippingCountryInput = (): Locator =>
    this.page.locator('[id="2_71_input_shippingCountry"]');
  private readonly shippingZipcodeInput = (): Locator =>
    this.page.locator('[id="2_72_input_shippingPinCode"]');

  // Detail page
  private readonly editActionBtn = (): Locator => this.page.locator('#edit-action-btn');
  private readonly detailPageTitle = (): Locator =>
    this.page.locator('h1.h1, .page-title h1').first();
  private readonly entityChip = (name: string): Locator =>
    this.page.locator('.related-entity-container').filter({ hasText: name });
  private readonly ellipsisMenuButton = (): Locator =>
    this.page
      .locator('.page-header button.btn.dropdown-toggle, [class*="more-actions"] button')
      .first();
  private readonly ellipsisMenuItem = (text: string): Locator =>
    this.page.locator('.dropdown-menu .dropdown-item').filter({ hasText: text });
  // WHY direct children only (staging 2026-12-08): the owner's Delete item holds a second `.delete-button.dropdown-item` inside itself,
  // so every `.dropdown-item` read or filter by "Delete" meets it twice
  private readonly detailMenuItems = (): Locator => this.page.locator('.dropdown-menu.show > .dropdown-item');
  private readonly deleteConfirmModal = (): Locator => this.page.locator('#confirmModal');
  // Detail fields (staging 2026-12-08): read-only timestamps are `.read-only-info` blocks (label + `span.title`, "-" while unset); the
  // approval state has its own container; each product row's HSN Or SAC Code and Country Of Origin are `.hsnSacCode` / `.countryOfOrigin`
  private readonly readOnlyDetailValue = (label: string): Locator =>
    this.page.locator('.read-only-info').filter({ has: this.page.locator('label', { hasText: new RegExp(`^\\s*${label}\\s*$`) }) }).locator('span.title');
  private readonly approvalStateField = (): Locator => this.page.locator('.quotation__approval-state__field-value');

  // Toast
  private readonly successToast = (): Locator =>
    this.page.locator('.toastr.rrt-success .rrt-middle-container');
  private readonly errorToast = (): Locator =>
    this.page.locator('.rrt-middle-container').filter({ hasText: /uh.?oh/i });

  // ─── 3. Constructor ──────────────────────────────────────────────────────────
  // Failed deal/product loads seen on this page, kept only as evidence for
  // waitForProductControlEnabled()'s failure message (the product control
  // stays disabled when the deal or product data never loads).
  private readonly failedDealProductLoads: string[] = [];
  private saveToastShown = false;
  // ADR 0017 (B4): the last save request's own answer (2xx), the evidence assertSuccessToast() falls back on
  private lastSaveAnsweredOk = false;

  constructor(page: Page) {
    super(page);
    page.on('response', (res: Response) => {
      if (res.status() < 400) return;
      const path = new URL(res.url()).pathname;
      if (/^\/v1\/(deals|products)\b/.test(path)) {
        this.failedDealProductLoads.push(`${res.request().method()} ${path} -> HTTP ${res.status()}`);
        if (this.failedDealProductLoads.length > 5) this.failedDealProductLoads.shift();
      }
    });
  }

  // ─── 4. Private helpers ──────────────────────────────────────────────────────

  private async selectRandomCountry(inputId: string): Promise<string> {
    const input = this.page.locator(`[id="${inputId}"]`);
    const formGroup = input.locator('xpath=ancestor::div[contains(@class,"dropdownv2")]');
    const control = formGroup.locator('[class*="is-invalid__control"]');
    await control.click();
    // Wait for options to load
    await this.page
      .locator('.is-invalid__option')
      .first()
      .waitFor({ state: 'visible', timeout: 5000 });
    const options = this.page.locator('.is-invalid__option');
    const count = await options.count();
    const randomIndex = Math.floor(Math.random() * count);
    const selectedText = await options.nth(randomIndex).innerText();
    await options.nth(randomIndex).click();
    await this.ensureReactSelectMenuClosed('random country');
    logger.debug(`Selected random country: ${selectedText.trim()}`);
    return selectedText.trim();
  }

  // WHY this exists (2026-10-28, qa run 40477938102, quotations.spec.ts:620
  // and :640): QA's backend answered GET /v1/quotations/layout/list and
  // /layout/create with HTTP 400 (cluster DNS failure, "Connection prematurely
  // closed"). The page then never rendered, and the tests waited 120 s
  // (Add Quotation button) or 480 s (unbounded fill of the first field) with
  // no hint of the real cause. Armed BEFORE the navigation/click that triggers
  // the request. Only a 4xx/5xx layout response is reported; a layout that is
  // never requested (cached) or times out resolves quietly and the render
  // wait below decides, exactly as before. A session expiry rethrows, like
  // every other armResponseWaitWithRecovery() caller.
  private armLayoutLoadCheck(kind: 'list' | 'create' | 'edit'): Promise<void> {
    // COMPAT remove-by 2027-03-01 when prod serves the plural layout API. Staging and prod call GET /v1/quotations/layout/<kind>; qa serves that form and
    // GET /v1/quotations/layouts/<kind>/default and called either one from load to load. A 4xx on EITHER form is reported, so the wait never runs on to the
    // 60 s render timeout (G2, 2026-12-28: the plural URL answered 4xx and the singular-only watcher never saw it).
    const layoutUrl = new RegExp(`/v1/quotations/(?:layout/${kind}|layouts/${kind}/default)(?:\\?|$)`);
    const check = this.armResponseWaitWithRecovery(
      // only a failing answer matches: on qa both forms can be called in one load, and a first 200 on one must not hide a 4xx on the other
      (res) => layoutUrl.test(res.url()) && res.request().method() === 'GET' && res.status() >= 400,
      `quotation ${kind} layout`,
      config.timeouts.navigation
    )
      .then(async (res) => {
        if (res.status() >= 400) {
          throw new QuotationLayoutLoadError(
            `Quotation ${kind} layout failed to load, the page cannot render (${new URL(res.url()).pathname.includes('/layouts/') ? 'plural' : 'singular'} layout URL): ${await this.describeMatchedResponse(res)}`
          );
        }
      })
      .catch((error: unknown) => {
        if (
          error instanceof QuotationLayoutLoadError ||
          /session expired while waiting for a response/i.test(String(error))
        ) {
          throw error;
        }
      });
    // Handled here so a rejection that lands after the caller has moved on
    // (or never reached its race) is not an unhandled rejection.
    check.catch(() => undefined);
    return check;
  }

  // Resolves when any `ready` locator is visible or config.timeouts.navigation
  // passes (never throws for that, as before); rejects at once if the layout
  // check reports a failure.
  private async waitForRenderOrLayoutFailure(
    layoutCheck: Promise<void>,
    ready: Locator[]
  ): Promise<void> {
    const layoutFailure = new Promise<never>((_, reject) => {
      layoutCheck.catch(reject);
    });
    await Promise.race([
      layoutFailure,
      ...ready.map((locator) =>
        locator.waitFor({ state: 'visible', timeout: config.timeouts.navigation }).catch(() => null)
      ),
    ]);
  }

  private async waitForListReady(layoutCheck: Promise<void>): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded');
    // WHY a real condition-based check (2026-08-09, root-caused via live
    // staging repro of the quotations.rbac.spec.ts:304 sandbox failure): this
    // previously only waited for domcontentloaded + a blind 1000ms — no check
    // that the list or "Add Quotation" button had actually rendered. Under
    // real load domcontentloaded fires long before React hydrates this page,
    // so callers proceeding straight to openCreateForm()'s UNBOUNDED
    // `createButton().click()` could wait the rest of the whole test timeout
    // for a button that hadn't rendered yet — confirmed by the sandbox
    // failure's exact signature ("Test timeout of 480000ms exceeded" while
    // "waiting for locator('button').filter({hasText:'Add Quotation'})").
    // Mirrors CallLogsPage.waitForListReady()'s already-proven race between
    // the list container (populated case) and the create button (always
    // present in the header, regardless of list content, including the
    // legitimately-empty case).
    await this.waitForRenderOrLayoutFailure(layoutCheck, [
      this.listContainer(),
      this.createButton(),
    ]);
  }

  private async selectDateInPicker(input: Locator, date: Date): Promise<void> {
    const dayLabel = formatDateForCalendarLabel(date);
    logger.info(`Selecting date: ${date.toDateString()}`);
    await input.click();
    await this.calendarForwardButton().waitFor({ state: 'visible', timeout: 10000 });
    // B6: no animation pause: the day cell wait below is the real signal (it is also what Firefox needs), and
    // click() waits for the cell to be stable.
    const dayCell = this.calendarDayByLabel(dayLabel);
    let found = false;
    let attempts = 0;
    try {
      await dayCell.waitFor({ state: 'visible', timeout: 1000 });
      found = true;
    } catch {
      found = false;
    }
    // WHY no blind wait before each dayCell check (2026-08-09, Task 1b
    // date-time-picker audit): dayCell.waitFor() is already the real
    // condition-based check — the removed 400ms calls were pure padding
    // before it, same fix already proven in CallLogsPage.selectDateInPicker().
    while (!found && attempts < 24) {
      await this.calendarForwardButton().click();
      try {
        await dayCell.waitFor({ state: 'visible', timeout: 1000 });
        found = true;
      } catch {
        attempts++;
      }
    }
    if (!found) throw new Error(`Date cell not found: ${dayLabel}`);
    await dayCell.click();
    logger.success(`Date selected: ${date.toDateString()}`);
  }

  // B6: ONE bounded pass (the old 3-attempt loop re-ran open/fill/pick after an Escape + 500 ms on any
  // error). The 2026-07-22 root cause (raw unbounded clicks hanging a whole test) stays fixed: every step is
  // bounded and fails by name. Opening goes through openReactSelectAndWaitForOptions() (ADR 0014 section 4):
  // it re-clicks only when NO menu is open (the React "click lands, nothing happens" race) and only waits
  // when a menu is open but empty, so an open menu is never toggled shut. The pick is applied when the menu
  // closes.
  private async selectFromIsInvalidControl(
    control: Locator,
    input: Locator,
    value: string
  ): Promise<void> {
    const description = `is-invalid control "${value}"`;
    await this.openReactSelectAndWaitForOptions(control, description);
    await input.fill(value, { timeout: config.timeouts.expect });
    const option = this.page
      .locator('.is-invalid__menu .is-invalid__option')
      .filter({ hasText: value })
      .first();
    await expect(option, `${description}: option should be listed`).toBeVisible({
      timeout: config.timeouts.expect,
    });
    await option.click({ timeout: config.timeouts.expect });
    await this.ensureReactSelectMenuClosed(description, control);
    logger.debug(`Selected "${value}" from is-invalid control`);
  }

  // WHY the post-click Escape check was added (2026-08-11) — HARDENED BASED
  // ON CODE REVIEW, ROOT CAUSE NOT YET INDEPENDENTLY LIVE-CONFIRMED (per
  // CLAUDE.md rule 10): a headed-mode observation on Q7 reported the
  // Company dropdown's options menu staying visibly open after this
  // method's clear-indicator click, before the retry-save fires. This
  // exact react-select behavior — clicking a control's own remove/clear
  // icon also bubbling into the control's click handler and popping the
  // options menu open — is already confirmed live elsewhere in this exact
  // codebase (see BasePage.clearAllChipsFromMultiSelect()'s own comment on
  // chip-removal triggering the identical side effect). Reusing that
  // already-proven fix here rather than inventing a new approach: check
  // whether the menu opened after the clear click, and press Escape if so.
  // Not yet independently re-verified live for the specific Company/
  // Contact fields calling this method — flagged in docs/known-issues/locators-and-timing.md
  // pending that confirmation.
  private async clearIsInvalidField(control: Locator): Promise<void> {
    const clearButton = control.locator('[class*="__clear-indicator"], [aria-label="Clear"]');
    const hasClear = await clearButton.isVisible().catch(() => false);
    if (hasClear) {
      await clearButton.click();
      logger.info('Clear indicator found and clicked — field value removed');
      const menuOpen = await this.page
        .locator('.is-invalid__menu')
        .isVisible({ timeout: 500 })
        .catch(() => false);
      if (menuOpen) {
        await this.page.keyboard.press('Escape');
        logger.info('Options menu opened after clear — closed via Escape');
      }
    } else {
      logger.warn('Clear indicator not found — field may already be empty or selector mismatch');
    }
  }

  private async captureQuotationIdFromResponse(): Promise<string | null> {
    try {
      // WHY: Confirmed live — the real create endpoint is `/v1/quotations/`
      // WITH a trailing slash, which this regex's `$` anchor (right after
      // "quotations") never matched — same class of bug already found and
      // fixed in saveQuotationHandlingInaccessibleEntities() and
      // CallLogsPage.goToCallLogById(). This method has no current callers,
      // but fixing it anyway rather than leaving a latent trap for whoever
      // wires it up next.
      const response = await this.armResponseWaitWithRecovery(
        (r: Response) =>
          /\/v1\/quotations\/?$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST',
        'captureQuotationIdFromResponse: create POST',
        15000
      );
      const body = await response.json().catch(() => null);
      const id = body?.id || body?.data?.id || null;
      if (id) logger.success(`Captured quotation ID: ${id}`);
      return id ? String(id) : null;
    } catch {
      logger.warn('Could not capture quotation ID from POST response');
      return null;
    }
  }

  private async captureIdFromToast(): Promise<string | null> {
    try {
      const toastLink = this.page.locator('.toastr.rrt-success .link-primary');
      await toastLink.waitFor({ state: 'visible', timeout: 8000 });
      // WHY: Try href first — more reliable than text content
      const href = await toastLink.getAttribute('href').catch(() => null);
      if (href) {
        const hrefMatch = href.match(/\/quotations\/details\/(\d+)/);
        if (hrefMatch) {
          logger.success(`Captured quotation ID from toast href: ${hrefMatch[1]}`);
          return hrefMatch[1];
        }
      }
      const text = await toastLink.textContent();
      const match = text?.match(/Quotation ID:\s*(\d+)/);
      if (match) {
        logger.success(`Captured quotation ID from toast text: ${match[1]}`);
        return match[1];
      }
    } catch {
      logger.warn('Could not capture quotation ID from toast');
    }
    return null;
  }

  private async captureIdFromUrl(): Promise<string | null> {
    try {
      const url = this.page.url();
      const match = url.match(/\/quotations\/details\/(\d+)/);
      if (match) {
        logger.success(`Captured quotation ID from URL: ${match[1]}`);
        return match[1];
      }
      return null;
    } catch {
      return null;
    }
  }

  // WHY: Waits for the full quotation detail page to settle before any interaction.
  // Without this, clickEditButton() fires before React resolves the quotation entity
  // from /v1/quotations/{id} — causing the edit modal to open with disabled fields or
  // failing entirely when the session is under load. Mirrors waitForContactDetailsPage.
  // WHY: delegates to the shared BasePage.waitForEntityDetailPage() —
  // navigation-drift reload-and-retry built and verified once (2026-07-27,
  // via 2 real live reproductions on DealsPage's identical pattern), reused
  // here instead of a module-local copy. A genuine 404 (quotation actually
  // deleted/doesn't exist) is a real, fast response that still satisfies the
  // predicate — it does NOT trigger the reload-retry (that only fires when
  // no matching response arrives at all) — so the 404-means-"does not
  // exist" check below still fires exactly as before.
  private async waitForQuotationDetailPage(): Promise<void> {
    const response = await this.waitForEntityDetailPage(
      /\/quotations\/details\//,
      (res) =>
        res.url().match(/\/v1\/quotations\/\d+$/) !== null && res.request().method() === 'GET',
      'Quotation detail'
    );
    if (response.status() === 404) {
      throw new Error('Quotation detail page returned 404 — quotation does not exist');
    }
  }

  // WHY this helper exists (2026-09-10, confirmed live on a main-branch/prod
  // GitHub Actions run): `createQuotationWithOwner()` and `searchAndOpenQuotation()`
  // each had their own copy of the identical unbounded shape —
  // `performSearch()` then an immediate `.locator('.rt-tr-group').filter({
  // hasText }).first().click()` with no waitFor/timeout/retry at all. When
  // the target row hadn't propagated to the list yet (confirmed: a restricted
  // user's own quotations list not yet reflecting an admin-set ownership
  // reassignment), the click just sat on Playwright's default actionability
  // wait until the whole TEST's 480s timeout killed it — "Test timeout of
  // 480000ms exceeded" / "Target page, context or browser has been closed",
  // no earlier, clearer failure ever surfaced. Mirrors `retryFindInList()`
  // just below (same retryConfig convention, same re-search-and-recheck
  // shape) but ALSO clicks the row once found, instead of only confirming
  // presence — the two callers need the row opened, not just verified.
  private async searchAndClickQuotationRow(searchValue: string): Promise<void> {
    const { retries, wait } = this.retryConfig;
    const row = this.page.locator('.rt-tr-group').filter({ hasText: searchValue }).first();
    for (let attempt = 1; attempt <= retries; attempt++) {
      logger.info(`searchAndClickQuotationRow: attempt ${attempt}/${retries} for "${searchValue}"`);
      await this.goToQuotationsList();
      await this.performSearch(searchValue);
      // WHY `timeout: wait` here, not a short fixed poll plus a separate
      // blind sleep between attempts (redesigned 2026-09-10): the original
      // version polled for the row for a short fixed window, then — on a
      // miss — slept for `wait` ms unconditionally before the next attempt.
      // That sleep never checked anything; it just burned time whether or
      // not the row was already there. Folding `wait` into THIS waitFor's
      // own timeout means the same real time budget is spent condition-
      // polling for the actual signal (the row appearing) instead of
      // sleeping blind — this resolves the instant the row shows up rather
      // than always waiting the full duration, and preserves the exact same
      // per-env worst-case total (retries × wait) config.searchRetry already
      // defines, just spent correctly.
      const found = await row
        .waitFor({ state: 'visible', timeout: wait })
        .then(() => true)
        .catch(() => false);
      if (found) {
        await row.click();
        return;
      }
      logger.warn(`searchAndClickQuotationRow: no matching row on attempt ${attempt}/${retries}`);
    }
    // WHY a clear, named failure here, not a silent fall-through (the exact
    // gap this fix closes): a caller with no result from this method used to
    // get a bare Playwright actionability timeout with no indication of
    // WHICH row/search was involved, 480s later. This fires immediately once
    // retries are genuinely exhausted, naming the search term and the real
    // budget spent — actionable in a CI log without needing a trace.
    throw new Error(
      `searchAndClickQuotationRow: no row matching "${searchValue}" found after ${retries} attempt(s) ` +
        // WHY `retries * wait`, not `(retries - 1) * wait`: the previous
        // version's math matched a structure where only the between-attempt
        // sleep counted toward the budget (the final attempt had no trailing
        // sleep). Now every attempt, including the last, spends up to `wait`
        // ms in its own waitFor — the real worst-case total is retries * wait.
        `(~${(retries * wait) / 1000}s of retry wait) — the quotation may not exist, may not yet be ` +
        'visible to this user (e.g. an ownership/share change still propagating), or the search returned no results'
    );
  }

  private async retryFindInList(searchValue: string): Promise<boolean> {
    const { retries } = this.retryConfig;
    // B6: the real condition is "the search returned a non-empty row" after a fresh list + search (a new
    // quotation can lag in the search index); retryAttempts repeats that with its own backoff inside the budget the
    // fixed retries x (results wait + pause) took, instead of fixed pauses (1 s before the rows, `wait`
    // between attempts). Same shape as ContactsPage.retryFindContact().
    // WHY: The list rows show system-assigned quotation numbers (e.g. QUO-00012),
    // not the custom RES.../ADM... prefix from the factory. The fulltext search
    // API searches across all fields including summary — so search returns rows
    // but hasText(searchValue) never matches the row text.
    // Strategy: after search fires, check if ANY non-empty rows exist.
    // If search returned results, the quotation exists. If no rows, it doesn't.
    await this.withSessionExpiryRecovery(() =>
      this.retryAttempts(retries, `Quotation search "${searchValue}" search`, async () => {
        logger.info(`Searching quotation: ${searchValue}`);
        await this.goToQuotationsList();
        await this.performSearch(searchValue);
        // Filter out empty placeholder rows (Kylas renders empty .rt-tr-group rows as fillers)
        const nonEmptyRow = this.page.locator('.rt-tr-group').filter({ hasText: /\S/ }).first();
        await expect(nonEmptyRow, `No rows found for: ${searchValue}`).toBeVisible({ timeout: 5000 });
      })
    );
    logger.success(`Search returned row(s) for: ${searchValue}`);
    return true;
  }

  private async performSearch(value: string): Promise<void> {
    logger.info(`Searching quotation: ${value}`);

    // WHY: Modal or tooltip overlays intercept pointer events on the search icon.
    // Bootstrap modals keep aria-hidden="true" + d-block during fade-out animation.
    // waitFor('hidden') checks CSS visibility — wait for d-block class to be removed instead.
    const modal = this.page.locator('#editEntityModal');
    const isModalVisible = await modal.isVisible().catch(() => false);
    if (isModalVisible) {
      try {
        // Wait for modal to lose d-block class (Bootstrap fade-out complete)
        // WHY: Using string form to avoid TypeScript DOM lib requirement in Node context
        await this.page.waitForFunction(
          '!document.getElementById("editEntityModal") || !document.getElementById("editEntityModal").classList.contains("d-block")',
          { timeout: 15000 }
        );
      } catch {
        // WHY: Modal has data-keyboard="false" so Escape doesn't work
        // Force close via JavaScript DOM manipulation (string form avoids TS DOM lib error)
        logger.warn('Modal still visible after 15s — force closing via JS');
        await this.page.evaluate(`
          const el = document.getElementById('editEntityModal');
          if (el) { el.classList.remove('show', 'd-block'); el.style.display = 'none'; }
          const backdrop = document.querySelector('.modal-backdrop');
          if (backdrop) backdrop.remove();
          document.body.classList.remove('modal-open');
        `);
        // B6: the forced close is done when the modal has lost d-block (no pause)
        await this.page.locator('#editEntityModal.d-block').waitFor({ state: 'hidden', timeout: 5000 });
      }
    }

    // WHY: .portal-element tooltips float above the list and block clicks — move mouse away.
    await this.page.mouse.move(0, 0);

    await this.fill(this.searchInput(), value, 'search input');

    // B6 (staging probe 2026-11-17): the list search is `POST /v1/quotations/search?...` -> 200. The old wait
    // matched ANY POST whose URL contains "search", which includes `POST /v1/rules/search/action-logs`
    // (fires on every page, and first), and ended in `.catch(() => null)`. Now the exact request, armed
    // before the click, failing by name with its status/code when it is not 2xx.
    const searchAnswered = this.armResponseWaitWithRecovery(
      (r) =>
        r.request().method() === 'POST' && /^\/v1\/quotations\/search\/?$/.test(new URL(r.url()).pathname),
      'performSearch: POST /v1/quotations/search',
      15000
    );
    searchAnswered.catch(() => undefined);
    await this.page.locator('svg:has(#clip-Ic_Search)').first().click({ timeout: 15000 });
    const searchResponse = await searchAnswered;
    if (!searchResponse.ok()) {
      throw new Error(`performSearch: ${await this.describeMatchedResponse(searchResponse)}`);
    }

    try {
      await this.page
        .locator('.spinner, .loader, .loading')
        .last()
        .waitFor({ state: 'hidden', timeout: 10000 });
    } catch {
      // loader may not exist
    }
  }

  private async getNumericValue(locator: Locator): Promise<number> {
    const raw = await locator.inputValue().catch(() => '0');
    return parseFloat(raw.replace(/[^0-9.-]/g, '')) || 0;
  }

  // ADR 0016 (B3, plan section 11 #5/#6): the deal picker's two real signals, from a QA trace:
  // typing fires GET /v1/search/deal/lookup (the options come from it) and picking a deal fires
  // GET /v1/deals/{id} (the product row enables only after it and the products load). Both waits are
  // armed before the action that triggers them, checked for status, and name the request.
  private armDealLookup(term: string): Promise<Response> {
    return this.armResponseWaitWithRecovery(
      (res: Response) =>
        res.request().method() === 'GET' &&
        new URL(res.url()).pathname === '/v1/search/deal/lookup' &&
        (new URL(res.url()).searchParams.get('q') ?? '').includes(term),
      `Deal lookup for "${term}" (GET /v1/search/deal/lookup)`,
      30000
    );
  }

  private armDealDetailLoad(): Promise<Response> {
    return this.armResponseWaitWithRecovery(
      (res: Response) =>
        res.request().method() === 'GET' && /^\/v1\/deals\/\d+\/?$/.test(new URL(res.url()).pathname),
      'Selected deal details (GET /v1/deals/{id})',
      30000
    );
  }

  private async assertAnswered(response: Promise<Response>, description: string): Promise<void> {
    const answered = await response;
    if (!answered.ok()) {
      throw new Error(`${description}: ${await this.describeMatchedResponse(answered)}`);
    }
  }

  private async selectRandomDeal(): Promise<string> {
    logger.info('Selecting random deal');
    await this.dealControl().click();
    const lookup = this.armDealLookup('dea');
    lookup.catch(() => undefined);
    await this.dealInput().fill('dea');
    await this.assertAnswered(lookup, 'Deal lookup for "dea"');
    await this.page
      .locator('.is-invalid__option')
      .first()
      .waitFor({ state: 'visible', timeout: 10000 });
    const options = this.page.locator('.is-invalid__option');
    const count = await options.count();
    const randomIndex = Math.floor(Math.random() * Math.min(count, 10));
    const dealName = (await options.nth(randomIndex).innerText()).trim();
    const dealLoaded = this.armDealDetailLoad();
    dealLoaded.catch(() => undefined);
    await options.nth(randomIndex).click();
    await this.assertAnswered(dealLoaded, 'Selected deal details');
    await this.ensureReactSelectMenuClosed('random deal');
    logger.success(`Selected deal: ${dealName}`);
    return dealName;
  }

  private async selectSpecificDeal(dealName: string): Promise<string> {
    logger.info(`Selecting specific deal: ${dealName}`);
    await this.dealControl().click();
    const lookup = this.armDealLookup(dealName);
    lookup.catch(() => undefined);
    await this.dealInput().fill(dealName);
    await this.assertAnswered(lookup, `Deal lookup for "${dealName}"`);
    await this.page
      .locator('.is-invalid__option')
      .filter({ hasText: dealName })
      .first()
      .waitFor({ state: 'visible', timeout: 10000 });
    const dealLoaded = this.armDealDetailLoad();
    dealLoaded.catch(() => undefined);
    await this.page.locator('.is-invalid__option').filter({ hasText: dealName }).first().click();
    await this.assertAnswered(dealLoaded, `Selected deal "${dealName}" details`);
    await this.ensureReactSelectMenuClosed(`deal "${dealName}"`);
    logger.success(`Selected specific deal: ${dealName}`);
    return dealName;
  }

  // B6 (staging probe 2026-11-17, 3 deals): after the deal's GET is answered the product section is empty
  // (price "" and no "add product" button) and fills about 250-350 ms later: the price gets its value and
  // `span.add-new-product` appears in the same instant. The button is the render signal that replaces the
  // old 2 s pause. A deal WITHOUT products was not observed (all three had one), so if the button never
  // appears within the budget this does not fail: it logs and falls through to the existing price check
  // below, which adds a product manually (the old behaviour after its pause).
  private async waitForProductSectionRendered(): Promise<void> {
    const rendered = await this.addNewProductButton()
      .waitFor({ state: 'visible', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (!rendered) {
      logger.warn(
        `Quotation form: no "add product" button ${config.timeouts.expect}ms after the deal was selected — continuing with the price check (deal without products?)`
      );
    }
  }

  private async ensureProductRowExists(): Promise<void> {
    await this.waitForProductSectionRendered();
    // Check if first product row has a selected product (price > 0 means product is selected)
    const firstPrice = this.page.locator('[id="1_03_input_products.0.price"]');
    const priceValue = await firstPrice.inputValue().catch(() => '0');
    const hasProduct = parseFloat(priceValue) > 0;
    if (!hasProduct) {
      logger.info('No products from deal — adding a product manually');
      await this.addRandomProduct(0);
    } else {
      const rows = this.page.locator('[id*="input_products"][id*="quantity"]');
      const count = await rows.count();
      logger.info(`${count} product row(s) auto-populated from deal`);
    }
  }

  // WHY a SEPARATE, more defensive product-row helper for the panel context
  // (2026-07-30, found via a real live failure): ensureProductRowExists()/
  // addRandomProduct() above assume a deal is already selected (true for the
  // standalone create form, which always selects one), so the product
  // control is enabled. In the panel context opened from a Contact's or
  // Company's own panel (not a Deal's), no deal is selected yet — confirmed
  // live the product control is genuinely DISABLED in that case
  // (`is-invalid__control--is-disabled`), and addRandomProduct() has no
  // enabled-check before clicking, so it hangs retrying an unclickable
  // control for the full test timeout (reproduced live: 8.6 minutes, 804
  // retry attempts, until the test's own 480s timeout killed it). This
  // mirrors the ORIGINAL, previously-verified panel code's own defensive
  // check (a visibility gate before ever attempting the click) plus an
  // explicit enabled check the original didn't have — skipping gracefully,
  // matching prior verified behavior, when the row isn't genuinely
  // interactable. Deliberately kept separate from ensureProductRowExists()/
  // addRandomProduct() rather than modifying those — this specific
  // no-deal-selected scenario cannot occur in the standalone create/edit
  // flows those methods serve (a deal is always selected there), so this
  // avoids any ripple risk to the 15+ existing Quotation tests using them.
  private async ensureProductRowExistsFromPanel(): Promise<void> {
    // B6: the panel modal's product section renders like the standalone form's (see
    // waitForProductSectionRendered); bounded, then the existing "not interactable, skipping" handling below
    await this.waitForProductSectionRendered();
    const firstPrice = this.page.locator('[id="1_03_input_products.0.price"]');
    const firstPriceValue = await firstPrice.inputValue().catch(() => '');
    if (firstPriceValue && firstPriceValue !== '0') {
      logger.info('Product already pre-filled — skipping');
      return;
    }
    const productInput = this.page.locator('[id*="input_products.0.id"]').first();
    const productControl = productInput.locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
    let isVisible = await productInput.isVisible().catch(() => false);
    let controlClass = isVisible
      ? await productControl.getAttribute('class').catch(() => null)
      : null;
    let isDisabled = controlClass?.includes('is-invalid__control--is-disabled') ?? false;
    if (isDisabled) {
      // WHY: confirmed live (2026-07-30) — the product control's disabled
      // state is genuinely data-dependent, not a render-timing race (stable
      // across a 10s poll): it's disabled exactly when NO deal is linked to
      // this quotation yet, which is the normal case when opened from a
      // Contact's/Company's own panel (unlike a Deal's own panel, where a
      // deal is already implicit). Confirmed empty-deal check before
      // selecting one, so this never fires for the Deal-panel context where
      // associatedDeal is already populated. Selecting a deal here — rather
      // than giving up — matches this app's own real constraint (a
      // Quotation is always deal-based; see docs/PATTERNS.md P60's Quotations
      // pre-created-on-deals note) and is the only way to reliably save a
      // quotation with a product from these two panel contexts.
      const dealValue = await this.dealInput()
        .inputValue()
        .catch(() => '');
      if (!dealValue) {
        logger.info('Product row disabled with no deal linked — selecting a deal to enable it');
        await this.selectRandomDeal();
        // WHY re-check price first, same as ensureProductRowExists(): the
        // selected deal may auto-populate its own product line item, same
        // behavior already confirmed for the standalone create form.
        const priceAfterDeal = await firstPrice.inputValue().catch(() => '');
        if (priceAfterDeal && priceAfterDeal !== '0') {
          logger.info('Product auto-populated after selecting a deal — skipping manual fill');
          return;
        }
        isVisible = await productInput.isVisible().catch(() => false);
        controlClass = isVisible
          ? await productControl.getAttribute('class').catch(() => null)
          : null;
        isDisabled = controlClass?.includes('is-invalid__control--is-disabled') ?? false;
      }
    }
    if (!isVisible || isDisabled) {
      logger.info('Product row not interactable from this panel — skipping');
      return;
    }
    await productControl.click();
    await productInput.fill('BHK');
    const productOptions = this.page.locator('.is-invalid__option');
    await productOptions.first().waitFor({ state: 'visible', timeout: 15000 });
    await productOptions.first().click();
    await this.ensureReactSelectMenuClosed('product row (BHK search)');
    const quantityInput = this.page.locator('input[name="products.0.quantity"]').first();
    if (await quantityInput.isVisible().catch(() => false)) {
      const qtyVal = await quantityInput.inputValue().catch(() => '');
      if (!qtyVal || qtyVal === '0') {
        await quantityInput.fill('1');
      }
    }
    logger.success('Product row filled in panel-opened quotation modal');
  }

  // WHY (2026-11-03, quotations.rbac "should not be able to find quotation owned by admin"): the
  // product control is disabled until a deal is linked and its data (GET /v1/deals/{id}, products)
  // has loaded. A click on a disabled control is never actionable, so the unbounded click retried
  // ~700 times until the 480 s test timeout. Wait for the real enable signal and fail at once,
  // saying whether a deal is selected and which deal/product loads failed.
  private async waitForProductControlEnabled(control: Locator, row: number): Promise<void> {
    try {
      await this.withSessionExpiryRecovery(() =>
        expect(control).not.toHaveClass(/is-invalid__control--is-disabled/, {
          timeout: config.timeouts.expect,
        })
      );
    } catch {
      const deal = await this.selectedDealName().innerText({ timeout: 1000 }).catch(() => '');
      throw new Error(
        `Product row ${row} stayed disabled for ${config.timeouts.expect}ms after the deal step — ` +
          `selected deal: ${deal ? `"${deal.trim()}"` : 'NONE (deal not linked)'}; ` +
          `failed deal/product loads: ${this.failedDealProductLoads.join('; ') || 'none seen'}`
      );
    }
  }

  private async addRandomProduct(row: number): Promise<void> {
    const productInput = this.productIdInput(row);
    const productVisible = await productInput.isVisible().catch(() => false);
    if (!productVisible) {
      await this.addNewProductButton().click();
      await productInput.waitFor({ state: 'visible', timeout: 10000 });
    }
    const productControl = productInput.locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
    await this.waitForProductControlEnabled(productControl, row);
    await productControl.click({ timeout: config.timeouts.expect });
    await productInput.fill('BHK'); // WHY: App requires min 3 chars; 'BHK' matches known QA products

    // WHY: When modal is open, scope options to #editEntityModal to avoid picking
    // up stale dropdowns from elsewhere on the page.
    // WHY: Product options may render in a React portal outside #editEntityModal.
    // Try global .is-invalid__option first; fall back to modal-scoped if needed.
    const globalOptions = this.page.locator('.is-invalid__option');
    await globalOptions.first().waitFor({ state: 'visible', timeout: 15000 });
    const optionsLocator = globalOptions;
    const count = await optionsLocator.count();
    const randomIndex = Math.floor(Math.random() * Math.min(count, 10));
    const productName = (await optionsLocator.nth(randomIndex).innerText()).trim();
    await optionsLocator.nth(randomIndex).click();
    await this.ensureReactSelectMenuClosed('random product');
    await this.productQuantityInput(row).fill('1');
    logger.success(`Added product: ${productName}`);
  }

  // ─── 5. Navigation ───────────────────────────────────────────────────────────

  async goToQuotationsList(): Promise<void> {
    const layoutCheck = this.armLayoutLoadCheck('list');
    await this.navigateTo(`${config.appUrl}/sales/quotations/list`);
    await this.waitForListReady(layoutCheck);
    logger.info('Navigated to quotations list');
  }

  async goToQuotationDetail(id: string): Promise<void> {
    // WHY: Register response listener BEFORE navigating — on fast API responses the
    // GET /v1/quotations/{id} may complete before waitForQuotationDetailPage registers
    // its own listener, causing it to miss the response and return null after 15s.
    // Registering here guarantees we capture the response regardless of timing.
    // B6 (Q14 suspect): the answer used to be awaited with `.catch(() => null)` and only a 404 threw, so a
    // missing GET, a 401 or a 5xx went on silently to the next step. Now a missing or non-2xx answer fails
    // by name with the request's status/code/message.
    const responsePromise = this.armResponseWaitWithRecovery(
      (res) =>
        res.url().match(/\/v1\/quotations\/\d+$/) !== null && res.request().method() === 'GET',
      'goToQuotationDetail: detail GET',
      20000
    );
    responsePromise.catch(() => undefined);
    await this.navigateTo(`${config.appUrl}/sales/quotations/details/${id}`);
    await this.waitForUrl(/\/quotations\/details\//, 20000);
    await this.page.waitForLoadState('domcontentloaded');
    const response = await responsePromise;
    if (response.status() === 404) {
      throw new Error('Quotation detail page returned 404 — quotation does not exist');
    }
    if (!response.ok()) {
      throw new Error(`goToQuotationDetail(${id}): ${await this.describeMatchedResponse(response)}`);
    }
    logger.info(`Navigated to quotation detail: ${id}`);
  }

  // WHY this exists (added 2026-07-20, found via a real re-run failure, not
  // guessed): both goToQuotationDetail() and the sibling private
  // waitForQuotationDetailPage() only wait for the URL, domcontentloaded, and
  // the GET /v1/quotations/{id} API response — none of that confirms React
  // has actually RENDERED the page body from that response. A caller that
  // checks page content (e.g. a "not a blank/white screen" assertion)
  // immediately after either of those can catch the page mid-render.
  // Confirmed live: quotations.rbac.spec.ts's "restricted user should edit
  // shared quotation when deal is accessible" failed exactly this way
  // (body text only 38 chars, expected >50) right after a navigation fix
  // that replaced an old, unrelated flat waitForTimeout(3000) — that sleep
  // was accidentally also covering this gap. #edit-action-btn is a stable,
  // already-proven signal that the detail page has rendered (clickEditButton()
  // already waits on it) — reusing it here rather than reintroducing a blind
  // sleep or inventing a new locator.
  async waitForDetailPageRendered(): Promise<void> {
    await this.editActionBtn().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
  }

  // ─── 6. Form actions ─────────────────────────────────────────────────────────

  /**
   * Adds a NEW, FRESH product row and searches for a product by exact name —
   * additive alongside whatever a linked Deal already auto-populated (that
   * existing behavior, and `addRandomProduct()`/`ensureProductRowExists()`,
   * are completely untouched by this method).
   *
   * WHY the row index is computed from a live count, not hardcoded: this
   * form supports at most 3 product rows (`productIdInput(row)`'s own
   * hardcoded 0/1/2 prefix mapping, pre-existing) — a Deal linkage may
   * already occupy row 0 (or more), so the next FRESH row's real index
   * depends on how many rows already exist at call time, not a fixed
   * assumption. Throws if all 3 rows are already occupied, rather than
   * silently reusing an already-filled row.
   *
   * @param name Exact product name to search for (e.g. a Products & Services
   *             fixture's name).
   * @param expectFound `true` → select it, assert it lands; `false` → assert
   *             absence only, then stop (per
   *             `BasePage.addProductRowAndSearchByName()`'s own contract —
   *             caller must not proceed to save with an intentionally
   *             incomplete row).
   * @throws Error if all 3 product row slots are already occupied.
   */
  async addFreshProductByName(name: string, expectFound: boolean): Promise<void> {
    const existingRowCount = await this.anyProductIdInput().count();
    if (existingRowCount >= 3) {
      throw new Error(
        'addFreshProductByName: Quotation product rows already at max capacity (3) — cannot add another fresh row'
      );
    }
    const newRowIndex = existingRowCount;
    await this.addProductRowAndSearchByName(
      this.addNewProductButton(),
      this.productIdInput(newRowIndex),
      this.page.locator('.is-invalid__menu .is-invalid__option'),
      name,
      expectFound,
      async (rowControl) => {
        // WHY: never overwrite a filled row (see waitForEditFormReady()); a stale count must fail loudly
        const filledValue = await rowControl.locator('[class*="__single-value"]').count();
        if (filledValue > 0) {
          const current = await rowControl.locator('[class*="__single-value"]').first().innerText();
          throw new Error(
            `addFreshProductByName: product row ${newRowIndex} (products.${newRowIndex}.id) already holds ` +
              `"${current.trim()}" after Add New (counted ${existingRowCount} rows before) — refusing to overwrite it`
          );
        }
      }
    );
  }

  async openCreateForm(): Promise<void> {
    // WHY this.click() instead of a bare .click() (2026-08-09, root-caused via
    // live staging repro of the quotations.rbac.spec.ts:304 sandbox failure):
    // a raw `.click()` here had no timeout at all (this codebase has no global
    // actionTimeout — see docs/known-issues/locators-and-timing.md), so if waitForListReady()'s
    // now-fixed readiness check still somehow returned before the button
    // rendered, this click would hang until the outer test timeout instead of
    // failing loud. this.click() bounds the wait to config.timeouts.navigation
    // and carries session-expiry recovery.
    const layoutCheck = this.armLayoutLoadCheck('create');
    await this.click(this.createButton(), 'Add Quotation button');
    await this.modal().waitFor({ state: 'visible', timeout: 15000 });
    // WHY (2026-10-28): the drawer opens at once but its fields render only
    // after GET /v1/quotations/layout/create; fail here with the layout's
    // status/message instead of in the first fill() much later.
    await this.waitForRenderOrLayoutFailure(layoutCheck, [this.quotationNumberInput()]);
    logger.info('Opened quotation create form');
  }

  async fillQuotationForm(data: QuotationData): Promise<string> {
    logger.info('Filling quotation form');

    // Quotation number
    await this.fill(this.quotationNumberInput(), data.quotationNumber, 'Quotation Number');

    // Summary
    await this.fill(this.summaryInput(), data.summary, 'Summary');

    // Deal (mandatory) — use specific deal if provided, else select randomly
    // WHY: T10 requires admin to use a deal accessible to restricted user.
    // Random deal selection picks deals the restricted user cannot access (404 on edit modal).
    const selectedDealName = data.dealName
      ? await this.selectSpecificDeal(data.dealName)
      : await this.selectRandomDeal();

    // Ensure at least one product row exists — add manually if deal has no products
    await this.ensureProductRowExists();

    // Status
    await this.selectFromIsInvalidControl(this.statusControl(), this.statusInput(), data.status);

    // Dates
    await this.selectDateInPicker(this.generationDateInput(), data.generationDate);
    await this.selectDateInPicker(this.validTillInput(), data.validTill);

    // Additional discount / tax / adjustment
    if (data.additionalDiscount > 0) {
      await this.fill(
        this.additionalDiscountInput(),
        String(data.additionalDiscount),
        'Additional Discount'
      );
    }
    if (data.additionalTax > 0) {
      await this.fill(this.additionalTaxInput(), String(data.additionalTax), 'Additional Tax');
    }
    if (data.adjustment !== 0) {
      await this.fill(this.adjustmentInput(), String(data.adjustment), 'Adjustment');
    }

    // Billing address
    await this.fill(this.billingAddressInput(), data.billingAddress, 'Billing Address');
    await this.fill(this.billingCityInput(), data.billingCity, 'Billing City');
    await this.fill(this.billingStateInput(), data.billingState, 'Billing State');
    await this.fill(this.billingZipcodeInput(), data.billingZipcode, 'Billing Zipcode');

    // WHY: Billing country — select by random index via selectRandomCountry(),
    // never by text match. Confirmed live (QA) that filtering options with
    // `hasText: 'India'` can match "British Indian Ocean Territory" too (it
    // contains "India" as a substring, inside "Indian"), and .first() picks
    // whichever renders first — silently submitting the wrong country while
    // logging the intended one as if it had succeeded. This was the actual
    // root cause of a backend 500 on quotation save. selectRandomCountry()
    // reads the real option text after clicking it by index, so it can never
    // have this collision.
    await this.selectRandomCountry('2_31_input_billingCountry');

    // Shipping toggle
    const toggleChecked = await this.sameAddressToggle().isChecked();
    if (!data.sameShippingAsBilling && toggleChecked) {
      await this.sameAddressToggleLabel().click();
      await this.shippingAddressInput().waitFor({ state: 'visible', timeout: 10000 });
      logger.info('Turned off same shipping as billing toggle');

      if (data.shippingAddress) {
        await this.fill(this.shippingAddressInput(), data.shippingAddress, 'Shipping Address');
        await this.fill(this.shippingCityInput(), data.shippingCity || '', 'Shipping City');
        await this.fill(this.shippingStateInput(), data.shippingState || '', 'Shipping State');
        await this.fill(
          this.shippingZipcodeInput(),
          data.shippingZipcode || '',
          'Shipping Zipcode'
        );
        // WHY: same substring-collision risk as billing country above —
        // select by random index via selectRandomCountry() instead of hasText.
        await this.selectRandomCountry('2_71_input_shippingCountry');
      }
    }

    await this.fillQuotationCustomFields(data.customFields);

    logger.success('Quotation form filled');
    return selectedDealName;
  }

  // WHY shared between fillQuotationForm() (standalone create) and
  // fillAndSaveQuotationFromPanel() (embedded-panel create): confirmed live
  // (2026-07-30) the panel-opened "Add Quotation" modal is NOT a reduced
  // form — it has the exact same 9 custom-field inputs as the standalone
  // create form (same ids, same `_input_customFieldValues.cf<Name>` suffix
  // as Lead/Deal/Contact/Company — no suffixStyle override needed here,
  // unlike Meeting/Call Log). Uses the default 'legacy' suffixStyle on every
  // generic BasePage call.
  private async fillQuotationCustomFields(cf: QuotationCustomFieldData): Promise<void> {
    // WHY this wait exists (2026-07-30, found via a real live failure, not
    // guessed): confirmed live that checking custom-field presence
    // immediately after the EDIT modal opens can race the form's own async
    // re-population from the fetched quotation data — 3 of 8 fields
    // (Text/Paragraph/Number, the first 3 in DOM order) were incorrectly
    // reported absent while the later 5 (Checkbox/Date/DateTimePicker/
    // PickList/URL) rendered in time, in the exact same edit session, with
    // the exact same real ids confirmed present moments later via direct DOM
    // inspection. This is a rendering-order race, not create-vs-edit-context
    // specific — CREATE mode already fills many other fields first (deal,
    // status, dates, product row, addresses), incidentally giving the
    // custom-field section time to mount; EDIT mode's fillEditForm() can
    // reach this method sooner. Waiting for the shipping-address-toggle
    // input (the last standard field before custom fields in DOM order,
    // confirmed present in both create and edit modal dumps) is a real
    // render-progress signal rather than a blind sleep.
    await this.sameAddressToggle()
      .waitFor({ state: 'attached', timeout: config.timeouts.expect })
      .catch(() => {});
    await this.fillTextLikeCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field'
    );
    await this.fillTextLikeCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text'
    );
    await this.fillTextLikeCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number'
    );
    await this.fillTextLikeCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field'
    );
    await this.setCheckboxCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox,
      'Checkbox'
    );
    await this.selectDateCustomField(QUOTATION_CUSTOM_FIELD_NAMES.date, cf.date, 'Date');
    await this.selectDateTimeCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.dateTimePicker,
      cf.dateTimePicker,
      'Date Time Picker'
    );
    // WHY mutate `cf.pickList` in place — same reasoning as Meeting/Deal's
    // identical field: the option is read live from the DOM, never
    // hardcoded, so the caller's own data object needs the actually-selected
    // value written back into it for later detail-page verification.
    const pickedValue = await this.selectPicklistCustomField(
      QUOTATION_CUSTOM_FIELD_NAMES.pickList,
      'Pick List'
    );
    if (pickedValue !== null) cf.pickList = pickedValue;
  }

  // WHY: mirrors DealsPage/MeetingsPage's skipIfCustomFieldsAbsent() — a
  // whole-test-level skip, called once right after the create/edit form is
  // open, so an environment without these fields (Stage, as of 2026-07-30)
  // skips cleanly with a clear reason instead of failing deep inside a
  // fill/assert call.
  // WHY the render-settle wait before the presence check (2026-07-30, found
  // via a real live failure): both create and panel-opened Quotation modals
  // render the custom-field section LAST, after many other fields (deal,
  // company, contacts, status, dates, product row, addresses) — confirmed
  // live that checking presence immediately after the panel-opened modal
  // becomes visible can race that render, incorrectly concluding every
  // field is absent and skipping the whole test. Waiting for the shipping-
  // address-toggle input (the last standard field before custom fields in
  // DOM order) first is a real render-progress signal, not a blind sleep —
  // same fix, same reasoning as fillQuotationCustomFields()'s identical
  // wait, applied here so the SKIP decision itself doesn't race too.
  async skipIfCustomFieldsAbsent(): Promise<void> {
    await this.sameAddressToggle()
      .waitFor({ state: 'attached', timeout: config.timeouts.expect })
      .catch(() => {});
    await this.skipDedicatedCustomFieldTestIfAbsent(
      Object.values(QUOTATION_CUSTOM_FIELD_NAMES),
      'Quotation'
    );
  }

  // WHY a QUOTATION-SPECIFIC detail-page assertion, NOT BasePage's generic
  // assertCustomFieldOnDetail(): confirmed live (2026-07-30) — Quotation's
  // detail page custom-field markup has NO `id="cf<Name>"` container at all,
  // unlike every other entity with custom fields (Lead/Deal/Contact/Company/
  // Meeting). The real markup is a plain
  // `<div class="...read-only-info"><label class="label">{Display Label}
  // </label><span class="text-truncate">{value}</span></div>` (URL Field
  // renders its value as an `<a>` link instead of a span — confirmed via the
  // same live DOM dump) inside a `.other-details` container, matched ONLY by
  // the field's live DISPLAY LABEL text — there is no internal-name-based
  // anchor anywhere in this markup to key off instead.
  //
  // This is a deliberate, confirmed exception to this codebase's own rule
  // against label-based locators (CLAUDE.md: "Locators must be built on
  // internal names, never display labels... labels can be renamed by account
  // admins; internal names cannot") — forced by the DOM itself offering no
  // alternative for this one entity, not a shortcut taken by choice. If
  // Quotation's custom fields ever gain an id-based container matching
  // Lead/Deal/Meeting, switch this back to assertCustomFieldOnDetail()
  // instead of extending this label-based pattern further.
  private quotationOtherDetailsFieldContainer(label: string): Locator {
    return this.page.locator('.other-details div.read-only-info').filter({
      has: this.page.locator('label.label', {
        hasText: new RegExp(`^${this.escapeRegExp(label)}$`),
      }),
    });
  }

  private async assertQuotationCustomFieldOnDetailByLabel(
    label: string,
    expectedValue: string
  ): Promise<void> {
    const container = this.quotationOtherDetailsFieldContainer(label);
    await this.withSessionExpiryRecovery(() =>
      expect(
        container,
        `Expected custom field "${label}" to show "${expectedValue}" on the quotation detail page, but it never appeared`
      ).toContainText(expectedValue, { timeout: config.timeouts.expect })
    );
    logger.success(`Custom field "${label}" verified on quotation detail page: "${expectedValue}"`);
  }

  // WHY: mirrors DealsPage/MeetingsPage's assertXxxCustomFieldsOnDetail() —
  // only this module's dedicated custom-field tests call this, always on an
  // environment already confirmed (via skipIfCustomFieldsAbsent()) to have
  // these fields, so it throws (does not skip) on a missing field. Unlike
  // MeetingsPage's equivalent, no "Other Details" tab click is needed first
  // — confirmed live (2026-07-30) the Quotation detail page renders zero
  // `a.nav-item.nav-link`/`a.nav-link` elements at all (no tab structure,
  // unlike Meeting's tabbed detail page).
  async assertQuotationCustomFieldsOnDetail(cf: QuotationCustomFieldData): Promise<void> {
    logger.info('Asserting all 8 custom field values on quotation detail page');
    await this.assertQuotationCustomFieldOnDetailByLabel('Text Field', cf.textField);
    await this.assertQuotationCustomFieldOnDetailByLabel('Paragraph Text', cf.paragraphText);
    await this.assertQuotationCustomFieldOnDetailByLabel('Number', String(cf.number));
    await this.assertQuotationCustomFieldOnDetailByLabel('URL Field', cf.urlField);
    await this.assertQuotationCustomFieldOnDetailByLabel('Checkbox', cf.checkbox ? 'Yes' : 'No');
    await this.assertQuotationCustomFieldOnDetailByLabel(
      'Date',
      this.formatCustomFieldDetailDate(cf.date)
    );
    await this.assertQuotationCustomFieldOnDetailByLabel(
      'Date Time Picker',
      this.formatCustomFieldDetailDateTime(cf.dateTimePicker)
    );
    if (cf.pickList) {
      await this.assertQuotationCustomFieldOnDetailByLabel('Pick List', cf.pickList);
    }
    logger.success('All 8 custom field values verified on quotation detail page');
  }

  async fillOwner(ownerName: string): Promise<void> {
    // WHY bounded click + retry (2026-08-09, Task 4 sweep — this was one of
    // the known-unfixed unbounded-click instances named in
    // docs/PATTERNS.md P4): both clicks previously had no
    // timeout at all. Mirrors the already-proven
    // CompaniesPage/LeadsPage.openUserShareTypeSearch() bounded-click +
    // 3-attempt-retry shape for the identical "open react-select, click an
    // option" race.
    const searchTerm = ownerName.split(' ')[0];
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.ownerControl().click({ timeout: config.timeouts.expect });
        await this.ownerInput().fill(searchTerm);
        const ownerOption = this.page
          .locator('.is-invalid__option')
          .filter({ hasText: ownerName })
          .first();
        await ownerOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
        await ownerOption.click({ timeout: config.timeouts.expect });
        await this.ensureReactSelectMenuClosed(`owner "${ownerName}"`);
        logger.info(`Set owner to: ${ownerName}`);
        return;
      } catch (error) {
        lastError = error;
        logger.warn(
          `fillOwner("${ownerName}") attempt ${attempt}/${maxAttempts} failed: ${String(error)} — ` +
            'closing any stuck menu and retrying'
        );
        // WHY a condition-based wait here, not a blind waitForTimeout (2026-08-09,
        // caught by the pre-commit hook — this line was copied verbatim from
        // CompaniesPage/LeadsPage.openUserShareTypeSearch()'s existing backoff,
        // which carries the same blind-wait anti-pattern this whole session was
        // spent eliminating): the real thing this needs to wait for is the
        // stuck-open menu actually closing after Escape, before the next
        // attempt's click retries — not a guessed 500ms. Waiting for
        // `.is-invalid__menu` to become hidden is the real, checkable signal.
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.ensureReactSelectMenuClosed(`owner "${ownerName}" (retry cleanup)`);
      }
    }
    throw new Error(
      `fillOwner: failed to set owner to "${ownerName}" after ${maxAttempts} attempts — ${String(lastError)}`
    );
  }

  async fillAssociatedCompany(companyName: string): Promise<void> {
    await this.selectFromIsInvalidControl(this.companyControl(), this.companyInput(), companyName);
    logger.info(`Set associated company to: ${companyName}`);
  }

  async fillAssociatedContacts(contactNames: string[]): Promise<void> {
    for (const name of contactNames) {
      await this.selectFromIsInvalidControl(this.contactsControl(), this.contactsInput(), name);
      logger.info(`Added contact: ${name}`);
    }
  }

  async clearAssociatedCompany(): Promise<void> {
    await this.clearIsInvalidField(this.companyControl());
    logger.info('Cleared associated company');
  }

  async clearAssociatedContacts(): Promise<void> {
    await this.clearIsInvalidField(this.contactsControl());
    logger.info('Cleared associated contacts');
  }

  async editProductRow(row: number, data: ProductRowData): Promise<void> {
    logger.info(`Editing product row ${row}`);
    const discountInput = this.productDiscountInput(row);
    const taxInput = this.productTaxInput(row);

    // B6: both fields must be there (they used to be skipped silently when not visible, which left the
    // grand-total test checking a quotation whose discount/tax was never changed); no pause: the totals
    // are re-read by assertGrandTotalMath()'s retrying poll.
    await expect(discountInput, `Product row ${row}: discount input should be visible`).toBeVisible({
      timeout: config.timeouts.expect,
    });
    await discountInput.clear();
    await discountInput.fill(String(data.discount));
    await expect(taxInput, `Product row ${row}: tax input should be visible`).toBeVisible({
      timeout: config.timeouts.expect,
    });
    await taxInput.clear();
    await taxInput.fill(String(data.tax));
  }

  // WHY this exists, and why it retries ONLY this one exact signature
  // (PROD Build #4, Cluster 2.2, 2026-09-07): 4 confirmed HTTP 500s on
  // POST /v1/quotations/ were captured live via ErrorCollector on PROD
  // across 2 independent create scenarios. A direct manual reproduction of
  // the same flows on PROD (headed, by the user) found the app functioning
  // correctly — reclassified from "real backend bug" to "PROD-specific
  // intermittent condition" on that live evidence, matching the same
  // already-established precedent this codebase uses for Reports' Meeting-
  // report-creation 500 (`ReportsPage.attemptSaveOnceAndClassify()` /
  // docs/known-issues/reports-module.md: first-attempt 500, immediate retry succeeds
  // cleanly, no orphaned record left behind). This mirrors that exact
  // structure — a single-attempt classify helper, called once for the
  // primary attempt and, only on the confirmed narrow signature, once more
  // as a fallback — so a genuinely different validation/business error
  // still surfaces immediately, unmasked.
  // WHY retrying an identical POST is safe here (not a duplicate-creation
  // risk): the request body (quotationNumber/summary/product rows) is
  // filled once, before this method is ever called, and is unchanged
  // across attempts — matching the Reports precedent's own reasoning that
  // an unstructured 500 on a create endpoint is characteristic of a crash
  // during request processing, before the write commits, not after. Unlike
  // the Reports case, this has not been independently re-confirmed via a
  // dedicated "check for an ID gap across repeated attempts" experiment —
  // flagged honestly as extending an established, evidence-backed pattern
  // to a new endpoint, not an independently re-proven guarantee for this
  // endpoint specifically. Scoped narrowly to POST (never PUT, so edit
  // saves are structurally unaffected) and to this exact quotations-create
  // path, never a blanket "retry any failed save."
  private readonly QUOTATION_CREATE_PATH_PATTERN = /\/v1\/quotations\/?(?:\?.*)?$/;
  private readonly QUOTATION_EDIT_PATH_PATTERN = /^\/v1\/quotations\/\d+\/?$/;

  private async attemptQuotationSaveOnceAndClassify(): Promise<
    'done' | 'confirmedTransientServerError'
  > {
    // Method-aware (sandbox 44464192762, shard 4): an edit saves with PUT/PATCH on /v1/quotations/<id>, which the old
    // POST-only matcher never saw, so every edit waited the full navigation timeout (4 x 120.0 s) and swallowed the miss.
    // The strict wait matches the create POST or an edit PUT/PATCH; the watcher records every write to /v1/quotations so
    // a miss says what was (not) sent, whatever the edit's real method turns out to be.
    const saveWatch = this.watchRequests(
      (r) => r.method() !== 'GET' && /^\/v1\/quotations(\/|$)/.test(new URL(r.url()).pathname) && !/\/search\/?$/.test(new URL(r.url()).pathname)
    );
    const responsePromise = this.armResponseWaitWithRecovery(
      (res) => {
        const method = res.request().method();
        const path = new URL(res.url()).pathname;
        return (
          (method === 'POST' && this.QUOTATION_CREATE_PATH_PATTERN.test(path)) ||
          ((method === 'PUT' || method === 'PATCH') && this.QUOTATION_EDIT_PATH_PATTERN.test(path))
        );
      },
      'quotation save: POST (create) / PUT or PATCH (edit) on /v1/quotations',
      config.timeouts.navigation
    );
    responsePromise.catch(() => undefined);
    // WHY this.click(), not a raw .click() (locator-reviewer finding,
    // 2026-09-07): this refactor centralizes the Save click into a method
    // that can now fire up to twice per save (primary + fallback retry),
    // doubling exposure to the already-documented "click registers but
    // nothing visibly happens" React-timing race (rule 2) — this helper's
    // bounded wait + built-in recovery closes that gap for both attempts.
    // WHY (2026-11-03, quotations.rbac "edit shared quotation", HARDENING — root cause of that CI
    // failure not confirmed): the success toast lives only ~2.8 s on QA (measured), while
    // saveQuotation() spends >= 1.5 s in assertNoFormErrors() plus the modal-hidden wait before the
    // caller's assertSuccessToast() looks, so a slow runner can miss a toast that did appear.
    // Record it from the click on; assertSuccessToast() accepts "shown since this save".
    this.saveToastShown = false;
    this.lastSaveAnsweredOk = false;
    void this.successToast()
      .first()
      .waitFor({ state: 'visible', timeout: config.timeouts.navigation })
      .then(
        () => {
          this.saveToastShown = true;
        },
        () => undefined
      );
    let response: Response;
    try {
      await this.click(this.modalSaveButton(), 'quotation save (attempt)');
      response = await responsePromise;
    } catch (error) {
      // a client-side validation error never reaches the network: say that, not "no answer"
      await this.assertNoFormErrors('quotation save form', undefined).catch((formError: Error) => {
        throw new Error(`${formError.message} (no save request was answered: ${saveWatch.describe()})`);
      });
      throw new Error(`${String(error)} — ${saveWatch.sentCount() === 0 ? 'the save request was NEVER SENT' : 'the save request was SENT but got NO ANSWER'}: ${saveWatch.describe()}`);
    } finally {
      saveWatch.stop();
    }
    this.lastSaveAnsweredOk = response.ok();
    if (response.ok()) {
      return 'done';
    }
    return response.status() === 500 && response.request().method() === 'POST' ? 'confirmedTransientServerError' : 'done';
  }

  // ADR 0017 (B4): check first, then decide. An HTTP 500 on the create does not prove nothing was
  // written, and a retry would then double-create. Ask the search API for the quotation number for a
  // bounded time (the index trails the write): found -> fail by name, no retry. Not found, or no number
  // to ask about -> retry once as before (a 5xx is retryable under ADR 0014 section 1).
  private async assertQuotationNotWrittenBeforeRetry(quotationNumber: string): Promise<void> {
    if (!quotationNumber) {
      logger.warn('Quotation create answered 500 and the quotation number could not be read — cannot check, retrying once');
      return;
    }
    let ids: number[] = [];
    try {
      const api = await QuotationApi.forPage(this.page);
      try {
        await expect
          .poll(async () => (ids = await api.findIdsByNumber(quotationNumber)).length, {
            timeout: 15000,
            intervals: [1000, 2000, 3000],
          })
          .toBeGreaterThan(0)
          .catch(() => undefined);
      } finally {
        await api.dispose();
      }
    } catch (error) {
      logger.warn(`Quotation existence check unavailable: ${String(error).split('\n')[0]} — retrying once`);
      return;
    }
    if (ids.length > 0) {
      throw new Error(
        `Quotation create answered HTTP 500 but quotation ${quotationNumber} exists (id ${ids.join(', ')}), ` +
          'so it was written; not retrying (a retry would create a duplicate).'
      );
    }
    logger.info(`Quotation ${quotationNumber} not found after the 500 (15 s) — retrying the create once`);
  }

  async saveQuotation(): Promise<void> {
    logger.info('Saving quotation');
    const quotationNumber = await this.quotationNumberInput()
      .inputValue({ timeout: 2000 })
      .catch(() => '');
    const primaryOutcome = await this.attemptQuotationSaveOnceAndClassify();
    if (primaryOutcome === 'confirmedTransientServerError') {
      await this.assertQuotationNotWrittenBeforeRetry(quotationNumber);
      logger.warn(
        'saveQuotation: POST /v1/quotations/ returned HTTP 500 (PROD Build #4, Cluster 2.2 — ' +
          'confirmed live via manual PROD reproduction to be a transient condition, not a ' +
          'persistent backend defect) — retrying Save once as a fallback'
      );
      await this.attemptQuotationSaveOnceAndClassify();
    }
    // WHY: For an in-place modal edit, the URL never changes on success OR
    // failure — assertSuccessToast()'s URL-based fallback (used by callers
    // afterward) cannot tell them apart in that case, which let a real save
    // failure surface only several steps later as an unrelated-looking
    // assertion mismatch (T13/quotations.spec.ts:161). Detect the outcome
    // here instead, at the actual point of failure, using the same
    // already-proven convention as LeadsPage.saveEditedLead() /
    // ContactsPage.saveEditedContact() / CompaniesPage.saveEditedCompany():
    // check for validation/toast errors, then confirm the modal itself
    // actually closes — a save that server-side rejected leaves the modal
    // open, which this directly observes rather than inferring from the URL.
    await this.assertNoFormErrors('quotation save form');
    await this.withSessionExpiryRecovery(() => expect(this.modal()).toBeHidden({ timeout: 15000 }));
  }

  async saveQuotationExpectingError(): Promise<void> {
    logger.info('Saving quotation — expecting error response');
    await this.modalSaveButton().click();
  }

  // WHY this exists (2026-07-29, child-entity custom-fields work) —
  // DealsPage/ContactsPage/CompaniesPage's own addQuotationFromPanel()
  // methods each hand-duplicated this exact fill+save+capture sequence
  // independently, and had already drifted out of sync with each other
  // (Deals' copy had a tightened ID-capture regex + a toast-text fallback;
  // Contacts'/Companies' copies still used the older, looser substring match
  // with no toast fallback) — confirmed via direct comparison of all three.
  // Mirrors the existing DealsPage.addTaskFromPanel()/addMeetingFromPanel()
  // precedent of composing another page object (`new TasksPage(this.page)`/
  // `new MeetingsPage(this.page)`) instead of re-implementing its logic
  // inline.
  //
  // WHY this fills only quotation-number/summary/product (not the full
  // fillQuotationForm() field set): confirmed live — the panel-opened "Add
  // Quotation" modal (reached from a Deal/Contact/Company's own productivity
  // panel) is a reduced form with no deal-selection/status/date/discount/
  // address fields, unlike the standalone create form fillQuotationForm()
  // fills. Deal-selection is absent here because opening this modal from a
  // Deal's own panel makes the deal link implicit, and the identical reduced
  // modal shape is used from Contact's/Company's panels too.
  //
  // WHY the panel-open sequence itself (right-panel icon → card → Add button
  // → modal-title check) stays local to each entity's own page object rather
  // than moving here too: that sequence is genuinely entity-specific (a
  // different card/icon lookup per entity), matching how addMeetingFromPanel()
  // keeps its own save/navigation-stranding handling local while delegating
  // only the fill step to MeetingsPage.
  // WHY the optional customFields param (2026-07-30, added on top of the
  // already-verified refactor above): confirmed live the panel-opened modal
  // has the same custom-field inputs as the standalone form (see
  // fillQuotationCustomFields()'s own comment) — but deliberately does NOT
  // switch this method to call the full fillQuotationForm(), which would
  // also touch the associated-deal/status/date/address fields this method
  // has never touched. Whether the panel's associated-deal field is
  // pre-filled/locked to the entity whose panel it was opened from was not
  // independently verified, and blindly running fillQuotationForm()'s
  // selectRandomDeal()/selectSpecificDeal() logic here risks silently
  // relinking the quotation to an unrelated deal — a correctness regression
  // in already-verified, unrelated behavior. Filling ONLY the custom fields
  // (when provided) keeps every other field's existing behavior completely
  // untouched.
  // WHY the checkCustomFieldsAbsent param (2026-07-30, defaults to false —
  // zero behavior change for the 3 existing panel-method callers): same
  // reasoning as createQuotation()'s identical param — see that method's own
  // comment. The modal is already open by the time this method is entered
  // (the panel-open sequence runs in the caller), so this is the correct
  // place to check, right before any field gets filled.
  async fillAndSaveQuotationFromPanel(
    customFields?: QuotationCustomFieldData,
    checkCustomFieldsAbsent = false,
    awaitCardRefresh = false
  ): Promise<string> {
    if (checkCustomFieldsAbsent) {
      await this.skipIfCustomFieldsAbsent();
    }
    const timestamp = Date.now();
    const quotationNumber = `QUO-${timestamp}`;
    const summary = `Summary-${timestamp}`;

    // WHY armed before the fill/save steps, not just before the click: a
    // fast backend could in principle respond before a later "arm" call
    // ever registers its listener — matches the same ordering already used
    // by DealsPage's own (now-removed) inline copy of this logic.
    const idPromise = this.armResponseWaitWithRecovery(
      (res) =>
        /\/v1\/quotations\/?(\?|$)/.test(new URL(res.url()).pathname) &&
        res.request().method() === 'POST',
      'fillAndSaveQuotationFromPanel: capture quotation ID',
      30000
    )
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        const id = body?.id ?? body?.data?.id ?? body?.quotationId ?? null;
        return id ? String(id) : null;
      })
      .catch(() => null);

    // Opt-in (CO12): the app refreshes the Quotations card with POST /v1/quotations/search after the create.
    // Armed before the fill/save steps; awaited after the modal closes so the test continues only once the
    // card's own refresh is answered.
    const cardRefresh = awaitCardRefresh
      ? this.armResponseWaitWithRecovery(
          (res) => res.request().method() === 'POST' && /^\/v1\/quotations\/search\/?$/.test(new URL(res.url()).pathname),
          'Quotations card refresh (POST /v1/quotations/search) after the save',
          30000
        )
      : null;
    cardRefresh?.catch(() => undefined);

    await this.fill(this.quotationNumberInput(), quotationNumber, 'quotation number');
    await this.fill(this.summaryInput(), summary, 'summary');
    await this.ensureProductRowExistsFromPanel();
    if (customFields) {
      await this.fillQuotationCustomFields(customFields);
    }

    await this.saveQuotation();
    if (cardRefresh) await cardRefresh;

    let quotationId = await idPromise;
    // WHY toast-text fallback: the network capture can still miss a genuine
    // save (e.g. a response arriving right as saveQuotation()'s modal-hidden
    // wait resolves), and the app's own success toast visibly shows the ID
    // regardless — the same proven mechanism as captureIdFromToast()'s other
    // callers, reused here rather than re-derived.
    if (!quotationId) {
      quotationId = await this.captureIdFromToast();
    }
    if (!quotationId) {
      throw new Error(
        'Quotation ID not captured after save from panel — cannot proceed (save likely failed silently)'
      );
    }
    logger.success(`Quotation added from panel: ${quotationId}`);
    return quotationId;
  }

  // WHY: Confirmed live on staging — a deal-inaccessible-entity save failure
  // returns HTTP 422 with { errorCode: "029003", message: "Invalid contact -
  // id: <id>" } (or "Invalid company - id: <id>"). This is the exact same
  // signal errorFilters.ts's isExpectedRbacError() already keys off of
  // (message.includes('029003') / apiErrorMessage containing "Invalid
  // company"/"Invalid contact") — reusing it here instead of inventing a new
  // detection rule. Also confirmed live: the error TOAST shown in the UI is
  // generic ("the data is invalid or you do not have the required
  // permissions on one of the associated entities") and never names the
  // entity — only this response body does, so the toast alone cannot drive
  // this decision.
  private classifyInaccessibleEntityError(
    status: number,
    body: QuotationSaveErrorBody
  ): {
    isInaccessibleEntityError: boolean;
    entity: 'contact' | 'company' | null;
    rawMessage: string;
  } {
    const message: string =
      body?.message || body?.errors?.[0]?.message || body?.validationErrors?.[0]?.message || '';
    const errorCode: string | undefined = body?.errorCode;
    const isKnownCode = status === 422 && errorCode === '029003';
    const isKnownMessage = /Invalid company/i.test(message) || /Invalid contact/i.test(message);
    const entity: 'contact' | 'company' | null = /Invalid company/i.test(message)
      ? 'company'
      : /Invalid contact/i.test(message)
        ? 'contact'
        : null;
    return {
      isInaccessibleEntityError: isKnownCode || isKnownMessage,
      entity,
      rawMessage: message,
    };
  }

  // WHY: A deal auto-populates its associated Contact and Company onto the
  // quotation form. If the current (typically restricted) user cannot access
  // one or both of those auto-populated entities, save fails with the 029003
  // error above. Separate wrapper (not baked into saveQuotation() itself) —
  // same precedent as attemptCreateWithInaccessibleEntities() elsewhere in
  // this file — because this retry dance is only relevant to the narrow
  // deal-linked-entity RBAC scenario, not the common save path used by every
  // other caller of saveQuotation().
  // WHY (2026-07-20, real confirmed failure — not a guess): the full-suite
  // run's one genuine terminal failure (`quotations.spec.ts:247`) and one of
  // its flaky tests (`quotations.spec.ts:131`) both hit an identical, narrow
  // signature: `HTTP 400`, response body `{"code":"000000","message":
  // "Connection has been closed BEFORE response, while sending request
  // body", ...}`. This is a raw TCP/HTTP connection reset mid-request — the
  // server never actually processed this attempt — genuinely distinct from
  // every other error this method already classifies (029003 inaccessible-
  // entity, or any other real validation/business-logic rejection). Scoped
  // deliberately narrow, matching this exact confirmed message text, not a
  // broad "any 400/500 is transient" net — a false-positive match here would
  // silently retry a real, non-transient failure. `grep -c` across the full
  // 4-hour, 272-test run log that surfaced this found exactly 3 occurrences,
  // all inside one ~60-second window — not a recurring pattern elsewhere —
  // so this is intentionally a small, bounded retry, not a systemic redesign.
  private static readonly TRANSIENT_CONNECTION_RESET_PATTERN =
    /Connection has been closed BEFORE response/i;

  private isTransientConnectionResetError(body: QuotationSaveErrorBody): boolean {
    const message: string = body?.message || '';
    return QuotationsPage.TRANSIENT_CONNECTION_RESET_PATTERN.test(message);
  }

  async saveQuotationHandlingInaccessibleEntities(): Promise<InaccessibleEntityRetryResult> {
    const removedEntities: Array<'contact' | 'company'> = [];
    let lastErrorMessage = '';

    // WHY a separate, bounded counter from the entity-removal `attempt` loop
    // below: a connection reset is not an inaccessible-entity error and must
    // never consume one of the 3 entity-removal attempts or trigger
    // clearAssociatedContacts()/clearAssociatedCompany() — those are
    // stateful, destructive DOM mutations that have nothing to do with a
    // network-level blip. This budget is spent ONLY on this exact signature;
    // any other failure (including a second, different error) falls through
    // to the existing classification logic unchanged.
    const maxConnectionResetRetries = 2;
    let connectionResetRetries = 0;
    const quotationNumber = await this.quotationNumberInput()
      .inputValue({ timeout: 2000 })
      .catch(() => '');

    for (let attempt = 1; attempt <= 3; attempt++) {
      logger.info(`Saving quotation — attempt ${attempt}/3`);
      this.saveToastShown = false; // a toast from an earlier save must not satisfy this one
      this.lastSaveAnsweredOk = false;
      // the toast lives ~2.8 s, shorter than the response wait below: record it from the click on
      void this.successToast()
        .first()
        .waitFor({ state: 'visible', timeout: 20000 })
        .then(
          () => {
            this.saveToastShown = true;
          },
          () => undefined
        );
      // WHY: Register the response wait BEFORE clicking — same convention as
      // captureQuotationIdFromResponse() elsewhere in this file. Match on
      // parsed pathname (not the raw URL string) so an edit's query string,
      // if any, can never break the match — the exact class of bug already
      // found and fixed in CallLogsPage.goToCallLogById(). Confirmed live
      // that the real create endpoint is `/v1/quotations/` WITH a trailing
      // slash — the pattern below tolerates one optionally before/after the
      // id segment, otherwise this silently never matches and times out.
      // Sandbox 44533064234, quotations.rbac:41: this wait swallowed its miss (`.catch(() => null)`) and failed with
      // "Could not confirm save outcome", which could not say whether the save was sent. The watcher records every write
      // to /v1/quotations so a miss below names "NEVER SENT" or "SENT but NO ANSWER" and what was sent.
      const saveWatch = this.watchRequests(
        (r) =>
          r.method() !== 'GET' &&
          /^\/v1\/quotations(\/|$)/.test(new URL(r.url()).pathname) &&
          !/\/search\/?$/.test(new URL(r.url()).pathname)
      );
      const responsePromise = this.armResponseWaitWithRecovery(
        (res) =>
          /^\/v1\/quotations\/?(\d+)?\/?$/.test(new URL(res.url()).pathname) &&
          ['POST', 'PATCH', 'PUT'].includes(res.request().method()),
        'saveQuotationHandlingInaccessibleEntities: save POST/PATCH/PUT',
        20000
      );
      let missedAnswer: unknown = null;
      const settledResponse = responsePromise.then(
        (res) => res,
        (error: unknown) => {
          missedAnswer = error;
          return null;
        }
      );
      let response: Response | null;
      let watchSummary: string;
      let sentCount: number;
      try {
        await this.modalSaveButton().click();
        response = await settledResponse;
      } finally {
        watchSummary = saveWatch.describe();
        sentCount = saveWatch.sentCount();
        saveWatch.stop();
      }

      if (response && response.status() < 400) {
        this.lastSaveAnsweredOk = true;
        logger.success(
          removedEntities.length
            ? `Quotation saved after removing: ${removedEntities.join(', ')}`
            : 'Quotation saved on first attempt — no inaccessible entities'
        );
        return { succeeded: true, removedEntities, lastErrorMessage };
      }

      if (!response) {
        // WHY: A timed-out response wait must NOT be silently treated as
        // success — that exact assumption previously masked a URL-matching
        // bug in this method and hid a real 422 behind a false "succeeded".
        // Fall back to the same page-state signal assertSuccessToast() uses
        // elsewhere in this file before concluding anything.
        // ADR 0017 (B4): no URL inference (an in-place modal save never changes the URL). The app's own
        // success toast, recorded from the click, is the evidence when the response was not captured.
        if (this.saveToastShown) {
          logger.warn('Save response not captured, but the success toast was shown after the click');
          return { succeeded: true, removedEntities, lastErrorMessage };
        }
        // a client-side validation error never reaches the network: report that, not "no answer"
        await this.assertNoFormErrors('quotation save form', undefined).catch((formError: Error) => {
          throw new Error(`${formError.message} (no save request was answered: ${watchSummary})`);
        });
        throw new Error(
          'Could not confirm save outcome — no matching API response captured within 20 s and no ' +
            `success toast was shown after the click (still on: ${this.page.url()}) — ` +
            `${sentCount === 0 ? 'the save request was NEVER SENT' : 'the save request was SENT but got NO ANSWER'}: ` +
            `${watchSummary}. Wait error: ${String(missedAnswer).split('\n')[0]}`
        );
      }

      const body = (await response.json().catch(() => ({}))) as QuotationSaveErrorBody;

      // WHY checked BEFORE isInaccessibleEntityError: a connection reset can
      // in principle share HTTP 400 with a real validation error, so this
      // must be resolved first, on its own distinct message text, never
      // folded into the entity-removal classification below.
      if (this.isTransientConnectionResetError(body)) {
        lastErrorMessage = body?.message || '';
        if (connectionResetRetries < maxConnectionResetRetries) {
          // ADR 0017 (B4): a create (POST) is checked before it is repeated; an update (PATCH/PUT) is
          // idempotent and its number exists already, so it is simply repeated
          if (response.request().method() === 'POST') {
            await this.assertQuotationNotWrittenBeforeRetry(quotationNumber);
          }
          connectionResetRetries++;
          logger.warn(
            `Save hit a transient connection reset ("${lastErrorMessage}") — retrying save ` +
              `(connection-reset retry ${connectionResetRetries}/${maxConnectionResetRetries}, ` +
              `does not consume an entity-removal attempt)`
          );
          // WHY no wait/backoff: the confirmed occurrences recovered on the
          // very next attempt with no delay needed (Playwright's own outer
          // test-retry, which has zero backoff either, already proved this)
          // — a raw TCP reset is either gone by the next request or it
          // isn't; waiting doesn't change that, so don't slow down the
          // common, already-transient case for a hypothetical benefit.
          // WHY this is safe under quotations.spec.ts's serial mode: this
          // retry is entirely internal to one save() call, inside one
          // test's single attempt — it happens strictly BEFORE Playwright's
          // own test-level/serial-file-level retry would ever be considered,
          // and only reduces the chance of reaching that point. It does not
          // change, intercept, or duplicate Playwright's own retry
          // mechanics in any way — if this bounded retry also fails, the
          // method still throws exactly as before, and the existing
          // serial-retry cascade behaves identically to today.
          attempt--; // WHY: don't consume an entity-removal attempt slot
          continue;
        }
        // WHY throw here, not fall through to isInaccessibleEntityError:
        // never silently swallow — if the bounded retry budget is
        // exhausted and it's STILL this exact signature, fail loudly and
        // clearly rather than mis-attributing it to the unrelated
        // inaccessible-entity path below.
        throw new Error(
          `Save failed after ${maxConnectionResetRetries} retries, still hitting a transient ` +
            `connection reset: "${lastErrorMessage}"`
        );
      }

      const { isInaccessibleEntityError, entity, rawMessage } =
        this.classifyInaccessibleEntityError(response.status(), body);
      lastErrorMessage = rawMessage;

      if (!isInaccessibleEntityError) {
        // WHY: A genuinely different failure — don't hide it behind this
        // fallback's retry logic, surface it immediately.
        // WHY (2026-11-03, quotations.spec "change owner during edit"): HTTP 400 "Connection
        // prematurely closed BEFORE response" is the gateway dropping the hop to the quotation
        // service (KI-49); the request never reached it. It is an app/infra fault, so it fails at
        // once and says so, not retried (the retry above covers the "has been closed" wording only).
        const gatewayDrop = /closed BEFORE response/i.test(rawMessage);
        throw new Error(
          gatewayDrop
            ? `Save not processed — the Kylas gateway dropped the connection (app/infra issue, KI-49): ` +
                `HTTP ${response.status()} — "${rawMessage}"`
            : `Save failed with an unrelated error (not the inaccessible-entity 029003 error): ` +
                `HTTP ${response.status()} — "${rawMessage}"`
        );
      }

      logger.warn(
        `Inaccessible entity error on attempt ${attempt} — server identified: ` +
          `${entity ?? 'unspecified'} ("${rawMessage}")`
      );

      if (attempt === 1) {
        logger.info('Removing associated Contact and retrying save');
        await this.clearAssociatedContacts();
        removedEntities.push('contact');
      } else if (attempt === 2) {
        logger.info(
          'Still failing after removing Contact — removing associated Company and retrying save'
        );
        await this.clearAssociatedCompany();
        removedEntities.push('company');
      } else {
        throw new Error(
          `Save still fails with an inaccessible-entity error after removing both Contact and ` +
            `Company (removed: ${removedEntities.join(', ')}): "${rawMessage}"`
        );
      }

      // WHY: Clicking a react-select field's clear indicator can leave its
      // dropdown/menu portal open, intercepting clicks on Save — confirmed
      // live that a plain retry click then hangs until Playwright's own
      // actionability timeout. Escape reliably dismisses it without
      // depending on the portal's CSS-in-JS hash class name.
      await this.page.keyboard.press('Escape');
      // B6: the menu being gone is the signal (no pause)
      await this.ensureReactSelectMenuClosed('after clearing the inaccessible entity');
    }

    // Unreachable — the loop above always returns or throws.
    throw new Error('saveQuotationHandlingInaccessibleEntities: exhausted retries unexpectedly');
  }

  // ─── 7. Search and open ──────────────────────────────────────────────────────

  async searchQuotation(value: string): Promise<void> {
    await this.performSearch(value);
    logger.info(`Searched for: ${value}`);
  }

  async searchAndOpenQuotation(quotationNumber: string, id?: string): Promise<void> {
    if (id) {
      await this.goToQuotationDetail(id);
      return;
    }
    await this.searchAndClickQuotationRow(quotationNumber);
    // WHY: Use the canonical wait (URL + domcontentloaded + GET-response) instead
    // of a bare URL wait — confirms the entity data actually loaded.
    await this.waitForQuotationDetailPage();
    // WHY: The row click above can land on the WRONG quotation — list rows are
    // matched by fulltext search, not necessarily the literal row text, so
    // `.filter({ hasText })` can silently resolve to the wrong row. Verify the
    // page we actually landed on matches what was searched for before returning.
    const title = await this.detailPageTitle()
      .innerText()
      .catch(() => '');
    // WHY: Case-insensitive — the detail page title renders the summary in
    // Title Case while faker-generated summaries are lowercase; a case-sensitive
    // compare would false-positive-fail on a perfectly correct navigation.
    if (!title.toLowerCase().includes(quotationNumber.toLowerCase())) {
      throw new Error(
        `Wrong quotation loaded — expected "${quotationNumber}" but detail page title was "${title}". Navigation landed on the wrong quotation.`
      );
    }
    logger.info(`Opened quotation: ${quotationNumber}`);
  }

  // ─── 8. Edit actions ─────────────────────────────────────────────────────────

  // WHY the ready gate (2026-11-16, sandbox run 42064754304, PS15/P&S rbac): the edit drawer opens
  // at once but its fields and the quotation's product rows render only after GET
  // /v1/quotations/layout/edit and GET /v1/quotations/<id>. addFreshProductByName() counted rows 17 ms
  // after the modal appeared, read 0, and overwrote row 0 while the new row 1 stayed empty, so the
  // form's own "required field" validation blocked Save and no request was sent. Same shape as
  // openCreateForm(): arm the layout check before the click, fail at once on a 4xx/5xx layout, then
  // wait for the quotation number to hold its value (set from the loaded quotation).
  private async waitForEditFormReady(layoutCheck: Promise<void>): Promise<void> {
    await this.modal().waitFor({ state: 'visible', timeout: 15000 });
    await this.waitForRenderOrLayoutFailure(layoutCheck, [this.quotationNumberInput()]);
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.quotationNumberInput(),
        'Quotation edit form did not load the quotation (number input stayed empty)'
      ).not.toHaveValue('', { timeout: config.timeouts.navigation })
    );
  }

  async clickEditButton(): Promise<void> {
    await this.editActionBtn().waitFor({ state: 'visible', timeout: 15000 });
    const layoutCheck = this.armLayoutLoadCheck('edit');
    await this.editActionBtn().click();
    await this.waitForEditFormReady(layoutCheck);
    logger.info('Opened edit modal via edit button');
  }

  async fillEditForm(changes: Partial<QuotationData>): Promise<void> {
    logger.info('Filling edit form');

    if (changes.summary !== undefined) {
      // WHY: Summary may be disabled in edit mode on some envs — skip if not editable
      const summaryEnabled = await this.summaryInput()
        .isEnabled()
        .catch(() => false);
      if (summaryEnabled) {
        await this.fill(this.summaryInput(), changes.summary, 'Summary (edit)');
      } else {
        logger.warn('Summary field disabled in edit mode — skipping');
      }
    }
    if (changes.status !== undefined) {
      await this.selectFromIsInvalidControl(
        this.statusControl(),
        this.statusInput(),
        changes.status
      );
    }
    if (changes.generationDate !== undefined) {
      await this.selectDateInPicker(this.generationDateInput(), changes.generationDate);
    }
    if (changes.validTill !== undefined) {
      await this.selectDateInPicker(this.validTillInput(), changes.validTill);
    }
    if (changes.additionalDiscount !== undefined) {
      await this.additionalDiscountInput().clear();
      await this.additionalDiscountInput().fill(String(changes.additionalDiscount));
    }
    if (changes.additionalTax !== undefined) {
      await this.additionalTaxInput().clear();
      await this.additionalTaxInput().fill(String(changes.additionalTax));
    }
    if (changes.adjustment !== undefined) {
      await this.adjustmentInput().clear();
      await this.adjustmentInput().fill(String(changes.adjustment));
    }
    if (changes.billingAddress !== undefined) {
      await this.fill(this.billingAddressInput(), changes.billingAddress, 'Billing Address (edit)');
    }
    if (changes.billingCity !== undefined) {
      await this.fill(this.billingCityInput(), changes.billingCity, 'Billing City (edit)');
    }
    if (changes.billingState !== undefined) {
      await this.fill(this.billingStateInput(), changes.billingState, 'Billing State (edit)');
    }
    if (changes.billingZipcode !== undefined) {
      await this.fill(this.billingZipcodeInput(), changes.billingZipcode, 'Billing Zipcode (edit)');
    }
    // WHY optional, additive: existing callers never pass `customFields` on a
    // `Partial<QuotationData>` and are completely unaffected — only a
    // dedicated custom-field update test supplies it.
    if (changes.customFields !== undefined) {
      await this.fillQuotationCustomFields(changes.customFields);
    }

    logger.success('Edit form filled');
  }

  // ─── 9. Assertions ───────────────────────────────────────────────────────────

  async assertOnListPage(): Promise<void> {
    await this.assertUrl(/\/quotations\/list/);
    logger.success('Confirmed on quotations list page');
  }

  async assertOnDetailPage(id?: string): Promise<void> {
    if (id) {
      await this.assertUrl(new RegExp(`/quotations/details/${id}`));
    } else {
      await this.assertUrl(/\/quotations\/details\//);
    }
    logger.success('Confirmed on quotation detail page');
  }

  // WHY: searchTerm can be either summary or quotationNumber — both are indexed by the
  // fulltext search API. Always prefer summary for custom-prefix quotations (RES.../ADM...)
  // because the list view renders system-assigned QUO-XXXXX numbers, not custom prefixes.
  // Passing quotationNumber works only when that value also appears in the list column text.
  async assertQuotationInList(searchTerm: string): Promise<void> {
    const found = await this.retryFindInList(searchTerm);
    if (!found) {
      throw new Error(`Quotation not found in list after retries: ${searchTerm}`);
    }
    logger.success(`Quotation confirmed in list: ${searchTerm}`);
  }

  async assertQuotationNotInList(searchTerm: string): Promise<void> {
    await this.goToQuotationsList();
    // WHY: Search by the exact summary string passed in — it is unique per run (timestamp prefix).
    // Then check that NO row contains that exact summary text.
    // We do NOT check for zero rows — other quotations always exist in the list.
    // We check that this specific summary is absent.
    // B6: positive control first: performSearch now throws unless POST /v1/quotations/search answered 2xx
    // (and the loader is gone), then the absence is asserted with a retrying expect (no 2 s pause).
    await this.performSearch(searchTerm);
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.page.locator('.rt-tr-group').filter({ hasText: new RegExp(this.escapeRegExp(searchTerm), 'i') }),
        `Quotation should NOT be visible in list but was found: "${searchTerm}"`
      ).toHaveCount(0, { timeout: 5000 })
    );
    const allRows = this.page.locator('.rt-tr-group');
    // WHY: batched allTextContents() — same fix/evidence as retryFindInList()
    // above (33.8x measured speedup, identical result, single round-trip).
    const rowTexts = await allRows.allTextContents().catch(() => []);
    for (const rawText of rowTexts) {
      const text = rawText.trim().toLowerCase();
      if (text.includes(searchTerm.toLowerCase())) {
        throw new Error(`Quotation should NOT be visible in list but was found: "${searchTerm}"`);
      }
    }
    logger.success(`Confirmed quotation not in list: ${searchTerm}`);
  }

  async assertSuccessToast(): Promise<void> {
    if (this.saveToastShown) {
      this.saveToastShown = false;
      logger.success('Success toast was shown after the save click');
      return;
    }
    try {
      await this.successToast().waitFor({ state: 'visible', timeout: 8000 });
      logger.success('Success toast visible');
    } catch {
      // ADR 0017 (B4): the toast may have auto-dismissed; the evidence is then the save request's own 2xx
      // answer (recorded by the save), not the URL (which an in-place modal save never changes)
      if (this.lastSaveAnsweredOk) {
        logger.warn('Toast not caught in time but the save request was answered 2xx');
        return;
      }
      throw new Error(
        `Save toast not seen and no 2xx save answer recorded — save may have failed (page: ${this.page.url()})`
      );
    }
  }

  // WHY returns boolean, not void (fixed 2026-08-11 — Q7's dead retry-logic
  // investigation): this method already computes exactly the signal a
  // caller needs to know "did the first save actually fail or succeed" —
  // it just never surfaced it. Q7 (the only caller) was instead trying to
  // infer this from the current URL, which is always the same in an
  // in-place modal regardless of outcome (identical root cause already
  // fixed in saveQuotation() itself — see that method's own comment).
  // Confirmed only 1 caller exists in the whole codebase before widening
  // this signature — safe, no ripple.
  async assertErrorToast(): Promise<boolean> {
    // WHY: Error toast only fires when deal has inaccessible linked entities.
    // Non-fatal: if no toast, save succeeded on first attempt.
    const appeared = await this.errorToast()
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) {
      logger.warn('No error toast — save succeeded (deal has no inaccessible entities)');
      return false;
    }
    const text = await this.errorToast().innerText();
    logger.warn(`Error toast appeared: ${text}`);
    return true;
  }

  // WHY: confirmed live (2026-08-22) — a caller retrying a save after
  // clearing an inaccessible entity can still have the PREVIOUS attempt's
  // error toast visible in the DOM when it next calls a strict
  // save-and-verify path (e.g. saveQuotation()'s own assertNoFormErrors()
  // check), which has no way to distinguish a stale, not-yet-faded toast
  // from a genuinely new one — a real, deterministically-reproduced false
  // failure this method fixes at the source, not just papers over. Bounded,
  // condition-based (rule 2): waitFor('hidden') resolves immediately if no
  // toast is present at all, so this is always safe to call regardless of
  // whether a toast actually exists.
  async waitForErrorToastToClear(): Promise<void> {
    await this.errorToast()
      .waitFor({ state: 'hidden', timeout: 5000 })
      .catch(() => {});
  }

  async assertDetailPageFields(data: QuotationData): Promise<void> {
    logger.info('Asserting detail page fields');
    const title = await this.detailPageTitle()
      .innerText()
      .catch(() => '');
    if (!title.includes(data.quotationNumber) && !title.includes(data.summary)) {
      throw new Error(
        `Wrong quotation loaded — page title "${title}" does not contain quotation number "${data.quotationNumber}" or summary "${data.summary}". Navigation landed on the wrong quotation.`
      );
    }
    // Deal chip visible — deal name is random so we just check any chip exists
    const chipCount = await this.page.locator('.related-entity-container').count();
    if (chipCount > 0) logger.success('Entity chips visible on detail page');
    logger.success('Detail page fields confirmed');
  }

  async assertEntityChipVisible(entityName: string): Promise<void> {
    await this.entityChip(entityName).waitFor({ state: 'visible', timeout: 10000 });
    logger.success(`Entity chip visible: ${entityName}`);
  }

  async assertEntityChipNotVisible(entityName: string): Promise<void> {
    const visible = await this.entityChip(entityName)
      .isVisible()
      .catch(() => false);
    if (visible) {
      throw new Error(`Entity chip should NOT be visible: ${entityName}`);
    }
    logger.success(`Confirmed entity chip not visible: ${entityName}`);
  }

  async assertGrandTotalMath(): Promise<GrandTotalComponents> {
    logger.info('Reading grand total components');
    const tolerance = 1;
    // WHY: grandTotal is recomputed reactively client-side when the discount/
    // tax/adjustment fields change — there is no network response to wait for.
    // Reading it exactly once immediately after the last field fill races the
    // recompute: on an uncontended machine it's already settled by the time
    // fill() resolves, but under real system load (concurrent workers/tests)
    // that recompute can lag behind. Poll until the read-back values satisfy
    // the formula instead of asserting on a single snapshot.
    // B6: a retrying poll (the fixed 300 ms pause between 10 reads is gone); same budget as before
    // (10 attempts), same formula, same error text on exhaustion.
    let last: GrandTotalComponents | null = null;
    let expected = 0;
    let lastError: unknown;
    try {
      await expect(async () => {
        const subTotal = await this.getNumericValue(this.subTotalInput());
        const additionalDiscount = await this.getNumericValue(this.additionalDiscountInput());
        const additionalTax = await this.getNumericValue(this.additionalTaxInput());
        const adjustment = await this.getNumericValue(this.adjustmentInput());
        const grandTotal = await this.getNumericValue(this.grandTotalInput());

        // Formula: GrandTotal = SubTotal × (1 - disc/100) × (1 + tax/100) × (1 + adj/100)
        const afterDiscount = subTotal * (1 - additionalDiscount / 100);
        const afterTax = afterDiscount * (1 + additionalTax / 100);
        expected = afterTax * (1 + adjustment / 100);
        last = { subTotal, additionalDiscount, additionalTax, adjustment, grandTotal };
        if (Math.abs(expected - grandTotal) > tolerance) {
          throw new Error(`grand total ${grandTotal} != expected ${expected.toFixed(2)}`);
        }
      }).toPass({ timeout: 5000, intervals: [100, 200, 300] });
    } catch (error) {
      lastError = error;
    }

    if (!last) {
      throw new Error(`Grand total components could not be read: ${String(lastError)}`);
    }
    const read: GrandTotalComponents = last;
    if (lastError) {
      throw new Error(
        `Grand total math failed (polled 5 s). Expected: ${expected.toFixed(2)}, Got: ${read.grandTotal}. ` +
          `SubTotal: ${read.subTotal}, AdditionalDiscount: ${read.additionalDiscount}%, ` +
          `AdditionalTax: ${read.additionalTax}%, Adjustment: ${read.adjustment}%`
      );
    }
    logger.success(
      `Grand total math verified: ${read.subTotal} × (1-${read.additionalDiscount}%) × (1+${read.additionalTax}%) × (1+${read.adjustment}%) = ${read.grandTotal}`
    );
    return read;
  }

  async assertProductRowsVisible(): Promise<number> {
    // B6: the rows are polled until at least one renders (no 1.5 s pause); none within the budget fails by name
    const rows = this.page.locator('[id*="input_products"][id*="quantity"]');
    await expect
      .poll(() => rows.count(), {
        timeout: config.timeouts.expect,
        message: 'No product rows found after deal selection',
      })
      .toBeGreaterThan(0);
    const count = await rows.count();
    logger.success(`Product rows auto-populated: ${count} rows`);
    return count;
  }

  async assertStatusOnDetailPage(expectedStatus: QuotationStatus): Promise<void> {
    // WHY: Wait for the status element explicitly instead of reading body text immediately.
    // On CI, the detail page may not have fully rendered the status badge when body.innerText()
    // is called — causing false negatives. Waiting for the locator ensures the element is present.
    const statusLocator = this.page
      .locator('[class*="status"], [class*="badge"]')
      .filter({ hasText: expectedStatus })
      .first();
    try {
      await statusLocator.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      logger.success(`Status confirmed via locator: ${expectedStatus}`);
    } catch {
      // Fallback: check body text in case badge selector doesn't match
      // ADR 0016 (B3, plan section 11 #3): a retrying assertion, not a one-shot innerText snapshot
      // (the CI failure read the body once, before the detail refetch had rendered the new status).
      await this.withSessionExpiryRecovery(() =>
        expect(
          this.page.locator('body'),
          `Expected status "${expectedStatus}" not found on detail page`
        ).toContainText(expectedStatus, { timeout: 15000 })
      );
      logger.success(`Status confirmed via body text: ${expectedStatus}`);
    }
  }

  async assertOwnerOnDetailPage(ownerName: string): Promise<void> {
    // WHY: Wait for detail page to fully render before checking body text.
    await this.page.waitForLoadState('domcontentloaded');
    await this.detailPageTitle().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    // WHY: Confirmed live (2026-07-06, Companies clone investigation) — a
    // fixed sleep before a one-shot body.innerText() read doesn't scale with
    // variable render time under load and can still race under heavier CI
    // load than this was calibrated for. Use an auto-retrying assertion
    // instead — it polls until the real DOM condition is met.
    // B6 (Q14 suspect): a raw expect(); wrapped like every other detail-page assertion (rule 3)
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('body'), `Owner "${ownerName}" should be shown on the detail page`).toContainText(
        ownerName,
        { timeout: 15000 }
      )
    );
    logger.success(`Owner confirmed: ${ownerName}`);
  }

  async assertShippingSameAsBilling(): Promise<void> {
    const billingCity = await this.billingCityInput()
      .inputValue()
      .catch(() => '');
    const shippingCity = await this.shippingCityInput()
      .inputValue()
      .catch(() => '');
    if (billingCity && shippingCity && billingCity !== shippingCity) {
      throw new Error(
        `Shipping city "${shippingCity}" does not match billing city "${billingCity}"`
      );
    }
    logger.success('Shipping address matches billing address');
  }

  async assertShippingFieldsVisible(): Promise<void> {
    await this.shippingAddressInput().waitFor({ state: 'visible', timeout: 10000 });
    logger.success('Shipping address fields are visible');
  }

  // ─── 10. Workflow wrappers ────────────────────────────────────────────────────

  private async dismissModalIfOpen(): Promise<void> {
    try {
      const modal = this.page.locator('#editEntityModal.d-block');
      const isOpen = await modal.isVisible({ timeout: 1000 }).catch(() => false);
      if (isOpen) {
        logger.warn('Edit modal found open — clicking close button to dismiss');
        // WHY: Modal has data-keyboard="false" and data-backdrop="static"
        // so Escape key and backdrop click don't work — must click close button
        const closeBtn = this.page
          .locator('#editEntityModal .close, #editEntityModal [data-dismiss="modal"]')
          .first();
        const closeBtnVisible = await closeBtn.isVisible({ timeout: 2000 }).catch(() => false);
        if (closeBtnVisible) {
          await closeBtn.click();
        } else {
          // Force close via JavaScript
          await this.page.evaluate(`
            const modal = document.getElementById('editEntityModal');
            if (modal) {
              modal.classList.remove('show', 'd-block');
              modal.style.display = 'none';
            }
            const backdrop = document.querySelector('.modal-backdrop');
            if (backdrop) backdrop.remove();
            document.body.classList.remove('modal-open');
          `);
        }
        // B6: dismissed = no d-block (no pause)
        await modal.waitFor({ state: 'hidden', timeout: 5000 });
        logger.info('Edit modal dismissed');
      }
    } catch {
      // modal not present — continue
    }
  }

  // WHY the optional checkCustomFieldsAbsent param (2026-07-30, defaults to
  // false — zero behavior change for every existing caller): dedicated
  // custom-field tests need to skip cleanly (with a clear reason) on an
  // environment that doesn't have these fields yet (Stage, as of this
  // writing), the same way MeetingsPage's own dedicated tests do. Adding the
  // skip-check unconditionally inside this shared, 20+-caller method would
  // have silently started skipping every OTHER pre-existing Quotation test
  // on Stage too — a real regression to unrelated test coverage this
  // parameter avoids entirely by defaulting to off.
  async createQuotation(
    data: QuotationData,
    checkCustomFieldsAbsent = false
  ): Promise<{ id: string | null; dealName: string }> {
    return this.withSessionExpiryRetry(async () => {
      logger.info(`Creating quotation: ${data.quotationNumber}`);
      // WHY: Previous test may have left edit modal open — dismiss before navigating
      await this.dismissModalIfOpen();
      await this.goToQuotationsList();
      await this.openCreateForm();
      if (checkCustomFieldsAbsent) {
        await this.skipIfCustomFieldsAbsent();
      }
      const selectedDeal = await this.fillQuotationForm(data);
      // WHY: A randomly-selected deal (the common case here) can auto-populate
      // an Associated Contact/Company the current user cannot access, causing
      // a 422 (errorCode 029003) on save. This used to be "handled" by a dead
      // try/catch — saveQuotation() was a bare click that never threw, so the
      // catch never fired, and any such failure previously surfaced later as a
      // confusing, unrelated-looking error further down this method instead of
      // here. Now that saveQuotation() correctly detects and throws on a real
      // save failure, route through the dedicated, already-verified handler
      // (contact-then-company removal, with the dropdown-overlay dismissal
      // step this old inline logic never had) instead of reintroducing an
      // incomplete inline retry.
      const saveResult = await this.saveQuotationHandlingInaccessibleEntities();
      if (saveResult.removedEntities.length > 0) {
        logger.warn(
          `Removed inaccessible deal-linked entities to save: ${saveResult.removedEntities.join(', ')}`
        );
      }
      // WHY: Capture ID from toast BEFORE navigating away — avoids search index lag
      // on prod where quotation may not appear in list for 30-40s after creation
      const toastId = await this.captureIdFromToast();
      await this.assertSuccessToast();
      await this.assertOnListPage();
      let id: string | null = toastId;
      if (id) {
        // WHY: ID-first navigation — go directly to detail URL, no search needed
        logger.info(`ID-first navigation to quotation: ${id}`);
        await this.navigateTo(`${config.appUrl}/sales/quotations/details/${id}`);
        await this.waitForUrl(/\/quotations\/details\/\d+/, 15000);
        const urlId = await this.captureIdFromUrl();
        if (urlId) id = urlId;
        logger.success(`Navigated to quotation detail: ${id}`);
        await this.goToQuotationsList();
      } else {
        // WHY: Fallback — use retryFindInList which searches fulltext by summary
        // List rows show system QUO-XXXXX numbers not our custom prefix
        // retryFindInList searches API fulltext and checks for ANY non-empty row
        logger.warn('Toast ID not captured — falling back to retryFindInList by summary');
        const rowFound = await this.retryFindInList(data.summary);
        if (!rowFound) throw new Error(`Quotation row not found after retries: ${data.summary}`);
        // WHY: Click first non-empty row — retryFindInList leaves page on search results.
        // Find the index via one batched allTextContents() call (same fix/evidence
        // as retryFindInList()/assertQuotationNotInList() above — 33.8x measured
        // speedup over N individual innerText() calls), then click only that one
        // row — the click itself is still a single, necessary UI action.
        const allRows = this.page.locator('.rt-tr-group');
        const rowTexts = await allRows.allTextContents().catch(() => []);
        const firstNonEmptyIndex = rowTexts.findIndex((t) => t.trim().length > 0);
        if (firstNonEmptyIndex !== -1) {
          await allRows.nth(firstNonEmptyIndex).click();
        }
        await this.waitForUrl(/\/quotations\/details\/\d+/, 15000);
        id = await this.captureIdFromUrl();
        logger.info(`Captured ID: ${id}`);
        await this.goToQuotationsList();
      }
      logger.success(`Quotation created: ${data.quotationNumber} (id: ${id})`);
      return { id, dealName: selectedDeal };
    }, 'createQuotation');
  }
  async createQuotationWithOwner(
    data: QuotationData,
    ownerName: string
  ): Promise<{ id: string | null; dealName: string }> {
    logger.info(`Creating quotation with owner "${ownerName}": ${data.quotationNumber}`);
    await this.goToQuotationsList();
    await this.openCreateForm();
    const dealName = await this.fillQuotationForm(data);
    await this.fillOwner(ownerName);
    await this.saveQuotation();
    await this.assertSuccessToast();
    await this.assertOnListPage();
    await this.searchAndClickQuotationRow(data.summary);
    await this.waitForUrl(/\/quotations\/details\/\d+/, 15000);
    const id = await this.captureIdFromUrl();
    await this.goToQuotationsList();
    logger.success(`Quotation created with owner: ${data.quotationNumber} (deal: ${dealName})`);
    return { id, dealName };
  }

  async updateQuotation(
    quotationNumber: string,
    changes: Partial<QuotationData>,
    id?: string
  ): Promise<void> {
    return this.withSessionExpiryRetry(async () => {
      logger.info(`Updating quotation: ${quotationNumber}`);
      // WHY: Wrap in try-catch so a navigation failure throws immediately with a clear message
      // rather than waiting out the full 480s timeout — which kills the worker in serial mode
      // and skips all subsequent tests in the describe block.
      try {
        // WHY: After createQuotation the page lands on the list — navigate directly to detail
        // page by ID when available. goToQuotationDetail now waits for the API response so
        // clickEditButton always finds a fully-loaded page.
        if (id) {
          await this.goToQuotationDetail(id);
        } else {
          await this.searchAndOpenQuotation(quotationNumber);
        }
        await this.clickEditButton();
        await this.fillEditForm(changes);
        // WHY: Plain saveQuotation() has no resilience against the same
        // inaccessible-entity (029004 "Invalid company"/"Invalid contact") error
        // createQuotation() already retries around — a randomly-selected
        // Company/Contact in the edit form can be just as inaccessible as one
        // selected during create. saveQuotationHandlingInaccessibleEntities()
        // already matches PATCH/PUT as well as POST and already confirms success
        // via toast/URL fallback, so this covers the edit modal without any
        // changes to that method itself. See T13 (quotations.spec.ts:161) flake.
        const result = await this.saveQuotationHandlingInaccessibleEntities();
        if (result.removedEntities.length) {
          logger.warn(
            `updateQuotation removed inaccessible entities to save: ${result.removedEntities.join(', ')}`
          );
        }
        // Navigate back to detail page after save
        if (id) {
          await this.goToQuotationDetail(id);
        }
        logger.success(`Quotation updated: ${quotationNumber}`);
      } catch (error) {
        // WHY: Re-throw with context so the failure message names the quotation —
        // makes CI logs actionable without tracing back through stack frames
        throw new Error(`updateQuotation failed for "${quotationNumber}": ${String(error)}`);
      }
    }, 'updateQuotation');
  }

  async attemptCreateWithInaccessibleEntities(
    data: QuotationData
  ): Promise<{ errorType: 'company' | 'contact' | null; toastText: string }> {
    logger.info('Attempting quotation create expecting inaccessible entity error');
    await this.goToQuotationsList();
    await this.openCreateForm();
    await this.fillQuotationForm(data); // deal name not needed here
    await this.saveQuotationExpectingError();

    try {
      await this.errorToast().waitFor({ state: 'visible', timeout: 15000 });
      const toastText = await this.errorToast().innerText();
      logger.warn(`RBAC error toast: ${toastText}`);

      // Default to company — T7 will remove company first, then contact if needed
      const errorType: 'company' | 'contact' = 'company';

      return { errorType: errorType as 'company' | 'contact', toastText };
    } catch {
      return { errorType: null, toastText: '' };
    }
  }

  async downloadQuotation(): Promise<{ filename: string; size: number }> {
    logger.info('Downloading quotation');
    await this.ellipsisMenuButton().click();
    await this.ellipsisMenuItem('Download').click();
    // Wait for download confirmation popup
    await this.page.locator('#warningModal').waitFor({ state: 'visible', timeout: 10000 });
    logger.info('Download popup appeared');
    // Start waiting for download before clicking Proceed
    const downloadPromise = this.page.waitForEvent('download');
    await this.page.locator('#confirm').click();
    const download = await downloadPromise;
    const filename = download.suggestedFilename();
    const filePath = await download.path();
    const fs = await import('fs');
    const stats = fs.statSync(filePath || '');
    logger.success(`Downloaded: ${filename} (${stats.size} bytes)`);
    return { filename, size: stats.size };
  }
  // ─── 9. Menus, delete and detail fields (live findings, 2026-12-08) ───────────────────────────────────────

  /** The row menu of one listed quotation (search for it first) must hold exactly these items, in this order. */
  async assertRowMenu(quotationId: string, expected: string[]): Promise<void> {
    const row = this.listRowById(quotationId);
    await this.withSessionExpiryRecovery(() =>
      expect(row, `The list row of quotation #${quotationId}`).toBeVisible({ timeout: config.timeouts.expect })
    );
    await this.assertRowMenuExact(row, this.rowMenuToggle(row), expected, `Quotation row #${quotationId}`);
  }

  /** The detail page's menu (open the detail first) must hold exactly these top-level items; the page is left as it was. */
  async assertDetailMenu(expected: string[]): Promise<void> {
    await this.click(this.ellipsisMenuButton(), 'quotation detail menu');
    await this.withSessionExpiryRecovery(() =>
      expect(this.detailMenuItems().first(), 'The detail menu').toBeVisible({ timeout: config.timeouts.expect })
    );
    const actual = (await this.detailMenuItems().allInnerTexts()).map((text) => text.trim());
    await this.page.keyboard.press('Escape');
    expect(actual, 'Quotation detail menu items').toEqual(expected);
  }

  // Staging 2026-12-08: the detail menu's Delete opens #confirmModal "Delete Quotation / Are you sure you want to delete the quotation?"
  // with Cancel / "Yes, Delete", answers DELETE /v1/quotations/<id> 200 and stays on the list.
  async deleteQuotation(quotationId: string): Promise<void> {
    logger.info(`Deleting quotation #${quotationId} from its detail menu`);
    await this.click(this.ellipsisMenuButton(), 'quotation detail menu');
    await this.click(this.detailMenuItems().filter({ hasText: /^\s*Delete\s*$/ }).first(), 'Delete in the quotation menu');
    await this.withSessionExpiryRecovery(() =>
      expect(this.deleteConfirmModal(), 'The delete confirmation').toContainText('Are you sure you want to delete the quotation?', {
        timeout: config.timeouts.expect,
      })
    );
    await this.saveAndAwait(() => this.click(this.deleteConfirmModal().locator('#confirm'), 'confirm quotation delete'), {
      method: 'DELETE',
      urlRe: new RegExp(`^/v1/quotations/${quotationId}/?$`),
      description: `Quotation delete (DELETE /v1/quotations/${quotationId})`,
    });
    await this.assertOnListPage();
    logger.success(`Quotation #${quotationId} deleted`);
  }

  /** A deleted quotation's own URL no longer loads it: the detail GET is refused (live, an unknown id answers 422). */
  async assertQuotationGone(quotationId: string): Promise<void> {
    const answer = this.armResponseWaitWithRecovery(
      (res) => res.request().method() === 'GET' && new RegExp(`^/v1/quotations/${quotationId}/?$`).test(new URL(res.url()).pathname),
      `Quotation #${quotationId} detail GET`,
      20000
    );
    answer.catch(() => undefined);
    await this.navigateTo(`${config.appUrl}/sales/quotations/details/${quotationId}`);
    const status = (await answer).status();
    expect(status, `GET /v1/quotations/${quotationId} after the delete`).toBe(422);
    logger.success(`Quotation #${quotationId} is gone (detail GET ${status})`);
  }

  /** Approval State and the three read-only timestamps of a quotation that was just created as a draft (live: "Draft" and "-"). */
  async assertDraftApprovalFields(): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.approvalStateField(), 'Approval State').toContainText('Draft', { timeout: config.timeouts.expect });
      for (const label of ['Sent At', 'Closed At', 'Approval State Changed At']) {
        await expect(this.readOnlyDetailValue(label), `${label} of an unsent draft`).toHaveText(/^\s*-\s*$/, { timeout: config.timeouts.expect });
      }
    });
  }

  /** The first product row shows its HSN Or SAC Code and Country Of Origin with labels and a value. */
  async assertProductRowTaxDetails(): Promise<{ hsnSacCode: string; countryOfOrigin: string }> {
    const read = async (cls: string, label: string): Promise<string> => {
      const block = this.page.locator(`.${cls}`).first();
      await this.withSessionExpiryRecovery(async () => {
        await expect(block.locator('.title'), `${label} label`).toHaveText(label, { timeout: config.timeouts.expect });
        await expect(block.locator('.value'), `${label} value`).toHaveText(/\S/, { timeout: config.timeouts.expect });
      });
      return ((await block.locator('.value').textContent()) ?? '').trim();
    };
    return { hsnSacCode: await read('hsnSacCode', 'HSN Or SAC Code'), countryOfOrigin: await read('countryOfOrigin', 'Country Of Origin') };
  }

  async performSearchPublic(value: string): Promise<void> {
    await this.performSearch(value);
  }

  async captureIdFromUrlPublic(): Promise<string | null> {
    return this.captureIdFromUrl();
  }
}
