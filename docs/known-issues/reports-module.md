# Reports Module — Resolved History and Durable Findings

> **Purpose:** Confirmed findings and resolved incidents for the Reports module and its run-count verification.
> **Read when:** touching `ReportsPage.ts`, `reports*.spec.ts`, report-count verification, or considering Playwright project `dependencies`.
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-28 @ 099ce7a

Real Kylas bugs found here (`removeDimension()` TypeError, non-functional "Report Name" sort, Meeting-report first-save HTTP 500) are tracked outside this repo. The Quotation report-entity-type gap is in [ci-pipelines.md](./ci-pipelines.md). UI-shape patterns (draggable rows, dual react-select families, three-route pages, carousel error banner) are in [../PATTERNS.md](../PATTERNS.md).

## Durable facts

1. Total-count reads default to `span.update`, not `#totalRecords` — universal across all eight list modules.
2. Call Log's Date Filter has no "Created At"; its equivalent is "Logged At" (options: Logged At, Start Time, Date, Updated At, Date Time Picker). Never assume a date-filter list is identical across entities.
3. Run-count verification uses self-contained per-test windows, not a whole-suite design. `globalTeardown` was rejected: a failure there is invisible to the notification email (`ReportParser`/`NotificationService`/`EmailTemplate` never read it) and it gets no `Page`, fixtures, session recovery or `ErrorCollector`.
4. Report totals are read from the API, not the DOM: `POST /v3/reports/<plural>?...` returns dimension buckets whose `values[0]` sum equals the header total (irregular plural `calls` for Call Log). The separate `/v1/search/*` ground-truth check stays — it exists to catch a genuine report-engine bug.
5. The Custom Date Range is interpreted in Asia/Kolkata regardless of the runner's timezone.
6. A report with a correctly-zero match renders no header at all; `getReportTotalFromHeader()` races the metric-name locator against the no-data message.

## Incidents

### Playwright `dependencies` project silently bypasses `--grep` — 2026-08
- **Symptom:** a project that `dependencies:`-depends on another ran the whole dependency even with `--grep`, and invoking them in separate commands re-ran it twice.
- **Root cause:** a dependency project ignores `--grep` filtering even when co-selected on the same command line; there is no cross-invocation dedup.
- **Fix:** never use `dependencies` for "run after everything"; per-test self-contained verification instead. A dangling branch `feature/reports-module-20260817` (global creation ledger) was never merged — it carried the same flaw plus an incomplete ledger.
- **Revert:** n/a.
- **Commit:** unknown — see `git log -S'dependencies' -- playwright.config.ts`.

### Report-count test masked by concurrent Leads — 2026-08-25
- **Symptom:** R36/R64 (report count vs actual filtered Lead count) failed under load with "report undercounts".
- **Root cause:** two layers. `LeadsPage.deleteLead()` had no network confirmation after the confirm click (unlike `DealsPage.deleteDeal()`); and the report uses a coarse ±1-calendar-day window not scoped to the one entity, so other tests' Leads polluted it.
- **Fix:** mirror the delete confirmation; `verifyRunCountForEntity()` takes `filters?` so R36/R64 tag a uniquely-timestamped `lastName`; a ±5-minute `narrowWindow` for tests with no taggable field (R65). Default behavior byte-identical for existing callers (grep-verified).
- **Revert:** remove the `filters?`/`narrowWindow` parameters.
- **Commit:** `02fe0a2`

### Totals read from a DOM tooltip; filters ignored in the ground-truth count — 2026-08-26
- **Symptom:** intermittent count mismatches; R36 and a concurrent R65 each saw the other's Lead.
- **Root cause:** `reportTotal` came from a `data-original-title` DOM scrape; `getApiCountForWindow()` applied only `createdAt between [from, to]`, never the caller's `filters`.
- **Fix:** `armReportDataResponseCapture()`/`sumReportDataResponse()` replace the scrape for `verifyRunCountForEntity()`/`waitForReportTotalBelow()`; `getApiCountForWindow()` applies `filters` through a narrow field map, live-confirmed on staging. R36+R65 concurrent 2/2, R64 1/1.
- **Revert:** restore the DOM read in the two methods.
- **Commit:** `aefd527`, `0f46591`

### Narrow-window time computed in the runner's local timezone — 2026-08-26
- **Symptom:** invisible on an IST dev machine, ~13-hour window error on GitHub's UTC runners.
- **Root cause:** `fillTimeInPicker()` computed hour/minute/day from the process's local timezone while the app always interprets the range in Asia/Kolkata.
- **Fix:** `toIstWallClockDate()` conversion, scoped to the `narrowWindow` path; verified under `TZ=UTC` and real `--workers=2`.
- **Revert:** drop the conversion (breaks on UTC runners).
- **Commit:** `aefd527`

### Meeting report fails first Save with HTTP 500 — 2026-08-25
- **Symptom:** `safeWaitForURL` timeout inside `ReportsPage.createReport()` for Meeting reports only.
- **Root cause:** a Kylas backend `HTTP 500`, `code: "01403004"`, on 100% of first Save attempts for Meeting reports (immediate retry always succeeds; confirmed Meeting-specific across 20 cross-entity attempts) — app bug #4, not fixable here.
- **Fix:** a bounded (max 2 attempts) retry on that exact signature in `createReport()`, benefiting every caller.
- **Revert:** remove the retry branch.
- **Commit:** unknown — see `git log -S'01403004'`.

### Fixture-teardown `Test timeout` in a Meeting report test — 2026-08-25
- **Symptom:** a `Test timeout` hang inside fixture teardown on one occurrence (sandbox).
- **Root cause:** not established — ruled out the known fixture-timeout classes, 0/9 reproduced; no fix applied (no reproduction, high-blast-radius code).
- **Fix:** none; kept here so it is not re-investigated blind.
- **Revert:** n/a.
- **Commit:** n/a.

### Run-count test missing a Quotation entity type on stage/prod — 2026-09-09
- **Symptom:** the quotation report-count tests failed with `locator.waitFor: Timeout 10000ms exceeded` on the Entity Type option.
- **Root cause:** the Quotation report entity type was deployed to QA only (environment gap, not a flake). **UNVERIFIED (re-check per rule 20):** the code contradicts itself: the comment above the endpoint map in `ReportsPage.ts` (~line 103) says Quotation reports were "confirmed deployed to stage/prod 2026-09-03", while `skipIfQuotationEntityTypeUnavailable()` (~line 929) still says "confirmed QA-only as of 2026-09-09". The 09-09 wording cites a qa run that passed and a prod run that failed, but nothing in the repo shows which statement is true today; only the live presence check settles it per environment.
- **Fix:** see [ci-pipelines.md](./ci-pipelines.md) — `ReportsPage.skipIfQuotationEntityTypeUnavailable()` live presence check.
- **Revert:** see that entry.
- **Commit:** `6184a11`

### WATCH — Reports count flakes `reports.spec.ts:1003`, `reports.rbac.spec.ts:148` (was KI-40) — 2026-10-08
- **Status:** low priority; not reproduced in qa 37897275025 or stage 37897319452 (main 37919166296 was still running when this was written). Cause unconfirmed; revisit if either fails again. Not recorded as fixed.
- **:1003 (qa 37733648349 shard 1/5, passed on retry):** `waitForReportTotalBelow` read 4 five times over ~16 s; the report also logged `report total (4) exceeds API total (1)`. The test has no filter on purpose (it proves the narrow time window), so other workers' leads in the ±5 min window can move the total (HYPOTHESIS). Live loop to try: log report total and `/v1/search` count every 5 s through a delete with `--workers=2`. Not patched.
- **:148 (stage 37734268279, Deal, bucket 38 vs list 39 after 3 attempts; likely the same race as 2026-12-28 below, unproven):** the retry loop re-read the same rendered Table, so it could never see a changed report; it now reloads the report first (hardening). Why the report was 1 behind the list is unknown.
- **:533 (stage 37778503008 shard 1/5), fixed:** `POST /v3/reports` returned HTTP 500 on the attempt and the retry; the test used a bare Save click. It and `reports.rbac.spec.ts` R61 now use `ReportsPage.saveNewReport()` (retry for 500 + `01403004`). The 500s' code was not logged (HYPOTHESIS: `01403004`); the earlier claim that Lead does not show it has decayed.

### Run-count check compared the report with a different window than it ran over — fixed 2026-12-28
- **Symptom (qa, G5):** restricted report 131 vs API 10; drill-through "bucket 299, list 0".
- **Cause (staging, live):** the report counts its own window (broad mode ±1 day, IST-aligned), the API count used the exact test window. Over the SAME window the restricted report equals that user's own search (staging: 43 = 43, split 36 + 7; admin 84). "List 0" was the "0 items" placeholder read at 0.8 s (36 at 2.3 s); the 5-attempt loop and "bucket > list only warns" hid it.
- **Fix:** `verifyRunCountForEntity` counts the API over the `dateRange.value` of the report's own `POST /v3/reports/<plural>` request, up to the server `Date` of that answer, and fails on any settled difference; `getDestinationListTotalCount` waits for a count equal on two reads and non-zero for a non-zero bucket; the drill-through loop and tolerance are gone.
- **Race found by the stricter check (staging 2026-12-28, `reports.rbac.spec.ts:153` Deal, "bucket 37, list 38"):** deal 113813 (owner 2734) was created 17:51:54.604Z by the parallel call-log test, 4.9 s after the report's data request (17:51:49.736Z) and 12 s before the list search (17:52:01.959Z); the report was right at its moment (46 = API 46). The drill-through now re-asks the list's own search up to the report's moment (must equal the bucket) and between the two moments (must account for the rest of the list). Residual: a record created in the same whole second as either `Date` header can still differ; it fails loudly, with both moments.
- **Open finding:** the restricted user's lead report on staging includes 7 admin-owned leads. Their scope was not read (`/v1/users/me` has no permissions, `/v1/profiles/<id>` answers 400), so whether that is the profile's rule is unconfirmed.
- **Revert:** restore the exact-window API count, the 5-attempt loop and the warn branch.

### R65 (unfiltered ±5-minute window) fails when other tests' leads move the total — 2026-11-04
- **Symptom:** `reports.spec.ts` "narrow time-scoped window (no filters)": `Expected < 5, Received 5` (then `< 6`, `6`) on both attempts of sandbox run 2026-11-03; passed only on the rerun.
- **Evidence (trace network):** `POST /v3/reports/leads` read 6, 5, 5 before the test deleted anything, and 5, 5, 5 / 6, 6, 6 after `DELETE /v1/leads/{id}` -> 200. The window has no filter, so it counts every lead other workers create or delete in ±5 minutes; their new leads offset the one deletion. NOT report lag: with nothing else running, QA and staging dropped the total on the first re-read (+2 s), 3 of 3 runs.
- **Fix:** `ReportsPage.waitForReportTotalToMatchApi()` re-reads (re-navigation, bounded by the navigation timeout) until the report equals the live API count of the same ±5-minute window, which already excludes the deleted lead; R65 asserts that equality. R36/R64 (unique `lastName` filter) are unaffected and keep `waitForReportTotalBelow()`.
- **Revert:** restore `waitForReportTotalBelow()` + `toBeLessThan(beforeTotal)` in R65.

