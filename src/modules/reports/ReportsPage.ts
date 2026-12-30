import { Page, Locator, Response, expect, ConsoleMessage, test } from '@playwright/test';
import { isRetryableHttpStatus } from '../../utils/retryableStatus';
import * as fs from 'fs';
import { BasePage } from '../../core/BasePage';
import { config, buildApiUrl } from '../../../config/config';
import { logger } from '../../utils/logger';
import { observePressure } from '../../utils/pressure';
import { ReportApi } from '../../utils/reportApi';
import {
  ReportData,
  ReportCategory,
  ReportEntityType,
  ChartType,
  DateRangeOption,
  ReportFilter,
  ReportFilterOperator,
  REPORT_OWNER_DIMENSION_BY_ENTITY,
  REPORT_COUNT_METRIC_BY_ENTITY,
  REPORT_CREATED_DATE_FILTER_BY_ENTITY,
  generateReportData,
} from '../../data/factories/reportFactory';
// WHY reused from quotationFactory.ts, not re-implemented here: a pure,
// general-purpose react-dates aria-label formatter with zero
// quotation-specific logic — the exact same SingleDatePicker widget Reports'
// own Custom Date Range uses (confirmed live). Calling another module's
// already-exported pure function is explicit reuse (CLAUDE.md rule 1), not
// an edit to that module — DealsPage.ts/CallLogsPage.ts each hand-roll their
// OWN private copy of this exact formatter instead of importing it, a
// pre-existing, separately-scoped duplication in this codebase (not
// something this build is responsible for fixing) — importing here avoids
// adding a FOURTH copy.
import { formatDateForCalendarLabel } from '../../data/factories/quotationFactory';

// ──────────────────────────────────────────────────────────────────────────
// WHY this ground-truth API map exists, and exactly how it was derived
// ──────────────────────────────────────────────────────────────────────────
// Every path/startPage pair below was confirmed live against QA immediately
// before this file was written (2026-08-21) — NOT assumed from
// investigation-notes-reports.md, which never needed to query these
// endpoints directly (its own Part B/H/I work used the Leads list's own UI
// drill-through, never a raw API call). Confirmed via direct network capture
// on each entity's own list page, then independently re-confirmed by calling
// each endpoint directly with a real bearer token:
//   Lead      -> POST /v1/search/lead        (page starts at 0)
//   Deal      -> POST /v1/search/deal        (page starts at 0)
//   Contact   -> POST /v1/search/contact     (page starts at 0)
//   Company   -> POST /v1/search/company     (page starts at 0)
//   Task      -> POST /v1/tasks/search       (page starts at 0) — REQUIRES a
//                top-level `fields: []` key alongside `jsonRule`, confirmed
//                live: omitting it throws a genuine backend 500
//                (NullPointerException) — the other 7 endpoints tolerate its
//                absence but never reject its presence, so it's sent
//                unconditionally below rather than only for Task.
//   Meeting   -> POST /v1/meetings/search    (page starts at 1, NOT 0 — a
//                confirmed, genuine inconsistency: page=0 404s)
//   Quotation -> POST /v1/quotations/search  (page starts at 0)
//   Call log  -> POST /v1/call-logs/search   (page starts at 1, same
//                inconsistency as Meeting) — ALSO confirmed live to 404
//                without an explicit `sort` query parameter, unlike every
//                other endpoint here, which is why every call below always
//                supplies one.
// All 8 accept the identical `jsonRule` body shape (a single `createdAt
// between [from, to]` rule) and return `totalElements` in the response.
interface ReportVerificationApiConfig {
  path: string;
  startPage: number;
}

// WHY this map exists, scoped deliberately narrow (added 2026-08-26): the
// ground-truth query inside getApiCountForWindow() must apply the SAME
// `filters` the UI report is scoped by, or the two diverge under real
// concurrent load — confirmed live via a real CI failure (sandbox run
// 32857703303... 32857739191, 2026-08-25): R36 failed with report=1/api=2
// because a concurrently-running test's Lead, created within the same tight
// window, was counted by the unfiltered ground-truth query but correctly
// excluded by the UI report's own Last-Name-Equals filter. Every real
// `filters` call site in this codebase today uses only Lead + "Last Name" +
// Equals (confirmed via grep) — only that one entry is added here, not a
// full generic label->field map, per rule 6/12 (never guess an unconfirmed
// API field name). The raw field name `lastName` was confirmed two ways:
// LeadsPage's own `input[name="lastName"]` locator, and a live scratch probe
// against POST /v1/search/lead confirming `{field:'lastName', type:'string',
// operator:'equal'}` returns the correct exact-match count (`equals`/`=`/
// type:'text' were all live-confirmed WRONG — rejected with HTTP 400
// "Invalid string operation"). Add a new entry here only once a real caller
// needs it, and only after confirming the raw field name + operator shape
// live the same way, not by guessing from the label alone.
const REPORT_FILTER_FIELD_TO_API_FIELD: Partial<Record<ReportEntityType, Record<string, string>>> = {
  Lead: { 'Last Name': 'lastName' },
};

const REPORT_VERIFICATION_API_CONFIG: Record<ReportEntityType, ReportVerificationApiConfig> = {
  Lead: { path: '/search/lead', startPage: 0 },
  Deal: { path: '/search/deal', startPage: 0 },
  Contact: { path: '/search/contact', startPage: 0 },
  Company: { path: '/search/company', startPage: 0 },
  Task: { path: '/tasks/search', startPage: 0 },
  Meeting: { path: '/meetings/search', startPage: 1 },
  Quotation: { path: '/quotations/search', startPage: 0 },
  'Call log': { path: '/call-logs/search', startPage: 1 },
};

// WHY this map, confirmed live (2026-08-21 for the original 4; the
// remaining 4 confirmed live 2026-08-26 via a dedicated Generate-Preview
// network capture per entity type; Quotation reports were confirmed
// deployed to stage/prod 2026-09-03, so the pluralization below applies
// across all environments, not just QA): the Reports engine's own
// save/preview AND report-detail-load endpoint is
// `POST /v3/reports/<entity-plural>` — and
// the pluralization is NOT uniform. Lead/Deal/Contact/Task/Meeting/Quotation
// follow simple pluralization; Company is irregular ("companies"); Call log
// is the most surprising — its endpoint is `/v3/reports/calls`, not
// `/v3/reports/call-logs` or `/v3/reports/calllogs` (matching Call Log's own
// list route, `/sales/calls/list`, not `/sales/call-logs/list`). All 8
// entries below are now live-confirmed — used by both
// assertReportApiEndpointForEntityType() and armReportDataResponseCapture()
// (verifyRunCountForEntity()'s own real-count-source, see that method's own
// WHY comment).
const REPORT_SAVE_API_ENDPOINT_PLURAL_CONFIRMED: Partial<Record<ReportEntityType, string>> = {
  Lead: 'leads',
  Deal: 'deals',
  Contact: 'contacts',
  Company: 'companies',
  Task: 'tasks',
  Meeting: 'meetings',
  Quotation: 'quotations',
  'Call log': 'calls',
};

export interface RunCountVerificationResult {
  reportId: string;
  reportTotal: number;
  apiTotal: number;
  reportBucketCount: number;
  destinationListCount: number;
}

// the list's tabs: the creatable entity types plus Email (a tab and a form option, but out of scope for report creation, see reportFactory.ts)
export type ReportListTab = ReportEntityType | 'Email';

/**
 * The report page's own config read (`GET /v1/reports/config/<plural>`) answered an error. Seen live on staging 2026-12-18 (sandbox-like run, Meeting report
 * 48124, second reload: 400): the page then shows "Something is broken here" and never asks for the report data, so a wait for that data cannot end well.
 * Reproduced in a browser of its own by answering that one call with 400 (no data call fired; the next plain load answered 200 and 200 again).
 */
class ReportConfigReadFailed extends Error {
  constructor(readonly status: number, url: string) {
    super(`the report page's config read answered HTTP ${status} (${url.replace(/^.*sling-dev\.com/, '')}), so the app showed its error screen and fired no report data call`);
  }
}

/** The report's time picker has no seconds: its window starts at HH:MM:00 of the minute it was given. Returns a copy of `date` with seconds and milliseconds zeroed. */
// The drill-through verdict as a pure function (checked offline with a throwaway script): null when the bucket equals the list's records up to the report's moment
// and the list's total is exactly those plus the records created after it; otherwise the difference in words.
export function judgeDrillThrough(c: { bucket: number; listTotal: number; atReportCutoff: number; createdAfter: number }): string | null {
  if (c.bucket !== c.atReportCutoff) {
    return `the report bucket shows ${c.bucket}, the list holds ${c.atReportCutoff} record(s) created up to the report's moment`;
  }
  if (c.listTotal !== c.atReportCutoff + c.createdAfter) {
    return `the list shows ${c.listTotal}, but ${c.atReportCutoff} were created up to the report's moment and ${c.createdAfter} after it`;
  }
  return null;
}

export function floorToReportMinute(date: Date): Date {
  const floored = new Date(date);
  floored.setSeconds(0, 0);
  return floored;
}

/** One back-to-back reading: the API count just before the report run, the report's total, the API count just after. */
export interface StableReading {
  before: number;
  report: number;
  after: number;
}

/** "#1 API 5 -> report 7 -> API 4; #2 ..." for the failure message of a baseline that never settled. */
export function describeStableReadings(readings: StableReading[]): string {
  return readings.map((r, i) => `#${i + 1} API ${r.before} -> report ${r.report} -> API ${r.after}`).join('; ');
}

/**
 * WHY (sandbox run #272, reports.spec.ts:1000, R65): the baseline compared the report with two API reads taken 47 s apart (the report
 * creation, three re-checks and the drill-through sat between them) while 24 workers create and delete leads in the unfiltered +-5 min
 * window: API 5, report 7, API 4. The comparison is now strict and tight. Each try reads the API count, the report total and the API count
 * again back to back (a few seconds); only a try whose two API reads are EQUAL (the window did not move around the report run) is
 * decisive, and the report must then equal that count exactly. A try that moved, or that disagrees with a stable count (report lag), is
 * read again, at most `maxTries` times. Never settled: `ok` is false and every reading is returned for the failure message. A mismatch is
 * never accepted. Pure (the reads are passed in) so the fake-app proof in scripts/check-ui-resilience.ts runs this very code.
 */
export async function readReportAgainstStableApi(
  readApi: () => Promise<number>,
  readReport: () => Promise<number>,
  maxTries = 5
): Promise<{ ok: true; report: number; api: number; readings: StableReading[] } | { ok: false; readings: StableReading[] }> {
  const readings: StableReading[] = [];
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const before = await readApi();
    const report = await readReport();
    const after = await readApi();
    readings.push({ before, report, after });
    if (before === after && report === before) return { ok: true, report, api: before, readings };
    logger.info(
      `readReportAgainstStableApi: try ${attempt}/${maxTries}: API ${before} -> ${after} around a report of ${report} ` +
        `(${before !== after ? 'the window moved while the report ran' : 'a stable count the report does not match'}) — reading again`
    );
  }
  return { ok: false, readings };
}

export class ReportsPage extends BasePage {
  // ──────────────────────────────────────────────────────────
  // 1. Retry Config
  // ──────────────────────────────────────────────────────────
  // WHY: centralised in config.searchRetry — same shared per-env retry
  // tuning every other page object in this codebase reuses (see
  // QuotationsPage.ts's identical getter) instead of duplicating per-module
  // values. investigation-notes-reports.md's own timing section found no
  // evidence Reports needs a longer/shorter budget than this default.
  private get retryConfig() {
    return config.searchRetry[config.env as keyof typeof config.searchRetry];
  }

  // ──────────────────────────────────────────────────────────
  // 2. Locators
  // ──────────────────────────────────────────────────────────
  // WHY every selector below cites where it was confirmed: this module was
  // built entirely from a prior investigation pass plus a short, targeted
  // live re-verification for the handful of facts that pass didn't need
  // (the API ground-truth shape, Call log's Dimension/Metric exceptions, the
  // validation-carousel's real class names, and the Details-page action
  // buttons) — never guessed from the design docs' prose alone.

  // ── List page ──
  private readonly reportsListTable = (): Locator => this.page.locator('.rt-table');
  private readonly reportsListRows = (): Locator => this.page.locator('.rt-tr-group');
  private readonly searchInput = (): Locator => this.page.locator('#fulltext-search');
  private readonly createReportButton = (): Locator =>
    this.page.getByRole('button', { name: 'Create New Report', exact: true });
  private readonly reportRowByName = (name: string): Locator =>
    this.reportsListRows().filter({ hasText: name });
  // WHY `.rt-th[role="columnheader"]`, confirmed live 2026-08-21 (not from
  // investigation-notes-reports.md, which described this only via an
  // accessibility-tree label, not a raw selector): react-table's own header
  // cell, one per column, each independently clickable — confirmed clicking
  // "Created At" fires a real `sort=createdAt,asc` request while "Report
  // Name" fires none, matching the confirmed real sort-bug investigation
  // found.
  // WHY an anchored exact-text regex, not a bare substring `hasText`:
  // live-confirmed only for "Created At"/"Report Name" specifically (see
  // above) — anchoring is cheap insurance against a future column whose
  // name is a substring of another (e.g. a hypothetical "Type" column would
  // otherwise also match "Entity Type"/"Report Type").
  private readonly listColumnHeader = (columnName: string): Locator =>
    this.page
      .locator('.rt-th[role="columnheader"]')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(columnName)}`) });

  // ── Create/Edit form — shared ids across both routes ──
  // WHY the DOM id literally says "category", not "reportType": confirmed
  // live — this is the "Report Type" dropdown (One Dimensional/Multi
  // Dimensional/Hierarchy/Goal vs Achievement), which the API calls
  // `category`. The API field the DOM id `report_31_input_reportType`
  // controls is actually "Entity Type" (Lead/Deal/...) — a genuine,
  // confirmed naming collision between the visible label and the real form
  // field name. This is THE gotcha reportFactory.ts's own field names
  // (`category`/`reportType`) are built around — see that file's
  // module-level comment for the full explanation.
  private readonly reportNameInput = (): Locator => this.page.locator('#report_11_input_name');
  private readonly reportDescriptionInput = (): Locator =>
    this.page.locator('#report_21_input_description');
  private readonly categoryControl = (): Locator =>
    this.page
      .locator('[id="report_12_input_category"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly entityTypeInput = (): Locator => this.page.locator('[id="report_31_input_reportType"]');
  private readonly entityTypeControl = (): Locator =>
    this.entityTypeInput().locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  // the Entity Type control's value (the create form preselects the entity of the tab it was opened from)
  private readonly entityTypeValue = (): Locator => this.entityTypeControl().locator('.is-invalid__single-value');
  private readonly chartTypeControl = (): Locator =>
    this.page
      .locator('[id="report_32_input_chartType"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly dateFilterControl = (): Locator =>
    this.page
      .locator('input[id$="_input_dateFilter.field"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly dateRangeControl = (): Locator =>
    this.page
      .locator('input[id$="_input_dateFilter.range"]')
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly customStartDateInput = (): Locator =>
    this.page.locator('input[id$="_input_dateFilter.startDate"]');
  private readonly customEndDateInput = (): Locator =>
    this.page.locator('input[id$="_input_dateFilter.endDate"]');
  // WHY these exist at all (added 2026-08-25 for the narrow-window option):
  // confirmed live — the Custom Date Range's Start/End Date each have their
  // own separate rc-time-picker time input (id suffix `..._time`), sitting
  // right next to the day-picker input above, identical in shape to the one
  // already handled for custom fields in BasePage.selectDateTimeCustomField().
  private readonly customStartTimeInput = (): Locator =>
    this.page.locator('input[id$="_input_dateFilter.startDate_time"]');
  private readonly customEndTimeInput = (): Locator =>
    this.page.locator('input[id$="_input_dateFilter.endDate_time"]');
  private readonly calendarForwardButton = (): Locator =>
    this.page.getByLabel('Move forward to switch to the next month.');
  // WHY added (2026-08-21, found via a real live failure): the forward-only
  // navigation this method originally copied from QuotationsPage/DealsPage
  // never needed to reach a PAST date — every existing caller only ever
  // picks a future date. Reports' own Custom Date Range legitimately needs
  // past dates too (e.g. "15 months ago"), which the forward-only loop can
  // never reach — confirmed live: it clicked "next month" 24 times and never
  // found a date that was actually behind the calendar's starting view.
  // react-dates' own default accessible label for this button (mirroring
  // the already-confirmed forward one exactly).
  private readonly calendarBackwardButton = (): Locator =>
    this.page.getByLabel('Move backward to switch to the previous month.');
  // WHY `aria-label$=` (ends-with), not an exact `=` match: found via a
  // real live failure (2026-08-21) — react-dates prefixes a day cell's own
  // aria-label with "Selected. " whenever that exact date is already the
  // picker's current value (confirmed via the failing test's own captured
  // snapshot: `button "Selected. Friday, August 21, 2026"` for the End
  // Date field, whose default value is already today before any
  // interaction). An exact match never matches that prefixed form, which
  // — combined with the self-correcting navigation loop always finding
  // the "right" month but never the day cell — caused an endless
  // forward/backward oscillation that only stopped at the safety cap. An
  // ends-with match covers both the bare label and the "Selected. "-
  // prefixed one without needing to special-case which form applies.
  private readonly calendarDayByLabel = (label: string): Locator =>
    this.page.locator(`.SingleDatePicker td[aria-label$="${label}"]`);
  private readonly calendarBlockedDayByLabel = (label: string): Locator =>
    this.page.locator(`.SingleDatePicker td[aria-label*="Not available"][aria-label*="${label}"]`);

  // WHY suffix-matched raw inputs, not a fixed full id — confirmed live: the
  // Dimensions/Metrics numeric prefix (`undefined_00_...`) changes per ADDED
  // row (`undefined_10_...` for a second row) — a genuinely different shape
  // from BasePage's custom-field prefix (confirmed static across
  // create/reload/edit for a single field). Suffix-matching on the array
  // index inside the id sidesteps this entirely.
  private readonly dimensionRawInput = (index: number): Locator =>
    this.page.locator(`input[id$="_input_dimensions[${index}].field"]`);
  private readonly dimensionControl = (index: number): Locator =>
    this.dimensionRawInput(index).locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
  // WHY `[data-react-beautiful-dnd-draggable]`, not a guessed row-wrapper
  // class: confirmed live — every Dimension/Metric row is a real
  // react-beautiful-dnd draggable item, and this attribute reliably
  // identifies the nearest ancestor that represents "the whole row"
  // (control + trash icon as siblings) without depending on an unconfirmed
  // wrapper class name.
  private readonly dimensionRow = (index: number): Locator =>
    this.dimensionRawInput(index).locator('xpath=ancestor::*[@data-react-beautiful-dnd-draggable][1]');
  private readonly dimensionRemoveIcon = (index: number): Locator =>
    this.dimensionRow(index).locator('i.fa-trash');
  // WHY scoped to `div.form-section__dimensions`, not a page-wide
  // `.first()`: confirmed live via DOM ancestor-chain walk — the Dimensions
  // section's own "+ Add New" sits inside this distinctly-classed container,
  // while Metrics' identically-worded "Add New" sits inside a different
  // container (`.report-metrics`) — scoping by container survives either
  // section changing independently.
  private readonly addDimensionLink = (): Locator =>
    this.page.locator('div.form-section__dimensions').getByText('Add New', { exact: true });

  private readonly metricRawInput = (index: number): Locator =>
    this.page.locator(`input[id$="_input_metrics[${index}]"]`);
  private readonly metricControl = (index: number): Locator =>
    this.metricRawInput(index).locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  private readonly addMetricLink = (): Locator =>
    this.page.locator('.report-metrics').getByText('Add New', { exact: true });

  // ── Filters ── WHY a completely different react-select class family
  // (`select__*`, not `is-invalid__*`) for the initial field picker: confirmed
  // live — this is the one place on the whole Create form that doesn't use
  // the codebase-wide `is-invalid__*` convention. The row's own OPERATOR
  // control, once added, reverts to the standard `is-invalid__*` family —
  // confirmed live via direct DOM read of a real filter row.
  private readonly filterFieldSelectControl = (): Locator =>
    this.page.locator('.form-section__filters div[class*="select__control"]');
  private readonly addFilterButton = (): Locator => this.page.locator('button.add-filter');
  private readonly filterRows = (): Locator => this.page.locator('.applied-filters__card .filter-row');
  private readonly filterRow = (index: number): Locator => this.filterRows().nth(index);
  private readonly filterFieldNameLabel = (index: number): Locator =>
    this.filterRow(index).locator('.filter-row__filter-name');
  private readonly filterOperatorControl = (index: number): Locator =>
    this.filterRow(index)
      .locator(`[id$="_input_filters[${index}].operator"]`)
      .locator('xpath=ancestor::div[contains(@class,"is-invalid__control")]');
  // WHY matched by a generic `input[id^="input_filters"]`, not an
  // index-based id: confirmed live — the Value control's real id is
  // FIELD-NAME-based (e.g. `input_filters_source`), not index-based like
  // every other id on this form — a genuine, confirmed exception. Scoping to
  // the specific row (via filterRow(index)) is what keeps this safe despite
  // not being index-keyed itself.
  private readonly filterValueRawInput = (index: number): Locator =>
    this.filterRow(index).locator('input[id^="input_filters"]');
  private readonly filterValueControl = (index: number): Locator =>
    this.filterValueRawInput(index).locator(
      'xpath=ancestor::div[contains(@class,"is-invalid__control")]'
    );
  private readonly filterRemoveIcon = (index: number): Locator =>
    this.filterRow(index).locator('.filter-row__delete');

  private readonly generatePreviewButton = (): Locator =>
    this.page.getByRole('button', { name: 'Generate Preview', exact: true });
  // WHY `#updatedActionBtn, #updateActionBtn`, NOT a bare `<button>` text
  // match: a real live failure (2026-08-21) proved the text-match approach
  // wrong — the Edit page renders BOTH the real Save button AND the
  // Save-As modal's own `#saveReportAs` button (text "Save") simultaneously
  // in the DOM, a genuine strict-mode violation. The real, distinct ids
  // (confirmed live via the failure's own error message) are
  // `#updatedActionBtn` on the Create form and `#updateActionBtn` on the
  // Edit form — one letter apart, easily missed — the identical dual-id
  // shape already documented for this exact gotcha in
  // `docs/PATTERNS.md`'s Save-button note for other modules.
  private readonly saveButton = (): Locator =>
    this.page.locator('#updatedActionBtn, #updateActionBtn');

  // ── Validation — confirmed dual pattern, live 2026-08-21 ──
  private readonly validationCarouselWrapper = (): Locator => this.page.locator('.helptext-wrapper');
  private readonly validationCarouselMessage = (): Locator =>
    this.validationCarouselWrapper().locator('p.help-text.error').first();
  private readonly validationCarouselCount = (): Locator =>
    this.validationCarouselWrapper().locator('.msg-count.error').first();
  private readonly validationCarouselTotal = (): Locator =>
    this.validationCarouselWrapper().locator('.msg-count-total.error').first();
  // WHY `.nth(1)` is safe here, confirmed via a direct outerHTML dump of a
  // real carousel (2026-08-21): the wrapper's `.btn-navigation` group
  // contains EXACTLY two buttons, always in this order — `<button
  // disabled><i class="fa fa-caret-left">` (prev) then `<button><i
  // class="fa fa-caret-right">` (next) — not a guessed position.
  private readonly validationCarouselNextButton = (): Locator =>
    this.validationCarouselWrapper().locator('.btn-navigation button').nth(1);

  // ── Preview / zero-data / error messages — 3 CONFIRMED distinct strings ──
  private readonly previewNoDataMessage = (): Locator =>
    this.page.getByText('Oops, there is no data for the values you have selected');
  // WHY the heading text alone, not the combined heading+paragraph string:
  // a real live failure (2026-08-21) proved this message is split across
  // TWO separate DOM elements — a `<h6>` heading ("Oops, report cannot be
  // generated for the data being requested") and a SEPARATE `<p>`
  // ("Would you want to try changing any parameters?") — confirmed via the
  // failure's own accessibility snapshot. `getByText()` requires a single
  // element/text node containing the full string, which none does; matching
  // the heading alone is sufficient to prove the no-data state.
  private readonly detailsNoDataMessage = (): Locator =>
    this.page.getByRole('heading', {
      name: 'Oops, report cannot be generated for the data being requested',
    });
  // WHY `.first()`, despite the confirmed-live exact string: this generic
  // "something went wrong" toast shape is a documented, recurring,
  // UNRELATED background-noise pattern elsewhere in this codebase's own
  // ErrorCollector — an unrelated background request firing the identical
  // generic toast concurrently with this assertion's real target is a real,
  // if low-probability, strict-mode-violation risk this guards against
  // cheaply.
  private readonly backendRangeRejectionMessage = (): Locator =>
    this.page.getByText(/Oops\.\.\.something went wrong!/).first();

  // ── Details page ──
  // WHY `:has(p)`, not a bare `main h1`: a real live failure (2026-08-21)
  // found TWO `<h1>` elements exist on the Details page — a genuine strict-
  // mode violation. The real report-name heading has the confirmed live
  // structure `<h1><p>{Report Name}</p></h1>` (investigation-notes-
  // reports.md Part B §8) — filtering for the one with a nested `<p>`
  // disambiguates it from whatever the second, unrelated `<h1>` is.
  private readonly detailHeading = (): Locator => this.page.locator('main h1').filter({ has: this.page.locator('p') });
  // WHY `button.dropdown-toggle:has(i.fa-ellipsis-v)`, NOT `#openActionsMenu`:
  // confirmed live — `#openActionsMenu` is a real, confirmed DUPLICATE id
  // shared by two other buttons (the chart-type toggle and the Save
  // split-button), neither of which is the ellipsis menu. The ellipsis
  // button carries no id at all — its FontAwesome icon class is the only
  // reliable, confirmed-unique anchor.
  private readonly ellipsisButton = (): Locator =>
    this.page.locator('button.dropdown-toggle[data-toggle="dropdown"]').filter({
      has: this.page.locator('i.fa-ellipsis-v'),
    });
  private readonly ellipsisMenuItem = (text: string): Locator =>
    this.page
      .locator('.dropdown-menu.show')
      .locator('a.dropdown-item, button.dropdown-item')
      .filter({ hasText: text });
  // WHY `button#confirm.btn-danger`: confirmed live — the identical shared
  // delete-confirm modal component every other module in this codebase
  // already uses (`docs/PATTERNS.md`'s own note that this shape
  // is shared codebase-wide), not a Reports-specific one.
  private readonly deleteConfirmButton = (): Locator => this.page.locator('button#confirm.btn-danger');
  // WHY two distinct `#openActionsMenu` buttons, disambiguated by parent
  // class — confirmed live via direct DOM read of both: the chart-type
  // toggle's own `.btn-group.btn-save-dd` parent has NO `.mr-2`; the Save
  // split-button's parent DOES (`.btn-group.btn-save-dd.mr-2`). This is a
  // real, confirmed duplicate-id bug in the app itself, not a locator
  // mistake — see the module-level comment on REPORT_VERIFICATION_API_CONFIG
  // for the same "confirmed live, not assumed" discipline applied here.
  private readonly chartTypeToggle = (): Locator =>
    this.page.locator('div.btn-group.btn-save-dd:not(.mr-2) button.dropdown-toggle-split');
  private readonly saveSplitToggle = (): Locator =>
    this.page.locator('div.btn-group.btn-save-dd.mr-2 button.dropdown-toggle-split');
  private readonly saveAsMenuItem = (): Locator => this.page.locator('#createActionMenu');
  private readonly saveMenuItem = (): Locator => this.page.locator('#updateActionMenu');
  private readonly saveAsModal = (): Locator => this.page.locator('#reportSaveAsModal');
  private readonly saveAsNameInput = (): Locator => this.saveAsModal().locator('#name');
  private readonly saveAsDescriptionInput = (): Locator => this.saveAsModal().locator('#description');
  private readonly saveAsConfirmButton = (): Locator => this.page.locator('#saveReportAs');
  private readonly chartTypeMenuItem = (label: 'Bar Chart' | 'Pie Chart' | 'Table'): Locator =>
    this.page
      .locator('.dropdown-menu.show button.chart-option')
      .filter({ has: this.page.locator('.option-label', { hasText: label }) });

  private readonly reportHeaderMetricName = (): Locator => this.page.locator('.report__header .metric-name');
  // WHY an exact-anchored regex, not a bare substring `hasText`: Dimension
  // values are freeform app data (owner names, status labels, etc.) —
  // exactly the shape prone to substring overlap (e.g. "Won"/"Not Won") that
  // would otherwise throw a real strict-mode violation the moment two rows'
  // labels overlap.
  private readonly reportBodyDimensionValueByLabel = (label: string): Locator =>
    this.page
      .locator('.report__body .dimension-1.multidimensional-chart-cell')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(label)}\\s*$`) })
      .first();
  private readonly tableModeDrillThroughLinks = (): Locator =>
    this.page.locator('.report__body a[target="_blank"]');
  // WHY `.footer-title`/`.footer-values`, only present in Table chart-type
  // mode: confirmed live — Bar/Pie mode carry the total INSIDE the header's
  // own `data-original-title` (see reportHeaderMetricName above); Table mode
  // additionally renders a distinct Total row at the bottom of the body.
  private readonly tableModeTotalValue = (): Locator =>
    this.page.locator('.footer-title').filter({ hasText: 'Total' }).locator('xpath=following-sibling::div//span');

  // ──────────────────────────────────────────────────────────
  // 3. Constructor
  // ──────────────────────────────────────────────────────────
  constructor(page: Page) {
    super(page);
  }

  // ──────────────────────────────────────────────────────────
  // 4. Private Helpers
  // ──────────────────────────────────────────────────────────

  // WHY a shared "open the menu" helper for every `is-invalid__*`
  // react-select on this form, rather than a bare `control.click()` at each
  // call site: confirmed live (2026-08-21) — a raw click on the control div
  // itself is unreliable, the SAME confirmed race already documented
  // elsewhere in this codebase for other modules' react-selects (the
  // "Search ..." placeholder / the current single-value both overlay and
  // intercept pointer events on first open). Clicking whichever of the two
  // is actually visible inside the control — placeholder (nothing chosen
  // yet) or single-value (already has a value) — is what reliably opens the
  // menu; a bare `force: true` click on the outer control was tried first
  // and confirmed NOT to open the menu at all (a synthetic click bypasses
  // react-select's own pointer-down listener).
  // WHY a pre-click check for an already-open menu (2026-08-21, defensive
  // hardening — root cause NOT independently reproduced live on demand,
  // per rule 10): two separate real `--retries=0` CI-speed runs hit the
  // identical `css-1dsbpcp` interception signature at different points in
  // this file's react-select sequences, but a faithful manual replay of
  // the exact same sequence (both slow-paced and fully back-to-back, no
  // artificial waits) could not reproduce it either time — consistent
  // with a genuine timing-sensitive race that only manifests under real
  // automated-test speed/load, not something provably fixed by inspection
  // alone. Plausible mechanism, supported by the two real captures: a
  // react-select control (confirmed live elsewhere in this file that some
  // picklist-shaped Value controls auto-open their own menu on mount,
  // independent of any click from this code) can already have a menu open
  // by the time this method runs, and `closeMenuRobustly()`'s own
  // post-select close-wait can resolve "hidden" a moment before the
  // backdrop element is actually gone from hit-testing. Checking for, and
  // proactively closing, ANY currently-open menu before attempting to
  // open a new one closes that gap without depending on which specific
  // control caused it.
  private async ensureNoOpenMenu(): Promise<void> {
    const openMenu = this.page.locator('.is-invalid__menu, .select__menu').first();
    if (await openMenu.isVisible().catch(() => false)) {
      await this.page.keyboard.press('Escape');
      await openMenu.waitFor({ state: 'hidden', timeout: config.timeouts.expect }).catch((error: unknown) => {
        throw new Error(`Reports: a react-select menu is still open after Escape — it would block the next click: ${String(error)}`);
      });
    }
  }

  // WHY this method exists at all, and what it's REALLY protecting
  // against — the full, confirmed root cause (2026-08-21), found via
  // MutationObserver + network instrumentation across several real,
  // repeated live reproductions, not inferred from symptoms alone:
  //
  // This app loads several third-party widgets on every page (already
  // known to this codebase's own `errorFilters.ts` as noise sources —
  // `find.userpilot.io`, `flow-api.viasocket.com`). One of them
  // (`flow-api.viasocket.com/users/register`) fires an async registration
  // call within the first ~300-450ms after page load. Handling ITS
  // response triggers an app-level re-render — confirmed live via a
  // MutationObserver watching `is-invalid__control`'s own class list: the
  // control gains `is-invalid__control--menu-is-open` (menu genuinely
  // opens) and then LOSES it again 20-160ms later (torn back down), with
  // zero interaction from our own code in between. This is a real,
  // external, uncontrollable timing collision between this app's own
  // third-party widget lifecycle and whichever react-select menu happens
  // to be open during that ~0.3-0.6s window after page load — not a bug
  // in our click logic, and not something we can fix by clicking
  // differently or by blocking the widget's network traffic (tried live:
  // aborting `viasocket.com` requests via `page.route()` made the widget
  // retry aggressively enough to saturate the CDP connection and hang the
  // whole browser session — confirmed live, reverted immediately. Waiting
  // for the widget's OWN network response before interacting was ALSO
  // tried and confirmed insufficient — the disruptive re-render lands
  // ~130-160ms AFTER the response, not synchronously with it, so a
  // response-based gate doesn't reliably outlast it either).
  //
  // Given the trigger is real, external, and not reliably awaitable, the
  // correct fix is not to retry BLINDLY (the previous, now-superseded
  // version of this method: 3 attempts, each accepting a single instant
  // of visibility as "success") — a menu that opens and is torn down 20ms
  // later WOULD satisfy a single-instant visibility check, which is
  // exactly why that version still failed under real automated speed. The
  // fix is to verify the menu survives a stability window sized to the
  // measured disruption (20-160ms observed, 500ms is >10x margin) before
  // trusting it — implemented as `waitFor({state:'hidden', timeout})`
  // TIMING OUT (i.e. it stayed visible) being the success case, since
  // Playwright has no direct "assert this stays true for N ms" API and
  // this codebase forbids an unconditional, fixed-duration sleep — this is
  // a real, condition-based wait (for hiding), not a blind sleep; it only ever
  // "succeeds" by genuinely NOT observing the menu disappear.
  private async clickToOpenMenu(trigger: Locator, menu: Locator, description: string): Promise<void> {
    const attempts = 5;
    const STABILITY_WINDOW_MS = 500;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // WHY (2026-09-07, PROD Build #4): this click used to be unguarded —
      // when the target was genuinely covered by a stuck backdrop (see
      // closeMenuRobustly()'s own comment below for the confirmed mechanism),
      // BasePage.click()'s internal 15s actionability wait throws, and that
      // exception previously escaped this ENTIRE 5-attempt loop immediately
      // on attempt 1 — zero protection against "click can't land because
      // something else is covering the target", only against "menu opens
      // then closes". Treat a thrown click the same as opened === false.
      const clicked = await this.click(
        trigger,
        `${description}: open menu (attempt ${attempt}/${attempts})`
      )
        .then(() => true)
        .catch((error) => {
          logger.warn(
            `${description}: click to open menu failed on attempt ${attempt}/${attempts}: ${String(error)}`
          );
          return false;
        });
      if (!clicked) continue;
      const opened = await menu
        .waitFor({ state: 'visible', timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (!opened) {
        logger.warn(`${description}: menu did not open on attempt ${attempt}/${attempts}`);
        continue;
      }
      const tornDown = await menu
        .waitFor({ state: 'hidden', timeout: STABILITY_WINDOW_MS })
        .then(() => true)
        .catch(() => false);
      if (!tornDown) return;
      logger.warn(
        `${description}: menu opened then closed again within ${STABILITY_WINDOW_MS}ms on attempt ` +
          `${attempt}/${attempts} (torn down by an app-level re-render — see this method's own comment) — retrying`
      );
    }
    // Final attempt already exhausted — surface a real, clear timeout.
    await menu.waitFor({ state: 'visible', timeout: config.timeouts.expect });
  }

  private async openIsInvalidMenu(control: Locator, description: string): Promise<void> {
    await this.ensureNoOpenMenu();
    const trigger = control.locator('[class*="__single-value"], [class*="__placeholder"]').first();
    await this.clickToOpenMenu(trigger, this.page.locator('.is-invalid__menu'), description);
  }

  // WHY the Escape fallback after a failed close-wait, rather than
  // `force: true` on the NEXT control's click (tried and reverted,
  // 2026-08-21): live investigation of a real, reproduced failure
  // (`.filter-row__delete` click stuck for the full 30s behind a
  // `css-1dsbpcp` "intercepting" div) found via direct DOM inspection that
  // this div is NOT stale leftover portal debris — its own ancestor chain
  // is `css-1dsbpcp` → `.is-invalid__menu` → a body-level portal wrapper —
  // meaning a REAL, still-open react-select menu was rendering a
  // full-viewport (1680×907, x=0/y=0) click-catcher backdrop, because this
  // exact menu's own post-select close-wait had already timed out and been
  // silently swallowed one step earlier. `force: true` on the NEXT click
  // would have punched through that backdrop without ever closing the
  // still-logically-open menu underneath it — masking the symptom, not
  // fixing it. Confirmed live that `page.keyboard.press('Escape')`
  // reliably closes this exact stuck menu (`.is-invalid__menu`/
  // `.select__menu` count 1→0, the backdrop div gone with it) — so the
  // real fix is making THIS method's own close-wait robust, not forcing
  // through whatever it leaves behind.
  private async closeMenuRobustly(menu: Locator, description: string): Promise<void> {
    const closed = await menu
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (closed) return;
    logger.warn(`${description}: menu did not close on its own after selecting — closing via Escape`);
    await this.page.keyboard.press('Escape');
    const closedAfterEscape = await menu
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (closedAfterEscape) return;
    // WHY (2026-09-07, PROD Build #4): confirmed live 2026-08-21 that a
    // single Escape does not always land in time under real load — this
    // silently swallowed that second failure entirely, leaving a genuinely
    // still-open menu's full-viewport click-catcher backdrop in place to
    // stall a LATER, unrelated click for its own full 15s+ actionability
    // wait with no diagnostic trail pointing back here. One more Escape+wait
    // cycle, and this time a loud warning either way so a recurrence is
    // diagnosable instead of a bare downstream timeout.
    logger.warn(`${description}: menu still open after first Escape — retrying Escape once more`);
    await this.page.keyboard.press('Escape');
    const closedAfterSecondEscape = await menu
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .then(() => true)
      .catch(() => false);
    if (!closedAfterSecondEscape) {
      logger.warn(
        `${description}: menu STILL open after two Escape attempts — a later click may stall on its ` +
          `leftover backdrop; this is the pre-existing best-effort limit of this recovery`
      );
    }
  }

  private async selectExactFromIsInvalidMenu(
    control: Locator,
    optionText: string,
    description: string
  ): Promise<void> {
    await this.openIsInvalidMenu(control, description);
    const menu = this.page.locator('.is-invalid__menu');
    const option = menu
      .locator('.is-invalid__option')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(optionText)}\\s*$`) })
      .first();
    await option.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await option.click();
    await this.closeMenuRobustly(menu, description);
    logger.success(`${description} set to: ${optionText}`);
  }

  // WHY reads then closes via Escape, never leaves the menu open: used only
  // for read-only inspection (dedup checks, listing live options) — closing
  // afterward leaves the form in the same state the caller found it in.
  private async getIsInvalidMenuOptionTexts(control: Locator, description: string): Promise<string[]> {
    await this.openIsInvalidMenu(control, description);
    const options = this.page.locator('.is-invalid__menu .is-invalid__option');
    await options.first().waitFor({ state: 'visible', timeout: config.timeouts.expect });
    const texts = (await options.allInnerTexts()).map((t) => t.trim());
    await this.page.keyboard.press('Escape');
    await this.ensureReactSelectMenuClosed(`${description} (option list read)`);
    return texts;
  }

  // WHY the Filters field-picker needs its own, separate open/select pair:
  // confirmed live — it uses the `select__*` class family, not
  // `is-invalid__*`, the one place on this whole form that diverges from the
  // codebase-wide react-select convention.
  private async selectExactFromSelectFamilyMenu(optionText: string): Promise<void> {
    await this.ensureNoOpenMenu();
    const menu = this.page.locator('.select__menu');
    await this.clickToOpenMenu(this.filterFieldSelectControl(), menu, 'Select Filter field picker');
    const option = menu
      .locator('.select__option')
      .filter({ hasText: new RegExp(`^\\s*${this.escapeRegExp(optionText)}\\s*$`) })
      .first();
    await option.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await option.click();
    await this.closeMenuRobustly(menu, 'Select Filter field picker');
  }

  // WHY this helper duplicates BasePage.fetchAuthenticatedApiData()'s
  // JWT-extraction technique instead of extending that method: this file
  // must never edit BasePage.ts (out of scope for this build — see the
  // task's own hard rule 3) and that method is GET-only with no body
  // parameter, while every ground-truth endpoint this module needs is a
  // POST carrying a `jsonRule` filter body (confirmed live — see
  // REPORT_VERIFICATION_API_CONFIG's own comment). Mirrors the exact same
  // token-extraction technique, just with `method`/`body` added.
  private async postAuthenticatedApiDataOnce(
    url: string,
    body: Record<string, unknown>
  ): Promise<
    | { ok: true; data: Record<string, unknown> | null }
    | { ok: false; retryable: boolean; detail: string }
  > {
    const result = await this.page.evaluate(
      async ({ fetchUrl, fetchBody }) => {
        try {
          const raw = localStorage.getItem('token');
          if (!raw) return { ok: false as const, reason: 'no-token-in-localStorage' };
          const payload = JSON.parse(atob(raw.split('.')[1]));
          const accessToken = payload?.data?.accessToken;
          if (!accessToken) return { ok: false as const, reason: 'no-accessToken-in-decoded-token' };
          const res = await fetch(fetchUrl, {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(fetchBody),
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
      { fetchUrl: url, fetchBody: body }
    );

    if (!result.ok) {
      const detail =
        result.reason === 'http-error'
          ? `HTTP ${result.status}${result.body ? ` — ${result.body}` : ''}`
          : result.reason === 'exception'
            ? (result.message ?? 'exception')
            : result.reason;
      // ADR 0014 section 1: only a transport error, 429 or 5xx is retryable; a 400/401/403/404 is final
      const retryable =
        result.reason === 'exception' || (result.reason === 'http-error' && isRetryableHttpStatus(result.status ?? 0));
      return { ok: false, retryable, detail };
    }
    return { ok: true, data: result.data };
  }

  // ADR 0016 (B3, plan section 11 #8): this POST is a read (a search with a filter body), so it is safe
  // to repeat; it is retried only for transport errors, 429 and 5xx (ADR 0014 section 1), logged each
  // time, and the final error carries the status and body instead of a bare null.
  private async postAuthenticatedApiData(
    url: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const maxAttempts = 3;
    let lastDetail = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const outcome = await this.postAuthenticatedApiDataOnce(url, body);
      if (outcome.ok) return outcome.data;
      lastDetail = outcome.detail;
      logger.warn(`postAuthenticatedApiData: POST ${url} attempt ${attempt}/${maxAttempts} failed (${outcome.detail})`);
      if (!outcome.retryable || attempt === maxAttempts) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
    throw new Error(`POST ${url} did not return usable data: ${lastDetail}`);
  }

  private async getApiCountForWindow(
    entityType: ReportEntityType,
    from: Date,
    to: Date,
    filters?: ReportFilter[]
  ): Promise<number> {
    const cfg = REPORT_VERIFICATION_API_CONFIG[entityType];
    // WHY throw rather than silently skip an unmapped filter: a silently
    // unscoped ground-truth query is exactly the bug this param exists to
    // fix (see REPORT_FILTER_FIELD_TO_API_FIELD's own WHY comment) — a
    // caller passing a filter this method can't apply must fail loudly, not
    // quietly re-introduce the same divergence in a new form.
    const extraRules = (filters ?? []).map((f) => {
      if (f.operator !== 'Equals') {
        throw new Error(
          `getApiCountForWindow(${entityType}): filter operator "${f.operator}" on field "${f.field}" ` +
            'has no confirmed API translation — extend REPORT_FILTER_FIELD_TO_API_FIELD (and confirm ' +
            'the real operator shape live) before using it here.'
        );
      }
      const apiField = REPORT_FILTER_FIELD_TO_API_FIELD[entityType]?.[f.field];
      if (!apiField) {
        throw new Error(
          `getApiCountForWindow(${entityType}): no confirmed API field for filter "${f.field}" — ` +
            'add it to REPORT_FILTER_FIELD_TO_API_FIELD after confirming the real field name live.'
        );
      }
      return { id: apiField, field: apiField, type: 'string', operator: 'equal', value: f.value };
    });
    const body = {
      jsonRule: {
        condition: 'AND',
        rules: [
          {
            id: 'createdAt',
            field: 'createdAt',
            type: 'date',
            operator: 'between',
            value: [from.toISOString(), to.toISOString()],
          },
          ...extraRules,
        ],
        valid: true,
      },
      // WHY always sent, even for the 6 endpoints confirmed to tolerate its
      // absence: see REPORT_VERIFICATION_API_CONFIG's own comment — Task's
      // endpoint genuinely 500s without it.
      fields: [],
    };
    const url = `${buildApiUrl(cfg.path)}?page=${cfg.startPage}&size=1&sort=createdAt,desc`;
    const data = await this.postAuthenticatedApiData(url, body);
    const totalElements = data?.totalElements;
    if (typeof totalElements !== 'number') {
      throw new Error(
        `getApiCountForWindow(${entityType}): expected a numeric totalElements from ${url}, got ${JSON.stringify(data)}`
      );
    }
    return totalElements;
  }

  private async waitForReportListPage(): Promise<void> {
    await this.waitForEntityListPage(
      // WHY an anchored regex, never a bare substring: CLAUDE.md rule 15 —
      // confirmed live real endpoint is `/v3/reports/search`.
      (res) =>
        res.url().match(/\/v3\/reports\/search(?:\?.*)?$/) !== null &&
        res.request().method() === 'POST' &&
        res.status() === 200,
      this.reportsListTable(),
      'Reports'
    );
  }

  private async waitForReportDetailPage(): Promise<Response> {
    const response = await this.waitForEntityDetailPage(
      /\/reports\/details\//,
      (res) => res.url().match(/\/v3\/reports\/\d+(?:\?.*)?$/) !== null && res.request().method() === 'GET',
      'Report detail'
    );
    return response;
  }

  private captureReportIdFromUrl(): string | null {
    const match = this.page.url().match(/\/reports\/details\/(\d+)/);
    return match ? match[1] : null;
  }

  // ──────────────────────────────────────────────────────────
  // 5. Navigation
  // ──────────────────────────────────────────────────────────

  // QA 2026-12-07: the Reports list is scoped to ONE entity type by tabs (Lead is the default, `/sales/reports/leads/list`, the search is
  // filtered by `reportType = lead`); a report of another type is only listed under its own tab. Verified live: Lead -> /leads/,
  // Deal -> /deals/, ... (every tab was walked live on 2026-12-07; the list URL slug and the `reportType` the list searches with are below).
  private static readonly LIST_TAB_SLUG: Record<ReportListTab, string> = {
    Lead: 'leads',
    Deal: 'deals',
    Contact: 'contacts',
    Company: 'companies',
    Task: 'tasks',
    Meeting: 'meetings',
    Quotation: 'quotations',
    'Call log': 'calls',
    Email: 'emails',
  };

  async goToReportsList(reportType?: ReportListTab): Promise<void> {
    logger.info(`Navigating to Reports list${reportType ? ` (${reportType} tab)` : ''}`);
    const slug = reportType ? ReportsPage.LIST_TAB_SLUG[reportType] : undefined;
    await this.navigateTo(`${config.appUrl}/sales/reports/${slug ? `${slug}/` : ''}list`);
    await this.waitForReportListPage();
    logger.success('On Reports list page');
  }

  // WHY via the list page's own button, never a direct
  // `navigateTo('/sales/reports/create')`: confirmed live (investigation-
  // notes-reports.md's own Part B) — a direct goto intermittently rendered a
  // completely blank page (no React mount) twice in one investigation
  // session, with no session-expiry cause; both times, reaching the same
  // page via the list page's own "Create New Report" button worked cleanly.
  // The create form takes its Entity Type from the list tab it is opened from (QA, seen live 2026-12-07 on all nine tabs: the control
  // already shows that tab's entity; opened from the default list or by the /sales/reports/create URL it shows Lead). Since the
  // entity-lock change (staging, seen live 2026-12-16, admin and restricted) the control is also LOCKED: its input is `disabled` and its
  // control has `is-invalid__control--is-disabled`, a click opens no menu. So an entity is chosen by opening ITS tab, never in the form.
  async goToCreateReport(entityType?: ReportListTab): Promise<void> {
    logger.info(`Opening Create Report form${entityType ? ` from the ${entityType} tab` : ''}`);
    await this.goToReportsList(entityType);
    await this.click(this.createReportButton(), 'Create New Report button');
    // WHY waitForRendered (2026-11-04, reports.spec.ts:594, 2026-11-03 sandbox run): `GET /v1/reports/config/leads`
    // answered HTTP 400 after 27 s and the app replaced the form with its "Something is broken" screen; the plain
    // waitFor then sat 120 s on a control that could not appear.
    await this.waitForRendered(this.categoryControl(), 'Create Report form (Category)');
    if (entityType) await this.assertEntityTypePreselected(entityType);
    logger.success('Create Report form opened');
  }

  async assertEntityTypePreselected(entityType: ReportListTab): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.entityTypeValue(), `The create form should open with "${entityType}" preselected`).toHaveText(entityType, { timeout: config.timeouts.expect })
    );
  }

  // WHAT: the Entity Type control cannot be changed in the create form. HOW: the control carries the disabled class and its input is
  // disabled (seen live on staging 2026-12-16); a click must open no menu. The click is `force`d past Playwright's actionability check on
  // purpose: a plain click on this control times out because the control ignores pointer events, which is the lock, not a flake.
  async assertEntityTypeLocked(): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.entityTypeControl(), 'The Entity Type control should carry the disabled class').toHaveClass(/is-invalid__control--is-disabled/, {
        timeout: config.timeouts.expect,
      });
      await expect(this.entityTypeInput(), 'The Entity Type input should be disabled').toBeDisabled({ timeout: config.timeouts.expect });
    });
    await this.entityTypeControl().click({ force: true, timeout: config.timeouts.expect });
    await expect(this.page.locator('.is-invalid__menu'), 'Clicking the locked Entity Type control should open no menu').toHaveCount(0);
  }

  async goToReportDetails(reportId: string): Promise<void> {
    logger.info(`Navigating to report details: ${reportId}`);
    await this.navigateTo(`${config.appUrl}/sales/reports/details/${reportId}`);
    await this.waitForReportDetailPage();
    logger.success(`On report details page: ${reportId}`);
  }

  async goToReportEdit(reportId: string): Promise<void> {
    logger.info(`Navigating to report edit: ${reportId}`);
    await this.navigateTo(`${config.appUrl}/sales/reports/edit/${reportId}`);
    await this.reportNameInput().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    logger.success(`On report edit page: ${reportId}`);
  }

  // ──────────────────────────────────────────────────────────
  // 6. Form Actions
  // ──────────────────────────────────────────────────────────

  async selectCategory(category: ReportCategory): Promise<void> {
    await this.selectExactFromIsInvalidMenu(this.categoryControl(), category, 'Report Type (category)');
  }

  // WHY this wrapper exists (2026-09-09, same pattern as
  // BasePage.skipDedicatedCustomFieldTestIfAbsent() / each module's own
  // skipIfCustomFieldsAbsent() — Rule 7): the Reports "Quotation" entity
  // type was deployed to QA only at that date, NOT to stage/prod — confirmed
  // directly: main run 34357689027 (ENV=prod) failed both Quotation tests
  // with `.is-invalid__menu` timing out waiting for a "Quotation" option that
  // genuinely did not exist there, a real deployment gap, not a flake. A LIVE
  // presence check is used instead of a static `config.env` check: it is
  // self-healing, once Quotation reporting ships the check stops skipping
  // with zero code changes. Must be called BEFORE any test-data creation so
  // a skip on an undeployed environment leaves no orphaned Quotation records.
  // WHY the Quotation TAB, not the Entity Type menu (2026-12-16): the create
  // form's Entity Type is locked to the tab it was opened from (see
  // goToCreateReport()), so its menu cannot be opened any more (the click
  // failed 5/5 on QA, run 49532185739). The Reports list has one tab per
  // available entity, so the tab's presence is the same fact. The Lead tab is
  // awaited first so that "no Quotation tab" is read from a rendered tab strip.
  async skipIfQuotationEntityTypeUnavailable(): Promise<void> {
    await this.goToReportsList();
    await this.withSessionExpiryRecovery(() =>
      expect(this.listTab('Lead'), 'The Reports tab strip should render before the Quotation tab is checked').toBeVisible({
        timeout: config.timeouts.expect,
      })
    );
    const available = (await this.listTab('Quotation').count()) > 0;
    test.skip(
      !available,
      'Quotation reports are not deployed to this environment (no Quotation tab on the Reports list), skipping until it ships; see docs/known-issues/ci-pipelines.md'
    );
  }

  async selectChartTypeOnForm(chartType: ChartType): Promise<void> {
    await this.selectExactFromIsInvalidMenu(this.chartTypeControl(), chartType, 'Chart Type');
  }

  async selectDateFilter(fieldName: string): Promise<void> {
    await this.selectExactFromIsInvalidMenu(this.dateFilterControl(), fieldName, 'Date Filter');
  }

  async selectDateRangeOption(option: DateRangeOption): Promise<void> {
    await this.selectExactFromIsInvalidMenu(this.dateRangeControl(), option, 'Date Range');
  }

  // WHY this drives the SAME SingleDatePicker interaction pattern already
  // proven for Deals/Quotations/Call Logs (click input → forward-click
  // calendar → click day cell by aria-label), not a fresh invention: this is
  // the identical widget (confirmed live, investigation-notes-reports.md
  // Part B §2 — same "Press the down arrow key to interact with the
  // calendar" accessibility hint already documented elsewhere in this
  // codebase for other modules' date pickers).
  // WHY the caption text is parsed with `.filter(Boolean)`, not just
  // `.first()`: confirmed live — react-dates renders 3 `.CalendarMonth_caption`
  // elements (previous/current/next, for its sliding transition), but only
  // the currently-visible one actually has text; the other two are empty.
  private async getCurrentlyDisplayedCalendarMonth(): Promise<{ month: number; year: number }> {
    const texts = await this.page.locator('.CalendarMonth_caption').allInnerTexts();
    const visibleCaption = texts.find((t) => t.trim().length > 0);
    if (!visibleCaption) {
      throw new Error('getCurrentlyDisplayedCalendarMonth: no visible .CalendarMonth_caption text found');
    }
    const [monthName, yearStr] = visibleCaption.trim().split('\n');
    const month = new Date(`${monthName} 1, ${yearStr}`).getMonth();
    return { month, year: parseInt(yearStr, 10) };
  }

  private async selectDateInPicker(input: Locator, date: Date): Promise<void> {
    const dayLabel = formatDateForCalendarLabel(date);
    await this.click(input, `date picker input (target: ${dayLabel})`);
    const dayCell = this.calendarDayByLabel(dayLabel);
    let found = await dayCell
      .waitFor({ state: 'visible', timeout: 1000 })
      .then(() => true)
      .catch(() => false);
    let attempts = 0;
    // WHY the navigation distance/direction is RE-READ from the ACTUAL
    // currently-displayed calendar month on EVERY iteration, not computed
    // once upfront: found via a second real live failure (2026-08-21) — a
    // version that read the displayed month ONCE before the loop (correct
    // fix for the End-Date-inherits-Start's-position bug documented below)
    // still failed intermittently under real automated-test speed: the
    // initial single check computed a distance of 0 (genuinely on the
    // right month), but the target day cell still wasn't found on the
    // first check (a transient render lag right as the calendar opened),
    // so the loop navigated FORWARD by its already-computed direction
    // regardless — landing 3 months past the target with no way to
    // self-correct, since the direction/distance were fixed before the
    // loop started. Re-reading the caption and recomputing the diff each
    // iteration means a stale or momentarily-wrong first read gets
    // corrected on the very next pass instead of compounding.
    //
    // Original bug this superseded, kept for context: the End Date
    // calendar does NOT reset to the current month when opened — it
    // reopens showing whatever month the Start Date calendar was last
    // navigated to (already documented for day-level navigation in the
    // R17 fix; this is the same fact applying to month-level navigation
    // too). A version that computed distance from `Date.now()` correctly
    // navigated Start Date (6 years back, calendar genuinely starts on
    // "now") but then failed selecting End Date = today, because the
    // calendar was still sitting 6 years in the past.
    //
    // WHY a generous fixed safety cap (100), not a computed bound: since
    // direction/distance are now recomputed every iteration, the loop
    // self-corrects toward the target regardless of any single iteration's
    // reading, so a large fixed backstop against a genuine infinite-loop
    // bug is the only real requirement — comfortably above the ~72-month
    // worst case this suite actually exercises (six years), with margin
    // for the day-of-month edge cases the old `+ 3` margin covered.
    const maxAttempts = 100;
    while (!found && attempts < maxAttempts) {
      const { month: currentMonth, year: currentYear } = await this.getCurrentlyDisplayedCalendarMonth();
      const signedMonthDiff = (date.getFullYear() - currentYear) * 12 + (date.getMonth() - currentMonth);
      if (signedMonthDiff === 0) {
        // Already on the right month by this reading, but the day cell
        // still isn't visible — give it one more, longer look before
        // concluding navigation is genuinely needed (guards against the
        // exact transient-render-lag race this fix targets).
        found = await dayCell
          .waitFor({ state: 'visible', timeout: 2000 })
          .then(() => true)
          .catch(() => false);
        if (found) break;
        // WHY fail fast here instead of falling through to a nav click:
        // found via a real live failure (2026-08-21) — navigating away
        // when the month reading is already correct just guarantees the
        // NEXT iteration navigates back (diff flips to ±1, then to 0
        // again), an endless two-step oscillation that burns the entire
        // safety cap without ever making real progress. If the day cell
        // genuinely isn't on a month confirmed correct twice, the real
        // problem is the day-cell locator itself, not navigation — fail
        // loudly with a distinct message instead of masking it as "wrong
        // month" for up to 100 attempts.
        throw new Error(
          `selectDateInPicker: on the correct month for "${dayLabel}" but the day cell was never found — ` +
            'likely a locator mismatch (e.g. an aria-label variant), not a navigation problem'
        );
      }
      const navButton = signedMonthDiff < 0 ? this.calendarBackwardButton() : this.calendarForwardButton();
      await this.click(navButton, `calendar ${signedMonthDiff < 0 ? 'backward' : 'forward'}`);
      found = await dayCell
        .waitFor({ state: 'visible', timeout: 1000 })
        .then(() => true)
        .catch(() => false);
      attempts++;
    }
    if (!found) {
      throw new Error(`selectDateInPicker: could not find day cell for "${dayLabel}" after ${attempts} attempts`);
    }
    await dayCell.click();
  }

  // WHY this exists (added 2026-08-26, see verifyRunCountForEntity()'s own
  // WHY comment on its two call sites): returns a new Date whose LOCAL
  // getters (getHours()/getMinutes()/getDate()/toLocaleDateString(), in ANY
  // process timezone) report the Asia/Kolkata (IST) wall-clock numbers for
  // the given instant — the standard toLocaleString-then-reparse trick.
  // `date.toLocaleString('en-US', {timeZone:'Asia/Kolkata'})` renders the
  // instant as IST wall-clock text with no zone marker; re-parsing that text
  // via `new Date(string)` interprets it as local time in whatever zone is
  // currently running, which is exactly what makes this correct on both an
  // IST dev machine and a UTC CI runner alike — verified live under both
  // (`TZ=UTC node -e ...` and this repo's own IST dev environment both
  // produced the identical, correct IST wall-clock output for the same
  // input instant).
  private toIstWallClockDate(date: Date): Date {
    return new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  }

  // WHY this exists as its own method rather than reusing
  // BasePage.selectDateTimeCustomField() (added 2026-08-25 for the
  // narrow-window option): that method's time-input lookup is built around
  // the custom-field suffix convention (`customFieldSuffix()`), not Reports'
  // own `..._input_dateFilter.startDate_time`/`endDate_time` id pattern — a
  // thin, locator-adapted copy of its already-proven rc-time-picker
  // column-click sequence, matching this file's own established precedent of
  // NOT sharing `selectDateInPicker()` across modules for the same reason
  // (see `docs/KNOWN_ISSUES_ACTIVE.md` KI-24 — several native date pickers in
  // this codebase are independently duplicated per module rather than
  // consolidated).
  private async fillTimeInPicker(input: Locator, date: Date, description: string): Promise<void> {
    // WHY force: true — the rc-time-picker input sits behind a clock icon
    // that can intercept the click at its exact center, same as confirmed
    // live for the custom-field version this pattern is copied from.
    await this.click(input, `${description}: open time picker`, true);
    await this.page.waitForSelector('.rc-time-picker-panel', { timeout: config.timeouts.expect });
    const hour12 = date.getHours() % 12 === 0 ? 12 : date.getHours() % 12;
    const hourStr = String(hour12).padStart(2, '0');
    const minuteStr = String(date.getMinutes()).padStart(2, '0');
    const amPm = date.getHours() < 12 ? 'am' : 'pm';
    const columns = this.page.locator('.rc-time-picker-panel:visible .rc-time-picker-panel-select');
    await columns
      .nth(0)
      .locator('li', { hasText: new RegExp(`^${hourStr}$`) })
      .click();
    await columns
      .nth(1)
      .locator('li', { hasText: new RegExp(`^${minuteStr}$`) })
      .click();
    await columns
      .nth(2)
      .locator('li', { hasText: new RegExp(`^${amPm}$`, 'i') })
      .click();
    await this.page.keyboard.press('Escape');
    // WHY waiting for the panel to actually hide, not a blind wait: confirmed
    // live for the identical widget in BasePage.selectDateTimeCustomField() —
    // rc-time-picker closes and unhides the underlying field when Escape is
    // pressed, a real DOM-state signal to wait on instead of guessing a
    // duration.
    await this.page
      .waitForSelector('.rc-time-picker-panel', { state: 'hidden', timeout: 3000 })
      .catch(() => {});
    logger.success(`${description}: time set to ${hourStr}:${minuteStr} ${amPm}`);
  }

  // WHY `includeTime` is a plain optional boolean, default false (added
  // 2026-08-25): byte-identical behavior for every existing caller — none of
  // which have ever filled the time inputs, all relying on the app's own
  // default (12:00 am start / 11:59 pm end). Passing true is what
  // verifyRunCountForEntity()'s new narrow-window option uses to get a
  // genuinely minutes-wide UI window instead of a whole-day one.
  async fillCustomDateRange(start: Date, end: Date, includeTime = false): Promise<void> {
    logger.info(`Filling custom date range: ${start.toDateString()} → ${end.toDateString()}`);
    await this.selectDateInPicker(this.customStartDateInput(), start);
    if (includeTime) {
      await this.fillTimeInPicker(this.customStartTimeInput(), start, 'Start Date');
    }
    await this.selectDateInPicker(this.customEndDateInput(), end);
    if (includeTime) {
      await this.fillTimeInPicker(this.customEndTimeInput(), end, 'End Date');
    }
    logger.success('Custom date range filled');
  }

  async addDimensionRow(): Promise<void> {
    await this.click(this.addDimensionLink(), 'Add New dimension row');
  }

  async selectDimension(index: number, value: string): Promise<void> {
    await this.selectExactFromIsInvalidMenu(this.dimensionControl(index), value, `Dimension row ${index}`);
  }

  // WHY this returns whether an app-level error was captured, rather than
  // asserting it directly: this is a CONFIRMED real Kylas application bug
  // (investigation-notes-reports.md's Edge Case Investigation §3) —
  // `removeDimension()` throws `TypeError: Cannot read properties of
  // undefined (reading 'fieldType')` when removing a row that was NEVER
  // given a value, but throws nothing when removing a filled row. The row is
  // still removed from the UI either way (confirmed live) — the caller
  // decides what to assert (bug-reproduction tests assert
  // `appErrorCaptured === true`; the filled-row contrast test asserts
  // `false`), per decision #6's requirement to capture the error rather than
  // silently ignore or suppress it.
  async removeDimensionRow(index: number): Promise<{ appErrorCaptured: boolean }> {
    const captured: string[] = [];
    const onConsole = (msg: ConsoleMessage): void => {
      if (msg.type() === 'error') captured.push(msg.text());
    };
    const onPageError = (err: Error): void => {
      captured.push(err.message);
    };
    this.page.on('console', onConsole);
    this.page.on('pageerror', onPageError);
    try {
      await this.click(this.dimensionRemoveIcon(index), `remove dimension row ${index}`);
      await this.dimensionRow(index)
        .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
        .catch(() => {
          /* row may already be fully detached rather than merely hidden */
        });
    } finally {
      this.page.off('console', onConsole);
      this.page.off('pageerror', onPageError);
    }
    const appErrorCaptured = captured.some((m) => /removeDimension|fieldType/i.test(m));
    if (appErrorCaptured) {
      logger.warn(
        `removeDimensionRow(${index}): confirmed real Kylas app-side error captured — ${captured.join(' | ')}`
      );
    }
    return { appErrorCaptured };
  }

  async addMetricRow(): Promise<void> {
    await this.click(this.addMetricLink(), 'Add New metric row');
  }

  async selectMetric(index: number, value: string): Promise<void> {
    await this.selectExactFromIsInvalidMenu(this.metricControl(index), value, `Metric row ${index}`);
  }

  // WHY the Value control's shape is handled generically, not by a
  // per-field-type branch the caller must know about: confirmed live — a
  // picklist-shaped field (e.g. Source) renders the standard `is-invalid__*`
  // react-select for Value; a plain text field (e.g. Last Name) renders a
  // bare `.form-control` text input instead. Checking whether an
  // `is-invalid__control` ancestor exists for the same raw input
  // distinguishes the two without the caller needing to know in advance.
  async addFilter(field: string, operator: ReportFilterOperator, value?: string): Promise<void> {
    logger.info(`Adding filter: ${field} ${operator} ${value ?? '(no value)'}`);
    await this.selectExactFromSelectFamilyMenu(field);
    await this.click(this.addFilterButton(), 'Add Filter button');
    const newRowIndex = (await this.filterRows().count()) - 1;

    if (operator !== 'Equals') {
      await this.selectExactFromIsInvalidMenu(
        this.filterOperatorControl(newRowIndex),
        operator,
        `Filter row ${newRowIndex} operator`
      );
    }

    if (value !== undefined) {
      const valueControlCount = await this.filterValueControl(newRowIndex).count();
      if (valueControlCount > 0) {
        await this.selectExactFromIsInvalidMenu(
          this.filterValueControl(newRowIndex),
          value,
          `Filter row ${newRowIndex} value`
        );
      } else {
        await this.fill(this.filterValueRawInput(newRowIndex), value, `Filter row ${newRowIndex} value`);
      }
    }
    logger.success(`Filter added: ${field} ${operator} ${value ?? ''}`);
  }

  async removeFilterRow(index: number): Promise<void> {
    await this.click(this.filterRemoveIcon(index), `remove filter row ${index}`);
    await this.filterRow(index)
      .waitFor({ state: 'hidden', timeout: config.timeouts.expect })
      .catch(() => {
        /* row may already be fully detached */
      });
  }

  async clickGeneratePreview(): Promise<void> {
    await this.click(this.generatePreviewButton(), 'Generate Preview');
  }

  async clickSaveButton(): Promise<void> {
    await this.click(this.saveButton(), 'Save report');
  }

  // WHY entity type + category are ALWAYS set BEFORE dimension/metric/
  // filters/date range, never after: confirmed live (investigation-notes-
  // reports.md's §5, "Report Type / Chart Type / Entity Type mid-form
  // switching") — changing EITHER Entity Type or Report Type (category)
  // destructively clears whatever Dimension was already selected, resetting
  // it to an empty, required-error state. Chart Type is the one field
  // confirmed NON-destructive, so it's set last, after everything else that
  // could be cleared.
  async fillReportForm(data: ReportData): Promise<void> {
    logger.info(`Filling report form: ${data.name}`);
    await this.fill(this.reportNameInput(), data.name, 'Report Name');
    if (data.description) {
      await this.fill(this.reportDescriptionInput(), data.description, 'Report Description');
    }

    // WHY skipped when already at the form's own default: avoids an
    // unnecessary interaction (and the destructive dimension-clear it would
    // trigger) when the caller's data already matches the default — every
    // create form loads with reportType='Lead'/category='One Dimensional'.
    // The entity is locked in the form (see goToCreateReport()), so it cannot be selected here: the form must already be on
    // data.reportType, i.e. it was opened from that entity's tab. A mismatch is a caller error and fails loudly.
    const shownEntity = (await this.entityTypeValue().innerText()).trim();
    if (shownEntity !== data.reportType) {
      throw new Error(
        `fillReportForm: the form shows entity "${shownEntity}" but the data is for "${data.reportType}". The Entity Type is locked in the ` +
          `create form; open it from the "${data.reportType}" tab with goToCreateReport('${data.reportType}') (createReport() does).`
      );
    }
    if (data.category !== 'One Dimensional') {
      await this.selectCategory(data.category);
    }
    // WHY set BEFORE Dimension/Metric, and only when explicitly requested:
    // confirmed live this does not itself clear Dimension/Metric (unlike
    // Entity Type/Report Type) — set here purely so a caller needing a
    // SPECIFIC Date Filter (e.g. "Created At" regardless of an entity
    // type's own default — see the field's own comment in reportFactory.ts)
    // doesn't have it silently overridden by anything filled after it.
    if (data.dateFilter) {
      await this.selectDateFilter(data.dateFilter);
    }

    await this.selectDimension(0, data.dimension);
    if (data.category === 'Multi Dimensional' && data.secondDimension) {
      await this.addDimensionRow();
      await this.selectDimension(1, data.secondDimension);
    }
    await this.selectMetric(0, data.metric);

    for (const filter of data.filters ?? []) {
      await this.addFilter(filter.field, filter.operator, filter.value);
    }

    if (data.dateRangeOption && data.dateRangeOption !== 'Current Month') {
      await this.selectDateRangeOption(data.dateRangeOption);
      if (data.dateRangeOption === 'Custom' && data.customDateRange) {
        await this.fillCustomDateRange(
          data.customDateRange.start,
          data.customDateRange.end,
          data.customDateRange.includeTime ?? false
        );
      }
    }

    if (data.chartType !== 'Bar') {
      await this.selectChartTypeOnForm(data.chartType);
    }
    logger.success(`Report form filled: ${data.name}`);
  }

  // ──────────────────────────────────────────────────────────
  // 7. Search & Open
  // ──────────────────────────────────────────────────────────

  // WHY a real Enter keypress after fill(), not fill() alone: confirmed live
  // (investigation-notes-reports.md Part B §9) — `#fulltext-search`'s
  // `fill()` alone populates the input's value but never re-runs the search;
  // only pressing Enter afterward does. A genuinely different mechanism from
  // Quotations'/Companies' own search (icon click), so this is a
  // Reports-specific method, not a shared BasePage one.
  async searchReportsList(term: string): Promise<void> {
    logger.info(`Searching reports list: ${term}`);
    await this.fill(this.searchInput(), term, 'Reports search input');
    // B6 (staging probe 2026-11-17): typing sends no request; only Enter fires `POST /v3/reports/search`. The old
    // code waited for a request after the fill (always the full 15 s, swallowed), pressed Enter, then waited again
    // (swallowed). One strict wait armed before Enter.
    await this.saveAndAwait(() => this.page.keyboard.press('Enter'), {
      method: 'POST',
      urlRe: /^\/v3\/reports\/search\/?$/,
      description: 'searchReportsList: POST /v3/reports/search',
      timeout: 15000,
    });
  }

  // ── Reports list entity tabs (QA 2026-12-07, verified live) ──
  // `div.nav.nav-tabs.header-tabs[role="tablist"]` holding `a.nav-link[role="tab"]` (href "#", no ids, no test ids, no aria-selected: the
  // selected tab carries the class `active`). Order (changed 2026-12-18, staging): Lead, Deal, Contact, Company, Call log, Meeting, Task, Quotation, Email; Lead is the
  // default. Each tab has its own URL, its own heading ("<Name> Reports") and its own search (`reportType` = lead, deal, contact, company,
  // task, meeting, call, email, quotation). A search that matches nothing shows `.no-data-component` "No results found!".
  private readonly listTabs = (): Locator => this.page.getByRole('tablist').getByRole('tab');
  private readonly listTab = (name: string): Locator => this.page.getByRole('tablist').getByRole('tab', { name, exact: true });

  async expectListTabs(names: string[]): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.listTabs(), `The Reports list tabs should be exactly: ${names.join(', ')}`).toHaveText(names, { timeout: config.timeouts.expect })
    );
  }

  /** `selected` is the only tab with the class `active`. */
  async expectOnlyListTabActive(selected: string, names: string[]): Promise<void> {
    for (const name of names) {
      await this.withSessionExpiryRecovery(() =>
        name === selected
          ? expect(this.listTab(name), `The "${name}" tab should be the active one`).toHaveClass(/\bactive\b/, { timeout: config.timeouts.expect })
          : expect(this.listTab(name), `The "${name}" tab should not be active`).not.toHaveClass(/\bactive\b/, { timeout: config.timeouts.expect })
      );
    }
  }

  /** Clicks a tab; the list's own search for that entity is armed before the click. Returns the `reportType` that search used. */
  async selectListTab(name: string): Promise<string> {
    logger.info(`Selecting the Reports list tab "${name}"`);
    const response = await this.saveAndAwait(() => this.listTab(name).click(), {
      method: 'POST',
      urlRe: /^\/v3\/reports\/search\/?$/,
      description: `Reports list search after selecting the "${name}" tab (POST /v3/reports/search)`,
    });
    const rules = ((response.request().postDataJSON() as { jsonRules?: Array<{ field?: string; value?: unknown }> } | null)?.jsonRules ?? []);
    return String(rules.find((rule) => rule.field === 'reportType')?.value ?? '');
  }

  async expectListUrlAndHeading(slug: string, heading: string): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.page, `The "${heading}" list has its own URL`).toHaveURL(new RegExp(`/sales/reports/${slug}/list`), { timeout: config.timeouts.expect });
      await expect(this.page.getByRole('heading', { name: heading, exact: true }), `The list heading should read "${heading}"`).toBeVisible({
        timeout: config.timeouts.expect,
      });
    });
  }

  async expectNoSearchResults(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.getByText('No rows found', { exact: true }), 'A search that matches nothing should say "No rows found"').toBeVisible({ timeout: config.timeouts.expect })
    );
  }

  async openReportFromList(name: string, reportType: ReportEntityType): Promise<void> {
    // WHY navigated first, never assumed: same real hang this file's
    // assertReportVisibleInList() fix documents — searchReportsList() itself
    // requires already being on the list page.
    await this.goToReportsList(reportType);
    await this.searchReportsList(name);
    const row = this.reportRowByName(name).first();
    await row.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(row, `report row: ${name}`);
    await this.waitForReportDetailPage();
  }

  // ──────────────────────────────────────────────────────────
  // 8. Edit Actions
  // ──────────────────────────────────────────────────────────

  private async openEllipsisMenu(): Promise<void> {
    await this.click(this.ellipsisButton(), 'Report details ellipsis menu');
    await this.page.locator('.dropdown-menu.show').waitFor({ state: 'visible', timeout: config.timeouts.expect });
  }

  async openEditForm(): Promise<void> {
    await this.openEllipsisMenu();
    await this.click(this.ellipsisMenuItem('Edit'), 'Edit report');
    await this.reportNameInput().waitFor({ state: 'visible', timeout: config.timeouts.navigation });
  }

  async updateReportDescription(newDescription: string): Promise<void> {
    await this.fill(this.reportDescriptionInput(), newDescription, 'Report Description (edit)');
  }

  async saveEditForm(): Promise<void> {
    await this.clickSaveButton();
    await this.waitForReportDetailPage();
  }

  async openDeleteDialog(): Promise<void> {
    await this.openEllipsisMenu();
    await this.click(this.ellipsisMenuItem('Delete'), 'Delete report');
    await this.page.locator('#confirmModal').waitFor({ state: 'visible', timeout: config.timeouts.expect });
  }

  async confirmDelete(): Promise<void> {
    await this.click(this.deleteConfirmButton(), 'Confirm delete report');
    await this.waitForReportListPage();
  }

  async openSaveAsDialog(): Promise<void> {
    await this.click(this.saveSplitToggle(), 'Save split-button toggle');
    await this.click(this.saveAsMenuItem(), 'Save As');
    await this.saveAsModal().waitFor({ state: 'visible', timeout: config.timeouts.expect });
  }

  // WHY returns the new report's real id captured from the resulting URL,
  // not just void: confirmed live — clicking Save inside the "Save Report
  // As" modal navigates directly to the NEW report's own details page
  // (`/sales/reports/details/<newId>`), not back to the original.
  async completeSaveAs(newName?: string): Promise<{ id: string; name: string }> {
    if (newName) {
      await this.fill(this.saveAsNameInput(), newName, 'Save As — new name');
    }
    const finalName = newName ?? (await this.saveAsNameInput().inputValue());
    // WHY the original id is captured BEFORE clicking, then used as a
    // negative match afterward: found via two rounds of real live failures
    // (2026-08-21). First fix attempt — waiting for `.report__header
    // .dimension-name` to become visible — was ALSO confirmed live to be
    // insufficient: Save As clones the original report's own Dimension, so
    // the OLD (still-displayed) page's own dimension-name element already
    // satisfies that wait, immediately, with no real navigation required.
    // Neither `waitForReportDetailPage()`'s generic URL regex
    // (`/\/reports\/details\//`, no specific id) nor any content-based
    // check can distinguish "still on the old page" from "on the new page"
    // when Save As is, by definition, a near-identical clone — the ONLY
    // reliable signal is the URL's id portion actually changing from what
    // it was before this action.
    const originalId = this.captureReportIdFromUrl();
    // WHY (2026-11-03, reports.spec "save as"): Save As POSTs /v3/reports like a create, and it
    // can return the same HTTP 500 01403004. Without reading that response the test waited out
    // the whole waitForURL timeout. Armed before the click; a rejected save fails at once.
    const clickSaveAsConfirm = async (): Promise<Response | null> => {
      const saveResponse = this.page
        .waitForResponse(
          (res) => res.request().method() === 'POST' && this.isReportCreatePath(res),
          { timeout: config.timeouts.navigation }
        )
        .catch(() => null);
      await this.click(this.saveAsConfirmButton(), 'Save As — confirm');
      return saveResponse;
    };
    const firstResponse = await clickSaveAsConfirm();
    if (await this.isKnownTransientReportSaveBug(firstResponse)) {
      // WHY one retry here, with a check first (2026-11-19, sandbox 44361216176 reports.spec:866: Save As answered
      // 500 / 01403004 on the attempt and on Playwright's retry, passed on the next run; shard 1 logged 9 such
      // 500s in 18 min, KI-60). Same exact status + code as createReport's retry. ADR 0017: a create is repeated
      // only after a check shows it was not written; an unavailable check fails by name.
      await this.assertSaveAsNotWrittenBeforeRetry(finalName, originalId);
      logger.warn(
        `Save As: POST /v3/reports returned 500/${this.REPORT_CREATE_TRANSIENT_ERROR_CODE} (known backend defect, ` +
          'KI-60); report not found by name — confirming Save As once more'
      );
      if (!(await this.saveAsModal().isVisible())) {
        await this.openSaveAsDialog();
      }
      if ((await this.saveAsNameInput().inputValue()) !== finalName) {
        await this.fill(this.saveAsNameInput(), finalName, 'Save As — new name (retry)');
      }
      await this.failIfReportSaveRejected(await clickSaveAsConfirm(), 'Save As (after the one 01403004 retry)');
    } else {
      await this.failIfReportSaveRejected(firstResponse, 'Save As');
    }
    await this.page.waitForURL(
      (url) => /\/reports\/details\/\d+/.test(url.pathname) && !url.pathname.endsWith(`/${originalId}`),
      { timeout: config.timeouts.navigation }
    );
    await this.waitForReportDetailPage();
    // WHY there is deliberately NO wait here for `.report__header
    // .dimension-name` (an earlier version of this method had one, added
    // then removed the same day): confirmed live — that element only
    // renders when the report's own filters/dimension/metric combination
    // matches at least one real record. A report built with a filter that
    // matches zero records (a real, legitimate, user-confirmed app state,
    // not a bug) renders "Oops, report cannot be generated for the data
    // being requested" INSTEAD of the normal header — so waiting for the
    // header would incorrectly fail a perfectly successful Save As on a
    // zero-data report. The URL-diff check above is the correct, complete
    // signal that Save As succeeded: a new report genuinely exists at a
    // new id. Whether that new report's own filters happen to match any
    // data is a separate, orthogonal question this method has no business
    // asserting on behalf of every caller.
    const id = this.captureReportIdFromUrl();
    if (!id) {
      throw new Error('completeSaveAs: could not capture the new report ID from the resulting URL');
    }
    logger.success(`Save As completed — new report ID: ${id}, name: ${finalName}`);
    return { id, name: finalName };
  }

  // WHY `page.waitForEvent('download')`, Playwright's own standard API for
  // this: no BasePage precedent exists for file download (only upload, via
  // `setInputFiles()`) — this is the correct, idiomatic mechanism, not a
  // custom invention.
  async downloadReportCsv(): Promise<string> {
    await this.openEllipsisMenu();
    const downloadPromise = this.page.waitForEvent('download', { timeout: config.timeouts.expect });
    await this.click(this.ellipsisMenuItem('Download'), 'Download report CSV');
    const download = await downloadPromise;
    const filePath = await download.path();
    if (!filePath) {
      throw new Error('downloadReportCsv: download event fired but produced no readable file path');
    }
    return fs.readFileSync(filePath, 'utf-8');
  }

  async switchChartType(label: 'Bar Chart' | 'Pie Chart' | 'Table'): Promise<void> {
    await this.click(this.chartTypeToggle(), 'Chart type toggle');
    const menuItem = this.chartTypeMenuItem(label);
    await menuItem.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await menuItem.click();
  }

  // WHY returns `Response | null` rather than asserting internally: the
  // CALLER needs to assert opposite things for "Created At" (a real request
  // fires) vs. "Report Name" (none does, a confirmed real sort-affordance
  // bug) — this method stays a neutral observation, not a hardcoded
  // expectation either way.
  async clickListColumnSort(columnName: string): Promise<Response | null> {
    const responsePromise = this.page
      .waitForResponse(
        (res) =>
          res.url().match(/\/v3\/reports\/search(?:\?.*)?$/) !== null && res.request().method() === 'POST',
        { timeout: 5000 }
      )
      .catch(() => null);
    await this.click(this.listColumnHeader(columnName), `list column header: ${columnName}`);
    return responsePromise;
  }

  // ──────────────────────────────────────────────────────────
  // 9. Assertions
  // ──────────────────────────────────────────────────────────

  async assertReportsListLoaded(): Promise<void> {
    await this.assertVisible(this.reportsListTable(), 'Reports list table');
    await this.assertVisible(this.searchInput(), 'Reports search input');
    await this.assertVisible(this.createReportButton(), 'Create New Report button');
  }

  async assertReportSaved(reportId: string): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.page).toHaveURL(new RegExp(`/reports/details/${reportId}$`))
    );
  }

  // WHY `goToReportsList()` on EVERY attempt, including the first, not
  // just on retry: found via a real live run (2026-08-21) — this method is
  // very often called right after `createReport()`, which leaves the
  // browser on the report's DETAILS page, not the list. `#fulltext-search`
  // doesn't exist there at all (confirmed live, investigation-notes-
  // reports.md's own "no search input anywhere on the Details page"
  // finding) — omitting this navigation on the first attempt hung the
  // entire test for its full `test.setTimeout()` budget, because
  // `BasePage.fill()`'s own `locator.waitFor({state:'visible'})` call
  // carries no explicit timeout and silently inherits the outer test
  // timeout instead of failing fast. Matches QuotationsPage.
  // retryFindInList()'s own proven shape, which navigates on every
  // attempt for the identical reason.
  // WHY this checks the SPECIFIC row via reportRowByName(), not "any
  // non-empty row exists": confirmed live (2026-08-21) — the backend's
  // `/v3/reports/search` does fuzzy, per-word OR matching, not exact-phrase
  // matching. Searching a name containing the word "check" (as every
  // Save-As test's generated name here does, via its own "-saveas-check-"
  // suffix) returned 10 rows in a live check, most of them unrelated
  // leftover reports from other runs that merely share that one word — the
  // exact same false-positive class already documented for Quotations'
  // assertQuotationInList() (docs/KNOWN_ISSUES_ACTIVE.md KI-23). An "any
  // non-empty result" check would have passed regardless of whether our own
  // report was really among them. reportRowByName()'s `hasText` filter is a
  // real, client-side substring check against each row's own rendered text
  // — a fundamentally different, precise mechanism from the backend's fuzzy
  // search, and immune to this false-positive class.
  private async searchReportsListUntilFound(name: string, reportType?: ReportEntityType): Promise<boolean> {
    const { retries } = this.retryConfig;
    let found = false;
    for (let attempt = 1; attempt <= retries && !found; attempt++) {
      await this.goToReportsList(reportType);
      await this.searchReportsList(name);
      found = (await this.reportRowByName(name).count()) > 0;
    }
    return found;
  }

  /** `reportType`: the report's entity type, for a report that is not a Lead report (the list shows one entity type per tab). */
  async assertReportVisibleInList(name: string, reportType?: ReportEntityType): Promise<void> {
    const found = await this.searchReportsListUntilFound(name, reportType);
    const { retries } = this.retryConfig;
    expect(found, `Expected "${name}" to appear in the Reports list after ${retries} attempt(s)`).toBe(true);
  }

  // WHY `reportType` is required (2026-12-08): the list shows ONE entity type per tab, so searching the default Lead tab for a Deal
  // report finds nothing whether or not the report exists, and the "not visible" check would pass without proving anything. Omitting
  // the type is a compile error, not a silent Lead search.
  async assertReportNotVisibleInList(name: string, reportType: ReportEntityType): Promise<void> {
    await this.goToReportsList(reportType);
    await this.searchReportsList(name);
    // Same reportRowByName() precision as assertReportVisibleInList() above
    // — the fuzzy backend search can return unrelated rows for a name that
    // was genuinely never created, which a bare "row count is 0" check
    // would wrongly fail on.
    await this.withSessionExpiryRecovery(() =>
      expect(this.reportRowByName(name), `Expected "${name}" to NOT appear in the Reports list`).toHaveCount(0)
    );
  }

  // WHY a direct API call to confirm the real 404, not just the frontend's
  // fallback page: confirmed live (investigation-notes-reports.md Edge Case
  // Investigation §7) — the backend returns a genuine `GET
  // /v3/reports/<id>` → HTTP 404 before any per-viewer data-scoping
  // question would even arise; the frontend's own fallback is a generic,
  // unpolished "Something is broken here" page, not a purpose-built
  // access-denied message — both are asserted so a future fix to either
  // layer alone is still caught.
  async assertReportNotFoundDirectAccess(reportId: string): Promise<void> {
    const responsePromise = this.page
      .waitForResponse(
        (res) => res.url().match(/\/v3\/reports\/\d+(?:\?.*)?$/) !== null && res.request().method() === 'GET',
        { timeout: config.timeouts.navigation }
      )
      .catch(() => null);
    await this.navigateTo(`${config.appUrl}/sales/reports/details/${reportId}`);
    const response = await responsePromise;
    expect(response, 'Expected a GET /v3/reports/<id> response for the direct-access attempt').not.toBeNull();
    expect(response?.status()).toBe(404);
    // WHY `.first()`: this generic fallback string is a low-specificity
    // phrase with no scoping container confirmed live — cheap insurance
    // against a strict-mode violation if it's ever rendered more than once.
    await this.assertVisible(this.page.getByText(/Something is broken here/i).first(), 'generic fallback page');
  }

  // WHY parses `data-original-title`, never the visible text: confirmed live
  // — the visible text is comma-formatted ("1,023"), while
  // `data-original-title` holds the raw, parseable integer inside
  // parentheses ("Number of Leads (1023)") — the same "empty title, real
  // content in a data attribute" pattern already documented elsewhere in
  // this codebase for other modules' icons.
  // WHY this races the header metric against detailsNoDataMessage(), rather
  // than only ever waiting on the metric: found via a real live failure
  // (2026-08-25, R36/R64 fix verification) — confirmed via this file's own
  // pre-existing evidence (completeSaveAs()'s WHY comment above, and
  // detailsNoDataMessage()'s own WHY comment, both 2026-08-21) that
  // `.report__header .metric-name` does NOT render at all when a report's
  // filter/dimension/metric combination matches zero real records — the app
  // instead renders "Oops, report cannot be generated for the data being
  // requested." Before this fix, a genuinely-zero report could only ever
  // produce a hard 10s TimeoutError here (confirmed live), never a parsed
  // `0` — harmless for the 14+ existing callers whose report windows are
  // broad enough to almost never legitimately hit zero, but a real gap for
  // any narrowly-filtered report (e.g. verifyRunCountForEntity()'s optional
  // `filters` param, added the same session specifically so a report can be
  // scoped to one uniquely-tagged entity) where hitting exactly zero after a
  // deletion is the CORRECT, expected outcome, not an error.
  async getReportTotalFromHeader(): Promise<number> {
    return this.withSessionExpiryRecovery(async () => {
      const metricName = this.reportHeaderMetricName();
      const noDataMessage = this.detailsNoDataMessage();
      const isZero = await Promise.race([
        metricName.waitFor({ state: 'visible', timeout: config.timeouts.expect }).then(() => false),
        noDataMessage.waitFor({ state: 'visible', timeout: config.timeouts.expect }).then(() => true),
      ]);
      if (isZero) {
        return 0;
      }
      const title = await metricName.getAttribute('data-original-title');
      const match = title?.match(/\((\d+)\)/);
      if (!match) {
        throw new Error(`getReportTotalFromHeader: could not parse a total from data-original-title="${title}"`);
      }
      return parseInt(match[1], 10);
    });
  }

  // WHY a pure parser, separate from the network-capture method below:
  // confirmed live (2026-08-26, real network capture during report
  // creation/open) — POST /v3/reports/<plural>?timezone=Asia%2FCalcutta is
  // the ACTUAL API call that computes and returns a report's real data: an
  // array of dimension-value buckets, each `{id, name, values: [n], ...}`,
  // where `values[0]` is this bucket's own metric value. For the single-
  // dimension, single-COUNT-metric reports verifyRunCountForEntity() always
  // builds, the report's own displayed total is the SUM of every bucket's
  // `values[0]` — confirmed live: a 1-owner, 1-lead report returned
  // `[{"id":2733,"name":"Playwright Stage ","values":[1],...}]`, matching
  // the header's own displayed total of 1 exactly. An empty array (`[]`) —
  // confirmed live for a genuinely zero-match report — sums to 0 with no
  // special-casing needed, unlike getReportTotalFromHeader()'s own DOM-based
  // read (see that method's own WHY comment on the header/no-data-message
  // race this was built to work around; that workaround stays as-is for
  // getReportTotalFromHeader()'s other, unrelated callers).
  private sumReportDataResponse(body: unknown): number {
    if (!Array.isArray(body)) {
      throw new Error(`sumReportDataResponse: expected an array response body, got ${JSON.stringify(body)}`);
    }
    return body.reduce((sum: number, bucket: unknown) => {
      const values = (bucket as { values?: unknown })?.values;
      if (!Array.isArray(values) || typeof values[0] !== 'number') {
        throw new Error(`sumReportDataResponse: bucket missing a numeric values[0]: ${JSON.stringify(bucket)}`);
      }
      return sum + values[0];
    }, 0);
  }

  // WHY this exists, replacing a DOM scrape with a direct network-response
  // capture, for verifyRunCountForEntity()/waitForReportTotalBelow()
  // specifically (added 2026-08-26): getReportTotalFromHeader() reads a
  // rendered tooltip attribute — a UI PROJECTION of the real data, one hop
  // removed from the actual source. The real source is this exact
  // POST /v3/reports/<plural>?timezone=... call (confirmed live via network
  // capture — it fires every time a report is created or its details page
  // is (re)loaded, before the header even renders). Capturing it directly is
  // both more direct (one fewer layer that could drift — a DOM-rendering bug
  // could theoretically show a stale/wrong number even if the underlying
  // data is correct, which this bypasses entirely) and simpler for the
  // zero-match case (see sumReportDataResponse()'s own WHY comment) — no
  // need to race against a "no data" fallback message. This does NOT
  // replace getApiCountForWindow()'s separate, independent `/v1/search/*`
  // ground-truth check below — that one exists specifically to catch a
  // genuine REPORT-ENGINE bug (the report disagreeing with the real
  // underlying data), which comparing a report's own output against itself
  // could never catch. WHY armed here (returning a Promise to await later),
  // not awaited immediately: Playwright's waitForResponse() must be armed
  // BEFORE the action that triggers the response (report creation or
  // navigation) — the caller arms this, then performs that action, then
  // awaits the returned promise.
  // The body of the POST /v3/reports/<plural> the last captured total came from: it carries the window the report really used.
  private lastReportDataRequestBody: string | null = null;
  // The server's `Date` header of that same answer (whole seconds). Records created after it are not in the report, so every count compared with the report
  // is taken up to this moment (G5, 2026-12-28: deal 113813 was created 4.9 s after the report's data request and counted by a list read 12 s later).
  private lastReportDataServerTime: Date | null = null;

  // The window the last captured report really used, read from that request's `dateRange.value` (the IST-aligned [from, to] the report sends, live on
  // staging 2026-12-28: ["2026-12-27T09:30:00.000Z","2026-12-29T09:30:00.000Z"]). Never rebuilt from the padding rules: the check must measure what the report does.
  private readReportRequestWindow(entityType: ReportEntityType): { from: Date; to: Date } {
    let value: unknown;
    try {
      value = (JSON.parse(this.lastReportDataRequestBody ?? '') as { dateRange?: { value?: unknown } }).dateRange?.value;
    } catch {
      value = undefined;
    }
    const [from, to] = Array.isArray(value) ? value.map((v) => new Date(String(v))) : [];
    if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new Error(
        `readReportRequestWindow(${entityType}): the report's data request carries no readable dateRange.value (body: ${String(this.lastReportDataRequestBody).slice(0, 300)})`
      );
    }
    return { from, to };
  }

  private readReportCutoff(entityType: ReportEntityType): Date {
    if (!this.lastReportDataServerTime) {
      throw new Error(`readReportCutoff(${entityType}): the report's data answer carried no readable Date header`);
    }
    return this.lastReportDataServerTime;
  }

  // The API count of the report's own window, up to the moment the report was computed.
  private async getApiCountAtReportMoment(
    entityType: ReportEntityType,
    filters?: ReportFilter[]
  ): Promise<{ count: number; window: { from: Date; to: Date }; cutoff: Date }> {
    const window = this.readReportRequestWindow(entityType);
    const cutoff = this.readReportCutoff(entityType);
    const to = cutoff < window.to ? cutoff : window.to;
    return { count: await this.getApiCountForWindow(entityType, window.from, to, filters), window, cutoff };
  }

  private armReportDataResponseCapture(entityType: ReportEntityType): Promise<number> {
    const plural = REPORT_SAVE_API_ENDPOINT_PLURAL_CONFIRMED[entityType];
    if (!plural) {
      throw new Error(
        `armReportDataResponseCapture: no confirmed plural endpoint for "${entityType}" — ` +
          'see REPORT_SAVE_API_ENDPOINT_PLURAL_CONFIRMED\'s own comment.'
      );
    }
    // The data call only follows a config read that answered 2xx (live, staging 2026-12-18: 8 of 8 plain loads fired both; with the config read
    // answered 400 the page showed "Something is broken here" and fired no data call). So the same wait also watches that read: a failed one ends
    // the wait at once with ReportConfigReadFailed, never after the full navigation timeout.
    const dataResponse = this.page
      .waitForResponse(
        (res) =>
          res.url().match(new RegExp(`/v3/reports/${plural}(?:\\?.*)?$`)) !== null &&
          res.request().method() === 'POST',
        { timeout: config.timeouts.navigation }
      )
      .then(async (res) => {
        this.lastReportDataRequestBody = res.request().postData();
        const serverDate = new Date(res.headers()['date'] ?? '');
        this.lastReportDataServerTime = Number.isNaN(serverDate.getTime()) ? null : serverDate;
        return this.sumReportDataResponse(await res.json());
      });
    const configFailed = this.page
      .waitForResponse(
        (res) =>
          res.url().match(new RegExp(`/v1/reports/config/${plural}(?:\\?.*)?$`)) !== null &&
          res.request().method() === 'GET' &&
          res.status() >= 400,
        { timeout: config.timeouts.navigation }
      )
      .then((res) => {
        throw new ReportConfigReadFailed(res.status(), res.url());
      });
    const captured = Promise.race([dataResponse, configFailed]).catch((e) => {
      if (e instanceof ReportConfigReadFailed) throw e;
      throw new Error(
        `armReportDataResponseCapture(${entityType}): failed to capture/parse the real ` +
          `/v3/reports/${plural} response: ${String(e)}`
      );
    });
    // armed before the action and awaited later: an early failure must not count as unhandled before the caller reaches its await
    captured.catch(() => undefined);
    return captured;
  }

  // WHY this exists at all, and why it re-navigates instead of sleeping:
  // added 2026-08-25 for R36/R64 (see verifyRunCountForEntity()'s own WHY
  // comment on its `filters` param for the confirmed root cause of why
  // these two tests were flaky — a shared, contamination-prone report
  // window under concurrent CI load, now fixed at the source by scoping the
  // report to one uniquely-tagged entity via an exact-match filter). This
  // retry is a SEPARATE, defense-in-depth layer on top of that real fix —
  // for a distinct, not-yet-confirmed-or-ruled-out possibility (a brief
  // backend indexing/propagation lag between a committed entity deletion
  // and the report engine's own next read reflecting it), mirroring the
  // exact same bounded, re-navigate-don't-sleep idiom already proven for
  // this exact report engine's OTHER retry loop (verifyRunCountForEntity's
  // own mismatch-retry above, and searchReportsListUntilFound() below) —
  // never introduced as a substitute for the filter-based fix, since with
  // the report now scoped to a single entity, a genuine miss here would
  // mean the report never reflects a real deletion at all, not benign noise.
  async waitForReportTotalBelow(reportId: string, priorTotal: number, entityType: ReportEntityType): Promise<number> {
    const { retries } = this.retryConfig;
    let dataPromise = this.armReportDataResponseCapture(entityType);
    await this.goToReportDetails(reportId);
    let total = await dataPromise;
    for (let attempt = 1; attempt < retries && total >= priorTotal; attempt++) {
      logger.info(
        `waitForReportTotalBelow: total (${total}) not yet below prior (${priorTotal}) on attempt ` +
          `${attempt}/${retries} — re-navigating and re-checking`
      );
      dataPromise = this.armReportDataResponseCapture(entityType);
      await this.goToReportDetails(reportId);
      total = await dataPromise;
    }
    return total;
  }

  // WHY this exists next to waitForReportTotalBelow() (2026-11-04, reports.spec.ts R65 "narrow time-scoped window (no
  // filters)", failed on BOTH attempts of the 2026-11-03 sandbox run and passed only on the rerun): that test's report
  // window is the ±5-minute narrowWindow around the test's own lead and has no filter, so it counts EVERY lead any other
  // test creates or deletes in those ~10 minutes. The trace shows the report total moving by itself (6, then 5, then 5
  // before this test deleted anything) and, after this test's DELETE (HTTP 200), reading 5, 5, 5 and 6, 6, 6 again: other
  // workers' new leads offset the one deletion, so `after < before` cannot hold under concurrency. It is NOT report-engine
  // lag: on QA and staging with nothing else running the total dropped on the very first re-read (+2 s) in 3 of 3 runs.
  // The sound unfiltered check is report == live truth over the SAME window: the API (`/v1/search/*`, which already
  // excludes the deleted lead) is read right after each report read, and a report that still counted the deleted lead
  // would stay above the API count. Bounded by the navigation timeout, re-navigating (no sleep) like the other loops.
  // Fix 1 (2026-11-18, R65 scan): the report read and the API read cannot happen at the same instant, and other
  // shards keep creating and deleting leads in the unfiltered window, so a single "report == API after the report"
  // pair flips with the churn. The report read is therefore BRACKETED by two API reads, and the report must lie
  // between them (inclusive): the report was computed at some instant between the reads, and the count moves in
  // small steps, so a value outside [low, high] cannot come from that window. Limit: an excursion that goes up and
  // comes back down entirely between the two reads is invisible to the bracket (it can only make the check more
  // tolerant, never fail it). A report that still counted the deleted lead stays above the high bound.
  async waitForReportTotalToMatchApi(
    reportId: string,
    entityType: ReportEntityType,
    windowStart: Date,
    windowEnd: Date
  ): Promise<{ reportTotal: number; apiLow: number; apiHigh: number }> {
    const deadline = Date.now() + config.timeouts.navigation;
    for (let attempt = 1; ; attempt++) {
      const apiBefore = await this.getNarrowWindowApiCount(entityType, windowStart, windowEnd);
      const dataPromise = this.armReportDataResponseCapture(entityType);
      await this.goToReportDetails(reportId);
      const reportTotal = await dataPromise;
      const apiAfter = await this.getNarrowWindowApiCount(entityType, windowStart, windowEnd);
      const apiLow = Math.min(apiBefore, apiAfter);
      const apiHigh = Math.max(apiBefore, apiAfter);
      if (reportTotal >= apiLow && reportTotal <= apiHigh) {
        logger.success(
          `waitForReportTotalToMatchApi(${entityType}): report=${reportTotal} within API [${apiLow}, ${apiHigh}] on attempt ${attempt}`
        );
        return { reportTotal, apiLow, apiHigh };
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `waitForReportTotalToMatchApi(${entityType}): report shows ${reportTotal} but the API shows [${apiLow}, ${apiHigh}] ` +
            `(read before and after the report) for the +-${this.NARROW_WINDOW_PADDING_MINUTES} min window of ` +
            `[${windowStart.toISOString()}, ${windowEnd.toISOString()}] after ${attempt} read(s) over ` +
            `${Math.round(config.timeouts.navigation / 1000)} s`
        );
      }
      logger.info(
        `waitForReportTotalToMatchApi: report=${reportTotal} api=[${apiLow}, ${apiHigh}] on attempt ${attempt} — re-reading`
      );
    }
  }

  /**
   * The narrow-window report's total, proven against the live API count of the same window with back-to-back reads and a strict comparison:
   * see readReportAgainstStableApi(). Fails by name with every reading when no try settles; never accepts a mismatch.
   */
  async readReportTotalAgainstStableApi(
    reportId: string,
    entityType: ReportEntityType,
    windowStart: Date,
    windowEnd: Date,
    maxTries = 5
  ): Promise<{ reportTotal: number; apiCount: number; readings: StableReading[] }> {
    const result = await readReportAgainstStableApi(
      () => this.getNarrowWindowApiCount(entityType, windowStart, windowEnd),
      async () => {
        const dataPromise = this.armReportDataResponseCapture(entityType);
        await this.goToReportDetails(reportId);
        return dataPromise;
      },
      maxTries
    );
    if (!result.ok) {
      const list = describeStableReadings(result.readings);
      throw new Error(
        `readReportTotalAgainstStableApi(${entityType}): no try settled in ${maxTries} back-to-back reads — the report must equal the API count of the same ` +
          `+-${this.NARROW_WINDOW_PADDING_MINUTES} min window [${windowStart.toISOString()}, ${windowEnd.toISOString()}] when that count did not move around the report run. Readings: ${list}`
      );
    }
    logger.success(
      `readReportTotalAgainstStableApi(${entityType}): report=${result.report} equals the stable API count on try ${result.readings.length}`
    );
    return { reportTotal: result.report, apiCount: result.api, readings: result.readings };
  }

  // The live API count of the same +-5 minute window the narrow-window report uses (verifyRunCountForEntity() compares
  // the report with the UNPADDED window, so on its own it never checks the padded one).
  async getNarrowWindowApiCount(entityType: ReportEntityType, windowStart: Date, windowEnd: Date): Promise<number> {
    const paddedStart = new Date(windowStart);
    const paddedEnd = new Date(windowEnd);
    paddedStart.setMinutes(paddedStart.getMinutes() - this.NARROW_WINDOW_PADDING_MINUTES);
    paddedEnd.setMinutes(paddedEnd.getMinutes() + this.NARROW_WINDOW_PADDING_MINUTES);
    // WHY the start is floored to the minute (staging proof of round 3, 2026-12-10, R65 attempt 1: report 3, API 2 in 5 stable back-to-back pairs on an idle
    // environment): the report's time picker takes hours and minutes only, so the report's window starts at HH:MM:00 of the padded start, while this query kept
    // its seconds. Lead 182322 (created 07:10:21.393) lay 28 s before the API window (07:10:49.068) and inside the report's (07:10:00): API 2, report 3; with the
    // start floored the same API returns 3 (checked live, read-only). The end is left as it is: it lies minutes in the future of every read, so no lead can sit in its
    // partial minute. The comparison stays strict: this aligns the ground truth with the window the report was built with, it does not loosen it.
    return this.getApiCountForWindow(entityType, floorToReportMinute(paddedStart), paddedEnd);
  }

  async assertMetricTotal(expectedTotal: number): Promise<void> {
    const actual = await this.getReportTotalFromHeader();
    expect(actual, `Expected report total ${expectedTotal}, got ${actual}`).toBe(expectedTotal);
  }

  // WHY extracted as its own getter (2026-08-21): the drill-through
  // verification (verifyRunCountForEntity()) needs to read a specific
  // dimension value's own bucket count, not just assert it against a fixed
  // expectation — the same underlying DOM read, reused rather than
  // duplicated.
  async getDimensionValueCount(label: string): Promise<number> {
    return this.withSessionExpiryRecovery(async () => {
      const cell = this.reportBodyDimensionValueByLabel(label);
      await cell.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      const countTooltip = cell.locator('xpath=following-sibling::div//*[@title]');
      const titleAttr = await countTooltip.first().getAttribute('title');
      const actual = titleAttr ? parseInt(titleAttr.replace(/[^\d]/g, ''), 10) : NaN;
      if (Number.isNaN(actual)) {
        throw new Error(`getDimensionValueCount("${label}"): could not parse a count from title="${titleAttr}"`);
      }
      return actual;
    });
  }

  async assertDimensionValueCount(label: string, expectedCount: number): Promise<void> {
    const actual = await this.getDimensionValueCount(label);
    expect(actual, `Expected "${label}" count ${expectedCount}, got ${actual}`).toBe(expectedCount);
  }

  // WHY this exists (2026-08-21, the drill-through verification step the
  // task's own original title for the run-count test promised — "...with
  // drill-through showing exact records" — but the 8-way split had only
  // ever exercised this for Lead, and even then only checked links EXIST,
  // never that the destination page's own count matches): confirmed live
  // — Table chart-type mode is the ONLY mode where a dimension value's
  // count is a real, clickable `<a target="_blank">`, and clicking it
  // genuinely opens a NEW browser tab (a real `target="_blank"` navigation,
  // not something Playwright can observe as an in-page navigation) —
  // `page.context().waitForEvent('page')` is the correct, standard
  // Playwright API for this, not a guess.
  //
  // WHY the destination URL's own query-param name is never parsed or
  // relied upon: confirmed live this is NOT uniform across entity types —
  // Lead uses `ownerId=`, Deal uses `ownedBy=`, Call log uses `owner=`,
  // three different names for the same "Owner"/"Logged By" dimension
  // concept. This method never constructs or inspects that URL — it always
  // clicks the REAL link the app itself rendered, sidestepping the need to
  // know or verify each entity type's own param name.
  async clickDrillThroughForDimensionValue(label: string): Promise<Page> {
    const cell = this.reportBodyDimensionValueByLabel(label);
    const link = cell.locator('xpath=following-sibling::div//a[@target="_blank"]').first();
    await link.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    const popupPromise = this.page.context().waitForEvent('page', { timeout: config.timeouts.expect });
    await link.click();
    const popup = await popupPromise;
    // armed at once, before anything else: the destination list's own search goes out about a second after the tab opens (see
    // getDestinationListTotalCount, which waits for its answer)
    const searchAnswered = popup.waitForResponse(
      (res) => res.request().method() === 'POST' && res.ok() && ReportsPage.LIST_SEARCH_PATH.test(new URL(res.url()).pathname),
      { timeout: config.timeouts.navigation }
    );
    searchAnswered.catch(() => undefined);
    this.destinationSearchAnswers.set(popup, searchAnswered);
    await popup.waitForLoadState('domcontentloaded');
    return popup;
  }

  // A list page's search is `POST /v1/search/<entity>` (leads, deals, contacts, companies) or `POST /v1/<entity>/search` (tasks, meetings,
  // call logs, quotations). The app's own `POST /v1/ai-agent/search` also fits the path but answers 404 on staging, so only an OK answer counts.
  private static readonly LIST_SEARCH_PATH = /^\/v\d+\/(?:search\/[\w-]+|[\w-]+\/search)\/?$/;
  private readonly destinationSearchAnswers = new WeakMap<Page, Promise<Response>>();

  // WHY `span.update`, not `#totalRecords` (changed 2026-08-21, found via a
  // real live failure): confirmed live across all 8 entity types'
  // destination list pages — `#totalRecords` genuinely does NOT EXIST on
  // Task's or Meeting's list page at all (0 matches, confirmed via direct
  // DOM query), which is exactly why the Task/Meeting run-count tests
  // failed with a clean `TimeoutError` waiting for it to become visible —
  // not a timing race, a real missing element. `span.update` was found
  // (via a full-page text-node search for the exact count text) to be
  // universally present and correctly populated across all 8: Lead
  // ("10347 items"), Deal ("8706 items"), Contact ("7792 items"), Company
  // ("6621 items"), Task ("322 items"), Meeting ("9 items"), Quotation
  // ("5782 items"), Call log ("6 call logs") — the same non-uniform
  // wording `#totalRecords` already had to tolerate (Call log says "call
  // logs", not "items"), handled by the same digit-stripping parse below,
  // no new logic needed for that part.
  //
  // WHY the list's own search answer is awaited first (staging 2026-12-09, measured on a report's destination page, 4 of 4 fresh loads): the
  // count shows the placeholder "0 items" at about 1.1 s, then goes blank, then shows the real count (e.g. "415 items") at 1.7-1.9 s, together
  // with the rows. The digit wait below accepts "0 items", and a destination count of 0 is read by verifyRunCountForEntity() as "bucket above
  // list: benign noise", so the check could pass without comparing anything. The answer's `totalElements` is the real count: the displayed
  // number is waited for until it equals it, then read as before. Every expected value is unchanged.
  async getDestinationListTotalCount(destinationPage: Page, bucketCount?: number): Promise<number> {
    const searchAnswered = this.destinationSearchAnswers.get(destinationPage);
    if (!searchAnswered) {
      throw new Error('getDestinationListTotalCount: the page was not opened through clickDrillThroughForDimensionValue(), so its search answer was not awaited');
    }
    let answer: Response;
    try {
      answer = await searchAnswered;
    } catch (error) {
      throw new Error(`getDestinationListTotalCount: the destination list's search was not answered OK (${String(error).split('\n')[0]})`);
    }
    const body = (await answer.json().catch(() => ({}))) as { totalElements?: unknown };
    const totalRecords = destinationPage.locator('span.update').first();
    await totalRecords.waitFor({ state: 'visible', timeout: config.timeouts.navigation });
    if (typeof body.totalElements === 'number') {
      // WHY waiting for the displayed number to equal the answer's total: the element is visible with "0 items" before the answer is drawn
      await expect
        .poll(async () => ((await totalRecords.textContent()) ?? '').replace(/[^\d]/g, ''), {
          timeout: config.timeouts.navigation,
          message: `the destination list's displayed count should become the search answer's total (${body.totalElements})`,
        })
        .toBe(String(body.totalElements));
    } else {
      // an answer without a numeric total (not seen on staging): after the answer, the displayed number is waited for as before
      await expect(totalRecords).toHaveText(/\d/, { timeout: config.timeouts.navigation });
    }
    // Settled: the same number on two consecutive reads, and not the "0 items" placeholder when the bucket it is compared with is above 0
    // (live, staging 2026-12-28: "0 items" at 0.8 s, 36 at 2.3 s). Bounded by the same navigation timeout.
    let previous: string | null = null;
    await expect
      .poll(
        async () => {
          const current = ((await totalRecords.textContent()) ?? '').replace(/[^\d]/g, '');
          const settled = current !== '' && current === previous && (!bucketCount || Number(current) > 0);
          previous = current;
          return settled;
        },
        {
          timeout: config.timeouts.navigation,
          message: `the destination list's count should settle (same on two reads${bucketCount ? `, and above 0 for a bucket of ${bucketCount}` : ''})`,
        }
      )
      .toBe(true);
    const text = await totalRecords.textContent();
    const count = text ? parseInt(text.replace(/[^\d]/g, ''), 10) : NaN;
    if (Number.isNaN(count)) {
      throw new Error(`getDestinationListTotalCount: could not parse a count from "${text}"`);
    }
    return count;
  }

  // The drill-through list's own search (its body and URL, as the app sent them) re-asked twice with one more createdAt rule: records up to the moment the report
  // was computed, and records after that up to the moment the list was answered (the `Date` header of its answer, whole seconds).
  async getDestinationListCountsAroundReportCutoff(
    destinationPage: Page,
    entityType: ReportEntityType,
    from: Date,
    reportCutoff: Date
  ): Promise<{ atReportCutoff: number; createdAfter: number; listCutoff: Date }> {
    const answer = await this.destinationSearchAnswers.get(destinationPage);
    if (!answer) {
      throw new Error('getDestinationListCountsAroundReportCutoff: the page was not opened through clickDrillThroughForDimensionValue()');
    }
    const listCutoff = new Date(answer.headers()['date'] ?? '');
    if (Number.isNaN(listCutoff.getTime())) {
      throw new Error(`getDestinationListCountsAroundReportCutoff(${entityType}): the list's answer carried no readable Date header`);
    }
    const sent = JSON.parse(answer.request().postData() ?? 'null') as { jsonRule?: { condition?: string; rules?: unknown[] } } | null;
    if (!sent?.jsonRule || sent.jsonRule.condition !== 'AND' || !Array.isArray(sent.jsonRule.rules)) {
      throw new Error(
        `getDestinationListCountsAroundReportCutoff(${entityType}): the list's search carries no AND jsonRule to extend: ${String(answer.request().postData()).slice(0, 300)}`
      );
    }
    const url = new URL(answer.request().url());
    // the list's own `page` is kept: Meeting's search is 1-based (startPage 1) and answers 404 to page 0; only the size changes
    url.searchParams.set('size', '1');
    const countBetween = async (start: Date, end: Date): Promise<number> => {
      const rule = { id: 'createdAt', field: 'createdAt', type: 'date', operator: 'between', value: [start.toISOString(), end.toISOString()] };
      const data = await this.postAuthenticatedApiData(url.toString(), {
        ...sent,
        jsonRule: { ...sent.jsonRule, rules: [...(sent.jsonRule?.rules ?? []), rule] },
      });
      if (typeof data?.totalElements !== 'number') {
        throw new Error(`getDestinationListCountsAroundReportCutoff(${entityType}): no numeric totalElements from ${url.pathname}`);
      }
      return data.totalElements;
    };
    const atReportCutoff = await countBetween(from, reportCutoff);
    const createdAfter = listCutoff > reportCutoff ? await countBetween(new Date(reportCutoff.getTime() + 1), listCutoff) : 0;
    return { atReportCutoff, createdAfter, listCutoff };
  }

  async assertAddDimensionLinkVisible(): Promise<void> {
    await this.assertVisible(this.addDimensionLink(), 'Add New (Dimensions)');
  }

  async assertAddDimensionLinkHidden(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.addDimensionLink()).toBeHidden({ timeout: config.timeouts.expect })
    );
  }

  // WHY a plain boolean check, not an assertion: used by R17's own
  // loop-until-the-confirmed-unstable-limit-is-hit logic, which needs to
  // read this as a condition to keep looping on, not fail the test the
  // moment it becomes false.
  async addDimensionLinkIsVisible(): Promise<boolean> {
    return this.addDimensionLink().isVisible().catch(() => false);
  }

  async getFilterRowCount(): Promise<number> {
    return this.filterRows().count();
  }

  // WHY this exists: R20 needs to prove a filter row's Value control is
  // genuinely field-TYPE-dependent (a react-select for a picklist-shaped
  // field like Source, a plain text input for a text field like Last
  // Name), not merely that N filter rows exist — confirmed live
  // (investigation-notes-reports.md Part B §5) both shapes are real.
  async getFilterValueControlKind(index: number): Promise<'select' | 'text'> {
    const selectCount = await this.filterValueControl(index).count();
    return selectCount > 0 ? 'select' : 'text';
  }

  // WHY exposed the same way: the mid-form-switch test needs to read
  // Dimension row 0's CURRENT rendered value (or its empty "Choose"
  // placeholder) to prove Entity Type/Report Type genuinely clear it while
  // Chart Type genuinely does not — a live-state comparison the test itself
  // makes explicit, not a fixed expectation this page object should guess.
  getDimensionControlLocator(index: number): Locator {
    return this.dimensionControl(index);
  }

  async assertMetricControlDisabled(index: number): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.metricControl(index)).toHaveClass(/is-invalid__control--is-disabled/, {
        timeout: config.timeouts.expect,
      })
    );
  }

  async assertMetricControlEnabled(index: number): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.metricControl(index)).not.toHaveClass(/is-invalid__control--is-disabled/, {
        timeout: config.timeouts.expect,
      })
    );
  }

  async assertPreviewNoDataMessage(): Promise<void> {
    await this.assertVisible(this.previewNoDataMessage(), 'Preview panel no-data message');
  }

  async assertDetailsNoDataMessage(): Promise<void> {
    await this.assertVisible(this.detailsNoDataMessage(), 'Details page no-data message');
  }

  async assertBackendRangeRejection(): Promise<void> {
    await this.assertVisible(this.backendRangeRejectionMessage(), 'Backend range-rejection message');
  }

  // WHY (QA + staging 2026-12-07, probes at 25 ms): the carousel's counter changes first and ~130 ms later the app moves focus from the
  // "next" button to the field the message names; for Dimensions that opens the field's invalid menu together with a fixed full-viewport
  // overlay (`css-1dsbpcp`) that swallows the next click. A check for an open menu made right after the count change runs before any of
  // it exists (reports.spec:556 failed 2 of 3 on staging with it). The button losing focus is the app's own hand-off signal; it is
  // awaited, then `ensureNoOpenMenu()` closes whatever the hand-off opened. Not thrown on timeout: a message whose field the app does
  // not focus leaves the button focused, and the click below then behaves as before (logged).
  private async waitForCarouselFocusHandOff(): Promise<void> {
    await expect(this.validationCarouselNextButton(), 'The carousel hands focus to the field its message names').not.toBeFocused({ timeout: config.timeouts.expect }).catch((error: unknown) => {
      logger.warn(`Validation carousel: the app did not move focus off "next" within ${config.timeouts.expect} ms (${String(error).split('\n')[0]})`);
    });
  }

  // WHY reads every carousel message by clicking "next" until the message
  // count stops changing, never a blind wait between clicks: the message
  // count (`.msg-count.error`) updating is the real, observable signal that
  // the carousel has advanced — confirmed live this is a pure client-side
  // state change with no network round-trip, so polling the DOM for that
  // change is both correct and fast.
  async assertValidationCarouselContains(expectedSubstrings: string[]): Promise<void> {
    const wrapper = this.validationCarouselWrapper();
    await wrapper.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    const totalText = (await this.validationCarouselTotal().textContent()) ?? '/0';
    const total = parseInt(totalText.replace('/', ''), 10) || 0;
    const messages: string[] = [];
    for (let i = 1; i <= total; i++) {
      const currentCountText = await this.validationCarouselCount().textContent();
      const msg = (await this.validationCarouselMessage().textContent())?.trim();
      if (msg) messages.push(msg);
      if (i < total) {
        // QA + staging 2026-12-07 (2/2 and 1/1): stepping to the Dimensions/Metrics message opens that field's invalid menu, whose fixed
        // full-viewport overlay (`css-1dsbpcp`) intercepts the next click for its whole 15 s timeout. A user closes it first.
        await this.ensureNoOpenMenu();
        await this.click(this.validationCarouselNextButton(), 'validation carousel next');
        await this.withSessionExpiryRecovery(() =>
          expect(this.validationCarouselCount()).not.toHaveText(currentCountText ?? '', {
            timeout: config.timeouts.expect,
          })
        );
        await this.waitForCarouselFocusHandOff();
      }
    }
    for (const expected of expectedSubstrings) {
      expect(
        messages.some((m) => m.includes(expected)),
        `Expected validation carousel to contain "${expected}" — actual messages: ${messages.join(' | ')}`
      ).toBe(true);
    }
  }

  // QA 2026-12-07: the Create form's Save button is ENABLED while Report Name is empty when the form is opened from the list's "Create New
  // Report" button (it was HTML-disabled on 2026-08-21, and still is on a direct /sales/reports/create load). Clicking Save on the empty form
  // sends NOTHING (no POST was attempted) and shows client-side validation: the carousel counter reads "/3" and its first message is
  // "Report  Name is a required field" (Report Name, Dimensions and Metrics each also show "This is a required field" inline).
  async assertSaveRejectedWhileFormIsEmpty(): Promise<void> {
    await this.clickSaveButton();
    await this.assertValidationCarouselContains(['Name is a required field']);
    await this.withSessionExpiryRecovery(() =>
      expect(this.validationCarouselTotal(), 'Name, Dimensions and Metrics are each reported').toHaveText('/3', { timeout: config.timeouts.expect })
    );
  }

  async assertStartEndDateReadOnly(): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.customStartDateInput()).toHaveCount(0);
      await expect(this.customEndDateInput()).toHaveCount(0);
    });
  }

  async assertStartEndDateEditable(): Promise<void> {
    await this.assertVisible(this.customStartDateInput(), 'Custom Start Date input');
    await this.assertVisible(this.customEndDateInput(), 'Custom End Date input');
  }

  async assertEndDateBlockedBefore(date: Date): Promise<void> {
    const dayLabel = formatDateForCalendarLabel(date);
    await this.click(this.customEndDateInput(), 'Custom End Date input (blocked-day check)');
    await this.assertVisible(
      this.calendarBlockedDayByLabel(dayLabel),
      `blocked calendar day: ${dayLabel}`
    );
    await this.page.keyboard.press('Escape');
  }

  // WHY this reads the name back from the DOM instead of just trusting the
  // string a caller already knows it set: confirmed live (2026-08-21) — a
  // Save-As caller has no other way to know the app actually persisted the
  // exact name requested, and using this confirmed value (rather than the
  // input string) to search the list is what makes that search precise
  // (see assertReportVisibleInList()'s own WHY comment on the same date).
  //
  // WHY textContent(), never innerText(): confirmed live — the heading has
  // a real `text-transform: capitalize` CSS rule (on both the `<p>` and its
  // parent). innerText() returns the RENDERED text, so it silently
  // capitalized every word ("saveas-check" became "Saveas-Check") even
  // though the actual persisted name was untouched — textContent() reads
  // the real underlying DOM text, unaffected by CSS, and was confirmed live
  // to match the exact name requested.
  async getReportNameFromDetailPage(): Promise<string> {
    return this.withSessionExpiryRecovery(async () => {
      const name = await this.detailHeading().locator('p').textContent();
      return (name ?? '').trim();
    });
  }

  async assertNameRenderedAsEscapedText(rawName: string): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.detailHeading()).toContainText(rawName, { timeout: config.timeouts.expect })
    );
    // WHY a real <b>/<script> element must not exist even though rawName
    // itself contains literal "<b>...</b>"/"<script>" text: confirmed live —
    // React escapes this to `&lt;b&gt;`, never real markup. toContainText()
    // above already proves the text renders; this is the check that
    // actually distinguishes "escaped" from "executed."
    await this.withSessionExpiryRecovery(() =>
      expect(
        this.page.locator('main h1 b, main h1 script'),
        'Report name must render as escaped text, never real markup'
      ).toHaveCount(0)
    );
  }

  async assertTableModeHasNoRecordTable(): Promise<void> {
    // WHY checking for the ABSENCE of a generic data-grid, not a
    // Reports-specific class: confirmed live — Table chart-type mode renders
    // the exact same dimension-value/metric-count rows as Bar/Pie mode, plus
    // a Total row, never a `role="grid"`/react-table-shaped record listing
    // (that shape is reserved for the Reports LIST page itself, a
    // completely different page).
    await this.withSessionExpiryRecovery(() =>
      expect(this.page.locator('.report__body [role="grid"], .report__body .rt-table')).toHaveCount(0)
    );
  }

  async assertTableModeTotalRow(expectedTotal: number): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      const totalEl = this.tableModeTotalValue().first();
      await totalEl.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      const titleAttr = await totalEl.getAttribute('data-original-title');
      const actual = titleAttr ? parseInt(titleAttr, 10) : NaN;
      expect(actual, `Expected Table-mode Total ${expectedTotal}, got ${actual}`).toBe(expectedTotal);
    });
  }

  async assertTableModeDrillThroughLinksPresent(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.tableModeDrillThroughLinks(), 'Expected at least one Table-mode drill-through link').not.toHaveCount(0)
    );
  }

  async assertNoTableModeDrillThroughLinks(): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.tableModeDrillThroughLinks()).toHaveCount(0));
  }

  async assertOptionExcludedFromDimensionMenu(index: number, optionText: string): Promise<void> {
    const texts = await this.getIsInvalidMenuOptionTexts(this.dimensionControl(index), `Dimension row ${index}`);
    expect(
      texts.includes(optionText),
      `Expected "${optionText}" to be EXCLUDED from Dimension row ${index}'s option list, but it was present`
    ).toBe(false);
  }

  async assertOptionExcludedFromFilterFieldMenu(optionText: string): Promise<void> {
    await this.ensureNoOpenMenu();
    const menu = this.page.locator('.select__menu');
    await this.clickToOpenMenu(this.filterFieldSelectControl(), menu, 'Select Filter field picker (dedup check)');
    await menu.locator('.select__option').first().waitFor({ state: 'visible', timeout: config.timeouts.expect });
    const texts = (await menu.locator('.select__option').allInnerTexts()).map((t) => t.trim());
    await this.page.keyboard.press('Escape');
    expect(
      texts.includes(optionText),
      `Expected "${optionText}" to be EXCLUDED from the Filters field picker, but it was present`
    ).toBe(false);
  }

  // WHY this checks the real, versioned save/preview endpoint per entity
  // type rather than repeating a full entity-count verification per type
  // (the Test Plan Quality Review's own recommendation — T15's "cheaper
  // adequate alternative"): confirmed live (see
  // REPORT_SAVE_API_ENDPOINT_PLURAL_CONFIRMED's own comment) this is a real,
  // versioned, per-entity-type endpoint — a much cheaper signal that the
  // report engine is genuinely entity-type-aware than re-running the full
  // create-N-records-and-compare-counts flow for every one of the 8 types.
  async assertReportApiEndpointForEntityType(entityType: ReportEntityType): Promise<Response> {
    const expectedPlural = REPORT_SAVE_API_ENDPOINT_PLURAL_CONFIRMED[entityType];
    if (!expectedPlural) {
      throw new Error(
        `assertReportApiEndpointForEntityType: no confirmed endpoint mapping for "${entityType}" — ` +
          'all 8 entity types are live-confirmed as of 2026-08-26; this means a genuinely new/renamed ' +
          'entity type was added to ReportEntityType without extending the map, see its own comment.'
      );
    }
    const responsePromise = this.page.waitForResponse(
      (res) =>
        res.url().match(new RegExp(`/v3/reports/${expectedPlural}(?:\\?.*)?$`)) !== null &&
        res.request().method() === 'POST',
      { timeout: config.timeouts.expect }
    );
    await this.clickGeneratePreview();
    return responsePromise;
  }

  // ──────────────────────────────────────────────────────────
  // 10. Workflow Wrappers
  // ──────────────────────────────────────────────────────────

  // WHY this exists, and why it retries ONLY this one exact signature:
  // confirmed live 2026-08-25 (see
  // docs/known-issues/reports-module.md for full evidence)
  // — a genuine Kylas backend defect in the report-CREATE handler: the FIRST
  // `POST /v3/reports` for a newly-created Meeting report deterministically
  // (5/5 reproduced) returns HTTP 500 with `code: "01403004"` (message and
  // errorDetails always null), while an immediate retry of the identical,
  // unmodified request succeeds cleanly (201). Confirmed backend-side, not a
  // client race: nothing about the request changes between the two
  // attempts, and 5 independent successful report IDs across 5 independent
  // attempts came back perfectly consecutive — no ID gap — meaning the
  // failed attempt leaves no partial/orphaned report behind to clean up.
  // Cross-entity-type reproduction found this is NOT universal — Lead/Deal/
  // Contact/Call log did not reproduce it in the same live check — so this
  // retry is intentionally narrow: it fires only for this exact status+code
  // pair, never as a blanket "retry any failed save," so a genuinely
  // different backend/validation error still surfaces immediately, unmasked.
  private readonly REPORT_CREATE_TRANSIENT_ERROR_CODE = '01403004';

  // WHY a class constant, not an inline literal: gives verifyRunCountForEntity()'s
  // own narrowWindow WHY comment a single named value to point at, and makes
  // the buffer size a one-line change if a future occurrence shows 5 minutes
  // isn't enough margin — see that method's own WHY comment for the
  // reasoning behind "a few minutes, not zero."
  private readonly NARROW_WINDOW_PADDING_MINUTES = 5;

  // WHY a separate single-attempt helper, called once for the primary
  // attempt and (conditionally) once more for the fallback below, rather
  // than a generic retry loop: makes it structurally impossible to confuse
  // "the normal save path" with "the workaround" — the exact same code runs
  // both times by construction (no special-casing hidden inside a loop
  // iteration), and the caller below reads as plain, sequential control
  // flow: try once, and only if that one exact confirmed signature comes
  // back, fall back to trying again.
  private isReportCreatePath(res: Response): boolean {
    return /\/v3\/reports\/?$/.test(new URL(res.url()).pathname);
  }

  // WHY: a rejected report save never navigates, so every later wait just burns its timeout.
  // Throws with the status, code and body of the POST /v3/reports so the failure labels itself.
  // `null` (no response captured, e.g. client-side validation) is left to the caller's own checks.
  private async failIfReportSaveRejected(response: Response | null, action: string): Promise<void> {
    if (!response || response.ok()) return;
    const body = (await response.json().catch(() => null)) as { code?: string; message?: string } | null;
    const code = body?.code ?? 'none';
    const known =
      response.status() === 500 && code === this.REPORT_CREATE_TRANSIENT_ERROR_CODE
        ? ' — known Kylas backend defect (docs/known-issues/reports-module.md), not a test fault'
        : '';
    throw new Error(
      `${action} rejected by the server: HTTP ${response.status()} code ${code} message ` +
        `"${body?.message ?? ''}" on POST /v3/reports${known}`
    );
  }

  private async isKnownTransientReportSaveBug(response: Response | null): Promise<boolean> {
    if (!response || response.ok() || response.status() !== 500) return false;
    const body = (await response.json().catch(() => null)) as { code?: string } | null;
    return body?.code === this.REPORT_CREATE_TRANSIENT_ERROR_CODE;
  }

  // Before the Save As retry: was the report written anyway? Polls the search API (the index trails the write,
  // 15 s) for the new name. Found -> fails by name, no retry. The check must be non-vacuous: it first looks up
  // the ORIGINAL report (known to exist) with the same query and requires its name in the answer; if that control
  // fails (API shape, 4xx/5xx, no name) the check cannot be made and the step fails by name, it does not guess.
  private async assertSaveAsNotWrittenBeforeRetry(newName: string, originalId: string | null): Promise<void> {
    const unavailable = (why: string): never => {
      throw new Error(
        `Save As answered HTTP 500 / ${this.REPORT_CREATE_TRANSIENT_ERROR_CODE} and the existence check could not be made ` +
          `(${why}); not retrying, a retry could create a second report.`
      );
    };
    if (!originalId) unavailable('the original report id was not readable from the URL');
    const api = await ReportApi.forPage(this.page).catch((error) =>
      unavailable(`no API access: ${String(error).split('\n')[0]}`)
    );
    let found = false;
    try {
      const originalName = await api.nameOf(originalId as string).catch((error) =>
        unavailable(`original report not readable: ${String(error).split('\n')[0]}`)
      );
      if (!originalName) unavailable('the original report has no readable name');
      const control = await api.searchText(originalName as string).catch((error) =>
        unavailable(`search failed: ${String(error).split('\n')[0]}`)
      );
      if (!control.includes(originalName as string)) {
        unavailable('control failed: the search did not list the original report by name');
      }
      await expect
        .poll(async () => (found = (await api.searchText(newName)).includes(newName)), {
          timeout: 15000,
          intervals: [1000, 2000, 3000],
        })
        .toBe(true)
        .catch(() => undefined);
    } finally {
      await api.dispose();
    }
    if (found) {
      throw new Error(
        `Save As answered HTTP 500 / ${this.REPORT_CREATE_TRANSIENT_ERROR_CODE} but a report named "${newName}" exists, ` +
          'so it was written; not retrying (a retry would create a duplicate).'
      );
    }
  }

  private async attemptSaveOnceAndClassify(): Promise<{
    outcome: 'done' | 'confirmedTransientBackendBug';
    response: Response | null;
  }> {
    // WHY armed BEFORE the click, matching this codebase's own established
    // "ID-capture set up before Save" convention (.claude/reference-
    // patterns.md §7): the response can land before the click's own
    // promise resolves.
    const responsePromise = this.page
      .waitForResponse(
        (res) =>
          res.request().method() === 'POST' && /\/v3\/reports\/?(?:\?.*)?$/.test(new URL(res.url()).pathname),
        { timeout: config.timeouts.navigation }
      )
      .catch(() => null);
    await this.clickSaveButton();
    const response = await responsePromise;
    if (!response || response.ok()) {
      // Either a real success, or no matching response was captured at all
      // (e.g. a client-side validation error that never reached the
      // network) — either way, this isn't the confirmed backend signature,
      // so let the caller's own waitForReportDetailPage()/form-error checks
      // be the real signal, unmodified.
      return { outcome: 'done', response };
    }
    const body = await response.json().catch(() => null);
    const isConfirmedTransientBackendBug =
      response.status() === 500 && body?.code === this.REPORT_CREATE_TRANSIENT_ERROR_CODE;
    return { outcome: isConfirmedTransientBackendBug ? 'confirmedTransientBackendBug' : 'done', response };
  }

  // WHY this exists, and why the retry below is a FALLBACK, never the
  // default path: confirmed live 2026-08-25 (see
  // docs/known-issues/reports-module.md for full evidence)
  // — a genuine Kylas backend defect in the report-CREATE handler: the FIRST
  // `POST /v3/reports` for a newly-created Meeting report deterministically
  // (5/5 reproduced) returns HTTP 500 with `code: "01403004"` (message and
  // errorDetails always null), while an immediate retry of the identical,
  // unmodified request succeeds cleanly (201). Confirmed backend-side, not a
  // client race: nothing about the request changes between the two
  // attempts, and 5 independent successful report IDs across 5 independent
  // attempts came back perfectly consecutive — no ID gap — meaning the
  // failed attempt leaves no partial/orphaned report behind to clean up.
  // Cross-entity-type reproduction found this is NOT universal — Lead/Deal/
  // Contact/Call log did not reproduce it in the same live check — so the
  // fallback below fires only for this exact status+code pair, never as a
  // blanket "retry any failed save," so a genuinely different backend/
  // validation error still surfaces immediately, unmasked.
  private async clickSaveButtonForCreateWithBackendRetry(): Promise<void> {
    // PRIMARY ATTEMPT — a normal, unmodified Save click. No special-casing,
    // no workaround logic: this is exactly what a plain `clickSaveButton()`
    // call would do.
    const primary = await this.attemptSaveOnceAndClassify();
    if (primary.outcome !== 'confirmedTransientBackendBug') {
      await this.failIfReportSaveRejected(primary.response, 'Report save');
      return;
    }

    // FALLBACK — workaround for a confirmed Kylas backend bug (HTTP 500,
    // code 01403004), see docs/known-issues/reports-module.md. Reached ONLY because the
    // primary attempt above matched this exact confirmed signature. Retried
    // exactly once — whatever happens on this attempt is final; no further
    // retries, and any different failure here still propagates normally via
    // the caller's own checks.
    logger.warn(
      `createReport: POST /v3/reports returned 500/${this.REPORT_CREATE_TRANSIENT_ERROR_CODE} ` +
        '(confirmed Kylas backend bug — see docs/known-issues/reports-module.md) on the primary attempt — ' +
        'retrying Save once as a fallback'
    );
    const fallback = await this.attemptSaveOnceAndClassify();
    // WHY (2026-11-03, reports.spec "delete a report"): when the retry is rejected too the details
    // page never renders; fail now with the response, not after the next wait's timeout.
    await this.failIfReportSaveRejected(fallback.response, 'Report save (after the one 01403004 retry)');
  }

  // WHY public (2026-10-09, stage run 37778503008 shard 1/5, reports.spec.ts:533): tests that
  // fill the form themselves (to assert the preview first) and then Save a NEW report used a
  // bare clickSaveButton(). On stage that test's POST /v3/reports returned HTTP 500 on both
  // the attempt and the retry (log lines labelled with the test name, 14:12:34 and 14:13:50),
  // so the details page never rendered. createReport() already guards this known backend bug
  // (docs/known-issues/reports-module.md: 500 + code 01403004, the identical retry succeeds); this exposes the
  // same guard. Still fires only on that exact status+code, so any other failure surfaces at
  // once. The code of the :533 responses was not logged — HYPOTHESIS that it is 01403004.
  async saveNewReport(): Promise<void> {
    await this.clickSaveButtonForCreateWithBackendRetry();
  }

  async createReport(data: ReportData): Promise<{ id: string; name: string }> {
    logger.info(`Creating report: ${data.name}`);
    await this.goToCreateReport(data.reportType);
    await this.fillReportForm(data);
    await this.clickSaveButtonForCreateWithBackendRetry();
    await this.waitForReportDetailPage();
    const id = this.captureReportIdFromUrl();
    if (!id) {
      throw new Error(`createReport: could not capture report ID from URL after saving "${data.name}"`);
    }
    logger.success(`Report created — ID: ${id}, name: ${data.name}`);
    return { id, name: data.name };
  }

  async updateReportDescriptionAndSave(reportId: string, newDescription: string): Promise<void> {
    return this.withSessionExpiryRetry(async () => {
      await this.goToReportDetails(reportId);
      await this.openEditForm();
      await this.updateReportDescription(newDescription);
      await this.saveEditForm();
      logger.success(`Report ${reportId} description updated`);
    }, 'updateReportDescriptionAndSave');
  }

  async deleteReport(reportId: string): Promise<void> {
    await this.goToReportDetails(reportId);
    await this.openDeleteDialog();
    await this.confirmDelete();
    logger.success(`Report ${reportId} deleted`);
  }

  async saveReportAs(reportId: string, newName?: string): Promise<{ id: string; name: string }> {
    await this.goToReportDetails(reportId);
    await this.openSaveAsDialog();
    return this.completeSaveAs(newName);
  }

  // WHY this design sidesteps needing any cross-test creation ledger
  // entirely (the abandoned prior branch's own confirmed flaw — see
  // .claude/prior-reports-branch-investigation.md's Flaw 2): every check
  // here is an INDEPENDENT, freshly-queried API count for the exact same
  // window the report itself is scoped to — it never depends on any other
  // test or module having recorded what it created anywhere. This is also
  // why NO CI/Playwright-project change was needed for ordering (see
  // .claude/ci-project-ordering-proposal.md's Option B) — there is no
  // "runs after everything else" requirement to satisfy in the first place;
  // the ground truth is queried fresh, for the real window, every time.
  //
  // WHY the retry loop re-navigates to the report's own details page rather
  // than sleeping between attempts: this build's own hard rule forbids an
  // unconditional, fixed-duration sleep on the page, including for retry pacing — a
  // real navigation (forcing the report to genuinely recompute) provides the
  // same "give the backend a moment" effect as a sleep would, without a
  // synthetic wait, and is arguably a MORE correct check (it re-proves the
  // report engine's own read path, not just the passage of time).
  // WHY the optional `filters` param, added 2026-08-25 (R36/R64 flakiness
  // investigation — see docs/known-issues/reports-module.md
  // for the full root-cause writeup): every existing
  // caller of this method (14 across reports.spec.ts/reports.rbac.spec.ts)
  // only ever needs "report total >= a tight-window API ground truth,"
  // which already tolerates the report's own coarse ±1-day date window
  // picking up OTHER concurrently-created entities — that tolerance is
  // exactly why those callers were never flaky. R36/R64 are structurally
  // different: they compare a BEFORE/AFTER snapshot of that same coarse,
  // shared window, and under real concurrent CI load (`--workers=2`, a
  // multi-hour full-suite run), other tests can legitimately create MORE
  // entities inside that same ~2-day window between the before- and
  // after-read, masking or exceeding the -1 signal from a single deletion —
  // a genuine test-isolation gap, not a reporting-engine bug. Passing an
  // exact-match filter (mirroring R35's own already-proven `filters` usage
  // immediately above in reports.spec.ts) scopes the underlying REPORT
  // itself to just the one entity under test, making the before/after
  // comparison immune to concurrent noise by construction — not tolerated
  // via a wider retry budget. Defaults to `undefined` (no filter, current
  // `generateReportData()` default) — every existing caller's behavior is
  // byte-for-byte unchanged.
  //
  // WHY the optional `narrowWindow` param, added 2026-08-25 (dual
  // date-window strategy, alongside the `filters` param above): the ±1
  // CALENDAR DAY padding below (kept as the default — see its own WHY
  // comment) is deliberate and still wanted for tests specifically
  // exercising the report's own date-range-filtering logic across a wide
  // window — MORE data in that window is a MORE thorough check of that
  // logic. Confirmed via grep (18 real call sites across
  // reports.spec.ts/reports.rbac.spec.ts) that every one of them either
  // genuinely wants that broad-window coverage, or — for the two before/
  // after-delete tests, R36/R64 — is already made concurrency-safe via the
  // `filters` param alone, with no need for a narrower window on top.
  // But a test needing an EXACT count immune to concurrent contamination
  // (e.g. a before/after delete comparison) is better served by a genuinely
  // NARROW window than by a wide one tolerated via a retry budget or a
  // `filters` exact-match alone — R36/R64 already prove `filters` alone is
  // sufficient for those two tests, but a future test comparing raw counts
  // without a uniquely-taggable field to filter on would still be exposed
  // to the full ±1-day contamination window. `narrowWindow: true` builds the
  // UI window from the real windowStart/windowEnd (padded by a few minutes,
  // not zero — real wall-clock time passes between capturing the JS
  // timestamp and the report engine's own read, and this repo's own
  // documented environment auth/clock-skew history means a razor-thin
  // zero-padding window risks a false undercount) instead of ±1 day, AND
  // fills the Custom Date Range's rc-time-picker inputs (via
  // `fillCustomDateRange()`'s new `includeTime` option) so the UI window is
  // actually minutes-wide, not day-wide despite the tighter Date values —
  // the calendar's own day-granularity meant a tight Date alone was never
  // enough on its own (see that WHY comment). Defaults to `false` — every
  // existing caller's behavior, including the exact ±1-day/no-time-fill
  // path, is byte-for-byte unchanged. Combinable with `filters` for tests
  // wanting both: a report scoped to one entity AND a minutes-wide window,
  // rather than either alone.
  async verifyRunCountForEntity(
    entityType: ReportEntityType,
    windowStart: Date,
    windowEnd: Date,
    role: 'admin' | 'restricted' = 'admin',
    filters?: ReportFilter[],
    narrowWindow = false
  ): Promise<RunCountVerificationResult> {
    const dimension = REPORT_OWNER_DIMENSION_BY_ENTITY[entityType];
    const metric = REPORT_COUNT_METRIC_BY_ENTITY[entityType];
    // WHY the UI-facing report window is padded ±1 CALENDAR DAY beyond the
    // exact windowStart/windowEnd, while the API ground-truth query below
    // stays on the tight, exact window: found via a real live failure
    // (2026-08-21) — the Custom Date Range calendar only supports DAY
    // granularity (a day-cell click, per formatDateForCalendarLabel()), with
    // no time-of-day control this file fills BY DEFAULT — see the
    // `narrowWindow` WHY comment above for the option that now fills it.
    // windowStart/windowEnd are real timestamps captured seconds apart on
    // the SAME calendar day — selecting that identical day for both Start
    // and End left the report with no header at all (a genuine zero-data
    // page, confirmed via the failure's own timeout on
    // `.report__header .metric-name`), because the app's own default
    // start-of-day/end-of-day time for an unfilled time picker excluded the
    // freshly-created entities. Padding by a full day on each side
    // guarantees the actual creation timestamps fall inside the UI's window
    // regardless of that default. The API count is taken over the window the report's own request carried (readReportRequestWindow()), so
    // the padding changes what both sides count, never how they are compared: a settled difference fails, in either direction.
    const paddedStart = new Date(windowStart);
    const paddedEnd = new Date(windowEnd);
    if (narrowWindow) {
      // WHY 5 minutes, not zero: "a small padding buffer... to account for
      // clock/timezone rounding," per this feature's own spec — zero-padding
      // would make the UI window's edges exactly equal to the entity's real
      // creation moment, with no margin for the seconds of real wall-clock
      // time this method's own network calls (report creation, navigation,
      // the report engine's own read) take between capturing
      // windowStart/windowEnd and the report actually being generated.
      paddedStart.setMinutes(paddedStart.getMinutes() - this.NARROW_WINDOW_PADDING_MINUTES);
      paddedEnd.setMinutes(paddedEnd.getMinutes() + this.NARROW_WINDOW_PADDING_MINUTES);
    } else {
      paddedStart.setDate(paddedStart.getDate() - 1);
      paddedEnd.setDate(paddedEnd.getDate() + 1);
    }
    // WHY the dateFilter value is always resolved from
    // REPORT_CREATED_DATE_FILTER_BY_ENTITY, never a hardcoded 'Created At':
    // confirmed live (2026-08-21) via a real test failure — Call log's Date
    // Filter option list genuinely does NOT contain "Created At" at all
    // (`["Logged At", "Start Time", "Date", "Updated At", "Date Time
    // Picker"]`, confirmed by direct DOM read), so selecting it by exact
    // text threw a real 10s waitFor timeout, not a silent no-op. "Logged
    // At" is Call log's confirmed real equivalent — getApiCountForWindow()
    // below always queries the real `createdAt` field regardless of entity
    // type, and a call log's canonical timestamp IS when it was logged, the
    // same moment as its creation — so this keeps the UI report and the API
    // ground-truth query scoped to the same underlying field for every
    // entity type, Call log included.
    const dateFilter = REPORT_CREATED_DATE_FILTER_BY_ENTITY[entityType];
    // WHY: the Custom Date Range's day-picker/time-picker are always
    // interpreted by the Kylas app in Asia/Kolkata (IST) — confirmed via
    // this class's own dateFilter API calls (timezone=Asia%2FCalcutta
    // elsewhere in this file). fillTimeInPicker()/formatDateForCalendarLabel()
    // read the RUNNING PROCESS's own local system timezone, which is correct
    // only by coincidence on an IST machine — confirmed live (2026-08-26):
    // GitHub Actions' ubuntu-latest CI runners default to UTC, a ~5.5h
    // offset from IST that shifted BOTH the selected calendar day and the
    // filled time completely off the real window, root-caused via R65
    // failing 2/2 in real CI (sandbox run 32857739191, 2026-08-25) with
    // report=0 despite passing 4/4 on every local IST-machine run. Only
    // applied for narrowWindow — the broad ±1-day default already tolerates
    // a timezone-sized shift by design (see that branch's own WHY comment
    // above).
    const uiStart = narrowWindow ? this.toIstWallClockDate(paddedStart) : paddedStart;
    const uiEnd = narrowWindow ? this.toIstWallClockDate(paddedEnd) : paddedEnd;
    const data = generateReportData({
      reportType: entityType,
      dimension,
      metric,
      dateFilter,
      dateRangeOption: 'Custom',
      customDateRange: { start: uiStart, end: uiEnd, includeTime: narrowWindow },
      filters,
    });

    // WHY armed here, before createReport(): the real /v3/reports/<plural>
    // response — the one that actually computes and produces this report's
    // total, confirmed live 2026-08-26 to fire during createReport()'s own
    // internal navigation to the details page — must be armed before the
    // triggering action, per Playwright's waitForResponse() contract (see
    // armReportDataResponseCapture()'s own WHY comment for the full
    // reasoning on why this replaces getReportTotalFromHeader()'s DOM scrape
    // here specifically).
    const initialDataPromise = this.armReportDataResponseCapture(entityType);
    const { id } = await this.createReport(data);
    let reportTotal = await initialDataPromise;

    const { retries } = this.retryConfig;
    // the API is counted over the window the report's own request carried (see readReportRequestWindow()), up to the moment it was computed
    let atReport = await this.getApiCountAtReportMoment(entityType, filters);
    let apiTotal = atReport.count;
    let configFailure: ReportConfigReadFailed | null = null;
    for (let attempt = 1; attempt < retries && reportTotal !== apiTotal; attempt++) {
      logger.info(
        `verifyRunCountForEntity(${entityType}): mismatch on attempt ${attempt}/${retries} ` +
          `(report=${reportTotal}, api=${apiTotal}) — re-checking`
      );
      const retryDataPromise = this.armReportDataResponseCapture(entityType);
      await this.goToReportDetails(id);
      try {
        reportTotal = await retryDataPromise;
        configFailure = null;
      } catch (error) {
        if (!(error instanceof ReportConfigReadFailed)) throw error;
        // ONE failed load is repeated (the page answered 200 on a plain reload, seen live); a second one is not swallowed
        if (configFailure) throw error;
        configFailure = error;
        logger.warn(`verifyRunCountForEntity(${entityType}): attempt ${attempt}/${retries}: ${error.message}; reloading once more, the total read before stays (${reportTotal})`);
        observePressure({ type: 'transient', layer: 'page', label: `GET /v1/reports/config/${entityType}`, status: error.status, attempt, waitMs: 0 });
        test.info().annotations.push({ type: 'report-config-read-failed', description: `${entityType} report ${id}: ${error.message}` });
      }
      atReport = await this.getApiCountAtReportMoment(entityType, filters);
      apiTotal = atReport.count;
    }
    // the last load gave no data and the total read before still differs from the API's: no fresh total was ever read, so it does not go on to the comparison below
    if (configFailure && reportTotal !== apiTotal) throw configFailure;

    // Both counts cover the same window, so a settled difference in either direction is a real mismatch (G5, staging 2026-12-28: restricted report 43 =
    // the restricted user's own search 43 over the report's window; the old exact-window API count gave 131 vs 10).
    if (reportTotal !== apiTotal) {
      throw new Error(
        `verifyRunCountForEntity(${entityType}): report total ${reportTotal} differs from the API total ${apiTotal} after ${retries} attempt(s), ` +
          `both over the report's own window [${atReport.window.from.toISOString()}, ${atReport.window.to.toISOString()}] up to ${atReport.cutoff.toISOString()}`
      );
    }
    logger.success(`verifyRunCountForEntity(${entityType}): report=${reportTotal}, api=${apiTotal}`);

    // WHY the drill-through step runs only after the report/API retry loop
    // above has already settled: switching Chart Type to Table and reading
    // one specific dimension bucket only means anything once reportTotal is
    // trustworthy — re-looping the whole comparison again here would just
    // duplicate what already happened. `this.createReport(data)` above
    // always lands on the report's own details page (confirmed by its own
    // `waitForReportDetailPage()` call), and the retry loop, when it runs at
    // all, re-navigates there via `goToReportDetails(id)` — so this is
    // always safely positioned on the right report's details page here,
    // whether the loop ran zero or several times.
    //
    // WHY `role` resolves the SAME owner name used to log this report in,
    // not a hardcoded string: this method is called from both admin- and
    // restricted-user tests (reports.spec.ts / reports.rbac.spec.ts) against
    // their own respective `ReportsPage` instance — the dimension bucket
    // that must exist is always "whoever actually created the underlying
    // records," i.e. the currently logged-in role, never assumed to be
    // admin.
    await this.switchChartType('Table');
    const ownerName = await this.getLoggedInUserName(role);
    const reportBucketCount = await this.getDimensionValueCount(ownerName);
    const popup = await this.clickDrillThroughForDimensionValue(ownerName);
    const destinationListCount = await this.getDestinationListTotalCount(popup, reportBucketCount);
    const asOf = await this.getDestinationListCountsAroundReportCutoff(popup, entityType, atReport.window.from, atReport.cutoff);
    await popup.close();

    // The list is read after the report, and other tests create records for the same owner in between (G5, 2026-12-28: deal 113813, created 4.9 s after the
    // report's data request, made "bucket 37, list 38"). So the bucket is compared with the list's own records up to the report's moment, and the records
    // after it are counted and must account for the rest of the list. No retry loop, no tolerance in either direction.
    const drillThroughProblem = judgeDrillThrough({ bucket: reportBucketCount, listTotal: destinationListCount, ...asOf });
    if (drillThroughProblem) {
      throw new Error(
        `verifyRunCountForEntity(${entityType}): drill-through differs for "${ownerName}": ${drillThroughProblem} ` +
          `(report computed at ${atReport.cutoff.toISOString()}, list answered at ${asOf.listCutoff.toISOString()})`
      );
    }
    logger.success(
      `verifyRunCountForEntity(${entityType}) drill-through: owner="${ownerName}", ` +
        `bucket=${reportBucketCount}, destinationList=${destinationListCount}`
    );

    return { reportId: id, reportTotal, apiTotal, reportBucketCount, destinationListCount };
  }
}
