# Changelog

> **Purpose:** Newest-first, one line per significant change to the framework, CI and docs.
> **Read when:** You need to know when something changed, or you finished work (Definition of Done step 2: add one line).
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 6f13e59

Format: `- YYYY-MM-DD — <type>: <what> (<hash>)`. Detail lives in git history and in `docs/known-issues/`, `docs/adr/`. Older months are compressed to one line per theme; entries rotated out of Unreleased are in [docs/CHANGELOG_ARCHIVE.md](docs/CHANGELOG_ARCHIVE.md) and [docs/CHANGELOG_ARCHIVE_2.md](docs/CHANGELOG_ARCHIVE_2.md), [docs/CHANGELOG_ARCHIVE_3.md](docs/CHANGELOG_ARCHIVE_3.md), [docs/CHANGELOG_ARCHIVE_4.md](docs/CHANGELOG_ARCHIVE_4.md), [docs/CHANGELOG_ARCHIVE_5.md](docs/CHANGELOG_ARCHIVE_5.md), [docs/CHANGELOG_ARCHIVE_6.md](docs/CHANGELOG_ARCHIVE_6.md) (2026-11-26 to 2026-12-01: billing, email run times, Ctrl K pop-up, shortcuts piece 1).

## Unreleased

- 2026-12-09 — fix(leads): `getLeadIdsListedByViewLeadLink` reads the View Lead tab's rows only after its own `POST /v1/search/lead` answered (class d race: the list shows the placeholder "0 items" 124-209 ms before its rows; `leads.spec.ts:905` failed 6 of 6 on dev and on the resilience branch).
- 2026-12-09 — fix(reports): `getDestinationListTotalCount` waits for the destination list's search answer (the placeholder "0 items" passed its digit wait, so the drill-through check could pass without comparing); dead `ShareRulesPage.getListedRuleCount` removed.
- 2026-12-09 — finding(sandbox #271): the 429-page refresh used its 4 attempts (about 22-23 s) and gave up on two Leads RBAC logins, both passed on retry; wait unchanged, duration to be measured (KI-98).
- 2026-12-09 — test(leads): L66/L72 fail by name on a wrong page
- 2026-12-09 — feat(resilience, ADR 0030): one retry policy for API, login and setup, 429-page refresh, pressure card in the email, login stagger, duration-weighted planner (KI-98)
- 2026-12-09 — refactor(billing): `src/modules/billing/` and `tests/{ui,rbac}/billing/` moved under `setup/` (8 tests unchanged); `setup/` only groups Setup-page modules, so the module name derivation, `specModules`, `check-scenarios` and `detect-tests.sh` read the folder inside it and the label stays "Billing" (`check:email-units`); `SetupAccessPage.openAndReadVerdict` replaces `BillingPage.openAndReadForbidden`.
- 2026-12-09 — test(deals, contacts, companies, leads, quotations, products): own row menu and bulk bar (D52, C24, CO24, D11, CR2, COR2), read-only share tests merged and exact (COR12 retitled: Add Contact, Add Deal and Clone are expected), Q38/Q39 and restricted quotation menus, PS17, L56 phone text; shared `BasePage.assertListRowMenuAndBulkBar` / `assertBulkBarForRow` ([ADR 0029](docs/adr/0029-exact-menu-and-bulk-bar-assertions-and-the-setup-folder.md)).
- 2026-12-09 — test(share data): `ShareRulesPage.findRuleIdForRecord` reads the rule id from the one full-name row's checkbox (never the share POST id) inside a 120 s bound; Contact, Company and Deal registered in `SHARE_ENTITIES` (not yet used); Leads share tests assert list id = API id.
- 2026-12-08 — test(meetings, tasks, call logs, framework): keyboard guard `typeIntoFocusedField`, exact `assertRowMenuExact` / `assertBulkBarExact`, M27-M29, TK27-TK31, CL48; bulk City waits for the search index per id.
- 2026-12-09 — feat(email): Module Analytics is one row per module (UI and RBAC side by side, chips, bar, totals row, Trend only with history); in-email navigation (unique `<a id name>` anchors, chips/tiles/summary/health links, back links, job-page links) and `npm run check:email-links`; Run time is the whole run, HTTP 429 / rate-limit failures are environment, a count mismatch is not blamed on a co-occurring HTTP 500, Trend and New risk compare the same selection on any branch; changed-since block, shard-balance line; ADR 0028 amended (uncommitted)
- 2026-12-08 — ci(artifacts, hardened, not yet seen in a run): qa/stage/main/sandbox: every upload step has an id, `continue-on-error` and `overwrite: true` (it was missing on 36 of the 64 uploads); blob-report, misc-errors and sandbox's rerun-blob/rerun-manifest get an identical retry step that still fails the job; sandbox downloads `rerun-misc-errors-sandbox` by `pattern`; new `check:ci-uploads` (90 steps, 11 mutations caught); KI-94, KI-66 moved to products-and-services.md (uncommitted)
- 2026-12-08 — fix(shortcuts, hardened, root cause not confirmed): burst-aware retry on HTTP 429 only for every `ShortcutsApi` call and page load (waits 2/6/15/22/28 s, Retry-After capped at 30 s, 5 retries, 75 s per test from its first 429, 30 s test-time reserve; cleanup deletes 2 attempts 8 s apart then a warning; `rate-limit wait` log line and `rate-limited` annotation); `waitForRecordSearchable` rethrows a thrown 429 with its status and says KI-43 only for a real timeout; ADR 0024 amended, `check:shortcuts-recovery` on a fake clock with 5 mutations red, KI-75/76/77 moved to reporting-and-notifications.md (uncommitted)
- 2026-12-08 — fix(globalSetup, hardened, root cause not confirmed): a product fixture POST answering `400 001002` (KI-92, sandbox 48043499497 shard 4: token valid 0.3 s before and after, one 001002 in six logs) is repeated once after a by-name lookup shows nothing was written and the owner's token is checked (rejected = fresh login, accepted = 1 s pause); otherwise fails by name; `check:fixture-recovery` (fake responses, mutation fails 3 scenarios); stale first-fit comments in qa/stage/main/sandbox.yml updated, KI-93 watch item for >8 shards (uncommitted)
- 2026-12-08 — fix(ci, planner): `plan-shards.ts` removes the shortcuts files BEFORE packing and sizes shards as ceil(tests / `SHARD_CAPACITY`=125) filled largest-first into the lightest shard; sandbox 48043499497's 70/125/125/123/124/4 becomes 5 shards of 113/113/116/115/114 on the same selection (ADR 0023 amendment); new `check:shard-plan` (10@2→5, 20@2→10, 7@2→4 with a last shard of 1, real list within 5 tests), `check:shortcuts-stage` rule d drops the "shard count and file shards unchanged" assertions (uncommitted)
- 2026-12-08 — fix(notes, reports, tests): one notes API — `NotesPage` gets own-tab count, exact count, scoped `expectNoteText` and a non-vacuous `expectNoteTextAbsent`; CO9, COR17, CR17, D25, L28 and the `addNoteFromPanel` callers use it; `BasePage.assertNoteTextPresent` and the three `addNoteFromPanel` wrappers are gone; `TasksPage.assertNoteAdded` uses `NotesPage`; `assertReportNotVisibleInList` / `openReportFromList` require the report type (a non-Lead report can no longer pass on the Lead tab); lead bulk bar asserted exactly (live: it has "Run Campaign"); `check:conventions` rule `notes-dom-only-in-notes-page`. Open: KI-90 (Date picker varies by QA build), KI-91 (3 unexplained setup failures)
- 2026-12-08 — feat(reporting): Module Analytics is built from the data, not a list (ADR 0028): one row per module and side ("Leads (UI)"/"Leads (RBAC)", history keys unchanged), muted "not in this run" rows for module sides found in the spec files on the disk (complete, unscoped runs with a baseline), totals line "N tests, M modules, R rows[, K not in this run]", the hand map `SINGULAR_TO_CANONICAL_MODULE_NAME` replaced by matching a Field-Limit entity to its folder, new `npm run check:modules` (5 checks + self-tests); "Slowest Tests by Module" is one block per module (3 slowest across sides), #235's shape on today's 39 rows 99.79 → 91.2 KiB (new 95 KiB check); follow-ups KI-87/88/89 (9e1612c)
- 2026-12-07 — fix(leads.rbac): L70's expected row-menu list of the restricted user's own lead gains "Trigger Sequence" (the app added it to the row menu on QA and staging; the detail menu in the same test already listed it) (uncommitted)
- 2026-12-07 — fix(reports): the validation-carousel walk waits for the app's focus hand-off ("next" loses focus ~130 ms after the counter changes, then the Dimensions menu and its full-viewport overlay open) before closing any open menu; `reports.spec:556` was 2/2 red on QA, 2/3 on staging with an instant check (uncommitted)
- 2026-12-07 — fix(notes tests): `NotesPage.selectTasksTab()` presence-checks `POST /v1/notes/tasks/related/search`; staging answers 404 NOT_FOUND (KI-85), so NT5 skips there with a log line and NT3 omits its Tasks empty-state check (annotation) instead of passing on the 404's "No notes found"; QA runs both for real (uncommitted)
- 2026-12-07 — fix(notes tests): `LeadApi.createMeetingOnLead` repeats the POST on 422/01503001 only (3 attempts, 0.5 s then 1 s, logs "recovered from 01503001"); owner exception to ADR 0014, KI-84; failure log line kept (uncommitted)
- 2026-12-07 — fix(reports, QA redesign): the create form takes its entity from the list tab it is opened from; `goToCreateReport(tab)` opens the tab and asserts the preselection, `fillReportForm` no longer re-selects it; list helpers take the entity's tab; Call log heading reads "Call log Reports", an empty search shows "No rows found"; new RP1-RP6 tab tests (no data left by RP5/RP6) (uncommitted)
- 2026-12-07 — fix(notes, QA redesign): the 13 QA notes failures were a deliberate app change (a parent's Notes card is a tab group over `article.note-item`; a child's notes are a collapsed accordion). `BasePage.notesPanel(ownTab)` / `addNoteInOpenPanel(noteText, ownTab)` select the entity's own tab, wait for enabled tabs and no `.note-skeleton__item`, count `article.note-item`; `deleteFirstNote()` uses the row's trash button and inline prompt; `TasksPage.assertNoteAdded` and `CallLogsPage.assertNoteVisible` use the accordion toggle and refresh. QA 14/14 (13 + deals.rbac:558, 1 worker). Callers and ripple in watch-items.md
- 2026-12-07 — fix(shortcuts, audit): every key-pressing path now follows `waitReady()` after a fresh load: `openLeadFromListSearch` (its list search is a full load) calls it before `j`/`k`; the intro key tests cannot (it would dismiss the intro) and wait for the intro's focused default button, the app's own sign that its key handler is attached (KS11b/c, KS10f). Staging 2 workers with the nav-list wait: 57/57, 0 recoveries
- 2026-12-07 — fix(shortcuts): `waitReady()` also waits for a sidebar link to a Sales list page: the `g` chords are built from the app's nav list (`GET /v1/ui/apps/settings`, or IndexedDB) and are silently ignored until it is in (only `g s` exists) while Ctrl+K already works; staging 2 workers KS6g: list answered ~+14.5 s, `g` `m` pressed +13.9 s. Cold-context probe (call delayed 5 s): `g l` before 0/6, after 6/6; the sidebar's first link is a placeholder (1 link, then 14), so a list-page link is the gate. Explains the 2026-12-04 KS6/KS8 failures (`g s` passed); "profile disabled" and "Loading..." were not signals (KI-83)
- 2026-12-07 — fix(shortcuts): a bounded recovery from staging start-up 429s, the one exception to "no retries" (ADR 0024, KI-83): `ShortcutsPage.open/waitReady/reloadAndWaitReady` reload (after `Retry-After`, polled, no sleeps) and re-wait for the palette hint when ForbiddenHome shows AND a start-up call (`users/me`, `/settings`, `/permissions`, `tenants`, `entities/label`) answered 429 on a Kylas host (Sentry and every other host ignored), at most 3 loads, then a failure naming the endpoints; `ShortcutsApi.createLead` retries HTTP 429 only, same cap; each recovery logs `recovered from ... 429` (count with `grep -c`). `expectIntroOpen` first waits for `GET /v1/users/me` (the app opens the intro 1.5 s after it knows the user, read from its bundle; which response sets it is inferred from the KS11b trace: staging 2 workers, start-up ~14 s, no 429), then expects the dialog with the original 10 s. `npm run check:shortcuts-recovery` (41 cases). Staging 2026-12-07 before this: 57/57 (1 worker), 56/57 (2 workers)
- 2026-12-07 — fix(shortcuts): KS13a/b `openLeadFromListSearch` also waits for `GET /v1/notes/relation` and `/v1/tasks/relation` (live QA: `j` right after the lead's heading dropped 0/3, moved 3/3 after them) and opens the row with the new `LeadsPage.searchAndOpenLead(…, { skipDriftReload: true })`: `BasePage.waitForEntityDetailPage`'s reload drops the list context `j`/`k` need (live: `j` unchanged 4/4 after a reload, moved 2/2 without; 2 of 5 QA runs failed with that warning). Hardening; mechanism inferred, late-arm timing not captured; not the CI cause for KS13a on staging (429s, KI-83). QA: 6/6 pass; the 12x contention run was skipped; core race open (KI-83)
- 2026-12-07 — fix(shortcuts): `ShortcutsPage.waitReady()` waits for the app to answer its palette key (open, input focused) after the header hint: the hint shows 0.1-0.6 s before the key listener attaches (live QA, CPU slowed; KS6b trace). Hardened; staging KS6/KS8 cause not confirmed (KI-83)
- 2026-12-04 — ci(shortcuts): the Keyboard shortcuts specs run as their own job `run-shortcuts-tests` (`playwright-shortcuts`) after the core shards in qa, stage, main and sandbox; `plan-shards.ts --split-stage-suites` removes them from the shards (QA `--grep @regression`: 5 core shards 70/125/125/123/105 = 548 tests, 57 in the stage); `docFigures` shard-plan table now uses the flag and shows the stage column; KI-70 rotated to `known-issues/locators-and-timing.md`; ADR 0023, CI_PIPELINES 4.2a. Workflow files were checked, not run; no CI run of the stage yet (uncommitted)
- 2026-12-04 — fix(auth): a role's display name is resolved by `src/auth/userDisplayName.ts` (userNames.json, else GET `/v1/users/me` with that role's token, else a named error); `getLoggedInUserName` lost its DOM fallback (it read the admin page for 'restricted'); globalSetup falls back to it; `check:user-display-name`; KI-82 (qa run 47276248898 shard 2; not verified live) (uncommitted)
- 2026-12-04 — fix(tracker): `failedWriteTracker` treats POSTed `/search` as a read (QA run 47150411003: `POST /v1/ai-agent/search` 400 was named "Backend rejected the save" and `startsWith` rethrew a correct inline error); the 18 formFields inline-error helper copies use `includes()`; new `check:failed-write-tracker`; not yet run on QA or in CI (ff380fe)
- 2026-12-03 — fix(ci): `install-playwright-browsers.sh` rewrites the azure/ec2 apt mirrors to `https://archive.ubuntu.com/ubuntu/` (was `http://`): stage install failed in two runs (original and rerun, each 300 s + 245 s on all 5 shards): stage run 47152347281, attempt 1, 5 shards, `http://archive.ubuntu.com` InRelease and `noble-updates/main` Packages `Ign` while the image's https entry gave Hit/Get for InRelease (rerun log not read yet); smoke test (`check:apt-mirror`) asserts https; workflow comments say 2 attempts (was 3); attempt counts, limits and `timeout-minutes` unchanged; not yet run in CI, note in KI-37 (249ab0a)
- 2026-12-03 — fix(share rules): `ShareRulesPage.openListedRule()` closes the Record Owner menu the stage edit page now opens by itself on load (blocked the switches and Delete in leads.rbac L73-L76); blur, not Escape, so the value cannot change; logs one line when it acts; the four tests (1611, 1657, 1701, 1747) passed on staging in three consecutive runs on 2026-12-03; root cause stays in the app (stage bundle `index.01792c004e0b688c`), the app team has been asked whether it is intended (1516a43)
- 2026-12-03 — fix(auth, c1, hardened, end-to-end unproven): a rejected saved session is replaced by a fresh login, never unlinked (`src/auth/rejectedSession.ts`, `AuthManager.clearStorageStateIfRejected`; `loginAndSaveState(role, { ignoreFreshness })`); a file another worker saved while the check ran is left alone. Stage run 47025905352: a fresh admin state saved 04:17:30Z was unlinked 04:17:31.7Z by the other worker's 001002 check, then `Session for re-auth admin is not whole` ended deals.spec 267/316; `npm run check:rejected-session` (11 checks, temp dir and fakes) shows the same signed-out page failing without the file and restored with it (ADR 0022, c562351)
- 2026-12-03 — fix(ci, guard): `SESSION_ENFORCE_WINDOW=1` on the qa, stage and sandbox shard and formFields steps (6 steps; not sandbox's rerun step) makes `globalSetup` fail at minute 1 when the adopted session has less than the 240 min run window left, naming the end time, the cause and the fix (`ciShortSessionVerdict`, `src/auth/runWindow.ts`); without the variable (dev, prod, main, sandbox, Jenkins, rerun-failed) CI still only warns; `check:run-window` 40 checks incl. the opt-in is on exactly those 4 steps (ADR 0022, 330705f)
- 2026-12-03 — fix(ci, session): `qa.yml` and `stage.yml` get sandbox's `renew-session` job (API only, one logout + fresh login when under the window; every test job needs it; failure named in the email via `RENEW_SESSION_RESULT` and `session-info-qa|stage`), and the renewal window is 480 min in all three (qa, stage, sandbox; was 240 in sandbox, so formFields could start with ~60 min). qa 47025408944 and stage 47025905352 had started on 72-82 min left (a local run 11 h earlier left the session); fake-input dry run: 300 min left = logout, 500 = untouched, 479 = renewed (`check:renew-session` 51 checks); main/prod/dev/Jenkins unchanged on purpose (ADR 0022, d0b42db)
- 2026-12-02 — fix(deals, Add Deal): `DealsPage.clickAddDeal()` now fails at once with the status when `GET /v1/pipelines/lookup` answers non-2xx (stage run 46830345229, deals.rbac:1195 attempt 0: 429, then 120 s on "Default Deal Pipeline" without naming it); no retry, no timeout change; mocked 429: before a 60 s bare TimeoutError, after 3.1 s naming the 429 (c19fe53)
- 2026-12-02 — fix(ci selection, docs): `.github/scripts/detect-tests.sh` now also selects `tests/rbac/<m>/` when `src/modules/<m>/` changes (4 lines after the flat-file rule; billing and shortcuts RBAC folders were never selected before; the largest such selection is still 57 tests against the 150 escalation limit); README: `SHORTCUTS_FEATURE=on|off` in the optional env list and the "tests never delete" sentence names the shortcuts lead fixtures (ADR 0021); `CONTRIBUTING_TESTS.md` §B step 3 states the mapping.

## 2026-10

- 2026-10-06 — fix: run formfields shards after core shards, skip unused product fixtures, record per-shard load signals (1bd03cc, ADR 0007)
- 2026-10-05 — fix: split RBAC serial blocks per section, recover from app error-boundary pages, compress known-issues (b90a885, ADR 0006/0008)

## 2026-09

- 2026-09-30 — fix: root-cause browser-closed list-readiness timeout, add contributor guide and guard-rail scripts (check:conventions, check:test-counts, new:module) (3d58073)
- 2026-09-29 — fix: scope lock to mutating tests, add 429 recovery, file-atomic shard planner, per-module reporting (bf32201, ADR 0003)
- 2026-09-29 — fix: resolve four residual timing issues; add job stats, retry breakdown and overlap detection to the email (1091c4b)
- 2026-09-29 — fix: transient-error retry for globalSetup product fixture calls (0195259)
- 2026-09-29 — fix: carve formFields out of sharding to stop cross-shard field-config races (6ec6e3f, ADR 0002)
- 2026-09-29 — fix: remove serial-mode skip cascade, fix afterAll timeout budget, honest retry reporting (9e35fc1)
- 2026-09-28 — fix: harden globalSetup token retry, sandbox shard-completeness check, module naming in reports (253afc3)
- 2026-09-28 — fix: dedicated custom fields to end cross-shard field-config collisions (ab06f5e, ADR 0001)
- 2026-09-28 — feat: Form Field Limit configuration tests for Lead, Contact, Company, Task, Deal, Products & Services (b9b88d7)
- 2026-09-10 — fix: notify false-alarm gating, Jenkins disableConcurrentBuilds, Quotations row-search wait, Reports drill-through retry (23d5233, 18b2c89, 08c54cc)
- 2026-09-09 — fix: suite-drift detection scoped by branch and test scope (7910c7e)
- 2026-09-09 — fix: skip Quotation entity-type report tests where not deployed; sharding order-dependency audit (6184a11)
- 2026-09-09 — fix: ellipsis-menu double-click bug and wrongPage navigation outcome (e8529d6)
- 2026-09-09 — fix: Jenkins per-stage timeouts replace pipeline-wide timeout (276d82f)
- 2026-09-09 — fix: shard qa/stage/sandbox/main CI to escape the 6h job ceiling, shard counts computed dynamically (cd22b91, 8e96dc8, a55e1e9)
- 2026-09-09 — fix: notify pipeline cannot misreport or crash silently on a bad run (d7de24c)
- 2026-09-08 — fix: PROD Build #4 failures; Hide Empty Fields tests across 8 modules (23818d0)
- 2026-09-05 — fix: revert stage workers=1 mitigation, timeout margin on qa/main (7e360e6)
- 2026-09-04 — feat: Cloned From field tests, dynamic CI duration estimates, Jenkins branch-to-test selection fix (09989be)
- 2026-09-03 — feat: Dashboard module (UI + RBAC) (7c5b992); fix: false drift alarm, R15/R48/R55 own-Lead data races (fa65807, b50a364, 253b950, 4c8dffd)

## 2026-08

- 2026-08-26 — fix: report-count verification accuracy, IST timezone, deadline-aware fixture timeout (aefd527); narrow time window option (02fe0a2)
- 2026-08-25 — fix: history-sync temp clone had no credentials, all pushes silently failed (4477e0f); backoff and permissions fixes (2324ca7, ad26f8a, 133e733)
- 2026-08-25 — fix: Build #147 flakes: Leads delete confirm, saveEditedCompany confirmation, R36/R64 report windows (9a34843, ef6b496, 0bc3795)
- 2026-08-24 — feat: redesigned notification email system (30e8870)
- 2026-08-23 — fix: Deals clone flakiness, Products chip-clearing race, product search truncation (31d93d0, aa49652)
- 2026-08-22 — feat: Reports module with run-count verification (0f46591)
- 2026-08-12 — docs/fix: README consolidation; waitForTimeout replaced by condition waits; Quotations ID capture (8202bea, 9185a7b, 0c5d3bf)
- 2026-08-09 — fix: root-cause six sandbox failures across Call Logs, Deals, Meetings, Quotations, Tasks (9c9a710)
- 2026-08-08 — fix: Task custom-field suffix bug, multi-select cap (95e602e)
- 2026-08-06 — fix: eliminate `any`, enforce no-explicit-any at pre-commit (5eaf7ae); docs consolidation (acb51b2)
- 2026-08-01 — chore: framework reliability overhaul: 13 subagents, hooks, agent delegation guide, CLAUDE.md split into .claude/ reference files (e181a6a..7e6b078)
- 2026-08-01 — feat: Meeting, Quotation, Call Log, Task custom fields; session-expiry hardening (26593ea, 40dc671)

## 2026-07

- 2026-07-29 — feat: Company custom fields; zombie session-expiry listener fix (beb1d42)
- 2026-07-28 — fix: shared buildApiUrl(), login URL normalization; sandbox default env switched to staging (0276029, 0971b3b, c85a7b3)
- 2026-07-27 — feat: Deal custom fields; navigation-drift fix across six modules (f395b14)
- 2026-07-22 — feat: Lead Company/Contact lookup custom fields and nine bug fixes (aec071e, 731b6c6)
- 2026-07-19 — fix: globalSetup login wait for staging CI (5039c0d)
- 2026-07-14 — feat: enterprise email reporting overhaul: failure clusters, health score, run-history ledger (f224a5c)
- 2026-07-08 — docs: README ground-up rewrite (9ac4e17)
- 2026-07-06 — test: Deals share/reassign/clone/add-contact/delete UI + RBAC (c9a4537)
- 2026-07-04 — fix: flaky RBAC tests, Jenkins timeout formula (b89cdd0)
- 2026-07-01 — fix: Jenkinsfile prod runs @prodSafe, main full suite (cbecda1)

## 2026-06

- Companies and Contacts modules full CRUD, share/reassign/clone, productivity panel (16a6c6d, 29b02ca)
- Quotations module and its serial mode for two-worker CI (b389e35, 0271e76)
- Meetings module; global misc-error capture; modern email template with module breakdown (6dbe2a5, d5de945, 798422b)
- Selective test runner for feature branches; Jenkinsfile.sandbox (bea17b5, c5c06f7)
- CI stabilization on GitHub Actions: two workers, staggered restricted sessions, API-first list readiness (26c4acd, ab5ad5a)
- Notify step added to all workflows and Jenkinsfile (a7dff5e, 533e79f)

## 2026-05

- 2026-05-30 — Deals module (d4b5d6d); Companies module (73fe067)
- 2026-05-23 — Per-branch GitHub Actions workflows, Jenkinsfile.qa, qa/prod pipelines, auto-promotion (28f49bc, 71429de, 5c0094f)
- 2026-05-22 — Per-environment credentials and isolated storage states (d8ff4ba)
- 2026-05-21 — Jenkins pipeline, multi-env support, AuthManager fixes (7463fe2, 58069bf)
- 2026-05-20 — Initial setup, login, Leads CRUD and RBAC (1f30285, 8795fe0, ff899de)
