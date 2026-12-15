import { Page, expect, Locator, Request } from '@playwright/test';
import { isRetryableHttpStatus } from '../../utils/retryableStatus';
import { BasePage } from '../../core/BasePage';
import {
  LeadData,
  LeadCustomFieldData,
  LeadCustomFieldKey,
  LEAD_CUSTOM_FIELD_NAMES,
} from '../../data/factories/leadFactory';
import { config } from '../../../config/config';
import { reportCreatedRecord } from '../../utils/createdRecords';
import { recordKnownIssue } from '../../utils/knownIssue';
import { LeadApi } from '../../utils/leadApi';
import { uniqueEmail, uniquePhone } from '../../data/factories/uniqueValues';
import { logger } from '../../utils/logger';

// WHY: same rationale as CompaniesPage's TransientCompanySaveError (2026-07-21
// fix) — a distinct, catchable error for a TRANSIENT backend rejection of the
// lead-create POST (generic "Unexpected error occurred"/"Internal server
// error" with no field-level validation), as opposed to a genuine validation
// rejection (surfaces via assertNoFormErrors) or a real silent-fail. Ported
// 2026-07-22 after leads.rbac.spec.ts:38 hit the identical class live (see
// captureLeadCreateOutcome()/createLead() for the classify+retry).
class TransientLeadSaveError extends Error {
  // ADR 0017 (B4): whether any create response was seen decides how the retry check treats an unknown answer
  constructor(
    message: string,
    readonly noResponseObserved = false
  ) {
    super(message);
    this.name = 'TransientLeadSaveError';
  }
}

// What a read-only share of a lead offers a restricted user (live on staging, 2026-12-08): the detail menu, the list row's menu and the
// bulk bar. Trigger Sequence is offered even though Convert, Share, Reassign and Delete are not.
export const LEAD_READ_ONLY_SHARE = {
  detailMenu: ['Clone', 'Trigger Sequence'],
  rowMenu: ['Open in new tab', 'Clone', 'Trigger Sequence', 'Send WA Message'],
  bulkBar: ['Email', 'Whatsapp', 'Run Campaign', 'Export'],
};

export class LeadsPage extends BasePage {
  // ──────────────────────────────────────────────────────────
  // Retry Config
  // ──────────────────────────────────────────────────────────

  // WHY: Centralised in config.searchRetry — single place to tune retry behaviour
  private get retryConfig() {
    return config.searchRetry[config.env as keyof typeof config.searchRetry];
  }

  // ──────────────────────────────────────────────────────────
  // Locators
  // ──────────────────────────────────────────────────────────

  private readonly addButton = (): Locator => this.page.getByRole('button', { name: /^Add$/ });

  private readonly searchInput = (): Locator => this.page.locator('#fulltext-search');

  private readonly searchIcon = (): Locator => this.page.locator('svg:has(#Ic_Search)').first();

  // ── List view controls (filter, page size, sort, bulk bar, smart lists, view mode) ──
  // WHY these hooks: ids confirmed live 2026-10-30 and none is position-generated —
  // `check_<leadId>` is keyed by the record, `#totalRecords` / `#sortedBy` are fixed.
  private readonly filterButton = (): Locator => this.page.locator('#filter-action');

  private readonly filterPanel = (): Locator => this.page.locator('#filterModal');

  private readonly filterFieldPicker = (): Locator =>
    this.filterPanel().locator('.select__control').first();

  private readonly listDataRows = (): Locator =>
    this.page.locator('.rt-tr[role="row"]:has(input[id^="check_"]:not(#check_all))');

  private readonly rowCheckboxControl = (leadId: number): Locator =>
    this.page.locator(`.custom-control:has(#check_${leadId})`);

  private readonly listTotalRecords = (): Locator => this.page.locator('#totalRecords').first();

  private readonly listFooterRange = (): Locator => this.page.locator('#totalRecords').last();

  private readonly listSortedBy = (): Locator => this.page.locator('#sortedBy');

  private readonly pageSizeControl = (): Locator =>
    this.page.locator('#page-sise-select').locator('xpath=ancestor::div[contains(@class,"control")]');

  private readonly viewModeControl = (): Locator =>
    this.page.locator('#listing-view').locator('xpath=ancestor::div[contains(@class,"control")]');

  private readonly smartListCaret = (): Locator =>
    this.page.locator('#selectedSmartList .fa-caret-down');

  private readonly smartListModal = (): Locator => this.page.locator('#smartListModal');

  private readonly kanbanColumnHeaders = (): Locator =>
    this.page.locator('.kanban-board .kanban-column-header');

  // WHY a text filter, not getByRole: the buttons carry an icon, so their accessible name is not
  // exactly the label (confirmed live: role + exact name found nothing).
  private readonly bulkActionButton = (label: string): Locator =>
    this.page
      .locator('button')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(label)}\\s*$`) })
      .first();

  private readonly bulkActionBar = (): Locator => this.page.locator('.bulk-actions').first();

  // The lead's name in the detail header: empty until the lead has loaded (confirmed live, QA)
  private readonly leadHeaderName = (): Locator => this.page.locator('.d-flex.min-width-0 > .text-truncate').first();

  private readonly selectedLeadsBanner = (count: number): Locator =>
    this.page.getByText(`${count} Lead${count === 1 ? '' : 's'} selected`, { exact: true });

  // ── Convert confirmation (shown only when nothing is ticked) ──
  private readonly convertConfirmModal = (): Locator => this.page.locator('#confirmModal');

  private readonly searchLoader = (): Locator => this.page.locator('.spinner, .loader, .loading');

  private readonly leadTable = (): Locator => this.page.locator('.rt-table');

  private readonly leadRowNameCell = (firstName: string): Locator =>
    this.page
      .locator('.rt-tr-group')
      .filter({
        has: this.page.getByText(firstName, { exact: true }),
      })
      .first();

  private readonly showRequiredToggle = (): Locator =>
    this.page.locator('label').filter({
      hasText: 'Show Required & Important Fields',
    });

  // WHY: the actual checkbox behind the toggle above — confirmed live
  // (2026-07-08) as id="00_input_important_field". Needed to check its
  // current checked state rather than blindly clicking the label every time.
  // WHY xpath sibling, not `#00_input_important_field`: confirmed live
  // (2026-07-08 custom-fields regression investigation) — an id selector
  // whose value starts with a digit is invalid, unescaped CSS syntax; every
  // call threw a SyntaxError that was silently swallowed by this method's
  // own `.catch(() => true)` fallback, defaulting to "checked" and therefore
  // clicking the toggle UNCONDITIONALLY every time — the exact bug this
  // idempotency check was written to prevent. Harmless on create (the toggle
  // genuinely starts checked there), but on edit it clicked an
  // already-unchecked toggle back on, hiding "Other Details" and silently
  // no-opping every custom-field fill for the whole update path. Locating by
  // DOM relationship instead of a raw id sidesteps the escaping problem
  // entirely.
  private readonly showRequiredToggleCheckbox = (): Locator =>
    this.showRequiredToggle().locator('xpath=preceding-sibling::input[@type="checkbox"]');

  // ── Custom fields ("Other Details" section) ─────────────────
  // WHY: scoped to the modal — the background page behind an edit modal can
  // render its own element with the exact same "Other Details" text (its
  // read-only detail tab), and an unscoped locator can resolve to that one
  // instead, then hang waiting for the modal covering it. Confirmed live
  // (2026-07-08) as the root cause of a stuck edit-form custom-field fill.
  private readonly otherDetailsFormSectionNav = (): Locator =>
    this.editModal().locator('a.nav-link').filter({ hasText: 'Other Details' });

  private readonly otherDetailsDetailPageTab = (): Locator =>
    this.page.locator('a[data-targetid="Other Details"]');

  private readonly requirementDetailPageTab = (): Locator =>
    this.page.locator('a[data-targetid="Requirement"]');

  // WHY: confirmed live (2026-07-08) — same id as Contact's own Salutation
  // field (`0_11_input_salutation`), but Lead's fill strategy differs: this
  // codebase selects a random LIVE option (never a hardcoded value), unlike
  // Contact's selectFromContactDropdown() which types a specific value.
  private readonly salutationControl = (): Locator =>
    this.page
      .locator('[id="0_11_input_salutation"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly firstNameInput = (): Locator => this.page.locator('input[name="firstName"]');

  private readonly lastNameInput = (): Locator => this.page.locator('input[name="lastName"]');

  private readonly addEmailButton = (): Locator =>
    this.page.getByText('Add Email', { exact: true }).first();

  private readonly emailInput = (): Locator => this.page.locator('input[name="emails[0].value"]');

  private readonly addPhoneButton = (): Locator =>
    this.page.getByText('Add Phone', { exact: true }).first();

  // WHY: exact `name` match, not a loose `id*="input_phone_0"` substring
  // (2026-07-16 fix, root-caused live) — that substring pattern collided with
  // a since-removed "Company Phones" field's first entry (`4_52_input_phone_0`),
  // which shared the same "_input_phone_0" suffix. Once a lead had a saved
  // Company Phones value, both inputs coexisted in the DOM simultaneously on
  // any form that pre-fills existing data (Edit, Clone) — confirmed live via
  // `input[id*="input_phone_0"]` throwing a real Playwright strict-mode
  // violation ("resolved to 2 elements") the moment both fields had values,
  // which broke `cloneLead()`'s phone-uniqueness-fix step (it silently never
  // updated the real primary phone, so every clone failed against the CRM's
  // duplicate-phone validation). Company Phones itself was removed rather
  // than kept alongside this fix, but `name="phoneNumbers[0]"` — the actual
  // bound form field for the primary phone — is kept regardless: it's
  // strictly safer than the substring match at zero cost, and protects
  // against the same class of collision from any future repeatable field.
  private readonly phoneInput = (): Locator => this.page.locator('input[name="phoneNumbers[0]"]');

  private readonly addressInput = (): Locator => this.page.locator('input[name="address"]');

  private readonly cityInput = (): Locator => this.page.locator('input[name="city"]');

  private readonly stateInput = (): Locator => this.page.locator('input[name="state"]');

  private readonly zipcodeInput = (): Locator => this.page.locator('input[name="zipcode"]');

  private readonly facebookInput = (): Locator => this.page.locator('input[name="facebook"]');

  private readonly twitterInput = (): Locator => this.page.locator('input[name="twitter"]');

  private readonly linkedInInput = (): Locator => this.page.locator('input[name="linkedIn"]');

  private readonly companyNameInput = (): Locator => this.page.locator('input[name="companyName"]');

  private readonly departmentInput = (): Locator => this.page.locator('input[name="department"]');

  private readonly designationInput = (): Locator => this.page.locator('input[name="designation"]');

  private readonly companyAddressInput = (): Locator =>
    this.page.locator('input[name="companyAddress"]');

  private readonly companyCityInput = (): Locator => this.page.locator('input[name="companyCity"]');

  private readonly companyStateInput = (): Locator =>
    this.page.locator('input[name="companyState"]');

  private readonly companyZipcodeInput = (): Locator =>
    this.page.locator('input[name="companyZipcode"]');

  // ── Timezone (Communication/Location boundary) / Country (Location) ─────
  // WHY: confirmed live (2026-07-16) — both are single-select react-selects,
  // located by their own confirmed input id, ancestor `__control` div clicked
  // to open (same pattern as pipeline/campaign/source controls elsewhere in
  // this file).
  private readonly timezoneControl = (): Locator =>
    this.page
      .locator('[id="1_22_input_timezone"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly countryControl = (): Locator =>
    this.page
      .locator('[id="2_31_input_country"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  // ── Professional section — newly added fields (2026-07-16) ──────────────
  // WHY: Company Industry/Business Type/Company Employees are react-selects
  // (confirmed live, same interaction pattern as timezone/country above).
  // Company Annual Revenue is a plain `type="number"` input — confirmed live
  // to be the exact same pattern as the existing Requirement section's
  // Budget field, not a react-select. Company Website is a plain text input
  // (its `type` attribute is null, NOT a native type="url") but confirmed
  // live to show the identical "Enter a valid URL" inline validation message
  // as the custom UrlField on blur with a malformed value — so a real,
  // well-formed URL string is all that's needed here, no special-cased fill
  // logic required despite the different underlying input type.
  private readonly companyIndustryControl = (): Locator =>
    this.page
      .locator('[id="4_31_input_companyIndustry"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly companyBusinessTypeControl = (): Locator =>
    this.page
      .locator('[id="4_32_input_companyBusinessType"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly companyEmployeesControl = (): Locator =>
    this.page
      .locator('[id="4_41_input_companyEmployees"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly companyAnnualRevenueInput = (): Locator =>
    this.page.locator('[id="4_42_input_companyAnnualRevenue"]');

  private readonly companyWebsiteInput = (): Locator =>
    this.page.locator('[id="4_51_input_companyWebsite"]');

  // ── Campaign Information ────────────────────────────────────
  // WHY: confirmed live (2026-07-08) — Campaign and Source are react-select
  // dropdowns (Lead has both; Contact/Deal's equivalent section only has
  // Campaign, no standalone Source — verified live, not assumed identical).
  // The rest are plain text inputs, located by `name` like every other base
  // Lead field in this file — no numeric-prefix dependency for those.
  private readonly campaignControl = (): Locator =>
    this.page
      .locator('[id="6_11_input_campaign"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly sourceControl = (): Locator =>
    this.page
      .locator('[id="6_12_input_source"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly subSourceInput = (): Locator => this.page.locator('input[name="subSource"]');

  private readonly utmSourceInput = (): Locator => this.page.locator('input[name="utmSource"]');

  private readonly utmCampaignInput = (): Locator => this.page.locator('input[name="utmCampaign"]');

  private readonly utmMediumInput = (): Locator => this.page.locator('input[name="utmMedium"]');

  private readonly utmContentInput = (): Locator => this.page.locator('input[name="utmContent"]');

  private readonly utmTermInput = (): Locator => this.page.locator('input[name="utmTerm"]');

  // ── Requirement (Products or Services, Currency, Budget) ─────
  // WHY: confirmed live (2026-07-08) — "Products or Services" is technically
  // a lookup field against real Product records (class="look-up
  // multi-lookup", placeholder "Search..." not "Choose"), not a static
  // picklist. Confirmed it still behaves identically to a plain multi-select
  // for this codebase's purposes: opening it without typing anything shows a
  // default option list, and clearing existing chips reliably repopulates
  // the menu with whatever was just freed up — so the same generic
  // selectRandomFromMultiValueReactSelect() helper applies unmodified.
  // WHY: confirmed live (2026-07-16) — a genuine, separate plain text field
  // labeled "Requirement", distinct from the section's own h2 heading and
  // from Products/Currency/Budget below. It's actually the FIRST field in
  // the section (id `5_11_...`, vs Products' `5_21_...`), filled first to
  // match DOM order.
  private readonly requirementNameInput = (): Locator =>
    this.page.locator('[id="5_11_input_requirementName"]');

  private readonly productsControl = (): Locator =>
    this.page
      .locator('[id="5_21_input_products"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly productsInput = (): Locator => this.page.locator('[id="5_21_input_products"]');

  private readonly currencyControl = (): Locator =>
    this.page
      .locator('[id="5_22_input_requirementCurrency"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly budgetInput = (): Locator =>
    this.page.locator('[id="5_23_input_requirementBudget"]');

  private readonly saveButton = (): Locator =>
    this.page.locator('button[type="submit"].save-button');

  private readonly editIconButton = (): Locator => this.page.locator('#edit-action-btn');

  private readonly editModal = (): Locator => this.page.locator('#editEntityModal');

  // WHY: scoped to #editEntityModal, not page-wide — confirmed live
  // (2026-07-08) that this app has at least 6 different modal templates
  // (filterModal, createSmartListModal, editEntityModal, confirmModal, and
  // 2 others) that all share the generic `data-dismiss="modal"` attribute
  // on their own close/cancel buttons. An unscoped `.first()` resolved to a
  // hidden, 0×0 button belonging to an unrelated, closed "filterModal"
  // template instead of the real, visible editEntityModal close button —
  // Playwright then waited forever for an element that could never become
  // visible, since it belongs to a modal that was never open. This stayed
  // dormant for months because closeModalIfOpen() only runs at the start of
  // goToLeadsList(), and every existing Lead test calls goToLeadsList() only
  // once, before any modal is ever open — never triggering this click.
  private readonly modalCancelButton = (): Locator =>
    this.editModal().locator('button[data-dismiss="modal"]').first();

  // ── Ellipsis menu ──────────────────────────────────────────
  // WHY: Action dropdown on lead detail — Reassign/Share/Convert/Clone/Delete
  private readonly ellipsisButton = (): Locator =>
    this.page.locator('button.btn.dropdown-toggle.btn-down-arrow.btn-primary').first();

  private readonly ellipsisMenuItem = (text: string): Locator =>
    this.page.locator('.dropdown-item').filter({ hasText: text }).first();

  // ── Delete ─────────────────────────────────────────────────
  private readonly deleteConfirmButton = (): Locator =>
    this.page.locator('button#confirm.btn-danger');

  // ── Close Lead dropdown (Won/Closed stages) ────────────────
  private readonly closeLeadToggleButton = (): Locator =>
    this.page.locator('button.btn-primary.dropdown-toggle-split').first();

  private readonly closeLeadDropdownItem = (stage: string): Locator =>
    this.page
      .locator('.dropdown-menu.closed-stage-list .close-stage-title')
      .filter({ hasText: stage })
      .first();

  // ── Won/Closed stage popup ─────────────────────────────────
  private readonly stagePopupYesButton = (): Locator =>
    this.page.locator('.modal.show button.btn-primary').last();

  private readonly closedReasonFirstRadio = (): Locator =>
    this.page.locator('.modal.show .reasons-container input[type="radio"]').first();

  // ── Convert ────────────────────────────────────────────────
  private readonly convertDealNameInput = (): Locator =>
    this.page.locator('input[name="deal.details.name"]');

  private readonly convertButton = (): Locator =>
    this.page.locator('.modal.show button.btn-primary').filter({ hasText: 'Convert' }).first();

  private readonly leadConvertedBadge = (): Locator =>
    this.page.locator('text=Lead Converted').first();

  // ── Share ──────────────────────────────────────────────────
  private readonly shareToTypeInput = (): Locator => this.page.locator('#input_toType');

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

  // ── Detail page assertions ─────────────────────────────────
  private readonly detailTabPane = (): Locator => this.page.locator('.tab-pane.active.show');

  private readonly detailOwner = (): Locator =>
    this.page
      .locator('.detail-section')
      .filter({ hasText: 'Owner' })
      .locator('p, span, div')
      .first();

  private readonly validationError = (fieldId: string): Locator =>
    this.page.locator(`#${fieldId} .invalid-feedback, #${fieldId} .help-text.error`).first();

  // ── Right panel icons ──────────────────────────────────────
  // WHY: Map title to SVG ID — restricted user pages don't have title attributes
  private readonly rightPanelIconSvgMap: Record<string, string> = {
    Notes: 'paint0_linear_972_2654',
    Tasks: 'clip-Ic_Task',
    Meetings: 'clip-Ic_Meetings',
    'Call Logs': 'paint1_linear_leads',
    Documents: 'Rectangle_5931',
  };

  // WHY data-original-title, not title (fixed 2026-07-30, found live while
  // building Call Log panel entry points): confirmed via direct DOM dump —
  // EVERY right-panel button's `title` attribute is an empty string on this
  // page (not absent, literally `""`), on the admin view too; the real label
  // lives in `data-original-title` (same attribute DealsPage's own
  // rightPanelIcon() already correctly used). The old `title="${title}"`
  // fallback branch therefore never matched anything at all — admin-view
  // icon selection was silently relying on the SVG-id branch alone this
  // whole time.
  //
  // WHY `:not([data-original-title])` on the SVG-id branch (2026-07-30,
  // same investigation): confirmed live that "Emails" and "Call Logs" share
  // the IDENTICAL svg ids (`paint1_linear_leads`/`paint2_linear_leads`) on a
  // Lead's detail page — a plain comma-separated OR-selector has no
  // priority between branches, so `.first()` picks whichever button is
  // FIRST IN DOM ORDER among ALL matches from EITHER branch, not
  // necessarily the one that matched by the more specific attribute. Since
  // Emails renders before Call Logs in DOM order, clicking "Call Logs"
  // silently opened the Emails panel instead (reproduced live). Excluding
  // any button that already HAS a `data-original-title` from the SVG-id
  // branch makes the two branches mutually exclusive: on the admin view
  // (every button has `data-original-title`), only the exact
  // `data-original-title="${title}"` match applies, eliminating the
  // collision entirely; the SVG-id branch remains exactly as effective as
  // before for a view that genuinely has no `data-original-title` at all
  // (restricted view, per this method's original comment) — zero behavior
  // change there.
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
  // navigation-drift reload-and-retry built and verified once (2026-07-27,
  // via 2 real live reproductions on DealsPage's identical pattern), reused
  // here instead of a module-local copy. See that method's own comment for
  // the full history/evidence.
  private async waitForListReady(): Promise<void> {
    // Every reader that opens the Leads list goes through here: a board (Kanban) view cached from another test's view change is cleared and the page
    // reloaded before the table wait (BasePage.recoverFromCachedBoardView; sandbox #271/#272, no write to the account)
    await this.recoverFromCachedBoardView({ description: 'Leads', table: this.leadTable(), board: this.page.locator('.kanban-board') });
    await this.waitForEntityListPage(
      (res) =>
        res.url().includes('/v1/leads') && res.request().method() === 'GET' && res.status() === 200,
      this.leadTable(),
      'Leads'
    );
    await this.waitForLoaderToDisappear();
  }

  private async waitForLoaderToDisappear(): Promise<void> {
    try {
      await this.searchLoader().last().waitFor({
        state: 'hidden',
        timeout: 10000,
      });
    } catch {
      // loader may not exist
    }
  }

  private async waitForSearchResults(firstName: string): Promise<boolean> {
    try {
      await this.withSessionExpiryRecovery(() =>
        expect(this.leadRowNameCell(firstName)).toBeVisible({
          timeout: 5000,
        })
      );

      return true;
    } catch {
      return false;
    }
  }

  // WHY: delegates to the shared BasePage.waitForEntityDetailPage() —
  // navigation-drift reload-and-retry built and verified once (2026-07-27,
  // via 2 real live reproductions on DealsPage's identical pattern), reused
  // here instead of a module-local copy. See that method's own comment for
  // the full history/evidence.
  async waitForLeadDetailsPage(): Promise<void> {
    await this.waitForEntityDetailPage(
      /sales\/leads\/details\//,
      (res) => res.url().match(/\/v1\/leads\/\d+$/) !== null && res.request().method() === 'GET',
      'Lead details'
    );
  }

  async goToLeadDetailsById(id: string | number): Promise<void> {
    logger.info(`Navigating to lead details: ${id}`);
    await this.navigateTo(`${config.appUrl}/sales/leads/details/${id}`);
    await this.waitForLeadDetailsPage();
  }

  private async waitForLeadListPage(): Promise<void> {
    // WHY waitForUrlWithNavigationRetry, not a bare waitForUrl (2026-09-07):
    // see BasePage.waitForUrlWithNavigationRetry()'s own comment — a
    // genuine navigation stall to this URL previously had zero recovery.
    await this.waitForUrlWithNavigationRetry(`${config.appUrl}/sales/leads/list`, /leads\/list/);

    await this.waitForListReady();
  }

  private async closeModalIfOpen(): Promise<void> {
    const modal = this.editModal();

    try {
      if (await modal.isVisible()) {
        logger.info('Closing existing modal');

        // WHY: explicit timeout — a raw, unbounded click() here previously
        // inherited the whole test's timeout (up to 8 minutes) on failure
        // instead of failing fast into this method's own try/catch.
        await this.modalCancelButton().click({ timeout: 10000 });

        await modal.waitFor({
          state: 'hidden',
          timeout: 5000,
        });

        logger.success('Modal closed');
      }
    } catch (error) {
      logger.warn(`Failed to close modal: ${String(error)}`);
    }
  }

  // WHY public (widened from private, 2026-08-10, Batch 7 of the Products &
  // Services work): a caller reaching the Requirement section's Products
  // field WITHOUT filling the whole form (e.g. a standalone inactive-fixture
  // absence check) still needs this toggle disabled first — the field is
  // unreachable behind it otherwise (confirmed live). Purely a visibility
  // change — the method's own body, and both of its existing internal call
  // sites (fillLeadForm()/fillEditForm()), are completely unchanged.
  async disableRequiredFieldsToggle(): Promise<void> {
    try {
      const toggle = this.showRequiredToggle();

      if (await toggle.isVisible()) {
        // WHY: confirmed live (2026-07-08) — this toggle's on/off state is
        // NOT re-initialized per form open; it can already be off from a
        // prior action in the same session. A blind, unconditional click
        // here would flip an already-off toggle back ON — hiding the "Other
        // Details" section (and its custom fields) right when a caller
        // needs it visible. Only click when it's actually checked.
        const isChecked = await this.showRequiredToggleCheckbox()
          .isChecked()
          .catch(() => true);
        if (!isChecked) {
          logger.debug('Show Required & Important Fields already disabled — skipping click');
          return;
        }

        logger.info('Disabling Show Required & Important Fields');

        await toggle.click();

        await this.withSessionExpiryRecovery(() =>
          expect(this.firstNameInput()).toBeVisible({
            timeout: 10000,
          })
        );

        logger.success('Toggle disabled');
      }
    } catch (error) {
      logger.debug(`Toggle not available: ${String(error)}`);
    }
  }

  // WHY: the 9 custom fields live in the "Other Details" section, which only
  // renders once disableRequiredFieldsToggle() has run — shared by both the
  // create form (fillLeadForm) and the edit form (fillEditForm) so custom
  // fields are reachable from either path.
  // WHY public: RBAC lookup tests (e.g. L30) need to reveal the create form's
  // "Other Details" section — where the lookup fields live — to search them,
  // without going through the full fillLeadForm() flow.
  async openOtherDetailsFormSection(): Promise<void> {
    const nav = this.otherDetailsFormSectionNav();
    if (!(await nav.isVisible({ timeout: 5000 }).catch(() => false))) {
      logger.debug(
        '"Other Details" nav item not visible — custom fields section unavailable on this form'
      );
      return;
    }
    await nav.click();
    // B6: the next steps need the custom-field inputs. The fill helpers skip a field that is not in the DOM
    // (B8 defect, behaviour unchanged here), so wait for them instead of a pause; a tenant without custom
    // fields falls through after the bound.
    await this.page
      .locator('[id*="_input_cf"]')
      .first()
      .waitFor({ state: 'attached', timeout: 5000 })
      .catch(() => logger.warn('No custom-field inputs found after the Other Details click'));
  }

  // WHY: fills the Campaign Information section — Campaign and Source are
  // react-select dropdowns with account-configured, live-read options
  // (never hardcode a value); the rest are plain text inputs. Mutates
  // `data.campaignInfo.campaign`/`.source` in place with whatever was
  // actually selected live, same reasoning as fillLeadCustomFields()'s
  // PickList/MultiPickList handling below — the caller's `data` object
  // needs to reflect reality for later verification.
  //
  // WHY this exists as its own method rather than folded into
  // fillLeadCustomFields(): Campaign Information and "Other Details" are two
  // entirely separate form sections with no shared fields — keeping them
  // separate avoids the exact class of ordering/insertion bug this method
  // was added to investigate (a section's fill logic getting silently lost
  // by being interleaved into an unrelated section's routine).
  private async fillLeadCampaignInfo(data: LeadData): Promise<void> {
    const info = data.campaignInfo;

    const campaign = await this.selectRandomFromSingleReactSelect(
      this.campaignControl(),
      'Campaign'
    );
    info.campaign = campaign;

    const source = await this.selectRandomFromSingleReactSelect(this.sourceControl(), 'Source');
    info.source = source;

    await this.fill(this.subSourceInput(), info.subSource, 'sub source');
    await this.fill(this.utmSourceInput(), info.utmSource, 'utm source');
    await this.fill(this.utmCampaignInput(), info.utmCampaign, 'utm campaign');
    await this.fill(this.utmMediumInput(), info.utmMedium, 'utm medium');
    await this.fill(this.utmContentInput(), info.utmContent, 'utm content');
    await this.fill(this.utmTermInput(), info.utmTerm, 'utm term');

    logger.success('Campaign Information filled');
  }

  // WHY: Salutation is a General Information field (react-select, live
  // options read at fill time, never hardcoded — confirmed live 2026-07-08
  // options are ["Mr","Mrs","Miss"], identical for admin and restricted
  // user). Mutates `data.salutation` in place with whatever was actually
  // selected, same reasoning as every other live-selected field above.
  private async fillLeadSalutation(data: LeadData): Promise<void> {
    data.salutation = await this.selectRandomFromSingleReactSelect(
      this.salutationControl(),
      'Salutation'
    );
  }

  // WHY: fills the Requirement section's 3 standard fields. Products or
  // Services and Currency are react-select fields whose live options are
  // read at fill time — Products is technically a lookup against real
  // Product records, confirmed live (2026-07-08) to behave identically to a
  // plain multi-select for fill/clear purposes (see productsControl's own
  // comment). Mutates `data.requirement.productsOrServices`/`.currency` in
  // place with whatever was actually selected.
  //
  // WHY the currency value is stripped of its parenthetical suffix: confirmed
  // live — the dropdown option reads "India Rupees (INR)" but the detail
  // page displays only "India Rupees". Storing the stripped form here means
  // the same `data.requirement.currency` value is directly comparable to the
  // detail page later, instead of every caller needing to know about this
  // display transform.
  private async fillLeadRequirement(data: LeadData): Promise<void> {
    const req = data.requirement;

    await this.fill(this.requirementNameInput(), req.requirementName, 'requirement');

    const products = await this.selectRandomFromMultiValueReactSelect(
      this.productsControl(),
      'Products or Services'
    );
    req.productsOrServices = products;

    const rawCurrency = await this.selectRandomFromSingleReactSelect(
      this.currencyControl(),
      'Currency'
    );
    req.currency = rawCurrency.replace(/\s*\([^)]*\)\s*$/, '');

    await this.fill(this.budgetInput(), String(req.budget), 'budget');

    logger.success('Requirement fields filled');
  }

  /**
   * Attaches (or asserts the absence of) a specific product/service by exact
   * name in the Requirement section's "Products or Services" field, via the
   * shared, generic `BasePage.searchAndSelectByName()` (deterministic-by-name
   * lookup, not this codebase's existing random pick).
   *
   * WHY this sits ALONGSIDE `fillLeadRequirement()` rather than replacing it:
   * `fillLeadRequirement()`'s existing `selectRandomFromMultiValueReactSelect()`
   * call is untouched — every pre-existing Lead test's random-pick behavior
   * is unaffected. This is an additional, deterministic call path for tests
   * that need to attach (or confirm the absence of) one specific, named
   * product — e.g. a Products & Services fixture — not a replacement.
   *
   * WHY the "Show Required & Important Fields" toggle isn't handled here:
   * the Requirement section (and this field within it) is only reachable
   * after `disableRequiredFieldsToggle()` has already run — every caller of
   * this method reaches it via `fillLeadForm()`/`fillEditForm()`'s existing
   * sequence, which already calls that toggle first (confirmed live,
   * 2026-08-10). A standalone caller bypassing that sequence would need to
   * disable the toggle itself first.
   *
   * @param name Exact product/service name (e.g. a Products & Services
   *             fixture's name).
   * @param expectFound `true` → select it, assert it lands; `false` → assert
   *             absence only, then stop (per
   *             `BasePage.searchAndSelectByName()`'s own contract).
   */
  async attachProductByName(name: string, expectFound: boolean): Promise<void> {
    // WHY check for an already-selected chip FIRST, only on the
    // expectFound:true path (fixed 2026-08-10 — real, root-caused via live
    // investigation, not a Kylas bug): the Requirement section's Products
    // field is filled with a RANDOM 2-5-item pick during createLead()
    // (fillLeadRequirement()'s own deliberate, untouched design) — that
    // random pick can coincidentally already include the exact fixture this
    // method is asked to attach. react-select correctly excludes an
    // ALREADY-selected option from its own search results (confirmed live:
    // a lead whose random pick already included "AutoFixture Admin
    // Product" showed zero search results for it, while a DIFFERENT
    // not-yet-selected fixture searched fine) — that's normal, working
    // behavior, not an absence. The goal this method exists to prove
    // ("this product IS attached to the lead") is already satisfied in that
    // case, so search for it and fail would be wrong. Deliberately NOT
    // applied to the expectFound:false (absence-check) path — an inactive
    // fixture being unexpectedly already-selected there would be a real,
    // separate problem worth surfacing, not something to paper over.
    if (expectFound) {
      const control = this.productsInput().locator(
        'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
      );
      const alreadySelected = await control
        .locator('.is-invalid__multi-value__label')
        .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(name)}\\s*$`) })
        .first()
        .isVisible({ timeout: 2000 })
        .catch(() => false);
      if (alreadySelected) {
        logger.success(`Product already attached (from the existing random pick): "${name}"`);
        return;
      }
    }
    await this.searchAndSelectByName(
      this.productsInput(),
      this.page.locator('.is-invalid__menu .is-invalid__option'),
      name,
      expectFound
    );
  }

  // WHY this exists (2026-08-11, PS10 fix — Group B staging-run
  // investigation): `attachProductByName(expectFound: true)`'s own
  // already-selected check only protects against ONE specific name
  // colliding with `fillLeadRequirement()`'s random create-time pick — it
  // can't help a caller that wants a deterministic guarantee the field is
  // completely empty before attaching. `fillLeadRequirement()` itself
  // can't be parameterized to skip its random pick without touching shared
  // logic every Lead test depends on (ripple-check risk not worth taking
  // for one test's needs) — clearing the field afterward, during the
  // update step, achieves the same deterministic end state without
  // touching the create flow at all. Thin wrapper around the shared
  // BasePage.clearAllChipsFromMultiSelect() — no new interaction logic.
  async clearAllProducts(): Promise<void> {
    await this.clearAllChipsFromMultiSelect(this.productsControl(), 'Products or Services');
    logger.success('Cleared all products from Requirement section');
  }

  // WHY: single choke point for filling all 9 Lead custom fields — called
  // from both fillLeadForm() (create) and fillEditForm() (update) so every
  // Lead creation/update path in the codebase attempts these fields, per the
  // environment-safety contract: each BasePage helper checks DOM presence
  // and skips gracefully when a field doesn't exist yet in the current
  // environment (see BasePage's custom-field-helpers section for why).
  //
  // Mutates `data.customFields.pickList`/`.multiPickList` in place with
  // whatever was actually selected live — PickList/MultiPickList options are
  // read from the DOM at fill time, so the caller's `data` object needs to
  // be updated to reflect reality before it's used for later verification.
  // WHY the optional `onlyField` param (2026-09-22, Form Field Limit feature
  // root-cause fix): confirmed live via direct log evidence that this
  // method's unconditional fill of all 9 custom fields is the real cause of
  // the FFL9/FFL15 "Save click fires, zero network request" failures —
  // `leadFieldLimits.spec.ts`'s tests configure a narrow min/max on ONE
  // field, then this method still fills every OTHER field (including the
  // constrained one, via generateLeadData()'s fixed-length random default)
  // regardless of what's actually under test, so a value that violates the
  // just-configured constraint gets typed, the app's own real inline
  // validation correctly blocks Save, and the resulting "no response"
  // symptom was being misclassified as a flaky backend timeout (see
  // saveLead()'s own updated formError-priority fix below). `onlyField`,
  // when provided, fills ONLY that one field and skips the other 8 entirely
  // — every existing caller omits it and gets byte-for-byte the same
  // fill-everything behavior as before.
  // WHY the optional `fieldNameOverride` param (2026-09-28, Form Field Limit
  // feature's cross-shard-collision fix — see LEAD_FORM_FIELD_LIMIT_NAMES's
  // own comment in leadFactory.ts for the full incident): lets a caller fill
  // the ONE field `onlyField` selects using a DIFFERENT real internal name
  // than LEAD_CUSTOM_FIELD_NAMES's own hardcoded value below, without
  // touching that shared constant (still used, unchanged, by every other
  // Lead test). Every existing caller omits this and gets byte-for-byte the
  // original behavior.
  private async fillLeadCustomFields(
    data: LeadData,
    onlyField?: LeadCustomFieldKey,
    fieldNameOverride?: string
  ): Promise<void> {
    await this.openOtherDetailsFormSection();
    const cf = data.customFields;
    const wants = (key: LeadCustomFieldKey): boolean => onlyField === undefined || onlyField === key;

    if (wants('textField')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? LEAD_CUSTOM_FIELD_NAMES.textField,
        cf.textField,
        'Text Field'
      );
    }
    if (wants('paragraphText')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? LEAD_CUSTOM_FIELD_NAMES.paragraphText,
        cf.paragraphText,
        'Paragraph Text'
      );
    }
    if (wants('number')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? LEAD_CUSTOM_FIELD_NAMES.number,
        String(cf.number),
        'Number'
      );
    }
    if (wants('urlField')) {
      await this.fillTextLikeCustomField(LEAD_CUSTOM_FIELD_NAMES.urlField, cf.urlField, 'URL Field');
    }
    if (wants('checkbox')) {
      await this.setCheckboxCustomField(LEAD_CUSTOM_FIELD_NAMES.checkbox, cf.checkbox, 'Checkbox');
    }
    if (wants('date')) {
      await this.selectDateCustomField(LEAD_CUSTOM_FIELD_NAMES.date, cf.date, 'Date');
    }
    if (wants('dateTimePicker')) {
      await this.selectDateTimeCustomField(
        LEAD_CUSTOM_FIELD_NAMES.dateTimePicker,
        cf.dateTimePicker,
        'Date Time Picker'
      );
    }
    if (wants('pickList')) {
      const pickedValue = await this.selectPicklistCustomField(
        LEAD_CUSTOM_FIELD_NAMES.pickList,
        'Pick List'
      );
      if (pickedValue !== null) cf.pickList = pickedValue;
    }
    if (wants('multiPickList')) {
      const pickedValues = await this.selectMultiPicklistCustomField(
        LEAD_CUSTOM_FIELD_NAMES.multiPickList,
        'Multi Pick List'
      );
      if (pickedValues.length > 0) cf.multiPickList = pickedValues;
    }

    // WHY document.activeElement.blur() here, NOT a Tab keypress (real,
    // confirmed live regression, corrected 2026-09-22 — a same-day fix to
    // this same block): a Tab press was tried first and genuinely fixed
    // FFL5's blur problem, but introduced a NEW, worse live bug — confirmed
    // via a captured failure screenshot showing the "Pick List" react-select
    // menu wide open (Monday-Friday options visible) during an FFL16 run
    // that only ever fills the Number field. Tab doesn't just remove focus
    // from the just-filled field, it ADVANCES focus to the next element in
    // DOM tab order — which, depending on which field was under test, can
    // land on a completely unrelated react-select control and open it via
    // its own focus-triggered menu behavior. That unexpectedly-opened menu's
    // portal wrapper is the most plausible source of the `css-1dsbpcp`
    // overlay independently observed blocking the Save button (see
    // clickSaveButtonAndVerifyRequestFires()'s own WHY comment) — an overlay
    // this fix was never supposed to create in the first place. Calling
    // `.blur()` directly on whatever currently holds focus (the field this
    // method just filled, and nothing else) removes focus without moving it
    // anywhere — no side effect on any other field, no risk of triggering an
    // unrelated control's own focus behavior.
    // WHY `onlyField !== undefined` still gates this (unchanged from the
    // original fix): this is only needed in the single-field minimal-fill
    // path — the original full fill already blurs every field for free via
    // the next field's own interaction, so this would be a no-op there
    // anyway; scoping it avoids running an extra evaluate() call on every
    // one of this method's many other, unaffected callers.
    if (onlyField !== undefined) {
      await this.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    }
  }

  // WHY: thin Lead-flavored wrapper over BasePage.selectLookupCustomField().
  // Kept separate from fillLeadCustomFields() (and NOT wired into
  // fillLeadForm()/fillEditForm()) because these two lookup fields need a
  // caller-supplied TARGET entity name — there is no safe random default (see
  // LeadCustomFieldData.companyLookupTarget). Only attempts a field when its
  // target was supplied; the per-field absence skip is handled by
  // selectLookupCustomField() itself (same isCustomFieldPresent idiom as every
  // other custom-field helper — no parallel skip mechanism).
  //
  // WHY the search token is the first whitespace word of the target: the
  // server search matches a single token while the option renders as the full
  // name (e.g. type "Marlon", select "Marlon Schmidt"; type "Kulas", select
  // "Kulas Group-<ts>"). The unique full name is used for the exact-match
  // selection.
  //
  // WHY it opens "Other Details" first: both lookups live in that section; the
  // call is idempotent and graceful if absent. The required-fields toggle has
  // already been disabled by the preceding fillLeadForm() call, so no toggle
  // handling is needed here.
  //
  // Returns the value selected for each field, or null when that field was
  // absent (skipped) or no target was supplied — so a caller can gate the
  // lookup-specific detail-page assertions on presence without a parallel
  // presence check.
  async fillLeadLookupCustomFields(data: LeadCustomFieldData): Promise<{
    companyLookup: string | null;
    contactLookup: string | null;
  }> {
    await this.openOtherDetailsFormSection();
    const searchToken = (name: string): string => name.trim().split(/\s+/)[0];
    let companyLookup: string | null = null;
    let contactLookup: string | null = null;
    if (data.companyLookupTarget) {
      companyLookup = await this.selectLookupCustomField(
        LEAD_CUSTOM_FIELD_NAMES.companyLookup,
        searchToken(data.companyLookupTarget),
        data.companyLookupTarget,
        'Company Lookup'
      );
    }
    if (data.contactLookupTarget) {
      contactLookup = await this.selectLookupCustomField(
        LEAD_CUSTOM_FIELD_NAMES.contactLookup,
        searchToken(data.contactLookupTarget),
        data.contactLookupTarget,
        'Contact Lookup'
      );
    }
    return { companyLookup, contactLookup };
  }

  // WHY: thin Lead-flavored pass-through to the shared BasePage assertion —
  // Lead-local naming only, no logic of its own (the create-on-the-fly-option
  // reasoning and the settle/anchoring logic all live in BasePage).
  async assertLeadLookupSelectableAbsent(
    fieldName: string,
    searchTerm: string,
    entityName: string
  ): Promise<void> {
    await this.assertLookupCustomFieldOptionAbsent(fieldName, searchTerm, entityName);
  }

  // WHY: verifies a lookup custom field's saved value on the lead DETAIL page.
  // The detail-page custom-field containers (e.g. [id="cfCompanyLookup"]) only
  // render once the "Other Details" detail tab is ACTIVE (confirmed live
  // 2026-07-21 — the tab header is always present but its panel renders on
  // demand; standard fields sit on the default view and need no tab click).
  // Then it reuses the shared single-value detail assertion
  // assertCustomFieldOnDetail(): the value renders inside [id="cf<Name>"] .title
  // (verified live), the same read-only-info markup every other custom field
  // uses. Only call when the field was actually present/filled — see
  // fillLeadLookupCustomFields()'s non-null return.
  //
  // WHY the WHOLE activate→verify is retried as a unit (root-caused 2026-07-21
  // via a real, repeated flake — RESTRICTED user only): shortly after the
  // detail page loads it re-renders and RESETS the active tab back to its
  // first tab ("Communication"). Confirmed from two failure DOMs where the
  // Communication panel was active at assertion time even though "Other
  // Details" had been clicked. A one-shot click — or even clicking until the
  // container merely ATTACHES — is not enough: the reset can happen AFTER the
  // attach check but BEFORE the value assertion, so the container vanishes
  // mid-assertion. Admin never hits this (~26 clean admin detail verifications)
  // — it is specific to the restricted user's detail page, most likely a late
  // permission/share refetch. Re-doing the entire "activate tab → reveal
  // carousel slide → assert value" as one unit lets a mid-sequence reset
  // self-correct: once the page has settled (after its late re-render), a
  // re-activation sticks and the assertion passes. Bounded, so a genuinely
  // missing value still fails loudly with the underlying error.
  async assertLeadLookupOnDetail(
    fieldName: string,
    expectedValue: string,
    description: string
  ): Promise<void> {
    const tab = this.otherDetailsDetailPageTab();
    const valueLocator = this.page.locator(`[id="cf${fieldName}"] .title`);
    // B6: ONE assertion (the 4x re-activate-and-retry loop on assertion failure is gone). activateDetailTab()
    // waits for the tab strip, which renders with the detail layout (about 1.5 s after the lead itself).
    await this.activateDetailTab(tab, 'Other Details');
    await this.revealDetailCarouselSlideFor(`cf${fieldName}`);
    await expect(
      valueLocator,
      `Lookup "${description}": expected "${expectedValue}" on the detail page`
    ).toContainText(expectedValue, { timeout: config.timeouts.expect });
    logger.success(`Lookup "${description}" verified on detail page: "${expectedValue}"`);
  }

  // B6: click a detail tab and know it is the active one (trace: the link goes from "nav-item nav-link" to
  // "nav-item nav-link active" about 0.5 s after the click) instead of pausing.
  private async activateDetailTab(tab: Locator, name: string): Promise<void> {
    // the strip renders after the detail layout, about 1.5 s after the lead itself (restricted-user trace); an
    // instant isVisible() saw no tab, nothing was clicked and the value container never appeared (rbac:1094).
    // Waiting on the tab is the signal that works in every flow: a resource-timeline check of the layout
    // request does not (the timeline buffer fills in a long single-page session, ui:636).
    await this.withSessionExpiryRecovery(() =>
      expect(tab, `"${name}" detail tab should appear on the detail page`).toBeVisible({
        timeout: config.timeouts.navigation,
      })
    );
    await tab.click();
    await this.withSessionExpiryRecovery(() =>
      expect(tab, `"${name}" detail tab should be active after the click`).toHaveClass(/active/, {
        timeout: config.timeouts.expect,
      })
    );
  }

  private async performSearch(searchText: string): Promise<void> {
    logger.info(`Searching lead: ${searchText}`);

    await this.fill(this.searchInput(), searchText, 'search input');

    // B6 (staging probe 2026-11-17): the list search is `POST /v1/search/lead?...` -> 200. The old wait matched a
    // `GET` on any URL containing "search", which never occurs: every search waited its full 15 s, its miss
    // was swallowed and a failed search went unnoticed. Armed before the click and strict (status, code and
    // message when the answer is not 2xx).
    await this.saveAndAwait(() => this.click(this.searchIcon(), 'search icon'), {
      method: 'POST',
      urlRe: /^\/v1\/search\/lead\/?$/,
      description: 'lead search (POST /v1/search/lead)',
      timeout: 15000,
    });

    await this.waitForLoaderToDisappear();
  }

  private async captureLeadIdFromResponse(): Promise<number | null> {
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res) =>
          // WHY: hardened 2026-07-19 — same ID-capture bug class already fixed
          // in DealsPage/CompaniesPage/Deals' quotation-panel flow: a bare
          // `.includes('/v1/leads')` substring with no `/reports/` exclusion
          // and no 201 acceptance. 7 live reproductions (fresh page load,
          // tight timing matching this test's own flow) found NO endpoint
          // that actually collides with this substring for Leads — unlike the
          // confirmed Deals/Companies cases, no live race was reproduced here.
          // Hardening applied anyway as defense-in-depth (zero downside, same
          // established shape) since the reported CI flake's true mechanism
          // remains unconfirmed — do not read this comment as claiming a
          // confirmed collision the way the Deals/Companies ones are.
          res.url().includes('/v1/leads') &&
          !res.url().includes('/reports/') &&
          res.request().method() === 'POST' &&
          (res.status() === 200 || res.status() === 201),
        'capture lead ID',
        config.timeouts.navigation
      );

      const body = await response.json();

      const leadId = body?.id ?? body?.data?.id ?? null;

      logger.success(`Captured lead ID: ${leadId}`);
      reportCreatedRecord('lead', leadId);

      return leadId;
    } catch (error) {
      logger.warn(`Unable to capture lead ID: ${String(error)}`);

      return null;
    }
  }

  // WHY (ported 2026-07-22 from CompaniesPage.captureCompanyCreateOutcome,
  // the proven pattern): captureLeadIdFromResponse() only matches 200/201, so
  // a transient backend rejection (leads.rbac.spec.ts:38 — generic "Uhoh!
  // Something didn't work as expected" toast, HTTP 400/5xx, no field
  // validation) just times out into a null id, indistinguishable from a
  // genuine silent failure. This matches the create POST at ANY status, then
  // classifies: 2xx -> id; non-2xx generic message + no fieldErrors, or any
  // 5xx -> transient (safe to retry — rejected before any DB write);
  // populated fieldErrors -> genuine (NOT transient, already surfaced via
  // assertNoFormErrors). Scoped to POST /v1/leads/ excluding /reports/, same
  // as captureLeadIdFromResponse's existing hardening.
  // WHY the `noResponseObserved` field (added 2026-09-22, Form Field Limit
  // feature root-cause fix): the `transient: true` returned from the catch
  // branch below and the `transient: true` returned from a genuinely-
  // received, classified-as-transient response body (a few lines up) used to
  // be indistinguishable to the caller — both were just `transient: true`.
  // But they mean very different things: a received response classified as
  // transient is a real backend signal (retrying is the right call); the
  // catch branch firing means NO response was ever observed at all, which is
  // equally consistent with "the backend was slow" (the original 2026-08-11
  // reasoning below) AND with "the client never submitted because a real,
  // known validation error already blocked it" (root-caused 2026-09-22 — see
  // fillLeadCustomFields()'s own WHY comment). `saveLead()` needs to tell
  // these apart: when a formError is ALSO known AND no response was ever
  // observed, the formError is almost certainly the real explanation and
  // should be surfaced directly instead of retried as if it were a backend
  // flake.
  private async captureLeadCreateOutcome(): Promise<{
    id: number | null;
    transient: boolean;
    noResponseObserved: boolean;
    detail: string;
  }> {
    // WHY (KI-71, 2026-11-19): the timeout could not say "sent, no answer" from "never sent". Diagnostics only: the
    // transient classification and the check-before-retry in createLead() (ADR 0017) are unchanged.
    const createWatch = this.watchRequests(
      (r) => r.method() === 'POST' && r.url().includes('/v1/leads') && !r.url().includes('/reports/')
    );
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res) =>
          res.url().includes('/v1/leads') &&
          !res.url().includes('/reports/') &&
          res.request().method() === 'POST',
        'capture lead create response',
        config.timeouts.navigation
      );
      const status = response.status();
      const body = await response.json().catch(() => ({}) as Record<string, unknown>);
      if (status === 200 || status === 201) {
        const id = ((body?.id as number | undefined) ??
          (body?.data as { id?: number } | undefined)?.id ??
          null) as number | null;
        logger.success(`Captured lead ID: ${id} from ${response.url()}`);
        reportCreatedRecord('lead', id);
        return {
          id,
          transient: false,
          noResponseObserved: false,
          detail: id ? '' : `${await this.describeMatchedResponse(response)} (2xx but no id in the body)`,
        };
      }
      const message = String((body as { message?: unknown })?.message ?? '');
      const fieldErrors = (body as { fieldErrors?: unknown })?.fieldErrors;
      const hasFieldErrors = Array.isArray(fieldErrors) && fieldErrors.length > 0;
      const transient = !hasFieldErrors && isRetryableHttpStatus(status);
      logger.warn(
        `Lead create returned HTTP ${status} (message: "${message}", ` +
          `fieldErrors: ${hasFieldErrors ? 'present' : 'none'}) — classified as ` +
          `${transient ? 'TRANSIENT (will retry whole create)' : 'non-transient'}`
      );
      return {
        id: null,
        transient,
        noResponseObserved: false,
        detail: await this.describeMatchedResponse(response),
      };
    } catch (error) {
      // WHY reclassified from non-transient to transient (fixed 2026-08-11,
      // staging run failure — Group C, call-logs.rbac.spec.ts via
      // createOwnedLead()): this catch fires when armResponseWaitWithRecovery
      // never observed a matching POST /v1/leads response at all (most
      // plausibly a real, if rare, response-wait timeout under staging's
      // real --workers=2 concurrent load) — a fundamentally different
      // situation from a definitively-received non-2xx response body. The
      // old `transient: false` here meant saveLead()'s own already-existing
      // bounded 3-attempt retry (proven for genuine transient backend
      // errors — see createLead()) never got a chance to run for this case,
      // so a single slow/missed response permanently failed the whole
      // create with "Lead ID not captured after save." Treating "we never
      // observed a response" as retryable, same as a confirmed transient
      // backend error, lets the existing retry mechanism attempt recovery
      // instead of failing immediately on what may just be a timing miss.
      // `noResponseObserved: true` here lets saveLead() additionally check
      // for a known formError before accepting this "maybe transient"
      // framing at face value — see this method's own top-level WHY comment.
      logger.warn(
        `Lead create response not captured (${String(error)}) — treating as TRANSIENT (will retry whole create)`
      );
      return {
        id: null,
        transient: true,
        noResponseObserved: true,
        detail: this.describeMissedResponse(error, config.timeouts.navigation, createWatch),
      };
    } finally {
      createWatch.stop();
    }
  }

  private async retryFindLead(firstName: string): Promise<boolean> {
    const { retries } = this.retryConfig;
    // B6: the real condition is the lead's row in the search results after a fresh list + search (a new lead
    // can lag in the search index); retryAttempts repeats that with its own backoff inside the budget the fixed
    // retries x (5 s results wait + pause) took, instead of a fixed pause between attempts
    await this.withSessionExpiryRecovery(() =>
      this.retryAttempts(retries, `Lead "${firstName}" search`, async () => {
        logger.info(`Searching lead: ${firstName}`);
        await this.goToLeadsList();
        await this.performSearch(firstName);
        if (!(await this.waitForSearchResults(firstName))) {
          throw new Error(`Lead "${firstName}" is not in the search results yet`);
        }
      })
    );
    logger.success('Lead found');
    return true;
  }

  // ──────────────────────────────────────────────────────────
  // Navigation
  // ──────────────────────────────────────────────────────────

  async goToLeadsList(): Promise<void> {
    logger.info('Navigating to Leads List');

    await this.closeModalIfOpen();

    await this.navigateTo(`${config.appUrl}/sales/leads/list`);

    await this.waitForLeadListPage();

    logger.success('On Leads List page');
  }

  // WHY a bounded retry, not a single fixed 10s wait (real, confirmed live
  // fix, 2026-09-22 — FFL11's own captured failure screenshot): the "Add
  // Lead" modal opens in two visible stages — the container/title render
  // immediately, but the actual form fields render moments later, still
  // showing grey shimmer/skeleton placeholders in the failure screenshot
  // even after a full 10s wait. This is a genuine, occasional real-latency
  // race (matching the same class of "content didn't finish rendering in
  // time" symptom already fixed elsewhere in this codebase via bounded
  // reload-and-retry, e.g. assertRightPanelIconVisible()/CallLogsPage's
  // openLogACallForm()), not a deterministic bug — closing the still-loading
  // modal and reopening it gives the content a fresh, full 10s window rather
  // than only ever getting one attempt. Bounded to 3 attempts and rethrows
  // the real error on final exhaustion — never silently swallowed.
  async clickAddLead(): Promise<void> {
    logger.info('Clicking Add Lead');
    // Bounded close-and-reopen and the 429 ladder: BasePage.openFormWithRecovery (the same loop as Contacts, run #272).
    await this.openFormWithRecovery({
      description: 'Add Lead',
      firstInput: this.firstNameInput(),
      isShellOpen: () => this.editModal().isVisible(),
      clickOpen: () => this.click(this.addButton(), 'add lead button'),
      closeShell: () => this.closeModalIfOpen(),
      waitMs: 10000,
    });
  }

  // ──────────────────────────────────────────────────────────
  // Form Actions
  // ──────────────────────────────────────────────────────────

  // Pipeline stage locators
  private readonly pipelineInput = (): Locator =>
    this.page
      .locator('[id="0_21_input_pipeline"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  private readonly pipelineStageInput = (): Locator =>
    this.page
      .locator('[id="0_22_input_pipelineStage"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');

  private readonly pipelineStageDropdownIndicator = (): Locator =>
    this.page
      .locator('[id="0_22_input_pipelineStage"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]')
      .locator('.is-invalid__dropdown-indicator');

  private readonly pipelineStageSingleValue = (): Locator =>
    // WHY: On details page, current stage uses .in-progress-stage .stage-name
    this.page.locator('.in-progress-stage .stage-name').first();

  // WHY extracted as its own public method, not left inline inside
  // fillLeadForm() (2026-09-22, Form Field Limits pipeline-attachment gap
  // fix — real, confirmed live finding): leadFieldLimits.spec.ts's own
  // lightweight Lead-creation helpers (openAddLeadAndFillCustomField()/
  // createBareLead()) deliberately never call fillLeadForm() (see that
  // file's own WHY comment — fillLeadForm() fills the ENTIRE form and would
  // slow down and expose ~40 narrow boundary tests to unrelated failure
  // modes), which meant every Lead this feature creates skipped pipeline
  // selection entirely — unlike every other Lead-creating flow in this
  // codebase, which always goes through fillLeadForm(). Live evidence: a
  // real run surfaced repeated "Uhoh! There is no pipeline attached with
  // the lead" errors traced directly to these pipeline-less Leads. Rather
  // than duplicate fillLeadForm()'s own pipeline-selection logic a second
  // time in the test file (rule 1 — reuse before building), this exact
  // mechanism is pulled out into its own method so BOTH the full
  // fillLeadForm() path and any lightweight creation helper can call the
  // identical, already-proven selection logic. Public (not private) so
  // leadFieldLimits.spec.ts's own test-file helpers can call it directly —
  // still page-object-owned locator logic, never a raw Locator manipulated
  // from the test file itself (CLAUDE.md's own "no locators in test files"
  // rule).
  // WHY a bounded 3-attempt retry with LOUD exhaustion logging, not the
  // original single-attempt try/catch that silently logged an innocuous
  // "already selected or not available — skipping" on ANY failure (real,
  // confirmed live regression, found 2026-09-22 in the same verification
  // run this method's own extraction was built to fix): a full-suite run
  // showed 11 DISTINCT Leads created through this method's new call sites
  // (openAddLeadAndFillCustomField()/createBareLead()) still ending up
  // with no pipeline attached — "Pipeline already selected or not
  // available — skipping" fired 11 times, and every one of those Leads
  // later hit the exact "Uhoh! There is no pipeline attached with the
  // lead" (error code 002056) error this whole fix exists to eliminate.
  // Root cause: this method's original single 5000ms attempt was proven
  // safe in its ORIGINAL position inside fillLeadForm() (running after
  // firstName/lastName/Salutation are already filled — real elapsed time
  // for the pipeline dropdown's own async option-list fetch to complete),
  // but the new call sites invoke it much earlier in the form's lifecycle
  // (immediately after the modal opens), where that same fetch can
  // genuinely still be in flight. The old catch-all silently treated
  // "the option list never loaded in time" identically to "a pipeline is
  // already selected" — masking a real, repeatable failure as a harmless
  // no-op. Fixed with a real bounded retry (matching this codebase's own
  // established rule-2 convention — bounded, retry-capable interactions,
  // never a single unbounded-looking attempt that fails silently) PLUS an
  // explicit, positive check for "already has a value" (the
  // `[class*="__single-value"]` class, the same established pattern
  // already used elsewhere in this file for Country) — so a genuine
  // already-selected state is still a fast, correct no-op, while a
  // genuinely-not-yet-loaded dropdown gets real retries instead of one
  // guess, and true exhaustion is a loud warning, never a silent skip.
  async selectFirstAvailablePipeline(): Promise<void> {
    const maxAttempts = 3;
    const perAttemptTimeoutMs = 5000;
    const pipelineIndicator = this.pipelineInput().locator('.is-invalid__dropdown-indicator');
    const pipelineSingleValue = this.pipelineInput().locator('[class*="__single-value"]');
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      logger.info(`Selecting pipeline (attempt ${attempt}/${maxAttempts})`);
      try {
        await pipelineIndicator.waitFor({ state: 'visible', timeout: perAttemptTimeoutMs });
        await pipelineIndicator.click();
        const pipelineOption = this.page.locator('.is-invalid__option').first();
        await pipelineOption.waitFor({ state: 'visible', timeout: perAttemptTimeoutMs });
        await pipelineOption.click();
        logger.success('Pipeline selected');
        return;
      } catch (error) {
        if ((await pipelineSingleValue.count()) > 0) {
          logger.info('Pipeline already has a value selected — skipping');
          return;
        }
        if (attempt === maxAttempts) {
          logger.warn(
            `selectFirstAvailablePipeline: exhausted ${maxAttempts} attempts (${String(error)}) — ` +
              'the pipeline dropdown/options never became available. Proceeding WITHOUT a pipeline ' +
              'selected — this Lead is likely to fail downstream operations requiring one (e.g. ' +
              '"Uhoh! There is no pipeline attached with the lead", error code 002056).'
          );
          return;
        }
      }
    }
  }

  // WHY the optional `options` param (2026-09-22, Form Field Limit feature
  // root-cause fix — see fillLeadCustomFields()'s own WHY comment for the
  // full evidence chain): `options.minimal`, when true, skips every field
  // this method fills EXCEPT Last Name, Salutation, and Pipeline (the one
  // genuinely-required-for-save field, per the real, previously-confirmed
  // "Uhoh! There is no pipeline attached with the lead" failure mode this
  // form already guards against elsewhere) — Communication/Location/
  // Professional/Company/Requirement/Campaign Information are entirely
  // untouched. Combined with `options.onlyCustomField` (threaded through to
  // fillLeadCustomFields()), this lets a caller create/update a Lead with
  // ONLY the one field it actually cares about ever filled, so a narrow
  // account-wide field-length constraint configured on a DIFFERENT field
  // (which every other section's random default data has no awareness of)
  // can never block this specific save. Every existing caller omits
  // `options` and gets byte-for-byte the original full-form-fill behavior.
  async fillLeadForm(
    data: LeadData,
    options?: { minimal?: boolean; onlyCustomField?: LeadCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<void> {
    logger.info('Filling lead form');
    const minimal = options?.minimal === true;

    await this.disableRequiredFieldsToggle();

    if (!minimal) {
      await this.fill(this.firstNameInput(), data.firstName, 'first name');
    }

    await this.fill(this.lastNameInput(), data.lastName, 'last name');

    // WHY: Salutation is part of the default General Information section —
    // visible without needing disableRequiredFieldsToggle(), unlike Campaign
    // Information/Other Details below. Kept even in minimal mode — cheap, a
    // standard (not custom) field with no length/format constraint to
    // violate, and not implicated in the failure this mode exists to avoid.
    await this.fillLeadSalutation(data);

    // WHY: Pipeline must be selected before Pipeline Stage —
    // Stage options depend on the selected pipeline. Kept in minimal mode —
    // see this method's own top-level WHY comment.
    await this.selectFirstAvailablePipeline();

    if (!minimal) {
      await this.click(
        this.addEmailButton(),
        'add email button',
        true // force: CSS overlay intercepts pointer events on GHA
      );

      await this.withSessionExpiryRecovery(() => expect(this.emailInput()).toBeVisible());

      await this.fill(this.emailInput(), data.email, 'email');

      await this.click(this.addPhoneButton(), 'add phone button');

      await this.withSessionExpiryRecovery(() => expect(this.phoneInput()).toBeVisible());
      // WHY: the phone input can detach and re-attach once more right after
      // this visibility check (a real React re-render on GHA, not a guessed
      // delay) — retry the fill itself on that real failure by re-waiting
      // for visibility and re-attempting, rather than sleeping a fixed
      // duration and hoping the re-render has already finished by then.
      try {
        await this.fill(this.phoneInput(), data.phone, 'phone');
      } catch {
        await expect(this.phoneInput()).toBeVisible({ timeout: 5000 });
        await this.fill(this.phoneInput(), data.phone, 'phone');
      }

      // WHY: Timezone sits at the tail of the Communication section, right
      // before Location begins (confirmed live 2026-07-16 DOM order) — filled
      // here to match the form's own top-to-bottom order, same convention as
      // every other field in this method. Mutated in place with whatever was
      // actually selected, same reasoning as salutation/campaign/source.
      data.timezone = await this.selectRandomFromSingleReactSelect(
        this.timezoneControl(),
        'Timezone'
      );

      // WHY: GPS-or-manual fill for Lead's OWN address (Location section) —
      // scoped to the Location section container so this doesn't collide with
      // Professional's separate Company Address GPS trigger (confirmed live
      // Lead's form has two identically-labeled "Get GPS Address" triggers).
      // Mutates data.address in place, same reasoning as Contact's identical
      // call site.
      data.address = await this.fillAddressViaGpsOrManual(
        this.addressInput(),
        data.address,
        'address',
        this.getFormSectionContainer('Location')
      );

      await this.fill(this.cityInput(), data.city, 'city');

      await this.fill(this.stateInput(), data.state, 'state');

      // WHY: Country must be filled AFTER address (GPS or manual) — confirmed
      // live a successful GPS selection auto-populates Country for free, but
      // the manual-fallback path does not, so an explicit random selection is
      // still needed in that case. Detecting "already has a value" via the
      // react-select's own `__single-value` class (vs. the `__placeholder`
      // class shown before anything is selected) avoids overwriting a real
      // GPS-derived country with an unrelated random one.
      const countrySingleValue = this.countryControl().locator('[class*="__single-value"]');
      const countryAlreadySet = await countrySingleValue.isVisible().catch(() => false);
      if (countryAlreadySet) {
        const gpsCountry = (await countrySingleValue.innerText()).trim();
        data.country = gpsCountry;
        logger.info(`Country already auto-populated by GPS address selection: ${gpsCountry}`);
      } else {
        data.country = await this.selectRandomFromSingleReactSelect(
          this.countryControl(),
          'Country'
        );
      }

      await this.fill(this.zipcodeInput(), data.zipcode, 'zipcode');

      await this.fill(this.facebookInput(), data.facebook, 'facebook');

      await this.fill(this.twitterInput(), data.twitter, 'twitter');

      await this.fill(this.linkedInInput(), data.linkedIn, 'linkedin');

      await this.fill(this.companyNameInput(), data.companyName, 'company name');

      await this.fill(this.departmentInput(), data.department, 'department');

      await this.fill(this.designationInput(), data.designation, 'designation');

      // WHY: Company Industry/Business Type/Company Employees fill here, right
      // after Designation and before Company Address — confirmed live DOM
      // order (2026-07-16). Mutated in place, same reasoning as every other
      // react-select in this method.
      data.companyIndustry = await this.selectRandomFromSingleReactSelect(
        this.companyIndustryControl(),
        'Company Industry'
      );

      data.companyBusinessType = await this.selectRandomFromSingleReactSelect(
        this.companyBusinessTypeControl(),
        'Business Type'
      );

      data.companyEmployees = await this.selectRandomFromSingleReactSelect(
        this.companyEmployeesControl(),
        'Company Employees'
      );

      await this.fill(
        this.companyAnnualRevenueInput(),
        String(data.companyAnnualRevenue),
        'company annual revenue'
      );

      await this.fill(this.companyWebsiteInput(), data.companyWebsite, 'company website');

      await this.fill(this.companyAddressInput(), data.companyAddress, 'company address');

      await this.fill(this.companyCityInput(), data.companyCity, 'company city');

      await this.fill(this.companyStateInput(), data.companyState, 'company state');

      await this.fill(this.companyZipcodeInput(), data.companyZipcode, 'company zipcode');

      // Pipeline Stage (optional)
      // WHY: Confirmed live (2026-07-07) — 'Open' is the app's own default
      // pipeline stage on a new lead (same auto-populate-on-create behavior
      // already confirmed live for Deals' pipelineStage). Every current
      // create-time caller only ever requests 'Open', so this manual
      // click-the-indicator-then-click-the-option interaction was always
      // redundant work reselecting a value already there — and the proven
      // source of a severe flake: one run saw the indicator's click blocked by
      // an intercepting `.search-autocomplete` overlay for 755 retries before
      // the whole 8-minute test timeout fired. Skip the interaction entirely
      // when the target is the default; still supports a genuine non-default
      // stage if a caller ever needs one at creation time.
      if (data.pipelineStage && data.pipelineStage !== 'Open') {
        logger.info(`Selecting pipeline stage: ${data.pipelineStage}`);
        const indicator = this.pipelineStageDropdownIndicator();
        await indicator.waitFor({ state: 'visible', timeout: 10000 });
        await indicator.scrollIntoViewIfNeeded();
        await indicator.click();
        const stageOption = this.page
          .locator('.is-invalid__option')
          .filter({ hasText: data.pipelineStage })
          .first();
        await stageOption.waitFor({ state: 'visible', timeout: 10000 });
        await stageOption.click();
        logger.success(`Pipeline stage selected: ${data.pipelineStage}`);
      } else if (data.pipelineStage === 'Open') {
        logger.info("Pipeline stage 'Open' is already the default — skipping redundant selection");
      }

      // WHY: fill order matches the form's own top-to-bottom DOM order —
      // Requirement, then Campaign Information, then Other Details (confirmed
      // live 2026-07-08). Keeping fill order aligned with visual order avoids
      // any risk of one section's interaction (scrolling, focus, react-select
      // menu portals) landing on the wrong section's fields.
      await this.fillLeadRequirement(data);

      await this.fillLeadCampaignInfo(data);
    }

    // WHY conditional, not an unconditional call (2026-09-22): in minimal
    // mode with no `onlyCustomField` named (e.g. createBareLead()'s use
    // case — a plain edit-target Lead with no field under test at all),
    // filling zero custom fields is the correct, intended behavior — not an
    // oversight. Every other combination (non-minimal, or minimal WITH a
    // named field) still reaches fillLeadCustomFields() exactly as before.
    if (!minimal || options?.onlyCustomField) {
      await this.fillLeadCustomFields(data, options?.onlyCustomField, options?.onlyCustomFieldName);
    }

    logger.success('Lead form filled');
  }

  async assertPipelineStageOnDetails(expectedStage: string): Promise<void> {
    logger.info(`Asserting pipeline stage: ${expectedStage}`);
    const stageEl = this.pipelineStageSingleValue();
    await stageEl.waitFor({ state: 'visible', timeout: 10000 });
    const stageText = (await stageEl.textContent())?.trim() ?? '';
    // WHY: Stage text includes percentage e.g. "Open(0%)" — extract just the name
    const stageName = stageText.split('(')[0].trim();
    expect(stageName).toBe(expectedStage);
    logger.success(`Pipeline stage verified: ${stageName}`);
  }

  async changePipelineStageInEdit(newStage: string): Promise<void> {
    logger.info(`Changing pipeline stage to: ${newStage}`);
    const indicator = this.pipelineStageDropdownIndicator();
    await indicator.waitFor({ state: 'visible', timeout: 10000 });
    await indicator.scrollIntoViewIfNeeded();
    await indicator.click();
    const stageOption = this.page
      .locator('.is-invalid__option')
      .filter({ hasText: newStage })
      .first();
    await stageOption.waitFor({ state: 'visible', timeout: 10000 });
    await stageOption.click();
    logger.success(`Pipeline stage changed to: ${newStage}`);
  }

  // Clicks Save once and waits for the app's own answer to it. See the comment inside for why there is no re-click (ADR 0017, B4).
  private async clickSaveButtonAndVerifyRequestFires(): Promise<void> {
    // ADR 0017 (B4): ONE click. The old loop re-clicked Save up to 3 times when no create request
    // showed within 4 s; a re-click after a slow (not lost) first click is a double submit. The click is
    // now followed by a wait for ANY of the app's own answers: the create request, Save disabled or gone
    // (the form is submitting or closed), or an inline validation error. If none can be seen, nothing is
    // clicked again: the caller's response wait (60 s) and its named classification take over.
    const EFFECT_WINDOW_MS = config.timeouts.expect;
    const isCreateLeadRequest = (req: Request): boolean =>
      req.url().includes('/v1/leads') &&
      !req.url().includes('/reports/') &&
      req.method() === 'POST';

    let requestFired = false;
    const onRequest = (req: Request): void => {
      if (isCreateLeadRequest(req)) requestFired = true;
    };
    this.page.on('request', onRequest);
    try {
      // the css-1dsbpcp overlay was seen blocking this Save click (FFL15), see
      // waitForClickTargetUnobstructed()
      await this.waitForClickTargetUnobstructed(this.saveButton());
      await this.click(this.saveButton(), 'save button');
      const decided = await expect
        .poll(
          async () =>
            requestFired ||
            (await this.page.locator('button[type="submit"].save-button:enabled').count()) === 0 ||
            (await this.page.locator('input.is-invalid:visible, .invalid-feedback:visible').count()) > 0,
          { timeout: EFFECT_WINDOW_MS }
        )
        .toBe(true)
        .then(() => true)
        .catch(() => false);
      if (decided) return;
    } finally {
      this.page.off('request', onRequest);
    }
    logger.warn(
      `Save was clicked once; within ${EFFECT_WINDOW_MS}ms no create-lead request, no disabled/closed Save and ` +
        'no inline validation error was seen. Not clicking again (double-submit risk): the response wait ' +
        'below classifies the outcome.'
    );
  }

  async saveLead(): Promise<number | null> {
    logger.info('Saving lead');

    const outcomePromise = this.captureLeadCreateOutcome();

    await this.clickSaveButtonAndVerifyRequestFires();

    // WHY capture the form-error instead of throwing immediately (ported
    // 2026-07-22 from CompaniesPage.saveCompany — same proven ordering fix):
    // a TRANSIENT backend error can also surface as a generic form-error
    // toast that assertNoFormErrors() throws on. If that throw pre-empted
    // the classification below, a transient blip would fail the test
    // instead of being retried. The response BODY (status + fieldErrors) is
    // the source of truth for transient-vs-genuine.
    let formError: unknown = null;
    try {
      await this.assertNoFormErrors('lead create form');
    } catch (error) {
      formError = error;
    }

    const outcome = await outcomePromise;

    if (outcome.id) {
      await this.waitForLeadListPage();
      logger.success('Lead saved successfully');
      return outcome.id;
    }

    // WHY formError takes priority here, specifically when NO response was
    // ever observed (root-caused 2026-09-22 — direct log evidence, see
    // fillLeadCustomFields()'s WHY comment): `outcome.transient` is `true`
    // in two genuinely different situations that captureLeadCreateOutcome()
    // now distinguishes via `noResponseObserved`. When a real response body
    // was received and classified as transient (`noResponseObserved:
    // false`), the ORIGINAL ordering below still applies unchanged — that
    // case is a real backend signal, and the existing reasoning (a transient
    // backend error can also surface as a generic toast that shouldn't
    // pre-empt the retry) still holds. But when NO response was ever
    // observed AND a real formError was captured, retrying as "maybe the
    // backend was just slow" is almost always wrong — the client never even
    // attempted the request because its own validation already blocked it,
    // and every retry will fail identically for the exact same reason
    // (confirmed live: FFL9/FFL15 each exhausted all 3 of createLead()'s
    // retries, ~5-8 minutes, with the identical "no request" symptom on
    // every single attempt). Surfacing the real, already-known error here
    // instead fails fast and loudly with the actual cause, rather than
    // masking it behind a misleading transient-backend classification.
    if (outcome.noResponseObserved && formError) {
      throw this.appendCreateDetail(formError, outcome.detail);
    }

    // Transient backend rejection → distinct, catchable error so createLead()
    // retries the whole create (duplicate-safe — a transient rejection
    // blocked any DB write). Takes priority over the form-error toast, which
    // for a transient is itself just a generic message.
    if (outcome.transient) {
      throw new TransientLeadSaveError(
        `Lead create hit a transient backend error (no field-level validation) — retryable: ${outcome.detail}`,
        outcome.noResponseObserved
      );
    }

    // Genuine, user-facing validation error → surface it unchanged so it
    // fails loudly and is never retried into a false pass.
    if (formError) {
      throw this.appendCreateDetail(formError, outcome.detail);
    }

    // WHY: Confirmed live (2026-07-07) — a failed save (backend 4xx/5xx) previously still
    // logged "Lead saved successfully" and returned null, letting callers proceed on a lead
    // that doesn't exist. Fail fast instead, matching the "Fresh company ID not captured"
    // convention already used elsewhere in this codebase.
    // WHY the cause is in the message: see ContactsPage.saveContact().
    throw new Error(`Lead ID not captured after save — cannot proceed (${outcome.detail})`);
  }

  // ──────────────────────────────────────────────────────────
  // Search & Open
  // ──────────────────────────────────────────────────────────

  // `options.skipDriftReload` (shortcuts j/k, hardening; mechanism inferred, late-arm timing not captured): the caller has armed the lead's own
  // GET BEFORE the row click and awaits it, so the details wait here only needs the URL and the DOM. The default wait
  // (`waitForLeadDetailsPage`) arms its GET wait after the URL match and reloads the page when it sees no response; a reloaded details
  // page loses the list context `j` and `k` need (live QA 2026-12-07: `j` unchanged 4 of 4 after a reload, moved 2 of 2 without).
  async searchAndOpenLead(firstName: string, leadId?: number, options: { skipDriftReload?: boolean } = {}): Promise<void> {
    logger.info(`Opening lead: ${firstName}`);

    if (leadId) {
      logger.info(`Opening lead directly via ID: ${leadId}`);

      await this.navigateTo(`${config.appUrl}/sales/leads/details/${leadId}`);

      await this.waitForLeadDetailsPage();

      return;
    }

    const found = await this.retryFindLead(firstName);

    expect(found).toBeTruthy();

    await this.leadRowNameCell(firstName).click();

    if (options.skipDriftReload) {
      await this.waitForUrl(/sales\/leads\/details\//, 20000);
      await this.page.waitForLoadState('domcontentloaded');
    } else {
      await this.waitForLeadDetailsPage();
    }

    logger.success(`Lead opened: ${firstName}`);
  }

  // ──────────────────────────────────────────────────────────
  // Edit Actions
  // ──────────────────────────────────────────────────────────

  async clickEditIcon(): Promise<void> {
    logger.info('Opening edit modal');

    await this.click(this.editIconButton(), 'edit icon');

    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal()).toBeVisible({
        timeout: 10000,
      })
    );

    logger.success('Edit modal opened');
  }

  // WHY the optional `options` param (2026-09-22, Form Field Limit feature
  // root-cause fix — see fillLeadForm()'s own WHY comment for the full
  // evidence chain, which applies identically here): `options.minimal` skips
  // First Name/Requirement/Social, keeping only Last Name/Salutation/the one
  // custom field named by `options.onlyCustomField` — avoiding both the
  // constraint-violation risk AND fillLeadRequirement()'s own Multi Pick
  // List interaction, neither of which this feature's tests have any reason
  // to exercise. Every existing caller omits `options` and is unaffected.
  async fillEditForm(
    data: LeadData,
    options?: { minimal?: boolean; onlyCustomField?: LeadCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<void> {
    logger.info('Updating lead form');
    const minimal = options?.minimal === true;

    if (!minimal) {
      await this.fill(this.firstNameInput(), data.firstName, 'first name');
    }

    await this.fill(this.lastNameInput(), data.lastName, 'last name');

    // WHY: Salutation is part of the default General Information section —
    // visible on edit without needing disableRequiredFieldsToggle(), same as
    // on create. Kept in minimal mode — see this method's own WHY comment.
    await this.fillLeadSalutation(data);

    // WHY: the "Other Details"/Requirement sections (and their fields) are
    // hidden behind the same toggle as the create form — reveal it here too
    // so the update path can reach them, not just create.
    await this.disableRequiredFieldsToggle();

    if (!minimal) {
      // WHY: Salutation/Products/Currency/Budget must work on both create and
      // update (unlike Campaign Information, which is create-only per its own
      // explicit scope) — fill order still matches DOM order (Requirement
      // before Other Details).
      await this.fillLeadRequirement(data);

      // WHY Social (facebook/twitter/linkedIn) added here (2026-09-08, Hide-
      // Empty-Fields work): previously edit-only scoped to firstName/lastName/
      // Salutation/Requirement/custom-fields (see this method's own historical
      // scoping note in docs/known-issues/rbac-and-test-isolation.md) — Social was deliberately left out
      // because every other candidate needing edit support so far was a
      // react-select (real re-selection risk on a pre-filled form). Social's
      // 3 fields are plain `<input>` fills, identical risk profile to
      // firstName/lastName/requirementName already handled above — safe,
      // additive extension, not a react-select re-selection case.
      await this.fill(this.facebookInput(), data.facebook, 'facebook (edit)');
      await this.fill(this.twitterInput(), data.twitter, 'twitter (edit)');
      await this.fill(this.linkedInInput(), data.linkedIn, 'linkedin (edit)');
    }

    // WHY conditional — see fillLeadForm()'s identical, more-detailed WHY
    // comment on its own equivalent call site.
    if (!minimal || options?.onlyCustomField) {
      await this.fillLeadCustomFields(data, options?.onlyCustomField, options?.onlyCustomFieldName);
    }

    logger.success('Edit form updated');
  }

  async saveEditedLead(): Promise<void> {
    logger.info('Saving updated lead');

    // WHY: confirmed live (2026-07-15) via a real root-cause investigation —
    // this method previously had NO network wait at all, only a client-side
    // "no error toast" check and a modal-hidden check, both satisfiable
    // before the actual PUT /v1/leads/{id} request finishes persisting
    // server-side. A caller's immediately-following search (assertLeadExistsInList
    // → retryFindLead) could race the real database write and exhaust all
    // configured search retries despite the update having genuinely
    // succeeded moments later — reproduced live: "admin shares lead with
    // Update permission and restricted user can edit lead" failed this way
    // twice in one session. Live network capture confirmed the actual
    // endpoint: PUT https://.../v1/leads/{id} -> 200. Capture and await it
    // BEFORE declaring success, mirroring saveLead()'s
    // captureLeadIdFromResponse() fail-fast pattern.
    const updateResponsePromise = this.armResponseWaitWithRecovery(
      (res) => res.url().match(/\/v1\/leads\/\d+$/) !== null && res.request().method() === 'PUT',
      'lead update response',
      config.timeouts.navigation
    ).catch(() => null);

    // WHY: same real, confirmed overlay as the create-path Save click — see
    // clickSaveButtonAndVerifyRequestFires()'s own WHY comment for the
    // evidence. Applied here too since it's the identical button/mechanism,
    // just reached via the edit form instead of create.
    await this.waitForClickTargetUnobstructed(this.saveButton());
    await this.click(this.saveButton(), 'save button');

    await this.assertNoFormErrors('lead edit form');

    const updateResponse = await updateResponsePromise;

    // WHY: same fail-fast convention as saveLead() — a failed/slow update
    // that never persisted server-side must not be silently reported as
    // success, letting callers proceed as if the edit took effect.
    if (!updateResponse) {
      throw new Error(
        'Lead update (PUT /v1/leads/{id}) response not captured after save — cannot proceed (update likely failed silently or did not persist in time)'
      );
    }

    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal()).toBeHidden({
        timeout: 15000,
      })
    );

    logger.success('Lead updated');
  }

  // ──────────────────────────────────────────────────────────
  // Assertions
  // ──────────────────────────────────────────────────────────

  async assertOnLeadsListPage(): Promise<void> {
    await this.assertUrl(/leads\/list/);
  }

  async assertOnLeadDetailPage(): Promise<void> {
    await this.assertUrl(/sales\/leads\/details\//);
  }

  async assertLeadExistsInList(firstName: string): Promise<void> {
    logger.info(`Validating lead exists: ${firstName}`);

    const found = await this.retryFindLead(firstName);

    expect(found).toBeTruthy();

    logger.success(`Lead exists: ${firstName}`);
  }

  async assertLeadNotInList(firstName: string): Promise<void> {
    logger.info(`Validating lead absent: ${firstName}`);

    await this.goToLeadsList();

    await this.performSearch(firstName);

    await this.withSessionExpiryRecovery(() =>
      expect(this.leadRowNameCell(firstName)).toBeHidden({
        timeout: 10000,
      })
    );

    logger.success(`Lead absent confirmed: ${firstName}`);
  }

  // ──────────────────────────────────────────────────────────
  // Workflow Wrappers
  // ──────────────────────────────────────────────────────────

  // WHY wrapped in withSessionExpiryRetry (2026-07-20): confirmed self-
  // starting (clickAddLead() reopens the create form fresh each call — no
  // assumed prior state beyond already being on the leads list, which the
  // caller navigates to separately and which a recovery-triggered
  // re-navigation restores) and confirmed safe to retry with the same input
  // — a real session expiry always surfaces as a clean HTTP 400/401
  // rejection (nothing gets created), never a duplicate. WHY `attemptData`
  // is cloned INSIDE the closure, not passed straight through: confirmed
  // live that fillLeadForm() mutates its parameter in place (salutation,
  // timezone, address, country, companyIndustry, companyBusinessType,
  // companyEmployees are all reassigned on the object it's given) — cloning
  // here ensures a retry always starts from the caller's original, still-
  // clean `data`, never attempt 1's partially-mutated leftovers.
  // WHY the optional `options` param (2026-09-22, Form Field Limit feature
  // root-cause fix): threaded straight through to fillLeadForm() — see that
  // method's own WHY comment. createLead()'s own retry/save control flow is
  // completely untouched; only what gets FILLED changes. Every existing
  // caller omits `options` and gets the original, unmodified behavior.
  // WHY (2026-10-30): the account rejects a lead whose e-mail or phone another lead already has, and tests keep
  // everything they create. The values come from uniqueValues.ts, but the phone space is small, so before the
  // form is filled the app is asked (`has-duplicates`, answered from the database at once). A used value is
  // replaced by a new one (at most 5 times, then it fails loudly); the caller's data object is updated so what
  // it asserts afterwards is what was typed. The check is a safety net: if the page has no session token yet it
  // is skipped with a warning, and so is an answer that is not OK (hasDuplicate() returns null and logs it):
  // the form's own duplicate error still stops a collision.
  private async ensureContactValuesUnused(data: LeadData): Promise<void> {
    let api: LeadApi;
    try {
      api = await LeadApi.forPage(this.page);
    } catch (error) {
      logger.warn(`Duplicate pre-check skipped: no session token on this page (${String(error).split('\n')[0]})`);
      return;
    }
    try {
      for (let attempt = 1; ; attempt++) {
        const emailUsed = data.email ? (await api.hasDuplicate('emails', data.email)) === true : false;
        const phoneUsed = data.phone ? (await api.hasDuplicate('phoneNumbers', data.phone)) === true : false;
        if (!emailUsed && !phoneUsed) return;
        if (attempt >= 5) {
          throw new Error(`Test data collision: e-mail ${data.email} / phone ${data.phone} are already used by a lead`);
        }
        logger.warn(`Lead test data already used (e-mail: ${emailUsed}, phone: ${phoneUsed}) — generating new values`);
        if (emailUsed) data.email = uniqueEmail('lead');
        if (phoneUsed) data.phone = uniquePhone();
      }
    } finally {
      await api.dispose();
    }
  }

  // ADR 0017 (B4): check first, then decide. A create whose answer was missed or was a 5xx may still
  // have written the lead, and retrying would double-create it. `has-duplicates` is answered from the
  // database at once (not the search index), so it tells whether the attempt's e-mail/phone is used now.
  // Used -> fail by name, no retry. Unknown (no value to ask about, or the endpoint does not answer) ->
  // retry only when the backend ANSWERED with a retryable status (ADR 0014 section 1); a create with no
  // answer at all cannot be told apart from a written lead, so it fails by name instead of guessing.
  private async assertLeadNotCreatedBeforeRetry(data: LeadData, cause: TransientLeadSaveError): Promise<void> {
    let used: boolean | null = null;
    try {
      const api = await LeadApi.forPage(this.page);
      try {
        const emailUsed = data.email ? await api.hasDuplicate('emails', data.email) : null;
        const phoneUsed = data.phone ? await api.hasDuplicate('phoneNumbers', data.phone) : null;
        used = emailUsed === true || phoneUsed === true ? true : emailUsed === false || phoneUsed === false ? false : null;
      } finally {
        await api.dispose();
      }
    } catch (error) {
      logger.warn(`Lead existence check unavailable: ${String(error).split('\n')[0]}`);
    }
    if (used === true) {
      throw new Error(
        `Lead create did not give a usable answer, but a lead with e-mail ${data.email} / phone ${data.phone} ` +
          `already exists, so the create went through; not retrying (a retry would create a duplicate). ${cause.message}`
      );
    }
    if (used === null && cause.noResponseObserved) {
      throw new Error(
        `Lead create got no response and whether the lead was written cannot be checked (has-duplicates ` +
          `unavailable); not retrying blind. ${cause.message}`
      );
    }
  }

  async createLead(
    data: LeadData,
    options?: { minimal?: boolean; onlyCustomField?: LeadCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<number | null> {
    await this.ensureContactValuesUnused(data);
    return this.withSessionExpiryRetry(async () => {
      // WHY the bounded transient-retry (ported 2026-07-22 from
      // CompaniesPage.createCompany after leads.rbac.spec.ts:38 hit the
      // identical transient-backend class live): saveLead() now classifies a
      // generic-error create rejection as TransientLeadSaveError; retry the
      // ENTIRE create here. Duplicate-safe — a transient rejection is
      // blocked before any DB write. A GENUINE validation rejection is a
      // different error and is NOT caught here, so it still fails loudly.
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const attemptData = { ...data };
        try {
          await this.clickAddLead();
          await this.fillLeadForm(attemptData, options);
          return await this.saveLead();
        } catch (error) {
          if (error instanceof TransientLeadSaveError && attempt < maxAttempts) {
            await this.assertLeadNotCreatedBeforeRetry(attemptData, error);
            logger.warn(
              `Lead create hit a transient backend error (attempt ${attempt}/${maxAttempts}) — ` +
                're-navigating and retrying the whole create'
            );
            // Hard navigation, NOT click-to-close — same reasoning as
            // CompaniesPage.createCompany: a transient-error modal state can
            // leave the cancel button non-actionable, hanging a click-close.
            await this.navigateTo(`${config.appUrl}/sales/leads/list`);
            await this.waitForLeadListPage();
            continue;
          }
          throw error;
        }
      }
      throw new Error('createLead: exhausted transient retries without a definitive outcome');
    }, 'createLead');
  }

  // WHY wrapped in withSessionExpiryRetry (2026-07-20): same reasoning as
  // createLead() above — searchAndOpenLead() re-navigates from scratch each
  // call (self-starting), and fillEditForm() shares the same in-place-
  // mutation risk as fillLeadForm(), so `attemptData` is cloned per attempt
  // here too.
  async updateLead(newData: LeadData, originalFirstName?: string, leadId?: number): Promise<void> {
    return this.withSessionExpiryRetry(async () => {
      const attemptData = { ...newData };
      const searchName = originalFirstName ?? attemptData.firstName;
      await this.searchAndOpenLead(searchName, leadId);
      await this.clickEditIcon();
      await this.fillEditForm(attemptData);
      await this.saveEditedLead();
    }, 'updateLead');
  }

  async assertLeadCreated(data: LeadData, leadId?: number): Promise<void> {
    if (leadId) {
      logger.info(`Validating lead via ID: ${leadId}`);

      await this.navigateTo(`${config.appUrl}/sales/leads/details/${leadId}`);

      await this.waitForLeadDetailsPage();

      // WHY body text, not firstNameInput(): confirmed live (see assertLeadUpdated()) that
      // input[name="firstName"] exists only on the create/edit FORM, never on the detail page —
      // this ID branch was dead code until the callers started passing the ID.
      await expect(this.page.locator('body')).toContainText(data.firstName, {
        timeout: 15000,
      });

      logger.success(`Lead verified: ${data.firstName}`);

      return;
    }

    await this.assertLeadExistsInList(data.firstName);
  }

  async assertLeadUpdated(data: LeadData, leadId?: number): Promise<void> {
    // WHY: ID-first — mirrors ContactsPage.assertContactUpdated(). Confirmed
    // live (2026-07-15, 3/3 consistent reproductions) that assertLeadExistsInList()'s
    // list-search path can fail even after the underlying PUT /v1/leads/{id}
    // update genuinely completed and returned 200 — the search/list index
    // itself lags the write by more than the current 5-retry budget under
    // this environment's accumulated data volume. Direct navigation to the
    // known ID reads the record's own detail page, which is not subject to
    // that lag. List search remains the fallback for callers with no ID.
    //
    // WHY body-text-contains, not an input-value check: confirmed live
    // (2026-07-15) that input[name="firstName"] does NOT exist on the
    // lead DETAIL page at all (count() === 0) — only on the create/edit
    // FORM. assertLeadCreated()'s existing ID-first branch has this same
    // latent bug (never triggered — both its current callers omit leadId),
    // left as-is here since fixing unrelated dead code is out of scope for
    // this fix; noted for whoever touches it next.
    if (leadId) {
      logger.info(`Validating updated lead via ID: ${leadId}`);
      await this.navigateTo(`${config.appUrl}/sales/leads/details/${leadId}`);
      await this.waitForLeadDetailsPage();
      await expect(this.page.locator('body')).toContainText(data.firstName, {
        timeout: 15000,
      });
      logger.success(`Lead update verified via ID: ${data.firstName}`);
      return;
    }
    await this.goToLeadsList();
    await this.assertLeadExistsInList(data.firstName);
  }

  // ──────────────────────────────────────────────────────────
  // Ellipsis Menu Actions
  // ──────────────────────────────────────────────────────────

  async openEllipsisMenu(): Promise<void> {
    logger.info('Opening ellipsis menu');
    // WHY check-before-click, idempotent open (2026-09-09 — confirmed live,
    // qa Build #239 isolated re-run): ellipsisButton() is a Bootstrap
    // `dropdown-toggle` — clicking it while its OWN menu is already open
    // CLOSES it instead of keeping/reopening it. Confirmed real: a test
    // calling this method explicitly, then immediately calling
    // assertEllipsisOptionNotVisible() (which also calls this method
    // internally, with essentially no gap in between), hung for the full
    // 5000ms — the second click toggled the already-open menu closed, and
    // nothing ever reopened it. This is a repo-wide pattern, not Leads-
    // specific — the identical unconditional click exists in DealsPage.ts/
    // ContactsPage.ts/CompaniesPage.ts's own openEllipsisMenu(), all fixed
    // the same way in the same pass. Making this idempotent — skip the
    // click entirely if the menu is already open — fixes it at the one
    // shared root for every caller, rather than every caller needing to
    // remember never to call this twice without an intervening close.
    // WHY ellipsisButton()'s own aria-expanded, not a page-wide
    // `.dropdown-menu.show` search (revised same day, caught by locator-
    // reviewer before this shipped): confirmed live via direct DOM
    // inspection that Leads' detail page has a SECOND, real Bootstrap
    // dropdown-toggle (closeLeadToggleButton, see its own locator below) —
    // Bootstrap adds a bare `.show` class regardless of what other classes
    // a `.dropdown-menu` carries, so an open Close-Lead menu would ALSO
    // satisfy a page-wide `.dropdown-menu.show` check, causing a false
    // "already open" positive that skips a click this method actually
    // needs to make. This exact ambiguity shape was already found and fixed
    // once before in this codebase for DashboardPage.ts's gear/switcher
    // toggles (CLAUDE.md rule 17) — confirmed live (aria-expanded correctly
    // reads false/true/false across closed/open/closed) that scoping to
    // this button's OWN state avoids the whole class of collision rather
    // than needing to know every other dropdown that might ever coexist on
    // the page.
    const alreadyOpen = (await this.ellipsisButton().getAttribute('aria-expanded')) === 'true';
    if (!alreadyOpen) {
      await this.ellipsisButton().scrollIntoViewIfNeeded();
      await this.ellipsisButton().click();
    }
    // WHY (2026-09-07, PROD Build #4): a blind fixed-duration sleep (500ms) gave zero
    // guarantee the menu container had actually rendered before a caller
    // went looking for a specific item inside it. Replaced with a real
    // condition-based wait, matching DealsPage.openEllipsisMenu()'s already-
    // correct pattern.
    await this.page
      .locator('.dropdown-menu.show')
      .waitFor({ state: 'visible', timeout: config.dropdownMenuItem[config.env].timeout });
    logger.success('Ellipsis menu opened');
  }

  async clickEllipsisOption(optionText: string): Promise<void> {
    logger.info(`Clicking ellipsis option: ${optionText}`);
    await this.clickDropdownMenuItemBounded(
      () => this.openEllipsisMenu(),
      (text) => this.ellipsisMenuItem(text),
      optionText,
      'Leads ellipsis menu'
    );
  }

  async assertEllipsisOptionNotVisible(optionText: string): Promise<void> {
    logger.info(`Asserting ellipsis option not visible: ${optionText}`);
    await this.openEllipsisMenu();
    const item = this.ellipsisMenuItem(optionText);
    await expect(item)
      .toBeHidden({ timeout: 3000 })
      .catch(async () => {
        // WHY: Option may not exist at all — check count
        const count = await item.count();
        expect(count).toBe(0);
      });
    logger.success(`Ellipsis option not visible: ${optionText}`);
  }

  // ──────────────────────────────────────────────────────────
  // Delete
  // ──────────────────────────────────────────────────────────

  async deleteLead(): Promise<void> {
    logger.info('Deleting lead via ellipsis menu');
    await this.clickEllipsisOption('Delete');
    await this.deleteConfirmButton().waitFor({ state: 'visible', timeout: 10000 });
    // WHY: Capture the DELETE response before clicking — never end a mutation
    // with only a fixed-duration sleep (CLAUDE.md rule #2). Mirrors
    // DealsPage.deleteDeal()'s already-proven shape; see
    // docs/known-issues/locators-and-timing.md's Build #147 entry for why the previous
    // unconditional 1s pause here was masking a real "report count checked
    // before the delete actually committed" failure.
    const deleteResponsePromise = this.armResponseWaitWithRecovery(
      (res) => res.url().match(/\/v1\/leads\/\d+$/) !== null && res.request().method() === 'DELETE',
      'delete lead',
      15000
    ).catch(() => null);
    await this.deleteConfirmButton().click();
    await deleteResponsePromise;
    logger.success('Lead deleted');
  }

  async assertLeadDeletedById(leadId: number): Promise<void> {
    logger.info(`Asserting lead ${leadId} is deleted`);
    // B6: positive control first, then the specific not-found state (staging trace of a deleted lead: the lead
    // GET answers 404 with code 000010, the URL stays on details/<id>, the page shows "Not Found" and "the
    // record doesn't seem to exists or you don't have enough permissions"). The old check passed on ANY
    // redirect or any body text matching /exist|permission/, even before the page had loaded.
    const leadGet = this.armResponseWaitWithRecovery(
      (res) =>
        new URL(res.url()).pathname === `/v1/leads/${leadId}` && res.request().method() === 'GET',
      `assertLeadDeletedById: lead ${leadId} GET`,
      config.timeouts.navigation
    );
    leadGet.catch(() => undefined);
    await this.navigateTo(`${config.appUrl}/sales/leads/details/${leadId}`);
    const response = await leadGet;
    const body = (await response.json().catch(() => ({}))) as { code?: string };
    expect(
      { status: response.status(), code: body.code },
      `Lead ${leadId} should answer 404 / code 000010 (not found) after the delete`
    ).toEqual({ status: 404, code: '000010' });
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.page.getByText('Not Found', { exact: true }).first()).toBeVisible({
        timeout: config.timeouts.expect,
      });
      await expect(this.page.getByText(/record doesn.t seem to exists?/i).first()).toBeVisible({
        timeout: config.timeouts.expect,
      });
    });
    logger.success(`Lead ${leadId} confirmed deleted`);
  }

  // ──────────────────────────────────────────────────────────
  // Clone
  // ──────────────────────────────────────────────────────────

  async cloneLead(original?: { firstName: string }): Promise<number | null> {
    logger.info('Cloning lead via ellipsis menu');
    await this.clickEllipsisOption('Clone');
    // WHY the prior claim below was WRONG, disproven live (2026-09-07): this
    // comment used to assert the pre-filled email/phone values are "already
    // fully populated the instant the save button itself becomes visible...
    // identical every time." An isolated 6-attempt re-run
    // (--repeat-each=3, zero retries required as the pass bar) found this
    // false for the email field specifically: 4 of 6 attempts proceeded to
    // Save with the email field's pre-fill not yet landed, sent the SAME
    // email as the original, and hit a genuine "Lead with the same Phone Or
    // Email exists" backend rejection. saveButton() becoming visible is NOT
    // a reliable proxy for the email field's own pre-fill having committed.
    await this.saveButton().waitFor({ state: 'visible', timeout: 15000 });
    // Main checks (must pass): the Clone form is open and carries the original lead's data. The form is a modal on
    // the lead's detail page (the URL does not change), headed "Clone Lead".
    await this.withSessionExpiryRecovery(() =>
      expect(
        // WHY not getByRole: the app's modal heading has no accessible name (snapshot: `heading [level=2]: Clone Lead`)
        this.page.locator('h2').filter({ hasText: /^\s*Clone Lead\s*$/ }),
        'The Clone Lead form should open'
      ).toBeVisible({ timeout: 15000 })
    );
    if (original) {
      await this.withSessionExpiryRecovery(() =>
        expect(this.firstNameInput(), 'Clone form should carry the original lead\'s first name').toHaveValue(
          original.firstName,
          { timeout: 20000 }
        )
      );
    }
    // KI-67 (owner decision 2026-11-17): the " Copy" suffix on Last Name is OBSERVED, never a failure. The app sets
    // it in the form's own change and sometimes loses it to its form reinitialize (probe: INITIALIZE(42 keys) landing
    // after CHANGE lastName, 1 of 39 traced opens); the form's first render already holds the final value, so a
    // short grace is enough. Last Name must have a value before the form is used.
    await this.withSessionExpiryRecovery(() =>
      expect(this.lastNameInput(), 'Clone form Last Name should be filled').not.toHaveValue('', { timeout: 20000 })
    );
    const copyPrefilled = await expect(this.lastNameInput())
      .toHaveValue(/ Copy$/, { timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (!copyPrefilled) {
      recordKnownIssue('KI-67', "clone Copy prefill lost to the app's form reinitialize race (Last Name has no \" Copy\")");
    }
    // WHY: Change email to unique value — same email as original causes
    // duplicate error. WHY waitFor('visible') instead of a one-shot
    // isVisible() (the bug fixed here): isVisible() returns an instant,
    // unretried snapshot — if the field hadn't rendered yet at that exact
    // moment, the whole email-update step was silently skipped, not
    // retried. A bounded waitFor() gives the same field genuine time to
    // render before falling through to "doesn't exist for this entity".
    const emailInput = this.emailInput();
    const emailFieldReady = await emailInput
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    if (emailFieldReady) {
      // WHY this second wait (mirrors DealsPage.cloneDeal()'s proven
      // Name-field pre-fill-content check, docs/PATTERNS.md P5): the
      // field being VISIBLE doesn't guarantee its pre-filled VALUE has
      // committed yet — waiting for a real, non-empty value is the actual
      // readiness signal the original comment above incorrectly assumed
      // was free. Non-fatal on timeout — proceeds anyway rather than
      // blocking a genuinely slow-but-still-correct pre-fill.
      await this.withSessionExpiryRecovery(() =>
        expect(emailInput, 'Clone email field should be pre-filled before editing').not.toHaveValue(
          '',
          { timeout: 5000 }
        )
      ).catch(() =>
        logger.warn(
          'Clone email field visible but pre-fill value not observed in time — proceeding anyway'
        )
      );
      const newEmail = uniqueEmail('clone');
      await emailInput.fill(newEmail);
      // WHY verified (rule 3 + the same async-commit-race class already
      // hardened for ContactsPage.cloneContact()): confirm the fill()
      // itself actually committed before Save can race ahead of it.
      await this.withSessionExpiryRecovery(() =>
        expect(emailInput, 'Clone email field should show the newly-filled value').toHaveValue(
          newEmail,
          {
            timeout: 5000,
          }
        )
      );
      logger.debug('Clone email updated to unique value');
    } else {
      logger.warn(
        'Clone email field never became visible — skipping (may not exist for this entity)'
      );
    }
    // WHY: Change phone to unique value — same phone as original causes
    // duplicate error. Same waitFor('visible')-over-isVisible() fix as
    // email above, applied identically per rule 18 (same method, same bug
    // class, even though phone did not observe a failure in the same
    // evidence run — no reason to leave an identical race unfixed here).
    const phoneInput = this.phoneInput();
    const phoneFieldReady = await phoneInput
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    if (phoneFieldReady) {
      const phone = uniquePhone();
      await phoneInput.click({ clickCount: 3 });
      await phoneInput.press('Control+a');
      await phoneInput.fill('');
      await phoneInput.fill(phone);
      await this.withSessionExpiryRecovery(() =>
        expect(phoneInput, 'Clone phone field should show the newly-filled value').toHaveValue(
          phone,
          {
            timeout: 5000,
          }
        )
      );
      logger.debug(`Clone phone updated: ${phone}`);
    } else {
      logger.warn(
        'Clone phone field never became visible — skipping (may not exist for this entity)'
      );
    }
    // B6 (ADR 0017 save confirmation, leads clone x24 diagnostic): the clone's own answer, armed before the click.
    // The old id capture matched only a 200/201 POST, so a refused save (staging answered 400 code 000000
    // "Unexpected error occurred!!" in one run) was never seen: it waited 60 s and then reported "save likely
    // failed silently". Now a missing or non-2xx answer fails at once, naming status, code and message.
    const cloneResponse = await this.saveAndAwait(() => this.click(this.saveButton(), 'clone save button'), {
      method: 'POST',
      urlRe: /^\/v1\/leads\/?$/,
      description: 'Lead clone save (POST /v1/leads)',
    });
    const cloneBody = (await cloneResponse.json().catch(() => null)) as { id?: number; data?: { id?: number } } | null;
    const clonedId = cloneBody?.id ?? cloneBody?.data?.id ?? null;
    reportCreatedRecord('lead', clonedId);
    await this.assertNoFormErrors('clone lead form');
    // WHY: Confirmed live (2026-07-07) — same fail-fast guard as saveLead() above.
    if (!clonedId) {
      throw new Error(
        'Cloned lead ID not captured after save — cannot proceed (save likely failed silently)'
      );
    }
    // WHY: After clone save, stay on same lead detail page — no redirect to
    // list. No trailing wait needed here (2026-07-16 fix, removed a
    // hardcoded waitForTimeout(1500)): assertNoFormErrors() and the ID
    // capture above already confirm the save genuinely completed
    // server-side, and every real caller's very next action is a fresh
    // navigation to the CLONE's own detail page (assertClonedLeadLastName's
    // ID-direct-nav), which has its own proper GET-response wait — whatever
    // state the current (original) page is still settling into is
    // irrelevant once that navigation fires.
    logger.success(`Lead cloned — new ID: ${clonedId}`);
    return clonedId;
  }

  async assertClonedLeadLastName(
    originalLastName: string,
    clonedId?: number | null
  ): Promise<void> {
    const clonedLastName = `${originalLastName} Copy`;
    // WHY: Confirmed live on both staging and QA — searching the leads list
    // for "<lastName> Copy" is unreliable. The list search does a loose,
    // multi-field OR-match (matches on company name substrings, other
    // unrelated leads containing "Copy" from other clone tests, etc.),
    // returning up to 50-80 rows with no guaranteed sort position for the
    // freshly-cloned lead. Whether the exact-match locator finds it depends
    // on whether it lands within the page of rows actually rendered — this
    // is what caused the intermittent "fails once, passes on retry" flake,
    // not search-index lag. Navigate directly to the cloned lead by ID
    // instead and read its own detail page — deterministic, no list search.
    //
    // WHY clonedId is optional with a list-search fallback (2026-07-16):
    // a caller whose ID capture genuinely failed (e.g. a slow/odd POST
    // response) shouldn't hard-fail the whole test on that alone — fall
    // back to the same retry-based list search every other "exists in
    // list" assertion in this codebase already uses, accepting its
    // documented unreliability as a last resort rather than a primary path.
    if (clonedId) {
      logger.info(
        `Asserting cloned lead (ID: ${clonedId}) has "Copy" in lastName — original: ${originalLastName}`
      );
      await this.navigateTo(`${config.appUrl}/sales/leads/details/${clonedId}`);
      await this.waitForLeadDetailsPage();
      // WHY: Confirmed live (2026-07-06, Companies clone investigation) —
      // waitForLeadDetailsPage's GET-response wait resolves the instant the
      // network response is observed, not once React has re-rendered the DOM
      // with it. A one-shot body.innerText() read right after can race ahead
      // of the render. Use an auto-retrying assertion instead of a fixed sleep.
      // Main check: the clone's own detail page shows the original lead's last name. The " Copy" suffix is
      // observed only (KI-67, see cloneLead): without it the clone keeps the original last name.
      await expect(this.page.locator('body')).toContainText(originalLastName, { timeout: 15000 });
      const hasCopy = await expect(this.page.locator('body'))
        .toContainText(clonedLastName, { timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (hasCopy) {
        logger.success(`Cloned lead found with lastName: ${clonedLastName}`);
      } else {
        recordKnownIssue('KI-67', `cloned lead ${clonedId} was saved without " Copy" in its Last Name`);
      }
      return;
    }
    logger.warn('Cloned lead ID not available — falling back to list search');
    const found = await this.retryFindLead(clonedLastName);
    expect(found, `Cloned lead "${clonedLastName}" should exist in list`).toBeTruthy();
    logger.success(`Cloned lead found with lastName: ${clonedLastName}`);
  }

  // ──────────────────────────────────────────────────────────
  // Close Lead (Won / Closed stages)
  // ──────────────────────────────────────────────────────────

  async markLeadAsStage(stage: 'Won' | 'Closed Lost' | 'Closed Unqualified'): Promise<string> {
    logger.info(`Marking lead as: ${stage}`);
    // WHY the bounded reload-and-retry (root-caused 2026-07-22 from a real,
    // single full-suite flake — leads.spec.ts's Close Lead tests hit
    // "Timeout 10000ms exceeded waiting for ... dropdown-toggle-split to be
    // visible"). Measured the REAL baseline via live instrumentation (5
    // samples): the toggle normally becomes visible 0.8-2.6s after the lead
    // detail page's own navigation resolves — the existing 10s bound already
    // has 4-12x headroom under normal conditions, so this is NOT a case of
    // an arbitrarily tight timeout to blindly widen (that would just be a
    // guess dressed up as a fix). The one observed failure landed deep into
    // a multi-hour full-suite run, consistent with this codebase's already-
    // documented "QA/staging environment degrades over a long run" pattern —
    // a rare, transient render delay, not a missing structural dependency.
    // Retrying the wait once via a fresh reload targets exactly that
    // scenario without masking a genuinely broken button (which would still
    // fail after the retry) — same bounded-retry discipline as every other
    // fix this session, not a timeout bump.
    const closeLeadToggle = this.closeLeadToggleButton();
    try {
      await closeLeadToggle.waitFor({ state: 'visible', timeout: 10000 });
    } catch (error) {
      logger.warn(
        `Close Lead toggle not visible within 10s — reloading and retrying once: ${String(error)}`
      );
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await this.waitForLeadDetailsPage();
      await closeLeadToggle.waitFor({ state: 'visible', timeout: 10000 });
    }
    await closeLeadToggle.click();
    // B6: no pauses here: the menu item and then the popup are each waited for as elements below
    // WHY: Click the stage option from the dropdown
    const stageItem = this.closeLeadDropdownItem(stage);
    await stageItem.waitFor({ state: 'visible', timeout: 5000 });
    await stageItem.click();
    // WHY: All stages show a confirmation popup — for Closed stages select random reason
    let selectedReason = '';
    if (stage !== 'Won') {
      await this.closedReasonFirstRadio().waitFor({ state: 'visible', timeout: 5000 });
      // WHY: Get all reason radio buttons and select a random one
      const radios = this.page.locator('.modal.show .reasons-container input[type="radio"]');
      const count = await radios.count();
      const randomIndex = Math.floor(Math.random() * count);
      await radios.nth(randomIndex).click();
      // WHY: Get the label text of the selected reason for verification
      const reasonLabel = this.page
        .locator('.modal.show .reasons-container label')
        .nth(randomIndex);
      selectedReason = (await reasonLabel.textContent())?.trim() ?? '';
      logger.info(`Selected reason: ${selectedReason}`);
    }
    await this.stagePopupYesButton().waitFor({ state: 'visible', timeout: 5000 });
    // B6: the app's answer to Yes is POST /v1/leads/{id}/pipeline-stages/{stageId}/activate (200 in the traced
    // run, then the lead is refetched); fail by name if it is missing or not 2xx, then wait for the popup to close
    await this.saveAndAwait(() => this.stagePopupYesButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/leads\/\d+\/pipeline-stages\/\d+\/activate\/?$/,
      description: 'Lead stage change (POST /v1/leads/{id}/pipeline-stages/{stageId}/activate)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.modal.show'), 'The stage popup should close after Yes').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Lead marked as: ${stage} — reason: ${selectedReason}`);
    return selectedReason;
  }

  async assertLeadStageOnDetail(expectedStage: string): Promise<void> {
    logger.info(`Asserting lead stage on detail: ${expectedStage}`);
    // WHY: Won/Closed stages show as badge or stage name on detail page
    const stageBadge = this.page.locator(`text=${expectedStage}`).first();
    await stageBadge.waitFor({ state: 'visible', timeout: 10000 });
    logger.success(`Lead stage confirmed: ${expectedStage}`);
  }

  // ──────────────────────────────────────────────────────────
  // Convert Lead
  // ──────────────────────────────────────────────────────────

  async convertLeadToAll(dealName: string): Promise<void> {
    logger.info(`Converting lead to Deal+Contact+Company — deal name: ${dealName}`);
    await this.waitForTenantUsageLoaded();
    await this.clickEllipsisOption('Convert');
    // B6: the Convert dialog is rendered once its first entity checkbox is there
    await this.page.locator('#entity_deals').waitFor({ state: 'visible', timeout: 10000 });
    // B6 (leads full run 1, ui:1275): each ticked section renders its own details form after its layout loads
    // (contact fields about 0.75 s, company about 0.85 s after the tick). Ticking the next one or touching a
    // "Show auto-mapped fields" toggle before that left the Contact section without its form: the first toggle's
    // lookups reset it (radios unselected, toggle gone) and the third toggle never existed. The old 500 ms
    // pauses covered it; the real signal is the section's key field being visible.
    const sectionReady: Record<string, string> = {
      entity_deals: '[id="1_11_input_deal.details.name"]',
      entity_contacts: '[id="2_13_input_contact.details.lastName"]',
      entity_companies: '[id="3_11_input_company.details.name"]',
    };
    // WHY: Check Deal, Contact, Company checkboxes — unchecked by default
    for (const id of ['entity_deals', 'entity_contacts', 'entity_companies']) {
      const checkbox = this.page.locator(`#${id}`);
      const isChecked = await checkbox.isChecked().catch(() => false);
      if (!isChecked) {
        const label = this.page.locator(`label[for="${id}"]`).first();
        await label.click();
        // B6: the tick is applied (its section renders from it)
        await this.withSessionExpiryRecovery(() =>
          expect(checkbox, `Convert: "${id}" should be ticked`).toBeChecked({ timeout: config.timeouts.expect })
        );
      }
      // the section's form has rendered (whether it was just ticked or already on)
      await this.page.locator(sectionReady[id]).waitFor({ state: 'visible', timeout: config.timeouts.expect });
    }
    // WHY: Enable Show auto-mapped fields for all entities
    const autoMappedToggles = this.page.locator('#auto_mapped');
    const autoMappedCount = await autoMappedToggles.count();
    for (let i = 0; i < autoMappedCount; i++) {
      const toggle = autoMappedToggles.nth(i);
      const isChecked = await toggle.isChecked().catch(() => false);
      if (!isChecked) {
        await toggle.locator('xpath=parent::div').locator('label').click();
        await this.withSessionExpiryRecovery(() =>
          expect(toggle, 'Convert: "Show auto-mapped fields" should be on').toBeChecked({
            timeout: config.timeouts.expect,
          })
        );
      }
    }
    // WHY: Fill mandatory deal name
    await this.convertDealNameInput().waitFor({ state: 'visible', timeout: 10000 });
    await this.convertDealNameInput().fill(dealName);
    // WHY: Fill estimated value — required field for deal. Confirmed live
    // (2026-07-09) — the app now pre-populates this field with a server-
    // computed value and disables it once Deal auto-mapping is available
    // (class="... auto-mapped", value already set, e.g. "400000") — a QA-
    // environment/app-side change, not something this framework's Lead
    // field additions caused (git blame on this block predates that work,
    // and the pre-filled value never matches any Lead-side data this suite
    // controls). isVisible() alone doesn't reflect fillability — an element
    // can be visible and disabled at the same time — so check isEnabled()
    // too. When disabled, skip: the field already carries a valid non-empty
    // value, so the deal's own "required" validation is satisfied without
    // us touching it. Filling a disabled field previously caused
    // Playwright's actionability retry loop to hammer this locator for the
    // test's entire timeout (~800 retries over ~7-8 minutes).
    const estimatedValue = this.page.locator('[id="1_21_input_deal.details.estimatedValue"]');
    await estimatedValue.waitFor({ state: 'visible', timeout: 5000 }).catch(() => null);
    const estimatedValueVisible = await estimatedValue.isVisible().catch(() => false);
    const estimatedValueEnabled = estimatedValueVisible
      ? await estimatedValue.isEnabled().catch(() => false)
      : false;
    if (estimatedValueEnabled) {
      await estimatedValue.fill('100000');
      logger.debug('Estimated value filled: 100000');
    } else if (estimatedValueVisible) {
      const existingValue = await estimatedValue.inputValue().catch(() => '');
      logger.info(
        `Estimated value field is disabled (auto-populated by the app with "${existingValue}") — skipping fill`
      );
    }
    // WHY: Company name must be unique — auto-mapped name may already exist
    const companyNameInput = this.page.locator('[id="3_11_input_company.details.name"]');
    if (await companyNameInput.isVisible().catch(() => false)) {
      await companyNameInput.fill(`Company-${Date.now()}`);
      logger.debug('Company name made unique');
    }
    // WHY: Add a product row to the deal
    const addProductBtn = this.page.locator('span.add-new-product').first();
    if (await addProductBtn.isVisible().catch(() => false)) {
      await addProductBtn.scrollIntoViewIfNeeded();
      const allIndicators = this.page.locator('.look-up.col-3 .is-invalid__indicator');
      const indicatorsBefore = await allIndicators.count();
      await addProductBtn.click();
      // B6: the new row's control exists before `.last()` is used (else it would be the previous row's)
      await this.withSessionExpiryRecovery(() =>
        expect(allIndicators, 'Convert: the added product row should render').toHaveCount(indicatorsBefore + 1, {
          timeout: config.timeouts.expect,
        })
      );
      // WHY: Click last product dropdown indicator to open product options
      await allIndicators.last().waitFor({ state: 'visible', timeout: 10000 });
      await allIndicators.last().scrollIntoViewIfNeeded();
      await allIndicators.last().click({ force: true });
      // WHY: Wait for product options and select first one
      const productOptions = this.page.locator('.is-invalid__option');
      for (let i = 0; i < 6; i++) {
        try {
          await productOptions.first().waitFor({ state: 'visible', timeout: 3000 });
          break;
        } catch {
          await allIndicators.last().click({ force: true });
        }
      }
      const count = await productOptions.count();
      const randomIndex = Math.floor(Math.random() * count);
      await productOptions.nth(randomIndex).click();
      // B6: the pick is applied when the menu closes
      await this.page.locator('.is-invalid__menu').first().waitFor({ state: 'hidden', timeout: 5000 });
      logger.debug('Product added to convert deal');
      // WHY: Add part payment after product is added
      const addPaymentBtn = this.page.locator('button.btn-add-payment-full').first();
      if (await addPaymentBtn.isVisible().catch(() => false)) {
        await addPaymentBtn.scrollIntoViewIfNeeded();
        await addPaymentBtn.click();
        // WHY: Installments modal appears — fill 1 installment and confirm
        const installmentsModal = this.page.locator('.installments-modal');
        await installmentsModal.waitFor({ state: 'visible', timeout: 10000 });
        const installmentsInput = this.page.getByRole('spinbutton');
        await installmentsInput.click();
        await installmentsInput.fill('1');
        await this.page.getByRole('button', { name: 'Confirm' }).click();
        await installmentsModal.waitFor({ state: 'hidden', timeout: 10000 });
        // B6: the part-payments summary renders in the same update as the modal closing (baseline trace)
        await this.page.locator('.part-payments-summary').first().waitFor({ state: 'visible', timeout: 10000 });
        logger.debug('Part payment added with 1 installment');
      }
    }
    // WHY: Click Convert button to submit
    await this.convertButton().waitFor({ state: 'visible', timeout: 10000 });
    // B6: the app's answer to Convert is POST /v1/leads/{id}/convert (200 in the traced run). It used to be
    // clicked blind and followed by a 3 s pause, so a refused convert went unnoticed here. Now it fails by
    // name when the answer is missing or not 2xx; then the result dialog must appear.
    await this.saveAndAwait(() => this.convertButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/leads\/\d+\/convert\/?$/,
      description: 'Lead convert (POST /v1/leads/{id}/convert)',
    });
    // the app answers with a "Lead successfully converted" result dialog (screenshot: Deal / Contact / Company
    // cards and Done): that is the visible confirmation, not the dialog closing
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.page.getByText('Lead successfully converted'),
        'The "Lead successfully converted" dialog should appear after Convert'
      ).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(`Lead converted — deal: ${dealName}`);
  }

  async assertLeadConvertedBadge(): Promise<void> {
    logger.info('Asserting Lead Converted badge');
    await this.leadConvertedBadge().waitFor({ state: 'visible', timeout: 15000 });
    logger.success('Lead Converted badge confirmed');
  }

  // ──────────────────────────────────────────────────────────
  // Share Lead
  // ──────────────────────────────────────────────────────────

  // WHY: escapeRegExp() moved to BasePage (2026-07-16) — was duplicated
  // privately across Tasks/Companies/Contacts/Leads/Deals; now inherited.

  // B6 (owner decision 2026-11-17): one bounded pass, no retry loop. The missed "User" click (root-caused
  // 2026-07-22: a pick that did not register left shareToUserInput() unmounted and a raw fill() hung ~9 min) is
  // prevented by waiting (menu open, option visible and enabled, one click, then the control must show "User"),
  // and fails by name if it did not take. Same shape as CompaniesPage.openUserShareTypeSearch().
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

  async shareLead(restrictedUserName: string, permissions: string[] = []): Promise<void> {
    logger.info(`Sharing lead with: ${restrictedUserName}, permissions: ${permissions.join(',')}`);
    await this.clickEllipsisOption('Share');
    // WHY: Click the Share To type dropdown control (the modal control is waited for just below) — opens User/Team options
    const shareTypeControl = this.page
      .locator('.modal.show')
      .locator('.is-invalid__control')
      .first();
    await shareTypeControl.waitFor({ state: 'visible', timeout: 10000 });
    await this.openUserShareTypeSearch(shareTypeControl);
    // WHY: Search requires minimum 3 characters
    // Strategy: find first word with >= 3 chars, fallback to first 3 chars of full name
    const words = restrictedUserName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? restrictedUserName.trim().substring(0, 3);
    const searchTerm = validWord;
    logger.debug(`Share search term: "${searchTerm}" (from: "${restrictedUserName}")`);
    // WHY selectUserOptionWithRetry(), not a bare fill+wait (2026-07-30,
    // found via a real CI failure — see BasePage's own comment on this
    // method for the full evidence): retries the search up to 3x, giving a
    // genuinely-just-created user's search-index propagation a real chance
    // to catch up instead of failing fast on one 5s window.
    await this.selectUserOptionWithRetry(this.shareToUserInput(), searchTerm, restrictedUserName);
    // B6: the pick is applied when the user menu closes
    await this.page.locator('.is-invalid__menu').first().waitFor({ state: 'hidden', timeout: 5000 });
    // WHY: Enable specific permissions — use JS click on label sibling of input
    for (const permission of permissions) {
      const toggle = this.sharePermissionToggle(permission);
      const isChecked = await toggle.isChecked().catch(() => false);
      if (!isChecked) {
        // WHY: CSS sibling selector unreliable in Playwright — use JS to find and click label
        await this.page.evaluate((perm) => {
          const input = document.querySelector(`#inp_${perm}`) as HTMLElement;
          const label = input?.parentElement?.querySelector('label') as HTMLElement;
          label?.click();
        }, permission);
        await this.withSessionExpiryRecovery(() =>
          expect(toggle, `Share: permission "${permission}" should be on`).toBeChecked({
            timeout: config.timeouts.expect,
          })
        );
        logger.debug(`Permission ${permission} toggled`);
      }
    }
    await this.shareConfirmButton().waitFor({ state: 'visible', timeout: 5000 });
    // B6 (ADR 0017 save confirmation): the share's own answer, armed before the click. It used to end in
    // `.catch(() => null)`, so a missed or refused share carried on and broke the RBAC steps that follow;
    // now it fails by name when the answer is missing or not 2xx. Then the share dialog must close.
    const shareResponse = await this.saveAndAwait(() => this.shareConfirmButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/leads\/\d+\/share\/?$/,
      description: 'Lead share (POST /v1/leads/{id}/share)',
    });
    const sharedBody = (await shareResponse.json().catch(() => null)) as { id?: number } | null;
    reportCreatedRecord('share rule', sharedBody?.id);
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.modal.show'), 'The share dialog should close after Share').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Lead shared with: ${restrictedUserName}`);
  }

  // ──────────────────────────────────────────────────────────
  // Reassign Lead
  // ──────────────────────────────────────────────────────────

  async reassignLead(userDisplayName: string): Promise<void> {
    logger.info(`Reassigning lead to: ${userDisplayName}`);
    await this.clickEllipsisOption('Reassign');
    // WHY: Search requires minimum 3 characters (the dialog input is waited for just below)
    const words = userDisplayName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? userDisplayName.trim().substring(0, 3);
    logger.debug(`Reassign search term: "${validWord}" (from: "${userDisplayName}")`);
    await this.reassignUserInput().waitFor({ state: 'visible', timeout: 5000 });
    await this.reassignUserInput().fill(validWord);
    // B6: no pause: selectUserOptionWithRetry() below waits for the matching user option
    // WHY selectUserOptionWithRetry() — see shareLead()'s identical comment
    // for the full evidence (2026-07-30).
    await this.selectUserOptionWithRetry(this.reassignUserInput(), validWord, userDisplayName);
    // B6: the pick is applied when the user menu closes
    await this.page.locator('.is-invalid__menu').first().waitFor({ state: 'hidden', timeout: 5000 });
    await this.reassignConfirmButton().waitFor({ state: 'visible', timeout: 5000 });
    // B6 (ADR 0017 save confirmation): the owner change's own answer (PUT /v1/leads/{id}/owner), armed before
    // the click. It used to be awaited but its result ignored (`.catch(() => null)`), so a refused reassign
    // carried on; now it fails by name when missing or not 2xx. Then the dialog must close.
    await this.saveAndAwait(() => this.reassignConfirmButton().click(), {
      method: 'PUT',
      urlRe: /^\/v1\/leads\/\d+\/owner\/?$/,
      description: 'Lead reassign (PUT /v1/leads/{id}/owner)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.modal.show'), 'The reassign dialog should close after Reassign').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Lead reassigned to: ${userDisplayName}`);
  }

  async assertOwnerOnDetail(expectedOwner: string): Promise<void> {
    logger.info(`Asserting owner on detail: ${expectedOwner}`);
    // WHY: Owner is shown as text near top of detail page
    const ownerText = this.page.locator(`text=${expectedOwner}`).first();
    await ownerText.waitFor({ state: 'visible', timeout: 10000 });
    logger.success(`Owner confirmed: ${expectedOwner}`);
  }

  // ──────────────────────────────────────────────────────────
  // Detail Field Assertions
  // ──────────────────────────────────────────────────────────

  async assertDetailTabContent(tabId: string, expectedValues: string[]): Promise<void> {
    logger.info(`Asserting tab ${tabId} content`);
    // WHY: Click tab by ID, then check active pane text content
    await this.activateDetailTab(this.page.locator(`#${tabId}`), tabId);
    await expect(this.detailTabPane(), `Tab ${tabId} pane should be visible`).toBeVisible({ timeout: config.timeouts.expect });
    const paneText = ((await this.detailTabPane().textContent()) ?? '').toLowerCase();
    for (const value of expectedValues) {
      // WHY: Compare lowercase — detail page may display in different case
      expect(paneText).toContain(value.toLowerCase());
      logger.debug(`Tab ${tabId} contains: ${value}`);
    }
    logger.success(`Tab ${tabId} content verified`);
  }

  async assertValidationError(message: string): Promise<void> {
    logger.info(`Asserting validation error: ${message}`);
    const error = this.page
      .locator('.invalid-feedback, .help-text.error')
      .filter({ hasText: message })
      .first();
    await error.waitFor({ state: 'visible', timeout: 5000 });
    logger.success(`Validation error confirmed: ${message}`);
  }

  // WHY: full per-field verification against the Lead detail page's "Other
  // Details" tab — only used by the 3 dedicated custom-field tests (per
  // scope: every other Lead test only needs the fill-if-present behavior to
  // run without erroring, not a full value-by-value assertion here).
  // WHY: PART C — thin, module-owned wrapper around BasePage's generic
  // dedicated-test skip mechanism, same pattern as fillLeadCustomFields()/
  // assertLeadCustomFieldsOnDetail() above. Must be called AFTER the
  // relevant create/edit form is open and ONLY from the dedicated
  // custom-field tests — every other Lead test already tolerates absent
  // fields via the generic fill methods' own presence checks.
  //
  // WHY disableRequiredFieldsToggle() is called here too: confirmed live
  // (2026-07-15) — a custom field input does not exist in the DOM AT ALL
  // (count() === 0, not merely hidden) until the "Show Required & Important
  // Fields" toggle is switched off; count becomes 1 immediately after,
  // with no "Other Details" tab click needed for mere presence (that click
  // is a scroll-to convenience, confirmed live it doesn't hide/reveal
  // anything — firstName stays visible throughout). Calling it here is
  // safe and non-duplicative in effect: it's the same idempotent method
  // fillLeadForm()/fillEditForm() call themselves right after, and a
  // second call on an already-disabled toggle is a documented no-op.
  async skipIfCustomFieldsAbsent(): Promise<void> {
    await this.disableRequiredFieldsToggle();
    // WHY fail on QA: every Lead custom field is known to exist there (live layout, 2026-10-30), so a
    // missing one means a field was removed or renamed — a skip would report that as "passed". Other
    // environments do not have these fields yet, so there the whole test skips with a reason.
    if (config.env === 'qa') {
      const names = Object.values(LEAD_CUSTOM_FIELD_NAMES);
      const presence = await Promise.all(names.map((name) => this.isCustomFieldPresent(name)));
      const missing = names.filter((_, index) => !presence[index]);
      expect(missing, 'Lead custom fields missing from the QA create/edit form').toEqual([]);
      return;
    }
    await this.skipDedicatedCustomFieldTestIfAbsent(Object.values(LEAD_CUSTOM_FIELD_NAMES), 'Lead');
  }

  async assertLeadCustomFieldsOnDetail(data: LeadData): Promise<void> {
    logger.info('Asserting all 9 custom field values on lead detail page');
    const tab = this.otherDetailsDetailPageTab();
    // WHY: confirmed live (2026-07-08) — a 5s timeout here was too short for
    // the restricted user's detail page to finish rendering the tab bar,
    // causing this to silently skip ALL verification and report the calling
    // test as passed without having checked a single value. Direct DOM
    // inspection confirmed the tab genuinely exists for restricted user —
    // this was a render-timing gap, not a real absence. Uses
    // config.timeouts.navigation, the same generous, propagation-tolerant
    // window already established for cross-role detail-page reads elsewhere
    // (see assertRightPanelIconVisible's own comment for the precedent).
    //
    // WHY throw instead of skip-and-return: unlike the fill-path helpers
    // (which run from every generic Lead test across the codebase and must
    // tolerate genuinely not having these fields on Stage/Prod yet), this
    // method is called ONLY from the 3 dedicated custom-field tests, which
    // always run on an environment where these fields are confirmed to
    // exist. A silent skip here can never be "correct environment-safety
    // behavior" for this method's actual callers — it can only mean the
    // verification didn't happen, which must fail loudly, not report a
    // false pass.
    await expect(
      tab,
      '"Other Details" tab did not appear on the detail page — custom field verification cannot proceed'
    ).toBeVisible({ timeout: config.timeouts.navigation });
    await this.activateDetailTab(tab, 'Other Details');

    const cf = data.customFields;
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field'
    );
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text'
    );
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number'
    );
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field'
    );
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox ? 'Yes' : 'No',
      'Checkbox'
    );
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.date,
      this.formatCustomFieldDetailDate(cf.date),
      'Date'
    );
    await this.assertCustomFieldOnDetail(
      LEAD_CUSTOM_FIELD_NAMES.dateTimePicker,
      this.formatCustomFieldDetailDateTime(cf.dateTimePicker),
      'Date Time Picker'
    );
    if (cf.pickList) {
      await this.assertCustomFieldOnDetail(
        LEAD_CUSTOM_FIELD_NAMES.pickList,
        cf.pickList,
        'Pick List'
      );
    }
    if (cf.multiPickList.length > 0) {
      await this.assertMultiPicklistCustomFieldOnDetail(
        LEAD_CUSTOM_FIELD_NAMES.multiPickList,
        cf.multiPickList,
        'Multi Pick List'
      );
    }
    logger.success('All 9 custom field values verified on lead detail page');
  }

  // WHY: verifies the 4 standard fields (Salutation, Products or Services,
  // Currency, Budget) alongside the 9 custom fields — same scope rule as
  // assertLeadCustomFieldsOnDetail() above: only the 3 dedicated tests need
  // full value verification, every other Lead test just needs the
  // fill-if-present behavior to run without erroring.
  //
  // WHY Salutation is verified differently: confirmed live (2026-07-08) it
  // displays as a prefix in the page HEADER ("Mr. LastName(#id)"), not under
  // any tab — same mechanism already established for Contact
  // (ContactsPage.ts's own "Salutation appears in page header/name area"
  // comment). Verify via body-text-contains instead of a tab/container id.
  // WHY: `assertCreateOnlyFields` (added 2026-07-17) — Timezone, Country, and
  // the 5 Professional-section fields are filled ONLY by fillLeadForm()
  // (create), NOT by fillEditForm() (update). This is a deliberate,
  // pre-existing scope decision in fillEditForm() (see its own comment: it
  // fills firstName/lastName/Salutation/Requirement/custom-fields only, by
  // design — Timezone/Country/Professional were never added there, unlike
  // Contact's fillEditForm which DOES re-fill its Timezone/Company). So on
  // the update path, `data` (a fresh generateLeadData()) carries un-applied
  // factory-default values for these fields (e.g. country defaults to
  // "India") while the lead still shows its create-time values — asserting
  // them there would be comparing against values that were never written.
  // The update caller passes `false`; every create caller uses the default.
  // Salutation, Requirement, Products/Currency/Budget below ARE filled on
  // both paths (fillLeadSalutation/fillLeadRequirement run in both), so they
  // are always asserted regardless of this flag.
  // NOTE (flagged as a real finding, not silently fixed): the Lead-vs-Contact
  // edit-scope inconsistency above is worth a deliberate decision — either
  // extend fillEditForm() to also update these fields (fuller coverage, but a
  // riskier change to a heavily-used shared method), or accept them as
  // create-only. Left as create-only here as the lower-risk choice.
  async assertLeadStandardFieldsOnDetail(
    data: LeadData,
    assertCreateOnlyFields = true
  ): Promise<void> {
    logger.info(
      'Asserting Salutation, Products or Services, Currency, Budget, and Requirement on lead detail page' +
        (assertCreateOnlyFields ? ', plus Timezone, Country, and Professional fields' : '')
    );

    if (data.salutation) {
      await expect(
        this.page.locator('body'),
        `Expected Salutation "${data.salutation}" to appear on the lead detail page header, but it never appeared`
      ).toContainText(data.salutation, { timeout: config.timeouts.expect });
      logger.success(`Salutation verified on detail page: "${data.salutation}"`);
    }

    if (assertCreateOnlyFields) {
      // WHY: confirmed live (2026-07-17) via direct DOM inspection of a fresh
      // lead's detail page — Timezone renders in container id "timezone" on
      // the Communication tab (nav-tab0-tab), Country in "country" on the
      // Location tab (nav-tab1-tab). Container ids match the internal field
      // names directly, same convention as requirementCurrency/requirementBudget
      // below — not guessed, read straight off the live DOM.
      await this.activateDetailTab(this.page.locator('#nav-tab0-tab'), 'Communication');
      await this.assertFieldOnDetailByContainerId('timezone', data.timezone, 'Timezone');

      await this.activateDetailTab(this.page.locator('#nav-tab1-tab'), 'Location');
      await this.assertFieldOnDetailByContainerId('country', data.country, 'Country');

      // WHY: confirmed live (2026-07-17) — all 5 Professional-section fields
      // render in the Professional tab (nav-tab3-tab), container ids matching
      // their internal field names exactly. Company Annual Revenue renders as
      // a plain number with no currency formatting (confirmed: "8475910", not
      // "INR 84.7L" or similar) — String(data.companyAnnualRevenue) is correct
      // as-is, no special formatting needed.
      await this.activateDetailTab(this.page.locator('#nav-tab3-tab'), 'Professional');
      await this.assertFieldOnDetailByContainerId(
        'companyIndustry',
        data.companyIndustry,
        'Company Industry'
      );
      await this.assertFieldOnDetailByContainerId(
        'companyBusinessType',
        data.companyBusinessType,
        'Business Type'
      );
      await this.assertFieldOnDetailByContainerId(
        'companyEmployees',
        data.companyEmployees,
        'Company Employees'
      );
      await this.assertFieldOnDetailByContainerId(
        'companyAnnualRevenue',
        String(data.companyAnnualRevenue),
        'Company Annual Revenue'
      );
      await this.assertFieldOnDetailByContainerId(
        'companyWebsite',
        data.companyWebsite,
        'Company Website'
      );
    }

    const tab = this.requirementDetailPageTab();
    await expect(
      tab,
      '"Requirement" tab did not appear on the detail page — standard field verification cannot proceed'
    ).toBeVisible({ timeout: config.timeouts.navigation });
    await this.activateDetailTab(tab, 'Requirement');

    // WHY: confirmed live (2026-07-17) — container id "requirementName"
    // matches the field's internal name, same convention as the other
    // Requirement-section fields below.
    await this.assertFieldOnDetailByContainerId(
      'requirementName',
      data.requirement.requirementName,
      'Requirement'
    );

    const req = data.requirement;
    if (req.productsOrServices.length > 0) {
      await this.assertMultiValueFieldOnDetailByContainerId(
        'products',
        req.productsOrServices,
        'Products or Services'
      );
    }
    await this.assertFieldOnDetailByContainerId('requirementCurrency', req.currency, 'Currency');
    await this.assertFieldOnDetailByContainerId('requirementBudget', String(req.budget), 'Budget');

    logger.success(
      'Salutation, Timezone, Country, Professional fields, Products or Services, Currency, Budget, and Requirement verified on lead detail page'
    );
  }

  // ──────────────────────────────────────────────────────────
  // Right Panel Icon Actions
  // ──────────────────────────────────────────────────────────

  async clickRightPanelIcon(title: string): Promise<void> {
    logger.info(`Clicking right panel icon: ${title}`);
    const icon = this.rightPanelIcon(title);
    await icon.waitFor({ state: 'visible', timeout: 10000 });
    if (title !== 'Notes') {
      await icon.click();
      // the section the icon opens shows its title in a card header (same signal as
      // ContactsPage.assertDetailTabContent)
      await this.withSessionExpiryRecovery(() =>
        expect(
          this.page
            .locator('.card-header')
            .filter({ has: this.page.locator('h2').filter({ hasText: title }) })
            .first()
        ).toBeVisible({ timeout: config.timeouts.expect })
      );
      logger.success(`Right panel icon clicked: ${title}`);
      return;
    }
    // WHY the lead's name must be on screen first (root-caused 2026-11-02, leads.rbac:411 flaky on sandbox
    // staging; reproduced by delaying GET /v1/leads/{id} by 6 s): the Notes panel asks for the note list
    // the moment it opens, and builds that request from the lead the page has loaded. Opened before the
    // lead arrived, the request had no `targetEntityOwnerId`, the server answered 400 and the panel never
    // asked again. The header shows the lead's name only once the lead is loaded, so that is the ready
    // signal; nothing is reloaded or retried.
    await this.withSessionExpiryRecovery(() =>
      expect(this.leadHeaderName(), 'Lead header name (lead details loaded)').toHaveText(/\S/, {
        timeout: config.timeouts.navigation,
      })
    );
    const listResponse = this.page.waitForResponse(
      (res) => /\/notes\/relation\?/.test(res.url()) && res.request().method() === 'GET',
      { timeout: config.timeouts.expect }
    );
    await icon.click();
    const response = await listResponse;
    // A 400 here means the app refused the list although the lead had fully loaded: not worked around,
    // reported with the request so it can be raised as an app issue.
    if (!response.ok()) {
      throw new Error(
        `Notes panel list request failed after the lead details had loaded (possible app issue): ` +
          `${await this.describeMatchedResponse(response)} — ${response.url()}`
      );
    }
    logger.success(`Right panel icon clicked: ${title}`);
  }

  async assertRightPanelIconVisible(title: string): Promise<void> {
    logger.info(`Asserting right panel icon visible: ${title}`);
    // WHY: This is called right after an admin share grants the permission
    // controlling this icon — the write is on the admin's session, but this
    // read is on the restricted user's separate session, so it can lag behind
    // the share response by more than a few seconds under load. A short fixed
    // timeout here (previously 5000ms, on top of a flat pre-sleep in the test)
    // has no way to recover from that lag. Use the same generous, propagation-
    // tolerant window already used for cross-role reads elsewhere (e.g.
    // CallLogsPage.openCallLogsProductivitySection) instead of a short one —
    // Playwright's expect() already polls internally, so this only costs time
    // when the icon is genuinely slow to appear, not on the common fast path.
    const icon = this.rightPanelIcon(title);
    try {
      await this.withSessionExpiryRecovery(() =>
        expect(icon).toBeVisible({ timeout: config.timeouts.navigation })
      );
    } catch (error) {
      // WHY the reload-and-retry (confirmed CI flake 2026-07-22 —
      // leads.rbac.spec.ts:389/:448 both timed out here at 120000ms even
      // with the generous window above): the right panel's icon set reads
      // from a permissions snapshot fetched once when the page/component
      // mounts — a plain wait, however long, cannot help if that snapshot
      // was taken before the share propagated, since nothing re-fetches it
      // on its own. A reload forces a fresh mount and a fresh permissions
      // fetch, same bounded-retry discipline as LeadsPage.markLeadAsStage's
      // own reload-and-retry. Not blindly extending the timeout — the first
      // wait above already used the same generous window that timed out in
      // CI, so a longer wait alone would not have helped.
      logger.warn(
        `Right panel icon "${title}" not visible within ${config.timeouts.navigation}ms — ` +
          `reloading and retrying once: ${String(error)}`
      );
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await this.waitForLeadDetailsPage();
      await this.withSessionExpiryRecovery(() =>
        expect(icon).toBeVisible({ timeout: config.timeouts.navigation })
      );
    }
    logger.success(`Right panel icon visible: ${title}`);
  }

  async assertRightPanelIconNotVisible(title: string): Promise<void> {
    logger.info(`Asserting right panel icon NOT visible: ${title}`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.rightPanelIcon(title)).toBeHidden({ timeout: 5000 })
    );
    logger.success(`Right panel icon not visible: ${title}`);
  }
  // ──────────────────────────────────────────────────────────
  // Detail page: menus, pipeline attach, convert without entities
  // ──────────────────────────────────────────────────────────

  async getEllipsisOptions(): Promise<string[]> {
    await this.openEllipsisMenu();
    const items = this.page.locator('.dropdown-menu.show .dropdown-item');
    await expect(items.first()).toBeVisible({ timeout: config.timeouts.expect });
    return (await items.allTextContents()).map((text) => text.trim()).filter(Boolean);
  }

  async assertEllipsisOptionVisible(optionText: string): Promise<void> {
    logger.info(`Asserting ellipsis option visible: ${optionText}`);
    await this.openEllipsisMenu();
    await this.withSessionExpiryRecovery(() =>
      expect(this.ellipsisMenuItem(optionText)).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(`Ellipsis option visible: ${optionText}`);
  }

  async assertEllipsisOptions(expected: string[]): Promise<void> {
    logger.info(`Asserting ellipsis options equal: ${expected.join(', ')}`);
    const actual = await this.getEllipsisOptions();
    expect(actual, 'Ellipsis menu options').toEqual(expected);
    logger.success('Ellipsis options match');
  }

  // WHY a separate method from convertLeadToAll(): with no entity ticked the app asks for a
  // confirmation first ("You are about to convert a Lead without creating a
  // Deal/Contact/Company, please confirm") and only then sends POST /v1/leads/{id}/convert
  // with an empty body — confirmed live 2026-10-30.
  async convertLeadWithoutEntities(): Promise<void> {
    logger.info('Converting lead without creating a Deal/Contact/Company');
    await this.clickEllipsisOption('Convert');
    await this.convertButton().waitFor({ state: 'visible', timeout: 10000 });
    await this.click(this.convertButton(), 'convert button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.convertConfirmModal()).toContainText('without creating a Deal/Contact/Company', {
        timeout: config.timeouts.expect,
      })
    );
    const convertResponsePromise = this.armResponseWaitWithRecovery(
      (res) =>
        res.url().match(/\/v1\/leads\/\d+\/convert$/) !== null && res.request().method() === 'POST',
      'lead convert response',
      15000
    );
    // WHY a text filter, not getByRole: the confirm modal carries aria-hidden="true" while it is
    // shown (confirmed live), and role queries skip aria-hidden subtrees.
    await this.click(this.convertConfirmModal().locator('button').filter({ hasText: 'Yes, I confirm' }), 'confirm convert');
    const response = await convertResponsePromise;
    expect(response.status(), 'POST /v1/leads/{id}/convert should succeed').toBe(200);
    logger.success('Lead converted without entities');
  }

  async assertCloseLeadControlVisible(visible: boolean): Promise<void> {
    logger.info(`Asserting Close Lead control ${visible ? 'visible' : 'absent'}`);
    await this.withSessionExpiryRecovery(() =>
      visible
        ? expect(this.closeLeadToggleButton()).toBeVisible({ timeout: config.timeouts.expect })
        : expect(this.closeLeadToggleButton()).toHaveCount(0, { timeout: config.timeouts.expect })
    );
    logger.success(`Close Lead control ${visible ? 'visible' : 'absent'}`);
  }

  // ──────────────────────────────────────────────────────────
  // Create form: rejected saves, secondary e-mail
  // ──────────────────────────────────────────────────────────

  // WHY returns the response instead of throwing: callers that EXPECT a rejection need the
  // status and the body's error code/details to assert on; saveLead() is for the success path.
  async clickSaveAndCaptureCreateResponse(): Promise<{
    status: number;
    body: { code?: string; message?: string; errorDetails?: Array<{ field: string | null; message: string }> };
  }> {
    const createResponsePromise = this.armResponseWaitWithRecovery(
      // WHY the optional trailing slash: the app posts to /v1/leads/ (confirmed live 2026-10-30)
      (res) => res.url().match(/\/v1\/leads\/?(?:\?|$)/) !== null && res.request().method() === 'POST',
      'lead create response',
      config.timeouts.navigation
    );
    await this.waitForClickTargetUnobstructed(this.saveButton());
    await this.click(this.saveButton(), 'save button');
    const response = await createResponsePromise;
    return { status: response.status(), body: await response.json().catch(() => ({})) };
  }

  // WHY index: the form renders one "Add Email" row per click, `emails[0]` then `emails[1]`…
  async addEmail(index: number, value: string): Promise<void> {
    logger.info(`Adding e-mail #${index + 1}`);
    await this.click(this.addEmailButton(), 'add email button');
    const emailInput = this.page.locator(`input[name="emails[${index}].value"]`);
    await this.withSessionExpiryRecovery(() =>
      expect(emailInput).toBeVisible({ timeout: config.timeouts.expect })
    );
    await this.fill(emailInput, value, `email ${index + 1}`);
    logger.success(`E-mail #${index + 1} filled`);
  }

  // Staging 2026-12-08: a too short number (e.g. "123") is reported as "Enter valid phone number" under the number, inside its own
  // `.phone-number-container` (there is no `.form-group` around a phone row, and `fill()` of text does not trigger it: type the digits).
  async addPhoneAndAssertInlineError(value: string, expectedMessage: string): Promise<void> {
    logger.info(`Adding phone "${value}" to check its inline error`);
    await this.click(this.addPhoneButton(), 'add phone button');
    await this.withSessionExpiryRecovery(() => expect(this.phoneInput()).toBeVisible({ timeout: config.timeouts.expect }));
    await this.click(this.phoneInput(), 'phone input');
    await this.typeIntoFocusedField(value, 'phone number');
    await this.phoneInput().blur();
    const error = this.page.locator('.phone-number-container').filter({ has: this.phoneInput() }).locator('.invalid-feedback').filter({ hasText: expectedMessage });
    await this.withSessionExpiryRecovery(() =>
      expect(error.first(), `Expected inline error "${expectedMessage}" for the phone number`).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success(`Inline error for the phone number: "${expectedMessage}"`);
  }

  // WHY scoped to the field's own form-group: the form keeps every field's error on screen at
  // once, so a page-wide text match would be satisfied by an error belonging to another field.
  async assertFieldInlineError(fieldName: string, expectedMessage: string): Promise<void> {
    const field = this.page.locator(`input[name="${fieldName}"]`).first();
    await field.blur();
    const error = field
      .locator('xpath=ancestor::div[contains(@class,"form-group") or contains(@class,"email-row")][1]')
      .locator('.invalid-feedback, .help-text.error')
      .filter({ hasText: expectedMessage });
    await this.withSessionExpiryRecovery(() =>
      expect(error.first(), `Expected inline error "${expectedMessage}" for ${fieldName}`).toBeVisible({
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Inline error for ${fieldName}: "${expectedMessage}"`);
  }

  // WHY no response wait: with client-side validation errors on screen the app sends nothing,
  // so there is no create response to wait for (callers assert that no POST fired).
  async clickSaveExpectingClientValidation(): Promise<void> {
    await this.waitForClickTargetUnobstructed(this.saveButton());
    await this.click(this.saveButton(), 'save button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.saveButton()).toBeVisible({ timeout: config.timeouts.expect })
    );
  }

  async fillFormField(fieldName: string, value: string): Promise<void> {
    const field = this.page.locator(`input[name="${fieldName}"]`).first();
    await field.scrollIntoViewIfNeeded();
    await this.fill(field, value, fieldName);
  }

  // ──────────────────────────────────────────────────────────
  // List view: filter, page size, sort, selection, bulk actions, smart lists, view mode
  // ──────────────────────────────────────────────────────────

  async waitForListData(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.listDataRows().first()).toBeVisible({ timeout: config.timeouts.navigation })
    );
  }

  async getFirstListLeadId(): Promise<number> {
    const checkboxId = await this.listDataRows().first().locator('input[id^="check_"]').getAttribute('id');
    const match = checkboxId?.match(/^check_(\d+)$/);
    if (!match) throw new Error(`getFirstListLeadId: unexpected checkbox id "${checkboxId}"`);
    return Number(match[1]);
  }

  async getListRowCount(): Promise<number> {
    return this.listDataRows().count();
  }

  async getListTotalRecords(): Promise<number> {
    const text = (await this.listTotalRecords().innerText()).replace(/,/g, '');
    const match = text.match(/(\d+)\s+items?/);
    if (!match) throw new Error(`getListTotalRecords: unexpected total text "${text}"`);
    return Number(match[1]);
  }

  async getListFooterText(): Promise<string> {
    return (await this.listFooterRange().innerText()).trim();
  }

  async getListSortedByText(): Promise<string> {
    return (await this.listSortedBy().innerText()).trim();
  }

  async getAvailablePageSizes(): Promise<number[]> {
    const options = await this.openReactSelectAndWaitForOptions(this.pageSizeControl(), 'page size');
    const sizes = (await options.allTextContents()).map((text) => Number(text.trim()));
    await this.page.keyboard.press('Escape');
    return sizes;
  }

  async selectPageSize(size: number): Promise<void> {
    logger.info(`Selecting page size: ${size}`);
    await this.selectReactSelectOptionByName(this.pageSizeControl(), String(size), 'page size');
    await this.withSessionExpiryRecovery(() =>
      expect(this.pageSizeControl()).toContainText(String(size), { timeout: config.timeouts.expect })
    );
    logger.success(`Page size set to ${size}`);
  }

  async getListColumnValues(columnHeader: string): Promise<string[]> {
    // WHY first: the table is rebuilt after a sort or page-size change, and its header row is empty
    // while it reloads
    await this.waitForListData();
    // WHY by position: header cells and row cells are in the same order (cell 0 is the
    // selection checkbox in both), confirmed live on 18 columns.
    const headers = (await this.page.locator('.rt-thead .rt-th').allInnerTexts()).map((t) => t.trim());
    const headerIndex = headers.indexOf(columnHeader);
    if (headerIndex < 0) {
      throw new Error(`getListColumnValues: column "${columnHeader}" not shown (shown: ${headers.join(', ')})`);
    }
    const cells = this.listDataRows().locator(`.rt-td:nth-child(${headerIndex + 1})`);
    return (await cells.allTextContents()).map((text) => text.trim());
  }

  async sortListByColumn(columnHeader: string): Promise<void> {
    logger.info(`Sorting list by: ${columnHeader}`);
    const before = await this.getListSortedByText();
    await this.click(
      this.page.locator('.sort-header').filter({ hasText: columnHeader }).first(),
      `sort header ${columnHeader}`
    );
    await this.withSessionExpiryRecovery(() =>
      expect(this.listSortedBy()).not.toHaveText(before, { timeout: config.timeouts.expect })
    );
    logger.success(`Sorted: ${await this.getListSortedByText()}`);
  }

  // WHY apply() waits for the total to change away from the unfiltered value only when the
  // caller says so: the filtered total can legitimately equal the unfiltered one.
  async filterListBy(fieldLabel: string, value: string): Promise<void> {
    logger.info(`Filtering list: ${fieldLabel} contains "${value}"`);
    await this.click(this.filterButton(), 'filter button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.filterPanel()).toBeVisible({ timeout: config.timeouts.expect })
    );
    await this.click(this.filterFieldPicker(), 'filter field picker');
    const fieldOption = this.page
      .locator('.select__option')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(fieldLabel)}\\s*$`) })
      .first();
    await fieldOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(fieldOption, 'filter field option');
    await this.fill(this.filterPanel().getByPlaceholder('Enter value'), value, 'filter value');
    await this.click(this.filterPanel().getByText('Apply', { exact: true }), 'apply filter');
    await this.withSessionExpiryRecovery(() =>
      expect(this.filterPanel()).toBeHidden({ timeout: config.timeouts.expect })
    );
    await this.waitForLoaderToDisappear();
    logger.success(`Filter applied: ${fieldLabel} contains "${value}"`);
  }

  async selectLeadRow(leadId: number): Promise<void> {
    await this.click(this.rowCheckboxControl(leadId), 'row checkbox');
    await expect(this.page.locator(`#check_${leadId}`)).toBeChecked({ timeout: config.timeouts.expect });
  }

  async deselectLeadRow(leadId: number): Promise<void> {
    await this.click(this.rowCheckboxControl(leadId), 'row checkbox');
    await expect(this.page.locator(`#check_${leadId}`)).not.toBeChecked({ timeout: config.timeouts.expect });
  }

  async assertSelectedLeadCount(count: number): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.selectedLeadsBanner(count)).toBeVisible({ timeout: config.timeouts.expect })
    );
  }

  // WHY exact, in the bar's own order (QA 2026-12-08, admin and restricted user both): the bulk bar lists Email, Update, Whatsapp, Run Campaign,
  // Export, Delete. The old presence-only check passed without "Run Campaign" in its list, so a new or removed action went unnoticed;
  // this fails on any difference, like the row menu check.
  async assertBulkActions(expected: string[]): Promise<void> {
    await this.assertBulkBarExact(this.bulkActionBar(), expected, 'Bulk action bar buttons');
  }

  // WHY (sandbox 6f13e59): the bar was once read on a page that was not the Leads list. Read right before the bar assertion, a wrong page names
  // itself ("on /sales/deals/list, not Leads") instead of showing up as a missing "Run Campaign". Reads only: no wait, no retry, no recovery.
  async assertBarIsReadOnLeadsList(): Promise<void> {
    const { path, heading } = await this.describeCurrentPage();
    if (!path.startsWith('/sales/leads/list')) {
      throw new Error(`The bulk bar is about to be read on ${path} (heading "${heading}"), not on the Leads list`);
    }
    logger.info(`The bulk bar is read on ${path} (heading "${heading}")`);
  }

  async assertBulkBarHidden(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.bulkActionButton('Export')).toBeHidden({ timeout: config.timeouts.expect })
    );
  }

  // WHY the "I understand" acknowledgement is part of the method: the dialog's Update button
  // stays inert until it is ticked. The dialog also offers "Execute Workflows" / "Execute Score
  // Rules" switches — this method deliberately never touches them.
  async bulkUpdateTextField(fieldLabel: string, fieldInternalName: string, value: string): Promise<void> {
    logger.info(`Bulk updating ${fieldLabel}`);
    await this.click(this.bulkActionButton('Update'), 'bulk update');
    const dialog = this.page.locator('.modal.show');
    await expect(dialog).toContainText('Please select the fields that needs to be updated', {
      timeout: config.timeouts.expect,
    });
    await this.click(dialog.getByText('Choose', { exact: true }), 'bulk field chooser');
    await this.typeIntoFocusedField(fieldLabel, 'bulk field chooser');
    await this.click(this.reactSelectOpenOptions().filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(fieldLabel)}\\s*$`) }).first(), 'bulk field option');
    await this.fill(dialog.locator(`input[name="${fieldInternalName}"]`), value, fieldLabel);
    await this.click(dialog.locator('label').filter({ hasText: 'I understand' }).first(), 'bulk acknowledgement');
    const jobResponsePromise = this.armResponseWaitWithRecovery(
      (res) => res.url().match(/\/v1\/bulk-action-jobs$/) !== null && res.request().method() === 'POST',
      'bulk update job',
      15000
    );
    await this.click(dialog.locator('button').filter({ hasText: /^Update$/ }).first(), 'bulk update confirm');
    const response = await jobResponsePromise;
    expect(response.status(), 'POST /v1/bulk-action-jobs (update) should be accepted').toBe(201);
    logger.success(`Bulk update submitted for ${fieldLabel}`);
  }

  async bulkDeleteSelected(expectedCount: number): Promise<void> {
    logger.info(`Bulk deleting ${expectedCount} selected leads`);
    await this.click(this.bulkActionButton('Delete'), 'bulk delete');
    const dialog = this.page.locator('.modal.show');
    await expect(dialog).toContainText(`Are you sure you want to delete ${expectedCount} Lead`, {
      timeout: config.timeouts.expect,
    });
    const jobResponsePromise = this.armResponseWaitWithRecovery(
      (res) => res.url().match(/\/v1\/bulk-action-jobs$/) !== null && res.request().method() === 'POST',
      'bulk delete job',
      15000
    );
    await this.click(dialog.locator('button').filter({ hasText: /^\s*Delete\s*$/ }), 'bulk delete confirm');
    const response = await jobResponsePromise;
    expect(response.status(), 'POST /v1/bulk-action-jobs (delete) should be accepted').toBe(201);
    logger.success('Bulk delete submitted');
  }

  async openSmartListManager(): Promise<void> {
    await this.click(this.smartListCaret(), 'smart list caret');
    await this.withSessionExpiryRecovery(() =>
      expect(this.smartListModal()).toContainText('Manage Smart Lists', { timeout: config.timeouts.expect })
    );
  }

  // WHY every page: the dialog shows 10 lists per page ("12 items" → 2 pages), and "All leads" /
  // "All my leads" are on the second one. WHY it waits for a row: the title and "12 items" render
  // before the rows do.
  async getSmartListManagerText(): Promise<string> {
    // The rows are not table rows, so readiness is read from the text: the header line "Description"
    // is followed by the first list name once the rows have rendered
    const readRows = async (changedFrom?: string): Promise<string> => {
      let rows = '';
      await this.withSessionExpiryRecovery(() =>
        expect
          .poll(
            async () => {
              const text = await this.smartListModal().innerText();
              rows = text.split(/Description/i).slice(1).join(' ').trim();
              return rows.length > 0 && rows !== changedFrom;
            },
            { timeout: config.timeouts.expect, message: 'Smart list rows should render' }
          )
          .toBe(true)
      );
      return rows;
    };
    let rows = await readRows();
    let text = await this.smartListModal().innerText();
    const pageLinks = this.smartListModal().locator('ul.pagination a.page-link').filter({ hasText: /^\d+$/ });
    const pageCount = await pageLinks.count();
    for (let pageNumber = 2; pageNumber <= pageCount; pageNumber++) {
      await this.click(pageLinks.filter({ hasText: new RegExp(`^${pageNumber}$`) }), 'smart list page link');
      rows = await readRows(rows);
      text += `\n${await this.smartListModal().innerText()}`;
    }
    return text;
  }

  async closeSmartListManager(): Promise<void> {
    await this.click(this.smartListModal().locator('button.close'), 'close smart list dialog');
    await this.withSessionExpiryRecovery(() =>
      expect(this.smartListModal()).toBeHidden({ timeout: config.timeouts.expect })
    );
  }

  /**
   * Finds the lead in the list (fresh list + search, retried while the search index catches up), then checks its row menu and, with the
   * row ticked, the bulk bar. Both must hold exactly the given buttons, in order.
   */
  async assertRowMenuAndBulkBar(firstName: string, leadId: number, rowMenu: string[], bulkBar: string[]): Promise<void> {
    await this.retryFindLead(firstName);
    const row = this.listDataRows().filter({ has: this.page.locator(`#check_${leadId}`) });
    await this.withSessionExpiryRecovery(() => expect(row, `The list row of lead #${leadId}`).toBeVisible({ timeout: config.timeouts.expect }));
    await this.assertRowMenuExact(row, row.locator('.text-format-dd button.dropdown-toggle'), rowMenu, `Lead #${leadId} row`);
    await this.selectLeadRow(leadId);
    await this.assertBulkActions(bulkBar);
    await this.deselectLeadRow(leadId);
  }

  async getRowMenuOptions(leadId: number): Promise<string[]> {
    const row = this.listDataRows().filter({ has: this.page.locator(`#check_${leadId}`) });
    return this.readRowMenuItems(row, row.locator('.text-format-dd button.dropdown-toggle'), 'Lead row');
  }

  async openListViewMode(mode: 'List View' | 'Kanban View'): Promise<void> {
    logger.info(`Switching list view mode to: ${mode}`);
    await this.selectReactSelectOptionByName(this.viewModeControl(), mode, 'view mode');
    logger.success(`View mode: ${mode}`);
  }

  async getKanbanStageHeaders(): Promise<string[]> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.kanbanColumnHeaders().first()).toBeVisible({ timeout: config.timeouts.navigation })
    );
    return (await this.kanbanColumnHeaders().allTextContents()).map((text) => text.replace(/\s+/g, ' ').trim());
  }

  // WHY counts per column (not a card search): the board lazy-loads and is not ordered by recency,
  // so a specific card cannot be expected among the first few — a filter narrows the board and the
  // per-column counts then say which stage each matching lead is in.
  async getKanbanStageCounts(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const header of await this.getKanbanStageHeaders()) {
      const match = header.match(/^(.*?)\s*\((\d+)\)$/);
      if (!match) throw new Error(`getKanbanStageCounts: unexpected column header "${header}"`);
      counts[match[1].trim()] = Number(match[2]);
    }
    return counts;
  }

  // WHY not "inside the column": the cards are not children of the column elements in the DOM
  // (confirmed live), so which stage a card belongs to is read from the per-column counts instead
  // (getKanbanStageCounts) while the board is filtered down to the lead.
  async assertKanbanCardShown(leadId: number): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.kanban-board .kanban-card').filter({ hasText: `(#${leadId})` })).toHaveCount(1, {
        timeout: config.timeouts.navigation,
      })
    );
  }
  // ──────────────────────────────────────────────────────────
  // Right panel: notes, and readiness of the detail page
  // ──────────────────────────────────────────────────────────

  // WHY: the Convert dialog's Deal section reads the tenant's plan usage the moment Deal is ticked.
  // On a page opened by direct URL that usage arrives a few seconds AFTER the page is otherwise
  // ready, and ticking Deal first crashes the dialog ("Cannot read properties of null (reading
  // 'addons')", seen in a failing trace: GET /v1/tenants/usage answered 0.3 s after the Deal tick).
  // The resource timeline says whether the response has already arrived on this document.
  async waitForTenantUsageLoaded(): Promise<void> {
    await expect
      .poll(
        () =>
          this.page.evaluate(() =>
            performance.getEntriesByType('resource').some((entry) => entry.name.includes('/v1/tenants/usage'))
          ),
        { timeout: config.timeouts.navigation, message: 'Tenant usage should have loaded on the lead detail page' }
      )
      .toBe(true);
  }

  // QA 2026-12-07 (the notes redesign): the Notes card is a tab group over `article.note-item`; the lead's own notes are the first tab, "Leads".
  // Both methods use the shared BasePage helper (own tab selected, tabs enabled, no skeleton) instead of this page's own `.note.card` count.
  async getNoteCount(): Promise<number> {
    const { rows, waitForSettled } = this.notesPanel('Leads');
    await waitForSettled();
    return rows.count();
  }

  // WHY counts inside the Notes card on the lead's own tab: the note is proven saved by that list holding exactly one more note than before.
  async addNote(text: string): Promise<void> {
    logger.info('Adding a note from the lead detail panel');
    await this.addNoteInOpenPanel(text, 'Leads');
    const leadId = this.page.url().match(/\/leads\/details\/(\d+)/)?.[1];
    // a note has no id of its own here: report it against the lead it sits on
    reportCreatedRecord('note', leadId ? `on lead ${leadId}` : null, leadId ? `${config.appUrl}/sales/leads/details/${leadId}` : undefined);
    logger.success('Note added');
  }

  // ──────────────────────────────────────────────────────────
  // Create form: error summary and the duplicate "View Lead" link
  // ──────────────────────────────────────────────────────────

  // The summary at the bottom of the form shows ONE error at a time ("<Field label> <message>") with
  // its position among all errors, e.g. "(1/1)". Confirmed live for a duplicate e-mail and for a
  // too-long last name.
  async assertFormErrorSummary(expectedMessage: string, totalErrors = 1): Promise<void> {
    const summary = this.editModal().locator('.bottom-section .helptext-wrapper');
    await this.withSessionExpiryRecovery(async () => {
      await expect(summary.locator('p.help-text.error'), 'Form error summary text').toHaveText(expectedMessage, {
        timeout: config.timeouts.expect,
      });
      await expect(summary, 'Form error summary count').toContainText(`(1/${totalErrors})`, {
        timeout: config.timeouts.expect,
      });
    });
    logger.success(`Form summary: "${expectedMessage}" (1/${totalErrors})`);
  }

  private readonly viewLeadLink = (): Locator =>
    this.editModal().locator('a').filter({ hasText: 'View Lead' }).first();

  // The link under a duplicate-e-mail error opens the Leads list filtered to that e-mail, in a new tab
  async assertViewLeadLinkTargets(email: string): Promise<void> {
    const link = this.viewLeadLink();
    await expect(link).toBeVisible({ timeout: config.timeouts.expect });
    await expect(link).toHaveAttribute(
      'href',
      `/sales/leads/list?emails=equal&emails=${encodeURIComponent(email)}`
    );
    await expect(link).toHaveAttribute('target', '_blank');
  }

  // Opens the "View Lead" link and returns the ids of the leads that list shows (empty while the
  // search index has not caught up). The new tab is closed again.
  //
  // WHY the list's own search answer is awaited, not `#totalRecords` (staging 2026-12-09, leads.spec.ts:905 failed 6 of 6 on dev and on the
  // resilience branch): the tab shows `#totalRecords` with the placeholder "0 items" first and the rows 124-209 ms later, when its
  // `POST /v1/search/lead` answers (5 of 5 measurements). Reading the rows the moment the total appeared returned [] on every poll, which looked
  // like index lag; the API search had found the lead after 0 s and the real index delay is 0.6-1.1 s. Now: the answer decides. HTTP not OK = a named
  // failure; `totalElements` 0 = the index really has not caught up ([] and the caller polls on); otherwise the rows are waited for, then read.
  async getLeadIdsListedByViewLeadLink(): Promise<number[]> {
    const [listTab] = await Promise.all([
      this.page.context().waitForEvent('page', { timeout: config.timeouts.expect }),
      this.viewLeadLink().click(),
    ]);
    try {
      // armed at once: the tab's search goes out about a second after it opens
      const searchAnswered = listTab.waitForResponse((res) => res.request().method() === 'POST' && /\/v1\/search\/lead/.test(res.url()), {
        timeout: config.timeouts.navigation,
      });
      searchAnswered.catch(() => undefined);
      const answer = await searchAnswered;
      logger.info(`View Lead list request: POST ${new URL(answer.url()).pathname} -> HTTP ${answer.status()} body ${(answer.request().postData() ?? '').slice(0, 300)}`);
      if (!answer.ok()) throw new Error(`The View Lead list's search answered HTTP ${answer.status()}`);
      const { totalElements } = (await answer.json()) as { totalElements?: number };
      if (!totalElements) return [];
      const rows = listTab.locator('.rt-tr[role="row"] input[id^="check_"]:not(#check_all)');
      await expect(rows.first(), 'The View Lead list has rows once its search found leads').toBeAttached({ timeout: config.timeouts.expect });
      const checkboxIds = await rows.evaluateAll((inputs) => inputs.map((input) => input.id));
      return checkboxIds.map((id) => Number(id.replace('check_', '')));
    } finally {
      await listTab.close();
    }
  }

  // ──────────────────────────────────────────────────────────
  // Detail page: what a lead's access level shows
  // ──────────────────────────────────────────────────────────

  async assertEditButtonVisible(visible: boolean): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      visible
        ? expect(this.editIconButton()).toBeVisible({ timeout: config.timeouts.expect })
        : expect(this.editIconButton()).toHaveCount(0, { timeout: config.timeouts.expect })
    );
  }
}
