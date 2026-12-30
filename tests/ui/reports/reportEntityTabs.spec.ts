import { randomInt } from 'crypto';
import { test, expect } from '../../../src/fixtures/index';
import { ReportsPage, ReportListTab } from '../../../src/modules/reports/ReportsPage';
import { generateReportData } from '../../../src/data/factories/reportFactory';
import { logger } from '../../../src/utils/logger';

// The Reports list is split per entity (QA redesign, seen live 2026-12-07): tabs Lead, Deal, Contact, Company, Call log, Meeting, Task, Quotation,
// Email, in that order (order changed by the app, seen live on staging 2026-12-18); Lead is the default; each tab has its own URL, its own heading and its own search (`reportType`).
//
// INTENTIONAL: RP3 leaves the report it creates behind. That is a decision by the repo owner (2026-12-07) for these new tests only, consistent
// with the standing decision of 2026-10-30 in src/utils/createdRecords.ts (tests keep what they create, QA is cleaned in one go later). A reviewer
// should not treat the missing cleanup as a bug. The report has a unique name (timestamp plus a random suffix) and is always looked up BY THAT
// NAME on the entity's own tab or URL: the QA lists already hold hundreds of reports, so no test here relies on row position or on a total count.
// The other tests are read-only (navigation and searches) and create nothing.

const TABS = ['Lead', 'Deal', 'Contact', 'Company', 'Call log', 'Meeting', 'Task', 'Quotation', 'Email'];

// per tab: the list URL slug, the heading and the `reportType` the tab searches with (all read from the live app)
const TAB_FACTS: Record<string, { slug: string; heading: string; searchedType: string }> = {
  Lead: { slug: 'leads', heading: 'Lead Reports', searchedType: 'lead' },
  Deal: { slug: 'deals', heading: 'Deal Reports', searchedType: 'deal' },
  Contact: { slug: 'contacts', heading: 'Contact Reports', searchedType: 'contact' },
  Company: { slug: 'companies', heading: 'Company Reports', searchedType: 'company' },
  Task: { slug: 'tasks', heading: 'Task Reports', searchedType: 'task' },
  Meeting: { slug: 'meetings', heading: 'Meeting Reports', searchedType: 'meeting' },
  'Call log': { slug: 'calls', heading: 'Call log Reports', searchedType: 'call' },
  Email: { slug: 'emails', heading: 'Email Reports', searchedType: 'email' },
  Quotation: { slug: 'quotations', heading: 'Quotation Reports', searchedType: 'quotation' },
};

const uniqueTag = (): string => `${Date.now()}${randomInt(0, 36 ** 3).toString(36).padStart(3, '0')}`;

test.describe('Reports list entity tabs', () => {
  // ── RP1 ───────────────────────────────────────────────────
  // WHAT: the list has the nine entity tabs in this order, Lead is the one that is active by default, on its own URL and heading.
  test('@regression @prodSafe RP1 the Reports list has the entity tabs in order with Lead active by default', async ({ adminPage }) => {
    test.setTimeout(480000);
    const reportsPage = new ReportsPage(adminPage);
    await reportsPage.goToReportsList();
    await reportsPage.expectListTabs(TABS);
    await reportsPage.expectOnlyListTabActive('Lead', TABS);
    await reportsPage.expectListUrlAndHeading(TAB_FACTS.Lead.slug, TAB_FACTS.Lead.heading);
    logger.success('RP1 passed');
  });

  // ── RP2 ───────────────────────────────────────────────────
  // WHAT: selecting each tab makes it the only active one, moves to that entity's own list URL and heading, and the list searches that
  //   entity's reports (the `reportType` of its own search request).
  test('@regression @prodSafe RP2 selecting each entity tab shows that entity\'s own reports', async ({ adminPage }) => {
    test.setTimeout(480000);
    const reportsPage = new ReportsPage(adminPage);
    await reportsPage.goToReportsList();
    for (const tab of TABS) {
      const facts = TAB_FACTS[tab];
      const searchedType = await reportsPage.selectListTab(tab);
      expect(searchedType, `the "${tab}" tab should search ${facts.searchedType} reports`).toBe(facts.searchedType);
      await reportsPage.expectOnlyListTabActive(tab, TABS);
      await reportsPage.expectListUrlAndHeading(facts.slug, facts.heading);
    }
    logger.success('RP2 passed');
  });

  // ── RP3 ───────────────────────────────────────────────────
  // WHAT: a Deal report appears under the Deal tab, found by its unique name, and not under the default Lead tab.
  test('@regression RP3 a Deal report is listed under the Deal tab and not under the Lead tab', async ({ adminPage }) => {
    test.setTimeout(480000);
    const reportsPage = new ReportsPage(adminPage);
    const reportData = generateReportData({ reportType: 'Deal' });
    const { name } = await reportsPage.createReport(reportData);
    await reportsPage.assertReportVisibleInList(name, 'Deal');
    await reportsPage.assertReportNotVisibleInList(name, 'Lead');
    logger.success('RP3 passed');
  });

  // ── RP4 ───────────────────────────────────────────────────
  // WHAT: a search that matches nothing on a tab shows the empty state "No rows found" (the name is unique, so nothing can match it).
  test('@regression @prodSafe RP4 a search that matches no report shows the empty state', async ({ adminPage }) => {
    test.setTimeout(480000);
    const reportsPage = new ReportsPage(adminPage);
    await reportsPage.goToReportsList();
    await reportsPage.searchReportsList(`zz-no-such-report-${uniqueTag()}`);
    await reportsPage.expectNoSearchResults();
    logger.success('RP4 passed');
  });

  // ── RP5 ───────────────────────────────────────────────────
  // WHAT: "Create New Report" opened from an entity's tab shows that entity already selected (seen live on all nine tabs, 2026-12-07).
  //   The form is left without saving (the next test starts on a fresh page), so nothing is created.
  for (const tab of TABS) {
    test(`@regression @prodSafe RP5 the create form opened from the ${tab} tab has ${tab} preselected`, async ({ adminPage }) => {
      test.setTimeout(480000);
      const reportsPage = new ReportsPage(adminPage);
      await reportsPage.goToCreateReport(tab as ReportListTab);
      await reportsPage.assertEntityTypePreselected(tab as ReportListTab);
      logger.success(`RP5 ${tab} passed`);
    });
  }

  // ── RP6 ───────────────────────────────────────────────────
  // WHAT: the form opened from the Deal tab has Deal selected and the entity cannot be changed in the form (the control is disabled and a
  //   click opens no menu, seen live on staging 2026-12-16). To report on another entity the user opens that entity's tab first (RP5).
  test('@regression @prodSafe RP6 the preselected entity cannot be changed in the create form', async ({ adminPage }) => {
    test.setTimeout(480000);
    const reportsPage = new ReportsPage(adminPage);
    await reportsPage.goToCreateReport('Deal');
    await reportsPage.assertEntityTypePreselected('Deal');
    await reportsPage.assertEntityTypeLocked();
    await reportsPage.assertEntityTypePreselected('Deal');
    logger.success('RP6 passed');
  });
});
