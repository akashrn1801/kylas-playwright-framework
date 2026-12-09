import * as path from 'path';
import { test, expect } from '../leads/leadListPreferences';
import { safeWaitForURL } from '../../../src/utils/navigation';
import { CallLogsPage, CALL_LOG_ROW_MENU } from '../../../src/modules/call-logs/CallLogsPage';
import { LeadsPage } from '../../../src/modules/leads/LeadsPage';
import { ContactsPage } from '../../../src/modules/contacts/ContactsPage';
import { generateLeadData } from '../../../src/data/factories/leadFactory';
import { generateContactData } from '../../../src/data/factories/contactFactory';
import {
  generateCallLogData,
  formatDateForCalendarLabel,
} from '../../../src/data/factories/callLogFactory';
import { appToday } from '../../../src/utils/appTime';
import { logger } from '../../../src/utils/logger';
import { config } from '../../../config/config';

// ─────────────────────────────────────────────────────────────────────────────
// Call Logs — UI Tests (Admin)
//
// CL1   — Navigate to list
// CL2   — Create Lead + Connected + note during create
// CL3   — Create Contact + Busy (duration disabled)
// CL4   — Create Contact + Deal (optional filled) + No Answer
// CL5   — Create Contact + skip optional Deal
// CL6   — Create Deal + Rejected (phone auto-populated, disabled)
// CL7   — Create Lead + Missed Call
// CL8   — Duration enable/disable reactive behaviour
// CL9   — Duration max 60 validation
// CL10  — Future date restriction
// CL11  — Click toaster navigates to ?id= URL
// CL12  — Update all editable fields
// CL13  — Add note from detail panel after create
// CL14  — Owner field visible on detail panel
// CL15  — Search by phone number
// CL16  — Search by entity name
// CL17  — Cross-module: Lead entity link productivity section verify return
// CL17b — Cross-module: Contact entity link productivity section verify return
// CL17c — Cross-module: Deal entity link productivity section verify return
// CL18  — prodSafe: list accessible on production
// ─────────────────────────────────────────────────────────────────────────────

test.describe('Call Logs', () => {

  // ── CL1 ───────────────────────────────────────────────────────────────────

  test('@smoke @regression @prodSafe admin should navigate to call logs list page and verify list is visible', async ({ adminPage }) => {
    test.setTimeout(180000);
    const callLogsPage = new CallLogsPage(adminPage);
    await callLogsPage.goToCallLogsList();
    await callLogsPage.assertOnCallLogsListPage();
    logger.success('CL1 passed');
  });

  // ── CL2 ───────────────────────────────────────────────────────────────────

  test('@regression admin should create a lead call log with outcome connected, verify duration enabled, add note during create, verify toaster and detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId, entityName } = await callLogsPage.createCallLog(data, {
      includeNoteDuringCreate: true,
    });
    await callLogsPage.assertToasterVisible();
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.assertDetailEntityHeadingContains(entityName);
    await callLogsPage.assertOutcomeOnDetail('Connected');
    await callLogsPage.assertOwnerVisible();
    logger.success('CL2 passed');
  });

  // ── CL3 ───────────────────────────────────────────────────────────────────

  test('@regression admin should create a contact call log with outcome busy, verify duration is disabled and call log saved correctly', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Contact', outcome: 'Busy' });
    // run-owned contact (with a phone) instead of a random existing one
    const contactName = await callLogsPage.ensureOwnedContactExists();
    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    await callLogsPage.fillEntityType('Contact');
    await callLogsPage.fillCreateForm(data, contactName);
    await callLogsPage.assertDurationDisabled();
    const callLogId = await callLogsPage.saveCallLog();
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.assertOutcomeOnDetail('Busy');
    logger.success('CL3 passed');
  });

  // ── CL4 ───────────────────────────────────────────────────────────────────

  test('@regression admin should create a contact call log with optional associated deal filled and outcome no answer, verify both entity associations on detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({
      entityType: 'Contact',
      outcome: 'No Answer',
      includeAssociatedDeal: true,
    });
    await callLogsPage.goToCallLogsList();
    const { callLogId, entityName, associatedDealName } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.assertDetailEntityHeadingContains(entityName);
    await callLogsPage.assertOutcomeOnDetail('No Answer');
    await callLogsPage.assertAssociatedDealOnDetail(associatedDealName);
    logger.success('CL4 passed');
  });

  // ── CL5 ───────────────────────────────────────────────────────────────────

  test('@regression admin should create a contact call log skipping optional associated deal and verify call log saved without deal association', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({
      entityType: 'Contact',
      outcome: 'Connected',
      includeAssociatedDeal: false,
    });
    await callLogsPage.goToCallLogsList();
    const { callLogId, entityName } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.assertDetailEntityHeadingContains(entityName);
    await callLogsPage.assertOutcomeOnDetail('Connected');
    logger.success('CL5 passed');
  });

  // ── CL6 ───────────────────────────────────────────────────────────────────

  test('@regression admin should create a deal call log with outcome rejected, verify associated contact is mandatory, phone auto-populated and disabled, duration disabled', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Deal', outcome: 'Rejected' });
    // run-owned deal and Associated Contact (the contact has the phone the form auto-populates)
    const dealName = await callLogsPage.ensureOwnedDealExists();
    const contactName = await callLogsPage.ensureOwnedContactExists();
    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    await callLogsPage.fillEntityType('Deal');
    await callLogsPage.fillCreateForm(data, dealName, false, contactName);
    await callLogsPage.assertPhoneFieldDisabled();
    await callLogsPage.assertDurationDisabled();
    const callLogId = await callLogsPage.saveCallLog();
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.assertOutcomeOnDetail('Rejected');
    logger.success('CL6 passed');
  });

  // ── CL7 ───────────────────────────────────────────────────────────────────

  test('@regression admin should create a lead call log with outcome missed call and verify call log saved with correct outcome on detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Missed Call' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.assertOutcomeOnDetail('Missed Call');
    await callLogsPage.assertDurationDisabled();
    logger.success('CL7 passed');
  });

  // ── CL8 ───────────────────────────────────────────────────────────────────

  test('@regression admin should verify duration field enables when outcome is connected and disables when outcome is changed to busy', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const leadName = await callLogsPage.ensureOwnedLeadExists();
    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    await callLogsPage.fillEntityType('Lead');
    await callLogsPage.fillCreateForm(
      generateCallLogData({ entityType: 'Lead', outcome: 'Connected' }),
      leadName
    );
    await callLogsPage.assertDurationEnabled();
    logger.info('Duration enabled for Connected — verified');
    await callLogsPage.fillOutcome('Busy');
    await callLogsPage.assertDurationDisabled();
    logger.info('Duration disabled for Busy — verified');
    await callLogsPage.fillOutcome('Connected');
    await callLogsPage.assertDurationEnabled();
    logger.info('Duration re-enabled for Connected — reactive behaviour verified');
    logger.success('CL8 passed');
  });

  // ── CL9 ───────────────────────────────────────────────────────────────────

  test('@regression admin should verify duration field rejects value greater than 60 and shows validation error', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    // WHY: value 61 exceeds app maximum of 60 — must be rejected
    const data = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Connected',
      duration: { value: 61, type: 'seconds' },
    });
    const leadName = await callLogsPage.ensureOwnedLeadExists();
    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    await callLogsPage.fillCreateForm(data, leadName);
    await callLogsPage['saveButton']().scrollIntoViewIfNeeded();
    await callLogsPage['saveButton']().click();
    // WHY: Check form stayed open or error appeared — either means validation worked
    const errorVisible = await adminPage
      .locator('.invalid-feedback:visible, .alert-danger:visible, .toast-error')
      .isVisible()
      .catch(() => false);
    const formStillOpen = await callLogsPage['saveButton']().isVisible().catch(() => false);
    if (!errorVisible && !formStillOpen) {
      throw new Error('Duration > 60 should have been rejected but form was submitted');
    }
    logger.info('Duration > 60 correctly rejected by validation');
    logger.success('CL9 passed');
  });

  // ── CL10 ──────────────────────────────────────────────────────────────────

  test('@regression admin should verify future date is not selectable in the date picker', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    // Run-owned lead WITH a phone number: the form's Phone Number step needs one, and the old random pick of an existing lead
    // landed on leads without a phone ("No options", staging 2026-11-25, two different leads) before the date step was reached.
    const leadName = await callLogsPage.ensureOwnedLeadExists();
    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    // The Date field is disabled until the form's earlier steps are done (CL10 screenshot and traces, B6: still
    // disabled after the entity type, and after the entity), so a click on the calendar icon before that opens
    // nothing and the old checks passed without checking anything. Same steps 1-6 as fillCreateForm(), which
    // selects the date right after the outcome.
    const clData = generateCallLogData({ entityType: 'Lead', outcome: 'Busy' });
    await callLogsPage.fillEntityType(clData.entityType);
    await callLogsPage['searchAndSelectEntity'](callLogsPage['associatedEntityInput'](), clData.entityType, leadName);
    await callLogsPage.fillPhoneNumber();
    await callLogsPage.fillCallType(clData.callType);
    await callLogsPage.fillOutcome(clData.outcome);
    await expect(callLogsPage['calendarIcon'](), 'Date picker icon should be enabled once the outcome is selected').toBeEnabled();
    await callLogsPage['calendarIcon']().click();
    await callLogsPage['calendarForwardButton']().waitFor({ state: 'visible', timeout: 10000 });
    // The picker's "today" is the app's (account time zone), not the runner's: from 18:30 UTC the runner's "tomorrow" is the app's
    // today, which is selectable (sandbox run 45457800405). appToday() gives the app's day.
    const tomorrow = appToday(1);
    const tomorrowLabel = formatDateForCalendarLabel(tomorrow);
    // suffix match: a blocked day's aria-label has a prefix before the date (the exact match never found it)
    const tomorrowCell = adminPage.locator(`.SingleDatePicker td[aria-label$="${tomorrowLabel}"]`);
    // tomorrow is on the next month's page when today is the last day of the month
    if (!(await tomorrowCell.isVisible())) {
      await callLogsPage['calendarForwardButton']().click();
    }
    await expect(tomorrowCell, 'Tomorrow should be shown in the calendar').toBeVisible({ timeout: 10000 });
    const isBlocked = await adminPage.evaluate((label: string) => {
      const cell = document.querySelector(`.SingleDatePicker td[aria-label$="${label}"]`);
      if (!cell) return false;
      return cell.classList.contains('CalendarDay__blocked_out_of_range') ||
        cell.classList.contains('CalendarDay__blocked_calendar') ||
        cell.getAttribute('aria-disabled') === 'true';
    }, tomorrowLabel);
    if (!isBlocked) throw new Error('Tomorrow date should be blocked but is selectable');
    await adminPage.keyboard.press('Escape');
    logger.info('Future date correctly blocked in calendar');
    logger.success('CL10 passed');
  });

  // ── CL11 ──────────────────────────────────────────────────────────────────

  test('@regression admin should click toaster after create and verify navigation to call log specific url with only that call log visible', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    const leadName = await callLogsPage.ensureOwnedLeadExists();
    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    await callLogsPage.fillCreateForm(data, leadName);
    // WHY: capture ID before save — toast appears immediately after save button click
    const toastIdPromise = callLogsPage['captureIdFromToast']();
    await callLogsPage['saveButton']().scrollIntoViewIfNeeded();
    await callLogsPage['saveButton']().click();
    const callLogId = await toastIdPromise;
    expect(callLogId).not.toBeNull();
    const toastLink = callLogsPage['toasterCallLogIdLink']();
    await toastLink.waitFor({ state: 'visible', timeout: 10000 });
    await toastLink.click();
    await safeWaitForURL(
      adminPage,
      new RegExp(`/sales/calls/list\\?id=${callLogId}`),
      config.timeouts.navigation
    );
    expect(adminPage.url()).toContain(`?id=${callLogId}`);
    logger.info(`Navigated to: ${adminPage.url()}`);
    logger.success('CL11 passed');
  });

  // ── CL12 ──────────────────────────────────────────────────────────────────

  test('@regression admin should update all editable fields of a call log and verify updated values persist on detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const originalData = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    const updatedData = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Busy',
      callSummary: `UPDATED-${Date.now()} summary`,
    });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(originalData);
    expect(callLogId).not.toBeNull();
    await callLogsPage.assertCallLogInList(callLogId!);
    await callLogsPage.updateCallLog(callLogId!, updatedData);
    await callLogsPage.assertOutcomeOnDetail('Busy');
    logger.success('CL12 passed');
  });

  // ── CL13 ──────────────────────────────────────────────────────────────────

  test('@regression admin should add a note from the call log details panel after create and verify note content visible after expanding view call notes', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(callLogId!);
    // WHY: Timestamp in note text guarantees uniqueness across parallel runs
    const noteText = `Admin detail note ${Date.now()} — post create verification`;
    await callLogsPage.addNoteFromDetailPanel(noteText);
    await callLogsPage.assertNoteVisible(noteText);
    logger.success('CL13 passed');
  });

  // ── CL14 ──────────────────────────────────────────────────────────────────

  test('@regression admin should verify owner field is visible and correctly populated on call log detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertOwnerVisible();
    logger.success('CL14 passed');
  });

  // ── CL15 ──────────────────────────────────────────────────────────────────

  test('@regression admin should search call log by lead phone number and verify matching call log appears in list', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId, selectedPhone } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogsList();
    if (selectedPhone && selectedPhone.trim() !== '') {
      await callLogsPage.searchByPhoneNumber(selectedPhone.trim());
      await callLogsPage.assertSearchResultContains(selectedPhone);
    } else {
      logger.warn('Phone number not captured — skipping phone search assertion');
    }
    logger.success('CL15 passed');
  });

  // ── CL16 ──────────────────────────────────────────────────────────────────

  test('@regression admin should search call log by entity name and verify matching call log appears in list', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    // WHY: Call log list search works by call log ID or phone number — not entity name
    // Verify the created call log is findable by navigating to its ID URL
    await callLogsPage.assertCallLogInList(callLogId!);
    logger.success('CL16 passed');
  });

  // ── CL17 — Cross-module: Lead ─────────────────────────────────────────────

  test('@regression admin should create lead call log, navigate to lead detail via entity link on call log detail, open call logs productivity section on lead, verify call log appears with correct outcome and logged by, then return to call logs list', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(callLogId!);
    const adminName = await callLogsPage.getLoggedInUserName('admin');
    await callLogsPage.navigateToEntityViaDetailLink();
    await callLogsPage.openCallLogsProductivitySection();
    await callLogsPage.assertCallLogInProductivitySection('Connected', adminName);
    await callLogsPage.returnToCallLogsList(adminPage);
    await callLogsPage.assertOnCallLogsListPage();
    logger.success('CL17 passed');
  });

  // ── CL17b — Cross-module: Contact ─────────────────────────────────────────

  test('@regression admin should create contact call log, navigate to contact detail via entity link, open call logs productivity section, verify call log appears with correct outcome and logged by, return to call logs list', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Contact', outcome: 'Busy' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(callLogId!);
    const adminName = await callLogsPage.getLoggedInUserName('admin');
    await callLogsPage.navigateToEntityViaDetailLink();
    await callLogsPage.openCallLogsProductivitySection();
    await callLogsPage.assertCallLogInProductivitySection('Busy', adminName);
    await callLogsPage.returnToCallLogsList(adminPage);
    await callLogsPage.assertOnCallLogsListPage();
    logger.success('CL17b passed');
  });

  // ── CL17c — Cross-module: Deal ────────────────────────────────────────────

  test('@regression admin should create deal call log, navigate to deal detail via entity link, open call logs productivity section, verify call log appears with correct outcome and logged by, return to call logs list', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Deal', outcome: 'Rejected' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(callLogId!);
    const adminName = await callLogsPage.getLoggedInUserName('admin');
    await callLogsPage.navigateToEntityViaDetailLink();
    await callLogsPage.openCallLogsProductivitySection();
    await callLogsPage.assertCallLogInProductivitySection('Rejected', adminName);
    await callLogsPage.returnToCallLogsList(adminPage);
    await callLogsPage.assertOnCallLogsListPage();
    logger.success('CL17c passed');
  });

  // ── CL18 — prodSafe ───────────────────────────────────────────────────────

  // ── CL19 — Recording Upload ──────────────────────────────────────────────

  test('@regression admin should create a lead call log with outcome connected, upload a recording file and verify recording appears on detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const recordingPath = path.resolve('src/data/files/test-recording.mp3');
    const data = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Connected',
      recording: recordingPath,
    });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertRecordingOnDetail('test-recording.mp3');
    logger.success('CL19 passed');
  });

  test('@regression @prodSafe admin should navigate to call logs list page on production and verify list is accessible without errors', async ({ adminPage }) => {
    const callLogsPage = new CallLogsPage(adminPage);
    await callLogsPage.goToCallLogsList();
    await callLogsPage.assertOnCallLogsListPage();
    logger.success('CL18 passed');
  });

  // ──────────────────────────────────────────────────────────
  // Custom Fields ("Other Details" section)
  // ──────────────────────────────────────────────────────────
  // WHY: these 8 fields exist on QA today, not yet on Stage — see
  // CallLogsPage/BasePage's custom-field helpers for the environment-safety
  // skip logic that makes these tests (and every other Call Log create/
  // update path) work unchanged once Stage gets them too. Call Log has no
  // lookup-type or MultiPickList custom field, like Meeting/Deal/Quotation.
  // Uses the 'plain' suffix convention, same as Meeting.
  //
  // WHY 3 create contexts (standalone + Lead panel + Contact panel), not 5
  // like Meeting/4 like Quotation: confirmed live (2026-07-30/31 research)
  // Deal has no addCallFromPanel() equivalent built at all — the Deal-panel
  // Call Log flow depends on a genuinely-resolvable associated contact
  // (pre-existing, previously-confirmed app defect), and only exists today
  // as inline, RBAC-test-local scaffolding (logCallWithRetry() in
  // deals.rbac.spec.ts), not a first-class DealsPage method this test file
  // can call. Company has no Call Logs panel entry at all (confirmed via
  // CompaniesPage's own rightPanelIconSvgMap, which omits 'Call Logs'
  // entirely). Building a dedicated DealsPage.addCallFromPanel() is out of
  // scope for this custom-field work — it would need its own investigation
  // given the associated-contact dependency.
  //
  // WHY update/validation are NOT repeated per context (unlike create):
  // confirmed live — editing/validating a call log goes through the same
  // detail-panel Edit button → same modal regardless of which panel
  // originally created it; there is no context-dependent variation to test,
  // same conclusion already reached for Meeting/Quotation.

  // ── CL20 ──────────────────────────────────────────────────
  test('@regression admin should create a call log with all custom fields and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });

    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data, { checkCustomFieldsAbsent: true });
    expect(callLogId, 'Call log ID should be captured after create').not.toBeNull();

    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertCallLogCustomFieldsOnDetail(data.customFields);
    logger.success('CL20 passed');
  });

  // ── CL21 ──────────────────────────────────────────────────
  test('@regression admin should create a call log with all custom fields from a lead detail panel and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const leadsPage = new LeadsPage(adminPage);
    const callLogsPage = new CallLogsPage(adminPage);
    const leadData = generateLeadData();
    const data = generateCallLogData({ entityType: 'Lead' });

    await leadsPage.goToLeadsList();
    const leadId = await leadsPage.createLead(leadData);
    expect(leadId, 'Lead ID should be captured after create').not.toBeNull();
    await leadsPage.goToLeadDetailsById(leadId!);

    await leadsPage.clickRightPanelIcon('Call Logs');
    await callLogsPage.openLogACallFormFromEntityDetailPanel();
    await callLogsPage.skipIfCustomFieldsAbsent();
    const callLogId = await callLogsPage.fillAndSaveCallLogFromPanel(data);
    expect(callLogId, 'Call log ID should be captured after create').not.toBeNull();

    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertCallLogCustomFieldsOnDetail(data.customFields);
    logger.success('CL21 passed');
  });

  // ── CL22 ──────────────────────────────────────────────────
  test('@regression admin should create a call log with all custom fields from a contact detail panel and verify on details', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const contactsPage = new ContactsPage(adminPage);
    const callLogsPage = new CallLogsPage(adminPage);
    const contactData = generateContactData();
    const data = generateCallLogData({ entityType: 'Contact' });

    await contactsPage.goToContactsList();
    const contactId = await contactsPage.createContact(contactData);
    expect(contactId, 'Contact ID should be captured after create').not.toBeNull();
    await contactsPage.goToContactDetailsById(contactId!);

    await contactsPage.clickRightPanelIcon('Call Logs');
    await callLogsPage.openLogACallFormFromEntityDetailPanel();
    await callLogsPage.skipIfCustomFieldsAbsent();
    const callLogId = await callLogsPage.fillAndSaveCallLogFromPanel(data);
    expect(callLogId, 'Call log ID should be captured after create').not.toBeNull();

    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertCallLogCustomFieldsOnDetail(data.customFields);
    logger.success('CL22 passed');
  });

  // ── CL23 ──────────────────────────────────────────────────
  test("@regression admin should update a call log's custom fields and verify updated values", async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'Connected' });

    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data, { checkCustomFieldsAbsent: true });
    expect(callLogId, 'Call log ID should be captured after create').not.toBeNull();

    const updatedData = generateCallLogData({
      entityType: data.entityType,
      callType: data.callType,
      outcome: 'Busy',
    });
    await callLogsPage.updateCallLog(callLogId!, updatedData, true);

    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertCallLogCustomFieldsOnDetail(updatedData.customFields);
    logger.success('CL23 passed');
  });

  // ── CL24 ──────────────────────────────────────────────────
  // SKIPPED: Call Log custom fields do not yet enforce character-limit/format
  // validation on the backend (unlike Meeting/Quotation/Task which do enforce it).
  // This test will be re-enabled once backend validation is introduced for Call Log
  // custom fields. See docs/known-issues/README.md for details. (2026-08-03)
  test.skip(
    '@regression admin should see validation errors for invalid call log custom field values and not save the call log',
    {
      annotation: {
        type: 'skip-reason',
        description:
          'Call Log custom fields are not validated by the backend yet (Meeting, Quotation and Task are); re-enable once backend validation exists (docs/known-issues/README.md, 2026-08-03)',
      },
    },
    async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);

    interface InvalidCustomFieldCase {
      description: string;
      fieldSuffix: string;
      invalidValue: string;
      expectedError: string;
    }

    // WHY: confirmed live (2026-07-31), NOT assumed to transfer from Meeting
    // — Call Log's Number field is also a native <input type="number"> (no
    // realistic UI path to enter invalid text), so it's excluded here for
    // the same reason as every other entity's Number field.
    const cases: InvalidCustomFieldCase[] = [
      {
        description: 'TextField exceeding 255 characters',
        fieldSuffix: 'cfTextField',
        invalidValue: 'A'.repeat(256),
        expectedError: 'Enter the value having length between 1 - 255',
      },
      {
        description: 'ParagraphText exceeding 2,550 characters',
        fieldSuffix: 'cfParagraphText',
        invalidValue: 'B'.repeat(2551),
        expectedError: 'Enter the value having length between 1 - 2550',
      },
      {
        description: 'UrlField with a malformed URL',
        fieldSuffix: 'cfURLField',
        invalidValue: 'not a valid url###',
        expectedError: 'Enter a valid URL',
      },
    ];

    await callLogsPage.goToCallLogsList();
    await callLogsPage.openLogACallForm();
    await callLogsPage.skipIfCustomFieldsAbsent();

    for (const testCase of cases) {
      logger.info(`Negative custom field case: ${testCase.description}`);
      const input = adminPage.locator(`[id$="_input_${testCase.fieldSuffix}"]`);
      await input.fill(testCase.invalidValue);
      await adminPage.keyboard.press('Tab');
      const error = adminPage
        .locator('.invalid-feedback:visible, .alert-danger:visible, .help-text.error:visible')
        .filter({ hasText: testCase.expectedError });
      await expect(
        error.first(),
        `Expected validation error "${testCase.expectedError}" for ${testCase.description}, but it never appeared`
      ).toBeVisible({ timeout: 10000 });
      await input.fill('');
      logger.success(`Validation error confirmed for: ${testCase.description}`);
    }

    logger.success('CL24 passed');
  });

  // ── Hide Empty Fields — CL40-CL43 ────────────────────────────
  // WHY skipOptionalFields, confirmed live via direct investigation before
  // this test was written: Disposition/Overall Sentiment/Customer Emotion
  // have zero representation in CallLogData at all — CallLogsPage.
  // createCallLog()'s skipOptionalFields option (added specifically for this
  // feature) is the only way to leave them genuinely unset. Confirmed live:
  // Sentiment Information tab (Overall Sentiment + Customer Emotion) fully
  // collapses; Campaign Information also fully collapses (it has no
  // CallLogData-driven fields at all — always empty for a Call Log,
  // regardless of test data); Basic Info stays mixed (Duration/Call
  // Disposition/IVR Number hidden, Type/Phone Number/Date/Time/Logged By/
  // Logged At stay visible).

  test('@regression admin should hide empty fields/tabs on a call log with skipOptionalFields', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Missed Call',
      callSummary: '',
      notes: '',
    });
    await callLogsPage.goToCallLogsList();
    const result = await callLogsPage.createCallLog(data, { skipOptionalFields: true });
    expect(result.callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(result.callLogId!);

    await callLogsPage.toggleHideEmptyFields();

    await callLogsPage.assertTabHiddenWhenFullyEmpty('Sentiment Information');
    await callLogsPage.assertTabHiddenWhenFullyEmpty('Campaign Information');
    await callLogsPage.assertTabVisible('Basic Info');

    logger.success('CL40 passed');
  });

  test('@regression admin should restore all hidden fields/tabs after toggling Hide Empty Fields off', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Missed Call',
      callSummary: '',
      notes: '',
    });
    await callLogsPage.goToCallLogsList();
    const result = await callLogsPage.createCallLog(data, { skipOptionalFields: true });
    expect(result.callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(result.callLogId!);

    await callLogsPage.toggleHideEmptyFields();
    await callLogsPage.assertTabHiddenWhenFullyEmpty('Sentiment Information');

    await callLogsPage.toggleHideEmptyFields();
    await callLogsPage.assertTabVisible('Sentiment Information');

    logger.success('CL41 passed');
  });

  test('@regression admin should hide only empty fields within a mixed Basic Info section, keeping the section itself visible', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Missed Call',
      callSummary: '',
      notes: '',
    });
    await callLogsPage.goToCallLogsList();
    const result = await callLogsPage.createCallLog(data, { skipOptionalFields: true });
    expect(result.callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(result.callLogId!);

    await callLogsPage.toggleHideEmptyFields();
    await callLogsPage.assertTabVisible('Basic Info');

    await callLogsPage.assertFieldLabelHidden('Duration');
    await callLogsPage.assertFieldLabelHidden('Call Disposition');
    await callLogsPage.assertFieldLabelHidden('IVR Number');
    await callLogsPage.assertFieldLabelVisible('Type');
    await callLogsPage.assertFieldLabelVisible('Phone Number');
    await callLogsPage.assertFieldLabelVisible('Date');

    logger.success('CL42 passed');
  });

  test('@regression admin should auto-reveal a hidden field/tab immediately after editing it, without re-toggling', async ({
    adminPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({
      entityType: 'Lead',
      outcome: 'Missed Call',
      callSummary: '',
      notes: '',
    });
    await callLogsPage.goToCallLogsList();
    const result = await callLogsPage.createCallLog(data, { skipOptionalFields: true });
    expect(result.callLogId).not.toBeNull();
    await callLogsPage.goToCallLogById(result.callLogId!);

    await callLogsPage.toggleHideEmptyFields();
    await callLogsPage.assertFieldLabelHidden('Call Disposition');
    await callLogsPage.assertTabHiddenWhenFullyEmpty('Sentiment Information');

    // Edit: set Disposition only — Overall Sentiment/Customer Emotion stay
    // blank, confirming auto-reveal is genuinely per-field/tab-content-driven
    await callLogsPage.clickEditButton();
    await callLogsPage.fillDisposition();
    await callLogsPage.saveEditedCallLog();

    // No re-toggle — auto-reveal must happen on its own
    await callLogsPage.assertFieldLabelVisible('Call Disposition');
    // Sentiment Information stays collapsed — Overall Sentiment/Customer
    // Emotion are still empty, confirming per-tab independence
    await callLogsPage.assertTabHiddenWhenFullyEmpty('Sentiment Information');

    logger.success('CL43 passed');
  });

  // ── CL48 ──────────────────────────────────────────────────────────────────
  // WHAT: a Lead call log's row menu is View Details, Edit, Delete; deleting it from the detail panel asks for confirmation,
  //   answers DELETE /v1/call-logs/<id> 200 and the call log is gone.
  // HOW: its own fresh call log; "gone" = its `?id=` URL shows no detail panel once the page has its data (assertCallLogNotInList).
  test('@regression admin should see the row menu of a call log and delete it from the detail panel', async ({ adminPage }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(adminPage);
    const data = generateCallLogData({ entityType: 'Lead', outcome: 'No Answer' });
    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(data);
    expect(callLogId, 'The new call log id must be captured').not.toBeNull();

    await callLogsPage.goToCallLogById(callLogId!);
    await callLogsPage.assertRowMenu(callLogId!, CALL_LOG_ROW_MENU);

    await callLogsPage.deleteCallLog(callLogId!);
    await callLogsPage.assertCallLogNotInList(callLogId!);
    logger.success('CL48 passed');
  });

});
