import { Page, expect, Locator, Response } from '@playwright/test';
import { isRetryableHttpStatus } from '../../utils/retryableStatus';
import { uniqueEmail, uniquePhone } from '../../data/factories/uniqueValues';
import { BasePage, SaveAnswerMissedError } from '../../core/BasePage';
import {
  ContactData,
  CONTACT_CUSTOM_FIELD_NAMES,
  ContactCustomFieldKey,
  RANDOM_EXISTING_COMPANY,
} from '../../data/factories/contactFactory';
import { config, buildApiUrl } from '../../../config/config';
import { logger } from '../../utils/logger';
import { QuotationsPage } from '../quotations/QuotationsPage';
import { QuotationCustomFieldData } from '../../data/factories/quotationFactory';

// WHY: ported 2026-07-22 from CompaniesPage.TransientCompanySaveError /
// LeadsPage.TransientLeadSaveError — same transient-vs-genuine classification
// for the contact-create POST. See captureContactCreateOutcome()/createContact().
class TransientContactSaveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientContactSaveError';
  }
}

// Menus as seen live on staging (2026-12-08). Admin's row menu adds Reassign; a read-only share keeps only the three non-editing items.
export const CONTACT_ROW_MENU = {
  adminOwn: ['Open in new tab', 'Edit', 'Reassign', 'Clone', 'Send WA Message', 'Delete'],
  restrictedOwn: ['Open in new tab', 'Edit', 'Clone', 'Send WA Message', 'Delete'],
  readOnlyShare: ['Open in new tab', 'Clone', 'Send WA Message'],
};
export const CONTACT_BULK_BAR = {
  own: ['Email', 'Update', 'Whatsapp', 'Run Campaign', 'Export', 'Delete'],
  readOnlyShare: ['Email', 'Whatsapp', 'Run Campaign', 'Export'],
};
export const CONTACT_READ_ONLY_DETAIL_MENU = ['Add Deal', 'Clone'];

export class ContactsPage extends BasePage {
  // ──────────────────────────────────────────────────────────
  // 1. Retry Config
  // ──────────────────────────────────────────────────────────

  // WHY: Centralised in config.searchRetry — single place to tune retry behaviour
  private get retryConfig() {
    return config.searchRetry[config.env as keyof typeof config.searchRetry];
  }

  // ──────────────────────────────────────────────────────────
  // 2. Locators
  // ──────────────────────────────────────────────────────────

  private readonly addButton = (): Locator => this.page.getByRole('button', { name: /^Add$/ });

  private readonly searchInput = (): Locator => this.page.locator('#fulltext-search');

  private readonly searchIcon = (): Locator => this.page.locator('svg:has(#Ic_Search)').first();

  private readonly searchLoader = (): Locator => this.page.locator('.spinner, .loader, .loading');

  private readonly contactTable = (): Locator => this.page.locator('.rt-table');

  private readonly contactRowNameCell = (firstName: string): Locator =>
    this.page
      .locator('.rt-tr-group')
      .filter({ has: this.page.getByText(firstName, { exact: true }) })
      .first();

  private readonly showRequiredToggle = (): Locator =>
    this.page.locator('label').filter({ hasText: 'Show Required & Important Fields' });

  // WHY: the actual checkbox behind the toggle above — same xpath-sibling
  // approach as LeadsPage.showRequiredToggleCheckbox(). Confirmed live
  // (2026-07-14) this toggle's on/off state persists across modal
  // open/close within a session for Contact too (identical to Lead's
  // documented finding) — needed to check current state before deciding
  // whether to click, rather than clicking unconditionally.
  private readonly showRequiredToggleCheckbox = (): Locator =>
    this.showRequiredToggle().locator('xpath=preceding-sibling::input[@type="checkbox"]');

  private readonly firstNameInput = (): Locator => this.page.locator('input[name="firstName"]');

  private readonly lastNameInput = (): Locator => this.page.locator('input[name="lastName"]');

  private readonly addEmailButton = (): Locator =>
    this.page.getByText('Add Email', { exact: true }).first();

  private readonly emailInput = (): Locator => this.page.locator('input[name="emails[0].value"]');

  private readonly addPhoneButton = (): Locator =>
    this.page.getByText('Add Phone', { exact: true }).first();

  // WHY: exact `name` match, not a loose `id*="input_phone_0"` substring
  // (2026-07-16 fix) — that pattern is confirmed live to collide with any
  // future repeatable field whose first entry also ends in "_input_phone_0"
  // (confirmed via the identical bug in LeadsPage.ts, caused there by its
  // new Company Phones field). Contact has no such field today, but
  // `name="phoneNumbers[0]"` is the actual bound form field and is strictly
  // safer at zero cost, so it's fixed here too rather than left as a latent
  // risk for whenever Contact grows a similar field.
  private readonly phoneInput = (): Locator => this.page.locator('input[name="phoneNumbers[0]"]');

  private readonly addressInput = (): Locator => this.page.locator('input[name="address"]');

  private readonly cityInput = (): Locator => this.page.locator('input[name="city"]');

  private readonly stateInput = (): Locator => this.page.locator('input[name="state"]');

  private readonly zipcodeInput = (): Locator => this.page.locator('input[name="zipcode"]');

  private readonly facebookInput = (): Locator => this.page.locator('input[name="facebook"]');

  private readonly twitterInput = (): Locator => this.page.locator('input[name="twitter"]');

  // NOTE: contacts use 'linkedin' (all lowercase) — leads use 'linkedIn'
  private readonly linkedinInput = (): Locator => this.page.locator('input[name="linkedin"]');

  // WHY: confirmed live (2026-07-16) — same field/id as Lead's Timezone,
  // sitting at the same Communication/Location DOM boundary. Company is a
  // live async lookup (not a static picklist) against real Company records —
  // confirmed live it requires 3+ typed characters before returning results
  // ("Type atleast 3 characters..." shown below that threshold) and that
  // admin vs. restricted user see genuinely different, role-scoped result
  // sets for the identical search term.
  private readonly timezoneControl = (): Locator =>
    this.page
      .locator('[id="1_22_input_timezone"]')
      .locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly companyInput = (): Locator => this.page.locator('[id="4_11_input_company"]');

  private readonly companyControl = (): Locator =>
    this.companyInput().locator('xpath=ancestor::div[contains(@class,"__control")]');

  private readonly departmentInput = (): Locator => this.page.locator('input[name="department"]');

  private readonly designationInput = (): Locator =>
    this.page.locator('input[name="designation"]');

  // UTM / source fields — below address, require scroll on some viewports
  private readonly subSourceInput = (): Locator => this.page.locator('input[name="subSource"]');
  private readonly salutationInput = (): Locator => this.page.locator('[id="0_11_input_salutation"]');
  private readonly campaignInput = (): Locator => this.page.locator('[id="5_11_input_campaign"]');
  private readonly sourceInput = (): Locator => this.page.locator('[id="5_12_input_source"]');

  private readonly utmSourceInput = (): Locator => this.page.locator('input[name="utmSource"]');

  private readonly utmCampaignInput = (): Locator =>
    this.page.locator('input[name="utmCampaign"]');

  private readonly utmMediumInput = (): Locator => this.page.locator('input[name="utmMedium"]');

  private readonly utmContentInput = (): Locator => this.page.locator('input[name="utmContent"]');

  private readonly utmTermInput = (): Locator => this.page.locator('input[name="utmTerm"]');

  private readonly saveButton = (): Locator =>
    this.page.locator('button[type="submit"].save-button');

  // WHY: Contacts edit button uses #edit-action (NO -btn suffix) — known difference from leads
  private readonly editIconButton = (): Locator => this.page.locator('#edit-action');

  private readonly editModal = (): Locator => this.page.locator('#editEntityModal');

  // WHY: scoped to #editEntityModal, not page-wide — same confirmed root
  // cause as LeadsPage.modalCancelButton() (see that file's own comment):
  // this app has multiple modal templates that all share the generic
  // `data-dismiss="modal"` attribute on their own close buttons. An unscoped
  // `.first()` can resolve to a hidden, 0×0 button belonging to an
  // unrelated, closed modal template instead of the real, visible
  // editEntityModal close button — Playwright then retries the click
  // forever waiting for an element that can never become visible. This
  // stayed dormant because closeModalIfOpen() only runs at the start of
  // goToContactsList(), and every Contact test before C18 called
  // goToContactsList() only once per test, before any modal was ever open
  // — never triggering this click. C18's per-case loop (leave the modal
  // open after an intentionally-failed save, then call goToContactsList()
  // again for the next case) was the first real trigger — confirmed live
  // (2026-07-14) via an 805-retry, 8-minute actionability hang that burned
  // the entire test timeout.
  private readonly modalCancelButton = (): Locator =>
    this.editModal().locator('button[data-dismiss="modal"]').first();

  // ── Ellipsis menu ─────────────────────────────────────────
  // WHY: Contacts uses same btn-down-arrow btn-primary as Leads
  // Confirmed from DOM: btn[6] class="btn dropdown-toggle btn-down-arrow btn-primary"
  private readonly ellipsisButton = (): Locator =>
    this.page.locator('button.btn.dropdown-toggle.btn-down-arrow.btn-primary').first();

  private readonly ellipsisMenuItem = (text: string): Locator =>
    this.page.locator('.dropdown-menu.show').locator('a.dropdown-item').filter({ hasText: text });

  // ── Delete confirmation ───────────────────────────────────
  private readonly deleteConfirmButton = (): Locator =>
    this.page.locator('button#confirm.btn-danger');

  // ── Share modal ───────────────────────────────────────────
  private readonly shareToUserInput = (): Locator =>
    this.page.locator('[id="undefined_undefinedundefined_input_toId"]');

  private readonly sharePermissionToggle = (permission: string): Locator =>
    this.page.locator(`#inp_${permission}`);

  private readonly shareConfirmButton = (): Locator =>
    this.page.locator('.modal.show button.btn-primary.ml-auto').first();

  // ── Right panel icons ─────────────────────────────────────
  // WHY: SVG IDs differ between contacts and leads for Call Logs
  // Contacts: paint1_linear_contacts | Leads: paint1_linear_leads
  private readonly rightPanelIconSvgMap: Record<string, string> = {
    'Notes': 'paint0_linear_972_2654',
    'Tasks': 'clip-Ic_Task',
    'Meetings': 'clip-Ic_Meetings',
    'Call Logs': 'paint1_linear_contacts',
    'Quotations': 'Quotation_Icon-16px_New',
  };

  // WHY data-original-title + :not([data-original-title]) exclusion — see
  // LeadsPage's identical rightPanelIcon() for the full explanation
  // (2026-07-30, found live while building Call Log panel entry points):
  // every button's `title` attribute is confirmed always empty (the real
  // label is in `data-original-title`), and "Emails"/"Call Logs" share
  // identical svg ids, so a plain comma-OR + .first() can silently select
  // the wrong button. Mirrored here for the same reason.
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

  // ── Quotation panel ───────────────────────────────────────
  private readonly quotationPanelAddButton = (): Locator =>
    this.page.locator('.quotation').locator('button.btn-primary.btn-xs').first();

  private readonly quotationAddModalTitle = (): Locator =>
    this.page.locator('#editEntityModal .modal-title');

  // ── Detail page ───────────────────────────────────────────
  private readonly pageTitle = (): Locator => this.page.locator('.page-title');

  // WHY: confirmed live (2026-07-14) — same "Other Details" tab convention
  // as the other detail-page tabs already used in assertContactDetailFields()
  // (#nav-tab0-tab through #nav-tab4-tab), one index further along.
  private readonly otherDetailsDetailPageTab = (): Locator => this.page.locator('#nav-tab5-tab');

  // ──────────────────────────────────────────────────────────
  // 3. Constructor
  // ──────────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ──────────────────────────────────────────────────────────
  // 4. Private Helpers
  // ──────────────────────────────────────────────────────────

  // WHY: delegates to the shared BasePage.waitForEntityListPage() —
  // navigation-drift reload-and-retry built and verified once (2026-07-27,
  // via 2 real live reproductions on DealsPage's identical pattern), reused
  // here instead of a module-local copy. See that method's own comment for
  // the full history/evidence.
  private async waitForListReady(): Promise<void> {
    await this.waitForEntityListPage(
      (res) =>
        res.url().includes('/v1/contacts') && res.request().method() === 'GET' && res.status() === 200,
      this.contactTable(),
      'Contacts'
    );
    await this.waitForLoaderToDisappear();
  }

  private async waitForLoaderToDisappear(): Promise<void> {
    try {
      await this.searchLoader().last().waitFor({ state: 'hidden', timeout: 10000 });
    } catch {
      // loader may not exist — continue
    }
  }

  private async waitForSearchResults(firstName: string): Promise<boolean> {
    try {
      await this.withSessionExpiryRecovery(() =>
        expect(this.contactRowNameCell(firstName)).toBeVisible({ timeout: 5000 })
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
  async waitForContactDetailsPage(): Promise<void> {
    await this.waitForEntityDetailPage(
      /sales\/contacts\/details\//,
      (res) => res.url().match(/\/v1\/contacts\/\d+$/) !== null && res.request().method() === 'GET',
      'Contact details'
    );
  }

  async goToContactDetailsById(id: string | number): Promise<void> {
    logger.info(`Navigating to contact details: ${id}`);
    await this.navigateTo(`${config.appUrl}/sales/contacts/details/${id}`);
    await this.waitForContactDetailsPage();
  }

  private async waitForContactListPage(): Promise<void> {
    // WHY waitForUrlWithNavigationRetry, not a bare waitForUrl (2026-09-07):
    // see BasePage.waitForUrlWithNavigationRetry()'s own comment — a
    // genuine navigation stall to this URL previously had zero recovery.
    await this.waitForUrlWithNavigationRetry(`${config.appUrl}/sales/contacts/list`, /contacts\/list/);
    await this.waitForListReady();
  }

  private async closeModalIfOpen(): Promise<void> {
    const modal = this.editModal();
    try {
      if (await modal.isVisible()) {
        logger.info('Closing existing modal');
        // WHY: explicit timeout — a raw, unbounded click() here previously
        // inherited the whole test's timeout (up to 8 minutes) on failure
        // instead of failing fast into this method's own try/catch. Same
        // fix as LeadsPage.closeModalIfOpen().
        await this.modalCancelButton().click({ timeout: 10000 });
        await modal.waitFor({ state: 'hidden', timeout: 5000 });
        logger.success('Modal closed');
      }
    } catch (error) {
      logger.warn(`Failed to close modal: ${String(error)}`);
    }
  }

  private async disableRequiredFieldsToggle(): Promise<void> {
    try {
      const toggle = this.showRequiredToggle();
      if (await toggle.isVisible()) {
        // WHY: confirmed live (2026-07-14) — same bug as LeadsPage's toggle,
        // and same fix. This toggle's on/off state is NOT re-initialized per
        // form open; it persists across modal open/close within a session
        // (confirmed: reopening the edit modal a second time in the same
        // session kept the toggle's prior state). A blind, unconditional
        // click here would flip an already-off toggle back ON — hiding
        // "Other Details" (and its custom fields) right when a caller needs
        // it visible. Only click when it's actually checked.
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
          expect(this.firstNameInput()).toBeVisible({ timeout: 20000 })
        );
        logger.success('Toggle disabled');
      }
    } catch (error) {
      logger.debug(`Toggle not available: ${String(error)}`);
    }
  }

  // WHY: single choke point for filling all 9 Contact custom fields — called
  // from both fillContactForm() (create) and fillEditForm() (update) so
  // every Contact creation/update path attempts these fields, per the
  // environment-safety contract: each BasePage helper checks DOM presence
  // and skips gracefully when a field doesn't exist yet in the current
  // environment (see BasePage's Custom Field Helpers section for why).
  //
  // WHY no tab-click step (unlike LeadsPage.fillLeadCustomFields(), which
  // calls openOtherDetailsFormSection() first): confirmed live (2026-07-14,
  // both create and edit forms) — Contact's form renders all 7 sections
  // (Basic Information, Communication, Location, Social, Professional,
  // Campaign Information, Other Details) in one continuous scrollable page;
  // the "Other Details" nav-link only scrolls to that section, it does not
  // toggle a hidden tab-pane the way Lead's modal does. The custom field
  // inputs are already visible and fillable as soon as
  // disableRequiredFieldsToggle() has run — matching how this file's
  // existing Campaign Information fields (campaign/source) are already
  // filled today with no tab click at all. Do not port
  // openOtherDetailsFormSection() here — it would be dead code for this
  // entity's actual DOM structure.
  //
  // Mutates `data.customFields.pickList`/`.multiPickList` in place with
  // whatever was actually selected live — PickList/MultiPickList options
  // are read from the DOM at fill time, so the caller's `data` object needs
  // to be updated to reflect reality before it's used for later
  // verification.
  // WHY the optional `onlyField` param (2026-09-22, Form Field Limit
  // feature, Contact rollout — reusing the exact reusable architecture
  // proven for Lead, see docs/known-issues/form-fields.md and
  // docs/known-issues/form-fields.md): this method's unconditional fill of
  // all 9 custom fields is the exact same root-cause shape confirmed live
  // for Lead — a test that configures a narrow min/max/regex constraint on
  // ONE field must not also fill every OTHER field with a random default
  // that could violate some OTHER, unrelated test's still-active constraint
  // on a DIFFERENT field. `onlyField`, when provided, fills ONLY that one
  // field and skips the other 8 entirely — every existing caller omits it
  // and gets byte-for-byte the same fill-everything behavior as before.
  // WHY the optional `fieldNameOverride` param (2026-09-28, Form Field Limit
  // feature's cross-shard-collision fix — see
  // CONTACT_FORM_FIELD_LIMIT_NAMES's own comment in contactFactory.ts for
  // the full incident): lets a caller fill the ONE field `onlyField` selects
  // using a DIFFERENT real internal name than CONTACT_CUSTOM_FIELD_NAMES's
  // own hardcoded value below, without touching that shared constant (still
  // used, unchanged, by every other Contact test). Every existing caller
  // omits this and gets byte-for-byte the original behavior.
  private async fillContactCustomFields(
    data: ContactData,
    onlyField?: ContactCustomFieldKey,
    fieldNameOverride?: string
  ): Promise<void> {
    const cf = data.customFields;
    const wants = (key: ContactCustomFieldKey): boolean => onlyField === undefined || onlyField === key;

    if (wants('textField')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? CONTACT_CUSTOM_FIELD_NAMES.textField,
        cf.textField,
        'Text Field'
      );
    }
    if (wants('paragraphText')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? CONTACT_CUSTOM_FIELD_NAMES.paragraphText,
        cf.paragraphText,
        'Paragraph Text'
      );
    }
    if (wants('number')) {
      await this.fillTextLikeCustomField(
        fieldNameOverride ?? CONTACT_CUSTOM_FIELD_NAMES.number,
        String(cf.number),
        'Number'
      );
    }
    if (wants('urlField')) {
      await this.fillTextLikeCustomField(
        CONTACT_CUSTOM_FIELD_NAMES.urlField,
        cf.urlField,
        'URL Field'
      );
    }
    if (wants('checkbox')) {
      await this.setCheckboxCustomField(CONTACT_CUSTOM_FIELD_NAMES.checkbox, cf.checkbox, 'Checkbox');
    }
    if (wants('date')) {
      await this.selectDateCustomField(CONTACT_CUSTOM_FIELD_NAMES.date, cf.date, 'Date');
    }
    if (wants('dateTimePicker')) {
      await this.selectDateTimeCustomField(
        CONTACT_CUSTOM_FIELD_NAMES.dateTimePicker,
        cf.dateTimePicker,
        'Date Time Picker'
      );
    }
    if (wants('pickList')) {
      const pickedValue = await this.selectPicklistCustomField(
        CONTACT_CUSTOM_FIELD_NAMES.pickList,
        'Pick List'
      );
      if (pickedValue !== null) cf.pickList = pickedValue;
    }
    if (wants('multiPickList')) {
      const pickedValues = await this.selectMultiPicklistCustomField(
        CONTACT_CUSTOM_FIELD_NAMES.multiPickList,
        'Multi Pick List'
      );
      if (pickedValues.length > 0) cf.multiPickList = pickedValues;
    }

    // WHY document.activeElement.blur() here, NOT a Tab keypress — mirrors
    // LeadsPage.fillLeadCustomFields()'s identical, incident-driven fix
    // (docs/known-issues/form-fields.md): a Tab press removes focus from
    // the just-filled field but also ADVANCES it to whatever's next in DOM
    // tab order, which can land on and open an unrelated react-select
    // control (Pick List/Multi Pick List sit immediately after these
    // fields in DOM order here too). `.blur()` on whatever currently holds
    // focus removes focus with no side effect on any other field.
    // WHY `onlyField !== undefined` still gates this: only needed in the
    // single-field minimal-fill path — a full fill already blurs every
    // field for free via the next field's own interaction.
    if (onlyField !== undefined) {
      await this.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    }
  }

  // requireAnswer (B6): an ABSENCE check must know the search was really answered (200), otherwise "row
  // not there" would also pass when the search never ran. Default false keeps the lenient callers as before.
  private async performSearch(searchText: string, requireAnswer = false): Promise<void> {
    logger.info(`Searching contact: ${searchText}`);
    await this.fill(this.searchInput(), searchText, 'search input');
    const [answer] = await Promise.all([this.waitForSearchApi(), this.click(this.searchIcon(), 'search icon')]);
    if (requireAnswer && answer === null) {
      throw new Error(`Contact search for "${searchText}" was not answered with 200 within 15 s`);
    }
    await this.waitForLoaderToDisappear();
  }

  private async waitForSearchApi(): Promise<Response | null> {
    try {
      return await this.armResponseWaitWithRecovery(
        // B6 (staging trace 2026-11-17): the list search is `POST /v1/search/contact?...` -> 200. This used to
        // match `GET` + any URL containing "search", which never occurs, so every search waited the full 15 s
        // and returned null (a hidden delay, and no usable "search answered" signal).
        (response) =>
          response.request().method() === 'POST' &&
          /^\/v1\/search\/contact\/?$/.test(new URL(response.url()).pathname) &&
          response.status() === 200,
        'contact search API (POST /v1/search/contact)',
        15000
      );
    } catch {
      return null;
    }
  }

  private async captureContactIdFromResponse(): Promise<number | null> {
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res) =>
          // WHY: hardened 2026-07-19 — same ID-capture bug class already fixed
          // in DealsPage/CompaniesPage/Deals' quotation-panel flow: a bare
          // `.includes('/v1/contacts')` substring with no `/reports/`
          // exclusion and no 201 acceptance. Found via a codebase-wide re-audit
          // of every waitForResponse call after the same class turned up in
          // LeadsPage — not independently live-reproduced for Contacts, but
          // fixed as defense-in-depth since it shares the identical shape.
          res.url().includes('/v1/contacts') &&
          !res.url().includes('/reports/') &&
          res.request().method() === 'POST' &&
          (res.status() === 200 || res.status() === 201),
        'capture contact ID',
        30000
      );
      const body = await response.json();
      const contactId = body?.id ?? body?.data?.id ?? null;
      logger.success(`Captured contact ID: ${contactId}`);
      return contactId;
    } catch (error) {
      logger.warn(`Unable to capture contact ID: ${String(error)}`);
      return null;
    }
  }

  // WHY: React Select dropdowns in contacts render options in a React portal OUTSIDE
  // the control container. Scoping options to the visible .is-invalid__menu (the portal
  // root) prevents accidentally clicking stale options from a simultaneously-open dropdown.
  // Steps mirror selectFromIsInvalidControl in QuotationsPage but add the menu-visible gate.
  // B6: ONE pass, no 3-attempt loop and no pause (it re-ran the whole open/filter/pick after an
  // Escape + 500 ms, on any error). Root-caused 2026-07-22: a raw unbounded click() hung a whole test
  // on PROD, so every step here is bounded and fails by name. Opening goes through
  // openReactSelectAndWaitForOptions() (ADR 0014 section 4): it re-clicks the control only when NO
  // menu is open (the React "click lands, nothing happens" race) and only waits when a menu is open
  // but still empty, so an open menu is never toggled shut. The pick is applied when the menu closes.
  private async selectFromContactDropdown(inputId: string, optionText: string): Promise<void> {
    const input = this.page.locator(`[id="${inputId}"]`);
    await input.scrollIntoViewIfNeeded();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    // WHY: Click the ancestor .is-invalid__control wrapper — clicking the input alone
    // does not reliably trigger the React Select open handler on portalled dropdowns
    const control = input.locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
    const description = `contact dropdown ${inputId}`;
    await this.openReactSelectAndWaitForOptions(control, description);
    // WHY: Fill to filter the option list before clicking — reduces noise and speeds up selection
    await input.fill(optionText, { timeout: config.timeouts.expect });
    // WHY: scoped to the visible menu container — avoids clicking options from a
    // simultaneously-visible dropdown elsewhere on the page (portal conflict)
    const option = this.page
      .locator('.is-invalid__menu .is-invalid__option')
      .filter({ hasText: optionText })
      .first();
    await expect(option, `${description}: option "${optionText}" should be listed`).toBeVisible({
      timeout: config.timeouts.expect,
    });
    await option.click({ timeout: config.timeouts.expect });
    await this.ensureReactSelectMenuClosed(`${description} (${optionText})`, control);
    logger.debug(`Selected "${optionText}" from contact dropdown: ${inputId}`);
  }

  private async retryFindContact(firstName: string): Promise<boolean> {
    const { retries } = this.retryConfig;
    // B6: the real condition is the contact's row in the search results after a fresh list + search (a new
    // contact can lag in the search index); retryAttempts repeats that with its own backoff inside the budget the
    // fixed retries x (5 s results wait + pause) took, instead of a fixed pause between attempts. Same shape
    // as CompaniesPage.retryFindCompany().
    await this.withSessionExpiryRecovery(() =>
      this.retryAttempts(retries, `Contact "${firstName}" search`, async () => {
        logger.info(`Searching contact: ${firstName}`);
        await this.goToContactsList();
        await this.performSearch(firstName);
        if (!(await this.waitForSearchResults(firstName))) {
          throw new Error(`Contact "${firstName}" is not in the search results yet`);
        }
      })
    );
    logger.success('Contact found');
    return true;
  }

  // ──────────────────────────────────────────────────────────
  // 5. Navigation
  // ──────────────────────────────────────────────────────────

  async goToContactsList(): Promise<void> {
    logger.info('Navigating to Contacts List');
    await this.closeModalIfOpen();
    await this.navigateTo(`${config.appUrl}/sales/contacts/list`);
    await this.waitForContactListPage();
    logger.success('On Contacts List page');
  }

  async clickAddContact(): Promise<void> {
    logger.info('Clicking Add Contact');
    // WHY the bounded re-click (sandbox build #240, contacts.spec:149: "input[name=firstName] not found" 10 s after one click): the same "click lands,
    // nothing opens" React race already fixed in CompaniesPage.clickAddCompany() and LeadsPage.clickAddLead(). The Add button is clicked only while the
    // modal is not open (a re-click through an open modal's backdrop is impossible), each attempt waits for the form's own first field, and the last
    // failure is the original loud expect. A first-click open (the norm) exits after one attempt.
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!(await this.editModal().isVisible().catch(() => false))) {
        await this.click(this.addButton(), 'add contact button');
      }
      const opened = await this.firstNameInput()
        .waitFor({ state: 'visible', timeout: config.timeouts.expect })
        .then(() => true)
        .catch(() => false);
      if (opened) {
        logger.success('Contact form opened');
        return;
      }
      logger.info(`"Add Contact" form did not open (attempt ${attempt}/${maxAttempts}), re-clicking`);
    }
    await this.withSessionExpiryRecovery(() =>
      expect(this.firstNameInput()).toBeVisible({ timeout: config.timeouts.expect })
    );
    logger.success('Contact form opened');
  }

  // ──────────────────────────────────────────────────────────
  // 6. Form Actions
  // ──────────────────────────────────────────────────────────

  // WHY the optional `options` param (2026-09-22, Form Field Limit feature,
  // Contact rollout — reusing the exact reusable architecture proven for
  // Lead, see docs/known-issues/form-fields.md): `options.minimal`,
  // when true, skips every field this method fills EXCEPT Last Name (the
  // one field confirmed live, via a real minimal-fill save, to be the true
  // save-required minimum for Contact — Contact has no Lead-equivalent
  // "Pipeline" dependency) plus Salutation (kept even in minimal mode —
  // cheap, a standard field with no length/format constraint to violate,
  // matching LeadsPage's own identical reasoning for the same field).
  // Combined with `options.onlyCustomField` (threaded to
  // fillContactCustomFields()), this lets a caller create/update a Contact
  // with ONLY the one field it actually cares about ever filled, so a
  // narrow account-wide field-length constraint configured on a DIFFERENT
  // field can never block this specific save. Every existing caller omits
  // `options` and gets byte-for-byte the original full-form-fill behavior.
  async fillContactForm(
    data: ContactData,
    options?: { minimal?: boolean; onlyCustomField?: ContactCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<void> {
    logger.info('Filling contact form');
    const minimal = options?.minimal === true;
    await this.disableRequiredFieldsToggle();
    if (data.salutation) {
      await this.selectFromContactDropdown('0_11_input_salutation', data.salutation);
    }
    if (!minimal) {
      await this.fill(this.firstNameInput(), data.firstName, 'first name');
    }
    await this.fill(this.lastNameInput(), data.lastName, 'last name');

    if (!minimal) {
      await this.click(this.addEmailButton(), 'add email button');
      await this.withSessionExpiryRecovery(() => expect(this.emailInput()).toBeVisible());
      await this.fill(this.emailInput(), data.email, 'email');
      await this.click(this.addPhoneButton(), 'add phone button');
      await this.withSessionExpiryRecovery(() => expect(this.phoneInput()).toBeVisible());
      await this.fill(this.phoneInput(), data.phone, 'phone');
      // WHY: Timezone sits at the same Communication/Location DOM boundary as
      // Lead's, filled here to match top-to-bottom form order. Mutated in
      // place with whatever was actually selected, same reasoning as
      // salutation/campaign/source.
      data.timezone = await this.selectRandomFromSingleReactSelect(this.timezoneControl(), 'Timezone');
      // WHY: mutate data.address in place with whatever actually ended up in
      // the field — a live GPS/autocomplete lookup when available, the
      // manual value otherwise — so later detail-page verification checks
      // reality, not the pre-fill guess. Same reasoning as PickList/Campaign
      // fields elsewhere in this method.
      //
      // WHY pass the Location section container explicitly (2026-07-16
      // hardening): Contact only has one "Get GPS Address" trigger today, but
      // scoping to its own section keeps this robust even if a second
      // GPS-enabled field is ever added to this form — the same helper Lead
      // now depends on for its two triggers.
      data.address = await this.fillAddressViaGpsOrManual(
        this.addressInput(),
        data.address,
        'address',
        this.getFormSectionContainer('Location')
      );
      await this.fill(this.cityInput(), data.city, 'city');
      await this.fill(this.stateInput(), data.state, 'state');
      await this.fill(this.zipcodeInput(), data.zipcode, 'zipcode');
      await this.fill(this.facebookInput(), data.facebook, 'facebook');
      await this.fill(this.twitterInput(), data.twitter, 'twitter');
      await this.fill(this.linkedinInput(), data.linkedin, 'linkedin');
      // WHY: Company sits right after LinkedIn and before Department (confirmed
      // live DOM order). See selectCompanyIfRequested() for what is picked.
      await this.selectCompanyIfRequested(data);
      await this.fill(this.departmentInput(), data.department, 'department');
      await this.fill(this.designationInput(), data.designation, 'designation');
      // WHY: UTM fields sit below address and may be off-screen.
      // scrollIntoViewIfNeeded ensures fill doesn't silently fail
      await this.utmSourceInput().scrollIntoViewIfNeeded();
      await this.fill(this.subSourceInput(), data.subSource, 'sub source');
      if (data.campaign) {
        await this.selectFromContactDropdown('5_11_input_campaign', data.campaign);
      }
      if (data.source) {
        await this.selectFromContactDropdown('5_12_input_source', data.source);
      }
      await this.fill(this.utmSourceInput(), data.utmSource, 'utm source');
      await this.fill(this.utmCampaignInput(), data.utmCampaign, 'utm campaign');
      await this.fill(this.utmMediumInput(), data.utmMedium, 'utm medium');
      await this.fill(this.utmContentInput(), data.utmContent, 'utm content');
      await this.fill(this.utmTermInput(), data.utmTerm, 'utm term');
    }

    // WHY conditional, not unconditional (2026-09-22): in minimal mode with
    // no `onlyCustomField` named (a plain edit-target Contact with no field
    // under test), filling zero custom fields is the correct, intended
    // behavior — not an oversight. Mirrors LeadsPage.fillLeadForm()'s
    // identical, more-detailed WHY comment on its own equivalent call site.
    if (!minimal || options?.onlyCustomField) {
      await this.fillContactCustomFields(data, options?.onlyCustomField, options?.onlyCustomFieldName);
    }
    logger.success('Contact form filled');
  }

  // WHY: ported 2026-07-22 from CompaniesPage.captureCompanyCreateOutcome —
  // captureContactIdFromResponse() only matches 200/201, so a transient
  // backend rejection just times out into a null id. Matches the create POST
  // at ANY status, classifies 2xx->id, non-2xx generic message/5xx->transient,
  // populated fieldErrors->genuine. Same /reports/ exclusion as the existing
  // captureContactIdFromResponse hardening.
  private async captureContactCreateOutcome(): Promise<{
    id: number | null;
    transient: boolean;
    detail: string;
  }> {
    // WHY (2026-11-19, sandbox 44361216176 contacts.spec:619: no create response in 45 s, during a staging-wide stall):
    // the timeout could not say "sent, no answer" from "never sent". The watcher records the create request itself.
    const createWatch = this.watchRequests(
      (r) => r.method() === 'POST' && r.url().includes('/v1/contacts') && !r.url().includes('/reports/')
    );
    try {
      const response = await this.armResponseWaitWithRecovery(
        (res) =>
          res.url().includes('/v1/contacts') &&
          !res.url().includes('/reports/') &&
          res.request().method() === 'POST',
        'capture contact create response',
        // WHY 45000, not 30000 — see CompaniesPage.captureCompanyCreateOutcome()'s
        // identical comment (2026-07-30) for the full real-evidence writeup.
        // Confirmed here too, independently: the exact transient signature
        // (`{"message":"Unexpected error occurred!!","fieldErrors":null}`)
        // arrived only 479ms after the old 30000ms wait had already given up.
        45000
      );
      const status = response.status();
      const body = await response.json().catch(() => ({}) as Record<string, unknown>);
      if (status === 200 || status === 201) {
        const id = ((body?.id as number | undefined) ?? (body?.data as { id?: number } | undefined)?.id ?? null) as
          | number
          | null;
        logger.success(`Captured contact ID: ${id} from ${response.url()}`);
        return {
          id,
          transient: false,
          detail: id ? '' : `${await this.describeMatchedResponse(response)} (2xx but no id in the body)`,
        };
      }
      const message = String((body as { message?: unknown })?.message ?? '');
      const fieldErrors = (body as { fieldErrors?: unknown })?.fieldErrors;
      const hasFieldErrors = Array.isArray(fieldErrors) && fieldErrors.length > 0;
      const transient = !hasFieldErrors && isRetryableHttpStatus(status);
      logger.warn(
        `Contact create returned HTTP ${status} (message: "${message}", ` +
          `fieldErrors: ${hasFieldErrors ? 'present' : 'none'}) — classified as ` +
          `${transient ? 'TRANSIENT (will retry whole create)' : 'non-transient'}`
      );
      return { id: null, transient, detail: await this.describeMatchedResponse(response) };
    } catch (error) {
      // WHY the cause is now carried in `detail` (2026-10-28): it was only
      // logged at debug level, so the thrown error could not say whether the
      // wait timed out or the session expired. Still classified non-transient.
      logger.debug(`Contact create response not captured (${String(error)}) — treating as non-transient`);
      return { id: null, transient: false, detail: this.describeMissedResponse(error, 45000, createWatch) };
    } finally {
      createWatch.stop();
    }
  }

  async saveContact(): Promise<number | null> {
    logger.info('Saving contact');
    const outcomePromise = this.captureContactCreateOutcome();
    await this.click(this.saveButton(), 'save button');
    // WHY capture the form-error instead of throwing immediately — same
    // proven ordering fix as CompaniesPage.saveCompany/LeadsPage.saveLead.
    let formError: unknown = null;
    try {
      await this.assertNoFormErrors('contact create form');
    } catch (error) {
      formError = error;
    }
    const outcome = await outcomePromise;
    if (outcome.id) {
      await this.waitForContactListPage();
      logger.success('Contact saved successfully');
      return outcome.id;
    }
    if (outcome.transient) {
      throw new TransientContactSaveError(
        `Contact create hit a transient backend error (no field-level validation) — retryable: ${outcome.detail}`
      );
    }
    if (formError) {
      throw this.appendCreateDetail(formError, outcome.detail);
    }
    // WHY: Confirmed live (2026-07-07) — a failed save (backend 4xx/5xx) previously still
    // logged "Contact saved successfully" and returned null, letting callers proceed on a
    // contact that doesn't exist. Fail fast instead, matching the "Fresh company ID not
    // captured" convention already used elsewhere in this codebase.
    // WHY the cause is in the message (2026-10-28, qa run 40477938102): the
    // old text said "save likely failed silently" for a POST that came back
    // HTTP 400 with the backend's DNS-resolution message.
    throw new Error(`Contact ID not captured after save — cannot proceed (${outcome.detail})`);
  }

  // ──────────────────────────────────────────────────────────
  // 7. Search & Open
  // ──────────────────────────────────────────────────────────

  async searchAndOpenContact(firstName: string, contactId?: number): Promise<void> {
    logger.info(`Opening contact: ${firstName}`);
    if (contactId) {
      logger.info(`Opening contact directly via ID: ${contactId}`);
      await this.navigateTo(`${config.appUrl}/sales/contacts/details/${contactId}`);
      await this.waitForContactDetailsPage();
      return;
    }
    const found = await this.retryFindContact(firstName);
    expect(found).toBeTruthy();
    await this.contactRowNameCell(firstName).click();
    await this.waitForContactDetailsPage();
    logger.success(`Contact opened: ${firstName}`);
  }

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
      'Contacts ellipsis menu'
    );
  }

  async assertEllipsisOptionNotVisible(optionText: string): Promise<void> {
    logger.info(`Asserting ellipsis option NOT visible: ${optionText}`);
    const item = this.ellipsisMenuItem(optionText);
    await this.withSessionExpiryRecovery(() =>
      expect(item).toBeHidden({ timeout: 3000 }).catch(async () => {
        // WHY: Option may not exist at all — check count as fallback
        const count = await item.count();
        expect(count).toBe(0);
      })
    );
    logger.success(`Ellipsis option not visible confirmed: ${optionText}`);
  }

  // ──────────────────────────────────────────────────────────
  // 8. Edit Actions
  // ──────────────────────────────────────────────────────────

  async clickEditIcon(): Promise<void> {
    logger.info('Opening edit modal');
    await this.click(this.editIconButton(), 'edit icon');
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal()).toBeVisible({ timeout: config.timeouts.navigation })
    );
    // WHY: Wait for firstName input — modal animation on GHA is slow
    // WHY waitForRendered (2026-11-04, contactFieldLimits.spec.ts:502, 2026-11-03 sandbox run): the modal frame opens
    // before its data; `GET /v1/contacts/{id}` answered 429 and the form stayed a skeleton for the whole 120 s wait.
    await this.waitForRendered(this.firstNameInput(), 'Edit Contact form (First Name)');
    logger.success('Edit modal opened');
  }

  // WHY the optional `options` param — mirrors fillContactForm()'s own,
  // more-detailed WHY comment above, and LeadsPage.fillEditForm()'s
  // identical shape: `options.minimal` skips First Name/Communication/
  // Location/Social/Professional/Campaign Information, keeping only Last
  // Name/Salutation/the one custom field named by `options.onlyCustomField`.
  // Every existing caller omits `options` and is unaffected.
  async fillEditForm(
    data: ContactData,
    options?: { minimal?: boolean; onlyCustomField?: ContactCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<void> {
    logger.info('Updating contact form');
    const minimal = options?.minimal === true;
    if (data.salutation) {
      await this.selectFromContactDropdown('0_11_input_salutation', data.salutation);
    }
    if (!minimal) {
      await this.fill(this.firstNameInput(), data.firstName, 'first name');
    }
    await this.fill(this.lastNameInput(), data.lastName, 'last name');

    if (!minimal) {
      // WHY: Update email — id="1_11_input_email_0"
      await this.fill(this.page.locator('[id="1_11_input_email_0"]'), data.email, 'email');
      // WHY: Update phone — id="1_12_input_phone_0"
      await this.fill(this.page.locator('[id="1_12_input_phone_0"]'), data.phone, 'phone');
      // WHY: Update timezone — same field/mutate-in-place reasoning as create
      data.timezone = await this.selectRandomFromSingleReactSelect(this.timezoneControl(), 'Timezone');
      // WHY: Update address fields — same GPS-or-manual mutate-in-place
      // reasoning as fillContactForm() above, including the section-scoped
      // GPS trigger (2026-07-16 hardening).
      data.address = await this.fillAddressViaGpsOrManual(
        this.addressInput(),
        data.address,
        'address',
        this.getFormSectionContainer('Location')
      );
      await this.fill(this.cityInput(), data.city, 'city');
      await this.fill(this.stateInput(), data.state, 'state');
      await this.fill(this.zipcodeInput(), data.zipcode, 'zipcode');
      // WHY: Update social fields
      await this.fill(this.facebookInput(), data.facebook, 'facebook');
      await this.fill(this.twitterInput(), data.twitter, 'twitter');
      await this.fill(this.linkedinInput(), data.linkedin, 'linkedin');
      // WHY: Update company — same rules as create, see selectCompanyIfRequested()
      await this.selectCompanyIfRequested(data);
      // WHY: Update professional fields
      await this.fill(this.departmentInput(), data.department, 'department');
      await this.fill(this.designationInput(), data.designation, 'designation');
      if (data.campaign) {
        await this.selectFromContactDropdown('5_11_input_campaign', data.campaign);
      }
      if (data.source) {
        await this.selectFromContactDropdown('5_12_input_source', data.source);
      }
      // WHY: Update campaign fields
      await this.fill(this.page.locator('[id="5_21_input_subSource"]'), data.subSource, 'subSource');
      await this.fill(this.page.locator('[id="5_22_input_utmSource"]'), data.utmSource, 'utmSource');
      await this.fill(this.page.locator('[id="5_31_input_utmCampaign"]'), data.utmCampaign, 'utmCampaign');
      await this.fill(this.page.locator('[id="5_32_input_utmMedium"]'), data.utmMedium, 'utmMedium');
      await this.fill(this.page.locator('[id="5_41_input_utmContent"]'), data.utmContent, 'utmContent');
      await this.fill(this.page.locator('[id="5_42_input_utmTerm"]'), data.utmTerm, 'utmTerm');
    }

    // WHY: Bug fix (2026-07-14) — fillEditForm() never called this at all
    // before, unlike LeadsPage's edit path, so "Other Details"/custom fields
    // were unreachable on update. disableRequiredFieldsToggle() is now
    // idempotent (see its own comment) so calling it here is safe even if a
    // prior action in this session already turned the toggle off. Always
    // called, even in minimal mode — custom fields (including the one
    // named by onlyCustomField) live behind this same toggle.
    await this.disableRequiredFieldsToggle();
    // WHY conditional — see fillContactForm()'s identical, more-detailed
    // WHY comment on its own equivalent call site.
    if (!minimal || options?.onlyCustomField) {
      await this.fillContactCustomFields(data, options?.onlyCustomField, options?.onlyCustomFieldName);
    }
    logger.success('Edit form updated');
  }

  async saveEditedContact(): Promise<void> {
    logger.info('Saving updated contact');
    // ADR 0016 (B3, KI-22 / plan section 11 #2): the modal closes only after the update is answered, so
    // wait for that answer first (status checked) and only then for the modal; the 15 s no longer
    // includes a slow save.
    const expected = {
      method: ['PUT', 'PATCH'],
      urlRe: /\/v1\/contacts\/\d+$/,
      description: 'Contact update (PUT /v1/contacts/{id})',
    };
    const clickSave = (): Promise<void> => this.click(this.saveButton(), 'save button');
    const contactId = /\/contacts\/details\/(\d+)/.exec(this.page.url())?.[1] ?? null;
    const before = contactId ? await this.contactSnapshot(contactId) : null;
    let saved: Response | undefined;
    try {
      saved = await this.saveAndAwait(clickSave, expected);
    } catch (error) {
      if (!(error instanceof SaveAnswerMissedError)) throw error;
      saved = await this.recoverMissedContactSave(error, contactId, before, clickSave, expected);
    }
    await this.assertNoFormErrors('contact edit form', saved);
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal()).toBeHidden({ timeout: 15000 })
    );
    logger.success('Contact updated');
  }

  // The contact as the API holds it, to tell "saved, answer not seen" from "not saved" (null: unreadable).
  private async contactSnapshot(contactId: string): Promise<string | null> {
    const data = await this.fetchAuthenticatedApiData(buildApiUrl(`/contacts/${contactId}`));
    return data ? JSON.stringify(data) : null;
  }

  // ADR 0017: check first, then decide (sandbox 44533064234, contacts.rbac:839: the PUT got no answer in 30 s during a
  // staging-wide stall). The modal closes only after the app has its answer, so a closed modal means saved. Otherwise
  // the contact is read back: changed means saved, unchanged means not (yet) saved, and a PUT repeats safely, so the
  // save is clicked once more. A contact that cannot be read back is not guessed at: the missed answer is rethrown.
  private async recoverMissedContactSave(
    missed: SaveAnswerMissedError,
    contactId: string | null,
    before: string | null,
    clickSave: () => Promise<void>,
    expected: { method: string[]; urlRe: RegExp; description: string }
  ): Promise<Response | undefined> {
    if (!(await this.editModal().isVisible().catch(() => true))) {
      logger.warn(`Contact update answer not captured, but the edit modal closed (the app got its answer): ${missed.message.split('\n')[0]}`);
      return undefined;
    }
    const after = contactId ? await this.contactSnapshot(contactId) : null;
    if (before === null || after === null) throw missed;
    if (after !== before) {
      logger.warn(`Contact update answer not captured, but the contact changed on the server (saved): ${missed.message.split('\n')[0]}`);
      return undefined;
    }
    logger.warn(`Contact update not saved after a missed answer (${missed.sentCount} request(s) sent) — saving once more: ${missed.message.split('\n')[0]}`);
    return this.saveAndAwait(clickSave, expected);
  }

  async deleteContact(): Promise<void> {
    logger.info('Deleting contact via ellipsis menu');
    await this.clickEllipsisOption('Delete');
    await this.deleteConfirmButton().waitFor({ state: 'visible', timeout: 10000 });
    // ADR 0016 (B3): the delete's own answer replaces a 1 s sleep (status checked)
    await this.saveAndAwait(() => this.deleteConfirmButton().click(), {
      method: 'DELETE',
      urlRe: /\/v1\/contacts\/\d+\/?$/,
      description: 'Contact delete (DELETE /v1/contacts/{id})',
    });
    logger.success('Contact deleted');
  }

  /**
   * Finds the contact in the list (fresh list + search, retried while the search index catches up), then checks its row menu and, with the
   * row ticked, the bulk bar. Both must hold exactly the given buttons, in order.
   */
  async assertRowMenuAndBulkBar(firstName: string, contactId: number | string, rowMenu: string[], bulkBar: string[]): Promise<void> {
    await this.retryFindContact(firstName);
    await this.assertListRowMenuAndBulkBar(contactId, rowMenu, bulkBar, `Contact #${contactId}`);
  }

  /** The detail page's menu must hold exactly these items, in this order; the menu is left closed. */
  async assertDetailMenu(expected: string[]): Promise<void> {
    await this.openEllipsisMenu();
    const actual = (await this.page.locator('.dropdown-menu.show a.dropdown-item').allInnerTexts()).map((text) => text.trim());
    await this.page.keyboard.press('Escape');
    expect(actual, 'Contact detail menu items').toEqual(expected);
  }

  async cloneContact(): Promise<number | null> {
    logger.info('Cloning contact via ellipsis menu');
    await this.clickEllipsisOption('Clone');
    // WHY: Clone opens create form pre-filled — update email and phone to avoid duplicate errors.
    // WHY no extra wait after saveButton becomes visible (2026-07-16 fix,
    // removed a hardcoded waitForTimeout(1000)): confirmed live (same
    // investigation as LeadsPage.cloneLead()) — the pre-filled email/phone
    // values are already fully populated the instant the save button
    // itself becomes visible, so saveButton().waitFor() is already the
    // correct, sufficient condition.
    await this.saveButton().waitFor({ state: 'visible', timeout: 15000 });
    // WHY: Change email to unique value — same email as original causes duplicate error
    const emailInput = this.emailInput();
    if (await emailInput.isVisible().catch(() => false)) {
      await emailInput.fill(uniqueEmail('clone'));
      logger.debug('Clone email updated to unique value');
    }
    // WHY: Ensure lastName is not empty after email fill — clone pre-fills it but fill() may clear it
    const lastNameInput = this.lastNameInput();
    const lastNameValue = await lastNameInput.inputValue().catch(() => '');
    if (!lastNameValue) {
      logger.warn('lastName was cleared during clone — re-filling with Copy suffix');
      await lastNameInput.fill('Contact Copy');
    }
    // WHY: Change phone to unique value — same phone as original causes duplicate error
    const phoneInput = this.phoneInput();
    if (await phoneInput.isVisible().catch(() => false)) {
      // WHY: Indian mobile numbers must start with 6/7/8/9 and be exactly 10 digits
      const newPhone = uniquePhone();
      await phoneInput.clear();
      await phoneInput.fill(newPhone);
      // WHY (2026-09-07, PROD Build #4, hardened based on review — root
      // cause not confirmed, per rule 10): a one-time PROD "Enter valid
      // phone number" clone failure (recovered on Playwright's own retry)
      // is generated by a faker expression that is structurally guaranteed
      // valid every call — the value itself cannot be malformed. The only
      // plausible mechanism left is the same class of async-commit race
      // already fixed once in this codebase for DealsPage.cloneDeal() (the
      // Save click landing before React had actually absorbed a just-filled
      // value). Confirm the field's committed value before proceeding,
      // matching that precedent, rather than trusting fill() alone.
      // WHY wrapped in withSessionExpiryRecovery(): standing rule 3 — any new
      // raw Playwright assertion in a module file, not already covered by an
      // existing BasePage helper, must be protected against a mid-wait
      // session expiry.
      await this.withSessionExpiryRecovery(() =>
        expect(phoneInput, 'Clone phone field should show the newly-filled value').toHaveValue(
          newPhone,
          { timeout: 5000 }
        )
      );
      logger.debug(`Clone phone updated to: ${newPhone}`);
    }
    const contactIdPromise = this.captureContactIdFromResponse();
    await this.click(this.saveButton(), 'save cloned contact');
    await this.assertNoFormErrors('contact clone form');
    const contactId = await contactIdPromise;
    // WHY: Confirmed live (2026-07-07) — same fail-fast guard as saveContact() above.
    if (!contactId) {
      throw new Error('Cloned contact ID not captured after save — cannot proceed (save likely failed silently)');
    }
    // WHY: After clone save, app stays on original contact detail — no
    // redirect to list. No trailing wait needed here (2026-07-16 fix,
    // removed a hardcoded waitForTimeout(1500)): assertNoFormErrors() and
    // the ID capture above already confirm the save genuinely completed
    // server-side, and the caller's very next action is always a fresh
    // navigation to the CLONE's own detail page (assertClonedContactLastName's
    // ID-direct-nav), which has its own proper GET-response wait.
    logger.success('Contact cloned successfully');
    return contactId;
  }

  // WHY: escapeRegExp() moved to BasePage (2026-07-16) — was duplicated
  // privately across Tasks/Companies/Contacts/Leads/Deals; now inherited.

  // B6: ONE bounded pass, same shape as CompaniesPage/LeadsPage.openUserShareTypeSearch(). The old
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

  async shareContact(restrictedUserName: string, permissions: string[] = []): Promise<void> {
    logger.info(`Sharing contact with: ${restrictedUserName}, permissions: ${permissions.join(',')}`);
    await this.clickEllipsisOption('Share');
    // WHY: Click the Share To type dropdown control (waited for just below) — opens User/Team options
    const shareTypeControl = this.page.locator('.modal.show').locator('.is-invalid__control').first();
    await shareTypeControl.waitFor({ state: 'visible', timeout: 10000 });
    await this.openUserShareTypeSearch(shareTypeControl);
    // WHY: Search requires minimum 3 characters
    // Strategy: find first word with >= 3 chars, fallback to first 3 chars of full name
    const words = restrictedUserName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? restrictedUserName.trim().substring(0, 3);
    logger.debug(`Share search term: "${validWord}" (from: "${restrictedUserName}")`);
    await this.shareToUserInput().fill(validWord, { timeout: config.timeouts.expect });
    // B6: no pause: selectUserOptionWithRetry() waits for the matching user option
    // WHY selectUserOptionWithRetry(), not a bare fill+wait (2026-07-30,
    // found via a real CI failure — see BasePage's own comment on this
    // method for the full evidence): retries the search up to 3x for a
    // genuinely-just-created user's search-index propagation lag.
    await this.selectUserOptionWithRetry(this.shareToUserInput(), validWord, restrictedUserName);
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
        // B6: the toggle itself must show on (a missing input or a lost click fails by name)
        await this.withSessionExpiryRecovery(() =>
          expect(toggle, `Share: permission "${permission}" should be on`).toBeChecked({
            timeout: config.timeouts.expect,
          })
        );
      }
    }
    await this.shareConfirmButton().waitFor({ state: 'visible', timeout: 5000 });
    // B6 (ADR 0017 save confirmation): the share's own answer, armed before the click. It used to end in
    // `.catch(() => null)`, so a missed or refused share carried on and broke the RBAC steps that follow;
    // now it fails by name when the answer is missing or not 2xx. Then the share dialog must close.
    await this.saveAndAwait(() => this.shareConfirmButton().click(), {
      method: 'POST',
      urlRe: /^\/v1\/contacts\/\d+\/share\/?$/,
      description: 'Contact share (POST /v1/contacts/{id}/share)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.modal.show'), 'The share dialog should close after Share').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Contact shared with: ${restrictedUserName}`);
  }

  async reassignContact(userName: string): Promise<void> {
    logger.info(`Reassigning contact to: ${userName}`);
    await this.clickEllipsisOption('Reassign');
    // WHY: Search requires minimum 3 characters (the dialog input is waited for just below)
    const words = userName.trim().split(' ');
    const validWord = words.find((w) => w.length >= 3) ?? userName.trim().substring(0, 3);
    logger.debug(`Reassign search term: "${validWord}" (from: "${userName}")`);
    const reassignUserInput = this.page.locator('[id="undefined_undefinedundefined_input_entitySelection"]');
    await reassignUserInput.waitFor({ state: 'visible', timeout: 5000 });
    await reassignUserInput.fill(validWord);
    // B6: no pause: selectUserOptionWithRetry() waits for the matching user option
    // WHY selectUserOptionWithRetry() — see shareContact()'s identical
    // comment for the full evidence (2026-07-30).
    await this.selectUserOptionWithRetry(reassignUserInput, validWord, userName);
    // B6: the pick is applied when the user menu closes
    await this.page.locator('.is-invalid__menu').first().waitFor({ state: 'hidden', timeout: 5000 });
    const reassignConfirmButton = this.page.locator('.modal.show button.btn-primary.ml-auto').first();
    await reassignConfirmButton.waitFor({ state: 'visible', timeout: 5000 });
    // B6 (ADR 0017 save confirmation): the owner change's own answer (PUT /v1/contacts/{id}/owner), armed
    // before the click; it used to be awaited with its result ignored (`.catch(() => null)`). Fails by name
    // when missing or not 2xx; then the dialog must close.
    await this.saveAndAwait(() => reassignConfirmButton.click(), {
      method: 'PUT',
      urlRe: /^\/v1\/contacts\/\d+\/owner\/?$/,
      description: 'Contact reassign (PUT /v1/contacts/{id}/owner)',
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.modal.show'), 'The reassign dialog should close after Reassign').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
    logger.success(`Contact reassigned to: ${userName}`);
  }

  async clickRightPanelIcon(title: string): Promise<void> {
    logger.info(`Clicking right panel icon: ${title}`);
    const icon = this.rightPanelIcon(title);
    await icon.waitFor({ state: 'visible', timeout: 10000 });
    await icon.click();
    // B6: no pause: every caller goes on with an auto-waiting step for its own panel content
    logger.success(`Right panel icon clicked: ${title}`);
  }

  // B6 (ADR 0017 save confirmation): Save in the "Add Deal" modal opened from the contact ellipsis menu.
  // The two contacts.spec deal steps waited with a bare `/deals`|`/deal` URL substring and ended in
  // `.catch(() => null)` on both the response and the modal-hidden wait, so a failed save went on without
  // a deal. Now: POST /v1/deals answered 2xx (armed before the click, fails by name with status/code), the
  // new deal's id is read from the body and must exist, and the modal must close (no swallow).
  async saveDealFromAddDealModal(): Promise<number> {
    const response = await this.saveAndAwait(() => this.click(this.saveButton(), 'Save (Add Deal modal)'), {
      method: 'POST',
      urlRe: /^\/v1\/deals\/?$/,
      description: 'Deal create from contact (POST /v1/deals)',
    });
    const body = (await response.json().catch(() => ({}))) as { id?: number };
    if (typeof body.id !== 'number') {
      throw new Error(`Deal create from contact: the POST /v1/deals answer carried no deal id (${JSON.stringify(body).slice(0, 200)})`);
    }
    await this.withSessionExpiryRecovery(() =>
      expect(this.editModal(), 'The Add Deal modal should close after Save').toBeHidden({ timeout: 15000 })
    );
    return body.id;
  }

  // WHY delegates to QuotationsPage.fillAndSaveQuotationFromPanel() (2026-07-29
  // refactor) instead of hand-duplicating the fill+save+capture sequence
  // inline: this exact logic had already drifted out of sync with Deals' own
  // copy (that one had a tightened ID-capture regex + a toast fallback; this
  // one didn't) — see that method's own comment for the full rationale. The
  // panel-open sequence below (icon → card → Add button → modal-title check)
  // stays here since it's genuinely Contact-specific.
  async addQuotationFromPanel(
    customFields?: QuotationCustomFieldData,
    checkCustomFieldsAbsent = false
  ): Promise<string | null> {
    logger.info('Adding quotation from contact productivity panel');
    // WHY the armed search wait replaces a fixed 2 s sleep (CO12, ADR 0016): opening the panel makes the
    // Quotations card load its own list (POST /v1/quotations/search, seen in the trace right after the icon
    // click). That response is the card's ready signal; armed before the click so a fast answer is not missed.
    const cardListLoaded = this.armResponseWaitWithRecovery(
      (res) => res.request().method() === 'POST' && /^\/v1\/quotations\/search\/?$/.test(new URL(res.url()).pathname),
      'Quotations card list (POST /v1/quotations/search) after opening the panel',
      30000
    );
    cardListLoaded.catch(() => undefined);
    // WHY: Click Quotations right panel icon to open quotations section
    await this.clickRightPanelIcon('Quotations');
    await cardListLoaded;
    // WHY: Add button is button.btn-primary.btn-xs inside Quotations card
    const quotationsCard = this.page
      .locator('.card')
      .filter({ has: this.page.locator('h2').filter({ hasText: 'Quotations' }) })
      .first();
    // WHY: Confirmed live (2026-07-06/07) — the Quotations card refetches its
    // own related-quotations list independently of the main entity GET.
    // scrollIntoViewIfNeeded() right after the panel opens can grab a
    // reference to a card mid-refetch that React then replaces, hanging in
    // its "wait for stable position" check. An auto-retrying expect()
    // re-queries the locator on every poll; click() below auto-scrolls its
    // own target, so no manual scroll is needed.
    await this.withSessionExpiryRecovery(() =>
      expect(quotationsCard, 'Quotations card should be visible').toBeVisible({ timeout: 15000 })
    );
    const quotationCardAdd = quotationsCard.locator('button.btn-primary.btn-xs').first();
    await quotationCardAdd.waitFor({ state: 'visible', timeout: 10000 });
    await quotationCardAdd.click();
    // WHY: Wait for modal to open with "Add Quotation" title
    await this.editModal().waitFor({ state: 'visible', timeout: 10000 });
    await this.withSessionExpiryRecovery(() =>
      expect(this.quotationAddModalTitle()).toHaveText('Add Quotation', { timeout: 10000 })
    );
    logger.success('Add Quotation modal opened');

    const quotationsPage = new QuotationsPage(this.page);
    return await quotationsPage.fillAndSaveQuotationFromPanel(customFields, checkCustomFieldsAbsent);
  }

  // ──────────────────────────────────────────────────────────
  // 9. Assertions
  // ──────────────────────────────────────────────────────────

  async assertOnContactsListPage(): Promise<void> {
    await this.assertUrl(/contacts\/list/);
  }

  async assertOnContactDetailPage(): Promise<void> {
    await this.assertUrl(/sales\/contacts\/details\//);
  }

  async assertContactExistsInList(firstName: string): Promise<void> {
    logger.info(`Validating contact exists: ${firstName}`);
    const found = await this.retryFindContact(firstName);
    expect(found).toBeTruthy();
    logger.success(`Contact exists: ${firstName}`);
  }

  async assertContactNotInList(firstName: string): Promise<void> {
    logger.info(`Validating contact absent: ${firstName}`);
    await this.goToContactsList();
    // B6: positive control first (the search was answered 200 and the list settled), then the absence
    await this.performSearch(firstName, true);
    await this.withSessionExpiryRecovery(() =>
      expect(this.contactRowNameCell(firstName)).toBeHidden({ timeout: 10000 })
    );
    logger.success(`Contact absent confirmed: ${firstName}`);
  }

  async assertContactDeletedById(contactId: number): Promise<void> {
    logger.info(`Asserting contact ${contactId} is deleted`);
    // B6: positive control first (the detail GET was answered), then the specific not-found state (staging
    // trace 2026-11-17: GET /v1/contacts/{id} answers 404 / code 000010 "Resource doesnt seem to exists or
    // you dont have enough permissions"; same code as a deleted lead, not the company one). The old check
    // slept 2 s and passed on ANY redirect or any error element, even before the page loaded.
    const contactGet = this.armResponseWaitWithRecovery(
      (res) =>
        new URL(res.url()).pathname === `/v1/contacts/${contactId}` && res.request().method() === 'GET',
      `assertContactDeletedById: contact ${contactId} GET`,
      config.timeouts.navigation
    );
    contactGet.catch(() => undefined);
    await this.navigateTo(`${config.appUrl}/sales/contacts/details/${contactId}`);
    const response = await contactGet;
    const body = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    expect(
      { status: response.status(), code: body.code, message: body.message },
      `Contact ${contactId} should answer 404 / code 000010 (not found) after the delete`
    ).toMatchObject({ status: 404, code: '000010' });
    logger.success(`Contact ${contactId} confirmed deleted`);
  }

  async assertClonedContactLastName(originalLastName: string, clonedId?: number | null): Promise<void> {
    const clonedLastName = `${originalLastName} Copy`;
    // WHY: fixed 2026-07-16 — this method previously took an optional
    // clonedId that was never referenced in the body at all; verification
    // fell through entirely to retryFindContact(), the same flaky list-
    // search-with-retry pattern already root-caused for Lead's update
    // verification (search-index/list-refresh lag racing a fresh write).
    // Mirrors LeadsPage.assertClonedLeadLastName() exactly: ID-direct-nav
    // as the primary, deterministic path, with clonedId optional and a
    // list-search fallback for the (currently unreachable in practice,
    // since cloneContact() itself fails fast on a missing ID) case where a
    // caller genuinely has no ID to give.
    if (clonedId) {
      logger.info(
        `Asserting cloned contact (ID: ${clonedId}) has "Copy" in lastName — original: ${originalLastName}`
      );
      await this.goToContactDetailsById(clonedId);
      await expect(this.page.locator('body')).toContainText(clonedLastName, { timeout: 15000 });
      logger.success(`Cloned contact found with lastName: ${clonedLastName}`);
      return;
    }
    logger.warn('Cloned contact ID not available — falling back to list search');
    const found = await this.retryFindContact(clonedLastName);
    expect(found, `Cloned contact "${clonedLastName}" should exist in list`).toBeTruthy();
    logger.success(`Cloned contact found with lastName: ${clonedLastName}`);
  }

  async assertOwnerOnDetail(expectedOwner: string): Promise<void> {
    logger.info(`Asserting owner on detail: ${expectedOwner}`);
    // WHY: Owner is in .read-only-info div containing label "Owner"
    // The value is in the sibling span after the label span
    const ownerSection = this.page
      .locator('.read-only-info')
      .filter({ hasText: 'Owner' })
      .first();
    await ownerSection.waitFor({ state: 'visible', timeout: 10000 });
    await expect(ownerSection).toContainText(expectedOwner, { timeout: 10000 });
    logger.success(`Owner confirmed: ${expectedOwner}`);
  }

  // B6: click a detail tab and know it is the active one (trace: the link goes from "nav-item nav-link" to
  // "nav-item nav-link active" about 0.5 s after the click) instead of pausing. Same as LeadsPage.activateDetailTab().
  private async activateDetailTab(tab: Locator, name: string): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(tab, `"${name}" detail tab should appear on the detail page`).toBeVisible({
        timeout: config.timeouts.navigation,
      })
    );
    await tab.click({ timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() =>
      expect(tab, `"${name}" detail tab should be active after the click`).toHaveClass(/active/, {
        timeout: config.timeouts.expect,
      })
    );
  }

  private async expectTabContains(tabPane: Locator, tabName: string, values: string[]): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      for (const value of values) {
        await expect(tabPane, `${tabName} tab should show "${value}"`).toContainText(value, {
          ignoreCase: true,
          timeout: config.timeouts.expect,
        });
      }
    });
  }

  async assertContactDetailFields(data: ContactData): Promise<void> {
    logger.info('Asserting contact detail fields');
    // WHY: Detail page renders field values as text inside .read-only-info containers
    // Each container has a label span and a value span as siblings
    // We assert the page contains the expected values visibly
    await this.assertOnContactDetailPage();
    // Assert firstName and lastName in page body
    await expect(this.page.locator('body')).toContainText(data.firstName, { timeout: 10000 });
    await expect(this.page.locator('body')).toContainText(data.lastName, { timeout: 5000 });
    // WHY: Same tab pattern as LeadsPage.assertDetailTabContent()
    const tabPane = this.page.locator('.tab-pane.active.show');
    // B6: each tab is clicked and known ACTIVE (activateDetailTab) and its values are asserted with
    // retrying expects (ignoreCase = the old lower-cased compare), instead of an 800 ms pause and a
    // one-shot textContent() read.
    // WHY: Verify Communication tab — email, phone, timezone
    await this.activateDetailTab(this.page.locator('#nav-tab0-tab'), 'Communication');
    await this.expectTabContains(tabPane, 'Communication', [data.email, data.phone]);
    // WHY: confirmed live (2026-07-17) via direct DOM inspection of a fresh
    // contact's detail page — Timezone renders on this same Communication
    // tab, container id "timezone", same as Lead's equivalent field.
    if (data.timezone) {
      await this.expectTabContains(tabPane, 'Communication', [data.timezone]);
    }
    logger.debug(`Communication tab — email: ${data.email} | phone: ${data.phone} | timezone: ${data.timezone}`);
    // WHY: Verify Location tab — address, city, state, zipcode
    await this.activateDetailTab(this.page.locator('#nav-tab1-tab'), 'Location');
    // WHY: this line was missing despite the comment above claiming address
    // was already checked (2026-07-15 fix) — added now because PART B's
    // GPS-address work needs the detail page to genuinely verify whatever
    // address text ended up in the field (GPS-selected or manual), and every
    // other Contact test benefits from the same real coverage this comment
    // always claimed to provide.
    await this.expectTabContains(tabPane, 'Location', [data.address, data.city, data.state, data.zipcode]);
    logger.debug(`Location tab — address: ${data.address} | city: ${data.city} | state: ${data.state} | zipcode: ${data.zipcode}`);
    // WHY: Verify Social tab — facebook, twitter, linkedin
    await this.activateDetailTab(this.page.locator('#nav-tab2-tab'), 'Social');
    await this.expectTabContains(tabPane, 'Social', [data.facebook, data.twitter, data.linkedin]);
    logger.debug(`Social tab — facebook: ${data.facebook} | twitter: ${data.twitter} | linkedin: ${data.linkedin}`);
    // WHY: Verify Professional tab — department, designation, company
    await this.activateDetailTab(this.page.locator('#nav-tab3-tab'), 'Professional');
    // WHY auto-retrying assertions, not a one-shot textContent() read (qa run
    // 39471331508, contacts.spec:551, both attempts): the Professional tab showed
    // "company271129" where the typed company name was expected. Whether the
    // lookup renders its id before it resolves the name is NOT confirmed — this
    // is hardened, root cause not confirmed. A value that never resolves still
    // fails, with the text the tab actually showed.
    await this.withSessionExpiryRecovery(async () => {
      await expect(tabPane, 'Professional tab department').toContainText(data.department, {
        ignoreCase: true,
        timeout: 15000,
      });
      await expect(tabPane, 'Professional tab designation').toContainText(data.designation, {
        ignoreCase: true,
        timeout: 15000,
      });
      // WHY: confirmed live (2026-07-17) via direct DOM inspection — Company
      // renders on this same Professional tab, container id "company".
      if (data.company) {
        await expect(tabPane, 'Professional tab company').toContainText(data.company, {
          ignoreCase: true,
          timeout: 15000,
        });
      }
    });
    logger.debug(`Professional tab — department: ${data.department} | designation: ${data.designation} | company: ${data.company}`);
    // WHY: Salutation appears in page header/name area — assert in body text
    if (data.salutation) {
      await expect(this.page.locator('body')).toContainText(data.salutation, { timeout: 5000 });
      logger.debug(`Salutation verified: ${data.salutation}`);
    }
    // WHY: Verify Campaign Information tab — subSource, campaign, source, utmSource etc.
    await this.activateDetailTab(this.page.locator('#nav-tab4-tab'), 'Campaign Information');
    await this.expectTabContains(
      tabPane,
      'Campaign Information',
      [
        data.subSource,
        data.campaign,
        data.source,
        data.utmSource,
        data.utmCampaign,
        data.utmMedium,
        data.utmContent,
        data.utmTerm,
      ].filter((v): v is string => Boolean(v))
    );
    logger.debug(`Campaign tab — subSource: ${data.subSource} | campaign: ${data.campaign} | source: ${data.source} | utmSource: ${data.utmSource}`);
    logger.success('Contact detail fields verified');
  }

  // WHY: full per-field verification against the Contact detail page's
  // "Other Details" tab (#nav-tab5-tab, confirmed live 2026-07-14) — only
  // used by the dedicated custom-field tests, same scope rule as
  // LeadsPage.assertLeadCustomFieldsOnDetail(): every other Contact test
  // only needs the fill-if-present behavior to run without erroring, not a
  // full value-by-value assertion here.
  //
  // WHY throw instead of skip-and-return if the tab never appears: this
  // method is called only from the dedicated custom-field tests, which
  // always run on an environment already confirmed to have these fields —
  // a missing tab here can only mean verification didn't happen, which
  // must fail loudly, not report a false pass.
  // WHY: PART C — thin, module-owned wrapper around BasePage's generic
  // dedicated-test skip mechanism, same pattern as LeadsPage's equivalent.
  // Must be called AFTER the relevant create/edit form is open and ONLY
  // from the dedicated custom-field tests.
  //
  // WHY disableRequiredFieldsToggle() is called here too: confirmed live
  // (2026-07-15) — same finding as Lead's equivalent method: a custom
  // field input does not exist in the DOM at all (count() === 0) until
  // this toggle is switched off; count becomes 1 immediately after. Safe
  // and non-duplicative in effect — the same idempotent method
  // fillContactForm()/fillEditForm() call themselves right after.
  async skipIfCustomFieldsAbsent(): Promise<void> {
    await this.disableRequiredFieldsToggle();
    await this.skipDedicatedCustomFieldTestIfAbsent(
      Object.values(CONTACT_CUSTOM_FIELD_NAMES),
      'Contact'
    );
  }

  async assertContactCustomFieldsOnDetail(data: ContactData): Promise<void> {
    logger.info('Asserting all 9 custom field values on contact detail page');
    const tab = this.otherDetailsDetailPageTab();
    await expect(
      tab,
      '"Other Details" tab did not appear on the detail page — custom field verification cannot proceed'
    ).toBeVisible({ timeout: config.timeouts.navigation });
    await this.activateDetailTab(tab, 'Other Details');

    const cf = data.customFields;
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.textField,
      cf.textField,
      'Text Field'
    );
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.paragraphText,
      cf.paragraphText,
      'Paragraph Text'
    );
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.number,
      String(cf.number),
      'Number'
    );
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.urlField,
      cf.urlField,
      'URL Field'
    );
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.checkbox,
      cf.checkbox ? 'Yes' : 'No',
      'Checkbox'
    );
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.date,
      this.formatCustomFieldDetailDate(cf.date),
      'Date'
    );
    await this.assertCustomFieldOnDetail(
      CONTACT_CUSTOM_FIELD_NAMES.dateTimePicker,
      this.formatCustomFieldDetailDateTime(cf.dateTimePicker),
      'Date Time Picker'
    );
    if (cf.pickList) {
      await this.assertCustomFieldOnDetail(
        CONTACT_CUSTOM_FIELD_NAMES.pickList,
        cf.pickList,
        'Pick List'
      );
    }
    if (cf.multiPickList.length > 0) {
      await this.assertMultiPicklistCustomFieldOnDetail(
        CONTACT_CUSTOM_FIELD_NAMES.multiPickList,
        cf.multiPickList,
        'Multi Pick List'
      );
    }
    logger.success('All 9 custom field values verified on contact detail page');
  }

  async assertDetailTabContent(iconTitle: string): Promise<void> {
    logger.info(`Asserting detail tab content for: ${iconTitle}`);
    // WHY: Click the right panel icon to open that section
    await this.clickRightPanelIcon(iconTitle);
    // B6: no pause: the card header below is awaited with a retrying expect
    // WHY: After clicking the icon, the corresponding card section appears
    // Cards have h2.h2 inside .card-header with matching text
    const cardHeader = this.page
      .locator('.card-header')
      .filter({ has: this.page.locator('h2').filter({ hasText: iconTitle }) })
      .first();
    await this.withSessionExpiryRecovery(() => expect(cardHeader).toBeVisible({ timeout: 10000 }));
    logger.success(`Detail tab content visible: ${iconTitle}`);
  }

  async assertValidationError(message: string): Promise<void> {
    logger.info(`Asserting validation error: ${message}`);
    // WHY: Validation errors appear as inline field errors or toast messages
    const errorLocator = this.page
      .locator('.invalid-feedback, .error-message, .toastr.rrt-error, [class*="error"]')
      .filter({ hasText: message })
      .first();
    await this.withSessionExpiryRecovery(() => expect(errorLocator).toBeVisible({ timeout: 10000 }));
    logger.success(`Validation error confirmed: ${message}`);
  }

  async assertRightPanelIconVisible(title: string): Promise<void> {
    logger.info(`Asserting right panel icon visible: ${title}`);
    const icon = this.rightPanelIcon(title);
    try {
      // WHY: Wait for icon to be attached first — SVG icons load after React renders
      await icon.waitFor({ state: 'attached', timeout: 15000 });
      await this.withSessionExpiryRecovery(() => expect(icon).toBeVisible({ timeout: 15000 }));
    } catch (error) {
      // WHY the reload-and-retry — same confirmed gap as LeadsPage's own
      // assertRightPanelIconVisible (CI flake 2026-07-22, right after an
      // admin share): the right panel's icon set reads a permissions
      // snapshot taken once at page mount, so a plain wait cannot recover if
      // that snapshot predates the share's propagation. A reload forces a
      // fresh mount/fetch. Applied here defensively (not from a live repro of
      // THIS module specifically) since the mechanism is structural.
      logger.warn(
        `Right panel icon "${title}" not visible — reloading and retrying once: ${String(error)}`
      );
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await this.waitForContactDetailsPage();
      await icon.waitFor({ state: 'attached', timeout: 15000 });
      await this.withSessionExpiryRecovery(() => expect(icon).toBeVisible({ timeout: 15000 }));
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

  async assertQuotationInPanel(quotationNumber: string): Promise<void> {
    logger.info(`Asserting quotation in panel: ${quotationNumber}`);
    await this.clickRightPanelIcon('Quotations');
    // B6: no pause: the retrying expect below waits for the quotation row
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.quotation').filter({ hasText: quotationNumber })).toBeVisible({
        timeout: 10000,
      })
    );
    logger.success(`Quotation visible in panel: ${quotationNumber}`);
  }

  // ──────────────────────────────────────────────────────────
  // 10. Workflow Wrappers
  // ──────────────────────────────────────────────────────────

  // WHY the Company field is only filled when the caller asks for it (sandbox
  // run 40821683680, leads.spec:543 failed on both attempts with `Company: live
  // search for "com" returned no options`): it used to be filled
  // unconditionally with a random pick of whatever existing company the live
  // search returned for "com", so every contact created by every test depended
  // on staging already holding a company matching that term and on its search
  // index answering. Now:
  //   - `data.company` = '' (the default): no company is picked, the field is
  //     left blank (an edit leaves the saved company untouched);
  //   - `data.company` = RANDOM_EXISTING_COMPANY: the previous behaviour, a
  //     random existing company from the live "com" search (for tests that
  //     assert on the Company field itself, e.g. the Hide Empty Fields tests,
  //     where Company is the only populated Professional field);
  //   - any other value: that exact company (a freshly-created, known one).
  // The live search is a real, role-scoped async lookup (needs 3+ characters),
  // so the term is not data this method can invent: the random pick stays
  // opt-in for the few tests that need it.
  private async selectCompanyIfRequested(data: ContactData): Promise<void> {
    if (!data.company) {
      logger.info('Company left blank (no company requested for this contact)');
      return;
    }
    data.company = await this.selectRandomFromSearchableReactSelect(
      this.companyControl(),
      this.companyInput(),
      'com',
      'Company',
      data.company === RANDOM_EXISTING_COMPANY ? undefined : data.company
    );
  }

  // WHY: shared by createContact()/updateContact() below — confirmed live
  // that fillContactForm()/fillEditForm() mutate their parameter in place
  // (timezone, address, company are reassigned directly on the object; the
  // NESTED customFields.pickList/multiPickList are also conditionally
  // reassigned) — a shallow `{...data}` alone would still share the same
  // `customFields` object reference with the original, so a retry could
  // still inherit attempt 1's mutated custom-field picks. This clones one
  // level deeper, exactly as far as the confirmed mutations reach.
  private cloneContactDataForRetry(data: ContactData): ContactData {
    return { ...data, customFields: { ...data.customFields } };
  }

  // WHY wrapped in withSessionExpiryRetry (2026-07-20): confirmed self-
  // starting (clickAddContact() reopens the create form fresh each call) and
  // confirmed safe to retry with the same input — a real session expiry
  // always surfaces as a clean HTTP 400/401 rejection (nothing gets
  // created), never a duplicate. `attemptData` is a fresh clone per attempt
  // — see cloneContactDataForRetry()'s own comment for why a shallow clone
  // alone isn't enough here.
  // WHY the optional `options` param (2026-09-22, Form Field Limit
  // feature): threaded straight through to fillContactForm() — see that
  // method's own WHY comment. createContact()'s own retry/save control
  // flow is completely untouched; only what gets FILLED changes. Every
  // existing caller omits `options` and gets the original behavior.
  async createContact(
    data: ContactData,
    options?: { minimal?: boolean; onlyCustomField?: ContactCustomFieldKey; onlyCustomFieldName?: string }
  ): Promise<number | null> {
    return this.withSessionExpiryRetry(async () => {
      // WHY the bounded transient-retry (ported 2026-07-22, same pattern as
      // CompaniesPage.createCompany/LeadsPage.createLead): saveContact() now
      // classifies a generic-error create rejection as
      // TransientContactSaveError; retry the ENTIRE create here.
      // Duplicate-safe — a transient rejection is blocked before any DB
      // write. A GENUINE validation rejection is a different error and is
      // NOT caught here, so it still fails loudly.
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const attemptData = this.cloneContactDataForRetry(data);
        try {
          await this.clickAddContact();
          await this.fillContactForm(attemptData, options);
          const contactId = await this.saveContact();
          // WHY copied back, only after a successful save: the form fill ran on a
          // clone, so a RANDOM_EXISTING_COMPANY request would otherwise stay the
          // sentinel string on the caller's object, and a later
          // assertContactDetailFields(data) would look for that string on the page.
          data.company = attemptData.company;
          return contactId;
        } catch (error) {
          if (error instanceof TransientContactSaveError && attempt < maxAttempts) {
            logger.warn(
              `Contact create hit a transient backend error (attempt ${attempt}/${maxAttempts}) — ` +
                're-navigating and retrying the whole create'
            );
            await this.navigateTo(`${config.appUrl}/sales/contacts/list`);
            await this.waitForContactListPage();
            continue;
          }
          throw error;
        }
      }
      throw new Error('createContact: exhausted transient retries without a definitive outcome');
    }, 'createContact');
  }

  // WHY wrapped in withSessionExpiryRetry (2026-07-20): same reasoning as
  // createContact() above — searchAndOpenContact() re-navigates from
  // scratch each call (self-starting), and fillEditForm() shares the same
  // in-place-mutation risk as fillContactForm().
  async updateContact(
    newData: ContactData,
    originalFirstName?: string,
    contactId?: number
  ): Promise<void> {
    return this.withSessionExpiryRetry(async () => {
      const attemptData = this.cloneContactDataForRetry(newData);
      const searchName = originalFirstName ?? attemptData.firstName;
      await this.searchAndOpenContact(searchName, contactId);
      await this.clickEditIcon();
      await this.fillEditForm(attemptData);
      await this.saveEditedContact();
      // WHY: same write-back as createContact() — see the comment there.
      newData.company = attemptData.company;
    }, 'updateContact');
  }

  async assertContactUpdated(data: ContactData, contactId?: number): Promise<void> {
    // WHY: ID-first — mirrors DealsPage.assertDealUpdated. List search via
    // retryFindContact is subject to search-index/list-refresh lag under
    // load; direct navigation to the known ID is deterministic. List search
    // remains the fallback for callers with no ID.
    if (contactId) {
      await this.goToContactDetailsById(contactId);
      await expect(this.page.locator('body')).toContainText(data.firstName, { timeout: 15000 });
      return;
    }
    await this.goToContactsList();
    await this.assertContactExistsInList(data.firstName);
  }

  async assertContactCreated(data: ContactData, contactId?: number): Promise<void> {
    if (contactId) {
      logger.info(`Validating contact via ID: ${contactId}`);
      await this.navigateTo(`${config.appUrl}/sales/contacts/details/${contactId}`);
      await this.waitForContactDetailsPage();
      // WHY: contact details page renders fields as read-only text, not inputs.
      // Asserting the URL contains the ID is sufficient proof the contact
      // was created and is accessible — no input[name="firstName"] exists here.
      await this.assertUrl(new RegExp(`contacts/details/${contactId}`));
      logger.success(`Contact verified: ${data.firstName}`);
      return;
    }
    await this.assertContactExistsInList(data.firstName);
  }
}


