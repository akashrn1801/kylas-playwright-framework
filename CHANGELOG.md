# Changelog

> **Purpose:** Newest-first, one line per significant change to the framework, CI and docs.
> **Read when:** You need to know when something changed, or you finished work (Definition of Done step 2: add one line).
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-10 @ b59b763

Format: `- YYYY-MM-DD — <type>: <what> (<hash>)`. Detail lives in git history and in `docs/known-issues/`, `docs/adr/`. Older months are compressed to one line per theme; entries rotated out of Unreleased are in [docs/CHANGELOG_ARCHIVE.md](docs/CHANGELOG_ARCHIVE.md) and [docs/CHANGELOG_ARCHIVE_2.md](docs/CHANGELOG_ARCHIVE_2.md), [docs/CHANGELOG_ARCHIVE_3.md](docs/CHANGELOG_ARCHIVE_3.md), [docs/CHANGELOG_ARCHIVE_4.md](docs/CHANGELOG_ARCHIVE_4.md), [docs/CHANGELOG_ARCHIVE_5.md](docs/CHANGELOG_ARCHIVE_5.md), [docs/CHANGELOG_ARCHIVE_6.md](docs/CHANGELOG_ARCHIVE_6.md) (2026-11-26 to 2026-12-01: billing, email run times, Ctrl K pop-up, shortcuts piece 1).

## Unreleased

- 2026-12-10 — fix(deals, #273 1107): the task relation targets (75-160 s of UI work per worker and user, inside the 480 s budget: 118 s and 113 s of the two timed-out attempts) are built by an auto fixture with its own timeout (`relationTargetsReady`, spec option `relationTargetRoles`, deals.rbac declares both roles) before the test clock starts, still cached per worker; the entity-GET wait looks first at the page's own record of responses since its last navigation (`responseSinceNavigation`): the 371 ms GET answered at 09:35:44.687 was missed by a wait armed at 09:35:45.161 (15 s + reload); proofs S1-S3, fixture-timeout probe.
- 2026-12-10 — fix(session, #273 212): `waitForRendered` recovers the session at once when the page is already on a sign-in URL (it skipped it and waited 16 s on /signIn after a 400 001002), and the failure says so; the TaskRelationTargets helper page now inherits the recovery registration (it had none, so nothing could recover inside the build); proofs T1-T4.
- 2026-12-10 — fix(notes, #273 565): the Notes tabs, chips and skeleton waits extend (up to 30 s, inside the test clock and the 20 s reserve) while a notes or tenants/usage call is still in flight, also when recent calls were fast (`waitWhileCallsInFlight`); a call that already failed does not extend; proofs N1-N5.
- 2026-12-10 — fix(search, #273 593, ADR 0014 exception): a lookup GET answered 400 `000000` "Connection prematurely closed BEFORE response" (exact code and message; never another 400, never a POST/PUT/PATCH/DELETE) is repeated on the shared policy as a counted transient (`kind 'lookup'`); fillSearchAndWaitForOptions fails by name when it never clears; proofs M1-M7, L1-L5.
- 2026-12-10 — fix(resilience, #273): the 429 ladder gets a 7th 15 s rung (73 s, 8 attempts; at most 84 s with jitter) for API and page, per-test wait budget 90 -> 100 s so one complete ladder plus about 16 s of other repeats fits; #273 showed the API ladder giving up at 57 s against a window of about 62 s, and the page ladder recovering on its last refresh; proofs P9, Q16/Q17.
- 2026-12-09 — fix(leads): `getLeadIdsListedByViewLeadLink` reads the View Lead tab's rows only after its own `POST /v1/search/lead` answered (class d race: the list shows the placeholder "0 items" 124-209 ms before its rows; `leads.spec.ts:905` failed 6 of 6 on dev and on the resilience branch).
- 2026-12-09 — fix(reports): `getDestinationListTotalCount` waits for the destination list's search answer (the placeholder "0 items" passed its digit wait, so the drill-through check could pass without comparing); dead `ShareRulesPage.getListedRuleCount` removed.
- 2026-12-10 — fix(reports): R65 (`reports.spec.ts:1000`) baseline reads the API count, the report and the API count again back to back until the two API reads are equal and the report equals them (`readReportTotalAgainstStableApi`, 5 tries, named failure with every reading, no mismatch accepted); #272 had API 5, report 7, API 4 with the reads 47 s apart; proof Z1-Z5 (the old single read fails on the same numbers).
- 2026-12-10 — fix(leads): a Leads list cached on the board (Kanban) view (L68's window, IndexedDB `kylasStorage.user.preferredSmartlist`) is recovered in the shared opener `LeadsPage.waitForListReady`: clear the key, reload, page ladder, no write, named failure (`BasePage.recoverFromCachedBoardView`; `clearApplicationCache` takes an optional store name); covers every reader on every shard; proof Y1-Y6.
- 2026-12-10 — fix(call-logs): `selectRandomOptionWithRetry` reopens the react-select menu on each attempt only when it is closed (`reopen: {isOpen, open}`), so a menu re-rendered shut no longer fails all 3 re-rolls (#272 `call-logs.spec.ts:756`); fake-app proof V1-V5 in `check:ui-resilience` (old behaviour fails).
- 2026-12-10 — fix(forms): `BasePage.openFormWithRecovery` closes an input-less Add form and opens it again, then continues on the 429 ladder when a page read answered 429, ending in a named failure; used by Add Contact, Add Company, Add Lead (#272 `contacts.spec.ts:244`, FFRC16); never touches an open, filled form; proof W1-W6.
- 2026-12-10 — fix(notes): the Notes skeleton and panel waits are latency-aware (`adaptiveWait`, up to 30 s, never into the last 20 s of the test) and wait on while a notes call is still in flight (`waitForListLoaded`), same assertion (#272 NT3: answers took 12.9 s and 14.9 s against a fixed 15 s); proof X1-X6.
- 2026-12-10 — fix(tests): D14 no longer asserts inside a try with a bare catch (KI-99 closed); new `no-assertion-in-swallowing-catch` rule in `check:conventions` (specs; mutation-proved).
- 2026-12-10 — fix(resilience): every API call now gets the 429 ladder (3/5/8/12/15/15 s, 7 attempts on 429 only, Retry-After wins, `RATE_LIMIT_LADDER_MS` shared with the 429 page); #272 `createLead` gave up after 4 attempts and 6 s in a 60 s window; offline proof Q1-Q15 in `check:transient-retry` (old policy fails the same window); creates stay safe (check before each repeat, written = no repeat).
- 2026-12-10 — fix(tests): one-shot reads before assertions became web-first assertions in tasks (ui, rbac), meetings (ui, rbac), deals, quotations, leads.rbac, DealsPage, ReportsPage (#272 `tasks.spec.ts:481`: Expected 2, Received 1); new `no-one-shot-read-in-assertion` rule in `check:conventions` (mutation-proved, `// poll-ok:` for a deliberate read); D14 reported (KI-99).
- 2026-12-10 — proof(lock): call-logs:156 + L68 on 2 workers, 3/3 passed: the reader opened the Leads list 13 s after L68 finished, never inside its Kanban window; the app keeps the preferred list in IndexedDB `kylasStorage.user.preferredSmartlist` (no `GET /v1/search-lists/preferred` on reload), which explains #271's reload still on Kanban.
- 2026-12-09 — test(lock): `npm run check:list-preference-lock` proves the shared/exclusive list-preference lock offline on a fake clock (25 checks, about 1 s): mutual exclusion over random crowds incl. holds past the 90 s stale timer, reader waits for writer, writer waits for readers and blocks late ones, crashed holders reclaimed after 90 s and heartbeating ones never, every wait ends at its 585 s budget with a named error, a hang is detected, a deliberate form-lock cycle ends bounded, no spec uses both locks; 3 mutations caught. Call-logs tests hold the shared reader lock (call-logs.spec.ts:156 3/3, L68 3/3 on staging).
- 2026-12-09 — fix(resilience): 429-page recovery now rides out one limiter window: 7 refreshes on a 3/5/8/12/15/15 s ladder (was 4, 22-23 s waited; #271 shard 2 had one 60.0 s window, 11:53:00.354-11:54:00.002 UTC), per-test wait budget 60 -> 90 s, bounded by the 20 s time reserve; offline fault injection P1-P8 in `check:transient-retry` (KI-98).
- 2026-12-09 — fix(email): "Shard balance" compares only `playwright-selective|ci (shard n/N)` jobs (`shardBalance` in JobStats.ts); #271 showed "6 shards: 2m 45s to 2h 10m" because the rerun job was counted; unit checks in `check:email-units`.
- 2026-12-09 — perf(ci): `config/fileDurations.json` from #271's results.json (41 files); offline plan of the same tests: spread 72% -> 22%, slowest shard -21 min; `check:shard-plan` now bounds the seconds spread (<=10% of the heaviest) when weights exist.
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
