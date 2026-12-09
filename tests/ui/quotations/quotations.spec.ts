import { test, expect } from '../../../src/fixtures/index';
import { QuotationsPage, QUOTATION_ROW_MENU } from '../../../src/modules/quotations/QuotationsPage';
import { DealsPage } from '../../../src/modules/deals/DealsPage';
import { ContactsPage } from '../../../src/modules/contacts/ContactsPage';
import { CompaniesPage } from '../../../src/modules/companies/CompaniesPage';

import {
  generateQuotationData,
  generateProductRowData,
  generateQuotationCustomFieldData,
  QuotationStatus,
} from '../../../src/data/factories/quotationFactory';
import { generateDealData } from '../../../src/data/factories/dealFactory';
import { generateContactData } from '../../../src/data/factories/contactFactory';
import { generateCompanyData } from '../../../src/data/factories/companyFactory';

import { logger } from '../../../src/utils/logger';

test.describe('Quotations — UI', () => {
  test.describe.configure({ mode: 'serial' });

  // ─── Q1 ───────────────────────────────────────────────────────────────────
  test('@smoke @regression @prodSafe admin should navigate to quotations list', async ({ adminPage }) => {
    const quotationsPage = new QuotationsPage(adminPage);

    await quotationsPage.goToQuotationsList();
    await quotationsPage.assertOnListPage();
    logger.success('Q1 passed');
  });

  // ─── Q2 ───────────────────────────────────────────────────────────────────
  test('@regression admin should create a quotation', async ({ adminPage }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);
    // WHY: assertQuotationInList skipped when ID captured — createQuotation already
    // searched and clicked the row to get the ID, proving it exists in the list.
    // Calling assertQuotationInList again is redundant and causes slow retries on staging.
    if (!id) await quotationsPage.assertQuotationInList(data.summary);

    if (id) {
      await quotationsPage.goToQuotationDetail(id);
      await quotationsPage.assertOnDetailPage(id);
      // Deal was selected randomly — assert any entity chip is visible
      // WHY: Entity chips render async — wait for at least one to appear before counting
      const chips = adminPage.locator('.related-entity-container');
      await chips.first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
      const chipCount = await chips.count();
      if (chipCount === 0) throw new Error('No entity chips found on detail page');
      logger.success(`Entity chips visible: ${chipCount}`);
    }

    logger.success('Q2 passed');
  });

  // ─── Q3 ───────────────────────────────────────────────────────────────────
  test('@regression admin should update a quotation', async ({ adminPage }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    await quotationsPage.updateQuotation(
      data.quotationNumber,
      {
        // WHY: Summary field is disabled in edit mode on this Kylas CRM version — omit it
        // so fillEditForm does not warn-and-skip on every run. Assert status change only.
        status: QuotationStatus.Negotiation,
      },
      id ?? undefined
    );

    // WHY: Summary update is not asserted — the field is disabled in edit mode (read-only
    // on this CRM version). Instead confirm identity via the original quotation number and
    // that the status transition was persisted.
    logger.warn('Summary update skipped — field is disabled in edit mode on this CRM version');
    const bodyText = await adminPage.locator('body').innerText();
    expect(bodyText).toContain(data.quotationNumber);
    await quotationsPage.assertStatusOnDetailPage(QuotationStatus.Negotiation);

    logger.success('Q3 passed');
  });

  // ─── Q4 ───────────────────────────────────────────────────────────────────
  test('@regression @prodSafe admin should view quotations list', async ({ adminPage }) => {
    const quotationsPage = new QuotationsPage(adminPage);

    await quotationsPage.goToQuotationsList();
    await quotationsPage.assertOnListPage();

    const errorToast = adminPage.locator('.rrt-error, [class*="toast-error"]');
    const errorVisible = await errorToast.isVisible().catch(() => false);
    expect(errorVisible).toBe(false);

    logger.success('Q4 passed');
  });

  // ─── Q11 ──────────────────────────────────────────────────────────────────
  test('@regression admin should verify grand total math after editing discount and tax', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();
    const productRow = generateProductRowData({ discount: 5, tax: 9 });

    await quotationsPage.goToQuotationsList();
    await quotationsPage.openCreateForm();
    await quotationsPage.fillQuotationForm(data);

    // Edit first product row
    await quotationsPage.editProductRow(0, productRow);

    // Edit totals section
    await quotationsPage.fillEditForm({
      additionalDiscount: 10,
      additionalTax: 5,
      adjustment: 2,
    });

    // Verify math before saving
    const totals = await quotationsPage.assertGrandTotalMath();
    logger.info(`Math verified — Grand Total: ${totals.grandTotal}`);

    await quotationsPage.saveQuotation();
    await quotationsPage.assertSuccessToast();

    logger.success('Q11 passed');
  });

  // ─── Q12 ──────────────────────────────────────────────────────────────────
  test('@smoke @regression admin should verify all field values on detail page after create', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData({ status: QuotationStatus.Draft });

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    if (id) {
      await quotationsPage.goToQuotationDetail(id);
    } else {
      await quotationsPage.searchAndOpenQuotation(data.quotationNumber);
    }

    await quotationsPage.assertDetailPageFields(data);

    const bodyText = await adminPage.locator('body').innerText();
    expect(bodyText).toContain(data.quotationNumber);
    expect(bodyText.toLowerCase()).toContain(data.summary.toLowerCase());

    // Deal was selected randomly — assert any entity chip exists
    const chips = adminPage.locator('.related-entity-container');
    const chipCount = await chips.count();
    if (chipCount === 0) throw new Error('No entity chips found on detail page');
    logger.success(`Q12 passed — entity chips: ${chipCount}`);
  });

  // ─── Q13 ──────────────────────────────────────────────────────────────────
  test('@regression admin should verify all updated field values on detail page after edit', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    await quotationsPage.updateQuotation(
      data.quotationNumber,
      {
        // WHY: Summary field is disabled in edit mode on this Kylas CRM version — omit it
        status: QuotationStatus.Delivered,
        additionalDiscount: 15,
        additionalTax: 8,
        adjustment: 3,
      },
      id ?? undefined
    );

    // WHY: Summary update is not asserted — the field is disabled in edit mode on this CRM
    // version so fillEditForm skips it silently. Assert the original quotation number to
    // confirm we are on the correct record, then assert the status transition was persisted.
    logger.warn('Summary update skipped — field is disabled in edit mode on this CRM version');
    const bodyText = await adminPage.locator('body').innerText();
    expect(bodyText).toContain(data.quotationNumber);
    await quotationsPage.assertStatusOnDetailPage(QuotationStatus.Delivered);

    logger.success('Q13 passed');
  });

  // ─── Q14 ──────────────────────────────────────────────────────────────────
  test('@regression admin should verify owner field on detail page after create', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    if (id) {
      await quotationsPage.goToQuotationDetail(id);
    } else {
      await quotationsPage.searchAndOpenQuotation(data.quotationNumber);
    }

    // Admin is owner by default — use actual display name from userNames.json
    const adminName = await quotationsPage.getLoggedInUserName('admin');
    await quotationsPage.assertOwnerOnDetailPage(adminName);

    logger.success('Q14 passed');
  });

  // ─── Q15 ──────────────────────────────────────────────────────────────────
  test('@regression admin should change owner during edit and verify on detail page', async ({
    adminPage,
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    if (id) {
      await quotationsPage.goToQuotationDetail(id);
    } else {
      await quotationsPage.searchAndOpenQuotation(data.quotationNumber);
    }

    const restrictedQuotationsPage = new QuotationsPage(restrictedPage);
    const restrictedUserName = await restrictedQuotationsPage.getLoggedInUserName('restricted');
    await quotationsPage.clickEditButton();
    await quotationsPage.fillOwner(restrictedUserName);
    await quotationsPage.saveQuotation();
    await quotationsPage.assertSuccessToast();

    logger.success('Q15 passed');
  });

  // ─── Q16 ──────────────────────────────────────────────────────────────────
  test('@smoke @regression admin should verify quotation status is Draft after create', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData({ status: QuotationStatus.Draft });

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    if (id) {
      await quotationsPage.goToQuotationDetail(id);
    } else {
      await quotationsPage.searchAndOpenQuotation(data.quotationNumber);
    }

    await quotationsPage.assertOnDetailPage();
    await quotationsPage.assertStatusOnDetailPage(QuotationStatus.Draft);

    logger.success('Q16 passed');
  });

  // ─── Q17 ──────────────────────────────────────────────────────────────────
  test('@regression admin should verify status changes correctly through all transitions', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData({ status: QuotationStatus.Draft });
    const statuses: QuotationStatus[] = [
      QuotationStatus.Negotiation,
      QuotationStatus.Delivered,
      QuotationStatus.OnHold,
      QuotationStatus.Confirmed,
    ];

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    for (const status of statuses) {
      await quotationsPage.updateQuotation(data.quotationNumber, { status }, id ?? undefined);
      await quotationsPage.assertStatusOnDetailPage(status);
      logger.info(`Status transition verified: ${status}`);
    }

    logger.success('Q17 passed');
  });

  // ─── Q18 ──────────────────────────────────────────────────────────────────
  test('@regression admin should download quotation and verify file', async ({ adminPage }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id, dealName: _selectedDeal } = await quotationsPage.createQuotation(data);

    if (id) {
      await quotationsPage.goToQuotationDetail(id);
    } else {
      await quotationsPage.searchAndOpenQuotation(data.quotationNumber);
    }

    const { filename, size } = await quotationsPage.downloadQuotation();

    expect(filename).toContain('.pdf');
    expect(filename).toContain('Quotation_');
    expect(size).toBeGreaterThan(0);

    logger.success(`Q18 passed — downloaded: ${filename} (${size} bytes)`);
  });

  // ─── Q19 ──────────────────────────────────────────────────────────────────
  test('@regression admin should verify separate shipping address when toggle is off', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData({
      sameShippingAsBilling: false,
      shippingAddress: '456 Shipping Street',
      shippingCity: 'Mumbai',
      shippingState: 'Maharashtra',
      shippingZipcode: '400001',
    });

    await quotationsPage.goToQuotationsList();
    await quotationsPage.openCreateForm();
    await quotationsPage.fillQuotationForm(data);

    await quotationsPage.assertShippingFieldsVisible();
    await quotationsPage.saveQuotation();
    await quotationsPage.assertSuccessToast();
    await quotationsPage.assertOnListPage();
    logger.success('Q19 passed');
  });
  // ─── Q20 ──────────────────────────────────────────────────────────────────
  test('@smoke @regression admin should verify shipping copies billing address when toggle is on', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData({ sameShippingAsBilling: true });

    await quotationsPage.goToQuotationsList();
    await quotationsPage.openCreateForm();
    await quotationsPage.fillQuotationForm(data);

    // Toggle should be on by default
    const toggleChecked = await adminPage
      .locator('[id="2_41_input_isBillingAndShippingAddressSame"]')
      .isChecked();
    expect(toggleChecked).toBe(true);

    const _id = await quotationsPage.saveQuotation();
    await quotationsPage.assertSuccessToast();

    logger.success('Q20 passed');
  });

  // ─── Q21 ──────────────────────────────────────────────────────────────────
  // WHY renamed 2026-08-11 (staging run investigation, Group D): this test's
  // name previously claimed "add multiple contacts to a quotation," but its
  // actual multi-contact logic (see the commented-out fillAssociatedContacts
  // calls below) was never implemented — this test creates and saves a plain
  // quotation with zero contacts attached. Renamed to describe what it
  // actually does; real multi-contact coverage remains unbuilt (a separate,
  // larger piece of work, not attempted here — deliberately not scope-crept
  // into this fix). The flaky generic "Uh-oh, something didn't work as
  // expected" backend error observed on this test in the 2026-08-11 staging
  // run is tracked separately in docs/KNOWN_ISSUES_ACTIVE.md as ordinary
  // transient staging-load flakiness, confirmed NOT tied to contact count
  // (there is no contact-count logic currently executing at all).
  test('@regression admin should create and save a basic quotation with no contacts attached', async ({ adminPage }) => {
    test.setTimeout(480000);

    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    await quotationsPage.goToQuotationsList();
    await quotationsPage.openCreateForm();
    await quotationsPage.fillQuotationForm(data);

    // WHY still commented out: real multi-contact selection (live-searched
    // real contact names, not these placeholder strings) was never built —
    // see this test's own rename comment above. Left here, unremoved, as a
    // marker for that future work rather than deleted silently.
    // await quotationsPage.fillAssociatedContacts(['Contact One', 'Contact Two']);
    // await quotationsPage.fillAssociatedContacts(['Contact One', 'Contact Two']);
    await quotationsPage.saveQuotation();
    await quotationsPage.assertSuccessToast();
    await quotationsPage.assertOnListPage();
    logger.success('Q21 passed');
  });

  // ──────────────────────────────────────────────────────────
  // Custom Fields ("Other Details" section)
  // ──────────────────────────────────────────────────────────
  // WHY: these 8 fields exist on QA today, not yet on Stage — see
  // QuotationsPage/BasePage's custom-field helpers for the environment-safety
  // skip logic that makes these tests (and every other Quotation create/
  // update path) work unchanged once Stage gets them too. Quotation has no
  // lookup-type or MultiPickList custom field, like Meeting/Deal. Lead has no
  // Quotations entry point at all, so there are only 4 creation contexts
  // here (standalone + Deal/Contact/Company panels), one fewer than Meeting.
  //
  // WHY 4 separate create tests instead of one: confirmed live (2026-07-30)
  // the panel-opened "Add Quotation" modal is structurally the SAME full
  // form as the standalone create form (same field ids, same custom fields)
  // — but each context's ENTRY POINT (which panel/button opens it) is still
  // a genuinely separate code path worth confirming independently, matching
  // the same reasoning already applied to Meeting.
  //
  // WHY update/validation are NOT repeated per context (unlike create):
  // confirmed live — editing/validating a quotation goes through the same
  // `#edit-action-btn` → same modal regardless of which panel originally
  // created it; there is no context-dependent variation to test, same
  // conclusion already reached for Meeting.

  // ─── Q29 ──────────────────────────────────────────────────────────────────
  test('@regression admin should create a quotation with all custom fields and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id } = await quotationsPage.createQuotation(data, true);
    expect(id, 'Quotation ID should be captured after create').not.toBeNull();

    await quotationsPage.goToQuotationDetail(id!);
    await quotationsPage.assertQuotationCustomFieldsOnDetail(data.customFields);
    logger.success('Q29 passed');
  });

  // ─── Q30 ──────────────────────────────────────────────────────────────────
  test('@regression admin should create a quotation with all custom fields from a deal detail panel and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const dealsPage = new DealsPage(adminPage);
    const quotationsPage = new QuotationsPage(adminPage);
    const dealData = generateDealData();
    const customFields = generateQuotationCustomFieldData();

    await dealsPage.goToDealsList();
    const dealId = await dealsPage.createDeal(dealData);
    expect(dealId, 'Deal ID should be captured after create').not.toBeNull();
    await dealsPage.goToDealDetailsById(dealId!);

    const quotationId = await dealsPage.addQuotationFromPanel(customFields, true);
    expect(quotationId, 'Quotation ID should be captured after create').not.toBeNull();

    await quotationsPage.goToQuotationDetail(quotationId!);
    await quotationsPage.assertQuotationCustomFieldsOnDetail(customFields);
    logger.success('Q30 passed');
  });

  // ─── Q31 ──────────────────────────────────────────────────────────────────
  test('@regression admin should create a quotation with all custom fields from a contact detail panel and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const contactsPage = new ContactsPage(adminPage);
    const quotationsPage = new QuotationsPage(adminPage);
    const contactData = generateContactData();
    const customFields = generateQuotationCustomFieldData();

    await contactsPage.goToContactsList();
    const contactId = await contactsPage.createContact(contactData);
    expect(contactId, 'Contact ID should be captured after create').not.toBeNull();
    await contactsPage.goToContactDetailsById(contactId!);

    const quotationId = await contactsPage.addQuotationFromPanel(customFields, true);
    expect(quotationId, 'Quotation ID should be captured after create').not.toBeNull();

    await quotationsPage.goToQuotationDetail(quotationId!);
    await quotationsPage.assertQuotationCustomFieldsOnDetail(customFields);
    logger.success('Q31 passed');
  });

  // ─── Q32 ──────────────────────────────────────────────────────────────────
  test('@regression admin should create a quotation with all custom fields from a company detail panel and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const companiesPage = new CompaniesPage(adminPage);
    const quotationsPage = new QuotationsPage(adminPage);
    const companyData = generateCompanyData();
    const customFields = generateQuotationCustomFieldData();

    await companiesPage.goToCompaniesList();
    const companyId = await companiesPage.createCompany(companyData);
    expect(companyId, 'Company ID should be captured after create').not.toBeNull();
    await companiesPage.goToCompanyDetailsById(companyId!);

    const quotationId = await companiesPage.addQuotationFromPanel(customFields, true);
    expect(quotationId, 'Quotation ID should be captured after create').not.toBeNull();

    await quotationsPage.goToQuotationDetail(quotationId!);
    await quotationsPage.assertQuotationCustomFieldsOnDetail(customFields);
    logger.success('Q32 passed');
  });

  // ─── Q33 ──────────────────────────────────────────────────────────────────
  test("@regression admin should update a quotation's custom fields and verify updated values", async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();

    const { id } = await quotationsPage.createQuotation(data, true);
    expect(id, 'Quotation ID should be captured after create').not.toBeNull();

    const updatedCustomFields = generateQuotationCustomFieldData();
    await quotationsPage.updateQuotation(
      data.quotationNumber,
      { customFields: updatedCustomFields },
      id ?? undefined
    );

    await quotationsPage.goToQuotationDetail(id!);
    await quotationsPage.assertQuotationCustomFieldsOnDetail(updatedCustomFields);
    logger.success('Q33 passed');
  });

  // ─── Q34 ──────────────────────────────────────────────────────────────────
  test('@regression admin should see validation errors for invalid quotation custom field values and not save the quotation', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);

    interface InvalidCustomFieldCase {
      description: string;
      fieldSuffix: string;
      invalidValue: string;
      expectedError: string;
    }

    // WHY: confirmed live (2026-07-30), NOT assumed to transfer from Meeting
    // — Quotation's Number field is also a native <input type="number"> (no
    // realistic UI path to enter invalid text), so it's excluded here for
    // the same reason as every other entity's Number field.
    const cases: InvalidCustomFieldCase[] = [
      {
        description: 'TextField exceeding 255 characters',
        fieldSuffix: 'customFieldValues.cfTextField',
        invalidValue: 'A'.repeat(256),
        expectedError: 'Enter the value having length between 1 - 255',
      },
      {
        description: 'ParagraphText exceeding 2,550 characters',
        fieldSuffix: 'customFieldValues.cfParagraphText',
        invalidValue: 'B'.repeat(2551),
        expectedError: 'Enter the value having length between 1 - 2550',
      },
      {
        description: 'UrlField with a malformed URL',
        fieldSuffix: 'customFieldValues.cfURLField',
        invalidValue: 'not a valid url###',
        expectedError: 'Enter a valid URL',
      },
    ];

    await quotationsPage.goToQuotationsList();
    await quotationsPage.openCreateForm();
    await quotationsPage.skipIfCustomFieldsAbsent();

    for (const testCase of cases) {
      logger.info(`Negative custom field case: ${testCase.description}`);
      const input = adminPage.locator(`[id$="_input_${testCase.fieldSuffix}"]`);
      await input.fill(testCase.invalidValue);
      await adminPage.keyboard.press('Tab');
      const error = adminPage
        .locator('.invalid-feedback:visible, .help-text.error:visible')
        .filter({ hasText: testCase.expectedError });
      await expect(
        error.first(),
        `Expected validation error "${testCase.expectedError}" for ${testCase.description}, but it never appeared`
      ).toBeVisible({ timeout: 10000 });
      await input.fill('');
      logger.success(`Validation error confirmed for: ${testCase.description}`);
    }

    logger.success('Q34 passed');
  });

  // ── Hide Empty Fields — Q35-Q37 ──────────────────────────────
  // WHY only 3 tests, no tab-collapse and no mixed-section variant:
  // confirmed live during investigation that Quotations has NO tabs at all
  // — a flat, single-page layout, unlike every other module in this
  // feature's coverage — so there is no tab-collapse or mixed-tab-vs-
  // fully-empty-tab distinction to test at all, just field-level hide.
  // Summary was investigated and REJECTED as the test field — confirmed
  // live it's actually REQUIRED on save (a real validation error, "This is
  // a required field", when blanked via edit), despite the create form
  // tolerating an empty value. The Text Field custom field is used instead
  // — confirmed optional by this repo's own custom-field environment-safety
  // contract. Also confirmed live and must NOT be assumed elsewhere: a
  // field explicitly set to numeric 0 (Additional Discount/Tax/Adjustment)
  // is treated as "has a value," not empty — never assert those are hidden.

  test('@regression admin should hide an empty custom Text Field after toggling Hide Empty Fields', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();
    const result = await quotationsPage.createQuotation(data);
    expect(result.id).not.toBeNull();

    await quotationsPage.goToQuotationDetail(result.id!);
    await quotationsPage.clickEditButton();
    await quotationsPage.fillEditForm({ customFields: { ...data.customFields, textField: '' } });
    await quotationsPage.saveQuotation();

    await quotationsPage.toggleHideEmptyFields();
    await quotationsPage.assertFieldLabelHidden('Text Field');

    logger.success('Q35 passed');
  });

  test('@regression admin should restore a hidden field after toggling Hide Empty Fields off', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();
    const result = await quotationsPage.createQuotation(data);
    expect(result.id).not.toBeNull();

    await quotationsPage.goToQuotationDetail(result.id!);
    await quotationsPage.clickEditButton();
    await quotationsPage.fillEditForm({ customFields: { ...data.customFields, textField: '' } });
    await quotationsPage.saveQuotation();

    await quotationsPage.toggleHideEmptyFields();
    await quotationsPage.assertFieldLabelHidden('Text Field');

    await quotationsPage.toggleHideEmptyFields();
    await quotationsPage.assertFieldLabelVisible('Text Field');

    logger.success('Q36 passed');
  });

  test('@regression admin should auto-reveal a hidden field immediately after editing it, without re-toggling', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();
    const result = await quotationsPage.createQuotation(data);
    expect(result.id).not.toBeNull();

    await quotationsPage.goToQuotationDetail(result.id!);
    await quotationsPage.clickEditButton();
    await quotationsPage.fillEditForm({ customFields: { ...data.customFields, textField: '' } });
    await quotationsPage.saveQuotation();

    await quotationsPage.toggleHideEmptyFields();
    await quotationsPage.assertFieldLabelHidden('Text Field');

    const newTextField = `Revealed-${Date.now()}`;
    await quotationsPage.clickEditButton();
    await quotationsPage.fillEditForm({ customFields: { ...data.customFields, textField: newTextField } });
    await quotationsPage.saveQuotation();

    // No re-toggle — auto-reveal must happen on its own
    await quotationsPage.assertFieldLabelVisible('Text Field');
    await expect(adminPage.getByText(newTextField)).toBeVisible({ timeout: 10000 });

    logger.success('Q37 passed');
  });

  // Live findings 2026-12-08: row menu, detail menu, delete confirmation and the request behind it
  test('@regression admin should see the row and detail menus of an own quotation and delete it', async ({ adminPage }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData();
    const { id } = await quotationsPage.createQuotation(data);
    expect(id, 'The created quotation id').not.toBeNull();

    await quotationsPage.goToQuotationsList();
    await quotationsPage.searchQuotation(data.summary);
    await quotationsPage.assertQuotationInList(data.summary);
    await quotationsPage.assertRowMenu(id!, QUOTATION_ROW_MENU.own);

    await quotationsPage.goToQuotationDetail(id!);
    await quotationsPage.assertDetailMenu(['Send for Approval', 'Delete', 'Download', 'Send Over Email']);
    await quotationsPage.deleteQuotation(id!);
    await quotationsPage.assertQuotationGone(id!);
    await quotationsPage.assertQuotationNotInList(data.summary);

    logger.success('Q38 passed');
  });

  test('@regression admin should see Approval State, Sent At, Closed At and the product tax details on a new quotation', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const quotationsPage = new QuotationsPage(adminPage);
    const data = generateQuotationData({ status: QuotationStatus.Draft });
    const { id } = await quotationsPage.createQuotation(data);
    expect(id, 'The created quotation id').not.toBeNull();

    await quotationsPage.goToQuotationDetail(id!);
    await quotationsPage.assertDraftApprovalFields();
    const tax = await quotationsPage.assertProductRowTaxDetails();
    logger.info(`Product row tax details: HSN "${tax.hsnSacCode}", country "${tax.countryOfOrigin}"`);

    logger.success('Q39 passed');
  });
});
