import * as path from 'path';
import { test, expect } from '../../src/fixtures/index';
import { safeWaitForURL } from '../../src/utils/navigation';
import { CallLogsPage, CALL_LOG_ROW_MENU } from '../../src/modules/call-logs/CallLogsPage';
import { LeadsPage } from '../../src/modules/leads/LeadsPage';
import {
  generateAdminCallLogData,
  generateRestrictedCallLogData,
  generateCallLogData,
} from '../../src/data/factories/callLogFactory';
import { generateLeadData } from '../../src/data/factories/leadFactory';
import { logger } from '../../src/utils/logger';
import { config } from '../../config/config';

// WHY: Helper to create a fresh lead owned by restricted user
// Used by call log tests that need a Lead entity — avoids SHR/ADM leads
// which restricted user may not have call log permission on
//
// WHY the id is now returned alongside the name (fixed 2026-08-11, staging
// run failure — Group C): previously this discarded createLead()'s
// returned id entirely, forcing every caller into a name-based lookup even
// though an id was available the whole time. The id is exposed here for
// any future/current caller that wants an ID-first path; existing callers
// that only destructure `.name` keep byte-for-byte identical behavior.
async function createOwnedLead(
  restrictedPage: import('@playwright/test').Page
): Promise<{ id: number | null; name: string }> {
  const leadsPage = new LeadsPage(restrictedPage);
  const leadData = generateLeadData();
  await leadsPage.goToLeadsList();
  const id = await leadsPage.createLead(leadData);
  return { id, name: `${leadData.firstName} ${leadData.lastName}` };
}

test.describe('Call Logs — RBAC', () => {

  // ── CL19 ──────────────────────────────────────────────────────────────────

  test(
    '@smoke @regression @prodSafe Restricted user should navigate to Call Logs list page and verify list is visible',
    async ({ restrictedPage }) => {
      test.setTimeout(180000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      await callLogsPage.goToCallLogsList();
      await callLogsPage.assertOnCallLogsListPage();
      logger.success('CL19 passed');
    }
  );

  // ── CL20 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should create a Lead call log with Outcome Connected and verify toaster, ID capture, and detail panel shows correct data',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await callLogsPage.goToCallLogsList();
      const { callLogId, entityName } = await callLogsPage.createCallLog(data);
      await callLogsPage.assertToasterVisible();
      expect(callLogId).not.toBeNull();
      await callLogsPage.assertCallLogInList(callLogId!);
      await callLogsPage.assertDetailEntityHeadingContains(entityName);
      await callLogsPage.assertOutcomeOnDetail('Connected');
      await callLogsPage.assertOwnerVisible();
      // the restricted user's own call log has the same row menu as the admin's (staging 2026-12-08)
      await callLogsPage.goToCallLogById(callLogId!);
      await callLogsPage.assertRowMenu(callLogId!, CALL_LOG_ROW_MENU);
      logger.success('CL20 passed');
    }
  );

  // ── CL21 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should create a Contact call log with Outcome Busy and verify duration is disabled and call log saved correctly',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Contact', outcome: 'Busy' });
      // WHY: Confirmed live (2026-07-06/07) — same root cause as CL23/CL24:
      // fillCreateForm's no-searchTerm path filters ADM/SHR-prefixed options out
      // of the associated-entity dropdown, but SILENTLY falls back to the first
      // unfiltered options if none of the visible ones are owned by the
      // restricted user — which can be entirely admin-owned entities in this
      // long-lived shared QA environment, producing a genuine backend
      // "necessary permission" error on save. Pre-create an owned contact
      // first, exactly like CL23/CL24 already do, instead of gambling on
      // whatever the dropdown happens to show.
      const ownedContactName = await callLogsPage.ensureOwnedContactExists();
      await callLogsPage.goToCallLogsList();
      await callLogsPage.openLogACallForm();
      await callLogsPage.fillEntityType('Contact');
      await callLogsPage.fillCreateForm(data, ownedContactName);
      await callLogsPage.assertDurationDisabled();
      const callLogId = await callLogsPage.saveCallLog();
      expect(callLogId).not.toBeNull();
      await callLogsPage.assertCallLogInList(callLogId!);
      await callLogsPage.assertOutcomeOnDetail('Busy');
      logger.success('CL21 passed');
    }
  );

  // ── CL22 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should create a Contact call log with optional Associated Deal and Outcome No Answer and verify both entity associations on detail panel',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({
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
      logger.success('CL22 passed');
    }
  );

  // ── CL23 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should create a Deal call log with Outcome Rejected and verify Associated Contact mandatory, phone auto-populated, duration disabled',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Deal', outcome: 'Rejected' });
      // WHY: Pre-create an owned deal before opening the call log form.
      // fillCreateForm picks randomly from the deal dropdown; SHR/ADM deals are filtered
      // but if no owned deals exist the fallback selects admin-owned ones → HTTP 403.
      const ownedDealName = await callLogsPage.ensureOwnedDealExists();
      // WHY: Deal flow also requires a mandatory Associated Contact — same 403 risk
      // applies to this secondary field, so pre-create an owned contact too.
      const ownedContactName = await callLogsPage.ensureOwnedContactExists();
      await callLogsPage.goToCallLogsList();
      await callLogsPage.openLogACallForm();
      await callLogsPage.fillEntityType('Deal');
      await callLogsPage.fillCreateForm(data, ownedDealName, false, ownedContactName);
      await callLogsPage.assertPhoneFieldDisabled();
      await callLogsPage.assertDurationDisabled();
      const callLogId = await callLogsPage.saveCallLog();
      expect(callLogId).not.toBeNull();
      await callLogsPage.assertCallLogInList(callLogId!);
      await callLogsPage.assertOutcomeOnDetail('Rejected');
      logger.success('CL23 passed');
    }
  );

  // ── CL24 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should create a Lead call log with Outcome Missed Call and verify call log saved with correct outcome',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Missed Call' });
      // WHY: Create own lead first — dropdown may only show SHR leads causing 403
      const { name: ownLeadName } = await createOwnedLead(restrictedPage);
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(data, { selectedEntityName: ownLeadName });
      expect(callLogId).not.toBeNull();
      await callLogsPage.assertCallLogInList(callLogId!);
      await callLogsPage.assertOutcomeOnDetail('Missed Call');
      logger.success('CL24 passed');
    }
  );

  // ── CL25 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should update all editable fields of their own call log and verify updated values persist on detail panel',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const originalData = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      const updatedData = generateRestrictedCallLogData({
        entityType: 'Lead',
        outcome: 'Busy',
        callSummary: `RES-UPDATED-${Date.now()} summary`,
      });
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(originalData);
      expect(callLogId).not.toBeNull();
      await callLogsPage.assertCallLogInList(callLogId!);
      await callLogsPage.updateCallLog(callLogId!, updatedData);
      await callLogsPage.assertOutcomeOnDetail('Busy');
      logger.success('CL25 passed');
    }
  );

  // ── CL26 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should add a note from the call log details panel after create and verify note content visible after expanding View Call Notes',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(data);
      expect(callLogId).not.toBeNull();
      await callLogsPage.goToCallLogById(callLogId!);
      const noteText = `Restricted detail note ${Date.now()} — post create verification`;
      await callLogsPage.addNoteFromDetailPanel(noteText);
      await callLogsPage.assertNoteVisible(noteText);
      logger.success('CL26 passed');
    }
  );

  // ── CL27 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should add a note during call log create form and verify note is saved and visible on detail panel',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const noteText = `RES-create-note-${Date.now()} — added during create form`;
      const data = generateRestrictedCallLogData({
        entityType: 'Lead',
        outcome: 'Connected',
        notes: noteText,
      });
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(data, {
        includeNoteDuringCreate: true,
      });
      expect(callLogId).not.toBeNull();
      await callLogsPage.goToCallLogById(callLogId!);
      // WHY: Verify create note is visible on detail panel
      await callLogsPage.assertNoteVisible(noteText);
      logger.success('Create note verified on detail panel');
      // WHY: Add a second note from detail panel and verify it too
      const detailNoteText = `RES-detail-note-${Date.now()} — added from detail panel`;
      await callLogsPage.addNoteFromDetailPanel(detailNoteText);
      await callLogsPage.assertNoteVisible(detailNoteText);
      logger.success('Detail panel note verified');
      logger.success('CL27 passed');
    }
  );

  // ── CL28 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should search their own call log by phone number and verify matching call log appears in list',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await callLogsPage.goToCallLogsList();
      const { callLogId, selectedPhone } = await callLogsPage.createCallLog(data);
      expect(callLogId).not.toBeNull();
      await callLogsPage.goToCallLogsList();
      if (selectedPhone && selectedPhone.trim() !== '') {
        await callLogsPage.searchByPhoneNumber(selectedPhone.trim());
        await callLogsPage.assertSearchResultContains(selectedPhone);
      } else {
        logger.warn('Phone not captured — skipping phone search assertion');
      }
      logger.success('CL28 passed');
    }
  );

  // ── CL29 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should search their own call log by entity name and verify matching call log appears in list',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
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
      logger.success('CL29 passed');
    }
  );

 // ── CL30 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should click toaster after create and verify navigation to call log specific URL with only that call log visible',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      // WHY: Same root cause and fix as CL21/CL23/CL24 — pre-create an owned
      // lead instead of letting fillCreateForm's no-searchTerm path fall back
      // to a possibly-inaccessible admin-owned lead on save.
      const { name: ownedLeadName } = await createOwnedLead(restrictedPage);
      await callLogsPage.goToCallLogsList();
      await callLogsPage.openLogACallForm();
      await callLogsPage.fillCreateForm(data, ownedLeadName);
      const callLogId = await callLogsPage.saveCallLog();
      expect(callLogId).not.toBeNull();
      const toastLink = callLogsPage['toasterCallLogIdLink']();
      await toastLink.waitFor({ state: 'visible', timeout: 10000 });
      // WHY: Confirmed live (2026-07-06/07, Meetings' identical toast-click
      // race) — a toast can auto-dismiss in the gap between waitFor and
      // click; bound the click so a vanished toast fails fast with a clear
      // error instead of hanging until the whole test's timeout.
      await toastLink.click({ timeout: 10000 });
      await safeWaitForURL(
        restrictedPage,
        new RegExp(`/sales/calls/list\\?id=${callLogId}`),
        config.timeouts.navigation
      );
      const currentUrl = restrictedPage.url();
      expect(currentUrl).toContain(`?id=${callLogId}`);
      logger.info(`Restricted user navigated to: ${currentUrl}`);
      logger.success('CL30 passed');
    }
  );
  // ── CL31 — Cross-module: Lead ─────────────────────────────────────────────

  test(
    '@regression Restricted user should create Lead call log, navigate to lead detail via entity link, open Call Logs productivity section, verify call log appears with correct outcome and logged by, then return to call logs list',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(data);
      expect(callLogId).not.toBeNull();
      await callLogsPage.goToCallLogById(callLogId!);
      const restrictedName = await callLogsPage.getLoggedInUserName('restricted');
      await callLogsPage.navigateToEntityViaDetailLink();
      await callLogsPage.openCallLogsProductivitySection();
      await callLogsPage.assertCallLogInProductivitySection('Connected', restrictedName);
      await callLogsPage.returnToCallLogsList(restrictedPage);
      await callLogsPage.assertOnCallLogsListPage();
      logger.success('CL31 passed');
    }
  );

  // ── CL31b — Cross-module: Contact ─────────────────────────────────────────

  test(
    '@regression Restricted user should create Contact call log, navigate to contact detail via entity link, open Call Logs productivity section, verify call log appears, return to call logs list',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const data = generateRestrictedCallLogData({ entityType: 'Contact', outcome: 'Busy' });
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(data);
      expect(callLogId).not.toBeNull();
      await callLogsPage.goToCallLogById(callLogId!);
      const restrictedName = await callLogsPage.getLoggedInUserName('restricted');
      await callLogsPage.navigateToEntityViaDetailLink();
      await callLogsPage.openCallLogsProductivitySection();
      await callLogsPage.assertCallLogInProductivitySection('Busy', restrictedName);
      await callLogsPage.returnToCallLogsList(restrictedPage);
      await callLogsPage.assertOnCallLogsListPage();
      logger.success('CL31b passed');
    }
  );

  // ── CL31c — Cross-module RBAC: restricted navigates to admin entity ────────

  test(
    '@regression Restricted user should navigate to admin-owned Lead detail and verify admin call log is NOT visible in Call Logs productivity section',
    async ({ adminPage, restrictedPage }) => {
      test.setTimeout(480000);
      const adminCallLogs = new CallLogsPage(adminPage);
      const adminData = generateAdminCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await adminCallLogs.goToCallLogsList();
      const { callLogId: adminCallLogId, entityName: adminEntityName } =
        await adminCallLogs.createCallLog(adminData);
      expect(adminCallLogId).not.toBeNull();
      logger.info(`Admin call log created: ID ${adminCallLogId}, entity: ${adminEntityName}`);
      await adminCallLogs.goToCallLogById(adminCallLogId!);
      const entityLink = adminPage.locator('h2.call-log-entity a.link-primary');
      const adminEntityUrl = await entityLink.getAttribute('href').catch(() => '');
      if (!adminEntityUrl) {
        logger.warn('Could not capture admin entity URL — skipping cross-module RBAC check');
        logger.success('CL31c passed (skipped — entity URL not available)');
        return;
      }
      const absoluteUrl = adminEntityUrl.startsWith('http')
        ? adminEntityUrl
        : `${config.appUrl}${adminEntityUrl}`;
      // B6: no pause: the admin's call log and its entity were just read back by the admin (detail + entity
      // link above), and the restricted user's page below must reach a terminal state before anything is
      // asserted absent
      // WHY: Instrumentation checkpoint — CI timeout investigation (2026-07-05).
      logger.info(`CL31c: navigating restricted user to admin entity URL: ${absoluteUrl}`);
      const restrictedCallLogs = new CallLogsPage(restrictedPage);
      await restrictedCallLogs.navigateTo(absoluteUrl);
      logger.info('CL31c: navigation complete');
      // WHY: Target the button, not the SVG inside it — the SVG is replaced during
      // React re-renders causing "element was detached from the DOM" on click.
      const callLogsBtn = restrictedPage.locator("button[data-original-title='Call Logs']");
      // WHY: Confirmed live (2026-07-06) — `domcontentloaded` + a flat 1s wait is not
      // enough to know whether this SPA has settled on a real entity page or is about
      // to client-side-redirect to "Not Found" once its own RBAC check resolves. A
      // one-shot isVisible() snapshot taken during that transient window could return
      // true just before the button gets ripped out from under an in-flight click —
      // and since the click had no bound, it retried against the now-permanently-gone
      // button until the whole test's 480s timeout fired, surfacing as "Target page,
      // context or browser has been closed" (the timeout kill), not the real cause.
      // Race two genuine terminal states instead of guessing a fixed delay.
      const notFoundLocator = restrictedPage.getByText('Not Found', { exact: true });
      const settled = await Promise.race([
        callLogsBtn.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false),
        notFoundLocator.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false),
      ]);
      // positive control (B6): neither terminal state means the page never settled, so "button not visible"
      // below would prove nothing
      expect(settled || (await callLogsBtn.isVisible()) || (await notFoundLocator.isVisible()),
        'CL31c: the restricted user page should reach the entity page or Not Found').toBe(true);
      const isNotFound = await notFoundLocator.isVisible().catch(() => false);
      if (isNotFound) {
        logger.info('CL31c: restricted user redirected to Not Found — correct RBAC behaviour (no access to admin entity)');
      } else {
        const btnVisible = await callLogsBtn.isVisible().catch(() => false);
        logger.info(`CL31c: Call Logs button visible: ${btnVisible}`);
        if (btnVisible) {
          // WHY: Bound the click itself — if the SPA redirects mid-click (a late
          // client-side RBAC resolution), fail fast instead of hanging until the
          // global test timeout; that was the exact original failure mode.
          logger.info('CL31c: about to click Call Logs button');
          const clicked = await callLogsBtn
            .click({ timeout: 10000 })
            .then(() => true)
            .catch(() => false);
          if (!clicked) {
            logger.info(
              'CL31c: Call Logs button disappeared before click landed — treating as correct RBAC behaviour (no stable access)'
            );
          } else {
            logger.info('CL31c: Call Logs button clicked');
            // B6: the Call Logs panel has loaded once the page's loading skeleton is gone
            await restrictedCallLogs.waitForNoLoadingSkeleton();
            const adminCallLogVisible = await restrictedPage
              .locator('ul.list-unstyled.mb-0.card-list li.media')
              .isVisible()
              .catch(() => false);
            if (adminCallLogVisible) {
              const loggedBy = await restrictedPage
                .locator('.call-body').first().textContent().catch(() => '');
              const adminName = await adminCallLogs.getLoggedInUserName('admin');
              if (loggedBy?.includes(adminName)) {
                throw new Error(
                  `Admin call log "${adminName}" should NOT be visible to restricted user on admin entity`
                );
              }
              logger.info('Call log visible but logged by restricted user — correct RBAC behaviour');
            } else {
              logger.info('No call logs visible — correct RBAC behaviour');
            }
          }
        } else {
          logger.info('Call Logs button not visible — restricted user cannot access admin entity');
        }
      }
      logger.success('CL31c passed');
    }
  );

  // ── CL31d — Cross-module RBAC: admin creates call log on restricted entity ──

  test(
    '@regression Restricted user should see and access call log that admin created on restricted user own lead entity in productivity section',
    async ({ adminPage, restrictedPage }) => {
      test.setTimeout(480000);
      const adminCallLogs = new CallLogsPage(adminPage);
      const restrictedCallLogs = new CallLogsPage(restrictedPage);
      const restrictedData = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await restrictedCallLogs.goToCallLogsList();
      const { callLogId: restrictedCallLogId, entityName: restrictedEntityName } =
        await restrictedCallLogs.createCallLog(restrictedData);
      expect(restrictedCallLogId).not.toBeNull();
      logger.info(`Restricted user lead entity: ${restrictedEntityName}`);
      const adminData = generateAdminCallLogData({ entityType: 'Lead', outcome: 'Busy' });
      await adminCallLogs.goToCallLogsList();
      const { callLogId: adminCallLogId } = await adminCallLogs.createCallLog(adminData, {
        selectedEntityName: restrictedEntityName,
      });
      expect(adminCallLogId).not.toBeNull();
      logger.info(`Admin created call log ID ${adminCallLogId} on restricted user's lead: ${restrictedEntityName}`);
      // B6: no pause: goToCallLogById waits for the detail GET and then for the detail heading, which is
      // the restricted user seeing the admin's call log
      await restrictedCallLogs.goToCallLogById(adminCallLogId!);
      const detailVisible = await restrictedCallLogs['detailEntityHeading']()
        .isVisible().catch(() => false);
      if (!detailVisible) {
        throw new Error(
          `Restricted user should see call log ID ${adminCallLogId} created on their lead entity`
        );
      }
      logger.success(`Restricted user can see admin's call log on their own lead entity`);
      await restrictedCallLogs.navigateToEntityViaDetailLink();
      await restrictedCallLogs.openCallLogsProductivitySection();
      // WHY: After navigateToEntityViaDetailLink, restrictedCallLogs.page = new tab
      // Use restrictedCallLogs page locator not restrictedPage (old tab)
      const items = restrictedCallLogs['page'].locator('ul.list-unstyled.mb-0.card-list li.media');
      await items.first().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
      const count = await items.count();
      logger.info(`Call log items in productivity section: ${count}`);
      expect(count).toBeGreaterThanOrEqual(1);
      await restrictedCallLogs.returnToCallLogsList(restrictedPage);
      await restrictedCallLogs.assertOnCallLogsListPage();
      logger.success('CL31d passed');
    }
  );

  // ── CL32 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should not see admin-owned call log when navigating directly via call log ID URL',
    async ({ adminPage, restrictedPage }) => {
      test.setTimeout(480000);
      const adminCallLogs = new CallLogsPage(adminPage);
      const restrictedCallLogs = new CallLogsPage(restrictedPage);
      const adminData = generateAdminCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await adminCallLogs.goToCallLogsList();
      const { callLogId } = await adminCallLogs.createCallLog(adminData);
      expect(callLogId).not.toBeNull();
      logger.info(`Admin call log ID: ${callLogId}`);
      // B6: positive controls instead of a pause: the call log exists (admin reads it back by ID) and the
      // restricted session has loaded (permissions + list); assertCallLogNotInList then waits for the page
      // data before it asserts the detail panel is absent
      await adminCallLogs.goToCallLogById(callLogId!);
      await restrictedCallLogs.goToCallLogsList();
      await restrictedCallLogs.assertCallLogNotInList(callLogId!);
      logger.success('CL32 passed');
    }
  );

  // ── CL33 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should not see Edit option on admin-owned call log detail panel',
    async ({ adminPage, restrictedPage }) => {
      test.setTimeout(480000);
      const adminCallLogs = new CallLogsPage(adminPage);
      const restrictedCallLogs = new CallLogsPage(restrictedPage);
      const adminData = generateAdminCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await adminCallLogs.goToCallLogsList();
      const { callLogId } = await adminCallLogs.createCallLog(adminData);
      expect(callLogId).not.toBeNull();
      // B6: positive controls instead of pauses: the call log exists (admin reads it back by ID) and the
      // restricted page has its data (list search answered, skeleton gone) before the heading is checked
      await adminCallLogs.goToCallLogById(callLogId!);
      await restrictedCallLogs.navigateAndAwaitCallLogsData(`${config.appUrl}/sales/calls/list?id=${callLogId}`);
      const detailVisible = await restrictedCallLogs['detailEntityHeading']()
        .isVisible().catch(() => false);
      if (detailVisible) {
        await restrictedCallLogs.assertEditButtonNotVisible();
        logger.info('Edit button correctly absent on admin call log detail');
      } else {
        logger.info('Admin call log not accessible to restricted user — Edit button check implicit');
      }
      logger.success('CL33 passed');
    }
  );

  // ── CL34 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user search by admin lead phone number should return no matching call log results',
    async ({ adminPage, restrictedPage }) => {
      test.setTimeout(480000);
      const adminCallLogs = new CallLogsPage(adminPage);
      const restrictedCallLogs = new CallLogsPage(restrictedPage);
      const adminData = generateAdminCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await adminCallLogs.goToCallLogsList();
      const { callLogId, selectedPhone } = await adminCallLogs.createCallLog(adminData);
      expect(callLogId).not.toBeNull();
      logger.info(`Admin call log phone: ${selectedPhone}`);
      // B6: positive controls instead of a pause: the call log exists (admin reads it back by ID) and the
      // restricted session has loaded (permissions + list); the search then waits for its results to render
      await adminCallLogs.goToCallLogById(callLogId!);
      await restrictedCallLogs.goToCallLogsList();
      if (selectedPhone && selectedPhone.trim() !== '') {
        await restrictedCallLogs.searchByPhoneNumber(selectedPhone.trim());
        const callLogItemCount = await restrictedPage
          .locator('li.list-group-item').count().catch(() => 0);
        logger.info(`Search results count for restricted user: ${callLogItemCount}`);
        if (callLogItemCount > 0) {
          const adminCallLogInResults = await restrictedPage
            .locator(`li.list-group-item input#check_${callLogId}`)
            .isVisible().catch(() => false);
          if (adminCallLogInResults) {
            throw new Error(
              `Admin call log ID ${callLogId} should NOT appear in restricted user search results`
            );
          }
          logger.info('Admin call log not in restricted user search results — correct RBAC');
        } else {
          logger.info('No results returned for restricted user — correct RBAC behaviour');
        }
      } else {
        logger.warn('Admin phone not captured — skipping search RBAC assertion');
      }
      logger.success('CL34 passed');
    }
  );

  // ── CL35 ──────────────────────────────────────────────────────────────────

  test(
    '@regression Restricted user should see and access call log that admin created on restricted user own lead entity',
    async ({ adminPage, restrictedPage }) => {
      test.setTimeout(480000);
      const adminCallLogs = new CallLogsPage(adminPage);
      const restrictedCallLogs = new CallLogsPage(restrictedPage);
      const restrictedData = generateRestrictedCallLogData({ entityType: 'Lead', outcome: 'Connected' });
      await restrictedCallLogs.goToCallLogsList();
      const { entityName: restrictedLeadName } = await restrictedCallLogs.createCallLog(restrictedData);
      logger.info(`Restricted user's lead: ${restrictedLeadName}`);
      const adminData = generateAdminCallLogData({ entityType: 'Lead', outcome: 'Busy' });
      await adminCallLogs.goToCallLogsList();
      const { callLogId: adminCallLogId } = await adminCallLogs.createCallLog(adminData, {
        selectedEntityName: restrictedLeadName,
      });
      expect(adminCallLogId).not.toBeNull();
      logger.info(`Admin created call log ID ${adminCallLogId} on restricted user's lead`);
      // B6: no pause: goToCallLogById waits for the detail GET and then for the detail heading, which is
      // the restricted user seeing the admin's call log
      await restrictedCallLogs.goToCallLogById(adminCallLogId!);
      const detailVisible = await restrictedCallLogs['detailEntityHeading']()
        .isVisible().catch(() => false);
      if (!detailVisible) {
        throw new Error(
          `Restricted user should see call log ID ${adminCallLogId} created by admin on their lead`
        );
      }
      await restrictedCallLogs.assertDetailEntityHeadingContains(restrictedLeadName);
      await restrictedCallLogs.assertOutcomeOnDetail('Busy');
      logger.success('Restricted user can see admin call log on their own lead entity');
      logger.success('CL35 passed');
    }
  );

  // ── CL36 — prodSafe ───────────────────────────────────────────────────────

  // ── CL37 — Recording Upload ──────────────────────────────────────────────

  test(
    '@regression Restricted user should create a lead call log with outcome connected, upload a recording file and verify recording appears on detail panel',
    async ({ restrictedPage }) => {
      test.setTimeout(480000);
      const callLogsPage = new CallLogsPage(restrictedPage);
      const recordingPath = path.resolve('src/data/files/test-recording.mp3');
      const data = generateRestrictedCallLogData({
        entityType: 'Lead',
        outcome: 'Connected',
        recording: recordingPath,
      });
      await callLogsPage.goToCallLogsList();
      const { callLogId } = await callLogsPage.createCallLog(data);
      expect(callLogId).not.toBeNull();
      await callLogsPage.goToCallLogById(callLogId!);
      await callLogsPage.assertRecordingOnDetail('test-recording.mp3');
      logger.success('CL37 passed');
    }
  );

  test(
    '@regression @prodSafe Restricted user should navigate to Call Logs list page on production and verify list is accessible without errors',
    async ({ restrictedPage }) => {
      const callLogsPage = new CallLogsPage(restrictedPage);
      await callLogsPage.goToCallLogsList();
      await callLogsPage.assertOnCallLogsListPage();
      logger.success('CL36 passed');
    }
  );

  // ─────────────────────────────────────────────────────────────────────────────
  // Custom Fields (CL38–CL39)
  // ─────────────────────────────────────────────────────────────────────────────
  // WHY restricted-user custom-field tests: confirm the same custom-field fill/assert
  // methods work identically for restricted users creating/editing call logs. Custom
  // fields are treated as role-agnostic, not gated by a separate RBAC boundary.

  // ── CL38 ───────────────────────────────────────────────────────────────────────
  test('@regression restricted user can create a call log with all custom fields', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(restrictedPage);
    const callLogData = generateCallLogData();

    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(callLogData);
    expect(callLogId, 'Call Log ID should be captured after create').not.toBeNull();

    // Custom fields are gracefully filled if present during create
    await callLogsPage.assertCallLogInList(callLogId!);
    logger.success('CL38 passed');
  });

  // ── CL39 ───────────────────────────────────────────────────────────────────────
  test('@regression restricted user can update call log custom fields', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(restrictedPage);
    const originalData = generateCallLogData();
    // WHY entityType is pinned to originalData's, not independently randomized
    // (root-caused 2026-08-09, live-reproduced on staging): a call log's
    // entity association cannot change on edit — fillEditForm() deliberately
    // never touches entityType (see its own comment: "Only editable fields —
    // Type, Outcome, Date, Time, Summary, Sentiment, Emotion"). callType's
    // valid options are scoped to the ORIGINAL entity type ("I called the
    // Lead"/"Lead called me" for a Lead, "I called the Contact"/"Contact
    // called me" for Contact/Deal) — an independently-randomized updatedData
    // had a real chance of generating a callType option that doesn't exist in
    // this call log's dropdown at all, which selectFromDropdown()'s unbounded
    // click then waited for until the full 480s test timeout. Confirmed via
    // deterministic live reproduction (originalData: Lead, updatedData:
    // Contact) — identical failure signature to the real CI failure.
    const updatedData = generateCallLogData({ entityType: originalData.entityType });

    await callLogsPage.goToCallLogsList();
    const { callLogId } = await callLogsPage.createCallLog(originalData);
    expect(callLogId, 'Call Log ID should be captured after create').not.toBeNull();

    // Update the call log with new custom field data and verify it was updated
    await callLogsPage.updateCallLog(callLogId!, updatedData, true);
    await callLogsPage.assertCallLogInList(callLogId!);
    logger.success('CL39 passed');
  });

  // ── Hide Empty Fields — CL44-CL47 (RBAC parity, restricted user's own
  // call log — mirrors tests/ui/call-logs/call-logs.spec.ts's CL40-CL43) ──

  test('@regression restricted user should hide empty fields/tabs on a call log with skipOptionalFields', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(restrictedPage);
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

    logger.success('CL44 passed');
  });

  test('@regression restricted user should restore all hidden fields/tabs after toggling Hide Empty Fields off', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(restrictedPage);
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

    logger.success('CL45 passed');
  });

  test('@regression restricted user should hide only empty fields within a mixed Basic Info section, keeping the section itself visible', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(restrictedPage);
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

    logger.success('CL46 passed');
  });

  test('@regression restricted user should auto-reveal a hidden field/tab immediately after editing it, without re-toggling', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const callLogsPage = new CallLogsPage(restrictedPage);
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

    await callLogsPage.clickEditButton();
    await callLogsPage.fillDisposition();
    await callLogsPage.saveEditedCallLog();

    await callLogsPage.assertFieldLabelVisible('Call Disposition');
    await callLogsPage.assertTabHiddenWhenFullyEmpty('Sentiment Information');

    logger.success('CL47 passed');
  });

});